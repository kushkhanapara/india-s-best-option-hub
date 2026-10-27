/**
 * Upstox candles for the Signals tab: daily bars exclude today and are cached for the day, opening
 * bars are today's first hour, and a symbol whose call fails is skipped. Fetch is stubbed.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFetchStub } from "./contractHarness.mjs";
import { resetUpstoxInstrumentCache, UPSTOX_MASTER_URL } from "./upstoxInstruments.mjs";
import { fetchFuturesSignalData, resetUpstoxSignalCache, toBars } from "./upstoxSignals.mjs";

const creds = { accessToken: "dummy.upstox.token" };
const realFetch = globalThis.fetch;
const exp = (iso) => Date.parse(`${iso}T23:59:59+05:30`);
// 2026-10-27 11:00 IST
const NOW = Date.parse("2026-10-27T11:00:00+05:30");

const MASTER = [
  { segment: "NSE_FO", instrument_type: "FUT", instrument_key: "NSE_FO|1001", trading_symbol: "RELIANCE FUT", underlying_symbol: "RELIANCE", underlying_type: "EQUITY", expiry: exp("2026-11-24"), lot_size: 500, tick_size: 10 },
  { segment: "NSE_FO", instrument_type: "FUT", instrument_key: "NSE_FO|1002", trading_symbol: "RELIANCE FUT DEC", underlying_symbol: "RELIANCE", underlying_type: "EQUITY", expiry: exp("2026-12-29"), lot_size: 500, tick_size: 10 },
  { segment: "NSE_FO", instrument_type: "FUT", instrument_key: "NSE_FO|3001", trading_symbol: "TCS FUT", underlying_symbol: "TCS", underlying_type: "EQUITY", expiry: exp("2026-11-24"), lot_size: 175, tick_size: 10 },
];

const daily = { status: "success", data: { candles: [
  ["2026-10-27T00:00:00+05:30", 1, 2, 1, 1.5, 10, 0], // today: must be dropped
  ["2026-10-26T00:00:00+05:30", 1500, 1520, 1490, 1510, 1000, 5],
  ["2026-10-23T00:00:00+05:30", 1480, 1505, 1475, 1500, 900, 5],
] } };
const intraday = { status: "success", data: { candles: [
  ["2026-10-27T10:15:00+05:30", 1, 1, 1, 1, 1, 0],
  ["2026-10-27T10:00:00+05:30", 1512, 1516, 1510, 1515, 1, 0],
  ["2026-10-27T09:45:00+05:30", 1511, 1514, 1508, 1512, 1, 0],
  ["2026-10-27T09:30:00+05:30", 1505, 1513, 1504, 1511, 1, 0],
  ["2026-10-27T09:15:00+05:30", 1508, 1512, 1500, 1505, 1, 0],
] } };

const responses = [
  { method: "GET", url: UPSTOX_MASTER_URL, text: JSON.stringify(MASTER) },
  { method: "GET", urlPattern: "historical-candle/NSE_FO%7C1001/days/1/2026-10-26/", json: daily },
  { method: "GET", urlPattern: "historical-candle/intraday/NSE_FO%7C1001/minutes/15$", json: intraday },
  { method: "GET", urlPattern: "historical-candle/.*NSE_FO%7C3001", status: 500, json: { status: "error", errors: [{ errorCode: "UDAPI100500", message: "boom" }] } },
];

beforeEach(() => {
  resetUpstoxInstrumentCache();
  resetUpstoxSignalCache();
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("upstox futures signal candles", () => {
  it("converts candles ascending and drops bad rows", () => {
    expect(toBars([["2026-10-26T00:00:00+05:30", 1, 2, 0.5, 1.5, 9], ["bad", 1, 1, 1, 1, 1], ["2026-10-23T00:00:00+05:30", 1, 2, 0.5, 0, 1]]))
      .toEqual([[Date.parse("2026-10-26T00:00:00+05:30") / 1000, 1, 2, 0.5, 1.5, 9]]);
  });

  it("returns near-month daily + opening bars, skips failures and caches daily bars", async () => {
    const stub = createFetchStub(responses);
    globalThis.fetch = stub.fetch;
    const r = await fetchFuturesSignalData(creds, { now: NOW });
    expect(r.data.skipped).toBe(1);
    expect(r.data.rows).toHaveLength(1);
    const rel = r.data.rows[0];
    expect(rel).toMatchObject({ symbol: "RELIANCE", kind: "FUTSTK", token: "NSE_FO|1001", expiry: "2026-11-24" });
    expect(rel.daily.map((b) => b[4])).toEqual([1500, 1510]);
    expect(rel.opening.map((b) => b[2])).toEqual([1512, 1513, 1514, 1516]);

    const before = stub.calls.filter((c) => c.url.includes("NSE_FO%7C1001")).length;
    await fetchFuturesSignalData(creds, { now: NOW + 5 * 60_000 });
    const after = stub.calls.filter((c) => c.url.includes("NSE_FO%7C1001")).length;
    expect(after).toBe(before); // daily cached for the day, opening hour complete after 10:15
  });
});
