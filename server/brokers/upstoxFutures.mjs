/**
 * Live futures snapshot for the Futures Screener: every NSE index and stock future (near, next, far)
 * plus its spot, from batched full market quotes. Re-exported from upstox.mjs. Not part of the shared
 * adapter contract (like dhanFutures.fetchFuturesQuotes); proxy-server.mjs serves it on
 * /api/x/futures-screener.
 *
 * Official source: https://upstox.com/developer/api-documentation/get-full-market-quote (October 2026).
 * GET /v2/market-quote/quotes takes up to 500 instrument keys; each row carries last_price, net_change
 * (vs the previous close), volume, oi, ohlc and depth. ~210 underlyings x 3 series + spots is ~850 keys,
 * so one snapshot costs 2 calls.
 *
 * The quote carries no previous-day OI. For the near month it comes from the contract's last daily candle
 * (index 6 = closing OI), fetched in the background and cached for the day; otherwise from the last OI this
 * proxy saw on an earlier day (dailySnapshotStore). With neither, prevOi is null and the screener shows "—".
 */

import { classifyBuildup, computeBasis } from "../lib/futuresUtils.mjs";
import { getPreviousValue, recordLatestSnapshot } from "../lib/dailySnapshotStore.mjs";
import { quotesByKey } from "./upstoxData.mjs";
import { cachedPreviousOi, warmPreviousOi } from "./upstoxSignals.mjs";
import { futuresByUnderlying, INDEX_KEYS, stockKeyMap } from "./upstoxInstruments.mjs";

const OI_NAMESPACE = "upstoxFutOI";
const fin = (v) => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const pct = (now, base) => (now !== null && base !== null && base !== 0 ? Math.round(((now - base) / base) * 10000) / 100 : null);

function contractRow(c, q) {
  const ltp = fin(q?.last_price);
  const net = fin(q?.net_change);
  const prevClose = ltp !== null && net !== null ? Math.round((ltp - net) * 100) / 100 : null;
  const oi = fin(q?.oi);
  // Previous session's closing OI from the contract's daily candle; the proxy's own record until that is cached.
  const fromCandle = cachedPreviousOi(c.token);
  const prevOi = fromCandle ?? getPreviousValue(OI_NAMESPACE, c.token);
  if (oi !== null && oi > 0) recordLatestSnapshot(OI_NAMESPACE, c.token, oi);
  const chgPct = pct(ltp, prevClose);
  const oiChgPct = pct(oi, prevOi);
  return {
    token: c.token,
    tradingSymbol: c.tradingSymbol,
    expiry: c.expiry,
    lotSize: c.lotSize,
    ltp,
    prevClose,
    chgPct,
    oi,
    prevOi,
    oiChgPct,
    volume: fin(q?.volume),
    // Today's bar so far (the Signals tab appends it to the daily candles).
    open: fin(q?.ohlc?.open),
    high: fin(q?.ohlc?.high),
    low: fin(q?.ohlc?.low),
    buildup: classifyBuildup(chgPct, oiChgPct),
  };
}

/**
 * { status, data: { asOf, rows: [{ symbol, kind, spot, spotChgPct, basis, basisPct, contracts: [...] }] } }
 * `contracts` is nearest expiry first, at most three. Rows without a near-month quote are dropped.
 */
export async function fetchFuturesSnapshot(creds) {
  const [byUnderlying, stocks] = await Promise.all([futuresByUnderlying(), stockKeyMap()]);
  const plan = [];
  for (const [symbol, list] of byUnderlying) {
    const spotKey = INDEX_KEYS[symbol] ?? stocks.get(symbol) ?? null;
    plan.push({ symbol, kind: list[0].kind, spotKey, contracts: list.slice(0, 3) });
  }
  const keys = [];
  for (const p of plan) {
    if (p.spotKey) keys.push(p.spotKey);
    for (const c of p.contracts) keys.push(c.token);
  }
  const quotes = await quotesByKey(creds, keys);
  // Near-month previous OI comes from daily candles (shared with the Signals tab cache); fetch any missing ones
  // in the background so OI % fills in within a minute even on the proxy's first day.
  warmPreviousOi(creds, plan.map((p) => p.contracts[0]?.token).filter(Boolean));
  const rows = [];
  for (const p of plan) {
    const contracts = p.contracts.map((c) => contractRow(c, quotes.get(c.token)));
    if (!(contracts[0]?.ltp > 0)) continue;
    const sq = p.spotKey ? quotes.get(p.spotKey) : null;
    const spot = fin(sq?.last_price);
    const spotNet = fin(sq?.net_change);
    const { basis, basisPercent } = computeBasis(contracts[0].ltp, spot ?? NaN);
    rows.push({
      symbol: p.symbol,
      kind: p.kind,
      spot,
      spotChgPct: spot !== null && spotNet !== null ? pct(spot, spot - spotNet) : null,
      basis,
      basisPct: basisPercent,
      contracts,
    });
  }
  rows.sort((a, b) => (a.symbol < b.symbol ? -1 : 1));
  return { status: "success", data: { asOf: Date.now(), rows } };
}
