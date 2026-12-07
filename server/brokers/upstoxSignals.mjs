/**
 * Candles for the Futures Screener's Signals tab: recent daily bars and today's opening 15-minute bars
 * for every near-month NSE future. Re-exported from upstox.mjs; proxy-server.mjs serves it on
 * /api/x/futures-signals. The indicators themselves are computed in the browser
 * (src/lib/futures-screener/signals.ts), which also adds today's live bar from the snapshot.
 *
 * Official source: https://upstox.com/developer/api-documentation/v3/get-historical-candle-data
 * (October 2026): GET /v3/historical-candle/:key/days/1/:to/:from (completed sessions) and
 * /v3/historical-candle/intraday/:key/minutes/15 (today), candles [ts, o, h, l, c, volume, oi],
 * newest first. Rate limits: 50/s, 500/min, 2000/30 min.
 *
 * ~210 futures means ~210 daily calls plus ~210 intraday calls. Daily bars are cached for the IST day
 * (they only change after the close) and the opening bars once the first hour is complete, so the full
 * fan-out runs about once a day. Calls go 8 at a time with a 1 s pause (well under 500/min); a symbol
 * whose call fails is left out rather than failing the whole response.
 */

import { batchWithDelay } from "../lib/batch.mjs";
import { upstoxFetch } from "./upstoxClient.mjs";
import { futuresByUnderlying } from "./upstoxInstruments.mjs";

const IST_OFFSET_MS = 5.5 * 3600 * 1000;
const DAILY_LOOKBACK_DAYS = 120;
/** First hour of the session in 15-minute bars (09:15, 09:30, 09:45, 10:00). */
export const OPENING_BARS = 4;
const OPENING_TTL_MS = 60_000;

const istDay = (ms) => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
const istMinutes = (ms) => {
  const d = new Date(ms + IST_OFFSET_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};

const dailyCache = new Map(); // `${token}:${day}` -> bars
const prevOiCache = new Map(); // `${token}:${day}` -> OI at the last completed session's close (or null)
const openingCache = new Map(); // `${token}:${day}` -> { bars, at, complete }
let warming = null;

export function resetUpstoxSignalCache() {
  dailyCache.clear();
  prevOiCache.clear();
  openingCache.clear();
  warming = null;
}

/** Upstox candle rows (newest first) -> [epochSec, o, h, l, c, v] ascending. */
export function toBars(candles) {
  const out = [];
  for (const c of candles ?? []) {
    const ms = Date.parse(String(c?.[0]));
    const [o, h, l, cl] = [c?.[1], c?.[2], c?.[3], c?.[4]].map(Number);
    if (!Number.isFinite(ms) || !(cl > 0) || !(h > 0) || !(l > 0)) continue;
    out.push([Math.floor(ms / 1000), o, h, l, cl, Number(c?.[5]) || 0]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

async function dailyBars(creds, token, today, now) {
  const key = `${token}:${today}`;
  if (dailyCache.has(key)) return dailyCache.get(key);
  const to = istDay(now - 86_400_000);
  const from = istDay(now - DAILY_LOOKBACK_DAYS * 86_400_000);
  const body = await upstoxFetch(`/v3/historical-candle/${encodeURIComponent(token)}/days/1/${to}/${from}`, creds);
  const raw = (body.data?.candles ?? []).filter((c) => istDay(Date.parse(String(c?.[0]))) < today);
  const bars = toBars(raw);
  // Candles are newest first; index 6 is the open interest at that session's close.
  const lastOi = Number(raw[0]?.[6]);
  prevOiCache.set(key, lastOi > 0 ? lastOi : null);
  dailyCache.set(key, bars);
  return bars;
}

/** Previous session's closing OI for a contract, when its daily candles are cached for today (else undefined). */
export function cachedPreviousOi(token, now = Date.now()) {
  const key = `${token}:${istDay(now)}`;
  return prevOiCache.has(key) ? prevOiCache.get(key) : undefined;
}

/**
 * Fetch (in the background, paced like the Signals tab) the daily candles of contracts whose previous OI is
 * not cached yet. One warm-up runs at a time; failures are ignored (the caller falls back).
 */
export function warmPreviousOi(creds, tokens, now = Date.now()) {
  if (warming) return warming;
  const today = istDay(now);
  const missing = tokens.filter((t) => !prevOiCache.has(`${t}:${today}`));
  if (missing.length === 0) return Promise.resolve();
  warming = batchWithDelay(missing, 8, 1000, (chunk) => Promise.all(chunk.map((t) => dailyBars(creds, t, today, now).catch(() => null))))
    .catch(() => undefined)
    .finally(() => {
      warming = null;
    });
  return warming;
}

async function openingBars(creds, token, today, now) {
  const key = `${token}:${today}`;
  const hit = openingCache.get(key);
  if (hit && (hit.complete || now - hit.at < OPENING_TTL_MS)) return hit.bars;
  if (istMinutes(now) < 9 * 60 + 15) return [];
  const body = await upstoxFetch(`/v3/historical-candle/intraday/${encodeURIComponent(token)}/minutes/15`, creds);
  const bars = toBars(body.data?.candles)
    .filter((b) => istDay(b[0] * 1000) === today)
    .slice(0, OPENING_BARS);
  // A bar is complete once the next one has started; the hour is done at 10:15 IST.
  openingCache.set(key, { bars, at: now, complete: bars.length >= OPENING_BARS && istMinutes(now) >= 10 * 60 + 15 });
  return bars;
}

/**
 * { status, data: { asOf, rows: [{ symbol, kind, token, expiry, daily: Bar[], opening: Bar[] }], skipped } }
 * with Bar = [epochSec, open, high, low, close, volume], ascending.
 */
export async function fetchFuturesSignalData(creds, { now = Date.now() } = {}) {
  const today = istDay(now);
  const plan = [];
  for (const [symbol, list] of await futuresByUnderlying(today)) plan.push({ symbol, kind: list[0].kind, token: list[0].token, expiry: list[0].expiry });
  plan.sort((a, b) => (a.symbol < b.symbol ? -1 : 1));

  let skipped = 0;
  const chunks = await batchWithDelay(plan, 8, 1000, (chunk) =>
    Promise.all(
      chunk.map(async (p) => {
        try {
          const [daily, opening] = await Promise.all([dailyBars(creds, p.token, today, now), openingBars(creds, p.token, today, now)]);
          return daily.length > 0 ? { ...p, daily, opening } : null;
        } catch (e) {
          if (e?.code === "UPSTREAM_AUTH") throw e;
          skipped++;
          return null;
        }
      }),
    ),
  );
  const rows = chunks.flat().filter(Boolean);
  if (rows.length === 0 && plan.length > 0) throw new Error("Upstox returned no candles for any future.");
  return { status: "success", data: { asOf: now, rows, skipped } };
}
