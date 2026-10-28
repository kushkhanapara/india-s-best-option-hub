/**
 * Live call scanner (pure): runs the positional rules on the latest bars of every callable (rule, symbol) pair.
 *
 *  - "triggered": the rule fired at the last completed session's close; the backtest would enter at today's open.
 *  - "forming": the rule would fire if the session closed at the current price (today's live bar appended). It
 *    is not a call until the close confirms it.
 *
 * Price rules read the spot series (long history), so their levels are spot prices; the futures equivalent is
 * shown by scaling with the current futures/spot ratio (the basis). OI rules read the futures series directly.
 */
import { getLotSize } from "@/lib/options";
import type { Series } from "@/lib/futures-backtest/engine";
import { getRule, type PositionalRuleId, type RuleBar } from "@/lib/futures-backtest/rules";
import { seriesFor, type PairResult, type SymbolData } from "./qualify";

export type CallStatus = "triggered" | "forming";

export interface Call {
  /** rule:symbol:signalDate (unique per signal). */
  id: string;
  ruleId: PositionalRuleId;
  ruleLabel: string;
  symbol: string;
  dir: 1 | -1;
  status: CallStatus;
  /** Session whose close produced the signal (today for "forming"). */
  signalDate: string;
  /** The signal close (the backtest enters at the next open). */
  refPrice: number;
  stop: number;
  target: number | null;
  maxHold: number;
  /** Average holding period of this pair's backtest trades, in sessions. */
  typicalHold: number;
  /** Price basis of refPrice / stop / target. */
  priceBasis: "spot" | "futures";
  /** Futures-equivalent levels for spot-based calls (current basis), else null. */
  futures: { ref: number; stop: number; target: number | null } | null;
  lotSize: number | null;
  /** |ref − stop| × lot size, in futures terms. */
  riskPerLot: number | null;
  why: string;
  evidence: PairResult;
}

/** Live near-month futures values for a symbol (from the futures snapshot). */
export interface LiveQuote {
  ltp: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  spot: number | null;
  oi: number | null;
  lotSize: number | null;
}

/** One RuleBar per session from a daily series. */
export function ruleBars(series: Series): RuleBar[] {
  const out: RuleBar[] = [];
  for (const b of series.bars) {
    const last = out[out.length - 1];
    if (last && last.date === b.date) {
      last.h = Math.max(last.h, b.h);
      last.l = Math.min(last.l, b.l);
      last.c = b.c;
      last.oi = b.oi;
    } else out.push({ date: b.date, o: b.o, h: b.h, l: b.l, c: b.c, oi: b.oi, seg: b.seg });
  }
  return out;
}

const r2 = (x: number) => Math.round(x * 100) / 100;
const fin = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);

/** Today's bar so far, in the series' price terms (spot bars are scaled from the futures OHLC by the basis). */
function liveBar(
  bars: readonly RuleBar[],
  basis: "spot" | "futures",
  q: LiveQuote | undefined,
  today: string,
): RuleBar | null {
  if (!q || !fin(q.ltp) || q.ltp <= 0) return null;
  const last = bars[bars.length - 1];
  if (!last) return null;
  const k = basis === "spot" ? (fin(q.spot) && q.spot > 0 ? q.spot / q.ltp : null) : 1;
  if (k === null) return null;
  const c = q.ltp * k;
  const o = fin(q.open) ? q.open * k : c;
  const h = Math.max(fin(q.high) ? q.high * k : c, c);
  const l = Math.min(fin(q.low) ? q.low * k : c, c);
  return { date: today, o, h, l, c, oi: basis === "futures" ? q.oi : null, seg: last.seg };
}

export function scanCalls(
  callable: readonly PairResult[],
  data: Readonly<Record<string, SymbolData>>,
  live: ReadonlyMap<string, LiveQuote>,
  today: string,
): Call[] {
  const calls: Call[] = [];
  for (const pair of callable) {
    const rule = getRule(pair.ruleId);
    const d = data[pair.symbol];
    if (!rule || !d) continue;
    const series = seriesFor(rule, d);
    if (!series) continue;
    // Completed sessions only (a partial candle for today, if any, is replaced by the live bar below).
    const done = ruleBars(series).filter((b) => b.date < today);
    if (done.length === 0) continue;
    const basis: "spot" | "futures" = rule.needsOi ? "futures" : series.source === "futures" ? "futures" : "spot";
    const q = live.get(pair.symbol);
    const lot = q?.lotSize ?? getLotSize(pair.symbol) ?? null;
    const ratio = basis === "spot" && q && fin(q.ltp) && fin(q.spot) && q.spot > 0 ? q.ltp / q.spot : null;

    const make = (status: CallStatus, signalDate: string, bars: RuleBar[]): Call | null => {
      const sig = rule.entry(bars, bars.length - 1);
      if (!sig) return null;
      const ref = bars[bars.length - 1].c;
      const fut =
        basis === "spot" && ratio !== null
          ? {
              ref: r2(ref * ratio),
              stop: r2(sig.stop * ratio),
              target: sig.target === null ? null : r2(sig.target * ratio),
            }
          : null;
      const riskPts = basis === "futures" ? Math.abs(ref - sig.stop) : fut ? Math.abs(fut.ref - fut.stop) : null;
      return {
        id: `${rule.id}:${pair.symbol}:${signalDate}`,
        ruleId: rule.id,
        ruleLabel: rule.label,
        symbol: pair.symbol,
        dir: sig.dir,
        status,
        signalDate,
        refPrice: r2(ref),
        stop: sig.stop,
        target: sig.target,
        maxHold: sig.maxHold,
        typicalHold: pair.avgHold,
        priceBasis: basis,
        futures: fut,
        lotSize: lot,
        riskPerLot: riskPts !== null && lot ? Math.round(riskPts * lot) : null,
        why: sig.why,
        evidence: pair,
      };
    };

    const triggered = make("triggered", done[done.length - 1].date, done);
    if (triggered) calls.push(triggered);
    const lb = liveBar(done, basis, q, today);
    if (lb) {
      const forming = make("forming", today, [...done, lb]);
      if (forming && !(triggered && triggered.dir === forming.dir)) calls.push(forming);
    }
  }
  return calls.sort((a, b) =>
    a.status === b.status ? b.evidence.profitFactor - a.evidence.profitFactor : a.status === "triggered" ? -1 : 1,
  );
}
