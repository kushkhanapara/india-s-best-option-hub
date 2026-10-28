/**
 * Call log: every triggered call is recorded once (by id) and graded forward on the same daily bars the rule
 * reads, exactly as the backtest would trade it: entry at the next session's open, then stop (checked first),
 * target, the rule's exit signal (at the following open) or the hold limit (at that session's close).
 *
 * The log is the live track record next to each rule's backtest. It is kept in this browser (localStorage,
 * guarded: storage can be unavailable); export it from the page to keep a copy.
 */
import { getRule, type RuleBar } from "@/lib/futures-backtest/rules";
import type { Call } from "./scan";

export type OutcomeStatus = "pending" | "open" | "stop" | "target" | "exit" | "time";

export interface Outcome {
  status: OutcomeStatus;
  entryDate: string | null;
  entryPrice: number | null;
  exitDate: string | null;
  exitPrice: number | null;
  /** Sessions held so far (or in total once closed). */
  sessions: number;
  /** Result in multiples of the initial risk (entry − stop), signed; open trades use the last close. */
  r: number | null;
  /** Points per unit in the call's price basis, signed. */
  points: number | null;
}

export interface LoggedCall {
  call: Omit<Call, "evidence"> & {
    evidence: Pick<Call["evidence"], "trades" | "profitFactor" | "winRate" | "avgHold" | "source">;
  };
  loggedAt: number;
  outcome: Outcome;
}

const PENDING: Outcome = {
  status: "pending",
  entryDate: null,
  entryPrice: null,
  exitDate: null,
  exitPrice: null,
  sessions: 0,
  r: null,
  points: null,
};

/** Grade a call forward on `bars` (same price basis as the call). */
export function gradeCall(
  call: Pick<Call, "ruleId" | "dir" | "signalDate" | "stop" | "target" | "maxHold">,
  bars: readonly RuleBar[],
): Outcome {
  const rule = getRule(call.ruleId);
  const start = bars.findIndex((b) => b.date > call.signalDate);
  if (!rule || start === -1) return PENDING;
  const entry = bars[start].o;
  const risk = Math.abs(entry - call.stop);
  const result = (status: OutcomeStatus, i: number, exitPrice: number): Outcome => {
    const points = (exitPrice - entry) * call.dir;
    return {
      status,
      entryDate: bars[start].date,
      entryPrice: entry,
      exitDate: status === "open" ? null : bars[i].date,
      exitPrice: status === "open" ? null : exitPrice,
      sessions: i - start + 1,
      r: risk > 0 ? Math.round((points / risk) * 100) / 100 : null,
      points: Math.round(points * 100) / 100,
    };
  };
  let pendingExit = false;
  for (let i = start; i < bars.length; i++) {
    const b = bars[i];
    if (pendingExit) return result("exit", i, b.o);
    if (call.dir === 1 ? b.l <= call.stop : b.h >= call.stop)
      return result("stop", i, call.dir === 1 ? Math.min(b.o, call.stop) : Math.max(b.o, call.stop));
    if (call.target !== null && (call.dir === 1 ? b.h >= call.target : b.l <= call.target)) {
      return result("target", i, call.dir === 1 ? Math.max(b.o, call.target) : Math.min(b.o, call.target));
    }
    if (i - start + 1 >= call.maxHold) return result("time", i, b.c);
    pendingExit = rule.exit(bars, i, call.dir) !== null;
  }
  return result("open", bars.length - 1, bars[bars.length - 1].c);
}

export function toLogged(call: Call, now = Date.now()): LoggedCall {
  const { evidence, ...rest } = call;
  return {
    call: {
      ...rest,
      evidence: {
        trades: evidence.trades,
        profitFactor: evidence.profitFactor,
        winRate: evidence.winRate,
        avgHold: evidence.avgHold,
        source: evidence.source,
      },
    },
    loggedAt: now,
    outcome: PENDING,
  };
}

/** Add triggered calls not yet logged (forming calls are not calls until the close confirms them). */
export function mergeTriggered(log: readonly LoggedCall[], calls: readonly Call[], now = Date.now()): LoggedCall[] {
  const have = new Set(log.map((x) => x.call.id));
  const added = calls.filter((c) => c.status === "triggered" && !have.has(c.id)).map((c) => toLogged(c, now));
  return added.length ? [...added, ...log] : [...log];
}

export interface LogSummary {
  total: number;
  closed: number;
  open: number;
  wins: number;
  winRate: number;
  avgR: number;
}

export function summariseLog(log: readonly LoggedCall[]): LogSummary {
  const closed = log.filter((x) => ["stop", "target", "exit", "time"].includes(x.outcome.status));
  const rs = closed.map((x) => x.outcome.r).filter((r): r is number => r !== null);
  const wins = closed.filter((x) => (x.outcome.points ?? 0) > 0).length;
  return {
    total: log.length,
    closed: closed.length,
    open: log.filter((x) => x.outcome.status === "open").length,
    wins,
    winRate: closed.length ? (wins / closed.length) * 100 : NaN,
    avgR: rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : NaN,
  };
}

// ── storage ──

const KEY = "trade-ideas:log:v1";

export function loadLog(): LoggedCall[] {
  try {
    const raw = localStorage.getItem(KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? (parsed as LoggedCall[]).filter((x) => x && x.call && typeof x.call.id === "string")
      : [];
  } catch {
    return [];
  }
}

export function saveLog(log: readonly LoggedCall[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(log.slice(0, 500)));
  } catch {
    /* storage unavailable: the log lives for this visit only */
  }
}

const csvCell = (v: unknown) =>
  v === null || v === undefined ? "" : typeof v === "number" ? String(v) : `"${String(v).replace(/"/g, '""')}"`;

export function logToCsv(log: readonly LoggedCall[]): string {
  const head = [
    "Signal date",
    "Symbol",
    "Side",
    "Rule",
    "Basis",
    "Ref",
    "Stop",
    "Target",
    "Max hold",
    "Status",
    "Entry date",
    "Entry",
    "Exit date",
    "Exit",
    "Sessions",
    "R",
    "Points",
  ];
  const rows = log.map((x) => {
    const c = x.call;
    const o = x.outcome;
    return [
      c.signalDate,
      c.symbol,
      c.dir === 1 ? "LONG" : "SHORT",
      c.ruleLabel,
      c.priceBasis,
      c.refPrice,
      c.stop,
      c.target,
      c.maxHold,
      o.status,
      o.entryDate,
      o.entryPrice,
      o.exitDate,
      o.exitPrice,
      o.sessions,
      o.r,
      o.points,
    ]
      .map(csvCell)
      .join(",");
  });
  return [head.join(","), ...rows].join("\n");
}
