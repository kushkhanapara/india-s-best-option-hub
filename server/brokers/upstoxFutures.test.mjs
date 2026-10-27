/**
 * Upstox stock underlyings and the live futures snapshot: stock symbols resolve to their NSE_EQ key
 * from the master (indices never load it), and the snapshot batches every future plus its spot into
 * quote calls and derives change, basis and OI change. No network or disk: fetch is stubbed and the
 * snapshot store is mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prevOi = new Map();
vi.mock("../lib/dailySnapshotStore.mjs", () => ({
  getPreviousValue: (_ns, key) => prevOi.get(key) ?? null,
  recordLatestSnapshot: vi.fn(),
}));

const { createFetchStub } = await import("./contractHarness.mjs");
const { resetUpstoxInstrumentCache, underlyingKey, UPSTOX_MASTER_URL } = await import("./upstoxInstruments.mjs");
const { fetchFuturesSnapshot } = await import("./upstoxFutures.mjs");
const { resetUpstoxSignalCache, warmPreviousOi } = await import("./upstoxSignals.mjs");

const creds = { accessToken: "dummy.upstox.token" };
const realFetch = globalThis.fetch;
const DAY = 86_400_000;
const exp = (iso) => Date.parse(`${iso}T23:59:59+05:30`);

const MASTER = [
  { segment: "NSE_INDEX", instrument_type: "INDEX", instrument_key: "NSE_INDEX|Nifty 50", trading_symbol: "NIFTY", name: "Nifty 50" },
  { segment: "NSE_EQ", instrument_type: "EQ", instrument_key: "NSE_EQ|INE002A01018", trading_symbol: "RELIANCE", lot_size: 1, tick_size: 10 },
  { segment: "NSE_EQ", instrument_type: "EQ", instrument_key: "NSE_EQ|INE000000000", trading_symbol: "NOTFNO", lot_size: 1, tick_size: 5 },
  { segment: "NSE_FO", instrument_type: "FUT", instrument_key: "NSE_FO|1001", trading_symbol: "RELIANCE FUT 25 NOV 26", underlying_symbol: "RELIANCE", underlying_type: "EQUITY", expiry: exp("2026-11-24"), lot_size: 500, tick_size: 10 },
  { segment: "NSE_FO", instrument_type: "FUT", instrument_key: "NSE_FO|1002", trading_symbol: "RELIANCE FUT 30 DEC 26", underlying_symbol: "RELIANCE", underlying_type: "EQUITY", expiry: exp("2026-12-29"), lot_size: 500, tick_size: 10 },
  { segment: "NSE_FO", instrument_type: "FUT", instrument_key: "NSE_FO|2001", trading_symbol: "NIFTY FUT 25 NOV 26", underlying_symbol: "NIFTY", underlying_type: "INDEX", expiry: exp("2026-11-24"), lot_size: 65, tick_size: 10 },
  { segment: "NSE_FO", instrument_type: "FUT", instrument_key: "NSE_FO|0999", trading_symbol: "NIFTY FUT EXPIRED", underlying_symbol: "NIFTY", underlying_type: "INDEX", expiry: Date.now() - 10 * DAY, lot_size: 65, tick_size: 10 },
];

const masterResponse = { method: "GET", url: UPSTOX_MASTER_URL, text: JSON.stringify(MASTER) };
const quote = (key, ltp, net, extra = {}) => ({ instrument_token: key, last_price: ltp, net_change: net, ...extra });

async function withFetch(responses, fn) {
  const stub = createFetchStub(responses);
  globalThis.fetch = stub.fetch;
  try {
    return { value: await fn(), calls: stub.calls };
  } finally {
    globalThis.fetch = realFetch;
  }
}

beforeEach(() => {
  resetUpstoxInstrumentCache();
  resetUpstoxSignalCache();
  prevOi.clear();
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("upstox underlyingKey", () => {
  it("returns fixed index keys without downloading the master", async () => {
    const { value, calls } = await withFetch([], () => underlyingKey("nifty"));
    expect(value).toBe("NSE_INDEX|Nifty 50");
    expect(calls).toHaveLength(0);
  });

  it("resolves an F&O stock to its NSE_EQ key and refuses a stock without futures", async () => {
    const { value } = await withFetch([masterResponse], () => underlyingKey("RELIANCE"));
    expect(value).toBe("NSE_EQ|INE002A01018");
    await expect(withFetch([masterResponse], () => underlyingKey("NOTFNO"))).rejects.toThrow(/Unknown symbol for Upstox/);
  });
});

describe("upstox fetchFuturesSnapshot", () => {
  it("batches futures and spots, derives change, basis, OI change and rollover", async () => {
    prevOi.set("NSE_FO|1001", 1_000_000);
    const quotes = {
      method: "GET",
      urlPattern: "^https://api\\.upstox\\.com/v2/market-quote/quotes\\?",
      json: {
        status: "success",
        data: {
          "NSE_EQ:RELIANCE": quote("NSE_EQ|INE002A01018", 1500, 15),
          "NSE_FO:RELIANCE25NOV": quote("NSE_FO|1001", 1510, 20, { oi: 1_100_000, volume: 5000 }),
          "NSE_FO:RELIANCE25DEC": quote("NSE_FO|1002", 1520, 18, { oi: 100_000 }),
          "NSE_INDEX:Nifty 50": quote("NSE_INDEX|Nifty 50", 25000, -50),
          "NSE_FO:NIFTY25NOV": quote("NSE_FO|2001", 25100, -40, { oi: 2_000_000 }),
        },
      },
    };
    const { value, calls } = await withFetch([masterResponse, quotes], () => fetchFuturesSnapshot(creds));
    const quoteCalls = calls.filter((c) => c.url.includes("/market-quote/quotes"));
    expect(quoteCalls).toHaveLength(1);
    expect(decodeURIComponent(quoteCalls[0].url)).not.toContain("NSE_FO|0999");

    const rel = value.data.rows.find((r) => r.symbol === "RELIANCE");
    expect(rel).toMatchObject({ kind: "FUTSTK", spot: 1500, basis: 10, basisPct: 0.67 });
    expect(rel.contracts).toHaveLength(2);
    expect(rel.contracts[0]).toMatchObject({ token: "NSE_FO|1001", expiry: "2026-11-24", prevClose: 1490, chgPct: 1.34, oi: 1_100_000, oiChgPct: 10, buildup: "Long Buildup" });
    expect(rel.contracts[1]).toMatchObject({ prevOi: null, oiChgPct: null });

    const nifty = value.data.rows.find((r) => r.symbol === "NIFTY");
    expect(nifty).toMatchObject({ kind: "FUTIDX", spot: 25000 });
    expect(nifty.contracts.map((c) => c.token)).toEqual(["NSE_FO|2001"]);
  });

  it("takes the previous OI from the contract's daily candle once it is cached", async () => {
    const quotes = {
      method: "GET",
      urlPattern: "^https://api\\.upstox\\.com/v2/market-quote/quotes\\?",
      json: { status: "success", data: { "NSE_FO:NIFTY": quote("NSE_FO|2001", 25100, -40, { oi: 2_200_000 }) } },
    };
    const day = new Date(Date.now() - 86_400_000 + 5.5 * 3600_000).toISOString().slice(0, 10);
    const candles = {
      method: "GET",
      urlPattern: "/v3/historical-candle/NSE_FO%7C2001/days/1/",
      json: { status: "success", data: { candles: [[`${day}T00:00:00+05:30`, 25000, 25200, 24900, 25140, 1000, 2_000_000]] } },
    };
    const empty = { method: "GET", urlPattern: "/v3/historical-candle/", json: { status: "success", data: { candles: [] } } };
    globalThis.fetch = createFetchStub([masterResponse, quotes, candles, empty]).fetch;
    try {
      const first = await fetchFuturesSnapshot(creds);
      expect(first.data.rows.find((r) => r.symbol === "NIFTY").contracts[0].oiChgPct).toBeNull();
      await warmPreviousOi(creds, ["NSE_FO|2001"]);
      const second = await fetchFuturesSnapshot(creds);
      expect(second.data.rows.find((r) => r.symbol === "NIFTY").contracts[0]).toMatchObject({ prevOi: 2_000_000, oiChgPct: 10, buildup: "Short Buildup" });
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
