import { useCallback, useId, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Download, Radar, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PageHeader } from "@/components/PageHeader";
import { SourceBadge } from "@/components/option-chain/SourceBadge";
import { EmptyState, Kpi, PanelHeader } from "@/components/screener/ScreenerUi";
import { FuturesScreenerTable } from "@/components/futures-screener/FuturesScreenerTable";
import { FuturesSignalsTable } from "@/components/futures-screener/FuturesSignalsTable";
import { SignalSettingsPopover } from "@/components/futures-screener/SignalSettingsPopover";
import { FuturesBacktestPanel } from "@/components/futures-screener/FuturesBacktestPanel";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { downloadText } from "@/lib/download";
import { formatTimeIST, istDateString } from "@/lib/options";
import {
  FUTURES_PRESETS,
  applyFuturesFilter,
  futuresRowsToCSV,
  getFuturesPreset,
  presetCounts,
  sortFutures,
  type FuturesKind,
  type FuturesPresetId,
  type FuturesSortKey,
  type SortDir,
} from "@/lib/futures-screener/model";
import {
  SIGNAL_PRESETS,
  getSignalPreset,
  signalCounts,
  sortSignals,
  type SignalPresetId,
  type SignalSortKey,
} from "@/lib/futures-screener/signals";
import { useFuturesScreener } from "@/lib/futures-screener/useFuturesScreener";
import { useFuturesSignals, useSignalSettings } from "@/lib/futures-screener/useFuturesSignals";
import { cn } from "@/lib/utils";

const KPI_PRESETS: readonly FuturesPresetId[] = ["long-buildup", "short-buildup", "short-covering", "long-unwinding"];
const KPI_SIGNALS: readonly SignalPresetId[] = ["dt-long", "dt-short", "or-up", "or-down"];
const TONE: Record<string, string> = {
  bullish: "text-bullish",
  bearish: "text-bearish",
  info: "text-info",
  warning: "text-warning",
};
const DOT: Record<string, string> = {
  bullish: "bg-bullish",
  bearish: "bg-bearish",
  info: "bg-info",
  warning: "bg-warning",
};

const SCOPE =
  "inline-flex h-6 items-center gap-1.5 whitespace-nowrap rounded-pill px-2.5 text-body-sm font-medium transition-[background-color,color,box-shadow] duration-fast focus-visible:shadow-focus focus-visible:outline-none [@media(pointer:coarse)]:h-9";
const SCOPE_ON = "bg-control text-foreground shadow-control";
const SCOPE_OFF = "text-foreground/80 hover:bg-control-track hover:text-foreground";

type KindFilter = FuturesKind | "ALL";
type TabValue = "screener" | "signals" | "backtest";

interface ScopeItem {
  id: string;
  label: string;
  hint: string;
  tone: string;
}

/** Finder-style scope bar shared by both tabs: "All" plus one pill per preset. */
function ScopeBar({
  items,
  active,
  counts,
  total,
  onSelect,
  label,
}: {
  items: readonly ScopeItem[];
  active: string | null;
  counts: Record<string, number>;
  total: number;
  onSelect: (id: string | null) => void;
  label: string;
}) {
  return (
    <div className="hairline-b overflow-x-auto px-4 py-2" role="group" aria-label={label}>
      <div className="flex w-max gap-1 sm:w-auto sm:flex-wrap">
        <button
          type="button"
          aria-pressed={active === null}
          onClick={() => onSelect(null)}
          className={cn(SCOPE, active === null ? SCOPE_ON : SCOPE_OFF)}
        >
          All <span className="font-num tabular-nums text-muted-foreground">{total}</span>
        </button>
        {items.map((p) => {
          const on = active === p.id;
          return (
            <Tooltip key={p.id}>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-pressed={on}
                  onClick={() => onSelect(on ? null : p.id)}
                  className={cn(SCOPE, on ? SCOPE_ON : SCOPE_OFF)}
                >
                  <span className={cn("h-1.5 w-1.5 rounded-full", DOT[p.tone])} aria-hidden="true" />
                  {p.label}
                  <span className="font-num tabular-nums text-muted-foreground">{counts[p.id] ?? 0}</span>
                </button>
              </TooltipTrigger>
              <TooltipContent>{p.hint}</TooltipContent>
            </Tooltip>
          );
        })}
      </div>
    </div>
  );
}

export default function FuturesScreener() {
  useDocumentTitle("Futures Screener");
  const searchId = useId();
  const [params, setParams] = useSearchParams();
  const tabParam = params.get("tab");
  const tab: TabValue = tabParam === "signals" || tabParam === "backtest" ? tabParam : "screener";
  const preset = getFuturesPreset(params.get("preset"))?.id ?? null;
  const signal = getSignalPreset(params.get("signal"))?.id ?? null;
  const kindParam = params.get("kind");
  const kind: KindFilter = kindParam === "index" ? "INDEX" : kindParam === "stock" ? "STOCK" : "ALL";
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<{ key: FuturesSortKey; dir: SortDir }>(
    getFuturesPreset(preset)?.sort ?? { key: "oiChgPct", dir: "desc" },
  );
  const [signalSort, setSignalSort] = useState<{ key: SignalSortKey; dir: SortDir }>({ key: "dtDist", dir: "desc" });
  const [settings, setSettings] = useSignalSettings();

  const q = useFuturesScreener();
  const data = q.data;
  const rows = useMemo(() => data?.rows ?? [], [data]);
  const isSample = data?.mode === "sample";
  const live = data?.mode === "live";
  const signals = useFuturesSignals(live ? rows : [], settings);

  // Screener tab
  const kindRows = useMemo(() => (kind === "ALL" ? rows : rows.filter((r) => r.kind === kind)), [rows, kind]);
  const counts = useMemo(() => presetCounts(kindRows), [kindRows]);
  const filtered = useMemo(() => applyFuturesFilter(rows, { preset, kind, query }), [rows, preset, kind, query]);
  const sorted = useMemo(() => sortFutures(filtered, sort.key, sort.dir), [filtered, sort]);

  // Signals tab
  const signalKindRows = useMemo(
    () => (kind === "ALL" ? signals.rows : signals.rows.filter((r) => r.kind === kind)),
    [signals.rows, kind],
  );
  const sCounts = useMemo(() => signalCounts(signalKindRows), [signalKindRows]);
  const signalSorted = useMemo(() => {
    const p = getSignalPreset(signal);
    const needle = query.trim().toUpperCase();
    const list = signals.rows.filter(
      (r) => (kind === "ALL" || r.kind === kind) && (!needle || r.symbol.includes(needle)) && (!p || p.match(r)),
    );
    return sortSignals(list, signalSort.key, signalSort.dir);
  }, [signals.rows, signal, kind, query, signalSort]);

  const patchParams = useCallback(
    (patch: Record<string, string | null>) => {
      const next = new URLSearchParams(params);
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) next.delete(k);
        else next.set(k, v);
      }
      setParams(next, { replace: true });
    },
    [params, setParams],
  );

  const selectPreset = (id: string | null) => {
    const p = getFuturesPreset(id);
    if (p) setSort(p.sort);
    patchParams({ preset: p?.id ?? null });
  };
  const selectSignal = (id: string | null) => patchParams({ signal: getSignalPreset(id)?.id ?? null });

  const onSort = (key: FuturesSortKey) =>
    setSort((s) =>
      s.key === key
        ? { key, dir: s.dir === "asc" ? "desc" : "asc" }
        : { key, dir: key === "symbol" || key === "dte" ? "asc" : "desc" },
    );
  const onSignalSort = (key: SignalSortKey) =>
    setSignalSort((s) =>
      s.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: key === "symbol" ? "asc" : "desc" },
    );

  const onExport = () =>
    downloadText(
      `futures-screener${isSample ? "-sample" : ""}-${istDateString()}.csv`,
      futuresRowsToCSV(sorted),
      "text/csv",
    );

  const clearFilters = () => {
    setQuery("");
    patchParams({ preset: null, signal: null, kind: null });
  };

  const description = live
    ? "Every NSE index and stock future, live from your Upstox connection: buildup, basis, carry and rollover, plus Dual Thrust, opening-range and trend signals. Refreshes every 15 seconds during the session."
    : "Index and stock futures with price and OI change, buildup, basis, carry and rollover.";

  return (
    <div className="mx-auto w-full max-w-[1500px] space-y-4">
      <PageHeader
        icon={Radar}
        title="Futures Screener"
        description={description}
        source={
          data ? (
            <>
              <SourceBadge
                source={data.source}
                asOf={data.asOf}
                stale={data.mode === "cache"}
                isLive={live}
                reason={data.reason}
              />
              {data.reason && !live ? <span className="text-muted-foreground">{data.reason}</span> : null}
            </>
          ) : null
        }
      />

      {tab !== "backtest" ? (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {tab === "screener"
            ? KPI_PRESETS.map((id) => {
                const p = getFuturesPreset(id)!;
                return (
                  <Kpi
                    key={id}
                    label={p.label}
                    value={counts[id]}
                    tone={TONE[p.tone]}
                    pressed={preset === id}
                    onClick={() => selectPreset(preset === id ? null : id)}
                  />
                );
              })
            : KPI_SIGNALS.map((id) => {
                const p = getSignalPreset(id)!;
                return (
                  <Kpi
                    key={id}
                    label={p.label}
                    value={sCounts[id]}
                    tone={TONE[p.tone]}
                    pressed={signal === id}
                    onClick={() => selectSignal(signal === id ? null : id)}
                  />
                );
              })}
        </div>
      ) : null}

      <Tabs value={tab} onValueChange={(t) => patchParams({ tab: t === "signals" || t === "backtest" ? t : null })}>
        <TabsList className="w-max">
          <TabsTrigger value="screener" className="text-body">
            Screener
          </TabsTrigger>
          <TabsTrigger value="signals" className="text-body">
            Signals
          </TabsTrigger>
          <TabsTrigger value="backtest" className="text-body">
            Backtest
          </TabsTrigger>
        </TabsList>

        <TabsContent value="backtest" className="mt-4">
          <Card className="overflow-hidden">
            <PanelHeader
              title="Backtest"
              help="Runs a strategy over past candles from Upstox: stitched near-month futures with Upstox Plus, otherwise the spot as a stand-in. Fills include slippage and every charge (brokerage, STT, exchange, SEBI, stamp, GST). Past results do not predict future returns."
            />
            <FuturesBacktestPanel />
          </Card>
        </TabsContent>

        {tab !== "backtest" ? (
          <Card className="mt-4 overflow-hidden">
            <PanelHeader
              title={tab === "signals" ? "Signals" : "Futures"}
              help={
                tab === "signals"
                  ? "Dual Thrust: buy and sell triggers at today's open ± k × the recent range, a classic intraday breakout. Opening range: high and low of the first minutes from 09:15. SAR, MACD, RSI and Bollinger read daily bars including today's live bar, so a flip or cross during the session is provisional until the close. Not trade advice."
                  : "Buildup reads the near-month future: price and OI both up is long buildup, price down with OI up is short buildup, price up with OI down is short covering, both down is long unwinding. OI % compares with the last OI seen in the previous session."
              }
            >
              <ToggleGroup
                type="single"
                value={kind}
                onValueChange={(v) =>
                  v && patchParams({ kind: v === "INDEX" ? "index" : v === "STOCK" ? "stock" : null })
                }
                aria-label="Futures type"
                size="sm"
              >
                <ToggleGroupItem value="ALL">All</ToggleGroupItem>
                <ToggleGroupItem value="INDEX">Index</ToggleGroupItem>
                <ToggleGroupItem value="STOCK">Stocks</ToggleGroupItem>
              </ToggleGroup>
              <label htmlFor={searchId} className="sr-only">
                Search symbol
              </label>
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  id={searchId}
                  type="search"
                  placeholder="Symbol"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  className="h-7 w-32 pl-7"
                />
              </div>
              {tab === "signals" ? (
                <SignalSettingsPopover value={settings} onChange={setSettings} />
              ) : (
                <Button variant="outline" size="sm" onClick={onExport} disabled={sorted.length === 0}>
                  <Download aria-hidden="true" />
                  CSV
                </Button>
              )}
            </PanelHeader>

            <TabsContent value="screener" className="mt-0">
              <ScopeBar
                items={FUTURES_PRESETS}
                active={preset}
                counts={counts}
                total={kindRows.length}
                onSelect={selectPreset}
                label="Futures presets"
              />
              <FuturesScreenerTable
                rows={sorted}
                sortKey={sort.key}
                sortDir={sort.dir}
                onSort={onSort}
                isLoading={q.isLoading}
                onClearFilters={clearFilters}
              />
            </TabsContent>

            <TabsContent value="signals" className="mt-0">
              {!signals.available ? (
                <EmptyState
                  title="Signals need a live Upstox connection"
                  body="Dual Thrust and opening-range levels are computed from intraday and daily futures candles. Save an Upstox access token in Broker Settings and set Upstox active."
                  action={
                    <Button asChild variant="outline" size="sm">
                      <Link to="/broker-settings">Open Broker Settings</Link>
                    </Button>
                  }
                />
              ) : (
                <>
                  <ScopeBar
                    items={SIGNAL_PRESETS}
                    active={signal}
                    counts={sCounts}
                    total={signalKindRows.length}
                    onSelect={selectSignal}
                    label="Signal presets"
                  />
                  {signals.stale || signals.skipped > 0 ? (
                    <p className="hairline-b px-4 py-2 text-body-sm text-muted-foreground">
                      {signals.stale ? `Candles are a saved copy${signals.reason ? ` (${signals.reason})` : ""}. ` : ""}
                      {signals.skipped > 0 ? `${signals.skipped} futures had no candles and are left out.` : ""}
                    </p>
                  ) : null}
                  <FuturesSignalsTable
                    rows={signalSorted}
                    sortKey={signalSort.key}
                    sortDir={signalSort.dir}
                    onSort={onSignalSort}
                    isLoading={signals.isLoading}
                    onClearFilters={clearFilters}
                  />
                  {signals.asOf ? (
                    <p className="hairline-t px-4 py-2 text-micro text-muted-foreground">
                      Candles as of {formatTimeIST(signals.asOf)} IST · levels use the live price.
                    </p>
                  ) : null}
                </>
              )}
            </TabsContent>
          </Card>
        ) : null}
      </Tabs>

      <p className="hairline-t pt-3 text-body-sm text-muted-foreground">
        Data for education and research. Not investment advice. Live rows come from Upstox market quotes through your
        local proxy (OI in quantity); end-of-day rows from the NSE F&amp;O bhavcopy (OI in contracts). Live OI change
        compares with the previous session's closing OI from each contract's daily candle (filled in within about a
        minute of opening the page). Signal rules adapted from
        je-suis-tm/quant-trading (Apache-2.0); they are textbook rules, not a tested edge.
      </p>
    </div>
  );
}
