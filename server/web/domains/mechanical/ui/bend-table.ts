// bend-table.ts — what an edit in a bend table writes: a row of a Sheet metal table feature
// (features/sm-table.ts, `rows: [{ bend, radius?, kFactor?, joint?, close? }]`), and the feature itself when
// the part studio has none that can hold it.  Pure (no React, no DOM): the Flat pattern panel
// (panels/sm-flat.tsx) and the table feature's own Rows field (ui/BendRowsField.tsx) both use it, and
// static/tests/cad-sheetmetal.test.js checks it.
//
// Which table: the last Sheet metal table, not suppressed and above the rollback bar, that comes after the
// feature that made the bend (a bend's id is `<feature>.b<n>`) and before any Finish sheet metal after that
// feature.  With none, a new one goes right after the last sheet metal feature above the rollback bar that
// is not a Finish (so it is still open), or at the bar.
import type { ItemChange, ItemDoc, JsonObject } from "../../../shared/itemdoc/itemdoc";
import * as edits from "../document/edits";
import { featuresOf, nextName, orderAt, rollbackIndex, type FeatureItem } from "../document/format";
import { folderAt, folderKey } from "../document/folders";
import type { TableRow } from "../features/sm-table";

export type RowPatch = { radius?: number | null; kFactor?: number | null; joint?: "bend" | "rip" | null; close?: boolean | null };

/** A face or edge name that belongs to a bend: `<model>:<bend id>:…`. */
export const nameOfBend = (name: string, bend: string): boolean => name.includes(`:${bend}:`) || name.startsWith(`${bend}:`);

/** The rows a table feature holds as data. */
export const rowsOf = (params: JsonObject | undefined): TableRow[] => (params && Array.isArray(params.rows) ? (params.rows as unknown as TableRow[]).filter((r) => r && typeof r.bend === "string") : []);

/** The feature that made a bend, from its id (`<feature>.b<n>`). */
export const bendFeature = (bend: string): string => bend.replace(/\.b\d+$/, "");

/** `rows` with the row of `bend` changed by `patch` (null takes a value out); a row left with nothing is dropped. */
export function patchRows(rows: readonly TableRow[], bend: string, patch: RowPatch): TableRow[] {
  const out = rows.map((r) => ({ ...r }));
  let row = out.find((r) => r.bend === bend);
  if (!row) { row = { bend }; out.push(row); }
  for (const k of ["radius", "kFactor", "joint", "close"] as const) {
    if (!(k in patch)) continue;
    const v = patch[k];
    if (v === null || v === undefined) delete row[k]; else (row as { [k: string]: unknown })[k] = v;
  }
  if (row.joint !== "rip") delete row.close;
  if (row.joint === "bend") delete row.joint;
  if (row.joint === "rip") { delete row.radius; delete row.kFactor; }
  return out.filter((r) => r.radius !== undefined || r.kFactor !== undefined || r.joint !== undefined || r.close !== undefined);
}

/** The row of `bend` in any table of the studio (the last that has one), and which table holds it. */
export function rowFor(features: readonly FeatureItem[], bend: string): { feature: FeatureItem; row: TableRow } | null {
  for (let i = features.length - 1; i >= 0; i--) {
    const f = features[i]; if (f.featureType !== "sm-table" || f.suppressed) continue;
    const row = rowsOf(f.params).find((r) => r.bend === bend);
    if (row) return { feature: f, row };
  }
  return null;
}

/** The table feature that should take a row for `bend` (see the top of the file), or null when a new one is needed. */
export function tableFor(features: readonly FeatureItem[], rollback: number, bend: string): FeatureItem | null {
  const has = rowFor(features.slice(0, rollback), bend);
  if (has) return has.feature;
  const maker = features.findIndex((f) => f.id === bendFeature(bend));
  let found: FeatureItem | null = null;
  for (let i = Math.max(0, maker + 1); i < rollback; i++) {
    const f = features[i];
    if (f.featureType === "sm-finish" && !f.suppressed) break;
    if (f.featureType === "sm-table" && !f.suppressed) found = f;
  }
  return found;
}

/** Where a new table goes: after the last sheet metal feature (not a Finish) above the bar. */
export function newTableIndex(features: readonly FeatureItem[], rollback: number): number {
  let at = -1;
  for (let i = 0; i < rollback; i++) if (/^sm-/.test(features[i].featureType) && features[i].featureType !== "sm-finish") at = i;
  return at < 0 ? rollback : at + 1;
}

/** The changes that write `patch` into the row of `bend`: an edit of a table feature, or a new one. */
export function bendRowChanges(doc: ItemDoc, bend: string, patch: RowPatch, newId: () => string = () => crypto.randomUUID()): ItemChange[] {
  const features = featuresOf(doc), rollback = rollbackIndex(doc, features);
  const table = tableFor(features, rollback, bend);
  if (table) return edits.setParams(doc, table.id, { ...table.params, rows: patchRows(rowsOf(table.params), bend, patch) as unknown as JsonObject[string] });
  const rows = patchRows([], bend, patch);
  if (!rows.length) return [];
  const at = newTableIndex(features, rollback);
  const item: FeatureItem = {
    id: newId(), type: "feature", featureType: "sm-table", name: nextName(features, "Sheet metal table"), order: orderAt(features, at),
    params: { models: [], rows: rows as unknown as JsonObject[string], table: "" }, ...folderKey(folderAt(doc, at)),
  } as FeatureItem;
  return [{ id: item.id, kind: "ADDED", typeName: "feature", item }];
}
