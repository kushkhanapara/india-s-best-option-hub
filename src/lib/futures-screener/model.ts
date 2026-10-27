/**
 * Futures Screener model (pure): one row per underlying from either the live broker snapshot
 * (/api/x/futures-screener, Upstox) or the NSE F&O bhavcopy overview (end of day), plus the
 * presets, filters and sorting the page applies. No I/O.
 */
import { calendarDaysBetween, istDateString, type Buildup } from "@/lib/options";
import { buildupTag } from "@/lib/screener/metrics";
import { buildFuturesView } from "@/lib/futures/model";
import type { Overview } from "@/lib/futures/api";

export type FuturesKind = "INDEX" | "STOCK";

export interface FuturesScreenerRow {
  symbol: string;
  kind: FuturesKind;
  /** Near-month contract. */
  expiry: string;
  dte: number | null;
  lotSize: number | null;
  ltp: number | null;
  chgPct: number | null;
  spot: number | null;
  /** Near future minus spot, % of spot. */
  basisPct: number | null;
  /** Simple annualised cost of carry, % a year: (F/S − 1) × 365 / days. */
  carryPct: number | null;
  /** Near-month OI. Units follow the source (quantity live, contracts EOD). */
  oi: number | null;
  oiChgPct: number | null;
  volume: number | null;
  buildup: Buildup;
  /** Share of futures OI in next and far months, percent. */
  rolloverPct: number | null;
  /** Today's near-month open, high and low so far (live snapshot only). */
  open: number | null;
  high: number | null;
  low: number | null;
}

// ── Live snapshot (server/brokers/upstoxFutures.mjs) ──

export interface LiveContractDTO {
  token?: string;
  expiry?: string;
  lotSize?: number;
  ltp?: number | null;
  chgPct?: number | null;
  oi?: number | null;
  oiChgPct?: number | null;
  volume?: number | null;
  open?: number | null;
  high?: number | null;
  low?: number | null;
}

export interface LiveRowDTO {
  symbol?: string;
  kind?: string;
  spot?: number | null;
  basisPct?: number | null;
  contracts?: LiveContractDTO[];
}

export interface LiveSnapshotDTO {
  asOf?: number;
  rows?: LiveRowDTO[];
}

const fin = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function carryPct(future: number | null, spot: number | null, dte: number | null): number | null {
  if (future === null || spot === null || spot <= 0 || dte === null || dte <= 0) return null;
  return ((future / spot - 1) * 365 * 100) / dte;
}

function rollover(ois: Array<number | null>): number | null {
  const vals = ois.map((x) => x ?? 0);
  const total = vals.reduce((a, b) => a + b, 0);
  if (total <= 0 || vals.length < 2) return null;
  return ((total - vals[0]) / total) * 100;
}

export function rowsFromLive(data: LiveSnapshotDTO | null | undefined, today: string = istDateString()): FuturesScreenerRow[] {
  const out: FuturesScreenerRow[] = [];
  for (const r of data?.rows ?? []) {
    const near = r.contracts?.[0];
    const symbol = String(r.symbol ?? "").toUpperCase();
    if (!symbol || !near?.expiry) continue;
    const ltp = fin(near.ltp);
    const spot = fin(r.spot);
    const dte = calendarDaysBetween(today, near.expiry);
    const days = Number.isFinite(dte) ? dte : null;
    const chgPct = fin(near.chgPct);
    const oiChgPct = fin(near.oiChgPct);
    out.push({
      symbol,
      kind: r.kind === "FUTIDX" ? "INDEX" : "STOCK",
      expiry: near.expiry,
      dte: days,
      lotSize: fin(near.lotSize),
      ltp,
      chgPct,
      spot,
      basisPct: fin(r.basisPct),
      carryPct: carryPct(ltp, spot, days),
      oi: fin(near.oi),
      oiChgPct,
      volume: fin(near.volume),
      buildup: buildupTag(chgPct, oiChgPct),
      rolloverPct: rollover((r.contracts ?? []).map((c) => fin(c.oi))),
      open: fin(near.open),
      high: fin(near.high),
      low: fin(near.low),
    });
  }
  return out;
}

// ── End-of-day overview (src/lib/futures/api.ts) ──

export function rowsFromOverview(overview: Overview | null | undefined): FuturesScreenerRow[] {
  const out: FuturesScreenerRow[] = [];
  for (const s of overview?.snapshots ?? []) {
    if (!s.latest) continue;
    const view = buildFuturesView(s.latest, s.prev);
    const near = view.series[0];
    if (!near) continue;
    out.push({
      symbol: s.symbol,
      kind: /NIFTY|SENSEX|BANKEX/.test(s.symbol) ? "INDEX" : "STOCK",
      expiry: near.expiry,
      dte: near.dte,
      lotSize: null,
      ltp: near.price,
      chgPct: near.priceChgPct,
      spot: view.underlying,
      basisPct: near.basisPct,
      carryPct: near.carryPct,
      oi: near.oi,
      oiChgPct: near.oiChgPct,
      volume: near.volume,
      buildup: near.buildup ?? "NEUTRAL",
      rolloverPct: view.rolloverPct,
      open: null,
      high: null,
      low: null,
    });
  }
  return out;
}

// ── Presets, filters, sorting ──

export type FuturesPresetId =
  | "long-buildup"
  | "short-buildup"
  | "short-covering"
  | "long-unwinding"
  | "oi-surge"
  | "discount";

export interface FuturesPreset {
  id: FuturesPresetId;
  label: string;
  hint: string;
  tone: "bullish" | "bearish" | "info" | "warning";
  match: (r: FuturesScreenerRow) => boolean;
  sort: { key: FuturesSortKey; dir: SortDir };
}

/** OI change (%) that counts as a surge. */
export const OI_SURGE_PCT = 5;

export const FUTURES_PRESETS: readonly FuturesPreset[] = [
  { id: "long-buildup", label: "Long buildup", hint: "Price up, OI up", tone: "bullish", match: (r) => r.buildup === "LONG_BUILDUP", sort: { key: "oiChgPct", dir: "desc" } },
  { id: "short-buildup", label: "Short buildup", hint: "Price down, OI up", tone: "bearish", match: (r) => r.buildup === "SHORT_BUILDUP", sort: { key: "oiChgPct", dir: "desc" } },
  { id: "short-covering", label: "Short covering", hint: "Price up, OI down", tone: "info", match: (r) => r.buildup === "SHORT_COVERING", sort: { key: "chgPct", dir: "desc" } },
  { id: "long-unwinding", label: "Long unwinding", hint: "Price down, OI down", tone: "warning", match: (r) => r.buildup === "LONG_UNWINDING", sort: { key: "chgPct", dir: "asc" } },
  { id: "oi-surge", label: `OI ≥ ${OI_SURGE_PCT}%`, hint: `Near-month OI up ${OI_SURGE_PCT}% or more`, tone: "info", match: (r) => (r.oiChgPct ?? 0) >= OI_SURGE_PCT, sort: { key: "oiChgPct", dir: "desc" } },
  { id: "discount", label: "Trading at discount", hint: "Near future below spot", tone: "warning", match: (r) => (r.basisPct ?? 0) < 0, sort: { key: "basisPct", dir: "asc" } },
];

export function getFuturesPreset(id: string | null | undefined): FuturesPreset | null {
  return FUTURES_PRESETS.find((p) => p.id === id) ?? null;
}

export function presetCounts(rows: readonly FuturesScreenerRow[]): Record<FuturesPresetId, number> {
  const out = {} as Record<FuturesPresetId, number>;
  for (const p of FUTURES_PRESETS) out[p.id] = rows.filter(p.match).length;
  return out;
}

export type FuturesSortKey =
  | "symbol"
  | "ltp"
  | "chgPct"
  | "oi"
  | "oiChgPct"
  | "volume"
  | "basisPct"
  | "carryPct"
  | "rolloverPct"
  | "dte";
export type SortDir = "asc" | "desc";

export interface FuturesFilter {
  preset: FuturesPresetId | null;
  kind: FuturesKind | "ALL";
  query: string;
}

export function applyFuturesFilter(rows: readonly FuturesScreenerRow[], f: FuturesFilter): FuturesScreenerRow[] {
  const p = getFuturesPreset(f.preset);
  const q = f.query.trim().toUpperCase();
  return rows.filter((r) => (f.kind === "ALL" || r.kind === f.kind) && (!q || r.symbol.includes(q)) && (!p || p.match(r)));
}

/** Sort with missing values always last, whatever the direction. */
export function sortFutures(rows: readonly FuturesScreenerRow[], key: FuturesSortKey, dir: SortDir): FuturesScreenerRow[] {
  const sign = dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (key === "symbol") return sign * a.symbol.localeCompare(b.symbol);
    const x = a[key];
    const y = b[key];
    if (x === null && y === null) return a.symbol.localeCompare(b.symbol);
    if (x === null) return 1;
    if (y === null) return -1;
    return sign * (x - y) || a.symbol.localeCompare(b.symbol);
  });
}

const csvCell = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "number" ? String(Math.round(v * 100) / 100) : `"${String(v).replace(/"/g, '""')}"`);

export function futuresRowsToCSV(rows: readonly FuturesScreenerRow[]): string {
  const head = ["Symbol", "Kind", "Expiry", "DTE", "LTP", "Chg %", "Spot", "Basis %", "Carry %", "OI", "OI chg %", "Volume", "Buildup", "Rollover %"];
  const body = rows.map((r) =>
    [r.symbol, r.kind, r.expiry, r.dte, r.ltp, r.chgPct, r.spot, r.basisPct, r.carryPct, r.oi, r.oiChgPct, r.volume, r.buildup, r.rolloverPct].map(csvCell).join(","),
  );
  return [head.join(","), ...body].join("\n");
}
