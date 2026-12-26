// partslist.ts — the parts list beyond the table of services/bom.ts: the structured (indented) and the flattened
// view, quantities rolled up, item numbers and the balloons a drawing puts on instances, and a part's properties.
//
// A PART'S PROPERTIES LIVE IN ITS PART STUDIO (mechanical/document/part-items.ts: the `parts` item's
// `props[<body id>].fields`), under the labels below, so every assembly that places the part shows the same part
// number and one edit changes them all.  The material is the part studio's own (its Material).  Pure.
import type { ItemChange, ItemDoc } from "../../../shared/itemdoc/itemdoc";
import { partPropsOf, updatePart } from "../../mechanical/document/part-items";
import type { BomPartProps, BomRow } from "./bom";

/** The labels the properties are stored under in a part studio's part fields. */
export const PART_FIELDS = { partNumber: "Part number", vendor: "Vendor", revision: "Revision", state: "State", exclude: "Exclude from BOM" } as const;
export const PART_STATES = ["In progress", "Pending", "Released", "Obsolete"] as const;

/** A part studio's parts' properties as the bill of materials takes them, by body id. */
export function partPropertiesOf(doc: ItemDoc | null): { [bodyId: string]: BomPartProps } {
  const out: { [bodyId: string]: BomPartProps } = {};
  for (const [id, p] of Object.entries(partPropsOf(doc))) {
    const f = p.fields || {}, o: BomPartProps = {};
    if (p.description) o.description = p.description;
    if (f[PART_FIELDS.partNumber]) o.partNumber = f[PART_FIELDS.partNumber];
    if (f[PART_FIELDS.vendor]) o.vendor = f[PART_FIELDS.vendor];
    if (f[PART_FIELDS.revision]) o.revision = f[PART_FIELDS.revision];
    if (f[PART_FIELDS.state]) o.state = f[PART_FIELDS.state];
    if (/^(yes|true|1)$/i.test(f[PART_FIELDS.exclude] || "")) o.exclude = true;
    if (Object.keys(o).length) out[id] = o;
  }
  return out;
}

/** Change a part's properties: item changes for THE PART STUDIO's document.  "" (or false) takes one away. */
export function setPartProperties(studio: ItemDoc, bodyId: string, patch: BomPartProps): ItemChange[] {
  const fields: { [label: string]: string | null } = {};
  for (const k of ["partNumber", "vendor", "revision", "state"] as const) if (patch[k] !== undefined) fields[PART_FIELDS[k]] = patch[k] ? String(patch[k]) : null;
  if (patch.exclude !== undefined) fields[PART_FIELDS.exclude] = patch.exclude ? "yes" : null;
  return updatePart(studio, bodyId, { ...(patch.description !== undefined ? { description: patch.description } : {}), ...(Object.keys(fields).length ? { fields } : {}) });
}

/** True when the row has rows under it (a sub-assembly whose parts are listed, a board with its parts). */
const hasChildren = (rows: readonly BomRow[], k: number): boolean => !!rows[k + 1] && rows[k + 1].item.startsWith(rows[k].item + ".");

/**
 * The flattened list: every part that is made or bought once, whatever sub-assembly it is in, its quantities
 * added up and numbered 1 … n.  A sub-assembly whose parts are listed is not a line; a board is, and its
 * electronic parts follow it as in the structured list unless `electronics` is false.
 */
export function flattenedBom(rows: readonly BomRow[], o: { electronics?: boolean } = {}): BomRow[] {
  const byKey = new Map<string, BomRow>(), order: BomRow[] = [], under = new Map<BomRow, BomRow[]>();
  let board: BomRow | null = null, fresh = false;
  rows.forEach((r, k) => {
    if (r.kind === "component") { if (board && fresh && o.electronics !== false) under.get(board)!.push(r); else if (board && o.electronics !== false) { const mine = under.get(board)!.find((x) => x.key === r.key && x.refs === r.refs); if (mine) mine.quantity += r.quantity; } return; }
    board = null;
    if (r.kind === "assembly" && hasChildren(rows, k)) return;
    const key = r.key || `${r.kind}:${r.name}:${r.from || ""}`, have = byKey.get(key);
    if (have) { have.quantity += r.quantity; have.instances = Array.from(new Set([...have.instances, ...r.instances])); fresh = false; }
    else { const row = { ...r, instances: r.instances.slice(), depth: 0 }; byKey.set(key, row); order.push(row); under.set(row, []); fresh = true; }
    if (r.kind === "board") board = byKey.get(key)!;
  });
  const out: BomRow[] = [];
  order.forEach((r, n) => {
    r.item = String(n + 1); out.push(r);
    under.get(r)!.forEach((c, k) => out.push({ ...c, item: `${n + 1}.${k + 1}`, depth: 1, instances: r.instances }));
  });
  return out;
}

/** The structured list down to `depth` levels (1: the top level only, sub-assemblies as single lines). */
export function structuredBom(rows: readonly BomRow[], depth = Infinity): BomRow[] {
  return rows.filter((r) => r.item.split(".").length <= depth);
}

/**
 * Balloons: the item number each top-level instance carries on a drawing.  With the structured list an instance
 * has its row's number; with the flattened list a sub-assembly instance has none (its parts are the lines), so
 * pass the list the drawing shows.
 */
export function balloons(rows: readonly BomRow[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of rows) if (!r.item.includes(".")) for (const id of r.instances) if (!out.has(id)) out.set(id, r.item);
  return out;
}
/** The row an instance is counted in (click an instance, find its line), and the instances of a row (click a line). */
export const rowOfInstance = (rows: readonly BomRow[], instance: string): BomRow | null => rows.find((r) => !r.item.includes(".") && r.instances.includes(instance)) || null;

const cell = (s: string) => (/[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s);
/**
 * The parts list as CSV with the part properties: services/bom.ts `bomCsv` keeps its twelve columns (other tools
 * read them); this one adds Supplier, Revision and State.
 */
export function partsListCsv(rows: readonly BomRow[]): string {
  const out = [["Item", "Name", "Description", "Quantity", "Part number", "Material", "Supplier", "Revision", "State", "References", "Footprint", "MPN"]];
  for (const r of rows) out.push([r.item, r.name, r.description, String(r.quantity), r.partNumber || "", r.material || "", r.supplier || "", r.revision || "", r.state || "", r.refs || "", r.footprint || "", r.mpn || ""]);
  return out.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}
