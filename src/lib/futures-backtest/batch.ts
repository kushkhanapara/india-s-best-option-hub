/**
 * Many-symbol backtests (pure): which symbols to run, and one summary row per symbol so a rule can be
 * judged across futures at once instead of on one possibly lucky symbol.
 */
import { INDEX_FUTURES, STOCK_FUTURES } from "@/lib/futures/api";
import type { FuturesBacktestResult } from "./engine";

export type UniverseId = "indices" | "stocks" | "both" | "custom";

export const UNIVERSES: ReadonlyArray<{ id: UniverseId; label: string; symbols: readonly string[] }> = [
  { id: "indices", label: "Index futures", symbols: INDEX_FUTURES },
  { id: "stocks", label: `${STOCK_FUTURES.length} liquid stocks`, symbols: STOCK_FUTURES },
  { id: "both", label: "Both", symbols: [...INDEX_FUTURES, ...STOCK_FUTURES] },
  { id: "custom", label: "Custom list", symbols: [] },
];

/** Upstox allows 2000 calls per 30 minutes; a 6-month intraday run is roughly 20 calls per symbol. */
export const MAX_BATCH_SYMBOLS = 30;

/** "reliance, tcs  INFY" -> ["RELIANCE", "TCS", "INFY"]: valid, unique, capped. */
export function parseSymbolList(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toUpperCase().split(/[\s,;]+/)) {
    if (/^[A-Z0-9&-]{1,20}$/.test(raw) && !out.includes(raw)) out.push(raw);
  }
  return out.slice(0, MAX_BATCH_SYMBOLS);
}

export type Verdict = "both" | "first" | "last" | "neither" | "none";

export const VERDICT_LABEL: Record<Verdict, string> = {
  both: "Holds up",
  first: "First part only",
  last: "Last third only",
  neither: "Loses",
  none: "No trades",
};

export interface BatchRow {
  symbol: string;
  source: "futures" | "spot";
  trades: number;
  netPnl: number;
  grossPnl: number;
  charges: number;
  winRate: number;
  profitFactor: number;
  maxDrawdown: number;
  firstNet: number | null;
  lastNet: number | null;
  verdict: Verdict;
}

export function verdictOf(result: FuturesBacktestResult): Verdict {
  if (result.stats.trades === 0) return "none";
  const ok = (s: FuturesBacktestResult["stats"]) => s.trades > 0 && s.netPnl > 0 && s.profitFactor > 1;
  if (!result.split) return ok(result.stats) ? "both" : "neither";
  const a = ok(result.split.first.stats);
  const b = ok(result.split.last.stats);
  return a && b ? "both" : a ? "first" : b ? "last" : "neither";
}

export function summarise(symbol: string, source: "futures" | "spot", result: FuturesBacktestResult): BatchRow {
  const s = result.stats;
  return {
    symbol,
    source,
    trades: s.trades,
    netPnl: s.netPnl,
    grossPnl: s.grossPnl,
    charges: s.charges,
    winRate: s.winRate,
    profitFactor: s.profitFactor,
    maxDrawdown: s.maxDrawdown,
    firstNet: result.split ? result.split.first.stats.netPnl : null,
    lastNet: result.split ? result.split.last.stats.netPnl : null,
    verdict: verdictOf(result),
  };
}

export interface BatchTotals {
  symbols: number;
  profitable: number;
  holdUp: number;
  netPnl: number;
  charges: number;
  trades: number;
}

export function batchTotals(rows: readonly BatchRow[]): BatchTotals {
  return {
    symbols: rows.length,
    profitable: rows.filter((r) => r.netPnl > 0).length,
    holdUp: rows.filter((r) => r.verdict === "both").length,
    netPnl: rows.reduce((a, r) => a + r.netPnl, 0),
    charges: rows.reduce((a, r) => a + r.charges, 0),
    trades: rows.reduce((a, r) => a + r.trades, 0),
  };
}

export type BatchSortKey =
  "symbol" | "netPnl" | "trades" | "winRate" | "profitFactor" | "maxDrawdown" | "firstNet" | "lastNet";

const VERDICT_RANK: Record<Verdict, number> = { both: 0, last: 1, first: 2, neither: 3, none: 4 };

export function sortBatch(rows: readonly BatchRow[], key: BatchSortKey | "verdict", dir: "asc" | "desc"): BatchRow[] {
  const sign = dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (key === "symbol") return sign * a.symbol.localeCompare(b.symbol);
    if (key === "verdict") return sign * (VERDICT_RANK[a.verdict] - VERDICT_RANK[b.verdict]) || b.netPnl - a.netPnl;
    // Missing values (null / NaN) last; an infinite profit factor (no losing trade) sorts as the largest.
    const x = a[key];
    const y = b[key];
    const fx = x !== null && !Number.isNaN(x);
    const fy = y !== null && !Number.isNaN(y);
    if (!fx && !fy) return a.symbol.localeCompare(b.symbol);
    if (!fx) return 1;
    if (!fy) return -1;
    if (x === y) return a.symbol.localeCompare(b.symbol);
    return sign * ((x as number) < (y as number) ? -1 : 1);
  });
}
