/**
 * Signals tab data: candles from /api/x/futures-signals (Upstox; the proxy caches daily bars for the
 * day, so this is cheap after the first load) combined with the live futures snapshot for today's bar.
 * Settings are a per-viewer convenience kept in localStorage (wrapped: storage can be unavailable).
 */
import { useCallback, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { proxyGet } from "@/lib/api/proxyClient";
import { nowIST } from "@/lib/options";
import { isLiveSession } from "@/lib/marketData/policy";
import type { FuturesScreenerRow } from "./model";
import { hasLiveFuturesBroker } from "./useFuturesScreener";
import {
  DEFAULT_SIGNAL_SETTINGS,
  buildSignalRows,
  normaliseSettings,
  type LiveBar,
  type SignalCandlesDTO,
  type SignalRow,
  type SignalSettings,
} from "./signals";

const SETTINGS_KEY = "futures-signals:settings:v1";
export const SIGNALS_REFRESH_MS = 60_000;

function loadSettings(): SignalSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? normaliseSettings(JSON.parse(raw)) : DEFAULT_SIGNAL_SETTINGS;
  } catch {
    return DEFAULT_SIGNAL_SETTINGS;
  }
}

export function useSignalSettings() {
  const [settings, setSettings] = useState<SignalSettings>(loadSettings);
  const update = useCallback((next: Partial<SignalSettings>) => {
    setSettings((prev) => {
      const merged = normaliseSettings({ ...prev, ...next });
      try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged));
      } catch {
        /* storage unavailable: keep it for this visit only */
      }
      return merged;
    });
  }, []);
  return [settings, update] as const;
}

export interface FuturesSignalsData {
  rows: SignalRow[];
  asOf: number | null;
  stale: boolean;
  reason?: string;
  skipped: number;
  isLoading: boolean;
  /** False when no live broker is connected (the tab shows how to connect one). */
  available: boolean;
}

export function useFuturesSignals(liveRows: readonly FuturesScreenerRow[], settings: SignalSettings): FuturesSignalsData {
  const available = hasLiveFuturesBroker();
  const q = useQuery({
    queryKey: ["futures-signals"],
    enabled: available,
    // The first load fans out ~420 candle calls on the proxy (paced), so allow it time.
    queryFn: ({ signal }) => proxyGet<SignalCandlesDTO>("/api/x/futures-signals", undefined, { timeoutMs: 180_000, signal }),
    refetchInterval: () => (isLiveSession() ? SIGNALS_REFRESH_MS : false),
    staleTime: SIGNALS_REFRESH_MS,
    refetchOnWindowFocus: false,
    retry: 0,
  });

  const live = useMemo(() => {
    const m = new Map<string, LiveBar>();
    for (const r of liveRows) m.set(r.symbol, { ltp: r.ltp, chgPct: r.chgPct, open: r.open, high: r.high, low: r.low, volume: r.volume });
    return m;
  }, [liveRows]);

  const env = q.data;
  const rows = useMemo(() => {
    const t = nowIST();
    return buildSignalRows(env?.data, live, settings, t.hh * 60 + t.mm);
  }, [env, live, settings]);

  return {
    rows,
    asOf: env?.data?.asOf ?? env?.meta.asOf ?? null,
    stale: !!env?.meta.stale,
    reason: env?.meta.reason,
    skipped: env?.data?.skipped ?? 0,
    isLoading: available && q.isLoading,
    available,
  };
}
