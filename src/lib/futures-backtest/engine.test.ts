import { describe, expect, it } from "vitest";
import { buildSeries, futuresTradesToCsv, runFuturesBacktest, DEFAULT_FB_CONFIG, type BacktestDataDTO, type FuturesBacktestConfig } from "./engine";
import type { Bar } from "@/lib/futures-screener/signals";

/** Epoch seconds for an IST date and time. */
const at = (date: string, hhmm: string) => Date.parse(`${date}T${hhmm}:00+05:30`) / 1000;
const b = (date: string, hhmm: string, o: number, h: number, l: number, c: number): Bar => [at(date, hhmm), o, h, l, c, 100];

const cfg = (p: Partial<FuturesBacktestConfig> = {}): FuturesBacktestConfig => ({ ...DEFAULT_FB_CONFIG, symbol: "NIFTY", slippagePct: 0, brokerId: "custom", ...p });

function spot(bars: Bar[], interval: "15m" | "1d" = "15m"): BacktestDataDTO {
  return { symbol: "NIFTY", interval, source: "spot", segments: [{ key: "NSE_INDEX|Nifty 50", expiry: null, lotSize: 75, prevExpiry: null, bars }] };
}

describe("buildSeries", () => {
  it("stitches near-month segments after each previous expiry and keeps the roll-in close", () => {
    const dto: BacktestDataDTO = {
      symbol: "NIFTY",
      interval: "1d",
      source: "futures",
      segments: [
        { key: "A", expiry: "2026-09-29", lotSize: 75, prevExpiry: null, bars: [b("2026-09-28", "00:00", 100, 101, 99, 100), b("2026-09-29", "00:00", 100, 102, 99, 101)] },
        { key: "B", expiry: "2026-10-27", lotSize: 65, prevExpiry: "2026-09-29", bars: [b("2026-09-29", "00:00", 105, 106, 104, 106), b("2026-09-30", "00:00", 106, 108, 105, 107)] },
      ],
    };
    const s = buildSeries(dto)!;
    expect(s.source).toBe("futures");
    expect(s.bars.map((x) => [x.date, x.c, x.seg])).toEqual([
      ["2026-09-28", 100, 0],
      ["2026-09-29", 101, 0],
      ["2026-09-30", 107, 1],
    ]);
    expect(s.segments[1]).toEqual({ expiry: "2026-10-27", lotSize: 65, rollInClose: 106 });
    expect(buildSeries({ segments: [] })).toBeNull();
  });
});

describe("intraday strategies", () => {
  // Day 1 sets the range (H 110, L 100, C 105 → range max(110−105, 105−100) = 5).
  const day1 = [b("2026-10-26", "09:15", 102, 110, 100, 105), b("2026-10-26", "15:15", 105, 105, 105, 105)];

  it("Dual Thrust buys the breakout at the trigger, reverses on the sell trigger and goes flat at 15:15", () => {
    const day2 = [
      b("2026-10-27", "09:15", 106, 107, 105.5, 106.5), // open 106 → buy 108.5, sell 103.5
      b("2026-10-27", "09:30", 106.5, 110, 106, 109), // buy at 108.5
      b("2026-10-27", "10:00", 109, 109, 103, 104), // sell trigger → reverse at 103.5
      b("2026-10-27", "15:15", 102, 102, 101, 101.5), // flat at 102 (open of the exit bar)
    ];
    const r = runFuturesBacktest(buildSeries(spot([...day1, ...day2]))!, cfg());
    expect(r.trades.map((t) => [t.side, t.entrySpot, t.exitSpot, t.exitNote])).toEqual([
      ["LONG", 108.5, 103.5, "reverse"],
      ["SHORT", 103.5, 102, "session"],
    ]);
    expect(r.trades[0].gross).toBe(-5 * 75);
    expect(r.trades[1].gross).toBe(1.5 * 75);
    // custom broker: no brokerage, but statutory charges still apply
    expect(r.trades[0].charges).toBeGreaterThan(0);
    expect(r.stats.trades).toBe(2);
  });

  it("Dual Thrust long-only never opens shorts", () => {
    const day2 = [b("2026-10-27", "09:15", 106, 106, 100, 101), b("2026-10-27", "15:15", 101, 101, 101, 101)];
    expect(runFuturesBacktest(buildSeries(spot([...day1, ...day2]))!, cfg({ longOnly: true })).trades).toHaveLength(0);
  });

  it("fills at the bar's open when it gaps through the trigger, and slippage worsens fills", () => {
    const day2 = [b("2026-10-27", "09:15", 106, 107, 105.5, 106.5), b("2026-10-27", "09:30", 112, 113, 111, 112), b("2026-10-27", "15:15", 112, 112, 112, 112)];
    const r = runFuturesBacktest(buildSeries(spot([...day1, ...day2]))!, cfg({ slippagePct: 0.1 }));
    expect(r.trades[0].entrySpot).toBeCloseTo(112 * 1.001, 6);
    expect(r.trades[0].exitSpot).toBeCloseTo(112 * 0.999, 6);
  });

  it("ORB buys the first break of the opening range with the stop at its low", () => {
    const day = [
      b("2026-10-27", "09:15", 100, 102, 99, 101), // range 99–102
      b("2026-10-27", "09:30", 101, 103, 100, 102.5), // long at 102
      b("2026-10-27", "09:45", 102.5, 102.5, 98, 98.5), // stop at 99
      b("2026-10-27", "10:00", 98.5, 104, 98, 103), // no second trade
      b("2026-10-27", "15:15", 103, 103, 103, 103),
    ];
    const r = runFuturesBacktest(buildSeries(spot(day))!, cfg({ strategy: "orb", orMinutes: 15 }));
    expect(r.trades.map((t) => [t.side, t.entrySpot, t.exitSpot, t.exitNote])).toEqual([["LONG", 102, 99, "stop"]]);
  });
});

describe("daily strategies", () => {
  const trend = (start: string, n: number, from: number, step: number): Bar[] =>
    Array.from({ length: n }, (_, i) => {
      const d = new Date(Date.parse(`${start}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
      const c = from + i * step + i * i * 0.01;
      return b(d, "00:00", c - 0.5, c + 1, c - 1, c);
    });

  it("MACD goes long in an uptrend at the next open and closes at the end of data", () => {
    const r = runFuturesBacktest(buildSeries(spot(trend("2026-01-01", 60, 100, 1), "1d"))!, cfg({ strategy: "macd" }));
    expect(r.trades.length).toBeGreaterThanOrEqual(1);
    const lastTrade = r.trades[r.trades.length - 1];
    expect(lastTrade).toMatchObject({ side: "LONG", exitNote: "end" });
    expect(lastTrade.net).toBeGreaterThan(0);
    expect(r.equity[r.equity.length - 1].equity).toBeCloseTo(r.stats.netPnl + DEFAULT_FB_CONFIG.capital, 6);
  });

  it("rolls a held position at both closes on the expiry day", () => {
    const a = trend("2026-01-01", 40, 100, 1);
    const lastA = a[a.length - 1];
    const expiryA = new Date(lastA[0] * 1000 + 5.5 * 3600_000).toISOString().slice(0, 10);
    const bBars = trend(expiryA, 10, lastA[4] + 20, 1); // first bar is on expiryA (the roll-in close)
    const dto: BacktestDataDTO = {
      symbol: "NIFTY",
      interval: "1d",
      source: "futures",
      segments: [
        { key: "A", expiry: expiryA, lotSize: 75, prevExpiry: null, bars: a },
        { key: "B", expiry: "2026-03-31", lotSize: 75, prevExpiry: expiryA, bars: bBars },
      ],
    };
    const r = runFuturesBacktest(buildSeries(dto)!, cfg({ strategy: "sar" }));
    const roll = r.trades.find((t) => t.exitNote === "roll");
    expect(roll).toBeDefined();
    expect(roll!.exitSpot).toBe(lastA[4]);
    const next = r.trades[r.trades.indexOf(roll!) + 1];
    expect(next.entrySpot).toBe(bBars[0][4]);
    expect(next.entryDate).toBe(expiryA);
  });
});

it("exports trades as CSV", () => {
  const day1 = [b("2026-10-26", "09:15", 102, 110, 100, 105)];
  const day2 = [b("2026-10-27", "09:15", 106, 110, 105, 109), b("2026-10-27", "15:15", 109, 109, 109, 109)];
  const r = runFuturesBacktest(buildSeries(spot([...day1, ...day2]))!, cfg());
  const csv = futuresTradesToCsv(r.trades, "NIFTY").split("\n");
  expect(csv[0]).toMatch(/^#,Symbol,Side/);
  expect(csv).toHaveLength(r.trades.length + 1);
});
