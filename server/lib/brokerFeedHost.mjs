/**
 * Live feed from a non-Dhan broker (Upstox today) for the browser relay on ws://…/ws.
 *
 * The browser keys every tick by Dhan's "SEGMENT:securityId" and subscribes in Dhan's wire shape
 * ({ ExchangeSegment, SecurityId }). This host keeps that contract so no React consumer changes:
 *   - Dhan index ids (IDX_I:13 …) are mapped to the broker's index instrument and ticks come back
 *     keyed IDX_I:13 with the index symbol, exactly like Dhan's.
 *   - A SecurityId that already is a broker instrument key ("NSE_FO|50978", what a broker chain
 *     leg carries as security_id) streams under the key the browser asked for.
 *   - Plain numeric Dhan ids for anything else have no broker equivalent and are skipped.
 *
 * Owner rule (same as the Dhan feed): the browser socket that configured most recently owns the
 * single upstream connection; when it leaves, the next most recent owner takes over, else it stops.
 * Broker contract: adapter.createFeed(creds, { onTick(Quote), onStatus({ connected, reason }) }).
 */

const KEY_RE = /^[A-Z_]+\|[A-Za-z0-9 &.\-_]+$/;

export function isBrokerInstrumentKey(securityId) {
  return KEY_RE.test(String(securityId ?? ""));
}

/** Broker Quote -> the relay's tick shape (see TickData in src/lib/websocketClient.ts). */
export function quoteToTick(q, target) {
  const tick = {
    type: "full",
    key: `${target.seg}:${target.secId}`,
    exchangeSegment: target.seg,
    securityId: target.numeric ? Number(target.secId) : target.secId,
    symbol: target.symbol ?? String(target.secId),
    ltp: q.ltp,
    timestamp: Date.now(),
  };
  if (q.open > 0) tick.open = q.open;
  if (q.high > 0) tick.high = q.high;
  if (q.low > 0) tick.low = q.low;
  if (q.close > 0) {
    tick.prevClose = q.close;
    tick.change = Math.round((q.ltp - q.close) * 100) / 100;
    tick.changePercent = Math.round(((q.ltp - q.close) / q.close) * 10000) / 100;
  }
  if (Number.isFinite(q.volume)) tick.volume = q.volume;
  if (Number.isFinite(q.oi)) tick.oi = q.oi;
  if (q.bid > 0 || q.ask > 0) tick.depth = [{ bid: q.bid ?? 0, ask: q.ask ?? 0, bidQty: 0, askQty: 0, bidOrders: 0, askOrders: 0 }];
  return tick;
}

/**
 * @param {{ registry: { has(id): boolean, get(id): any }, indexTokens: Record<string, Record<string, string>>,
 *   indexIds: Record<string, number|string>, onTick(tick): void, onStatus(): void, log?: (msg: string) => void }} opts
 *   indexTokens: brokerId -> { NIFTY: "NSE_INDEX|Nifty 50", ... }; indexIds: Dhan IDX_I ids by symbol.
 */
export function createBrokerFeedHost({ registry, indexTokens = {}, indexIds = {}, onTick, onStatus, log = () => {} }) {
  const owners = new Map(); // owner -> { id, creds, fp }
  const symbolOfIndexId = Object.fromEntries(Object.entries(indexIds).map(([s, id]) => [String(id), s]));
  let current = null; // { id, fp, feed }
  let connected = false;
  let reason = null;
  let wanted = []; // last synced wire instruments
  const targetsByToken = new Map(); // broker token -> Map(wireKey -> target)

  const fingerprint = (id, creds) => `${id}:${Object.keys(creds).sort().map((k) => `${k}=${creds[k]}`).join("&")}`;

  /** Wire instrument -> { token, exchange, target } or null when the broker cannot stream it. */
  function translate(brokerId, i) {
    const seg = String(i.ExchangeSegment);
    const secId = String(i.SecurityId);
    if (seg === "IDX_I") {
      const symbol = symbolOfIndexId[secId];
      const token = symbol ? indexTokens[brokerId]?.[symbol] : null;
      if (!token) return null;
      return { token, exchange: token.startsWith("BSE") ? "BSE" : "NSE", target: { seg, secId, symbol, numeric: true } };
    }
    if (isBrokerInstrumentKey(secId)) return { token: secId, exchange: undefined, target: { seg, secId, numeric: false } };
    return null;
  }

  function resync() {
    if (!current) return;
    const next = new Map();
    for (const i of wanted) {
      const t = translate(current.id, i);
      if (!t) continue;
      let m = next.get(t.token);
      if (!m) { m = new Map(); next.set(t.token, m); }
      m.set(`${t.target.seg}:${t.target.secId}`, { ...t.target, exchange: t.exchange });
    }
    const added = [...next.keys()].filter((k) => !targetsByToken.has(k));
    const removed = [...targetsByToken.keys()].filter((k) => !next.has(k));
    targetsByToken.clear();
    for (const [k, v] of next) targetsByToken.set(k, v);
    const refOf = (token) => {
      const first = next.get(token)?.values().next().value;
      return { token, exchange: first?.exchange };
    };
    if (removed.length) current.feed.unsubscribe(removed.map((token) => ({ token })));
    if (added.length) current.feed.subscribe(added.map(refOf));
  }

  function stop() {
    if (!current) return;
    try { current.feed.close(); } catch { /* ignore */ }
    log(`  🔌 ${current.id} live feed stopped`);
    current = null;
    connected = false;
    targetsByToken.clear();
    onStatus();
  }

  function start(owner) {
    const { id, creds, fp } = owner;
    if (current?.fp === fp) return;
    stop();
    const adapter = registry.get(id);
    if (typeof adapter?.createFeed !== "function") return;
    reason = null;
    log(`  🔌 Connecting to the ${id} live feed…`);
    try {
      const feed = adapter.createFeed(creds, {
        onTick: (q) => {
          const targets = targetsByToken.get(String(q?.token));
          if (!targets || !(q.ltp > 0)) return;
          for (const t of targets.values()) onTick(quoteToTick(q, t));
        },
        onStatus: (s) => {
          connected = !!s?.connected;
          reason = s?.reason ?? null;
          if (connected) log(`  ✅ ${id} live feed connected`);
          onStatus();
        },
      });
      current = { id, fp, feed };
    } catch (e) {
      reason = String(e?.message ?? e).slice(0, 200);
      onStatus();
      return;
    }
    resync();
  }

  function reselect() {
    const list = [...owners.values()];
    const next = list[list.length - 1];
    if (!next) return stop();
    start(next);
  }

  return {
    /** A browser socket's broker keys. Returns false when the broker has no feed to offer. */
    configure(owner, id, creds) {
      if (!registry.has(id) || typeof registry.get(id)?.createFeed !== "function" || !creds) return false;
      owners.delete(owner);
      owners.set(owner, { id, creds, fp: fingerprint(id, creds) });
      reselect();
      return true;
    },
    release(owner) {
      if (!owners.delete(owner)) return;
      reselect();
    },
    /** The full set of instruments browser sockets want (the relay's registry values). */
    sync(list) {
      wanted = [...list];
      resync();
    },
    status() {
      return { broker: current?.id ?? null, connected: !!current && connected, reason };
    },
    close() {
      owners.clear();
      stop();
    },
  };
}
