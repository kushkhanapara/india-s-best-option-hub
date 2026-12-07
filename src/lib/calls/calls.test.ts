import { describe, expect, it } from "vitest";
import { breakout20, emaPullback, oiFollow, atr, type RuleBar } from "@/lib/futures-backtest/rules";
import {
  buildSeries,
  runFuturesBacktest,
  DEFAULT_FB_CONFIG,
  type BacktestDataDTO,
  type CandleRow,
} from "@/lib/futures-backtest/engine";
import { judgePair, judgeUniverse, qualifyAll, GATE, type SymbolData } from "./qualify";
import { ruleBars, scanCalls, type LiveQuote } from "./scan";
import { gradeCall, mergeTriggered, summariseLog } from "./log";

const day = (i: number) => new Date(Date.parse("2025-01-01T00:00:00Z") + i * 86_400_000).toISOString().slice(0, 10);
const rb = (i: number, o: number, h: number, l: number, c: number, oi: number | null = null, seg = 0): RuleBar => ({
  date: day(i),
  o,
  h,
  l,
  c,
  oi,
  seg,
});
/** Flat range around 100, then whatever follows. */
const flat = (n: number): RuleBar[] => Array.from({ length: n }, (_, i) => rb(i, 100, 101, 99, 100));

const row = (date: string, o: number, h: number, l: number, c: number, oi?: number): CandleRow => [
  Date.parse(`${date}T00:00:00+05:30`) / 1000,
  o,
  h,
  l,
  c,
  1000,
  oi ?? null,
];
const daily = (bars: RuleBar[], source: "spot" | "futures" = "spot"): BacktestDataDTO => ({
  symbol: "NIFTY",
  interval: "1d",
  source,
  segments: [
    {
      key: "K",
      expiry: source === "futures" ? "2026-12-29" : null,
      lotSize: 75,
      prevExpiry: null,
      bars: bars.map((b) => row(b.date, b.o, b.h, b.l, b.c, b.oi ?? undefined)),
    },
  ],
});

describe("rules", () => {
  it("ATR averages true ranges", () => {
    expect(atr(flat(20), 19)).toBeCloseTo(2, 6);
    expect(atr(flat(5), 4)).toBeNaN();
  });

  it("20-day breakout fires on a close above the prior 20-session high, with a 2 × ATR stop", () => {
    const bars = [...flat(25), rb(25, 100, 104, 100, 103)];
    const s = breakout20.entry(bars, 25)!;
    expect(s.dir).toBe(1);
    expect(s.stop).toBeCloseTo(103 - 2 * atr(bars, 25), 2);
    expect(s.target).toBeNull();
    expect(s.why).toMatch(/above the 20-session high of 101/);
    expect(breakout20.entry(bars, 24)).toBeNull();
    // exit long on a close below the prior 10-session low
    const more = [...bars, rb(26, 100, 100, 97, 98)];
    expect(breakout20.exit(more, 26, 1)).toMatch(/10-session low/);
  });

  it("EMA pullback buys a dip to the 20 EMA in an uptrend", () => {
    const up = Array.from({ length: 60 }, (_, i) => rb(i, 100 + i - 0.3, 100 + i + 1, 100 + i - 1, 100 + i));
    // the next session dips to the 20 EMA then closes up
    const e20approx = 100 + 59 - 9.5; // EMA20 of a straight line lags ~9.5 points
    const dip = rb(60, e20approx + 1, e20approx + 4, e20approx - 0.2, e20approx + 3);
    const s = emaPullback.entry([...up, dip], 60);
    expect(s?.dir).toBe(1);
    expect(s!.target! - dip.c).toBeCloseTo(2 * (dip.c - s!.stop), 2);
  });

  it("OI follow-through needs three closes and three OI rises on one contract", () => {
    const base = Array.from({ length: 16 }, (_, i) => rb(i, 100, 101, 99, 100, 1000));
    const up = [
      ...base,
      rb(16, 100, 102, 100, 101, 1100),
      rb(17, 101, 103, 101, 102, 1200),
      rb(18, 102, 104, 102, 103, 1300),
    ];
    expect(oiFollow.entry(up, 18)?.dir).toBe(1);
    const oiFalls = up.map((b, k) => (k === 18 ? { ...b, oi: 1150 } : b));
    expect(oiFollow.entry(oiFalls, 18)).toBeNull();
    const rolled = up.map((b, k) => (k === 18 ? { ...b, seg: 1 } : b));
    expect(oiFollow.entry(rolled, 18)).toBeNull();
    expect(
      oiFollow.entry(
        up.map((b) => ({ ...b, oi: null })),
        18,
      ),
    ).toBeNull();
  });
});

describe("engine runs the positional rules", () => {
  it("enters at the next open with the rule's stop and exits on the stop", () => {
    const bars = [...flat(25), rb(25, 100, 104, 100, 103), rb(26, 103.5, 104, 90, 92)];
    const r = runFuturesBacktest(buildSeries(daily(bars))!, {
      ...DEFAULT_FB_CONFIG,
      symbol: "NIFTY",
      strategy: "breakout20",
      slippagePct: 0,
      brokerId: "custom",
    });
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]).toMatchObject({ side: "LONG", entrySpot: 103.5, exitNote: "stop", entryDate: day(26) });
  });

  it("closes at the hold limit", () => {
    const bars = [
      ...flat(25),
      rb(25, 100, 104, 100, 103),
      ...Array.from({ length: 45 }, (_, k) =>
        rb(26 + k, 103 + k * 0.2, 104 + k * 0.2, 102.8 + k * 0.2, 103.5 + k * 0.2),
      ),
    ];
    const r = runFuturesBacktest(buildSeries(daily(bars))!, {
      ...DEFAULT_FB_CONFIG,
      symbol: "NIFTY",
      strategy: "breakout20",
      slippagePct: 0,
      brokerId: "custom",
    });
    expect(r.trades[0].exitNote).toBe("time");
    expect(r.trades[0].daysHeld).toBe(39);
  });
});

describe("qualification", () => {
  it("fails a pair with too few trades and says why", () => {
    const bars = [...flat(25), rb(25, 100, 104, 100, 103), rb(26, 103.5, 104, 90, 92)];
    const series = buildSeries(daily(bars))!;
    const res = runFuturesBacktest(series, { ...DEFAULT_FB_CONFIG, symbol: "NIFTY", strategy: "breakout20" });
    const p = judgePair(breakout20, "NIFTY", series, res);
    expect(p.passes).toBe(false);
    expect(p.failures.join(" ")).toMatch(new RegExp(`needs ${GATE.minTrades}`));
  });

  it("marks the OI rule as unusable on spot data", () => {
    const series = buildSeries(daily(flat(40)))!;
    const res = runFuturesBacktest(series, { ...DEFAULT_FB_CONFIG, symbol: "NIFTY", strategy: "oiFollow" });
    expect(judgePair(oiFollow, "NIFTY", series, res).failures[0]).toMatch(/open interest/);
  });

  it("a rule is live only with enough passing symbols", () => {
    const data: Record<string, SymbolData> = { A: { long: buildSeries(daily(flat(40))), futures: null } };
    const q = qualifyAll(data);
    expect(q.liveRules).toEqual([]);
    expect(q.callable).toEqual([]);
    expect(q.pairs.map((p) => p.ruleId).sort()).toEqual(["breakout20", "emaPullback"]);
    expect(q.universe.breakout20).toMatchObject({ tested: 1, profitable: 0 });
    expect(q.universe.oiFollow.tested).toBe(0);
  });

  it("a rule with enough passes is not live when it loses money across all symbols", () => {
    const base = qualifyAll({ A: { long: buildSeries(daily(flat(40))), futures: null } }).pairs[0];
    const row = (symbol: string, netPnl: number, passes: boolean) => ({ ...base, symbol, netPnl, passes });
    const winners = ["A", "B", "C"].map((s) => row(s, 10_000, true));
    const losers = ["D", "E", "F", "G", "H", "I", "J"].map((s) => row(s, -20_000, false));
    const u = judgeUniverse(breakout20, [...winners, ...losers]);
    expect(u).toMatchObject({ tested: 10, profitable: 3, net: -110_000 });
    expect(u.failures.join(" ")).toMatch(/all symbols combined/);
    expect(u.failures.join(" ")).toMatch(/3 of 10/);
    // broad and profitable overall: live
    const good = judgeUniverse(breakout20, [...winners, row("D", 2_000, false), row("E", -1_000, false)]);
    expect(good.failures).toEqual([]);
  });
});

describe("scanner and log", () => {
  const bars = [...flat(25), rb(25, 100, 104, 100, 103)];
  const series = buildSeries(daily(bars))!;
  const res = runFuturesBacktest(series, { ...DEFAULT_FB_CONFIG, symbol: "NIFTY", strategy: "breakout20" });
  const pair = { ...judgePair(breakout20, "NIFTY", series, res), passes: true, failures: [] };
  const data = { NIFTY: { long: series, futures: null } };

  it("reports a triggered call from the last close, with futures levels scaled by the basis", () => {
    const live = new Map<string, LiveQuote>([
      [
        "NIFTY",
        {
          ltp: 103.2 * 1.01,
          open: 103.5 * 1.01,
          high: 104 * 1.01,
          low: 103 * 1.01,
          spot: 103.2,
          oi: null,
          lotSize: 75,
        },
      ],
    ]);
    const calls = scanCalls([pair], data, live, day(26));
    const c = calls.find((x) => x.status === "triggered")!;
    expect(c).toMatchObject({
      symbol: "NIFTY",
      dir: 1,
      signalDate: day(25),
      refPrice: 103,
      priceBasis: "spot",
      lotSize: 75,
    });
    expect(c.futures!.ref).toBeCloseTo(103 * 1.01, 2);
    expect(c.riskPerLot).toBe(Math.round(Math.abs(c.futures!.ref - c.futures!.stop) * 75));
    expect(ruleBars(series)).toHaveLength(26);
  });

  it("shows a forming call from the live bar when the close has not confirmed yet", () => {
    const quiet = buildSeries(daily(flat(30)))!;
    const p2 = { ...pair, symbol: "X" };
    const live = new Map<string, LiveQuote>([
      ["X", { ltp: 106, open: 100, high: 106, low: 100, spot: 106, oi: null, lotSize: 50 }],
    ]);
    const calls = scanCalls([p2], { X: { long: quiet, futures: null } }, live, day(30));
    expect(calls.map((c) => c.status)).toEqual(["forming"]);
  });

  it("logs triggered calls once and grades them forward", () => {
    const calls = scanCalls([pair], data, new Map(), day(26));
    const log1 = mergeTriggered([], calls);
    expect(mergeTriggered(log1, calls)).toHaveLength(1);
    const c = log1[0].call;
    const after = [...bars, rb(26, 103.5, 112, 103, 111), rb(27, 111, 111, 95, 96)];
    const o = gradeCall(c, after);
    expect(o).toMatchObject({ status: "stop", entryDate: day(26), entryPrice: 103.5, exitDate: day(27) });
    expect(o.r).toBeCloseTo(-1, 1);
    expect(summariseLog([{ ...log1[0], outcome: o }])).toMatchObject({ total: 1, closed: 1, wins: 0 });
    expect(gradeCall(c, bars).status).toBe("pending");
  });
});
