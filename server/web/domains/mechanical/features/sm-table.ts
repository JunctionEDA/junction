// sm-table.ts — Sheet metal table: the bends of a sheet metal model as a table that can be edited.  Each row
// names a bend and says what it gets instead of what its feature gave it: an inside radius, a K-factor, or a
// rip in its place (take the row away and the bend is back).  The table itself (every bend's id, direction,
// angle, radius, K-factor, allowance and deduction, and what a row changed) is in what the feature reports, so
// it can be read and written without the panel (over MCP: read the feature, then edit `rows`).
//
// A bend's id is `<feature>.b<n>`: the feature that made it and a count (the names of its faces start with
// `<model>:<bend id>:`).  Rows are data, in `rows`; the `table` text holds the same, one row a line, for the dialog.
import { defineFeature } from "../core/feature";
import type { EvalContext } from "../kernel/types";
import { allowance, commit, deduction, type SMModel } from "../kernel/ops/sheetmetal";
import { modifyJoint } from "../kernel/ops/sheetmetal-ops";
import { bodiesOnLargest, openModels, SM_SECTION } from "./_sm";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface TableRow { [key: string]: any; bend: string; radius?: number; kFactor?: number; joint?: "bend" | "rip"; close?: boolean }
export interface TableParams { [key: string]: any; models: string[]; rows: TableRow[]; table: string }

/** The rows written as text, one a line: `fl.b2 radius=2 k=0.4`, `fl.b3 rip`, `fl.b4 rip open`. */
export function parseRows(text: string): TableRow[] {
  const out: TableRow[] = [];
  for (const raw of String(text || "").split(/[\n;]+/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [bend, ...rest] = line.split(/[\s,]+/);
    const row: TableRow = { bend: bend.replace(/:$/, "") };
    for (const w of rest) {
      const m = /^(radius|r|k|kfactor)=(-?[\d.]+)$/i.exec(w);
      if (m) { if (/^r/i.test(m[1])) row.radius = Number(m[2]); else row.kFactor = Number(m[2]); }
      else if (/^rip$/i.test(w)) row.joint = "rip";
      else if (/^bend$/i.test(w)) row.joint = "bend";
      else if (/^open$/i.test(w)) row.close = false;
      else throw new Error(`"${w}" in the row for ${row.bend} is not understood. A row is a bend's id and then radius=<mm>, k=<0 to 1>, or rip (rip open leaves the corner open).`);
    }
    out.push(row);
  }
  return out;
}

const n3 = (v: number): number => Math.round(v * 1000) / 1000;
const describe = (m: SMModel): string => m.bends.map((b) => `${b.id}: ${n3(Math.abs(b.angle))}° ${b.angle >= 0 ? "up" : "down"}, radius ${n3(b.radius)}, K ${n3(b.k)}, allowance ${n3(allowance(m, b))}, deduction ${n3(deduction(m, b))}`).join("; ");

export default defineFeature<TableParams>({
  type: "sm-table",
  title: "Sheet metal table",
  icon: '<path d="M4 5h16v14H4zM4 10h16M4 14.5h16M10 5v14"/><path class="t" d="M13 12h4"/>',
  hint: "Edit the bends of a sheet metal model as a table: a radius or a K-factor of its own for a bend, or a rip in its place",
  keywords: "sheet metal table bend table radius k factor rip override bends list",
  toolbarSection: SM_SECTION, toolbarOrder: 33, toolbarKeep: 36,
  defaults: () => ({ models: [], rows: [], table: "" }),
  schema: [
    { key: "models", label: "Sheet metal models", kind: "features", types: ["sm-model"], hint: "Leave empty for every open model." },
    { key: "table", label: "Rows", kind: "text", hint: "One bend a line: its id, then radius=<mm>, k=<0 to 1>, or rip (rip open leaves the corner open). For example: fl.b2 radius=2 k=0.4. The feature reports every bend with its id. The same rows can be given as data in `rows`: [{ bend, radius?, kFactor?, joint?: \"bend\" | \"rip\", close? }]; both are applied, `rows` last." },
  ],

  evaluate(ctx: EvalContext, p: TableParams) {
    const open = openModels(ctx).filter((m) => !p.models || !p.models.length || p.models.includes(m.id));
    if (!open.length) throw ctx.fail("There is no open sheet metal model. Start one with Sheet metal model (or move this above Finish sheet metal).");
    let rows: TableRow[];
    try { rows = [...parseRows(p.table), ...(Array.isArray(p.rows) ? p.rows : [])]; } catch (e) { throw ctx.fail(e instanceof Error ? e.message : String(e)); }
    const said: string[] = [];
    const before = open.map((m) => `${m.name}: ${describe(m) || "no bends"}`).join(". ");
    const changed = new Map<string, SMModel>();
    for (const row of rows) {
      if (!row || typeof row.bend !== "string") throw ctx.fail("Every row names a bend: { bend: \"<bend id>\", radius?, kFactor?, joint? }.");
      const m0 = open.find((m) => (changed.get(m.id) || m).bends.some((b) => b.id === row.bend));
      if (!m0) throw ctx.fail(`There is no bend "${row.bend}"${said.some((s) => s.startsWith(row.bend + " ")) ? " any more: an earlier row made it a rip" : ""}. The bends are: ${before}.`);
      const m = changed.get(m0.id) || m0, b = m.bends.find((x) => x.id === row.bend)!;
      if (row.radius !== undefined && !(row.radius >= 0.01)) throw ctx.fail(`The radius of ${row.bend} must be at least 0.01 mm.`);
      if (row.kFactor !== undefined && !(row.kFactor >= 0 && row.kFactor <= 1)) throw ctx.fail(`The K-factor of ${row.bend} must be between 0 and 1.`);
      const next = row.joint === "rip"
        ? bodiesOnLargest(ctx, m, modifyJoint(ctx.k, m, b.id, { type: "rip", close: row.close !== false }, ctx.own))
        : modifyJoint(ctx.k, m, b.id, { type: "bend", radius: row.radius ?? b.radius, k: row.kFactor ?? b.k }, ctx.own);
      changed.set(m0.id, next);
      said.push(row.joint === "rip" ? `${row.bend} is a rip` : `${row.bend} radius ${n3(row.radius ?? b.radius)}, K ${n3(row.kFactor ?? b.k)}`);
    }
    for (const m of changed.values()) commit(ctx, m);
    const after = open.map((m) => changed.get(m.id) || m);
    ctx.info(`Bend table (id: angle and direction, inside radius, K-factor, allowance and deduction in mm). ${after.map((m) => `${m.name}: ${describe(m) || "no bends"}`).join(". ")}.${said.length ? ` Changed by this table: ${said.join("; ")}.` : " No row changes a bend yet."}`);
  },
});
