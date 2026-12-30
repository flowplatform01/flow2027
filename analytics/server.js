'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 4180);
const ADMIN_USER = String(process.env.ADMIN_USER || 'admin').trim();
const ADMIN_PASS = String(process.env.ADMIN_PASS || '');
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const DATABASE_URL = String(process.env.DATABASE_URL || '').trim();
const ALLOWED_ORIGINS = String(
  process.env.ALLOWED_ORIGINS ||
    'https://flow-ltd2027.onrender.com,https://flowplatform01.github.io,http://127.0.0.1:4173,http://localhost:4173'
)
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

const ALLOWED_EVENTS = new Set([
  'visit',
  'name_entered',
  'word_revealed',
  'share_wa',
  'share_any',
  'share_fallback',
  'lang_toggle',
  'channel_click',
]);

const MAX_BODY_BYTES = 16 * 1024;
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DASHBOARD_HTML = fs.readFileSync(path.join(__dirname, 'dashboard.html'), 'utf8');
const MANIFEST_JSON = fs.readFileSync(path.join(__dirname, 'manifest.webmanifest'), 'utf8');
const SW_JS = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8');
const ICON_FILES = new Set([
  'icon-192.png',
  'icon-512.png',
  'icon-maskable-512.png',
  'apple-touch-icon.png',
  'badge-96.png',
  'favicon-32.png',
]);
const VAPID_SUBJECT = String(process.env.VAPID_SUBJECT || 'mailto:admin@flow.ltd').trim();
const DEFAULT_PUSH_PREFS = {
  visit: true,
  name_entered: false,
  word_revealed: true,
  share_wa: true,
  share_any: true,
  share_fallback: true,
  channel_click: true,
  lang_toggle: false,
  milestones: true,
  spike: true,
  digest: true,
};
const MILESTONES = [25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000];

let webpush = null;
try {
  webpush = require('web-push');
} catch (e) {
  console.warn('[flow-pulse] web-push module not installed; push notifications disabled.');
}
let vapidPublicKey = String(process.env.VAPID_PUBLIC_KEY || '').trim();
let vapidPrivateKey = String(process.env.VAPID_PRIVATE_KEY || '').trim();
let pushReady = false;

if (!ADMIN_PASS) {
  console.warn('[flow-pulse] WARNING: ADMIN_PASS is not set. Login will be disabled until configured.');
}
if (!process.env.SESSION_SECRET) {
  console.warn('[flow-pulse] WARNING: SESSION_SECRET not set; using temporary secret (sessions reset on restart).');
}

// ---------- Storage (Postgres in production, in-memory for local dev) ----------
let pool = null;
const memEvents = [];
const memSettings = new Map();
const memPushSubs = new Map();
const MAX_MEM_EVENTS = 50000;
const recentVisitKeys = new Map();
const recentUniqueVisits5m = [];
let lastSpikeAt = 0;

function sanitizePrefs(input) {
  const out = {};
  const src = input && typeof input === 'object' ? input : {};
  for (const k of Object.keys(DEFAULT_PUSH_PREFS)) {
    out[k] = typeof src[k] === 'boolean' ? src[k] : DEFAULT_PUSH_PREFS[k];
  }
  return out;
}

async function getSetting(key) {
  if (!pool) return memSettings.get(key) || null;
  const r = await pool.query('SELECT value FROM app_settings WHERE key = $1', [key]);
  return r.rows.length ? r.rows[0].value : null;
}

async function setSetting(key, value) {
  if (!pool) {
    memSettings.set(key, String(value));
    return;
  }
  await pool.query(
    'INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
    [key, String(value)]
  );
}

async function initPush() {
  if (!webpush) return;
  if (!vapidPublicKey || !vapidPrivateKey) {
    const saved = await getSetting('vapid_keys');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (parsed.publicKey && parsed.privateKey) {
          vapidPublicKey = parsed.publicKey;
          vapidPrivateKey = parsed.privateKey;
        }
      } catch (e) {}
    }
    if (!vapidPublicKey || !vapidPrivateKey) {
      const keys = webpush.generateVAPIDKeys();
      vapidPublicKey = keys.publicKey;
      vapidPrivateKey = keys.privateKey;
      await setSetting('vapid_keys', JSON.stringify(keys));
      console.log('[flow-pulse] Generated and persisted new VAPID keys.');
    }
  }
  webpush.setVapidDetails(VAPID_SUBJECT, vapidPublicKey, vapidPrivateKey);
  pushReady = true;
  console.log('[flow-pulse] Web Push (VAPID) ready.');
}

async function listPushSubs() {
  if (!pool) return [...memPushSubs.values()];
  const r = await pool.query(
    'SELECT endpoint, p256dh, auth, label, prefs, created_at, last_ok_at FROM push_subscriptions ORDER BY created_at DESC'
  );
  return r.rows.map(row => ({
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    auth: row.auth,
    label: row.label || '',
    prefs: sanitizePrefs(row.prefs),
    created_at: row.created_at,
    last_ok_at: row.last_ok_at,
  }));
}

async function upsertPushSub(sub, label, prefs) {
  const rec = {
    endpoint: sub.endpoint,
    p256dh: sub.keys.p256dh,
    auth: sub.keys.auth,
    label: String(label || '').trim().slice(0, 60),
    prefs: sanitizePrefs(prefs),
    created_at: new Date(),
    last_ok_at: null,
  };
  if (!pool) {
    memPushSubs.set(rec.endpoint, rec);
    return rec;
  }
  await pool.query(
    `INSERT INTO push_subscriptions (endpoint, p256dh, auth, label, prefs)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (endpoint) DO UPDATE
       SET p256dh = EXCLUDED.p256dh,
           auth = EXCLUDED.auth,
           label = EXCLUDED.label,
           prefs = EXCLUDED.prefs`,
    [rec.endpoint, rec.p256dh, rec.auth, rec.label, JSON.stringify(rec.prefs)]
  );
  return rec;
}

async function updatePushPrefs(endpoint, prefs, label) {
  const cleanPrefs = sanitizePrefs(prefs);
  const cleanLabel = typeof label === 'string' ? label.trim().slice(0, 60) : null;
  if (!pool) {
    const existing = memPushSubs.get(endpoint);
    if (!existing) return false;
    existing.prefs = cleanPrefs;
    if (cleanLabel !== null) existing.label = cleanLabel;
    return true;
  }
  const r =
    cleanLabel !== null
      ? await pool.query('UPDATE push_subscriptions SET prefs = $2::jsonb, label = $3 WHERE endpoint = $1', [
          endpoint,
          JSON.stringify(cleanPrefs),
          cleanLabel,
        ])
      : await pool.query('UPDATE push_subscriptions SET prefs = $2::jsonb WHERE endpoint = $1', [
          endpoint,
          JSON.stringify(cleanPrefs),
        ]);
  return r.rowCount > 0;
}

async function deletePushSub(endpoint) {
  if (!pool) return memPushSubs.delete(endpoint);
  await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
  return true;
}

async function sendPushPayload(sub, payload) {
  if (!pushReady) return { ok: false, reason: 'not_ready' };
  try {
    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      JSON.stringify(payload),
      { TTL: 3600 }
    );
    if (pool) {
      pool.query('UPDATE push_subscriptions SET last_ok_at = NOW() WHERE endpoint = $1', [sub.endpoint]).catch(() => {});
    } else if (memPushSubs.has(sub.endpoint)) {
      memPushSubs.get(sub.endpoint).last_ok_at = new Date();
    }
    return { ok: true };
  } catch (err) {
    const code = err && err.statusCode;
    if (code === 404 || code === 410) {
      await deletePushSub(sub.endpoint).catch(() => {});
      return { ok: false, gone: true };
    }
    console.warn('[flow-pulse] push send error:', code || err.message);
    return { ok: false, reason: String(code || err.message) };
  }
}

async function broadcastPush(payload, prefKey, onlyEndpoint) {
  if (!pushReady) return { sent: 0, failed: 0, removed: 0 };
  const subs = await listPushSubs();
  let sent = 0, failed = 0, removed = 0;
  for (const s of subs) {
    if (onlyEndpoint && s.endpoint !== onlyEndpoint) continue;
    if (prefKey && !s.prefs[prefKey]) continue;
    const res = await sendPushPayload(s, payload);
    if (res.ok) sent++;
    else if (res.gone) removed++;
    else failed++;
  }
  return { sent, failed, removed };
}

function describeEventPush(r) {
  const src = r.utm || (r.from_friend ? 'friend link' : 'direct');
  const dev = `${r.device || 'Other'}${r.in_app ? ' (in-app)' : ''} - ${String(r.lang || 'en').toUpperCase()}`;
  switch (r.ev) {
    case 'visit':
      return { title: 'New Visit - Flow 2027', body: `From ${src} on ${dev}`, tag: 'flow-ev-visit', url: '/' };
    case 'name_entered':
      return { title: 'Name Entered - Flow 2027', body: `Someone started holding (${dev})`, tag: 'flow-ev-name', url: '/' };
    case 'word_revealed':
      return {
        title: `Word Revealed: ${r.word || '2027'}`,
        body: `Completed on ${dev} (${src})`,
        tag: 'flow-ev-reveal',
        url: '/',
      };
    case 'share_wa':
      return {
        title: 'Shared to WhatsApp',
        body: `${r.word ? r.word + ' - ' : ''}${dev}`,
        tag: 'flow-ev-share-wa',
        renotify: true,
        url: '/',
      };
    case 'share_any':
      return {
        title: 'Shared Anywhere',
        body: `${r.word ? r.word + ' - ' : ''}${dev}`,
        tag: 'flow-ev-share-any',
        renotify: true,
        url: '/',
      };
    case 'channel_click':
      return {
        title: 'Channel Follow Tapped',
        body: `From ${r.word || 'poster'} on ${dev}`,
        tag: 'flow-ev-channel',
        renotify: true,
        url: '/',
      };
    case 'share_fallback':
      return {
        title: 'Share Fallback Shown',
        body: `Hit Chrome/Safari tip on ${dev}`,
        tag: 'flow-ev-fallback',
        url: '/',
      };
    case 'lang_toggle':
      return {
        title: 'Language Switched',
        body: `Switched to ${String(r.lang || 'en').toUpperCase()} on ${dev}`,
        tag: 'flow-ev-lang',
        url: '/',
      };
    default:
      return null;
  }
}

async function checkMilestonesAndSpike(newUniqueVisitsCount) {
  if (!pushReady || newUniqueVisitsCount <= 0) return;
  const nowMs = Date.now();
  for (let i = 0; i < newUniqueVisitsCount; i++) recentUniqueVisits5m.push(nowMs);
  while (recentUniqueVisits5m.length && nowMs - recentUniqueVisits5m[0] > 5 * 60 * 1000) {
    recentUniqueVisits5m.shift();
  }

  // Spike alert: 15+ unique visits in 5 minutes (at most once per 30 minutes)
  if (recentUniqueVisits5m.length >= 15 && nowMs - lastSpikeAt > 30 * 60 * 1000) {
    lastSpikeAt = nowMs;
    await broadcastPush(
      {
        title: 'Traffic Surge on Flow 2027',
        body: `${recentUniqueVisits5m.length} visits in the last 5 minutes!`,
        tag: 'flow-spike',
        renotify: true,
        url: '/',
      },
      'spike'
    );
  }

  // Milestone alert
  try {
    let totalVisits = 0;
    if (!pool) {
      totalVisits = memEvents.filter(e => e.ev === 'visit').length;
    } else {
      const r = await pool.query("SELECT COUNT(*)::int AS cnt FROM events WHERE ev = 'visit'");
      totalVisits = r.rows[0].cnt;
    }
    const lastMs = Number((await getSetting('last_milestone')) || '0');
    const reached = MILESTONES.filter(m => m <= totalVisits && m > lastMs);
    if (reached.length) {
      const top = reached[reached.length - 1];
      await setSetting('last_milestone', String(top));
      await broadcastPush(
        {
          title: `Milestone: ${top.toLocaleString()} Visits!`,
          body: `Flow 2027 just crossed ${top.toLocaleString()} total visits.`,
          tag: 'flow-milestone',
          renotify: true,
          url: '/',
        },
        'milestones'
      );
    }
  } catch (e) {
    console.warn('[flow-pulse] milestone check error:', e.message);
  }
}

function handlePushForEvents(rows) {
  if (!pushReady || !rows.length) return;
  setImmediate(async () => {
    try {
      const subs = await listPushSubs();
      if (!subs.length) return;
      const nowMs = Date.now();
      let newVisits = 0;

      // Prune 30-min dedupe cache
      if (recentVisitKeys.size > 4000) {
        for (const [k, v] of recentVisitKeys.entries()) {
          if (nowMs - v > 30 * 60 * 1000) recentVisitKeys.delete(k);
        }
      }

      for (const r of rows) {
        if (r.ev === 'visit') {
          const vKey = `${r.vid}|${r.from_friend ? 1 : 0}|${r.utm || ''}`;
          const prev = recentVisitKeys.get(vKey);
          if (prev !== undefined && r.ts.getTime() - prev < 30 * 60 * 1000) {
            continue; // skip duplicate refresh notification
          }
          recentVisitKeys.set(vKey, r.ts.getTime());
          newVisits += 1;
        }
        const payload = describeEventPush(r);
        if (payload) {
          await broadcastPush(payload, r.ev);
        }
      }

      if (newVisits > 0) {
        await checkMilestonesAndSpike(newVisits);
      }
    } catch (e) {
      console.warn('[flow-pulse] async push error:', e.message);
    }
  });
}

async function runDigestCheck() {
  if (!pushReady) return;
  try {
    const subs = await listPushSubs();
    if (!subs.some(s => s.prefs.digest)) return;
    const nowMs = Date.now();
    const last = Number((await getSetting('last_digest_ts')) || '0');
    if (last && nowMs - last < 60 * 60 * 1000) return;
    if (!last) {
      await setSetting('last_digest_ts', String(nowMs));
      return;
    }
    const sinceIso = new Date(nowMs - 60 * 60 * 1000).toISOString();
    const stats = await getStats('1h', sinceIso, new Date(nowMs).toISOString());
    const t = stats.totals;
    await setSetting('last_digest_ts', String(nowMs));
    if (t.visits + t.wordRevealed + t.shareTotal + t.channelClicks === 0) return;
    await broadcastPush(
      {
        title: 'Flow 2027 Hourly Summary',
        body: `${t.visits} visits | ${t.wordRevealed} reveals | ${t.shareTotal} shares | ${t.channelClicks} channel taps`,
        tag: 'flow-digest',
        renotify: true,
        url: '/',
      },
      'digest'
    );
  } catch (e) {
    console.warn('[flow-pulse] digest check error:', e.message);
  }
}

setInterval(runDigestCheck, 15 * 60 * 1000).unref();

async function initDb() {
  if (!DATABASE_URL) {
    console.warn('[flow-pulse] DATABASE_URL not set; running in temporary in-memory mode.');
    return;
  }
  const { Pool } = require('pg');
  const isLocal = /localhost|127\.0\.0\.1/.test(DATABASE_URL);
  pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: isLocal ? false : { rejectUnauthorized: false },
    max: 5,
    idleTimeoutMillis: 30000,
  });
  await pool.query(`
    CREATE TABLE IF NOT EXISTS events (
      id BIGSERIAL PRIMARY KEY,
      ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ev VARCHAR(24) NOT NULL,
      vid VARCHAR(24) NOT NULL,
      lang VARCHAR(4) NOT NULL DEFAULT 'en',
      from_friend BOOLEAN NOT NULL DEFAULT FALSE,
      utm VARCHAR(40) NOT NULL DEFAULT '',
      word VARCHAR(40) NOT NULL DEFAULT '',
      device VARCHAR(16) NOT NULL DEFAULT 'Other',
      in_app BOOLEAN NOT NULL DEFAULT FALSE,
      can_share BOOLEAN
    );
    CREATE INDEX IF NOT EXISTS idx_events_ts ON events (ts DESC);
    CREATE INDEX IF NOT EXISTS idx_events_ev ON events (ev);
    CREATE INDEX IF NOT EXISTS idx_events_vid ON events (vid);
    CREATE TABLE IF NOT EXISTS app_settings (
      key VARCHAR(64) PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      label VARCHAR(64) NOT NULL DEFAULT '',
      prefs JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_ok_at TIMESTAMPTZ
    );
  `);
  console.log('[flow-pulse] Connected to PostgreSQL and verified schema.');
}

async function saveEvents(rows) {
  if (!rows.length) return;
  if (!pool) {
    for (const r of rows) {
      memEvents.push(r);
    }
    if (memEvents.length > MAX_MEM_EVENTS) {
      memEvents.splice(0, memEvents.length - MAX_MEM_EVENTS);
    }
    return;
  }
  const values = [];
  const params = [];
  let idx = 1;
  for (const r of rows) {
    values.push(`($${idx++},$${idx++},$${idx++},$${idx++},$${idx++},$${idx++},$${idx++},$${idx++},$${idx++},$${idx++})`);
    params.push(r.ts.toISOString(), r.ev, r.vid, r.lang, r.from_friend, r.utm, r.word, r.device, r.in_app, r.can_share);
  }
  await pool.query(
    `INSERT INTO events (ts, ev, vid, lang, from_friend, utm, word, device, in_app, can_share) VALUES ${values.join(',')}`,
    params
  );
}

// ---------- Helpers ----------
function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function isHttps(req) {
  return req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted === true;
}

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest();
}

function safeEqual(a, b) {
  const ha = sha256(String(a));
  const hb = sha256(String(b));
  return crypto.timingSafeEqual(ha, hb);
}

function parseDevice(ua) {
  const s = String(ua || '');
  if (/iphone|ipad|ipod/i.test(s)) return 'iPhone';
  if (/android/i.test(s)) return 'Android';
  if (/windows|macintosh|linux|cros/i.test(s)) return 'Desktop';
  return 'Other';
}

function isInAppBrowser(ua) {
  return /whatsapp|instagram|fban|fbav|fb_iab|tiktok|musical_ly|snapchat|line\/|micromessenger/i.test(String(ua || ''));
}

function cleanUtm(v) {
  return String(v || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 40);
}

function cleanWord(v) {
  return String(v || '')
    .toUpperCase()
    .replace(/[^\p{L}\s'-]/gu, '')
    .trim()
    .slice(0, 36);
}

function anonVisitorId(rawVid, ip, ua, tsDate) {
  const day = tsDate.toISOString().slice(0, 10);
  const basis = rawVid ? `v:${String(rawVid).slice(0, 32)}` : `u:${ip}|${String(ua || '').slice(0, 120)}`;
  return crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(`${day}|${basis}`)
    .digest('hex')
    .slice(0, 20);
}

// ---------- Rate limiting ----------
const rateBuckets = new Map();
function allowRate(key, limit, windowMs) {
  const now = Date.now();
  const b = rateBuckets.get(key);
  if (!b || now - b.start > windowMs) {
    rateBuckets.set(key, { start: now, count: 1 });
    return true;
  }
  b.count += 1;
  return b.count <= limit;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateBuckets.entries()) {
    if (now - v.start > 20 * 60 * 1000) rateBuckets.delete(k);
  }
}, 5 * 60 * 1000).unref();

// ---------- Session cookies ----------
function signToken(user) {
  const payload = Buffer.from(
    JSON.stringify({ u: user, exp: Date.now() + SESSION_MAX_AGE_MS })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function getSession(req) {
  const token = parseCookies(req).flow_sid;
  if (!token) return null;
  const dot = token.indexOf('.');
  if (dot === -1) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  if (!safeEqual(sig, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data || !data.u || Date.now() > Number(data.exp || 0)) return null;
    return data;
  } catch (e) {
    return null;
  }
}

// ---------- HTTP helpers ----------
function applyCors(req, res) {
  const origin = req.headers.origin;
  if (!origin) return;
  if (ALLOWED_ORIGINS.includes('*') || ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('payload_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ---------- Analytics aggregation ----------
function parseIso(v) {
  if (!v) return null;
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d : null;
}

function rangeSince(range) {
  const now = Date.now();
  if (range === '1h') return new Date(now - 60 * 60 * 1000);
  if (range === '24h') return new Date(now - 24 * 60 * 60 * 1000);
  if (range === '7d') return new Date(now - 7 * 24 * 60 * 60 * 1000);
  if (range === '30d') return new Date(now - 30 * 24 * 60 * 60 * 1000);
  return null;
}

function aggregateRows(rows, range, fromDate, toDate) {
  const since = fromDate || rangeSince(range);
  const until = toDate || null;
  const spanMs = since && until ? until.getTime() - since.getTime() : null;
  const useHourly = range === '1h' || range === '24h' || (spanMs !== null && spanMs <= 48 * 3600000);

  const totals = {
    visits: 0,
    rawVisits: 0,
    uniqueVisitors: 0,
    nameEntered: 0,
    wordRevealed: 0,
    shareWa: 0,
    shareAny: 0,
    shareTotal: 0,
    shareFallback: 0,
    langToggle: 0,
    channelClicks: 0,
    friendVisits: 0,
    inAppVisits: 0,
  };
  const visitorSet = new Set();
  const sourcesMap = new Map();
  const devicesMap = new Map();
  const wordsMap = new Map();
  const langs = { en: 0, fr: 0 };
  const buckets = new Map();
  const lastVisitByKey = new Map();
  const dupVisits = new Set();
  const VISIT_WINDOW_MS = 30 * 60 * 1000;

  // Pre-seed empty buckets for clean chart continuity
  const now = new Date();
  if (range === '24h' && !fromDate && !toDate) {
    for (let i = 23; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 3600000);
      const key = d.toISOString().slice(0, 13);
      buckets.set(key, { label: key.slice(11, 13) + ':00', visits: 0, reveals: 0, shares: 0 });
    }
  } else if (range === '1h' && !fromDate && !toDate) {
    for (let i = 11; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 5 * 60000);
      const mm = String(Math.floor(d.getUTCMinutes() / 5) * 5).padStart(2, '0');
      const key = d.toISOString().slice(0, 14) + mm;
      buckets.set(key, { label: key.slice(11, 16), visits: 0, reveals: 0, shares: 0 });
    }
  } else if ((range === '7d' || range === '30d') && !fromDate && !toDate) {
    const days = range === '30d' ? 30 : 7;
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 86400000);
      const key = d.toISOString().slice(0, 10);
      buckets.set(key, { label: key.slice(5), visits: 0, reveals: 0, shares: 0 });
    }
  }

  const ordered = rows
    .filter(r => {
      const ts = r.ts instanceof Date ? r.ts : new Date(r.ts);
      if (since && ts < since) return false;
      if (until && ts > until) return false;
      return true;
    })
    .sort((a, b) => new Date(a.ts) - new Date(b.ts));

  for (const r of ordered) {
    const ts = r.ts instanceof Date ? r.ts : new Date(r.ts);
    let key, label;
    if (range === '1h' && !fromDate && !toDate) {
      const mm = String(Math.floor(ts.getUTCMinutes() / 5) * 5).padStart(2, '0');
      key = ts.toISOString().slice(0, 14) + mm;
      label = key.slice(11, 16);
    } else if (useHourly) {
      key = ts.toISOString().slice(0, 13);
      label = key.slice(11, 13) + ':00';
    } else {
      key = ts.toISOString().slice(0, 10);
      label = key.slice(5);
    }
    if (!buckets.has(key)) {
      buckets.set(key, { label, visits: 0, reveals: 0, shares: 0 });
    }
    const b = buckets.get(key);
    visitorSet.add(r.vid);

    if (r.ev === 'visit') {
      totals.rawVisits += 1;
      const vKey = `${r.vid}|${r.from_friend ? 1 : 0}|${r.utm || ''}`;
      const prevTs = lastVisitByKey.get(vKey);
      if (prevTs !== undefined && ts.getTime() - prevTs < VISIT_WINDOW_MS) {
        dupVisits.add(r);
        continue;
      }
      lastVisitByKey.set(vKey, ts.getTime());
      totals.visits += 1;
      b.visits += 1;
      if (r.from_friend) totals.friendVisits += 1;
      if (r.in_app) totals.inAppVisits += 1;
      const src = r.utm || (r.from_friend ? 'friend_link' : 'direct');
      sourcesMap.set(src, (sourcesMap.get(src) || 0) + 1);
      devicesMap.set(r.device || 'Other', (devicesMap.get(r.device || 'Other') || 0) + 1);
      if (r.lang === 'fr') langs.fr += 1;
      else langs.en += 1;
    } else if (r.ev === 'name_entered') {
      totals.nameEntered += 1;
    } else if (r.ev === 'word_revealed') {
      totals.wordRevealed += 1;
      b.reveals += 1;
      if (r.word) wordsMap.set(r.word, (wordsMap.get(r.word) || 0) + 1);
    } else if (r.ev === 'share_wa') {
      totals.shareWa += 1;
      totals.shareTotal += 1;
      b.shares += 1;
    } else if (r.ev === 'share_any') {
      totals.shareAny += 1;
      totals.shareTotal += 1;
      b.shares += 1;
    } else if (r.ev === 'share_fallback') {
      totals.shareFallback += 1;
    } else if (r.ev === 'lang_toggle') {
      totals.langToggle += 1;
    } else if (r.ev === 'channel_click') {
      totals.channelClicks += 1;
    }
  }

  totals.uniqueVisitors = visitorSet.size;
  const pct = (num, den) => (den > 0 ? Math.round((num / den) * 100) : 0);
  const sortTop = (map, max) =>
    [...map.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, max)
      .map(([name, count]) => ({ name, count }));

  const recent = ordered
    .filter(r => !dupVisits.has(r))
    .slice(-30)
    .reverse()
    .map(r => ({
      ts: (r.ts instanceof Date ? r.ts : new Date(r.ts)).toISOString(),
      ev: r.ev,
      lang: r.lang,
      from_friend: r.from_friend,
      utm: r.utm,
      word: r.word,
      device: r.device,
      in_app: r.in_app,
    }));

  const series = [...buckets.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, v]) => v);

  return {
    mode: pool ? 'postgres' : 'memory',
    range,
    granularity: range === '1h' && !fromDate && !toDate ? '5m' : useHourly ? 'hour' : 'day',
    generatedAt: now.toISOString(),
    totals,
    rates: {
      completionPct: pct(totals.wordRevealed, totals.visits),
      sharePct: pct(totals.shareTotal, totals.wordRevealed),
      channelPct: pct(totals.channelClicks, totals.wordRevealed),
      friendPct: pct(totals.friendVisits, totals.visits),
      inAppPct: pct(totals.inAppVisits, totals.visits),
    },
    series,
    sources: sortTop(sourcesMap, 12),
    devices: sortTop(devicesMap, 6),
    languages: langs,
    words: sortTop(wordsMap, 48),
    recent,
  };
}

async function fetchEventsRaw(fromDate, toDate, maxRows) {
  if (!pool) return memEvents;
  const conds = [];
  const params = [];
  if (fromDate) {
    params.push(fromDate.toISOString());
    conds.push(`ts >= $${params.length}`);
  }
  if (toDate) {
    params.push(toDate.toISOString());
    conds.push(`ts <= $${params.length}`);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  params.push(maxRows);
  const res = await pool.query(
    `SELECT ts, ev, vid, lang, from_friend, utm, word, device, in_app FROM events ${where} ORDER BY ts DESC LIMIT $${params.length}`,
    params
  );
  return res.rows;
}

async function getStats(range, fromParam, toParam) {
  const allowed = new Set(['1h', '24h', '7d', '30d', 'all', 'custom']);
  const fromDate = parseIso(fromParam);
  const toDate = parseIso(toParam);
  const r = fromDate || toDate ? 'custom' : (allowed.has(range) ? range : '7d');
  const since = fromDate || rangeSince(r);
  const rows = await fetchEventsRaw(since, toDate, 50000);
  return aggregateRows(rows, r, fromDate, toDate);
}

function csvCell(v) {
  let s = String(v == null ? '' : v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  if (/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

async function queryActivity(params, maxExport) {
  const fromDate = parseIso(params.get('from'));
  const toDate = parseIso(params.get('to'));
  const evFilter = params.get('ev') || '';
  const deviceFilter = params.get('device') || '';
  const langFilter = params.get('lang') || '';
  const inAppFilter = params.get('in_app') || '';
  const qFilter = (params.get('q') || '').trim().toLowerCase();
  const dedupe = params.get('dedupe') !== '0';
  const page = Math.max(1, parseInt(params.get('page') || '1', 10) || 1);
  const allowedLimits = new Set([10, 20, 50, 100]);
  const rawLimit = parseInt(params.get('limit') || '20', 10) || 20;
  const limit = allowedLimits.has(rawLimit) ? rawLimit : 20;

  // Fetch window slightly wider on `from` so dedupe accurately catches visits right across the edge
  const rows = await fetchEventsRaw(fromDate, toDate, 50000);
  const ordered = rows
    .filter(r => {
      const ts = r.ts instanceof Date ? r.ts : new Date(r.ts);
      if (fromDate && ts < fromDate) return false;
      if (toDate && ts > toDate) return false;
      return true;
    })
    .sort((a, b) => new Date(a.ts) - new Date(b.ts));

  const lastVisitByKey = new Map();
  const VISIT_WINDOW_MS = 30 * 60 * 1000;
  const filtered = [];
  for (const r of ordered) {
    const ts = r.ts instanceof Date ? r.ts : new Date(r.ts);
    let isDup = false;
    if (r.ev === 'visit') {
      const vKey = `${r.vid}|${r.from_friend ? 1 : 0}|${r.utm || ''}`;
      const prevTs = lastVisitByKey.get(vKey);
      if (prevTs !== undefined && ts.getTime() - prevTs < VISIT_WINDOW_MS) {
        isDup = true;
      } else {
        lastVisitByKey.set(vKey, ts.getTime());
      }
    }
    if (dedupe && isDup) continue;
    if (evFilter && ALLOWED_EVENTS.has(evFilter) && r.ev !== evFilter) continue;
    if (deviceFilter && r.device !== deviceFilter) continue;
    if (langFilter && (langFilter === 'fr' ? r.lang !== 'fr' : r.lang !== 'en')) continue;
    if (inAppFilter === '1' && !r.in_app) continue;
    if (inAppFilter === '0' && r.in_app) continue;
    const src = r.utm || (r.from_friend ? 'friend_link' : 'direct');
    if (qFilter) {
      const hay = `${r.word || ''} ${src} ${r.ev} ${r.device || ''}`.toLowerCase();
      if (!hay.includes(qFilter)) continue;
    }
    filtered.push({
      ts: ts.toISOString(),
      ev: r.ev,
      lang: r.lang,
      from_friend: r.from_friend,
      utm: r.utm,
      src,
      word: r.word || '',
      device: r.device || 'Other',
      in_app: Boolean(r.in_app),
      dup: isDup,
    });
  }

  filtered.reverse();
  const total = filtered.length;
  if (maxExport) {
    return { total, items: filtered.slice(0, maxExport) };
  }
  const pages = Math.max(1, Math.ceil(total / limit));
  const safePage = Math.min(page, pages);
  const start = (safePage - 1) * limit;
  return {
    total,
    page: safePage,
    limit,
    pages,
    items: filtered.slice(start, start + limit),
  };
}

// ---------- Request Router ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  if (p === '/api/event') applyCors(req, res);

  if (req.method === 'OPTIONS' && p === '/api/event') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && p === '/health') {
    return sendJson(res, 200, { ok: true, db: pool ? 'postgres' : 'memory', push: pushReady });
  }

  if (req.method === 'GET' && p === '/manifest.webmanifest') {
    res.writeHead(200, {
      'Content-Type': 'application/manifest+json; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(MANIFEST_JSON);
    return;
  }

  if (req.method === 'GET' && p === '/sw.js') {
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Service-Worker-Allowed': '/',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(SW_JS);
    return;
  }

  if (req.method === 'GET' && p.startsWith('/icons/')) {
    const name = p.slice('/icons/'.length);
    if (!ICON_FILES.has(name)) return sendJson(res, 404, { error: 'not_found' });
    const fp = path.join(__dirname, 'icons', name);
    fs.readFile(fp, (err, buf) => {
      if (err) return sendJson(res, 404, { error: 'not_found' });
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Cache-Control': 'public, max-age=604800, immutable',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(buf);
    });
    return;
  }

  if (req.method === 'GET' && (p === '/' || p === '/dashboard')) {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(DASHBOARD_HTML);
    return;
  }

  if (req.method === 'POST' && p === '/api/event') {
    const ip = clientIp(req);
    if (!allowRate(`ev:${ip}`, 150, 60 * 1000)) {
      return sendJson(res, 429, { error: 'rate_limited' });
    }
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw || '{}');
      const items = Array.isArray(body.events) ? body.events : [body];
      if (!items.length || items.length > 30) {
        return sendJson(res, 400, { error: 'invalid_batch' });
      }
      const ua = req.headers['user-agent'] || '';
      const device = parseDevice(ua);
      const inApp = isInAppBrowser(ua);
      const nowMs = Date.now();
      const rows = [];

      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const ev = String(item.ev || '');
        if (!ALLOWED_EVENTS.has(ev)) continue;
        let tsMs = Number(item.ts);
        if (!Number.isFinite(tsMs) || tsMs > nowMs + 5 * 60 * 1000 || tsMs < nowMs - 7 * 24 * 60 * 60 * 1000) {
          tsMs = nowMs;
        }
        const ts = new Date(tsMs);
        rows.push({
          ts,
          ev,
          vid: anonVisitorId(item.vid, ip, ua, ts),
          lang: item.lang === 'fr' ? 'fr' : 'en',
          from_friend: Boolean(item.from_friend),
          utm: cleanUtm(item.utm),
          word: ev === 'word_revealed' || ev.startsWith('share_') || ev === 'channel_click' ? cleanWord(item.word) : '',
          device,
          in_app: inApp,
          can_share: typeof item.can_share === 'boolean' ? item.can_share : null,
        });
      }

      if (rows.length) {
        await saveEvents(rows);
        handlePushForEvents(rows);
      }
      return sendJson(res, 202, { ok: true, accepted: rows.length });
    } catch (e) {
      if (e && e.message === 'payload_too_large') return sendJson(res, 413, { error: 'payload_too_large' });
      return sendJson(res, 400, { error: 'bad_request' });
    }
  }

  if (req.method === 'POST' && p === '/api/login') {
    if (!ADMIN_PASS) {
      return sendJson(res, 503, { error: 'Server ADMIN_PASS is not configured.' });
    }
    const ip = clientIp(req);
    if (!allowRate(`login:${ip}`, 8, 15 * 60 * 1000)) {
      return sendJson(res, 429, { error: 'Too many login attempts. Wait 15 minutes.' });
    }
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      const u = String(body.username || '').trim();
      const pw = String(body.password || '');
      if (safeEqual(u, ADMIN_USER) && safeEqual(pw, ADMIN_PASS)) {
        const token = signToken(ADMIN_USER);
        const sec = isHttps(req) ? '; Secure' : '';
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Set-Cookie': `flow_sid=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${sec}`,
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ ok: true, user: ADMIN_USER }));
        return;
      }
      return sendJson(res, 401, { error: 'Invalid username or password.' });
    } catch (e) {
      return sendJson(res, 400, { error: 'Bad request.' });
    }
  }

  if (req.method === 'POST' && p === '/api/logout') {
    const sec = isHttps(req) ? '; Secure' : '';
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': `flow_sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${sec}`,
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === 'GET' && p === '/api/me') {
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: 'unauthorized' });
    return sendJson(res, 200, { ok: true, user: session.u });
  }

  if (req.method === 'GET' && p === '/api/stats') {
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: 'unauthorized' });
    try {
      const stats = await getStats(
        url.searchParams.get('range') || '7d',
        url.searchParams.get('from'),
        url.searchParams.get('to')
      );
      return sendJson(res, 200, stats);
    } catch (e) {
      console.error('[flow-pulse] stats error:', e.message);
      return sendJson(res, 500, { error: 'db_error' });
    }
  }

  if (req.method === 'GET' && p === '/api/events') {
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: 'unauthorized' });
    try {
      const data = await queryActivity(url.searchParams, 0);
      return sendJson(res, 200, data);
    } catch (e) {
      console.error('[flow-pulse] events error:', e.message);
      return sendJson(res, 500, { error: 'db_error' });
    }
  }

  if (req.method === 'GET' && p === '/api/events.csv') {
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: 'unauthorized' });
    try {
      const data = await queryActivity(url.searchParams, 10000);
      const header = 'timestamp,event,word,source,device,in_app,lang,from_friend,duplicate_visit';
      const lines = data.items.map(r =>
        [r.ts, r.ev, r.word, r.src, r.device, r.in_app ? 'yes' : 'no', r.lang, r.from_friend ? 'yes' : 'no', r.dup ? 'yes' : 'no']
          .map(csvCell)
          .join(',')
      );
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="flow2027-events.csv"',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end([header, ...lines].join('\n'));
      return;
    } catch (e) {
      console.error('[flow-pulse] csv error:', e.message);
      return sendJson(res, 500, { error: 'db_error' });
    }
  }

  if (req.method === 'GET' && p === '/api/push/key') {
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: 'unauthorized' });
    return sendJson(res, 200, { enabled: pushReady, publicKey: pushReady ? vapidPublicKey : '' });
  }

  if (req.method === 'GET' && p === '/api/push/status') {
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: 'unauthorized' });
    try {
      const endpoint = url.searchParams.get('endpoint') || '';
      const subs = await listPushSubs();
      const mine = endpoint ? subs.find(s => s.endpoint === endpoint) : null;
      return sendJson(res, 200, {
        enabled: pushReady,
        totalDevices: subs.length,
        subscribed: Boolean(mine),
        label: mine ? mine.label : '',
        prefs: mine ? mine.prefs : DEFAULT_PUSH_PREFS,
        devices: subs.map(s => ({
          label: s.label || 'Unnamed device',
          created_at: s.created_at,
          last_ok_at: s.last_ok_at,
          isCurrent: Boolean(endpoint && s.endpoint === endpoint),
        })),
      });
    } catch (e) {
      return sendJson(res, 500, { error: 'push_status_error' });
    }
  }

  if (req.method === 'POST' && p === '/api/push/subscribe') {
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: 'unauthorized' });
    if (!pushReady) return sendJson(res, 503, { error: 'Push notifications are not enabled on server.' });
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      const sub = body.subscription;
      if (!sub || typeof sub.endpoint !== 'string' || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
        return sendJson(res, 400, { error: 'invalid_subscription' });
      }
      if (!/^https:\/\//i.test(sub.endpoint)) {
        return sendJson(res, 400, { error: 'invalid_endpoint' });
      }
      const saved = await upsertPushSub(sub, body.label || parseDevice(req.headers['user-agent'] || ''), body.prefs);
      return sendJson(res, 200, { ok: true, prefs: saved.prefs, label: saved.label });
    } catch (e) {
      return sendJson(res, 400, { error: 'bad_request' });
    }
  }

  if (req.method === 'POST' && p === '/api/push/prefs') {
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: 'unauthorized' });
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      if (!body.endpoint) return sendJson(res, 400, { error: 'missing_endpoint' });
      const ok = await updatePushPrefs(body.endpoint, body.prefs, body.label);
      if (!ok) return sendJson(res, 404, { error: 'subscription_not_found' });
      return sendJson(res, 200, { ok: true, prefs: sanitizePrefs(body.prefs) });
    } catch (e) {
      return sendJson(res, 400, { error: 'bad_request' });
    }
  }

  if (req.method === 'POST' && p === '/api/push/unsubscribe') {
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: 'unauthorized' });
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      if (!body.endpoint) return sendJson(res, 400, { error: 'missing_endpoint' });
      await deletePushSub(body.endpoint);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 400, { error: 'bad_request' });
    }
  }

  if (req.method === 'POST' && p === '/api/push/test') {
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: 'unauthorized' });
    if (!pushReady) return sendJson(res, 503, { error: 'Push not ready.' });
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      const result = await broadcastPush(
        {
          title: 'Flow Pulse Test Alert',
          body: 'Push notifications are working on this device.',
          tag: 'flow-test',
          renotify: true,
          url: '/',
        },
        null,
        body.endpoint || null
      );
      return sendJson(res, 200, { ok: true, ...result });
    } catch (e) {
      return sendJson(res, 500, { error: 'test_failed' });
    }
  }

  if (req.method === 'POST' && p === '/api/push/send') {
    const session = getSession(req);
    if (!session) return sendJson(res, 401, { error: 'unauthorized' });
    if (!pushReady) return sendJson(res, 503, { error: 'Push not ready.' });
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      const title = String(body.title || 'Flow Pulse').trim().slice(0, 80);
      const text = String(body.body || '').trim().slice(0, 200);
      if (!text) return sendJson(res, 400, { error: 'Message body is required.' });
      const result = await broadcastPush(
        { title, body: text, tag: 'flow-custom-' + Date.now(), renotify: true, url: '/' },
        null,
        null
      );
      return sendJson(res, 200, { ok: true, ...result });
    } catch (e) {
      return sendJson(res, 400, { error: 'send_failed' });
    }
  }

  sendJson(res, 404, { error: 'not_found' });
});

initDb()
  .then(() => initPush())
  .then(() => {
    server.listen(PORT, '0.0.0.0', () => {
      console.log(`[flow-pulse] Listening on http://0.0.0.0:${PORT}/ (${pool ? 'postgres' : 'memory'}, push:${pushReady ? 'on' : 'off'})`);
    });
  })
  .catch(err => {
    console.error('[flow-pulse] Fatal DB init error:', err);
    process.exit(1);
  });
