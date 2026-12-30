# Flow 2027 Pulse (Analytics Web Service + Login Dashboard)

Private companion service for `flow-ltd2027.onrender.com`. Accepts tiny anonymized event pings from the offline-first static app and serves a password-protected login dashboard.

## Deploy on Render

1. Create a free **PostgreSQL** database on Render (or Neon / Supabase) and copy its **External/Internal Database URL**.
2. In Render, click **New +** -> **Web Service** and connect `flowplatform01/flow2027`.
3. Settings:
   - **Name:** `flow-ltd2027-pulse`
   - **Branch:** `main`
   - **Root Directory:** `analytics`
   - **Runtime:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** `Free`
4. Add **Environment Variables**:
   - `ADMIN_USER`: your chosen username
   - `ADMIN_PASS`: a strong password
   - `SESSION_SECRET`: a long random string
   - `DATABASE_URL`: your Postgres connection string
   - `ALLOWED_ORIGINS`: `https://flow-ltd2027.onrender.com` (add your custom domain later, comma-separated)
   - *(Optional)* `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` — if omitted, VAPID keys are generated automatically and saved in Postgres (`app_settings`).
5. Deploy, copy your Web Service URL (e.g. `https://flow-ltd2027-pulse.onrender.com`), and set `TRACK_URL` in the root `index.html` to `https://<your-service-url>/api/event`.

## PWA & Push Notifications

- Installable on **Android (Chrome)**, **PC (Chrome/Edge)**, and **iOS 16.4+ (Safari -> Share -> Add to Home Screen)**.
- Click **Push Alerts** inside the dashboard header to enable VAPID push notifications on each device, pick which events trigger alerts (visits, reveals, WhatsApp shares, channel follows, milestones, traffic surges, hourly summaries), send a test ping, or send a custom alert to all your installed devices.

## Local test (no Postgres required)

```bash
cd analytics
ADMIN_USER=admin ADMIN_PASS=demo1234 SESSION_SECRET=local-dev-secret npm start
```

Open `http://127.0.0.1:4180/`. Without `DATABASE_URL`, it runs in temporary in-memory mode (clearly labeled in the dashboard).
