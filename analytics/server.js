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

if (!ADMIN_PASS) {
  console.warn('[flow-pulse] WARNING: ADMIN_PASS is not set. Login will be disabled until configured.');
}
if (!process.env.SESSION_SECRET) {
  console.warn('[flow-pulse] WARNING: SESSION_SECRET not set; using temporary secret (sessions reset on restart).');
}

// ---------- Storage (Postgres in production, in-memory for local dev) ----------
let pool = null;
const memEvents = [];
const MAX_MEM_EVENTS = 50000;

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
    return sendJson(res, 200, { ok: true, db: pool ? 'postgres' : 'memory' });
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

      if (rows.length) await saveEvents(rows);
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

  sendJson(res, 404, { error: 'not_found' });
});

initDb()
  .then(() => {
    server.listen(PORT, '0.0.0.0', () => {
      console.log(`[flow-pulse] Listening on http://0.0.0.0:${PORT}/ (${pool ? 'postgres' : 'memory'})`);
    });
  })
  .catch(err => {
    console.error('[flow-pulse] Fatal DB init error:', err);
    process.exit(1);
  });
