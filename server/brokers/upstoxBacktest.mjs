/**
 * Candles for the futures backtester. Re-exported from upstox.mjs; proxy-server.mjs serves it on
 * /api/x/futures-backtest-data.
 *
 * Official sources (October 2026), https://upstox.com/developer/api-documentation/:
 *  - get-expiries: GET /v2/expired-instruments/expiries?instrument_key=<underlying> (about six months back).
 *  - get-expired-future-contracts: GET /v2/expired-instruments/future/contract?instrument_key=&expiry_date=
 *    -> [{ instrument_key: "NSE_FO|54452|24-04-2025", expiry, lot_size, instrument_type: "FUT" }].
 *  - get-expired-historical-candle-data: GET /v2/expired-instruments/historical-candle/:key/:interval/:to/:from,
 *    interval 1minute|3minute|5minute|15minute|30minute|day, candles [ts, o, h, l, c, volume, oi].
 *  All three need an Upstox Plus subscription (error UDAPI1149 otherwise).
 *  - v3/get-historical-candle-data for listed contracts and the spot (minute data from January 2022, one
 *    month per call for 1–15 minute bars).
 *
 * Futures mode stitches the near-month contract: each contract covers the days after the previous
 * expiry up to its own. Every segment also carries its bars on the previous expiry day, so the client
 * can roll a position held overnight at both contracts' closes that day. Without Upstox Plus (or when
 * no expired contract is found) the response falls back to the spot index or stock, labelled so.
 */

import { BrokerInputError } from "./contract.mjs";
import { CANDLE_TIMEOUT_MS, PLAN_REQUIRED_CODE, upstoxFetch } from "./upstoxClient.mjs";
import { fetchHistorical } from "./upstoxData.mjs";
import { futuresByUnderlying, underlyingKey } from "./upstoxInstruments.mjs";

const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 5.5 * 3600 * 1000;
/** Longest span per request: intraday bars are many calls (and 1-minute bars a large response), daily bars are one. */
export const MAX_SPAN_DAYS = Object.freeze({ "1m": 186, "3m": 370, "5m": 370, "15m": 370, "1d": 1830 });
const CHUNK_DAYS = 28;
const EXPIRED_INTERVAL = { "1m": "1minute", "3m": "3minute", "5m": "5minute", "15m": "15minute", "1d": "day" };

const istToday = (now) => new Date(now + IST_OFFSET_MS).toISOString().slice(0, 10);
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
const maxIso = (a, b) => (a > b ? a : b);
const minIso = (a, b) => (a < b ? a : b);

/** [from, to] split into chunks of at most `days` calendar days (inclusive ends). */
export function dateChunks(from, to, days) {
  const out = [];
  for (let start = from; start <= to; start = addDays(start, days)) out.push([start, minIso(addDays(start, days - 1), to)]);
  return out;
}

/** Open interest at the candle's close, or null (spot candles have none). */
const oiOrNull = (v) => (Number(v) > 0 ? Number(v) : null);

const toRows = (candles) =>
  candles
    .map((c) => [c.time, c.open, c.high, c.low, c.close, c.volume ?? 0, oiOrNull(c.oi)])
    .filter((r) => r.slice(0, 5).every(Number.isFinite) && r[4] > 0);

function rowsFromRaw(raw) {
  const out = [];
  for (const c of raw ?? []) {
    const ms = Date.parse(String(c?.[0]));
    const row = [Math.floor(ms / 1000), Number(c?.[1]), Number(c?.[2]), Number(c?.[3]), Number(c?.[4]), Number(c?.[5]) || 0, oiOrNull(c?.[6])];
    if (Number.isFinite(ms) && row.slice(1, 5).every(Number.isFinite) && row[4] > 0) out.push(row);
  }
  return out;
}

/** Run a candle request, retrying once when Upstox was slow (a timeout), which large 1–5 minute ranges sometimes are. */
async function retryOnTimeout(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e?.code !== "UPSTREAM_TIMEOUT") throw e;
    return fn();
  }
}

const sortDedupe = (rows) => [...new Map(rows.map((r) => [r[0], r])).values()].sort((a, b) => a[0] - b[0]);

async function listedCandles(creds, token, interval, from, to) {
  const rows = [];
  const step = interval === "1d" ? 3650 : CHUNK_DAYS;
  for (const [f, t] of dateChunks(from, to, step)) {
    const r = await retryOnTimeout(() => fetchHistorical(creds, { instrument: { token }, interval, from: f, to: t }));
    rows.push(...toRows(r.data ?? []));
  }
  return sortDedupe(rows);
}

async function expiredCandles(creds, key, interval, from, to) {
  const rows = [];
  for (const [f, t] of dateChunks(from, to, interval === "1d" ? 3650 : CHUNK_DAYS)) {
    const body = await retryOnTimeout(() =>
      upstoxFetch(`/v2/expired-instruments/historical-candle/${encodeURIComponent(key)}/${EXPIRED_INTERVAL[interval]}/${t}/${f}`, creds, { timeoutMs: CANDLE_TIMEOUT_MS }),
    );
    rows.push(...rowsFromRaw(body.data?.candles));
  }
  return sortDedupe(rows);
}

/** Monthly futures expire on the last expiry date of their month: keep one date per month. */
export function monthlyExpiries(dates) {
  const byMonth = new Map();
  for (const d of dates) if (/^\d{4}-\d{2}-\d{2}$/.test(d)) byMonth.set(d.slice(0, 7), maxIso(byMonth.get(d.slice(0, 7)) ?? d, d));
  return [...byMonth.values()].sort();
}

const isPlusRequired = (e) => e?.errorCode === PLAN_REQUIRED_CODE || /UDAPI1149|Upstox Plus/i.test(String(e?.message ?? ""));

async function futuresSegments(creds, symbol, underlying, interval, from, to, today) {
  const exp = await upstoxFetch("/v2/expired-instruments/expiries", creds, { query: { instrument_key: underlying } });
  const contracts = [];
  for (const e of monthlyExpiries(Array.isArray(exp.data) ? exp.data : [])) {
    if (e < from || e >= today) continue;
    const body = await upstoxFetch("/v2/expired-instruments/future/contract", creds, { query: { instrument_key: underlying, expiry_date: e } });
    const fut = (Array.isArray(body.data) ? body.data : []).find((c) => c?.instrument_type === "FUT" && c.instrument_key);
    if (fut) contracts.push({ key: String(fut.instrument_key), expiry: String(fut.expiry ?? e).slice(0, 10), lotSize: Number(fut.lot_size) || null, expired: true });
  }
  for (const c of (await futuresByUnderlying(today)).get(symbol) ?? []) {
    contracts.push({ key: c.token, expiry: c.expiry, lotSize: c.lotSize, expired: false });
  }
  contracts.sort((a, b) => (a.expiry < b.expiry ? -1 : 1));

  const segments = [];
  let prevExpiry = null;
  for (const c of contracts) {
    // This contract is the near month on (prevExpiry, expiry]; also fetch prevExpiry itself for the roll.
    const start = maxIso(prevExpiry ?? from, from);
    const end = minIso(c.expiry, to);
    const thisPrev = prevExpiry;
    prevExpiry = c.expiry;
    if (start > end || (thisPrev && thisPrev >= to)) continue;
    const bars = c.expired ? await expiredCandles(creds, c.key, interval, start, end) : await listedCandles(creds, c.key, interval, start, end);
    if (bars.length > 0) segments.push({ key: c.key, expiry: c.expiry, lotSize: c.lotSize, prevExpiry: thisPrev, bars });
  }
  return segments;
}

/** Calendar days of daily history fetched before `from`, so MACD (~35 sessions) and SAR signal from day one. */
export const WARMUP_DAYS = 120;

/**
 * Daily candles of the underlying (spot index or stock) from WARMUP_DAYS before `from` to `end`. The
 * backtester computes its trend filter and daily signals on these: they are ready on the first day, and the
 * spot has none of the price jumps a stitched futures series shows at each roll. Null when unavailable.
 */
async function signalDaily(creds, underlying, from, end) {
  try {
    const bars = await listedCandles(creds, underlying, "1d", addDays(from, -WARMUP_DAYS), end);
    return bars.length > 0 ? bars : null;
  } catch (e) {
    if (e?.code === "UPSTREAM_AUTH") throw e;
    return null;
  }
}

/**
 * { status, data: { symbol, interval, source: "futures" | "spot", reason?, segments: [{ key, expiry, lotSize,
 *   prevExpiry, bars: [[epochSec, o, h, l, c, v, oi | null]] }], signalDaily: Bar[] | null } }. Futures bars carry the
 * open interest at each candle's close (the OI confirmation filter reads it); spot bars have oi null. Spot mode has
 * one segment with expiry/lotSize null.
 */
export async function fetchFuturesBacktestData(creds, { symbol, interval, from, to } = {}, { now = Date.now() } = {}) {
  const sym = String(symbol ?? "").toUpperCase();
  if (!/^[A-Z0-9&-]{1,20}$/.test(sym)) throw new BrokerInputError("symbol must be an NSE index or F&O stock");
  if (!MAX_SPAN_DAYS[interval]) throw new BrokerInputError(`interval must be one of ${Object.keys(MAX_SPAN_DAYS).join(", ")}`);
  const today = istToday(now);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(from)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(to)) || from > to) throw new BrokerInputError("from and to must be YYYY-MM-DD with from ≤ to");
  const end = minIso(to, today);
  if (daysBetween(from, end) > MAX_SPAN_DAYS[interval]) throw new BrokerInputError(`At most ${MAX_SPAN_DAYS[interval]} days of ${interval} candles per run`);
  const underlying = await underlyingKey(sym);

  let reason;
  try {
    const segments = await futuresSegments(creds, sym, underlying, interval, from, end, today);
    // Only call it futures history when expired contracts actually cover the start of the range.
    if (segments.length > 0 && segments[0].bars[0][0] * 1000 <= Date.parse(`${from}T23:59:59+05:30`) + 45 * DAY_MS) {
      return { status: "success", data: { symbol: sym, interval, source: "futures", segments, signalDaily: await signalDaily(creds, underlying, from, end) } };
    }
    reason = "Upstox returned no expired futures for this range.";
  } catch (e) {
    if (e?.code === "UPSTREAM_AUTH" && !isPlusRequired(e)) throw e;
    reason = isPlusRequired(e) ? "Expired futures history needs an Upstox Plus subscription." : `Expired futures unavailable (${String(e?.message ?? e).slice(0, 120)}).`;
  }
  const bars = await listedCandles(creds, underlying, interval, from, end);
  if (bars.length === 0) throw new Error(`Upstox returned no candles for ${sym}.`);
  const daily = await signalDaily(creds, underlying, from, end);
  return {
    status: "success",
    data: { symbol: sym, interval, source: "spot", reason: `${reason} Using the spot ${underlying.startsWith("NSE_INDEX") || underlying.startsWith("BSE_INDEX") ? "index" : "stock"} as a stand-in.`, segments: [{ key: underlying, expiry: null, lotSize: null, prevExpiry: null, bars }], signalDaily: daily },
  };
}
