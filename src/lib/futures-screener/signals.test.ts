import { describe, expect, it } from "vitest";
import {
  bollinger,
  buildSignalRows,
  dualThrust,
  emaSeries,
  levelState,
  macd,
  normaliseSettings,
  openingRange,
  parabolicSar,
  rsi,
  signalCounts,
  sortSignals,
  triggerDistancePct,
  DEFAULT_SIGNAL_SETTINGS,
  type Bar,
  type LiveBar,
} from "./signals";

const bar = (i: number, o: number, h: number, l: number, c: number): Bar => [1_700_000_000 + i * 86_400, o, h, l, c, 1000];
/** Steady uptrend then a sharp drop on the last bar. */
const trendBars = (n: number, start = 100, step = 1): Bar[] => Array.from({ length: n }, (_, i) => {
  const c = start + i * step;
  return bar(i, c - 0.5, c + 1, c - 1, c);
});

describe("indicators", () => {
  it("EMA seeds with the SMA", () => {
    expect(emaSeries([1, 2, 3, 4], 3)).toEqual([null, null, 2, 3]);
  });

  it("RSI is 100 in a pure uptrend, low in a downtrend, null when short", () => {
    expect(rsi([1, 2, 3], 14)).toBeNull();
    expect(rsi(Array.from({ length: 20 }, (_, i) => 100 + i))).toBe(100);
    expect(rsi(Array.from({ length: 20 }, (_, i) => 100 - i))!).toBeLessThan(1);
  });

  it("MACD is bullish in an uptrend and reports a cross when the trend turns", () => {
    // Accelerating, so MACD stays clearly above its signal line (a straight line sits exactly on it).
    const up = Array.from({ length: 40 }, (_, i) => 100 + i * i * 0.05);
    expect(macd(up)).toMatchObject({ state: "bull", cross: null });
    const top = up[up.length - 1];
    const turn = [...up, ...Array.from({ length: 12 }, (_, i) => top - (i + 1) * 4)];
    let crossed = false;
    for (let n = up.length + 1; n <= turn.length; n++) if (macd(turn.slice(0, n))?.cross === "bear") crossed = true;
    expect(crossed).toBe(true);
    expect(macd(up.slice(0, 20))).toBeNull();
  });

  it("Bollinger %B: 0.5 at the mean, above 1 on a spike", () => {
    expect(bollinger(Array(20).fill(100))!.pctB).toBe(0.5);
    expect(bollinger([...Array(19).fill(100), 101, 130])!.pctB).toBeGreaterThan(1);
  });

  it("Parabolic SAR follows an uptrend and flips on a break", () => {
    const up = trendBars(15);
    expect(parabolicSar(up)).toMatchObject({ trend: "up", flipped: false });
    const brk = [...up, bar(15, 112, 112, 90, 91)];
    expect(parabolicSar(brk)).toMatchObject({ trend: "down", flipped: true });
    expect(parabolicSar(up.slice(0, 2))).toBeNull();
  });
});

describe("levels", () => {
  it("Dual Thrust uses max(HH − LC, HC − LL)", () => {
    const daily = [bar(0, 100, 110, 95, 105), bar(1, 105, 112, 100, 101)];
    // N=1: H=112, L=100, C=101 → max(112−101, 101−100) = 11
    expect(dualThrust(daily, 102, 0.5, 0.5, 1)).toEqual({ range: 11, buy: 107.5, sell: 96.5 });
    // N=2: HH=112, LL=95, HC=105, LC=101 → max(11, 10) = 11
    expect(dualThrust(daily, 102, 0.5, 0.5, 2)!.range).toBe(11);
    expect(dualThrust(daily, null, 0.5, 0.5, 1)).toBeNull();
  });

  it("opening range is forming until the window ends", () => {
    const bars = [bar(0, 100, 105, 99, 104), bar(1, 104, 107, 103, 106)];
    expect(openingRange(bars, 15, 9 * 60 + 25)).toEqual({ high: 105, low: 99, complete: false });
    expect(openingRange(bars, 15, 9 * 60 + 31)).toEqual({ high: 105, low: 99, complete: true });
    expect(openingRange(bars, 30, 9 * 60 + 46)).toEqual({ high: 107, low: 99, complete: true });
    expect(openingRange(bars.slice(0, 1), 30, 9 * 60 + 46)!.complete).toBe(false);
    expect(openingRange([], 15, 600)).toBeNull();
  });

  it("level state and trigger distance", () => {
    expect(levelState(110, 107, 96)).toBe("above");
    expect(levelState(90, 107, 96)).toBe("below");
    expect(levelState(100, 107, 96)).toBe("inside");
    expect(levelState(null, 107, 96)).toBeNull();
    expect(triggerDistancePct(110, 100, 90)).toBeCloseTo((10 / 110) * 100, 6);
    expect(triggerDistancePct(95, 100, 90)!).toBeLessThan(0);
  });

  it("normalises saved settings", () => {
    expect(normaliseSettings({ k1: 9, k2: -1, lookback: 2.6, orMinutes: 20 as never })).toEqual({ k1: 2, k2: 0.1, lookback: 3, orMinutes: 15 });
    expect(normaliseSettings(null)).toEqual(DEFAULT_SIGNAL_SETTINGS);
  });
});

describe("buildSignalRows", () => {
  it("combines candles with the live bar and filters / sorts", () => {
    const daily = trendBars(40);
    const data = {
      rows: [
        { symbol: "RELIANCE", kind: "FUTSTK", expiry: "2026-11-24", daily, opening: [bar(0, 139, 141, 138, 140)] },
        { symbol: "NIFTY", kind: "FUTIDX", expiry: "2026-11-24", daily, opening: [] },
        { symbol: "BAD", daily: [[1, 2] as unknown as Bar] },
      ],
    };
    const live = new Map<string, LiveBar>([
      ["RELIANCE", { ltp: 150, chgPct: 7, open: 140, high: 151, low: 139, volume: 10 }],
      ["NIFTY", { ltp: 140, chgPct: 0, open: 140, high: 140.5, low: 139.5, volume: 10 }],
    ]);
    const rows = buildSignalRows(data, live, DEFAULT_SIGNAL_SETTINGS, 10 * 60);
    expect(rows.map((r) => r.symbol)).toEqual(["RELIANCE", "NIFTY"]);
    const rel = rows[0];
    // last completed bar: H=140, L=138, C=139 → range max(1, 1)=1 → buy 140.5, sell 139.5
    expect(rel).toMatchObject({ kind: "STOCK", dtBuy: 140.5, dtSell: 139.5, dtState: "above", orHigh: 141, orLow: 138, orState: "above", sarTrend: "up", macdState: "bull" });
    expect(rows[1]).toMatchObject({ kind: "INDEX", dtState: "inside", orState: null });
    expect(signalCounts(rows)).toMatchObject({ "dt-long": 1, "or-up": 1, "dt-short": 0 });
    expect(sortSignals(rows, "dtDist", "desc")[0].symbol).toBe("RELIANCE");
  });
});
