/**
 * Upstox backtest candles: expired futures (Upstox Plus) stitched by expiry, the spot fallback when
 * the account has no Plus subscription, and input limits. Fetch is stubbed.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFetchStub } from "./contractHarness.mjs";
import { resetUpstoxInstrumentCache, UPSTOX_MASTER_URL } from "./upstoxInstruments.mjs";
import { dateChunks, fetchFuturesBacktestData, monthlyExpiries } from "./upstoxBacktest.mjs";

const creds = { accessToken: "dummy.upstox.token" };
const realFetch = globalThis.fetch;
const NOW = Date.parse("2026-10-27T12:00:00+05:30");
const exp = (iso) => Date.parse(`${iso}T23:59:59+05:30`);
const MASTER = [
  { segment: "NSE_INDEX", instrument_type: "INDEX", instrument_key: "NSE_INDEX|Nifty 50", trading_symbol: "NIFTY" },
  { segment: "NSE_FO", instrument_type: "FUT", instrument_key: "NSE_FO|2001", trading_symbol: "NIFTY FUT NOV", underlying_symbol: "NIFTY", underlying_type: "INDEX", expiry: exp("2026-11-24"), lot_size: 65, tick_size: 10 },
];
const candle = (date, c) => [`${date}T00:00:00+05:30`, c - 1, c + 1, c - 2, c, 1000, 5];
const ok = (candles) => ({ status: "success", data: { candles } });

beforeEach(() => resetUpstoxInstrumentCache());
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("helpers", () => {
  it("splits date ranges into inclusive chunks", () => {
    expect(dateChunks("2026-01-01", "2026-02-10", 28)).toEqual([
      ["2026-01-01", "2026-01-28"],
      ["2026-01-29", "2026-02-10"],
    ]);
  });

  it("keeps the last expiry of each month (monthly futures)", () => {
    expect(monthlyExpiries(["2026-09-02", "2026-09-29", "2026-09-16", "2026-10-06", "2026-10-27", "bad"])).toEqual(["2026-09-29", "2026-10-27"]);
  });
});

describe("fetchFuturesBacktestData", () => {
  it("stitches expired and listed futures when the account has Upstox Plus", async () => {
    const stub = createFetchStub([
      { method: "GET", url: UPSTOX_MASTER_URL, text: JSON.stringify(MASTER) },
      { method: "GET", urlPattern: "/v2/expired-instruments/expiries\\?", json: { status: "success", data: ["2026-09-22", "2026-09-29", "2026-10-20", "2026-10-27"] } },
      { method: "GET", urlPattern: "future/contract\\?.*expiry_date=2026-09-29", json: { status: "success", data: [{ instrument_type: "FUT", instrument_key: "NSE_FO|1|29-09-2026", expiry: "2026-09-29", lot_size: 75 }] } },
      { method: "GET", urlPattern: "historical-candle/NSE_FO%7C1%7C29-09-2026/day/2026-09-29/2026-09-15", json: ok([candle("2026-09-29", 101), candle("2026-09-15", 100)]) },
      { method: "GET", urlPattern: "/v3/historical-candle/NSE_FO%7C2001/days/1/2026-10-27/2026-09-29", json: ok([candle("2026-10-27", 110), candle("2026-09-29", 105)]) },
      { method: "GET", urlPattern: "/v3/historical-candle/NSE_INDEX%7CNifty%2050/days/1/2026-10-27/2026-05-18", json: ok([candle("2026-10-26", 25000), candle("2026-05-18", 23000)]) },
    ]);
    globalThis.fetch = stub.fetch;
    const r = await fetchFuturesBacktestData(creds, { symbol: "NIFTY", interval: "1d", from: "2026-09-15", to: "2026-10-27" }, { now: NOW });
    expect(r.data.source).toBe("futures");
    // warm-up: spot daily bars from 120 days before the start
    expect(r.data.signalDaily.map((x) => x[4])).toEqual([23000, 25000]);
    expect(r.data.segments.map((s) => [s.key, s.expiry, s.lotSize, s.prevExpiry, s.bars.length])).toEqual([
      ["NSE_FO|1|29-09-2026", "2026-09-29", 75, null, 2],
      ["NSE_FO|2001", "2026-11-24", 65, "2026-09-29", 2],
    ]);
    // futures bars keep the open interest at the close (7th element)
    expect(r.data.segments[0].bars[0][6]).toBe(5);
    // the 2026-10-27 expiry is today: still listed, not asked for as expired
    expect(stub.calls.some((c) => c.url.includes("expiry_date=2026-10-27"))).toBe(false);
  });

  it("falls back to the spot index without Upstox Plus", async () => {
    globalThis.fetch = createFetchStub([
      { method: "GET", url: UPSTOX_MASTER_URL, text: JSON.stringify(MASTER) },
      { method: "GET", urlPattern: "/v2/expired-instruments/expiries", status: 401, json: { status: "error", errors: [{ errorCode: "UDAPI1149", message: "This API is available exclusively with an Upstox Plus plan subscription." }] } },
      { method: "GET", urlPattern: "/v3/historical-candle/NSE_INDEX%7CNifty%2050/days/1/", json: ok([candle("2026-10-26", 25000), candle("2026-10-23", 24900)]) },
    ]).fetch;
    const r = await fetchFuturesBacktestData(creds, { symbol: "NIFTY", interval: "1d", from: "2026-10-01", to: "2026-10-27" }, { now: NOW });
    expect(r.data.source).toBe("spot");
    expect(r.data.reason).toMatch(/Upstox Plus/);
    expect(r.data.segments[0].bars.map((x) => x[4])).toEqual([24900, 25000]);
    expect(r.data.signalDaily).not.toBeNull();
  });

  it("rejects bad input and over-long ranges", async () => {
    await expect(fetchFuturesBacktestData(creds, { symbol: "NIFTY", interval: "2m", from: "2026-01-01", to: "2026-02-01" }, { now: NOW })).rejects.toThrow(/interval must be/);
    await expect(fetchFuturesBacktestData(creds, { symbol: "NIFTY", interval: "15m", from: "2024-01-01", to: "2026-02-01" }, { now: NOW })).rejects.toThrow(/At most/);
    await expect(fetchFuturesBacktestData(creds, { symbol: "NIFTY", interval: "1d", from: "2026-03-01", to: "2026-02-01" }, { now: NOW })).rejects.toThrow(/from ≤ to/);
  });

  it("retries a candle request once when Upstox times out", async () => {
    const stub = createFetchStub([
      { method: "GET", url: UPSTOX_MASTER_URL, text: JSON.stringify(MASTER) },
      { method: "GET", urlPattern: "/v2/expired-instruments/expiries", status: 401, json: { status: "error", errors: [{ errorCode: "UDAPI1149", message: "Plus only" }] } },
      { method: "GET", urlPattern: "/v3/historical-candle/NSE_INDEX%7CNifty%2050/days/1/", json: ok([candle("2026-10-26", 25000)]) },
    ]);
    let timedOut = 0;
    globalThis.fetch = async (input, init) => {
      if (String(input).includes("/days/1/2026-10-27/2026-10-01") && timedOut === 0) {
        timedOut += 1;
        throw new DOMException("slow", "TimeoutError");
      }
      return stub.fetch(input, init);
    };
    const r = await fetchFuturesBacktestData(creds, { symbol: "NIFTY", interval: "1d", from: "2026-10-01", to: "2026-10-27" }, { now: NOW });
    expect(timedOut).toBe(1);
    expect(r.data.segments[0].bars.map((x) => x[4])).toEqual([25000]);
  });
});
