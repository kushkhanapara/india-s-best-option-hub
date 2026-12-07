import { describe, expect, it, vi } from "vitest";
import { createBrokerFeedHost, isBrokerInstrumentKey, quoteToTick } from "./brokerFeedHost.mjs";

function fakeRegistry() {
  const feeds = [];
  const adapter = {
    createFeed: vi.fn((creds, handlers) => {
      const feed = { creds, handlers, subscribed: new Set(), closed: false };
      feed.subscribe = vi.fn((refs) => refs.forEach((r) => feed.subscribed.add(r.token)));
      feed.unsubscribe = vi.fn((refs) => refs.forEach((r) => feed.subscribed.delete(r.token)));
      feed.close = vi.fn(() => {
        feed.closed = true;
      });
      feeds.push(feed);
      return feed;
    }),
  };
  return { feeds, adapter, registry: { has: (id) => id === "upstox", get: () => adapter } };
}

function setup() {
  const { feeds, registry } = fakeRegistry();
  const ticks = [];
  const onStatus = vi.fn();
  const host = createBrokerFeedHost({
    registry,
    indexTokens: { upstox: { NIFTY: "NSE_INDEX|Nifty 50", SENSEX: "BSE_INDEX|SENSEX" } },
    indexIds: { NIFTY: 13, SENSEX: 51 },
    onTick: (t) => ticks.push(t),
    onStatus,
  });
  return { host, feeds, ticks, onStatus };
}

const NIFTY_WIRE = { ExchangeSegment: "IDX_I", SecurityId: "13" };

describe("brokerFeedHost", () => {
  it("recognises broker instrument keys", () => {
    expect(isBrokerInstrumentKey("NSE_FO|50978")).toBe(true);
    expect(isBrokerInstrumentKey("NSE_INDEX|Nifty 50")).toBe(true);
    expect(isBrokerInstrumentKey("13")).toBe(false);
  });

  it("maps Dhan index ids to broker keys and emits ticks under the Dhan key", () => {
    const { host, feeds, ticks } = setup();
    expect(host.configure("sock1", "upstox", { accessToken: "t" })).toBe(true);
    host.sync([NIFTY_WIRE, { ExchangeSegment: "NSE_FNO", SecurityId: "NSE_FO|50978" }, { ExchangeSegment: "NSE_FNO", SecurityId: "49081" }]);
    expect([...feeds[0].subscribed]).toEqual(["NSE_INDEX|Nifty 50", "NSE_FO|50978"]);

    feeds[0].handlers.onTick({ token: "NSE_INDEX|Nifty 50", ltp: 25100, close: 25000, open: 25010, high: 25150, low: 24990, volume: null, oi: null, bid: null, ask: null });
    expect(ticks[0]).toMatchObject({ key: "IDX_I:13", exchangeSegment: "IDX_I", securityId: 13, symbol: "NIFTY", ltp: 25100, prevClose: 25000, change: 100, changePercent: 0.4 });

    feeds[0].handlers.onTick({ token: "NSE_FO|50978", ltp: 120, close: 0, oi: 5000, bid: 119.5, ask: 120.5 });
    expect(ticks[1]).toMatchObject({ key: "NSE_FNO:NSE_FO|50978", securityId: "NSE_FO|50978", oi: 5000 });
  });

  it("diffs subscriptions on sync and ignores ticks it no longer wants", () => {
    const { host, feeds, ticks } = setup();
    host.configure("sock1", "upstox", { accessToken: "t" });
    host.sync([NIFTY_WIRE, { ExchangeSegment: "IDX_I", SecurityId: "51" }]);
    host.sync([NIFTY_WIRE]);
    expect(feeds[0].unsubscribe).toHaveBeenCalledWith([{ token: "BSE_INDEX|SENSEX" }]);
    feeds[0].handlers.onTick({ token: "BSE_INDEX|SENSEX", ltp: 80000 });
    expect(ticks).toHaveLength(0);
  });

  it("follows the most recent owner and stops when the last one leaves", () => {
    const { host, feeds } = setup();
    host.configure("a", "upstox", { accessToken: "one" });
    host.configure("b", "upstox", { accessToken: "two" });
    expect(feeds).toHaveLength(2);
    expect(feeds[0].closed).toBe(true);
    host.configure("a", "upstox", { accessToken: "one" });
    expect(feeds).toHaveLength(3);
    host.release("a");
    expect(feeds[3].creds.accessToken).toBe("two");
    host.release("b");
    expect(feeds[3].closed).toBe(true);
    expect(host.status()).toEqual({ broker: null, connected: false, reason: null });
  });

  it("reports connection status from the adapter", () => {
    const { host, feeds, onStatus } = setup();
    host.configure("a", "upstox", { accessToken: "t" });
    feeds[0].handlers.onStatus({ connected: true });
    expect(host.status()).toMatchObject({ broker: "upstox", connected: true });
    feeds[0].handlers.onStatus({ connected: false, reason: "token expired" });
    expect(host.status()).toMatchObject({ connected: false, reason: "token expired" });
    expect(onStatus).toHaveBeenCalled();
  });

  it("refuses brokers without a feed", () => {
    const { host } = setup();
    expect(host.configure("a", "zerodha", { accessToken: "t" })).toBe(false);
  });

  it("quoteToTick leaves out fields the broker did not send", () => {
    const t = quoteToTick({ token: "X|1", ltp: 10, close: null, volume: null, oi: null }, { seg: "NSE_FNO", secId: "X|1", numeric: false });
    expect(t).not.toHaveProperty("prevClose");
    expect(t).not.toHaveProperty("depth");
  });
});
