/**
 * Many-symbol backtest: loads each symbol's candles one after another (paced, so a 20-symbol run stays well
 * inside Upstox's per-minute limit), keeps the candles, and re-runs the pure engine for every symbol whenever a
 * parameter changes, so re-ranking after a settings change is instant.
 */
import { useCallback, useMemo, useRef, useState } from "react";
import { proxyGet } from "@/lib/api/proxyClient";
import { summarise, type BatchRow } from "./batch";
import {
  buildSeries,
  runFuturesBacktest,
  type BacktestDataDTO,
  type FuturesBacktestConfig,
  type Series,
} from "./engine";
import { requestFor, type PeriodId } from "./useFuturesBacktest";
import type { BarInterval } from "./engine";

/** Pause between symbols (the proxy caches, so a re-run of the same list makes no upstream calls). */
export const BATCH_PAUSE_MS = 1500;

export interface BatchProgress {
  running: boolean;
  done: number;
  total: number;
  current: string | null;
}

export interface BatchFailure {
  symbol: string;
  reason: string;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    });
  });

export function useFuturesBatch(cfg: FuturesBacktestConfig) {
  const [series, setSeries] = useState<Record<string, Series>>({});
  const [failures, setFailures] = useState<BatchFailure[]>([]);
  const [progress, setProgress] = useState<BatchProgress>({ running: false, done: 0, total: 0, current: null });
  const abortRef = useRef<AbortController | null>(null);

  const run = useCallback(
    async (
      symbols: readonly string[],
      strategy: FuturesBacktestConfig["strategy"],
      period: PeriodId,
      barSize: Exclude<BarInterval, "1d">,
    ) => {
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      setSeries({});
      setFailures([]);
      setProgress({ running: true, done: 0, total: symbols.length, current: symbols[0] ?? null });
      for (let i = 0; i < symbols.length; i++) {
        if (ac.signal.aborted) break;
        const symbol = symbols[i];
        setProgress({ running: true, done: i, total: symbols.length, current: symbol });
        const env = await proxyGet<BacktestDataDTO>(
          "/api/x/futures-backtest-data",
          { ...requestFor(symbol, strategy, period, barSize) },
          { timeoutMs: 180_000, signal: ac.signal },
        );
        if (ac.signal.aborted) break;
        const s = buildSeries(env.data);
        if (s) setSeries((prev) => ({ ...prev, [symbol]: s }));
        else setFailures((prev) => [...prev, { symbol, reason: env.meta.reason ?? "No candles returned" }]);
        if (i < symbols.length - 1) await sleep(BATCH_PAUSE_MS, ac.signal);
      }
      setProgress((p) => ({
        running: false,
        done: ac.signal.aborted ? p.done : symbols.length,
        total: symbols.length,
        current: null,
      }));
    },
    [],
  );

  const stop = useCallback(() => abortRef.current?.abort(), []);

  const rows: BatchRow[] = useMemo(
    () =>
      Object.entries(series).map(([symbol, s]) =>
        summarise(symbol, s.source, runFuturesBacktest(s, { ...cfg, symbol })),
      ),
    [series, cfg],
  );

  /** Bar size the loaded candles have (null before a run): a strategy needing another size must re-run. */
  const interval = Object.values(series)[0]?.interval ?? null;

  return { run, stop, rows, failures, progress, loaded: Object.keys(series).length, interval };
}
