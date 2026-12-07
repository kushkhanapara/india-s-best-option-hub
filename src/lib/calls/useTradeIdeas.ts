/**
 * Trade Ideas data: daily candles for the futures universe (≈2 years for the price rules, ≈6 months of real
 * futures with OI for the OI rule), the qualification gate over every (rule, symbol) pair, the live scan against
 * the futures snapshot, and the call log (new triggered calls added, open ones re-graded on each load).
 *
 * Symbols load one at a time (paced for Upstox's rate limits); the proxy caches daily candles for hours, so a
 * revisit is fast.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { proxyGet } from "@/lib/api/proxyClient";
import { istDateString } from "@/lib/options";
import { UNIVERSES } from "@/lib/futures-backtest/batch";
import { buildSeries, type BacktestDataDTO } from "@/lib/futures-backtest/engine";
import { getRule } from "@/lib/futures-backtest/rules";
import { requestFor } from "@/lib/futures-backtest/useFuturesBacktest";
import { hasLiveFuturesBroker, useFuturesScreener } from "@/lib/futures-screener/useFuturesScreener";
import { gradeCall, loadLog, mergeTriggered, saveLog, type LoggedCall } from "./log";
import { qualifyAll, seriesFor, type SymbolData } from "./qualify";
import { ruleBars, scanCalls, type LiveQuote } from "./scan";

export const IDEAS_UNIVERSE: readonly string[] = UNIVERSES.find((u) => u.id === "both")?.symbols ?? [];
const PAUSE_MS = 1200;

export interface IdeasProgress {
  running: boolean;
  done: number;
  total: number;
  current: string | null;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    });
  });

export function useTradeIdeas() {
  const available = hasLiveFuturesBroker();
  const [data, setData] = useState<Record<string, SymbolData>>({});
  const [failed, setFailed] = useState<string[]>([]);
  const [progress, setProgress] = useState<IdeasProgress>({
    running: false,
    done: 0,
    total: IDEAS_UNIVERSE.length,
    current: null,
  });
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const [log, setLog] = useState<LoggedCall[]>(() => loadLog());
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setFailed([]);
    const symbols = IDEAS_UNIVERSE;
    for (let i = 0; i < symbols.length; i++) {
      if (ac.signal.aborted) return;
      const symbol = symbols[i];
      setProgress({ running: true, done: i, total: symbols.length, current: symbol });
      const opts = { timeoutMs: 180_000, signal: ac.signal };
      const longEnv = await proxyGet<BacktestDataDTO>(
        "/api/x/futures-backtest-data",
        { ...requestFor(symbol, "breakout20", "2Y") },
        opts,
      );
      if (ac.signal.aborted) return;
      const futEnv = await proxyGet<BacktestDataDTO>(
        "/api/x/futures-backtest-data",
        { ...requestFor(symbol, "oiFollow", "6M") },
        opts,
      );
      if (ac.signal.aborted) return;
      const long = buildSeries(longEnv.data);
      const fut = buildSeries(futEnv.data);
      if (!long && !fut) setFailed((f) => [...f, symbol]);
      else setData((prev) => ({ ...prev, [symbol]: { long, futures: fut && fut.source === "futures" ? fut : null } }));
      if (i < symbols.length - 1) await sleep(PAUSE_MS, ac.signal);
    }
    setProgress({ running: false, done: symbols.length, total: symbols.length, current: null });
    setLoadedAt(Date.now());
  }, []);

  useEffect(() => {
    if (available) void load();
    return () => abortRef.current?.abort();
  }, [available, load]);

  const qualification = useMemo(() => qualifyAll(data), [data]);

  const screener = useFuturesScreener();
  const live = useMemo(() => {
    const m = new Map<string, LiveQuote>();
    if (screener.data?.mode !== "live") return m;
    for (const r of screener.data.rows)
      m.set(r.symbol, {
        ltp: r.ltp,
        open: r.open,
        high: r.high,
        low: r.low,
        spot: r.spot,
        oi: r.oi,
        lotSize: r.lotSize,
      });
    return m;
  }, [screener.data]);

  const today = istDateString();
  const calls = useMemo(
    () => scanCalls(qualification.callable, data, live, today),
    [qualification.callable, data, live, today],
  );

  // Log new triggered calls; re-grade every logged call that is not closed yet.
  useEffect(() => {
    if (progress.running || Object.keys(data).length === 0) return;
    setLog((prev) => {
      const merged = mergeTriggered(prev, calls).map((x) => {
        if (["stop", "target", "exit", "time"].includes(x.outcome.status)) return x;
        const rule = getRule(x.call.ruleId);
        const d = data[x.call.symbol];
        const series = rule && d ? seriesFor(rule, d) : null;
        if (!series) return x;
        const bars = ruleBars(series).filter((b) => b.date < today);
        return { ...x, outcome: gradeCall(x.call, bars) };
      });
      saveLog(merged);
      return merged;
    });
  }, [calls, data, progress.running, today]);

  const clearLog = useCallback(() => {
    saveLog([]);
    setLog([]);
  }, []);

  return {
    available,
    load,
    progress,
    loadedAt,
    failed,
    loaded: Object.keys(data).length,
    qualification,
    calls,
    liveOn: live.size > 0,
    log,
    clearLog,
  };
}
