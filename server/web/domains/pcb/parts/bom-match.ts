// Only suggest LCSC listings supported by both the part identity and the physical package.
// A suggestion is reviewed before writing any fields. Stock and assembly class only rank valid hits.
import type { PartInfo } from "./api";
import { assignChanges, fieldsOf, priceAt, vendorRef, type BomLine } from "./bom";
import { footprintSize } from "./bom-checks";
import { lifecycleOf } from "./lifecycle";
import { parseValue } from "./passive-value";

type Passive = "R" | "C" | "L";
interface Target { query: string; size: string; kind?: Passive; value?: number; mpn?: string }
export interface MatchRow {
  line: BomLine; target: Target | null; candidates: PartInfo[]; selected: number; checked: boolean; note: string;
  // A collaborator may edit a component or mark it DNP while the search is running.
  original: Map<string, SNode>;
}

const normalize = (s: string) => s.trim().toUpperCase();
const packageCode = (s: string) => normalize(s).replace(/[-\s]/g, "");
const units = { R: /(?:Ω|ohms?)$/i, C: /F$/i, L: /H$/i };
const quantity = {
  R: /(?:^|[^.\w])(\d*\.?\d+\s*[mkKMGRr]?)\s*(?:Ω|ohms?)(?!\w)/i,
  C: /(?:^|[^.\w])(\d*\.?\d+\s*[fpnuµμm]?)\s*F(?!\w)/i,
  L: /(?:^|[^.\w])(\d*\.?\d+\s*[pnuµμm]?)\s*H(?!\w)/i,
};

function orderingCode(text: string): string {
  const code = text.trim();
  // Avoid treating generic symbols, package names and net labels as order codes.
  if (/^(?:[RCL]?-?\d{4}([_-]\d+Metric)?|CONN_.*|SOT-?\d+|[0-9]+V[0-9]*)$/i.test(code)) return "";
  return /^[A-Z0-9][A-Z0-9./+#_-]{2,}$/i.test(code) && /[A-Z]/i.test(code) && /\d/.test(code) ? code : "";
}

function passiveValue(raw: string, kind: Passive) {
  const number = raw.replace(units[kind], "").trim().replace(/[µμ]/g, "u").replace(/\s+(?=[A-Za-z])/, "");
  const valid = kind === "R" ? /^\d*\.?\d+(?:[RrkmKMG]\d*)?$/ : /^\d*\.?\d+[fpnum]\d*$/;
  if (!valid.test(number)) return null;
  const value = parseValue(number, kind);
  if (value === null || !Number.isFinite(value) || (kind !== "R" && value <= 0)) return null;
  const label = number.replace(/^(\d+)([A-Za-z])(\d+)$/, "$1.$3$2").replace(/[Rr]$/, "") + ({ R: "Ω", C: "F", L: "H" })[kind];
  return { value, label };
}

export function matchTarget(line: BomLine): Target | null {
  if (line.vendor || !line.ids.length || !line.footprint || !line.refs.length || !line.refs.every(r => r && !r.includes("?"))) return null;
  const fp = line.footprint.split(":").pop()!.trim();
  const raw = line.value.trim();
  if (!fp || fp === "~" || /^(?:DNP|DNF|NC|N\/?A|not fitted)$/i.test(raw)) return null;
  const name = (line.name || line.fields?.["Part Name"] || line.fields?.Name || line.fields?.Symbol || "").split(":").pop()!.trim();
  const kind = /^([RCL])\d+$/i.exec(line.refs[0])?.[1].toUpperCase() as Passive | undefined;
  const named = kind && passiveValue(name, kind);
  const rated = kind && passiveValue(raw, kind);
  if (named && rated && Math.abs(named.value - rated.value) > Math.abs(rated.value) * 1e-9) return null;
  const rating = rated || named;
  // A symbol often has a family name such as LM358, with the more precise LM358DR in Value.
  // Refuse unrelated codes instead of guessing which one is authoritative.
  const codes = [line.mpn.trim(), named ? "" : orderingCode(name), rated ? "" : orderingCode(raw)]
    .filter(Boolean).sort((a, b) => b.length - a.length);
  const mpn = line.mpn.trim() || codes[0];
  if (codes.some(code => !normalize(mpn).startsWith(normalize(code)))) return null;
  const size = footprintSize(fp);
  if (kind && size) {
    // A chip footprint is required. Arrays, polarized cans and boards can include the same size in the name.
    if (!line.refs.every(r => /^([RCL])\d+$/i.exec(r)?.[1].toUpperCase() === kind) ||
        !new RegExp("^" + kind + "[_-]" + size + "(?:[_-]|$)", "i").test(fp)) return null;
    if (rating) return { query: mpn || rating.label + " " + size, size, kind, value: rating.value, mpn };
    return mpn ? { query: mpn, size, mpn } : null;
  }
  // Other parts need an exact ordering code and an identifiable package.
  if (!mpn || (kind && !line.mpn)) return null;
  return { query: mpn, size: packageCode(fp.split("_")[0]), mpn };
}

function sameValue(p: PartInfo, kind: Passive, value: number): boolean {
  const prop = { R: "resistance", C: "capacitance", L: "inductance" }[kind];
  const attr = Object.entries(p.attributes || {}).find(([k]) => k.toLowerCase() === prop);
  const text = attr?.[1] || p.description || "";
  // Some capacitors and inductors also list series resistance.
  const desc = p.category + " " + p.description;
  if (/network|array|thermistor|varistor|potentiometer|fuse|ferrite bead/i.test(desc)) return false;
  if (kind === "R" && /capacitor|inductor|ferrite|impedance/i.test(desc)) return false;
  if (kind === "C" && /inductor|resistor|diode|transistor|crystal|tantalum|electrolytic/i.test(desc)) return false;
  if (kind === "L" && /capacitor|resistor|transformer/i.test(desc)) return false;
  const token = quantity[kind].exec(text)?.[1];
  if (!token) return false;
  const actual = parseValue(token, kind);
  return actual !== null && Math.abs(actual - value) <= Math.abs(value) * 1e-9;
}

export function rankMatches(target: Target, hits: PartInfo[], need: number, manufacturer = ""): PartInfo[] {
  const assembly = (p: PartInfo) => p.assembly === "basic" ? 0 : p.assembly === "preferred" ? 1 : 2;
  const cost = (p: PartInfo) => priceAt(p.prices || [], need)?.price ?? Infinity;
  return hits.filter((p) => {
    if (p.vendor !== "lcsc" || !/^C\d+$/i.test(p.vendor_id) || !p.package || p.stock == null || p.stock < need) return false;
    if (!["active", "new", "unknown"].includes(lifecycleOf(p.lifecycle))) return false;
    if (manufacturer && normalize(manufacturer) !== normalize(p.manufacturer || "")) return false;
    const pkg = packageCode(p.package.split(/[(_]/)[0]);
    if (!pkg || pkg !== target.size || /^\d+METRIC/i.test(packageCode(p.package))) return false;
    if (target.mpn && normalize(p.mpn) !== normalize(target.mpn)) return false;
    return target.kind && target.value !== undefined ? sameValue(p, target.kind, target.value) : !!target.mpn;
  }).sort((a, b) => assembly(a) - assembly(b) || cost(a) - cost(b) || b.stock! - a.stock!);
}

/** At most three outstanding searches. Equal search terms share a request, even across BOM groups. */
export async function findMatches(rows: MatchRow[], boards: number, search: (q: string) => Promise<PartInfo[]>, signal: AbortSignal, progress: () => void): Promise<void> {
  const cache = new Map<string, Promise<PartInfo[]>>();
  let index = 0;
  const worker = async () => {
    while (!signal.aborted && index < rows.length) {
      const row = rows[index++], t = row.target;
      if (!t) continue;
      try {
        if (!cache.has(t.query)) cache.set(t.query, search(t.query));
        const hits = await cache.get(t.query)!;
        if (signal.aborted) return;
        row.candidates = rankMatches(t, hits, row.line.refs.length * boards, row.line.manufacturer).slice(0, 10);
        row.note = row.candidates.length ? "" : "No in-stock match";
        row.checked = !!row.candidates.length;
      } catch (e) {
        if (signal.aborted) return;
        row.note = (e as Error).message || "Search failed";
      }
      progress();
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

/** One undo step. Never overwrite an existing choice or an item changed since the review started. */
export function matchChanges(K: KiCadCanvasApi, doc: KDoc, rows: MatchRow[]): KChange[] {
  const changes: KChange[] = [];
  for (const row of rows) {
    const p = row.candidates[row.selected];
    if (!row.checked || !p) continue;
    for (const id of row.line.ids) {
      const item = doc.items.get(id);
      if (!item || item.node !== row.original.get(id)) throw new Error("The BOM changed. Close the review and match again.");
      const before = vendorRef(fieldsOf(K, item.node));
      if (before.vendor || (before.mpn && normalize(before.mpn) !== normalize(p.mpn)) ||
          (before.manufacturer && normalize(before.manufacturer) !== normalize(p.manufacturer))) {
        throw new Error("A part already has a different supplier or manufacturer. Refresh the BOM.");
      }
      const fields: Record<string, string> = { LCSC: p.vendor_id };
      if (!before.mpn && p.mpn) fields.MPN = p.mpn;
      if (!before.manufacturer && p.manufacturer) fields.Manufacturer = p.manufacturer;
      changes.push(...assignChanges(K, doc, [id], fields));
    }
  }
  return changes;
}
