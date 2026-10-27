import { useId, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Download, FlaskConical, Play } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ScrollRegion } from "@/components/ScrollRegion";
import { BacktestSummary } from "@/components/backtest/BacktestSummary";
import { EquityChart } from "@/components/backtest/EquityChart";
import { EmptyState, Signed } from "@/components/screener/ScreenerUi";
import { downloadText } from "@/lib/download";
import { BROKER_PRESETS, formatDateIST, formatNumberIN } from "@/lib/options";
import {
  DEFAULT_FB_CONFIG,
  STRATEGIES,
  futuresTradesToCsv,
  isIntraday,
  type FuturesBacktestConfig,
  type FuturesTrade,
  type StrategyId,
} from "@/lib/futures-backtest/engine";
import { PERIODS, requestFor, useFuturesBacktest, type BacktestRequest, type PeriodId } from "@/lib/futures-backtest/useFuturesBacktest";
import { cn } from "@/lib/utils";

const QUICK_SYMBOLS = ["NIFTY", "BANKNIFTY", "FINNIFTY", "RELIANCE", "HDFCBANK"];
const EXIT_LABEL: Record<FuturesTrade["exitNote"], string> = {
  reverse: "Reversed",
  stop: "Stop",
  session: "Session end",
  signal: "Signal flip",
  roll: "Rolled",
  end: "End of data",
};

function NumField({ id, label, value, step, min, max, onChange, suffix }: { id: string; label: string; value: number; step: number; min: number; max: number; onChange: (v: number) => void; suffix?: string }) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex items-center gap-1">
        <Input
          id={id}
          type="number"
          inputMode="decimal"
          step={step}
          min={min}
          max={max}
          defaultValue={value}
          onChange={(e) => {
            const n = Number(e.target.value);
            if (e.target.value !== "" && Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n)));
          }}
          className="w-24"
        />
        {suffix ? <span className="text-body-sm text-muted-foreground">{suffix}</span> : null}
      </div>
    </div>
  );
}

function TradesList({ trades }: { trades: FuturesTrade[] }) {
  const [limit, setLimit] = useState(50);
  const shown = [...trades].reverse().slice(0, limit);
  if (trades.length === 0) return <EmptyState title="No trades" body="The rules never fired in this period. Try a longer period or other parameters." />;
  return (
    <div>
      <ScrollRegion label="Backtest trades" className="relative">
        <table className="w-full min-w-[820px] border-collapse text-body-sm">
          <caption className="sr-only">Backtest trades, newest first</caption>
          <thead>
            <tr className="bg-surface text-label text-muted-foreground [&>th]:whitespace-nowrap [&>th]:px-2 [&>th]:py-1.5 [&>th]:font-medium [&>th]:shadow-[inset_0_calc(-1*var(--hairline))_0_hsl(var(--separator-strong))]">
              <th className="pl-4 text-left">#</th>
              <th className="text-left">Side</th>
              <th className="text-left">Entry</th>
              <th className="text-left">Exit</th>
              <th className="text-right">Entry ₹</th>
              <th className="text-right">Exit ₹</th>
              <th className="text-right">Gross</th>
              <th className="text-right">Charges</th>
              <th className="text-right">Net</th>
              <th className="pr-4 text-left">Exit reason</th>
            </tr>
          </thead>
          <tbody className="zebra-rows">
            {shown.map((t) => (
              <tr key={t.id} className="transition-colors duration-fast hover:bg-control-track [&>td]:px-2 [&>td]:py-1">
                <td className="pl-4 font-num tabular-nums text-muted-foreground">{t.id}</td>
                <td>
                  <span className={cn("rounded-chip px-1 text-micro font-semibold uppercase", t.side === "LONG" ? "bg-wash-profit text-bullish" : "bg-wash-loss text-bearish")}>{t.side}</span>
                </td>
                <td className="whitespace-nowrap">{formatDateIST(t.entryDate)}</td>
                <td className="whitespace-nowrap">{t.exitDate === t.entryDate ? <span className="text-muted-foreground">same day</span> : formatDateIST(t.exitDate)}</td>
                <td className="text-right font-num tabular-nums">{formatNumberIN(t.entrySpot, 2)}</td>
                <td className="text-right font-num tabular-nums">{formatNumberIN(t.exitSpot, 2)}</td>
                <td className="text-right">
                  <Signed value={t.gross} decimals={0} suffix="" />
                </td>
                <td className="text-right font-num tabular-nums text-muted-foreground">{formatNumberIN(t.charges, 0)}</td>
                <td className="text-right font-semibold">
                  <Signed value={t.net} decimals={0} suffix="" />
                </td>
                <td className="pr-4 text-muted-foreground">{EXIT_LABEL[t.exitNote]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollRegion>
      <div className="hairline-t flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-body-sm text-muted-foreground">
        <span>
          Showing {shown.length} of {trades.length}, newest first
        </span>
        {trades.length > shown.length ? (
          <Button variant="outline" size="sm" onClick={() => setLimit((l) => l + 50)}>
            Show {Math.min(50, trades.length - shown.length)} more
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function FuturesBacktestPanel() {
  const id = useId();
  const [symbolInput, setSymbolInput] = useState("NIFTY");
  const [period, setPeriod] = useState<PeriodId>("6M");
  const [cfg, setCfg] = useState<FuturesBacktestConfig>({ ...DEFAULT_FB_CONFIG, symbol: "NIFTY" });
  const [request, setRequest] = useState<BacktestRequest | null>(null);
  const [runId, setRunId] = useState(0);
  const patch = (p: Partial<FuturesBacktestConfig>) => setCfg((c) => ({ ...c, ...p }));
  const intraday = isIntraday(cfg.strategy);
  const periods = PERIODS.filter((p) => intraday ? !("dailyOnly" in p) : true);

  const bt = useFuturesBacktest(request, cfg, runId);
  const symbolOk = /^[A-Z0-9&-]{1,20}$/.test(symbolInput.trim().toUpperCase());

  const run = () => {
    const symbol = symbolInput.trim().toUpperCase();
    setCfg((c) => ({ ...c, symbol }));
    setRequest(requestFor(symbol, cfg.strategy, period));
    setRunId((n) => n + 1);
  };

  // A strategy switch between intraday and daily needs different candles: ask for a new run.
  const stale = useMemo(
    () => request !== null && (request.interval !== (intraday ? "15m" : "1d") || request.symbol !== symbolInput.trim().toUpperCase()),
    [request, intraday, symbolInput],
  );

  if (!bt.available) {
    return (
      <EmptyState
        title="Backtests need a live Upstox connection"
        body="Candles come from Upstox: expired futures with Upstox Plus, otherwise the spot index or stock as a stand-in. Save an Upstox access token in Broker Settings and set Upstox active."
        action={
          <Button asChild variant="outline" size="sm">
            <Link to="/broker-settings">Open Broker Settings</Link>
          </Button>
        }
      />
    );
  }

  const r = bt.result;
  return (
    <div>
      <div className="hairline-b space-y-3 px-4 py-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1">
            <Label htmlFor={`${id}-sym`}>Symbol</Label>
            <Input id={`${id}-sym`} value={symbolInput} onChange={(e) => setSymbolInput(e.target.value.toUpperCase())} className="w-32" aria-invalid={!symbolOk} />
          </div>
          <div className="flex flex-wrap gap-1 pb-0.5">
            {QUICK_SYMBOLS.map((s) => (
              <Button key={s} type="button" size="sm" variant={symbolInput === s ? "secondary" : "ghost"} onClick={() => setSymbolInput(s)}>
                {s}
              </Button>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1">
            <Label htmlFor={`${id}-strat`}>Strategy</Label>
            <Select value={cfg.strategy} onValueChange={(v) => patch({ strategy: v as StrategyId })}>
              <SelectTrigger id={`${id}-strat`} className="w-56">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {STRATEGIES.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.label} · {s.intraday ? "intraday" : "daily"}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <span className="text-body-sm font-medium">Period</span>
            <ToggleGroup type="single" size="sm" value={periods.some((p) => p.id === period) ? period : "6M"} onValueChange={(v) => v && setPeriod(v as PeriodId)} aria-label="Backtest period">
              {periods.map((p) => (
                <ToggleGroupItem key={p.id} value={p.id}>
                  {p.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>
          {cfg.strategy === "dual-thrust" ? (
            <>
              <NumField id={`${id}-k1`} label="Buy k1" value={cfg.k1} step={0.05} min={0.1} max={2} onChange={(k1) => patch({ k1 })} />
              <NumField id={`${id}-k2`} label="Sell k2" value={cfg.k2} step={0.05} min={0.1} max={2} onChange={(k2) => patch({ k2 })} />
              <NumField id={`${id}-n`} label="Sessions" value={cfg.lookback} step={1} min={1} max={5} onChange={(lookback) => patch({ lookback: Math.round(lookback) })} />
            </>
          ) : null}
          {cfg.strategy === "orb" ? (
            <div className="space-y-1">
              <span className="text-body-sm font-medium">Opening range</span>
              <ToggleGroup type="single" size="sm" value={String(cfg.orMinutes)} onValueChange={(v) => v && patch({ orMinutes: Number(v) })} aria-label="Opening range length">
                {[15, 30, 45, 60].map((m) => (
                  <ToggleGroupItem key={m} value={String(m)}>
                    {m}m
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </div>
          ) : null}
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <NumField id={`${id}-lots`} label="Lots" value={cfg.lots} step={1} min={1} max={100} onChange={(lots) => patch({ lots: Math.round(lots) })} />
          <NumField id={`${id}-slip`} label="Slippage" value={cfg.slippagePct} step={0.01} min={0} max={1} suffix="% per fill" onChange={(slippagePct) => patch({ slippagePct })} />
          <NumField id={`${id}-cap`} label="Capital ₹" value={cfg.capital} step={50_000} min={10_000} max={100_000_000} onChange={(capital) => patch({ capital })} />
          <div className="space-y-1">
            <Label htmlFor={`${id}-broker`}>Brokerage</Label>
            <Select value={cfg.brokerId} onValueChange={(v) => patch({ brokerId: v })}>
              <SelectTrigger id={`${id}-broker`} className="w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {BROKER_PRESETS.map((b) => (
                  <SelectItem key={b.id} value={b.id}>
                    {b.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-center gap-2 pb-1.5">
            <Switch id={`${id}-long`} checked={cfg.longOnly} onCheckedChange={(longOnly) => patch({ longOnly })} />
            <Label htmlFor={`${id}-long`}>Long only</Label>
          </div>
          <Button onClick={run} disabled={!symbolOk || bt.isLoading} className="ml-auto">
            <Play aria-hidden="true" />
            {bt.isLoading ? "Loading candles…" : request ? "Run again" : "Run backtest"}
          </Button>
        </div>
        <p className="text-body-sm text-muted-foreground">{STRATEGIES.find((s) => s.id === cfg.strategy)?.hint}. Parameter changes re-run instantly on the loaded candles.</p>
      </div>

      {request === null ? (
        <EmptyState title="Pick a symbol and strategy, then run" body="Intraday strategies use 15-minute candles (up to a year); daily strategies use daily candles (up to 5 years)." />
      ) : bt.isLoading && !r ? (
        <div className="space-y-2 p-4" role="status" aria-busy="true" aria-label="Loading candles">
          <p className="text-body-sm text-muted-foreground">Loading candles from Upstox. A year of 15-minute bars takes a few seconds.</p>
          {["a", "b", "c", "d"].map((k) => (
            <div key={k} className="h-6 animate-pulse rounded-sm bg-control-track" />
          ))}
        </div>
      ) : bt.error ? (
        <EmptyState title="Could not load candles" body={bt.error} />
      ) : r ? (
        <div className="space-y-4 p-4">
          <div className="flex flex-wrap items-center gap-2 text-body-sm">
            {bt.source === "futures" ? (
              <Badge variant="bullish">Near-month futures · rolled at expiry</Badge>
            ) : (
              <Badge variant="warning">
                <FlaskConical aria-hidden="true" />
                Spot stand-in
              </Badge>
            )}
            <span className="text-muted-foreground">
              {bt.series?.symbol} · {r.from ? formatDateIST(r.from) : ""} to {r.to ? formatDateIST(r.to) : ""} · {r.days} sessions · {bt.series?.interval === "15m" ? "15-minute" : "daily"} bars
            </span>
            {stale ? <span className="text-warning">Settings changed the symbol or bar size: press Run again.</span> : null}
            <Button variant="outline" size="sm" className="ml-auto" onClick={() => downloadText(`futures-backtest-${cfg.symbol}-${cfg.strategy}.csv`, futuresTradesToCsv(r.trades, cfg.symbol), "text/csv")} disabled={r.trades.length === 0}>
              <Download aria-hidden="true" />
              Trades CSV
            </Button>
          </div>
          {bt.source === "spot" && bt.reason ? (
            <p className="rounded-tile bg-wash-warning px-3 py-2 text-body-sm text-warning">
              {bt.reason} Prices are the spot, so futures basis and roll costs are not in these numbers; charges are still futures charges.
            </p>
          ) : null}
          <BacktestSummary stats={r.stats} capital={cfg.capital} />
          {r.equity.length > 1 ? <EquityChart points={r.equity} capital={cfg.capital} sample={bt.source === "spot"} /> : null}
          <div className="overflow-hidden rounded-tile border border-separator">
            <TradesList trades={r.trades} />
          </div>
        </div>
      ) : (
        <EmptyState title="No candles returned" body="Upstox sent no bars for this symbol and period." />
      )}
    </div>
  );
}
