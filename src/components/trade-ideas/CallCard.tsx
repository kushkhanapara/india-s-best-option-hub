import { ArrowDown, ArrowUp, Clock, ShieldAlert } from "lucide-react";
import { Card } from "@/components/ui/card";
import { HelpTip } from "@/components/screener/ScreenerUi";
import { formatDateIST, formatNumberIN } from "@/lib/options";
import { GATE } from "@/lib/calls/qualify";
import type { Call } from "@/lib/calls/scan";
import { cn } from "@/lib/utils";

const px = (v: number | null) => (v === null ? "—" : formatNumberIN(v, 2));
const pf = (v: number) => (v === Infinity ? "∞" : Number.isFinite(v) ? v.toFixed(2) : "—");

function Level({ label, value, fut, tone }: { label: string; value: string; fut?: string | null; tone?: string }) {
  return (
    <div className="min-w-0">
      <div className="text-micro uppercase text-muted-foreground">{label}</div>
      <div className={cn("font-num text-body font-semibold tabular-nums", tone)}>{value}</div>
      {fut ? <div className="font-num text-micro tabular-nums text-muted-foreground">fut {fut}</div> : null}
    </div>
  );
}

export function CallCard({ call, breadth, universe }: { call: Call; breadth: number; universe: number }) {
  const long = call.dir === 1;
  const e = call.evidence;
  const triggered = call.status === "triggered";
  return (
    <Card className={cn("flex flex-col gap-3 p-4", !triggered && "border-dashed")}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-headline font-semibold">{call.symbol}</span>
            <span
              className={cn(
                "inline-flex items-center gap-0.5 rounded-chip px-1.5 py-0.5 text-micro font-semibold uppercase",
                long ? "bg-wash-profit text-bullish" : "bg-wash-loss text-bearish",
              )}
            >
              {long ? (
                <ArrowUp className="h-3 w-3" aria-hidden="true" />
              ) : (
                <ArrowDown className="h-3 w-3" aria-hidden="true" />
              )}
              {long ? "Buy futures" : "Sell futures"}
            </span>
          </div>
          <div className="text-body-sm text-muted-foreground">{call.ruleLabel}</div>
        </div>
        <span
          className={cn(
            "inline-flex items-center gap-1 rounded-chip px-1.5 py-0.5 text-micro font-semibold",
            triggered ? "bg-wash-brand text-primary-ink" : "bg-control-track text-muted-foreground",
          )}
          title={
            triggered
              ? "The rule fired at the last close; the backtest enters at the next open"
              : "The rule would fire if the session closed at the current price"
          }
        >
          <Clock className="h-3 w-3" aria-hidden="true" />
          {triggered
            ? `Signal ${formatDateIST(call.signalDate)} close · enter at open`
            : "Forming · confirms at the close"}
        </span>
      </div>

      <div className="grid grid-cols-3 gap-3">
        <Level
          label={`Signal close (${call.priceBasis})`}
          value={px(call.refPrice)}
          fut={call.futures ? px(call.futures.ref) : null}
        />
        <Level
          label="Stop"
          value={px(call.stop)}
          fut={call.futures ? px(call.futures.stop) : null}
          tone="text-bearish"
        />
        <Level
          label="Target"
          value={call.target === null ? "Rule exit" : px(call.target)}
          fut={call.futures && call.futures.target !== null ? px(call.futures.target) : null}
          tone={call.target === null ? "text-muted-foreground" : "text-bullish"}
        />
      </div>

      <div className="flex flex-wrap gap-x-4 gap-y-1 text-body-sm">
        <span>
          <span className="text-muted-foreground">Holding: </span>
          positional, typically {Number.isFinite(call.typicalHold)
            ? Math.max(1, Math.round(call.typicalHold))
            : "—"}{" "}
          sessions (max {call.maxHold})
        </span>
        {call.riskPerLot !== null ? (
          <span>
            <span className="text-muted-foreground">Risk per lot: </span>
            <span className="font-num tabular-nums">₹{formatNumberIN(call.riskPerLot, 0)}</span>
            {call.lotSize ? <span className="text-muted-foreground"> ({call.lotSize} qty)</span> : null}
          </span>
        ) : null}
      </div>

      <div className="space-y-1.5 rounded-tile bg-surface px-3 py-2 text-body-sm">
        <p>
          <span className="font-semibold">Why: </span>
          {call.why}.
        </p>
        <p>
          <span className="font-semibold">Evidence: </span>
          backtest {e.from ? formatDateIST(e.from) : ""} – {e.to ? formatDateIST(e.to) : ""} (
          {e.source === "spot" ? "spot prices, futures charges" : "real futures"}): {e.trades} trades,{" "}
          {Number.isFinite(e.winRate) ? `${e.winRate.toFixed(0)}% won` : "—"}, profit factor {pf(e.profitFactor)}, net ₹
          {formatNumberIN(e.netPnl, 0)} per lot after charges, average hold{" "}
          {Number.isFinite(e.avgHold) ? e.avgHold.toFixed(1) : "—"} sessions. Profitable in both the first two-thirds (₹
          {formatNumberIN(e.firstNet ?? 0, 0)}) and the last third (₹{formatNumberIN(e.lastNet ?? 0, 0)}). The rule
          passes on {breadth} of {universe} futures.
          {e.adjustments.length > 0
            ? ` Prices before ${e.adjustments.map((a) => a.date).join(", ")} are adjusted for a split or bonus.`
            : ""}
          <HelpTip
            label="How calls qualify"
            text={`A rule makes calls on a symbol only if its backtest there has at least ${GATE.minTrades} trades, profit factor ≥ ${GATE.minPf}, and profits in both parts of the period, and the same rule passes on at least ${GATE.minBreadth} symbols while staying profitable across all tested symbols combined and on at least half of them.`}
          />
        </p>
      </div>

      {call.priceBasis === "spot" ? (
        <p className="flex items-start gap-1.5 text-micro text-muted-foreground">
          <ShieldAlert className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
          Levels come from the spot price the rule reads; "fut" figures scale them by the current futures/spot ratio.
        </p>
      ) : null}
    </Card>
  );
}
