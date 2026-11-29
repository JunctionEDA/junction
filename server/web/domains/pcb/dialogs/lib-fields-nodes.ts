// dialogs/lib-fields-nodes.ts — the library fields tables' items read from and written back to the file nodes, DOM-free:
//   - a (symbol …) of a .kicad_sym as LIB_SYMBOL holds it for the table, and LIB_FIELDS_EDITOR_GRID_DATA_MODEL::ApplyData's
//     result written back the way SCH_IO_KICAD_SEXPR_LIB_CACHE::SaveSymbol prints it (fields, ki_keywords, the root's
//     (power …) and exclusion flags);
//   - a (footprint …) of a .kicad_mod as FOOTPRINT holds it, and applyDataToFootprint's result written back the way
//     PCB_IO_KICAD_SEXPR::format( FOOTPRINT ) prints it ((descr …), (tags …), (property …), (attr …)).
// What the files never carry stays with the session (KiCad keeps it in the LIB_SYMBOL in memory): the DNP flag of every
// library symbol and the exclusion flags of a derived one (SaveSymbol writes neither; LIB_SYMBOL::Flatten takes the
// exclusions from the root).
import { cloneNode, isList, kid, kids, parse, str } from "../canvas/sexpr";
import { fieldNode, isDerived, parentNameOf, setMetaField, setSymHeader, symHeader, symName } from "../symedit/model";
import { MANDATORY, type LibField, type LibFp, type LibSym } from "./lib-fields-model";

type N = SNode;
const node = (t: string): N => { const n = parse(t); if (!n) throw new Error("bad s-expression: " + t.slice(0, 60)); return n; };
const q = (s: string): string => '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n") + '"';

// ---------------------------------------------------------------- symbols
/** In-memory LIB_SYMBOL state the .kicad_sym never stores, per library and symbol name. */
export interface SessionFlags { dnp: boolean; excludeBom: boolean; excludeBoard: boolean; excludeSim: boolean; excludePos: boolean }
const session = new Map<string, SessionFlags>();
const skey = (lib: string, name: string): string => lib + "\u0000" + name;
export function clearSessionFlags(): void { session.clear(); }

const isPrivateProp = (p: N): boolean => p[1] === "private";
const propName = (p: N): string => str(isPrivateProp(p) ? p[2] : p[1]);
const propSlot = (p: N): number => (isPrivateProp(p) ? 3 : 2);
/** The (property …) fields of a symbol, without the ki_ metadata (keywords, footprint filters, locked units). */
export function symbolFieldsOf(sym: N): LibField[] {
  const out = kids(sym, "property").filter((p) => !propName(p).startsWith("ki_")).map((p) => ({ name: propName(p), text: str(p[propSlot(p)]), mandatory: MANDATORY.includes(propName(p)), private: isPrivateProp(p) }));
  // the LIB_SYMBOL constructor makes the five mandatory fields: one the file leaves out is there, empty
  MANDATORY.forEach((name, i) => { if (!out.some((f) => f.name === name)) out.splice(Math.min(i, out.length), 0, { name, text: "", mandatory: true, private: false }); });
  return out;
}
/** The library's symbols as the table's items; the parents linked (GetParent) where the library holds them. */
export function libSymbolsFromNodes(lib: string, nodes: Map<string, N>): LibSym[] {
  const out = new Map<string, LibSym>();
  for (const [name, sym] of nodes) {
    const hd = symHeader(sym), s = session.get(skey(lib, name));
    const kw = kids(sym, "property").find((p) => propName(p) === "ki_keywords");
    out.set(name, { key: name, name: symName(sym), lib, parent: null, parentName: parentNameOf(sym) || "", fields: symbolFieldsOf(sym), keywords: kw ? str(kw[propSlot(kw)]) : "",
      dnp: s ? s.dnp : false,
      excludeBom: s && isDerived(sym) ? s.excludeBom : !hd.inBom, excludeBoard: s && isDerived(sym) ? s.excludeBoard : !hd.onBoard,
      excludeSim: s && isDerived(sym) ? s.excludeSim : hd.excludeFromSim, excludePos: s && isDerived(sym) ? s.excludePos : !hd.inPosFiles,
      power: hd.power });
  }
  for (const s of out.values()) if (s.parentName) s.parent = out.get(s.parentName) || null;
  return [...out.values()];
}
/** The symbol node with the table's item written back (a copy; `sym` is untouched). */
export function writeLibSymbol(sym: N, item: LibSym): N {
  const n = cloneNode(sym);
  session.set(skey(item.lib, item.name), { dnp: item.dnp, excludeBom: item.excludeBom, excludeBoard: item.excludeBoard, excludeSim: item.excludeSim, excludePos: item.excludePos });
  if (!isDerived(n)) setSymHeader(n, { ...symHeader(n), power: item.power, inBom: !item.excludeBom, onBoard: !item.excludeBoard, excludeFromSim: item.excludeSim, inPosFiles: !item.excludePos });
  // fields: the existing ones take their text, the gone ones are removed, the new ones follow the last field
  const want = new Map(item.fields.map((f) => [f.name, f]));
  for (let j = n.length - 1; j >= 2; j--) {
    const c = n[j]; if (!isList(c) || c[0] !== "property") continue;
    const name = propName(c); if (name.startsWith("ki_")) continue;
    const f = want.get(name);
    if (!f) n.splice(j, 1); else c[propSlot(c)] = f.text;
  }
  const have = new Set(kids(n, "property").map(propName));
  for (const f of item.fields) {
    if (have.has(f.name)) continue;
    // a mandatory field the file left out stays out while it is empty (it reads back the same)
    if (f.mandatory && !f.text) continue;
    let last = -1; for (let j = 1; j < n.length; j++) { const c = n[j]; if (isList(c) && c[0] === "property" && !propName(c).startsWith("ki_")) last = j; }
    if (last < 0) for (let j = 1; j < n.length; j++) { const c = n[j]; if (isList(c) && c[0] === "property") { last = j - 1; break; } }
    // SCH_FIELD( symbol, FIELD_T::USER, name ): at the symbol's position, visible, the default text size
    n.splice(last < 0 ? n.length : last + 1, 0, fieldNode(f.name, f.text, 0, 0, false));
  }
  setMetaField(n, "ki_keywords", item.keywords);
  return n;
}
/** LIB_SYMBOL_LIBRARY_MANAGER::UpdateSymbol of a derived symbol made in the table: the parent's node copied under the new
 *  name, extending the parent (LIB_SYMBOL::SetParent: only the fields, keywords and filters stay with a derived symbol). */
export function derivedSymbolNode(parent: N, item: LibSym): N {
  const n = node(`(symbol ${q(item.name)} (extends ${q(item.parentName)}))`);
  for (const c of parent) if (isList(c) && c[0] === "property") n.push(cloneNode(c));
  return writeLibSymbol(n, item);
}

// ---------------------------------------------------------------- footprints
const fpProps = (fp: N): N[] => fp.filter((c) => isList(c) && (c[0] === "property" || (c[0] === "fp_text" && (c[1] === "reference" || c[1] === "value")))) as N[];
const fpPropName = (p: N): string => (p[0] === "fp_text" ? (p[1] === "reference" ? "Reference" : "Value") : str(p[1]));
/** A library footprint as the table's item (FOOTPRINT: GetFields, GetKeywords, GetLibDescription, the attributes). */
export function libFootprintFromNode(lib: string, key: string, fp: N): LibFp {
  const a = kid(fp, "attr"), toks = a ? a.slice(1).map(str) : [];
  return { key, name: str(fp[1]).includes(":") ? str(fp[1]).slice(str(fp[1]).indexOf(":") + 1) : str(fp[1]), lib,
    fields: fpProps(fp).map((p) => ({ name: fpPropName(p), text: str(p[2]), mandatory: MANDATORY.includes(fpPropName(p)), private: false })),
    keywords: str((kid(fp, "tags") || [])[1]), libDescription: str((kid(fp, "descr") || [])[1]),
    dnp: toks.includes("dnp"), excludeBom: toks.includes("exclude_from_bom"), excludeSim: toks.includes("exclude_from_sim"), excludePos: toks.includes("exclude_from_pos_files"),
    layer: str((kid(fp, "layer") || [])[1]) || "F.Cu" };
}
/** PCB_IO_KICAD_SEXPR::format( FOOTPRINT )'s (attr …) order. */
const ATTR_ORDER = ["smd", "through_hole", "board_only", "exclude_from_pos_files", "exclude_from_bom", "exclude_from_sim", "allow_missing_courtyard", "dnp", "allow_soldermask_bridges"];
const HEAD = new Set(["version", "generator", "generator_version", "locked", "placed", "layer", "tedit", "uuid", "tstamp", "at"]);
/** The footprint node with the table's item written back (a copy). */
export function writeLibFootprint(fp: N, item: LibFp, newUuid: () => string): N {
  const n = cloneNode(fp);
  const setHead = (key: "descr" | "tags", value: string) => {
    const i = n.findIndex((c, j) => j > 0 && isList(c) && c[0] === key);
    if (!value) { if (i > 0) n.splice(i, 1); return; }
    if (i > 0) { (n[i] as N)[1] = value; return; }
    let at = 2; while (at < n.length && isList(n[at]) && (HEAD.has(String((n[at] as N)[0])) || (key === "tags" && (n[at] as N)[0] === "descr"))) at++;
    n.splice(at, 0, node(`(${key} ${q(value)})`));
  };
  setHead("descr", item.libDescription); setHead("tags", item.keywords);
  const want = new Map(item.fields.map((f) => [f.name, f]));
  for (let j = n.length - 1; j >= 2; j--) {
    const c = n[j]; if (!isList(c)) continue;
    if (c[0] !== "property" && !(c[0] === "fp_text" && (c[1] === "reference" || c[1] === "value"))) continue;
    const f = want.get(fpPropName(c)); if (!f) n.splice(j, 1); else c[2] = f.text;
  }
  const have = new Set(fpProps(n).map(fpPropName));
  for (const f of item.fields) {
    if (have.has(f.name)) continue;
    // applyDataToFootprint: a USER field at (0,0) on the Fab layer of the footprint's side, invisible
    const layer = item.layer === "B.Cu" ? "B.Fab" : "F.Fab";
    let last = -1; for (let j = 1; j < n.length; j++) { const c = n[j]; if (isList(c) && (c[0] === "property" || c[0] === "fp_text")) last = j; }
    if (last < 0) { last = 1; while (last + 1 < n.length && isList(n[last + 1]) && (HEAD.has(String((n[last + 1] as N)[0])) || ["descr", "tags"].includes(String((n[last + 1] as N)[0])))) last++; }
    n.splice(last + 1, 0, node(`(property ${q(f.name)} ${q(f.text)} (at 0 0 0) (layer ${q(layer)}) (hide yes) (uuid ${q(newUuid())}) (effects (font (size 1 1) (thickness 0.15))))`));
  }
  const a = kid(n, "attr"); const set = new Set(a ? a.slice(1).map(str) : []);
  const flag = (t: string, on: boolean) => { if (on) set.add(t); else set.delete(t); };
  flag("dnp", item.dnp); flag("exclude_from_bom", item.excludeBom); flag("exclude_from_sim", item.excludeSim); flag("exclude_from_pos_files", item.excludePos);
  const next = [...ATTR_ORDER.filter((t) => set.has(t)), ...[...set].filter((t) => !ATTR_ORDER.includes(t))];
  const ai = n.findIndex((c, j) => j > 0 && isList(c) && c[0] === "attr");
  if (next.length) {
    const an = node(`(attr ${next.join(" ")})`);
    if (ai > 0) n[ai] = an;
    else { let at = n.length; for (let j = 2; j < n.length; j++) { const c = n[j]; if (isList(c) && !HEAD.has(String(c[0])) && !["descr", "tags", "property", "fp_text", "path", "sheetname", "sheetfile", "solder_mask_margin", "solder_paste_margin", "solder_paste_ratio", "clearance", "zone_connect", "thermal_width", "thermal_gap", "height"].includes(String(c[0]))) { at = j; break; } } n.splice(at, 0, an); }
  } else if (ai > 0) n.splice(ai, 1);
  return n;
}
