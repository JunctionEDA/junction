// bom.ts — the assembly's combined bill of materials: the mechanical parts with their quantities, and under
// each board the electronic parts it carries, in one table.  Pure: it is given the instances, the project's
// documents and what was read from the part studios and boards (bom-sources.ts reads them), and returns rows.
//
// One row per distinct thing placed: a part studio body (by document and body id), a board, a sub-assembly or
// a model file; its quantity is how many unsuppressed instances place it.  A board's electronic parts follow
// its row, each line's quantity multiplied by the number of boards (the electronics domain's own grouping,
// pcb/parts/bom-export.ts).  A sub-assembly is one row, and the parts inside it follow that row the same way
// ("2.1", "2.2", and "2.1.1" for a board's parts inside it), each quantity multiplied by the number of
// sub-assemblies, so nothing that has to be made or bought is left out of the table.
import type { ElectronicBomLine } from "../../pcb/parts/bom-export";
import { configurationKey, configurationName, type InstanceItem } from "../document/format";
import { supplierInfo } from "../suppliers/model";

export interface BomRow {
  /** "1", "2", and "2.1", "2.2" for the parts on board 2 or inside sub-assembly 2 */
  item: string;
  kind: "part" | "board" | "assembly" | "file" | "component";
  name: string;
  /** the document it comes from, for a part; the value for an electronic part */
  description: string;
  /** the document it comes from, whatever the description says (a supplier's part is described by the supplier) */
  from?: string;
  /** what it is ordered by: the supplier's part number, or the standard's designation ("ISO 4762 M3x12") */
  partNumber?: string;
  /** who it is ordered from, for a supplier's part ("McMaster-Carr") */
  supplier?: string;
  quantity: number;
  /** what an electronic part is called on the board ("R1 R2 R5") */
  refs?: string;
  footprint?: string;
  mpn?: string;
  manufacturer?: string;
  /** "lcsc C25804" */
  vendorPart?: string;
  material?: string;
  /** the instances it counts */
  instances: string[];
  /** the supplier's page of a part placed from a supplier (suppliers/model.ts) */
  link?: string;
  /** why a board's parts are not listed */
  note?: string;
  /** what the row counts, the same for the same thing at any depth (`part:<doc>:<body>`): what the flattened list rolls up by */
  key?: string;
  /** how deep it is: 0 at the top, 1 inside a sub-assembly or on a board */
  depth?: number;
  revision?: string;
  /** the configuration of its part studio (or sub-assembly) the instances use, in words ("Large"); absent: the default one */
  configuration?: string;
  /** "In progress", "Released", …: what the part's properties say */
  state?: string;
}

/** What a person says about a part in its part studio (services/partslist.ts reads it): every assembly that places the part sees it. */
export interface BomPartProps { partNumber?: string; description?: string; vendor?: string; revision?: string; state?: string; exclude?: boolean }

export interface BomInput {
  instances: readonly InstanceItem[];
  docs: readonly { docId: string; path: string; docType: string }[];
  /** part studio document → body id → what that body is called and made of */
  parts?: { [docId: string]: { [bodyId: string]: { name: string; material?: string; props?: BomPartProps } } };
  /** board document → its electronic BOM, or why it could not be read */
  boards?: { [docId: string]: ElectronicBomLine[] | { error: string } };
  /**
   * sub-assembly document → the instances it places (of every sub-assembly in use, the nested ones too).  One that
   * is used in another configuration than its default may be given again under `<docId><configurationKey(source)>`.
   */
  assemblies?: { [docId: string]: readonly InstanceItem[] };
}

const stem = (p: string) => (p.split("/").pop() || p).replace(/\.[^.]+$/, "");
/** "Bracket <2>" → "Bracket": the name an instance is given when it is placed again. */
const baseName = (n: string) => n.replace(/\s*<\d+>\s*$/, "").trim();
const natural = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

export function combinedBom(input: BomInput): BomRow[] {
  const docs = new Map(input.docs.map((d) => [d.docId, d]));
  const rows: BomRow[] = [];
  /** one level of the table: `prefix` numbers its rows, `times` is how many of this level there are, `trail` the sub-assemblies it is inside */
  const level = (instances: readonly InstanceItem[], prefix: string, times: number, owners: string[] | null, trail: readonly string[]): void => {
    const groups = new Map<string, { kind: BomRow["kind"]; docId: string; body?: string; instances: InstanceItem[] }>();
    for (const i of instances) {
      if (i.suppressed || i.excludeFromBom === true) continue;
      const s = i.source;
      // a part its part studio says is not in bills of materials (glue, a reference body)
      if (s.kind === "part" && input.parts?.[s.docId]?.[s.body]?.props?.exclude) continue;
      // a part in another configuration of its part studio is another thing to make: a row of its own
      const key = (s.kind === "part" ? `part:${s.docId}:${s.body}` : `${s.kind}:${s.docId}`) + configurationKey(s);
      if (!groups.has(key)) groups.set(key, { kind: s.kind, docId: s.docId, body: s.kind === "part" ? s.body : undefined, instances: [] });
      groups.get(key)!.instances.push(i);
    }
    const rank: Record<string, number> = { part: 0, assembly: 1, file: 2, board: 3 };
    const named = Array.from(groups.values()).map((g) => {
      const doc = docs.get(g.docId), from = doc ? stem(doc.path) : "missing document";
      const body = g.kind === "part" && g.body ? input.parts?.[g.docId]?.[g.body] : undefined;
      // a part placed from a supplier is known by the supplier and its part number, whatever its studio calls the body
      const supplier = supplierInfo(g.instances[0]);
      const several = !!supplier && Array.from(groups.values()).filter((o) => o.docId === g.docId).length > 1;
      const cfgName = configurationName(g.instances[0].source);
      const name = (supplier ? supplier.title + (several && body ? ` (${body.name})` : "") : body ? body.name : g.kind === "part" ? baseName(g.instances[0].name) : from) + (cfgName ? ` (${cfgName})` : "");
      return { g, name, from, material: body?.material, supplier, props: body?.props, cfgName };
    }).sort((a, b) => rank[a.g.kind] - rank[b.g.kind] || natural(a.name, b.name) || natural(a.from, b.from));

    named.forEach(({ g, name, from, material, supplier, props, cfgName }, n) => {
      const item = prefix + String(n + 1), count = g.instances.length * times;
      const row: BomRow = { item, kind: g.kind, name, description: g.kind === "part" ? from : g.kind === "board" ? "Board" : g.kind === "assembly" ? "Sub-assembly" : "Model file", from, quantity: count, instances: owners || g.instances.map((i) => i.id).sort(natural) };
      row.key = (g.kind === "part" ? `part:${g.docId}:${g.body}` : `${g.kind}:${g.docId}`) + configurationKey(g.instances[0].source); row.depth = trail.length;
      if (cfgName) row.configuration = cfgName;
      if (material) row.material = material;
      if (supplier) {
        // a standard part is ordered by its designation; a supplier's by the supplier and its number
        if (supplier.partNumber) row.partNumber = supplier.partNumber;
        if (supplier.provider !== "standard") { row.vendorPart = `${supplier.name} ${supplier.partNumber}`.trim(); if (supplier.name) row.supplier = supplier.name; }
        row.description = supplier.description || from;
        if (supplier.url) row.link = supplier.url;
      }
      // what the part's own properties say wins: they are the part's, wherever it is placed
      if (props) {
        if (props.partNumber) row.partNumber = props.partNumber;
        if (props.description) row.description = props.description;
        if (props.vendor) row.supplier = props.vendor;
        if (props.revision) row.revision = props.revision;
        if (props.state) row.state = props.state;
      }
      rows.push(row);
      if (g.kind === "assembly") {
        // a sub-assembly in another configuration than its default has a list of its own, where the caller gave one
        const inside = input.assemblies?.[g.docId + configurationKey(g.instances[0].source)] || input.assemblies?.[g.docId];
        if (trail.includes(g.docId)) row.note = "It contains itself: its parts are not listed again.";
        else if (!inside) row.note = "Its parts were not read.";
        else level(inside, item + ".", count, row.instances, [...trail, g.docId]);
        return;
      }
      if (g.kind !== "board") return;
      const bom = input.boards?.[g.docId];
      if (!bom) { row.note = "Its parts were not read."; return; }
      if (!Array.isArray(bom)) { row.note = bom.error; return; }
      bom.forEach((l, k) => {
        rows.push({
          item: `${item}.${k + 1}`, kind: "component", depth: trail.length + 1, key: `component:${l.mpn || ""}:${l.value}:${l.footprint}`, name: l.value || l.refs[0] || "?", description: l.value, quantity: l.quantity * count,
          refs: l.refs.join(" "), footprint: l.footprint, ...(l.mpn ? { mpn: l.mpn } : {}), ...(l.manufacturer ? { manufacturer: l.manufacturer } : {}),
          ...(l.vendor ? { vendorPart: `${l.vendor} ${l.vendorId}` } : {}), instances: row.instances,
        });
      });
    });
  };
  level(input.instances, "", 1, null, []);
  return rows;
}

/** How many parts the table counts: what is made or bought, so not a sub-assembly whose parts are listed under it, nor the electronic parts. */
export function partCount(rows: readonly BomRow[]): number {
  return rows.reduce((n, r, k) => n + (r.kind === "component" || (r.kind === "assembly" && rows[k + 1]?.item.startsWith(r.item + ".")) ? 0 : r.quantity), 0);
}

/** One row of the bill of materials as an assistant reads it: `from` is the document it comes from, never a description. */
export function bomRowJson(r: BomRow): { [key: string]: unknown } {
  return {
    item: r.item, name: r.name, quantity: r.quantity, kind: r.kind, ...(r.configuration ? { configuration: r.configuration } : {}), ...(r.from ? { from: r.from } : {}), ...(r.description && r.description !== r.from ? { description: r.description } : {}),
    ...(r.partNumber ? { part_number: r.partNumber } : {}), ...(r.revision ? { revision: r.revision } : {}), ...(r.state ? { state: r.state } : {}), ...(r.supplier ? { supplier: r.supplier } : {}), ...(r.material ? { material: r.material } : {}), ...(r.link ? { link: r.link } : {}), ...(r.note ? { note: r.note } : {}),
  };
}

const cell = (s: string) => (/[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s);
const KIND: Record<BomRow["kind"], string> = { part: "Part", board: "Board", assembly: "Sub-assembly", file: "Model file", component: "Electronic part" };

/** The table as CSV, for a spreadsheet: one line per row, the header first. */
export function bomCsv(rows: readonly BomRow[]): string {
  const out = [["Item", "Type", "Name", "Description", "Quantity", "References", "Footprint", "MPN", "Manufacturer", "Vendor part", "Material", "Part number"]];
  for (const r of rows) out.push([r.item, KIND[r.kind], r.name, r.description, String(r.quantity), r.refs || "", r.footprint || "", r.mpn || "", r.manufacturer || "", r.vendorPart || "", r.material || "", r.partNumber || ""]);
  return out.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}
