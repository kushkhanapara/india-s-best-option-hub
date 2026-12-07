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

describe("exits, filters and the split", () => {
  // Day 1: range 5 (H 110, L 100, C 105). Day 2 opens 106 → buy 108.5, sell 103.5.
  const day1 = [b("2026-10-26", "09:15", 102, 110, 100, 105), b("2026-10-26", "15:15", 105, 105, 105, 105)];
  const entryBar = b("2026-10-27", "09:30", 106.5, 110, 106, 109);
  const open2 = b("2026-10-27", "09:15", 106, 107, 105.5, 106.5);
  const close2 = b("2026-10-27", "15:15", 104, 104, 104, 104);
  const run = (day2: Bar[], p: Partial<FuturesBacktestConfig>) => runFuturesBacktest(buildSeries(spot([...day1, ...day2]))!, cfg(p));

  it("a % stop exits from the bar after entry and keeps the day flat", () => {
    // long at 108.5, 1% stop = 107.415; the next bar trades down to 103 (also through the sell trigger)
    const r = run([open2, entryBar, b("2026-10-27", "10:00", 108, 108, 103, 104), close2], { stopPct: 1 });
    expect(r.trades.map((t) => [t.side, t.exitNote])).toEqual([["LONG", "stop"]]);
    expect(r.trades[0].exitSpot).toBeCloseTo(107.415, 6);
  });

  it("a % target takes profit at the target price", () => {
    const r = run([open2, entryBar, b("2026-10-27", "10:00", 109, 112, 108.8, 111), close2], { targetPct: 2 });
    expect(r.trades[0]).toMatchObject({ side: "LONG", exitNote: "target" });
    expect(r.trades[0].exitSpot).toBeCloseTo(108.5 * 1.02, 6);
  });

  it("assumes the stop first when one bar reaches both stop and target", () => {
    const r = run([open2, entryBar, b("2026-10-27", "10:00", 108.5, 115, 100, 110), close2], { stopPct: 1, targetPct: 2 });
    expect(r.trades[0].exitNote).toBe("stop");
  });

  it("with no reversals allowed the opposite trigger only exits", () => {
    const r = run([open2, entryBar, b("2026-10-27", "10:00", 109, 109, 103, 104), close2], { maxReversals: 0 });
    expect(r.trades.map((t) => [t.side, t.exitSpot, t.exitNote])).toEqual([["LONG", 103.5, "opposite"]]);
  });

  it("the trend filter blocks longs while the daily trend is down", () => {
    const down = Array.from({ length: 8 }, (_, i) => {
      const d = `2026-10-${String(14 + i).padStart(2, "0")}`;
      const c = 130 - i * 3;
      return [b(d, "09:15", c + 1, c + 2, c - 2, c), b(d, "15:15", c, c, c, c)];
    }).flat();
    const lastClose = 130 - 7 * 3; // 109
    const breakout = [b("2026-10-23", "09:15", 109, 109.5, 108.5, 109), b("2026-10-23", "09:30", 109, 125, 109, 124), b("2026-10-23", "15:15", 124, 124, 124, 124)];
    expect(lastClose).toBe(109);
    const series = buildSeries(spot([...down, ...breakout]))!;
    const off = runFuturesBacktest(series, cfg({ trendFilter: "none" }));
    const on = runFuturesBacktest(series, cfg({ trendFilter: "sar" }));
    expect(off.trades.some((t) => t.entryDate === "2026-10-23" && t.side === "LONG")).toBe(true);
    expect(on.trades.some((t) => t.entryDate === "2026-10-23" && t.side === "LONG")).toBe(false);
  });

  it("splits sessions into the first two-thirds and the last third", () => {
    const days = Array.from({ length: 9 }, (_, i) => {
      const d = `2026-10-${String(12 + i).padStart(2, "0")}`;
      return [b(d, "09:15", 100, 104, 98, 101), b(d, "09:30", 101, 107, 100, 106), b(d, "15:15", 106, 106, 106, 106)];
    }).flat();
    const r = runFuturesBacktest(buildSeries(spot(days))!, cfg());
    expect(r.split).not.toBeNull();
    expect(r.split!.first.to! < r.split!.last.from!).toBe(true);
    expect(r.split!.first.stats.trades + r.split!.last.stats.trades).toBe(r.stats.trades);
    expect(r.split!.first.stats.netPnl + r.split!.last.stats.netPnl).toBeCloseTo(r.stats.netPnl, 6);
  });
});

it("daily strategies do not re-enter a stopped direction until the signal changes", () => {
  const days = Array.from({ length: 60 }, (_, i) => {
    const d = new Date(Date.parse("2026-01-01T00:00:00Z") + i * 86_400_000).toISOString().slice(0, 10);
    const c = 100 + i + i * i * 0.01;
    // a deep intraday dip on day 45 (below any entry so far) hits the 1% stop; closes keep trending up
    const low = i === 45 ? 90 : c - 1;
    return b(d, "00:00", c - 0.5, c + 1, low, c);
  });
  const r = runFuturesBacktest(buildSeries(spot(days, "1d"))!, cfg({ strategy: "macd", stopPct: 1 }));
  const stopped = r.trades.filter((t) => t.exitNote === "stop");
  expect(stopped).toHaveLength(1);
  // still an uptrend after the stop: no new long, so the stop is the last trade
  expect(r.trades[r.trades.length - 1].exitNote).toBe("stop");
});

describe("trend warm-up from the underlying's daily bars", () => {
  // Traded range: one intraday day only, a big upside breakout.
  const day1 = [b("2026-10-26", "09:15", 102, 110, 100, 105), b("2026-10-26", "15:15", 105, 105, 105, 105)];
  const day2 = [b("2026-10-27", "09:15", 106, 107, 105.5, 106.5), b("2026-10-27", "09:30", 106.5, 115, 106, 114), b("2026-10-27", "15:15", 114, 114, 114, 114)];
  const dailyTrend = (step: number): Bar[] =>
    Array.from({ length: 60 }, (_, i) => {
      const d = new Date(Date.parse("2026-08-25T00:00:00Z") + i * 86_400_000).toISOString().slice(0, 10);
      // accelerating, so MACD sits clearly on one side of its signal line
      const c = 200 + i * step + Math.sign(step) * i * i * 0.02;
      return b(d, "00:00", c - step / 2, c + 1, c - 1, c);
    }).filter((x) => new Date(x[0] * 1000).toISOString().slice(0, 10) < "2026-10-27");
  const withDaily = (daily: Bar[] | null) => ({ ...spot([...day1, ...day2]), signalDaily: daily });

  it("without warm-up the filter has no trend yet and blocks every trade", () => {
    const r = runFuturesBacktest(buildSeries(withDaily(null))!, cfg({ trendFilter: "macd" }));
    expect(r.trades).toHaveLength(0);
  });

  it("with warm-up an uptrend allows the long on the first traded day", () => {
    const r = runFuturesBacktest(buildSeries(withDaily(dailyTrend(0.5)))!, cfg({ trendFilter: "macd" }));
    expect(r.trades.map((t) => [t.entryDate, t.side])).toEqual([["2026-10-27", "LONG"]]);
    const sar = runFuturesBacktest(buildSeries(withDaily(dailyTrend(0.5)))!, cfg({ trendFilter: "sar" }));
    expect(sar.trades.map((t) => t.side)).toEqual(["LONG"]);
  });

  it("with warm-up a downtrend blocks the long", () => {
    const r = runFuturesBacktest(buildSeries(withDaily(dailyTrend(-0.5)))!, cfg({ trendFilter: "macd" }));
    expect(r.trades).toHaveLength(0);
  });
});

describe("OI confirmation filter", () => {
  /** Bar with open interest as the 7th element. */
  const bo = (date: string, hhmm: string, o: number, h: number, l: number, c: number, oi: number | null) =>
    [...b(date, hhmm, o, h, l, c), oi] as unknown as Bar;
  const fut = (bars: Bar[]): BacktestDataDTO => ({ symbol: "NIFTY", interval: "15m", source: "futures", segments: [{ key: "F", expiry: "2026-10-27", lotSize: 75, prevExpiry: null, bars }] });
  // Day 1 range 5, closing OI 1000. Day 2 opens 106 → buy trigger 108.5, crossed on the 09:30 bar.
  const day1 = [bo("2026-10-26", "09:15", 102, 110, 100, 105, 900), bo("2026-10-26", "15:15", 105, 105, 105, 105, 1000)];
  const day2 = (oiAt0915: number) => [
    bo("2026-10-27", "09:15", 106, 107, 105.5, 106.5, oiAt0915),
    bo("2026-10-27", "09:30", 106.5, 110, 106, 109, 1200),
    bo("2026-10-27", "15:15", 109, 109, 109, 109, 1200),
  ];
  const run = (bars: Bar[], p: Partial<FuturesBacktestConfig>) => runFuturesBacktest(buildSeries(fut(bars))!, cfg(p));

  it("'day' allows the breakout when OI at the last completed bar is above yesterday's close", () => {
    const r = run([...day1, ...day2(1100)], { oiFilter: "day" });
    expect(r.oiFilter).toBe("applied");
    expect(r.trades.map((t) => t.side)).toEqual(["LONG"]);
  });

  it("'day' blocks it when OI has fallen (the entry bar's own OI is not used: it is not complete yet)", () => {
    expect(run([...day1, ...day2(950)], { oiFilter: "day" }).trades).toHaveLength(0);
  });

  it("needs the rise to exceed the minimum %", () => {
    expect(run([...day1, ...day2(1050)], { oiFilter: "day", oiMinPct: 10 }).trades).toHaveLength(0);
    expect(run([...day1, ...day2(1150)], { oiFilter: "day", oiMinPct: 10 }).trades).toHaveLength(1);
  });

  it("'recent' compares with the OI three bars before the last completed bar", () => {
    const rising = [
      bo("2026-10-26", "09:15", 102, 110, 100, 105, 900),
      bo("2026-10-26", "15:15", 105, 105, 105, 105, 1000),
      bo("2026-10-27", "09:15", 106, 106.4, 105.5, 106, 1010),
      bo("2026-10-27", "09:30", 106, 106.4, 105.5, 106, 1020),
      bo("2026-10-27", "09:45", 106, 106.4, 105.5, 106, 1100), // vs 3 bars back (1000): rising
      bo("2026-10-27", "10:00", 106, 110, 106, 109, 1100),
      bo("2026-10-27", "15:15", 109, 109, 109, 109, 1100),
    ];
    expect(run(rising, { oiFilter: "recent" }).trades.map((t) => t.side)).toEqual(["LONG"]);
    const falling = rising.map((x, k) => (k === 4 ? bo("2026-10-27", "09:45", 106, 106.4, 105.5, 106, 980) : x));
    expect(run(falling, { oiFilter: "recent" }).trades).toHaveLength(0);
  });

  it("never compares OI across a roll", () => {
    const dto: BacktestDataDTO = {
      symbol: "NIFTY",
      interval: "15m",
      source: "futures",
      segments: [
        { key: "A", expiry: "2026-10-26", lotSize: 75, prevExpiry: null, bars: day1 },
        { key: "B", expiry: "2026-11-24", lotSize: 75, prevExpiry: "2026-10-26", bars: day2(5_000_000) },
      ],
    };
    expect(runFuturesBacktest(buildSeries(dto)!, cfg({ oiFilter: "day" })).trades).toHaveLength(0);
  });

  it("is reported unavailable (and not applied) on spot data without OI", () => {
    const plain = [b("2026-10-26", "09:15", 102, 110, 100, 105), b("2026-10-26", "15:15", 105, 105, 105, 105), b("2026-10-27", "09:15", 106, 107, 105.5, 106.5), b("2026-10-27", "09:30", 106.5, 110, 106, 109), b("2026-10-27", "15:15", 109, 109, 109, 109)];
    const r = runFuturesBacktest(buildSeries(spot(plain))!, cfg({ oiFilter: "day" }));
    expect(r.oiFilter).toBe("unavailable");
    expect(r.trades).toHaveLength(1);
  });

  it("daily strategies enter only after an OI rise and keep the position when OI later falls", () => {
    const days = Array.from({ length: 60 }, (_, i) => {
      const d = new Date(Date.parse("2026-01-01T00:00:00Z") + i * 86_400_000).toISOString().slice(0, 10);
      const c = 100 + i + i * i * 0.01;
      // OI flat until day 45, rises on day 45, then falls
      const oi = i < 45 ? 1000 : i === 45 ? 1200 : 1200 - (i - 45) * 10;
      return bo(d, "00:00", c - 0.5, c + 1, c - 1, c, oi);
    });
    const dto: BacktestDataDTO = { symbol: "NIFTY", interval: "1d", source: "futures", segments: [{ key: "F", expiry: "2026-12-29", lotSize: 75, prevExpiry: null, bars: days }] };
    const r = runFuturesBacktest(buildSeries(dto)!, cfg({ strategy: "macd", oiFilter: "day" }));
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]).toMatchObject({ side: "LONG", exitNote: "end" });
    // entered on the open after the OI rise on day 45
    expect(r.trades[0].entryDate).toBe(new Date(Date.parse("2026-01-01T00:00:00Z") + 46 * 86_400_000).toISOString().slice(0, 10));
  });
});

describe("corporate actions (splits and bonuses)", () => {
  const dates = (n: number) => Array.from({ length: n }, (_, i) => new Date(Date.parse("2026-01-01T00:00:00Z") + i * 86_400_000).toISOString().slice(0, 10));

  it("back-adjusts prices, OI and lot size before a 1:1 bonus so it is not read as a crash", () => {
    const d = dates(4);
    const dto: BacktestDataDTO = {
      symbol: "HDFCBANK",
      interval: "1d",
      source: "futures",
      segments: [
        {
          key: "F",
          expiry: "2026-02-24",
          lotSize: 550,
          prevExpiry: null,
          bars: [
            [...b(d[0], "00:00", 1990, 2010, 1980, 2000), 1_000_000] as unknown as Bar,
            [...b(d[1], "00:00", 2000, 2020, 1995, 2010), 1_100_000] as unknown as Bar,
            [...b(d[2], "00:00", 1006, 1012, 1000, 1010), 2_300_000] as unknown as Bar, // ex-bonus: price halves, OI doubles
            [...b(d[3], "00:00", 1010, 1020, 1005, 1015), 2_400_000] as unknown as Bar,
          ],
        },
      ],
    };
    const s = buildSeries(dto)!;
    expect(s.adjustments.map((x) => x.date)).toEqual([d[2]]);
    expect(s.adjustments[0].ratio).toBeCloseTo(1006 / 2010, 2);
    // earlier bars on the new scale
    expect(s.bars[1].c).toBeCloseTo(2010 * (1006 / 2010), 6);
    expect(s.bars[0].oi).toBeCloseTo(1_000_000 / (1006 / 2010), 0);
    expect(s.segments[0].lotSize).toBe(Math.round(550 / (1006 / 2010)));
    expect(s.bars[3].c).toBe(1015);
  });

  it("leaves normal moves and contract rolls alone", () => {
    const d = dates(3);
    const s = buildSeries({
      symbol: "NIFTY",
      interval: "1d",
      source: "spot",
      segments: [{ key: "S", expiry: null, lotSize: 75, prevExpiry: null, bars: [b(d[0], "00:00", 100, 101, 99, 100), b(d[1], "00:00", 92, 93, 88, 90), b(d[2], "00:00", 90, 95, 89, 94)] }],
    })!;
    expect(s.adjustments).toEqual([]);
    expect(s.bars[0].c).toBe(100);
  });

  it("a position held over a bonus does not book a fake 50% loss", () => {
    const d = dates(70);
    // steady uptrend, 1:1 bonus on day 40
    const raw = d.map((dt, i) => {
      // accelerating (a straight line puts MACD on its signal line), halved by the bonus from day 40
      const p = (100 + i + i * i * 0.02) * (i >= 40 ? 0.5 : 1);
      return b(dt, "00:00", p - 0.2, p + 1, p - 1, p);
    });
    const dto = { ...spot(raw, "1d") };
    const r = runFuturesBacktest(buildSeries(dto)!, cfg({ strategy: "macd" }));
    expect(r.trades.every((t) => t.net > -1000)).toBe(true);
  });
});
