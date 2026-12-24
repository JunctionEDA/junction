// dialogs/library-drift-logic.ts — Inspect > Library Drift Report (Junction): every symbol and footprint of the design
// against its library at once, where KiCad's Compare Symbol / Footprint with Library looks at one item at a time.
// A symbol is compared as its embedded copy (LIB_SYMBOL::Compare under the schematic's Compare Symbol with Library
// settings, diff-symbol-logic.ts) and, per placed symbol, the library's descriptive fields (Description, Datasheet
// and every other library field but Reference, Value and Footprint, which a design sets per part) against the
// placed symbol's.  A footprint is compared as FootprintNeedsUpdate does (pcb-tools fp-diff.ts).  Pure: the caller
// gives the library lookup (library/lib-lookup.ts) and the footprint comparison.
import { compareSymbols, type Parity } from "./diff-symbol-logic";
import type { FootprintLookup, SymbolLookup } from "../library/lib-lookup";
import { symbolInstancePaths } from "../canvas/variant-model";

const KC = (): KiCadCanvasApi => (globalThis as unknown as { KiCadCanvas: KiCadCanvasApi }).KiCadCanvas;

const isList = Array.isArray;
const str = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
const kid = (n: SNode | null | undefined, k: string): SNode | null => { if (!n) return null; for (let i = 1; i < n.length; i++) { const c = n[i]; if (isList(c) && c[0] === k) return c as SNode; } return null; };
const kids = (n: SNode | null | undefined, k: string): SNode[] => (n ? n.filter((c) => isList(c) && c[0] === k) as SNode[] : []);
const prop = (n: SNode, k: string): string => { for (const c of n) if (isList(c) && c[0] === "property" && str(c[1]) === k) return str(c[2]); return ""; };
const props = (n: SNode): Map<string, string> => new Map(kids(n, "property").map((p) => [str(p[1]), str(p[2])]));

export type DriftStatus = "differs" | "library_missing" | "not_in_library" | "same";
/** One library item of the design: its id, the parts that use it, and how it stands against the library. */
export interface DriftRow { kind: "symbol" | "footprint"; id: string; refs: string[]; status: DriftStatus; lines: string[] }
/** A placed symbol: its reference, its node and the sheet's embedded copy of its library symbol (null: none). */
export interface DriftSymbol { ref: string; node: SNode; embedded: SNode | null }
/** A board footprint: its reference and node (node[1] is its FPID). */
export interface DriftFootprint { ref: string; node: SNode }

/** The fields a design sets per part: never drift. */
const PER_PART = new Set(["Reference", "Value", "Footprint"]);

function stateRow(kind: "symbol" | "footprint", id: string, refs: string[], e: { state: string; library: string; uri: string } | undefined, found: boolean): DriftRow | null {
  if (!e) return null;
  if (e.state === "missing" || e.state === "disabled") return { kind, id, refs, status: "library_missing", lines: [`The library '${e.library}' is not in the project's or the global library table${e.state === "disabled" ? " (it is disabled)" : ""}.`] };
  if (e.state === "not_loaded") return { kind, id, refs, status: "library_missing", lines: [`The library '${e.library}' was not found at '${e.uri}'.`] };
  if (!found) return { kind, id, refs, status: "not_in_library", lines: [`'${id}' is not in the library '${e.library}' any more.`] };
  return null;
}

const byRef = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true });
const sortRows = (rows: DriftRow[]): DriftRow[] => {
  const rank: Record<DriftStatus, number> = { library_missing: 0, not_in_library: 1, differs: 2, same: 3 };
  return rows.sort((a, b) => rank[a.status] - rank[b.status] || a.id.localeCompare(b.id));
};

/** The schematic's symbols against their libraries, one row per lib id. */
export function symbolDrift(symbols: DriftSymbol[], look: Map<string, SymbolLookup>, parity: Parity): DriftRow[] {
  const groups = new Map<string, DriftSymbol[]>();
  for (const s of symbols) {
    if (!s.ref || s.ref.startsWith("#")) continue;
    const id = str((kid(s.node, "lib_id") || [])[1]); if (!id) continue;
    const g = groups.get(id); if (g) g.push(s); else groups.set(id, [s]);
  }
  const rows: DriftRow[] = [];
  for (const [id, list] of groups) {
    const refs = [...new Set(list.map((s) => s.ref))].sort(byRef), e = look.get(id);
    const bad = stateRow("symbol", id, refs, e, !!(e && e.symbol)); if (bad) { rows.push(bad); continue; }
    if (!e || !e.symbol) continue;
    const lines: string[] = [];
    // the sheet's copy against the library (the copies of one lib id are the same unless sheets disagree)
    const seen = new Set<string>();
    for (const s of list) {
      if (!s.embedded) continue;
      for (const l of compareSymbols(s.embedded, e.symbol, parity, null)) if (!seen.has(l)) { seen.add(l); lines.push(l); }
    }
    // the library's descriptive fields against each placed symbol's, parts that read the same grouped
    const lib = props(e.symbol), perField = new Map<string, string[]>();
    for (const s of list) {
      const mine = props(s.node);
      for (const [name, text] of lib) {
        if (PER_PART.has(name) || name.startsWith("ki_")) continue;
        const have = mine.get(name);
        if (have === undefined ? text === "" : have === text) continue;
        const key = have === undefined ? `Field '${name}' is missing (library: '${text}')` : `Field '${name}' is '${have}' (library: '${text}')`;
        const r = perField.get(key); if (r) r.push(s.ref); else perField.set(key, [s.ref]);
      }
    }
    for (const [key, r] of perField) lines.push(`${key}: ${[...new Set(r)].sort(byRef).join(", ")}.`);
    rows.push({ kind: "symbol", id, refs, status: lines.length ? "differs" : "same", lines });
  }
  return sortRows(rows);
}

/** The board's footprints against their libraries, one row per FPID; `diff` is FootprintNeedsUpdate's lines. */
export function footprintDrift(fps: DriftFootprint[], look: Map<string, FootprintLookup>, diff: (boardFp: SNode, libFp: SNode) => string[]): DriftRow[] {
  const groups = new Map<string, DriftFootprint[]>();
  for (const f of fps) { const id = str(f.node[1]); if (!id || !id.includes(":")) continue; const g = groups.get(id); if (g) g.push(f); else groups.set(id, [f]); }
  const rows: DriftRow[] = [];
  for (const [id, list] of groups) {
    const refs = list.map((f) => f.ref).sort(byRef), e = look.get(id);
    const bad = stateRow("footprint", id, refs, e, !!(e && e.footprint)); if (bad) { rows.push(bad); continue; }
    if (!e || !e.footprint) continue;
    const per = new Map<string, string[]>();
    for (const f of list) for (const l of diff(f.node, e.footprint)) { const r = per.get(l); if (r) r.push(f.ref); else per.set(l, [f.ref]); }
    const lines = [...per].map(([l, r]) => (r.length === list.length ? l : `${l.replace(/\.$/, "")} (${r.sort(byRef).join(", ")}).`));
    rows.push({ kind: "footprint", id, refs, status: lines.length ? "differs" : "same", lines });
  }
  return sortRows(rows);
}

/** Counts by status. */
export function driftSummary(rows: DriftRow[]): Record<DriftStatus, number> {
  const out: Record<DriftStatus, number> = { differs: 0, library_missing: 0, not_in_library: 0, same: 0 };
  for (const r of rows) out[r.status]++;
  return out;
}

const STATUS_TEXT: Record<DriftStatus, string> = { differs: "Differs from library", library_missing: "Library missing", not_in_library: "Not in library", same: "Matches library" };
export const driftStatusText = (s: DriftStatus): string => STATUS_TEXT[s];

/** The report as plain text (the dialog's Save...). */
export function driftReportText(rows: DriftRow[], title: string): string {
  const s = driftSummary(rows);
  const out = [title, `${rows.length} library items: ${s.differs} differ, ${s.not_in_library} not in their library, ${s.library_missing} with a missing library, ${s.same} match.`, ""];
  for (const r of rows) {
    if (r.status === "same") continue;
    out.push(`${r.id} [${STATUS_TEXT[r.status]}] ${r.refs.join(", ")}`);
    for (const l of r.lines) out.push(`    ${l}`);
  }
  return out.join("\n") + "\n";
}

/** The placed symbols of `docs`: one entry per instance (each with its own reference), with the sheet's embedded copy. */
export function driftSymbolsOf(docs: KDoc[]): DriftSymbol[] {
  const out: DriftSymbol[] = [];
  for (const d of docs) for (const it of d.items.values()) {
    if (it.kind !== "symbol") continue;
    const embedded = KC().resolveLib(d, str((kid(it.node, "lib_name") || kid(it.node, "lib_id") || [])[1])) || KC().resolveLib(d, str((kid(it.node, "lib_id") || [])[1]));
    const insts = symbolInstancePaths(it.node);
    const refs = insts.length ? insts.map((p) => str((kid(p, "reference") || [])[1])).filter(Boolean) : [prop(it.node, "Reference")];
    for (const ref of new Set(refs)) out.push({ ref, node: it.node, embedded });
  }
  return out;
}
/** The board's footprints. */
export function driftFootprintsOf(doc: KDoc): DriftFootprint[] {
  const out: DriftFootprint[] = [];
  for (const it of doc.items.values()) if (it.kind === "footprint") out.push({ ref: prop(it.node, "Reference"), node: it.node });
  return out;
}
