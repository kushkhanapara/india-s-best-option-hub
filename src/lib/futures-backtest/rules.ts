/**
 * Positional futures rules (pure). Each rule reads completed daily bars up to and including a session's close
 * and says whether to enter (side, stop, target, maximum hold) or, for an open position, whether to exit at the
 * next open. The backtest engine and the live call scanner both call these same functions, so a live call is
 * exactly what the backtest traded.
 *
 * Rules:
 *  - breakout20: close beyond the prior 20-session high/low (the "Turtle" entry). Stop 2 × ATR(14) away; exit
 *    on a close beyond the prior 10-session low/high; at most 40 sessions.
 *  - emaPullback: 20 EMA above the 50 EMA (below, for shorts), the session dips to within 0.5% of the 20 EMA and
 *    closes back above it in the trend's direction. Stop at the 5-session low (high); target 2 × the risk; exit
 *    when the EMAs cross back; at most 15 sessions.
 *  - oiFollow: three closes in a row higher with open interest rising each day (long buildup; falling closes with
 *    rising OI for shorts), all on the same contract. Stop 1.5 × ATR, target 3 × ATR, at most 10 sessions. Needs
 *    futures OI, so it cannot run on spot data.
 */

export interface RuleBar {
  date: string;
  o: number;
  h: number;
  l: number;
  c: number;
  /** OI at the close (null when unknown, e.g. spot). */
  oi: number | null;
  /** Contract segment (OI comparisons stay within one contract). */
  seg: number;
}

export interface RuleSignal {
  dir: 1 | -1;
  /** Absolute stop price. */
  stop: number;
  /** Absolute target price (null: exit by rule or time only). */
  target: number | null;
  maxHold: number;
  /** One-line reason, with the numbers that triggered it. */
  why: string;
}

export interface PositionalRule {
  id: PositionalRuleId;
  label: string;
  description: string;
  /** Sessions of history needed before the first signal. */
  minHistory: number;
  needsOi: boolean;
  entry(bars: readonly RuleBar[], i: number): RuleSignal | null;
  /** Reason to exit an open position at the next open, judged at close i (null: hold). */
  exit(bars: readonly RuleBar[], i: number, dir: 1 | -1): string | null;
}

export type PositionalRuleId = "breakout20" | "emaPullback" | "oiFollow";

const r2 = (x: number) => Math.round(x * 100) / 100;
const fmt = (x: number) => r2(x).toLocaleString("en-IN", { maximumFractionDigits: 2 });

function highest(bars: readonly RuleBar[], from: number, to: number): number {
  let m = -Infinity;
  for (let k = from; k <= to; k++) m = Math.max(m, bars[k].h);
  return m;
}

function lowest(bars: readonly RuleBar[], from: number, to: number): number {
  let m = Infinity;
  for (let k = from; k <= to; k++) m = Math.min(m, bars[k].l);
  return m;
}

/** Wilder ATR(n) at bar i (simple average of true ranges over the last n bars, which is plenty for stops). */
export function atr(bars: readonly RuleBar[], i: number, n = 14): number {
  if (i < n) return NaN;
  let sum = 0;
  for (let k = i - n + 1; k <= i; k++) {
    const pc = bars[k - 1].c;
    sum += Math.max(bars[k].h - bars[k].l, Math.abs(bars[k].h - pc), Math.abs(bars[k].l - pc));
  }
  return sum / n;
}

/** EMA of closes ending at bar i, seeded with the SMA of the first n closes (memoised per bars array). */
const emaCache = new WeakMap<readonly RuleBar[], Map<number, number[]>>();
export function emaAt(bars: readonly RuleBar[], i: number, n: number): number {
  let byN = emaCache.get(bars);
  if (!byN) {
    byN = new Map();
    emaCache.set(bars, byN);
  }
  let series = byN.get(n);
  if (!series || series.length !== bars.length) {
    series = [];
    const k = 2 / (n + 1);
    let prev = NaN;
    let sum = 0;
    for (let j = 0; j < bars.length; j++) {
      if (j < n) {
        sum += bars[j].c;
        prev = j === n - 1 ? sum / n : NaN;
      } else prev = bars[j].c * k + prev * (1 - k);
      series.push(prev);
    }
    byN.set(n, series);
  }
  return series[i];
}

export const breakout20: PositionalRule = {
  id: "breakout20",
  label: "20-day breakout",
  description:
    "Close beyond the prior 20-session high or low; stop 2 × ATR; exit on a 10-session reversal; up to 40 sessions.",
  minHistory: 21,
  needsOi: false,
  entry(bars, i) {
    if (i < this.minHistory) return null;
    const a = atr(bars, i);
    if (!(a > 0)) return null;
    const hi = highest(bars, i - 20, i - 1);
    const lo = lowest(bars, i - 20, i - 1);
    const c = bars[i].c;
    if (c > hi)
      return {
        dir: 1,
        stop: r2(c - 2 * a),
        target: null,
        maxHold: 40,
        why: `Closed at ${fmt(c)}, above the 20-session high of ${fmt(hi)}`,
      };
    if (c < lo)
      return {
        dir: -1,
        stop: r2(c + 2 * a),
        target: null,
        maxHold: 40,
        why: `Closed at ${fmt(c)}, below the 20-session low of ${fmt(lo)}`,
      };
    return null;
  },
  exit(bars, i, dir) {
    if (i < 11) return null;
    const c = bars[i].c;
    if (dir === 1 && c < lowest(bars, i - 10, i - 1)) return "Closed below the 10-session low";
    if (dir === -1 && c > highest(bars, i - 10, i - 1)) return "Closed above the 10-session high";
    return null;
  },
};

export const emaPullback: PositionalRule = {
  id: "emaPullback",
  label: "EMA trend pullback",
  description:
    "20 EMA above (below) the 50 EMA; a dip to the 20 EMA that closes back in the trend; target 2 × risk; up to 15 sessions.",
  minHistory: 55,
  needsOi: false,
  entry(bars, i) {
    if (i < this.minHistory) return null;
    const e20 = emaAt(bars, i, 20);
    const e50 = emaAt(bars, i, 50);
    if (!Number.isFinite(e20) || !Number.isFinite(e50)) return null;
    const b = bars[i];
    if (e20 > e50 && b.l <= e20 * 1.005 && b.c > e20 && b.c > b.o) {
      const stop = lowest(bars, i - 4, i);
      if (!(stop < b.c)) return null;
      return {
        dir: 1,
        stop: r2(stop),
        target: r2(b.c + 2 * (b.c - stop)),
        maxHold: 15,
        why: `Uptrend (20 EMA ${fmt(e20)} > 50 EMA ${fmt(e50)}); dipped to the 20 EMA and closed back above at ${fmt(b.c)}`,
      };
    }
    if (e20 < e50 && b.h >= e20 * 0.995 && b.c < e20 && b.c < b.o) {
      const stop = highest(bars, i - 4, i);
      if (!(stop > b.c)) return null;
      return {
        dir: -1,
        stop: r2(stop),
        target: r2(b.c - 2 * (stop - b.c)),
        maxHold: 15,
        why: `Downtrend (20 EMA ${fmt(e20)} < 50 EMA ${fmt(e50)}); rallied to the 20 EMA and closed back below at ${fmt(b.c)}`,
      };
    }
    return null;
  },
  exit(bars, i, dir) {
    const e20 = emaAt(bars, i, 20);
    const e50 = emaAt(bars, i, 50);
    if (dir === 1 && e20 < e50) return "20 EMA crossed below the 50 EMA";
    if (dir === -1 && e20 > e50) return "20 EMA crossed above the 50 EMA";
    return null;
  },
};

export const oiFollow: PositionalRule = {
  id: "oiFollow",
  label: "OI buildup follow-through",
  description:
    "Three closes in a row in one direction with open interest rising each day (same contract); stop 1.5 × ATR, target 3 × ATR; up to 10 sessions.",
  minHistory: 15,
  needsOi: true,
  entry(bars, i) {
    if (i < this.minHistory) return null;
    const w = bars.slice(i - 3, i + 1);
    if (w.some((b) => b.oi === null || b.seg !== bars[i].seg)) return null;
    const up = w.every((b, k) => k === 0 || (b.c > w[k - 1].c && (b.oi as number) > (w[k - 1].oi as number)));
    const down = w.every((b, k) => k === 0 || (b.c < w[k - 1].c && (b.oi as number) > (w[k - 1].oi as number)));
    if (!up && !down) return null;
    const a = atr(bars, i);
    if (!(a > 0)) return null;
    const c = bars[i].c;
    const oiChg = (((w[3].oi as number) / (w[0].oi as number) - 1) * 100).toFixed(1);
    return up
      ? {
          dir: 1,
          stop: r2(c - 1.5 * a),
          target: r2(c + 3 * a),
          maxHold: 10,
          why: `Long buildup: 3 higher closes to ${fmt(c)} with OI up ${oiChg}% over 3 sessions`,
        }
      : {
          dir: -1,
          stop: r2(c + 1.5 * a),
          target: r2(c - 3 * a),
          maxHold: 10,
          why: `Short buildup: 3 lower closes to ${fmt(c)} with OI up ${oiChg}% over 3 sessions`,
        };
  },
  exit() {
    return null;
  },
};

export const POSITIONAL_RULES: readonly PositionalRule[] = [breakout20, emaPullback, oiFollow];

export function getRule(id: string): PositionalRule | null {
  return POSITIONAL_RULES.find((r) => r.id === id) ?? null;
}
