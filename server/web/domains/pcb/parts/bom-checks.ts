// bom-checks.ts — Altium's ActiveBOM checks and part choices for Junction's BOM: the rule checks a buyer runs before
// ordering, and the alternates each line may use.
//
// Part choices: a line's first choice is the vendor part its fields name (LCSC, Mouser, DigiKey or Farnell, else
// the MPN); further approved choices are listed in a "Part Choices" field, one per entry separated by ";" or a new
// line: "Mouser:603-RC0402FR-0710KL; DigiKey:311-10.0KLRCT-ND; MPN:ERJ-2RKF1002X".  Picking an alternate writes it
// as the line's vendor part and keeps the one it replaces in Part Choices, so the history stays with the symbol.
//
// The checks (each a code, a severity and the lines' references):
//   no_part_choice     neither a vendor part nor a manufacturer part number
//   missing_value      no Value
//   obsolete / nrnd     the vendor's lifecycle for the chosen part (lastbuy and discontinued too), with the first
//                       approved alternate that is fine, if any
//   out_of_stock / low_stock  less stock than the boards need, or less than five builds' worth
//   duplicate_part     one vendor part or MPN on lines with different values or footprints (a likely mistake)
//   inconsistent_part  the same value and footprint bought as different parts (consolidate them)
//   package_mismatch   the vendor part's package differs from the footprint's size (0402 against 0603)
//   not_found          the vendor does not know the part number
import type { PartInfo } from "./api";
import type { BomLine } from "./bom";
import { lifecycleOf, partHealth } from "./lifecycle";
import { priceAt } from "./bom";

export interface PartChoice { vendor: string | null; id: string; mpn: string }
export type BomCheckCode = "no_part_choice" | "missing_value" | "obsolete" | "nrnd" | "out_of_stock" | "low_stock" | "duplicate_part" | "inconsistent_part" | "package_mismatch" | "not_found";
export interface BomCheck { code: BomCheckCode; severity: "error" | "warning" | "info"; refs: string[]; keys: string[]; text: string; alternate?: PartChoice }

const VENDOR_IDS: Record<string, string> = { lcsc: "lcsc", jlc: "lcsc", jlcpcb: "lcsc", mouser: "mouser", digikey: "digikey", "digi-key": "digikey", farnell: "farnell", newark: "farnell", element14: "farnell", mpn: "" };
export const CHOICES_FIELD = "Part Choices";

/** The "Part Choices" field read as a list. */
export function parseChoices(text: string | null | undefined): PartChoice[] {
  const out: PartChoice[] = [];
  for (const raw of String(text || "").split(/[;\n]+/)) {
    const t = raw.trim(); if (!t || t === "~") continue;
    const m = /^([A-Za-z0-9-]+)\s*[:=]\s*(.+)$/.exec(t);
    const v = m ? VENDOR_IDS[m[1].toLowerCase()] : undefined;
    if (m && v !== undefined) out.push(v ? { vendor: v, id: m[2].trim(), mpn: "" } : { vendor: null, id: "", mpn: m[2].trim() });
    else out.push({ vendor: null, id: "", mpn: t });
  }
  return out;
}
export const choiceText = (c: PartChoice): string => c.vendor ? `${c.vendor === "lcsc" ? "LCSC" : c.vendor === "digikey" ? "DigiKey" : c.vendor === "mouser" ? "Mouser" : c.vendor === "farnell" ? "Farnell" : c.vendor}:${c.id}` : `MPN:${c.mpn}`;
export const sameChoice = (a: PartChoice, b: PartChoice): boolean => a.vendor ? a.vendor === b.vendor && a.id.toLowerCase() === b.id.toLowerCase() : !b.vendor && a.mpn.toLowerCase() === b.mpn.toLowerCase();
export function formatChoices(list: PartChoice[]): string { const out: PartChoice[] = []; for (const c of list) if (!out.some((d) => sameChoice(c, d))) out.push(c); return out.map(choiceText).join("; "); }

/** The size code a footprint name carries (R_0402_1005Metric -> 0402), or "". */
export function footprintSize(fp: string): string { const m = /(?:^|[_\-:])(01005|0201|0402|0603|0805|1206|1210|1812|2010|2512)(?:[_\-]|Metric|$)/.exec(fp); return m ? m[1] : ""; }
/** The size code in a vendor's package text ("0402", "0402(1005 Metric)", "1005 (2510 Metric)"), imperial first. */
export function packageSize(pkg: string): string { const m = /\b(01005|0201|0402|0603|0805|1206|1210|1812|2010|2512)\b/.exec(String(pkg || "")); return m ? m[1] : ""; }

const norm = (s: string) => String(s || "").trim().toLowerCase().replace(/\s+/g, "").replace(/µ|μ/g, "u").replace(/ω|ohm/g, "");
const fpName = (s: string) => (s.includes(":") ? s.slice(s.indexOf(":") + 1) : s).toLowerCase();
const choiceOf = (l: BomLine): PartChoice | null => l.vendor ? { vendor: l.vendor, id: l.vendorId, mpn: l.mpn } : l.mpn ? { vendor: null, id: "", mpn: l.mpn } : null;

/** Run the checks over the lines (with what the vendors said in line.part, when it has been fetched). */
export function bomChecks(lines: (BomLine & { choices?: string })[], boards = 1, alternates?: Map<string, PartInfo | null>): BomCheck[] {
  const out: BomCheck[] = [];
  const add = (c: Omit<BomCheck, "keys"> & { keys?: string[] }) => out.push(Object.assign({ keys: [] as string[] }, c));
  for (const l of lines) {
    const need = l.refs.length * Math.max(1, boards);
    if (!l.value.trim() || l.value === "~") add({ code: "missing_value", severity: "warning", refs: l.refs, keys: [l.key], text: `${l.refs.join(", ")}: no value` });
    if (!l.vendor && !l.mpn) { add({ code: "no_part_choice", severity: "error", refs: l.refs, keys: [l.key], text: `${l.value || l.refs[0]}: no vendor part or manufacturer part number, so it cannot be bought` }); continue; }
    if (l.err && !l.part) add({ code: "not_found", severity: "error", refs: l.refs, keys: [l.key], text: `${l.vendorId || l.mpn}: ${l.err}` });
    const p = l.part; if (!p) continue;
    const others = parseChoices(l.choices).filter((c) => { const me = choiceOf(l); return !me || !sameChoice(c, me); });
    const okAlt = others.find((c) => { const ap = alternates ? alternates.get(choiceText(c)) : undefined; return ap ? partHealth(ap, need).severity === "ok" : false; }) || (alternates ? undefined : others[0]);
    const lc = lifecycleOf(p.lifecycle);
    if (lc === "obsolete" || lc === "lastbuy") add({ code: "obsolete", severity: "error", refs: l.refs, keys: [l.key], text: `${p.mpn || l.vendorId}: ${lc === "obsolete" ? "obsolete" : "last time buy"}${okAlt ? `; approved alternate ${choiceText(okAlt)}` : "; no approved alternate"}`, alternate: okAlt });
    else if (lc === "nrnd" || lc === "discontinued") add({ code: "nrnd", severity: "warning", refs: l.refs, keys: [l.key], text: `${p.mpn || l.vendorId}: ${lc === "nrnd" ? "not recommended for new designs" : "discontinued by the vendor"}${okAlt ? `; approved alternate ${choiceText(okAlt)}` : ""}`, alternate: okAlt });
    if (p.stock !== null && p.stock !== undefined) {
      if (p.stock < need) add({ code: "out_of_stock", severity: "error", refs: l.refs, keys: [l.key], text: `${p.mpn || l.vendorId}: ${p.stock} in stock at ${p.vendor_name || l.vendor}, ${need} needed${okAlt ? `; approved alternate ${choiceText(okAlt)}` : ""}`, alternate: okAlt });
      else if (p.stock < need * 5) add({ code: "low_stock", severity: "warning", refs: l.refs, keys: [l.key], text: `${p.mpn || l.vendorId}: ${p.stock} in stock, less than five builds (${need * 5})` });
    }
    const fs = footprintSize(l.footprint), ps = packageSize(p.package);
    if (fs && ps && fs !== ps) add({ code: "package_mismatch", severity: "error", refs: l.refs, keys: [l.key], text: `${p.mpn || l.vendorId} is a ${ps} part on a ${fs} footprint` });
  }
  // the same part on lines that differ, and the same value bought as different parts
  const byPart = new Map<string, BomLine[]>(), byValue = new Map<string, BomLine[]>();
  for (const l of lines) {
    const pk = l.vendor ? `${l.vendor}:${l.vendorId.toLowerCase()}` : l.mpn ? `mpn:${l.mpn.toLowerCase()}` : "";
    if (pk) { const a = byPart.get(pk) || []; a.push(l); byPart.set(pk, a); }
    const vk = `${norm(l.value)}|${fpName(l.footprint)}`; if (norm(l.value) && l.footprint) { const a = byValue.get(vk) || []; a.push(l); byValue.set(vk, a); }
  }
  for (const [k, ls] of byPart) {
    const vals = new Set(ls.map((l) => `${norm(l.value)}|${fpName(l.footprint)}`)); if (vals.size < 2) continue;
    add({ code: "duplicate_part", severity: "warning", refs: ls.flatMap((l) => l.refs), keys: ls.map((l) => l.key), text: `${k.replace(/^mpn:/, "")} is used for ${ls.map((l) => `${l.value} (${fpName(l.footprint) || "no footprint"})`).join(" and ")}` });
  }
  for (const ls of byValue.values()) {
    const parts = new Set(ls.map((l) => l.vendor ? `${l.vendor}:${l.vendorId}` : l.mpn ? `mpn:${l.mpn}` : "")); parts.delete("");
    if (parts.size < 2) continue;
    add({ code: "inconsistent_part", severity: "info", refs: ls.flatMap((l) => l.refs), keys: ls.map((l) => l.key), text: `${ls[0].value} ${fpName(ls[0].footprint)} is bought as ${parts.size} different parts (${Array.from(parts).join(", ")}): one part would order fewer lines` });
  }
  const order = { error: 0, warning: 1, info: 2 } as const;
  return out.sort((a, b) => order[a.severity] - order[b.severity]);
}

/** The search text for a line's alternates: its value and size ("10k 0402"), or its MPN when it has no value worth searching. */
export function alternateQuery(l: BomLine): string {
  const size = footprintSize(l.footprint); const v = l.value && l.value !== "~" ? l.value : "";
  const passive = /^[RCLDF]\d|^FB\d/i.test(l.refs[0] || "") && v;
  return passive ? [v, size].filter(Boolean).join(" ") : (l.mpn || (l.part && l.part.mpn) || [v, size].filter(Boolean).join(" "));
}

/** Search hits ranked as alternates for a line: same package, in production, enough stock, cheapest at the quantity first. */
export function rankAlternates(l: BomLine, hits: PartInfo[], boards = 1): (PartInfo & { why: string; unit: number | null })[] {
  const need = l.refs.length * Math.max(1, boards); const size = footprintSize(l.footprint); const me = choiceOf(l);
  const rows = hits.filter((p) => !(me && (me.vendor ? p.vendor === me.vendor && p.vendor_id.toLowerCase() === me.id.toLowerCase() : false)))
    .filter((p) => !size || !packageSize(p.package) || packageSize(p.package) === size)
    .map((p) => { const h = partHealth(p, need); const pr = priceAt(p.prices || [], need);
      const why = [h.severity === "ok" ? "" : h.why, size && packageSize(p.package) === size ? `${size}` : "", p.stock !== null && p.stock !== undefined ? `${p.stock} in stock` : ""].filter(Boolean).join(", ");
      return Object.assign({}, p, { why, unit: pr ? pr.price : null, _bad: h.severity === "bad" ? 2 : h.severity === "warn" ? 1 : 0 }); });
  rows.sort((a, b) => a._bad - b._bad || (a.unit === null ? 1 : 0) - (b.unit === null ? 1 : 0) || (a.unit || 0) - (b.unit || 0));
  return rows.map(({ _bad, ...r }) => { void _bad; return r; });
}

/** The fields to write when a line switches to `next`: its vendor fields, with the part it replaces kept as a choice. */
export function switchFields(l: BomLine & { choices?: string }, nextFields: Record<string, string>, next: PartChoice): Record<string, string> {
  const was = choiceOf(l); const list = parseChoices(l.choices).filter((c) => !sameChoice(c, next));
  if (was && !sameChoice(was, next)) list.unshift(was);
  return Object.assign({}, nextFields, list.length ? { [CHOICES_FIELD]: formatChoices(list) } : {});
}
