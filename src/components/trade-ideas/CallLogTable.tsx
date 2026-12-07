import { Download, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ScrollRegion } from "@/components/ScrollRegion";
import { EmptyState, PanelHeader } from "@/components/screener/ScreenerUi";
import { downloadText } from "@/lib/download";
import { formatDateIST, formatNumberIN, istDateString } from "@/lib/options";
import { logToCsv, summariseLog, type LoggedCall, type OutcomeStatus } from "@/lib/calls/log";
import { cn } from "@/lib/utils";

const STATUS: Record<OutcomeStatus, { label: string; tone: string }> = {
  pending: { label: "Waiting for entry", tone: "bg-control-track text-muted-foreground" },
  open: { label: "Open", tone: "bg-wash-brand text-primary-ink" },
  target: { label: "Target hit", tone: "bg-wash-profit text-bullish" },
  stop: { label: "Stopped", tone: "bg-wash-loss text-bearish" },
  exit: { label: "Rule exit", tone: "bg-control-track text-foreground" },
  time: { label: "Hold limit", tone: "bg-control-track text-foreground" },
};

export function CallLogTable({ log, onClear }: { log: LoggedCall[]; onClear: () => void }) {
  const s = summariseLog(log);
  return (
    <Card className="overflow-hidden">
      <PanelHeader
        title="Call log"
        help="Every triggered call, graded forward on the same daily bars the rule reads: entry at the next open, then stop, target, rule exit or hold limit. Kept in this browser."
      >
        <Button
          variant="outline"
          size="sm"
          onClick={() => downloadText(`trade-ideas-log-${istDateString()}.csv`, logToCsv(log), "text/csv")}
          disabled={log.length === 0}
        >
          <Download aria-hidden="true" />
          CSV
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="text-destructive hover:text-destructive"
          disabled={log.length === 0}
          onClick={() => {
            if (window.confirm("Clear the whole call log in this browser? This cannot be undone.")) onClear();
          }}
        >
          <Trash2 aria-hidden="true" />
          Clear
        </Button>
      </PanelHeader>
      {log.length === 0 ? (
        <EmptyState
          title="No calls logged yet"
          body="Triggered calls are recorded here automatically and graded as the following sessions play out."
        />
      ) : (
        <>
          <div className="hairline-b flex flex-wrap gap-x-6 gap-y-1 px-4 py-2 text-body-sm">
            <span>
              <span className="text-muted-foreground">Calls: </span>
              {s.total}
            </span>
            <span>
              <span className="text-muted-foreground">Closed: </span>
              {s.closed} · <span className="text-muted-foreground">open: </span>
              {s.open}
            </span>
            <span>
              <span className="text-muted-foreground">Won: </span>
              {Number.isFinite(s.winRate) ? `${s.winRate.toFixed(0)}%` : "—"}
            </span>
            <span>
              <span className="text-muted-foreground">Average result: </span>
              {Number.isFinite(s.avgR) ? `${s.avgR >= 0 ? "+" : ""}${s.avgR.toFixed(2)} R` : "—"}
            </span>
          </div>
          <ScrollRegion label="Call log" className="relative">
            <table className="w-full min-w-[900px] border-collapse text-body-sm">
              <thead>
                <tr className="bg-surface text-label text-muted-foreground [&>th]:whitespace-nowrap [&>th]:px-2 [&>th]:py-1.5 [&>th]:font-medium [&>th]:shadow-[inset_0_calc(-1*var(--hairline))_0_hsl(var(--separator-strong))]">
                  <th className="pl-4 text-left">Signal</th>
                  <th className="text-left">Symbol</th>
                  <th className="text-left">Side</th>
                  <th className="text-left">Rule</th>
                  <th className="text-right">Entry</th>
                  <th className="text-right">Stop</th>
                  <th className="text-right">Target</th>
                  <th className="text-left">Status</th>
                  <th className="text-right">Exit</th>
                  <th className="text-right">Sessions</th>
                  <th className="pr-4 text-right">Result</th>
                </tr>
              </thead>
              <tbody className="zebra-rows">
                {log.map((x) => {
                  const c = x.call;
                  const o = x.outcome;
                  return (
                    <tr key={c.id} className="[&>td]:px-2 [&>td]:py-1">
                      <td className="whitespace-nowrap pl-4">{formatDateIST(c.signalDate)}</td>
                      <td className="font-semibold">{c.symbol}</td>
                      <td className={c.dir === 1 ? "text-bullish" : "text-bearish"}>
                        {c.dir === 1 ? "Long" : "Short"}
                      </td>
                      <td className="text-muted-foreground">{c.ruleLabel}</td>
                      <td className="text-right font-num tabular-nums">
                        {o.entryPrice === null ? "—" : formatNumberIN(o.entryPrice, 2)}
                      </td>
                      <td className="text-right font-num tabular-nums">{formatNumberIN(c.stop, 2)}</td>
                      <td className="text-right font-num tabular-nums">
                        {c.target === null ? "Rule exit" : formatNumberIN(c.target, 2)}
                      </td>
                      <td>
                        <span
                          className={cn("rounded-chip px-1.5 py-0.5 text-micro font-semibold", STATUS[o.status].tone)}
                        >
                          {STATUS[o.status].label}
                        </span>
                      </td>
                      <td className="text-right font-num tabular-nums">
                        {o.exitPrice === null ? "—" : formatNumberIN(o.exitPrice, 2)}
                      </td>
                      <td className="text-right font-num tabular-nums">{o.sessions || "—"}</td>
                      <td
                        className={cn(
                          "pr-4 text-right font-num font-semibold tabular-nums",
                          (o.r ?? 0) > 0 ? "text-bullish" : (o.r ?? 0) < 0 ? "text-bearish" : "text-muted-foreground",
                        )}
                      >
                        {o.r === null ? "—" : `${o.r >= 0 ? "+" : ""}${o.r.toFixed(2)} R`}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </ScrollRegion>
          <p className="hairline-t px-4 py-2 text-micro text-muted-foreground">
            Levels are in the call's price basis (spot for price rules, futures for the OI rule). R = result ÷ initial
            risk (entry to stop); open calls use the last close.
          </p>
        </>
      )}
    </Card>
  );
}
