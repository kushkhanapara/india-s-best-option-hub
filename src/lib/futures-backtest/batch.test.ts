import { describe, expect, it } from "vitest";
import { MAX_BATCH_SYMBOLS, UNIVERSES, batchTotals, parseSymbolList, sortBatch, summarise, verdictOf, type BatchRow } from "./batch";
import type { FuturesBacktestResult } from "./engine";
import type { BacktestStats } from "@/lib/backtest/types";

const stats = (p: Partial<BacktestStats>): BacktestStats => ({ trades: 10, netPnl: 0, grossPnl: 0, charges: 0, winRate: 50, profitFactor: 1, maxDrawdown: 0, ...p }) as BacktestStats;
const result = (all: Partial<BacktestStats>, first?: Partial<BacktestStats>, last?: Partial<BacktestStats>): FuturesBacktestResult =>
  ({
    trades: [],
    equity: [],
    stats: stats(all),
    days: 100,
    from: "2026-05-01",
    to: "2026-10-27",
    oiFilter: "off",
    split: first && last ? { first: { label: "a", from: null, to: null, stats: stats(first) }, last: { label: "b", from: null, to: null, stats: stats(last) } } : null,
  }) as FuturesBacktestResult;

describe("batch helpers", () => {
  it("parses a custom list: upper-cased, valid, unique, capped", () => {
    expect(parseSymbolList("reliance, tcs  infy;TCS m&m bad/sym")).toEqual(["RELIANCE", "TCS", "INFY", "M&M"]);
    const many = Array.from({ length: 50 }, (_, i) => `S${i}`).join(" ");
    expect(parseSymbolList(many)).toHaveLength(MAX_BATCH_SYMBOLS);
  });

  it("offers index, stock and combined universes", () => {
    const both = UNIVERSES.find((u) => u.id === "both")!.symbols;
    expect(both).toContain("NIFTY");
    expect(both).toContain("RELIANCE");
  });

  it("gives a verdict from the two parts", () => {
    expect(verdictOf(result({ netPnl: 10, profitFactor: 1.2 }, { netPnl: 5, profitFactor: 1.1 }, { netPnl: 5, profitFactor: 1.3 }))).toBe("both");
    expect(verdictOf(result({ netPnl: -10 }, { netPnl: -20, profitFactor: 0.5 }, { netPnl: 10, profitFactor: 1.2 }))).toBe("last");
    expect(verdictOf(result({ netPnl: -10 }, { netPnl: 20, profitFactor: 1.5 }, { netPnl: -30, profitFactor: 0.4 }))).toBe("first");
    expect(verdictOf(result({ netPnl: -10, profitFactor: 0.5 }, { netPnl: -5, profitFactor: 0.6 }, { netPnl: -5, profitFactor: 0.6 }))).toBe("neither");
    expect(verdictOf(result({ trades: 0 }))).toBe("none");
  });

  it("summarises, totals and sorts rows", () => {
    const rows: BatchRow[] = [
      summarise("A", "futures", result({ netPnl: 100, profitFactor: 1.5, charges: 10, trades: 4 }, { netPnl: 50, profitFactor: 1.4 }, { netPnl: 50, profitFactor: 1.6 })),
      summarise("B", "spot", result({ netPnl: -50, profitFactor: 0.7, charges: 20, trades: 6 }, { netPnl: -60, profitFactor: 0.5 }, { netPnl: 10, profitFactor: 1.1 })),
      summarise("C", "futures", result({ netPnl: 30, profitFactor: Infinity, charges: 5, trades: 2 }, { netPnl: 30, profitFactor: Infinity }, { netPnl: 0, profitFactor: NaN, trades: 0 })),
    ];
    expect(rows[0]).toMatchObject({ symbol: "A", verdict: "both", firstNet: 50, lastNet: 50 });
    expect(batchTotals(rows)).toEqual({ symbols: 3, profitable: 2, holdUp: 1, netPnl: 80, charges: 35, trades: 12 });
    expect(sortBatch(rows, "netPnl", "desc").map((r) => r.symbol)).toEqual(["A", "C", "B"]);
    expect(sortBatch(rows, "profitFactor", "desc").map((r) => r.symbol)).toEqual(["C", "A", "B"]);
    expect(sortBatch(rows, "verdict", "asc").map((r) => r.symbol)).toEqual(["A", "B", "C"]);
  });
});
