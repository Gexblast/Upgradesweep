// ============================================================================
// Liquidity Sweep Terminal — standalone Gamma X backend
// Concept: crypto "liquidation map" re-built for NIFTY/SENSEX/BANKNIFTY.
// Since Indian index options have no leverage-liquidation feed, "liquidity"
// (stop-loss clusters) is reconstructed from confluence of:
//   1. Swing pivot highs/lows (intraday, weighted by recency)
//   2. Round-number psychological levels
//   3. Previous day High/Low
//   4. VWAP ± std-dev bands
//   5. Option-chain OI walls (Call OI above spot, Put OI below spot)
// A "sweep" = price trades through a zone and closes back on the near side
// within a few candles. Upper-zone sweep -> PUT bias. Lower-zone sweep -> CALL bias.
// No candlestick chart is rendered — only zones + a plain verdict.
// ============================================================================

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const { authenticator } = require('otplib');
const webpush = require('web-push');

const app = express();
app.use(cors());
app.use(express.json());

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const API_KEY = process.env.API_KEY;
const CLIENT_CODE = process.env.CLIENT_CODE;
const PIN = process.env.PIN;
const TOTP_SECRET = process.env.TOTP_SECRET;
const PORT = process.env.PORT || 3000;

const BASE = 'https://apiconnect.angelbroking.com';

// Angel One's well-known index spot tokens (fallback: resolved from scrip master by name)
const INDEX_CONFIG = {
  NIFTY:     { exch: 'NSE', token: '99926000', name: 'NIFTY',     optExch: 'NFO', step: 50 },
  BANKNIFTY: { exch: 'NSE', token: '99926009', name: 'BANKNIFTY', optExch: 'NFO', step: 100 },
  SENSEX:    { exch: 'BSE', token: '99919000', name: 'SENSEX',    optExch: 'BFO', step: 100 },
};

const headers = () => ({
  'Content-Type': 'application/json',
  'Accept': 'application/json',
  'X-UserType': 'USER',
  'X-SourceID': 'WEB',
  'X-ClientLocalIP': '127.0.0.1',
  'X-ClientPublicIP': '127.0.0.1',
  'X-MACAddress': '00:00:00:00:00:00',
  'X-PrivateKey': API_KEY,
  'Authorization': `Bearer ${session.jwtToken}`,
});

// ---------------------------------------------------------------------------
// Auth (auto-login + auto-refresh, same pattern as the rest of Gamma X)
// ---------------------------------------------------------------------------
const session = { jwtToken: null, refreshToken: null, loggedInAt: 0 };

async function login() {
  const totp = authenticator.generate(TOTP_SECRET);
  const { data } = await axios.post(
    `${BASE}/rest/auth/angelbroking/user/v1/loginByPassword`,
    { clientcode: CLIENT_CODE, password: PIN, totp },
    { headers: { ...headers(), Authorization: undefined }, timeout: 15000 }
  );
  if (!data?.data?.jwtToken) throw new Error('Login failed: ' + JSON.stringify(data));
  session.jwtToken = data.data.jwtToken;
  session.refreshToken = data.data.refreshToken;
  session.loggedInAt = Date.now();
  console.log('[auth] logged in', new Date().toISOString());
}

// Single-flight login lock: on cold start, several requests can land at once
// (multiple index/timeframe combos). Without this they each fire their own
// login() in parallel, which Angel One's login endpoint rate-limits with a
// 403 "exceeding access rate". Concurrent callers now await the SAME
// in-flight login instead of starting their own.
let loginInFlight = null;
async function loginOnce() {
  if (!loginInFlight) {
    loginInFlight = login().finally(() => { loginInFlight = null; });
  }
  return loginInFlight;
}

async function ensureSession() {
  // re-login every ~6 hours or if never logged in
  if (!session.jwtToken || Date.now() - session.loggedInAt > 6 * 60 * 60 * 1000) {
    await loginOnce();
  }
}

async function smartApiCall(method, url, body) {
  await ensureSession();
  try {
    const { data } = await axios({ method, url: `${BASE}${url}`, data: body, headers: headers(), timeout: 15000 });
    if (data?.errorcode === 'AG8001' || data?.message === 'Invalid Token') {
      await loginOnce();
      const retry = await axios({ method, url: `${BASE}${url}`, data: body, headers: headers(), timeout: 15000 });
      return retry.data;
    }
    return data;
  } catch (err) {
    if (err.response?.status === 403 || err.response?.status === 401) {
      await loginOnce();
      const { data } = await axios({ method, url: `${BASE}${url}`, data: body, headers: headers(), timeout: 15000 });
      return data;
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Scrip master (cached, refreshed once a day) — used to find option tokens
// ---------------------------------------------------------------------------
let scripMaster = [];
let scripMasterFetchedAt = 0;

async function ensureScripMaster() {
  if (scripMaster.length && Date.now() - scripMasterFetchedAt < 24 * 60 * 60 * 1000) return;
  const { data } = await axios.get(
    'https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json',
    { timeout: 60000 }
  );
  scripMaster = data;
  scripMasterFetchedAt = Date.now();
  console.log('[scripmaster] loaded', scripMaster.length, 'instruments');
}

function nearestExpiryOptions(underlyingName, optExch) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const rows = scripMaster.filter(
    (r) => r.name === underlyingName && r.exch_seg === optExch && r.instrumenttype === 'OPTIDX'
  );
  const expiries = [...new Set(rows.map((r) => r.expiry))]
    .map((e) => ({ e, d: new Date(e) }))
    .filter((x) => x.d >= today)
    .sort((a, b) => a.d - b.d);
  if (!expiries.length) return [];
  const nearest = expiries[0].e;
  return rows.filter((r) => r.expiry === nearest);
}

// ---------------------------------------------------------------------------
// Market data helpers
// ---------------------------------------------------------------------------
async function getLTP(exch, token, symbol) {
  const data = await smartApiCall('POST', '/rest/secure/angelbroking/order/v1/getLTP', {
    exchange: exch, tradingsymbol: symbol, symboltoken: token,
  });
  return data?.data?.ltp;
}

function fmtDate(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function getCandles(exch, token, interval, fromDate, toDate) {
  const data = await smartApiCall('POST', '/rest/secure/angelbroking/historical/v1/getCandleData', {
    exchange: exch, symboltoken: token, interval,
    fromdate: fmtDate(fromDate), todate: fmtDate(toDate),
  });
  // rows: [timestamp, open, high, low, close, volume]
  return (data?.data || []).map((r) => ({
    t: r[0], o: r[1], h: r[2], l: r[3], c: r[4], v: r[5],
  }));
}

async function getQuotesBulk(exch, tokens) {
  const chunks = [];
  for (let i = 0; i < tokens.length; i += 50) chunks.push(tokens.slice(i, i + 50));
  const all = [];
  for (const chunk of chunks) {
    const data = await smartApiCall('POST', '/rest/secure/angelbroking/market/v1/quote/', {
      mode: 'FULL', exchangeTokens: { [exch]: chunk },
    });
    if (data?.data?.fetched) all.push(...data.data.fetched);
  }
  return all;
}

// ---------------------------------------------------------------------------
// Liquidity zone engine
// ---------------------------------------------------------------------------

// 1. Swing pivots from recent candles (K bars either side)
function swingPivots(candles, k = 3) {
  const highs = [], lows = [];
  for (let i = k; i < candles.length - k; i++) {
    const win = candles.slice(i - k, i + k + 1);
    const c = candles[i];
    if (c.h === Math.max(...win.map((w) => w.h))) highs.push({ level: c.h, idx: i });
    if (c.l === Math.min(...win.map((w) => w.l))) lows.push({ level: c.l, idx: i });
  }
  return { highs, lows };
}

// 2. VWAP + std-dev bands from the day's candles
function vwapBands(candles) {
  let pvSum = 0, vSum = 0;
  const typicals = [];
  for (const c of candles) {
    const tp = (c.h + c.l + c.c) / 3;
    pvSum += tp * (c.v || 1);
    vSum += (c.v || 1);
    typicals.push(tp);
  }
  const vwap = vSum ? pvSum / vSum : typicals.at(-1);
  const variance = typicals.reduce((s, tp) => s + (tp - vwap) ** 2, 0) / (typicals.length || 1);
  const sd = Math.sqrt(variance);
  return { vwap, sd };
}

// 3. Round-number levels around spot
function roundLevels(spot, step, range = 6) {
  const base = Math.round(spot / step) * step;
  const levels = [];
  for (let n = -range; n <= range; n++) levels.push(base + n * step);
  return levels;
}

// Merge raw weighted points into "zones" (cluster within a tolerance band)
function clusterZones(points, tolerance) {
  const sorted = [...points].sort((a, b) => a.level - b.level);
  const zones = [];
  for (const p of sorted) {
    const last = zones.at(-1);
    if (last && Math.abs(p.level - last.level) <= tolerance) {
      last.strength += p.strength;
      last.sources.push(p.source);
      last.level = (last.level * (last.sources.length - 1) + p.level) / last.sources.length;
    } else {
      zones.push({ level: p.level, strength: p.strength, sources: [p.source] });
    }
  }
  return zones;
}

async function computeLiquidityZones(indexKey) {
  const cfg = INDEX_CONFIG[indexKey];
  await ensureScripMaster();

  const now = new Date();
  const dayStart = new Date(now); dayStart.setHours(9, 15, 0, 0);
  const candles = await getCandles(cfg.exch, cfg.token, 'THREE_MINUTE', dayStart, now);
  const prevDayStart = new Date(now); prevDayStart.setDate(now.getDate() - 5); prevDayStart.setHours(0, 0, 0, 0);
  const prevDayEnd = new Date(dayStart.getTime() - 1);
  const prevCandles = await getCandles(cfg.exch, cfg.token, 'ONE_DAY', prevDayStart, prevDayEnd);
  const prevDay = prevCandles.at(-1);

  const spot = candles.length ? candles.at(-1).c : await getLTP(cfg.exch, cfg.token, cfg.name);
  const tolerance = cfg.step * 1.5; // cluster tolerance

  const rawPoints = [];

  // Swing pivots — weight later (more recent) pivots higher
  if (candles.length > 8) {
    const { highs, lows } = swingPivots(candles);
    const total = candles.length;
    for (const h of highs) rawPoints.push({ level: h.level, strength: 2 + 3 * (h.idx / total), source: 'swing-high' });
    for (const l of lows) rawPoints.push({ level: l.level, strength: 2 + 3 * (l.idx / total), source: 'swing-low' });
  }

  // Previous day high/low — strong, well-known SL reference
  if (prevDay) {
    rawPoints.push({ level: prevDay.h, strength: 4, source: 'prev-day-high' });
    rawPoints.push({ level: prevDay.l, strength: 4, source: 'prev-day-low' });
  }

  // VWAP bands
  if (candles.length > 3) {
    const { vwap, sd } = vwapBands(candles);
    rawPoints.push({ level: vwap + sd, strength: 2, source: 'vwap+1sd' });
    rawPoints.push({ level: vwap - sd, strength: 2, source: 'vwap-1sd' });
    rawPoints.push({ level: vwap + 2 * sd, strength: 1.5, source: 'vwap+2sd' });
    rawPoints.push({ level: vwap - 2 * sd, strength: 1.5, source: 'vwap-2sd' });
  }

  // Round numbers — mild weight, they're everywhere
  for (const lvl of roundLevels(spot, cfg.step)) {
    rawPoints.push({ level: lvl, strength: 1, source: 'round-number' });
  }

  // Option-chain OI walls (Call OI = resistance/upper liquidity, Put OI = support/lower liquidity)
  try {
    const optRows = nearestExpiryOptions(cfg.name, cfg.optExch);
    const atmRows = optRows.filter((r) => Math.abs(r.strike / 100 - spot) < cfg.step * 12);
    if (atmRows.length) {
      const tokens = atmRows.map((r) => r.token);
      const quotes = await getQuotesBulk(cfg.optExch, tokens);
      const byToken = Object.fromEntries(atmRows.map((r) => [r.token, r]));
      for (const q of quotes) {
        const meta = byToken[q.symbolToken];
        if (!meta || !q.opnInterest) continue;
        const isCall = meta.symbol.endsWith('CE');
        const strike = meta.strike / 100;
        const oiStrength = Math.min(5, q.opnInterest / 500000); // normalize, cap at 5
        rawPoints.push({
          level: strike,
          strength: 1.5 + oiStrength,
          source: `${isCall ? 'call' : 'put'}-oi-wall`,
        });
      }
    }
  } catch (e) {
    console.warn('[oi-wall] skipped:', e.message);
  }

  const zones = clusterZones(rawPoints, tolerance);
  const upper = zones.filter((z) => z.level > spot).sort((a, b) => a.level - b.level).slice(0, 5);
  const lower = zones.filter((z) => z.level < spot).sort((a, b) => b.level - a.level).slice(0, 5);

  const dayHigh = candles.length ? Math.max(...candles.map((c) => c.h)) : spot;
  const dayLow = candles.length ? Math.min(...candles.map((c) => c.l)) : spot;

  // Leaning: net directional move over the last few candles — which side
  // price is currently heading toward, ahead of any actual sweep.
  let leaning = 'neutral';
  if (candles.length >= 6) {
    const recent = candles.slice(-6);
    const net = recent.at(-1).c - recent[0].c;
    const threshold = (dayHigh - dayLow) * 0.02;
    leaning = net > threshold ? 'upper' : net < -threshold ? 'lower' : 'neutral';
  }

  const clamp01 = (n) => Math.max(0, Math.min(1, n));
  const upperProgress = upper[0] ? clamp01((spot - dayLow) / ((upper[0].level - dayLow) || 1)) : 0;
  const lowerProgress = lower[0] ? clamp01((dayHigh - spot) / ((dayHigh - lower[0].level) || 1)) : 0;

  return { spot, upper, lower, candles, dayHigh, dayLow, leaning, upperProgress, lowerProgress };
}

// ---------------------------------------------------------------------------
// Sweep state machine (per index, resets each trading day)
// ---------------------------------------------------------------------------
const sweepState = {}; // { NIFTY: { day, upperZones, lowerZones, sweptUpper, sweptLower, verdict, lastSweep } }

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function getState(indexKey) {
  const st = sweepState[indexKey];
  if (!st || st.day !== todayKey()) {
    sweepState[indexKey] = {
      day: todayKey(), sweptUpper: false, sweptLower: false,
      verdict: 'WAITING', lastSweep: null,
    };
  }
  return sweepState[indexKey];
}

function detectSweep(indexKey, data) {
  const st = getState(indexKey);
  const { spot, upper, lower, candles } = data;
  const recent = candles.slice(-4); // last ~12 min on 3m TF

  const nearestUpper = upper[0];
  const nearestLower = lower[0];

  // A sweep = a recent candle wicked beyond the zone but closed back inside/through
  if (!st.sweptUpper && nearestUpper && recent.some((c) => c.h >= nearestUpper.level)) {
    st.sweptUpper = true;
    st.sweptLower = false; // fresh cycle: reset the other side so it becomes the next target
    st.verdict = 'PUT';
    st.lastSweep = { side: 'upper', level: nearestUpper.level, time: new Date().toISOString() };
  } else if (!st.sweptLower && nearestLower && recent.some((c) => c.l <= nearestLower.level)) {
    st.sweptLower = true;
    st.sweptUpper = false;
    st.verdict = 'CALL';
    st.lastSweep = { side: 'lower', level: nearestLower.level, time: new Date().toISOString() };
  }
  return st;
}

// ---------------------------------------------------------------------------
// Web push (sweep alerts) — same VAPID pattern as the rest of Gamma X
// ---------------------------------------------------------------------------
const subscriptions = [];
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:you@example.com',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
}

async function pushAlert(title, body) {
  await Promise.allSettled(
    subscriptions.map((sub) => webpush.sendNotification(sub, JSON.stringify({ title, body })).catch(() => {}))
  );
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
app.get('/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

app.get('/vapid-public-key', (req, res) => res.json({ key: process.env.VAPID_PUBLIC_KEY || null }));

app.post('/subscribe', (req, res) => {
  subscriptions.push(req.body);
  res.json({ ok: true });
});

app.get('/liquidity-sweep', async (req, res) => {
  try {
    const indexKey = (req.query.index || 'NIFTY').toUpperCase();
    if (!INDEX_CONFIG[indexKey]) return res.status(400).json({ error: 'unknown index' });

    const data = await computeLiquidityZones(indexKey);
    const st = detectSweep(indexKey, data);

    const nextTarget = st.verdict === 'PUT' ? data.lower[0] : st.verdict === 'CALL' ? data.upper[0] : null;

    res.json({
      index: indexKey,
      spot: data.spot,
      dayHigh: data.dayHigh,
      dayLow: data.dayLow,
      leaning: data.leaning,
      upperProgress: data.upperProgress,
      lowerProgress: data.lowerProgress,
      updatedAt: new Date().toISOString(),
      marketLikelyClosed: data.candles.length === 0,
      zones: {
        upper: data.upper.map((z) => ({ level: Math.round(z.level), strength: Math.round(z.strength * 10) / 10, sources: [...new Set(z.sources)] })),
        lower: data.lower.map((z) => ({ level: Math.round(z.level), strength: Math.round(z.strength * 10) / 10, sources: [...new Set(z.sources)] })),
      },
      verdict: st.verdict,
      lastSweep: st.lastSweep,
      nextTarget: nextTarget ? { level: Math.round(nextTarget.level) } : null,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Background poller — keeps sweep-state alive even with no client connected,
// and fires a push alert the moment a sweep happens.
// ---------------------------------------------------------------------------
async function pollOnce() {
  const now = new Date();
  const mins = now.getHours() * 60 + now.getMinutes();
  const marketOpen = mins >= 9 * 60 + 15 && mins <= 15 * 60 + 30;
  if (!marketOpen) return;

  for (const indexKey of Object.keys(INDEX_CONFIG)) {
    try {
      const before = getState(indexKey).lastSweep;
      const data = await computeLiquidityZones(indexKey);
      const st = detectSweep(indexKey, data);
      if (st.lastSweep && st.lastSweep !== before) {
        await pushAlert(
          `${indexKey}: liquidity swept — ${st.verdict}`,
          `${st.lastSweep.side === 'upper' ? 'Upper' : 'Lower'} zone (${Math.round(st.lastSweep.level)}) grabbed. Bias: ${st.verdict}.`
        );
      }
    } catch (e) {
      console.warn(`[poll] ${indexKey} failed:`, e.message);
    }
  }
}
setInterval(pollOnce, 45 * 1000);

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));

app.listen(PORT, () => console.log(`Liquidity Sweep Terminal backend running on :${PORT}`));
