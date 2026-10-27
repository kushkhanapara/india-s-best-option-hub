import { describe, expect, it } from "vitest";
import {
  applyFuturesFilter,
  carryPct,
  futuresRowsToCSV,
  presetCounts,
  rowsFromLive,
  sortFutures,
  type FuturesScreenerRow,
} from "./model";

const TODAY = "2026-10-27";

const live = {
  asOf: 1,
  rows: [
    {
      symbol: "RELIANCE",
      kind: "FUTSTK",
      spot: 1500,
      basisPct: 0.67,
      contracts: [
        { expiry: "2026-11-24", lotSize: 500, ltp: 1510, chgPct: 1.34, oi: 900, oiChgPct: 10, volume: 5000 },
        { expiry: "2026-12-29", ltp: 1520, oi: 100 },
      ],
    },
    {
      symbol: "NIFTY",
      kind: "FUTIDX",
      spot: 25000,
      basisPct: 0.4,
      contracts: [{ expiry: "2026-11-24", ltp: 25100, chgPct: -0.2, oi: 2000, oiChgPct: 6, volume: 100 }],
    },
    { symbol: "BROKEN", contracts: [] },
  ],
};

describe("futures screener model", () => {
  it("builds rows from the live snapshot", () => {
    const rows = rowsFromLive(live, TODAY);
    expect(rows.map((r) => r.symbol)).toEqual(["RELIANCE", "NIFTY"]);
    const rel = rows[0];
    expect(rel).toMatchObject({ kind: "STOCK", dte: 28, lotSize: 500, buildup: "LONG_BUILDUP", rolloverPct: 10 });
    expect(rel.carryPct).toBeCloseTo(((1510 / 1500 - 1) * 365 * 100) / 28, 6);
    expect(rows[1]).toMatchObject({ kind: "INDEX", buildup: "SHORT_BUILDUP", rolloverPct: null });
  });

  it("carry needs a positive spot and days to expiry", () => {
    expect(carryPct(101, 100, 0)).toBeNull();
    expect(carryPct(101, null, 10)).toBeNull();
    expect(carryPct(101, 100, 365)).toBeCloseTo(1, 6);
  });

  it("filters by preset, kind and query, and counts presets", () => {
    const rows = rowsFromLive(live, TODAY);
    expect(applyFuturesFilter(rows, { preset: "long-buildup", kind: "ALL", query: "" }).map((r) => r.symbol)).toEqual(["RELIANCE"]);
    expect(applyFuturesFilter(rows, { preset: null, kind: "INDEX", query: "" }).map((r) => r.symbol)).toEqual(["NIFTY"]);
    expect(applyFuturesFilter(rows, { preset: null, kind: "ALL", query: "rel" }).map((r) => r.symbol)).toEqual(["RELIANCE"]);
    expect(presetCounts(rows)).toMatchObject({ "long-buildup": 1, "short-buildup": 1, "oi-surge": 2, discount: 0 });
  });

  it("sorts with missing values last in both directions", () => {
    const rows = [
      { symbol: "A", oiChgPct: 1 },
      { symbol: "B", oiChgPct: null },
      { symbol: "C", oiChgPct: 5 },
    ] as FuturesScreenerRow[];
    expect(sortFutures(rows, "oiChgPct", "desc").map((r) => r.symbol)).toEqual(["C", "A", "B"]);
    expect(sortFutures(rows, "oiChgPct", "asc").map((r) => r.symbol)).toEqual(["A", "C", "B"]);
  });

  it("exports CSV with a header row", () => {
    const csv = futuresRowsToCSV(rowsFromLive(live, TODAY));
    expect(csv.split("\n")[0]).toMatch(/^Symbol,Kind,Expiry/);
    expect(csv.split("\n")).toHaveLength(3);
  });
});
