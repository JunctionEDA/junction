// bom-templates.ts — the BOM for an ERP or a PLM: CSV templates and the lines a PLM push sends.
//
// A template names its columns and, for each, what goes in it: a token in braces ({refs}, {qty}, {mpn}…), a field
// of the part ({field:Tolerance}), or plain text ("EA"), mixed freely ("{value} {footprint}").  Built-in templates
// cover the common imports (a generic ERP item list, SAP's CS01 BOM upload, NetSuite's assembly BOM import, and the
// BOM import sheets of Arena and Duro); a project keeps its own in the project file under junction.bom_templates.
// Import wizards map columns by header, so a template is a starting point people adjust to their system.
//
// Tokens:
//   {line} {line10}      line number (1, 2, …; or 10, 20, … as SAP numbers items)
//   {refs}               reference designators, "R1,R2,R5" ({refs_space}: "R1 R2 R5")
//   {qty} {qty_total}    per board, and for the number of boards being built
//   {value} {footprint} {footprint_lib}  the value, the footprint name without and with its library
//   {mpn} {manufacturer} {description} {datasheet}
//   {ipn}                the company's part number: the first of the fields Part Number, IPN, CPN, Internal Part Number
//   {vendor} {vendor_part}  the vendor and its part number the fields name (LCSC, Mouser, DigiKey, Farnell)
//   {field:NAME}         any field of the part
import type { BomLine } from "./bom";

export interface BomColumn { header: string; value: string }
export interface BomTemplate { id: string; name: string; system: string; delimiter: "," | ";" | "\t"; perRef: boolean; columns: BomColumn[]; note?: string; builtin?: boolean }

const c = (header: string, value: string): BomColumn => ({ header, value });
export const BUILTIN_TEMPLATES: BomTemplate[] = [
  { id: "erp-generic", name: "ERP item list", system: "Any ERP", delimiter: ",", perRef: false, builtin: true,
    columns: [c("Line", "{line}"), c("Item Number", "{ipn}"), c("Description", "{description}"), c("Manufacturer", "{manufacturer}"), c("Manufacturer Part Number", "{mpn}"), c("Quantity", "{qty}"), c("Unit of Measure", "EA"), c("Reference Designators", "{refs}")] },
  { id: "sap-cs01", name: "SAP BOM upload (CS01)", system: "SAP", delimiter: "\t", perRef: false, builtin: true, note: "One row per BOM item in SAP's field names: item number in steps of 10, item category L (stock item), component, quantity, unit and item text.",
    columns: [c("POSNR", "{line10}"), c("POSTP", "L"), c("IDNRK", "{ipn}"), c("MENGE", "{qty}"), c("MEINS", "ST"), c("POTX1", "{refs_space}")] },
  { id: "netsuite", name: "NetSuite assembly BOM import", system: "NetSuite", delimiter: ",", perRef: false, builtin: true,
    columns: [c("Item", "{ipn}"), c("Description", "{description}"), c("Quantity", "{qty}"), c("Units", "Each"), c("Component Yield", "100"), c("Reference Designators", "{refs}"), c("Manufacturer", "{manufacturer}"), c("MPN", "{mpn}")] },
  { id: "arena-csv", name: "Arena BOM import", system: "Arena", delimiter: ",", perRef: false, builtin: true, note: "Arena's Import Wizard (BOM) maps these to Item Number, Quantity, Ref Des and Notes; new items need a category in the wizard.",
    columns: [c("Line", "{line}"), c("Item Number", "{ipn}"), c("Item Name", "{description}"), c("Quantity", "{qty}"), c("Ref Des", "{refs}"), c("Manufacturer", "{manufacturer}"), c("Manufacturer Part Number", "{mpn}"), c("Notes", "{value} {footprint}")] },
  { id: "duro-csv", name: "Duro BOM import", system: "Duro", delimiter: ",", perRef: false, builtin: true, note: "Duro's import maps CPN, Name, Category, Quantity, Ref Des, Manufacturer and MPN.",
    columns: [c("CPN", "{ipn}"), c("Name", "{description}"), c("Category", "{category}"), c("Quantity", "{qty}"), c("Ref Des", "{refs}"), c("Item Number", "{line}"), c("Manufacturer", "{manufacturer}"), c("MPN", "{mpn}"), c("Description", "{value} {footprint}")] },
  { id: "pick-per-ref", name: "One row per reference", system: "Any", delimiter: ",", perRef: true, builtin: true,
    columns: [c("Reference", "{refs}"), c("Value", "{value}"), c("Footprint", "{footprint}"), c("Manufacturer", "{manufacturer}"), c("MPN", "{mpn}"), c("Item Number", "{ipn}")] },
];

const IPN_FIELDS = ["Part Number", "IPN", "CPN", "Internal Part Number", "Company Part Number", "P/N", "PN"];
/** The company's own part number of a line, from its fields. */
export function ipnOf(l: BomLine): string {
  const f = l.fields || {};
  for (const name of IPN_FIELDS) { const k = Object.keys(f).find((x) => x.trim().toLowerCase() === name.toLowerCase()); if (k && f[k] && f[k] !== "~") return f[k].trim(); }
  return "";
}

/** A category word for a line from its reference prefix (Duro's categories, and a hint for any PLM). */
export function categoryOf(l: BomLine): string {
  const p = (/^[A-Za-z]+/.exec(l.refs[0] || "") || [""])[0].toUpperCase();
  return ({ R: "Resistor", RN: "Resistor", C: "Capacitor", L: "Inductor", FB: "Inductor", D: "Diode", LED: "Diode", Q: "Transistor", U: "Integrated Circuit", IC: "Integrated Circuit", Y: "Crystal", X: "Crystal", J: "Connector", P: "Connector", CN: "Connector", SW: "Switch", S: "Switch", F: "Fuse" } as Record<string, string>)[p] || "Electrical Component";
}

const descOf = (l: BomLine): string => {
  const f = l.fields || {};
  const d = (l.part && l.part.description) || f.Description || f.description || "";
  return d && d !== "~" ? d : [l.value, l.mpn].filter(Boolean).join(" ");
};

/** One token's text for a line. */
function token(t: string, l: BomLine, i: number, boards: number, refs: string[]): string {
  const f = l.fields || {};
  if (t.startsWith("field:")) { const name = t.slice(6); const k = Object.keys(f).find((x) => x.toLowerCase() === name.toLowerCase()); return k ? (f[k] === "~" ? "" : f[k]) : ""; }
  const fp = l.footprint || "";
  switch (t) {
    case "line": return String(i + 1);
    case "line10": return String((i + 1) * 10).padStart(4, "0");
    case "refs": return refs.join(",");
    case "refs_space": return refs.join(" ");
    case "qty": return String(refs.length);
    case "qty_total": return String(refs.length * boards);
    case "value": return l.value;
    case "footprint": return fp.includes(":") ? fp.slice(fp.indexOf(":") + 1) : fp;
    case "footprint_lib": return fp;
    case "mpn": return (l.part && l.part.mpn) || l.mpn;
    case "manufacturer": return (l.part && l.part.manufacturer) || l.manufacturer;
    case "description": return descOf(l);
    case "datasheet": { const d = (l.part && l.part.datasheet) || f.Datasheet || ""; return d === "~" ? "" : d; }
    case "ipn": return ipnOf(l);
    case "category": return categoryOf(l);
    case "vendor": return l.vendor ? ({ lcsc: "LCSC", mouser: "Mouser", digikey: "DigiKey", farnell: "Farnell" } as Record<string, string>)[l.vendor] || l.vendor : "";
    case "vendor_part": return l.vendorId;
    default: return `{${t}}`;
  }
}

export const fill = (value: string, l: BomLine, i: number, boards: number, refs = l.refs): string => value.replace(/\{([a-z0-9_]+(?::[^}]+)?)\}/gi, (_, t: string) => token(t, l, i, boards, refs)).replace(/\s+/g, " ").trim();

const cell = (s: string, d: string): string => (s.includes(d) || /["\n\r]/.test(s) || (d !== "," && s.includes(",")) ? `"${s.replace(/"/g, '""')}"` : s);

/** The template's file for the lines. */
export function renderTemplate(t: BomTemplate, lines: BomLine[], boards = 1): string {
  const d = t.delimiter || ","; const rows: string[][] = [t.columns.map((x) => x.header)];
  lines.forEach((l, i) => {
    if (t.perRef) for (const r of l.refs) rows.push(t.columns.map((x) => fill(x.value, l, i, boards, [r])));
    else rows.push(t.columns.map((x) => fill(x.value, l, i, boards)));
  });
  return rows.map((r) => r.map((s) => cell(s, d)).join(d)).join("\r\n") + "\r\n";
}

/** A template as written by a person or the MCP, checked: an id, a name and at least one column. */
export function cleanTemplate(o: unknown): BomTemplate | null {
  if (!o || typeof o !== "object") return null;
  const x = o as Record<string, unknown>;
  const name = String(x.name || "").trim(); const id = String(x.id || name).trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const cols = Array.isArray(x.columns) ? (x.columns as unknown[]).map((c) => c && typeof c === "object" ? { header: String((c as BomColumn).header || "").trim(), value: String((c as BomColumn).value ?? "") } : null).filter((c): c is BomColumn => !!c && !!c.header) : [];
  if (!id || !name || !cols.length || cols.length > 60) return null;
  const delimiter = x.delimiter === ";" || x.delimiter === "\t" || x.delimiter === "tab" ? (x.delimiter === "tab" ? "\t" : x.delimiter as ";" | "\t") : ",";
  return { id, name: name.slice(0, 80), system: String(x.system || "").slice(0, 40), delimiter, perRef: x.perRef === true || x.per_ref === true, columns: cols, note: x.note ? String(x.note).slice(0, 300) : undefined };
}

/** The project's templates (junction.bom_templates) after the built-in ones; a project template with a built-in's id replaces it. */
export function templatesOf(pro: unknown): BomTemplate[] {
  let j: unknown = pro; if (typeof pro === "string") { try { j = JSON.parse(pro); } catch { j = null; } }
  const raw = j && typeof j === "object" ? ((j as { junction?: { bom_templates?: unknown } }).junction || {}).bom_templates : null;
  const mine = Array.isArray(raw) ? raw.map(cleanTemplate).filter((t): t is BomTemplate => !!t) : [];
  return [...BUILTIN_TEMPLATES.filter((b) => !mine.some((m) => m.id === b.id)), ...mine];
}
/** A project template as the project file keeps it. */
export const templateJson = (t: BomTemplate): Record<string, unknown> => ({ id: t.id, name: t.name, system: t.system, delimiter: t.delimiter, per_ref: t.perRef, columns: t.columns, note: t.note });

export interface PlmLine { line: number; refs: string[]; qty: number; ipn: string; mpn: string; manufacturer: string; description: string; value: string; footprint: string }
/** The lines POST /api/projects/{id}/plm/push takes. */
export function plmLines(lines: BomLine[]): PlmLine[] {
  return lines.map((l, i) => ({ line: i + 1, refs: l.refs.slice(), qty: l.refs.length, ipn: ipnOf(l), mpn: (l.part && l.part.mpn) || l.mpn, manufacturer: (l.part && l.part.manufacturer) || l.manufacturer,
    description: descOf(l), value: l.value, footprint: token("footprint", l, i, 1, l.refs) }));
}
