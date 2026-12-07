/**
 * Qualification gate (pure): a rule may produce calls on a symbol only after its backtest on that symbol passes,
 * and only while the same rule also passes on enough other symbols (one lucky stock is not evidence).
 *
 * A (rule, symbol) pair passes when, after slippage and every charge:
 *  - it made at least GATE.minTrades trades,
 *  - net P&L is positive with profit factor ≥ GATE.minPf,
 *  - both the first two-thirds and the last third of the period were profitable (profit factor > 1).
 * A rule is "live" when at least GATE.minBreadth symbols pass AND it works across the whole universe: the
 * combined net P&L over every tested symbol is positive and at least GATE.minProfitableShare of them made money.
 * Testing one rule on 20 symbols makes a few passes likely by chance alone; a rule that loses money overall is
 * not trusted on its best few. Calls come only from passing pairs of live rules.
 */
import {
  runFuturesBacktest,
  DEFAULT_FB_CONFIG,
  type FuturesBacktestResult,
  type PriceAdjustment,
  type Series,
} from "@/lib/futures-backtest/engine";
import { POSITIONAL_RULES, type PositionalRule, type PositionalRuleId } from "@/lib/futures-backtest/rules";

export const GATE = Object.freeze({ minTrades: 20, minPf: 1.2, minBreadth: 3, minProfitableShare: 0.5 });

export interface PairResult {
  ruleId: PositionalRuleId;
  symbol: string;
  source: "futures" | "spot";
  from: string | null;
  to: string | null;
  trades: number;
  netPnl: number;
  profitFactor: number;
  winRate: number;
  avgHold: number;
  maxDrawdown: number;
  firstNet: number | null;
  firstPf: number | null;
  lastNet: number | null;
  lastPf: number | null;
  passes: boolean;
  /** Why it failed (empty when it passes). */
  failures: string[];
  /** Splits / bonuses the data was back-adjusted for. */
  adjustments: PriceAdjustment[];
}

export interface Qualification {
  pairs: PairResult[];
  /** Passing symbols per rule. */
  breadth: Record<PositionalRuleId, number>;
  /** Every usable tested symbol per rule, combined. */
  universe: Record<PositionalRuleId, UniverseResult>;
  liveRules: PositionalRuleId[];
  /** Pairs that may produce calls: passing pairs of live rules. */
  callable: PairResult[];
}

export interface UniverseResult {
  /** Symbols with usable data for the rule. */
  tested: number;
  /** Symbols with positive net P&L. */
  profitable: number;
  /** Net P&L summed over the tested symbols, 1 lot each. */
  net: number;
  /** Why the rule is not live (empty when live). */
  failures: string[];
}

const pf = (x: number) => (x === Infinity ? "∞" : Number.isFinite(x) ? x.toFixed(2) : "—");

export function judgePair(
  rule: PositionalRule,
  symbol: string,
  series: Series,
  result: FuturesBacktestResult,
): PairResult {
  const s = result.stats;
  const failures: string[] = [];
  if (rule.needsOi && !series.bars.some((b) => b.oi !== null))
    failures.push("Needs futures open interest; this data has none");
  if (s.trades < GATE.minTrades) failures.push(`Only ${s.trades} trades (needs ${GATE.minTrades})`);
  if (!(s.netPnl > 0)) failures.push("Lost money after charges");
  else if (!(s.profitFactor >= GATE.minPf)) failures.push(`Profit factor ${pf(s.profitFactor)} (needs ${GATE.minPf})`);
  const first = result.split?.first.stats ?? null;
  const last = result.split?.last.stats ?? null;
  if (first && !(first.netPnl > 0 && first.profitFactor > 1)) failures.push("Lost money in the first two-thirds");
  if (last && !(last.netPnl > 0 && last.profitFactor > 1)) failures.push("Lost money in the last third");
  return {
    ruleId: rule.id,
    symbol,
    source: series.source,
    from: result.from,
    to: result.to,
    trades: s.trades,
    netPnl: s.netPnl,
    profitFactor: s.profitFactor,
    winRate: s.winRate,
    avgHold: s.avgDaysHeld,
    maxDrawdown: s.maxDrawdown,
    firstNet: first?.netPnl ?? null,
    firstPf: first?.profitFactor ?? null,
    lastNet: last?.netPnl ?? null,
    lastPf: last?.profitFactor ?? null,
    passes: failures.length === 0,
    failures,
    adjustments: series.adjustments,
  };
}

/** Standard backtest settings for qualification: 1 lot, 0.02% slippage per fill, Upstox brokerage. */
export const QUAL_CONFIG = { ...DEFAULT_FB_CONFIG, lots: 1, slippagePct: 0.02, brokerId: "upstox", capital: 500_000 };

/** Long-history series (spot, ~2 years) for price rules; recent futures series (~6 months) for OI rules. */
export interface SymbolData {
  long: Series | null;
  futures: Series | null;
}

export function seriesFor(rule: PositionalRule, data: SymbolData): Series | null {
  return rule.needsOi ? data.futures : data.long;
}

/** Universe-level check for one rule over its (rule, symbol) results; symbols without usable data are skipped. */
export function judgeUniverse(rule: PositionalRule, rows: PairResult[]): UniverseResult {
  const usable = rows.filter((p) => !(rule.needsOi && p.failures.some((x) => /open interest/.test(x))));
  const passing = usable.filter((p) => p.passes).length;
  const profitable = usable.filter((p) => p.netPnl > 0).length;
  const net = usable.reduce((a, p) => a + p.netPnl, 0);
  const failures: string[] = [];
  if (passing < GATE.minBreadth) failures.push(`Passes on ${passing} symbols (needs ${GATE.minBreadth})`);
  if (usable.length > 0 && !(net > 0)) failures.push("Loses money across all symbols combined");
  if (usable.length > 0 && profitable < GATE.minProfitableShare * usable.length)
    failures.push(`Profitable on ${profitable} of ${usable.length} symbols (needs half)`);
  return { tested: usable.length, profitable, net, failures };
}

export function qualifyAll(dataBySymbol: Record<string, SymbolData>): Qualification {
  const pairs: PairResult[] = [];
  for (const rule of POSITIONAL_RULES) {
    for (const [symbol, data] of Object.entries(dataBySymbol)) {
      const series = seriesFor(rule, data);
      if (!series) continue;
      const result = runFuturesBacktest(series, { ...QUAL_CONFIG, symbol, strategy: rule.id });
      pairs.push(judgePair(rule, symbol, series, result));
    }
  }
  const breadth = Object.fromEntries(
    POSITIONAL_RULES.map((r) => [r.id, pairs.filter((p) => p.ruleId === r.id && p.passes).length]),
  ) as Record<PositionalRuleId, number>;
  const universe = Object.fromEntries(
    POSITIONAL_RULES.map((r) => [
      r.id,
      judgeUniverse(
        r,
        pairs.filter((p) => p.ruleId === r.id),
      ),
    ]),
  ) as Record<PositionalRuleId, UniverseResult>;
  const liveRules = POSITIONAL_RULES.filter(
    (r) => universe[r.id].tested > 0 && universe[r.id].failures.length === 0,
  ).map((r) => r.id);
  const callable = pairs.filter((p) => p.passes && liveRules.includes(p.ruleId));
  return { pairs, breadth, universe, liveRules, callable };
}
