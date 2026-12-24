// sch-open-cleanup.ts — what SCH_EDIT_FRAME::OpenProjectFiles (eeschema/files-io.cpp) does to a screen's EE_RTREE after
// the second UpdateLocalLibSymbolLinks and before UpdateAllScreenReferences, replayed on the modelled tree:
//   - SCHEMATIC::FixupJunctionsAfterImport when the root screen's file version is below
//     SEXPR_SCHEMATIC_IMPLIED_JUNCTIONS_VERSION: a junction Appended at each needed point, every wire and bus through
//     it broken (NonGroupAware_BreakAt: the wire shortened in place, the new segment Appended);
//   - RecalculateConnections( &dummy, GLOBAL_CLEANUP ): SCHEMATIC::CleanUp on the screen (junctions no longer allowed,
//     duplicate junctions and no-connects, null and identical lines removed, overlapping or touching lines merged into
//     a new line), then dummy.Push( SKIP_UNDO | SKIP_SET_DIRTY | SKIP_CONNECTIVITY | DELETE_REMOVED_ITEMS ), whose
//     CHT_ADD entries (the merged lines still on the screen, in the order they were added) each get UpdateItem( …,
//     true, true ) / SCH_SCREEN::Update: a Remove and an Append.
// A file KiCad wrote needs none of it, and the tree is left as it was.  The point queries are the sheet tools' ports
// of JUNCTION_HELPERS::AnalyzePoint (tools/sch-tools/junction.ts, through window.CollabTools.sch) on a copy of the
// sheet kept as KiCad's screen is.
import { KICAD_T, stdSort, type EERTree, type ScreenEntry } from "./sch-rtree";
import { iu, itemTreeKey, linePoints, type BoxSettings } from "./sch-item-box";

const K = (): KiCadCanvasApi => (globalThis as unknown as { KiCadCanvas: KiCadCanvasApi }).KiCadCanvas;

/** The sheet tools' point queries (tools/sch-tools: JUNCTION_HELPERS::AnalyzePoint, SCH_ITEM::GetConnectionPoints). */
export interface PointQueries {
  analyzePoint(doc: KDoc, p: number[], breakCrossings: boolean): { isJunction: boolean; hasDot: boolean; allows: boolean };
  connPoints(doc: KDoc, item: KItem): number[][];
}
let queries: PointQueries | null = null;
/** Hands the queries over directly (the tests, which bundle tools/sch-tools themselves). */
export function setPointQueries(q: PointQueries | null): void { queries = q; }
/** The queries: the ones handed over, else the loaded sheet tools' (window.CollabTools.sch). */
function Q(): PointQueries {
  if (queries) return queries;
  const ct = (globalThis as unknown as { CollabTools?: { sch?: Partial<PointQueries> } }).CollabTools, sch = ct && ct.sch;
  if (sch && sch.analyzePoint && sch.connPoints) return sch as PointQueries;
  throw new Error("the schematic tools are not loaded");
}
const explicitJunctionNeeded = (doc: KDoc, p: number[]): boolean => { const i = Q().analyzePoint(doc, p, false); return i.allows && !i.hasDot; };   // SCH_SCREEN::IsExplicitJunctionNeeded
const explicitJunctionAllowed = (doc: KDoc, p: number[]): boolean => Q().analyzePoint(doc, p, true).allows;                                    // SCH_SCREEN::IsExplicitJunctionAllowed
const isJunctionPoint = (doc: KDoc, p: number[]): boolean => Q().analyzePoint(doc, p, false).isJunction;                                       // SCH_SCREEN::IsJunction
const connPoints = (doc: KDoc, it: KItem): number[][] => Q().connPoints(doc, it);
/** SCH_SCREEN::GetConnections: every item's connection points (duplicates are harmless here). */
const screenConnections = (doc: KDoc): number[][] => { const out: number[][] = []; for (const it of doc.items.values()) for (const p of connPoints(doc, it)) out.push(p); return out; };
/** SEXPR_SCHEMATIC_IMPLIED_JUNCTIONS_VERSION (eeschema/sch_file_versions.h) */
export const IMPLIED_JUNCTIONS_VERSION = 20260629;
type P = [number, number];
const eq = (a: P, b: P): boolean => a[0] === b[0] && a[1] === b[1];
const mm = (v: number): number => v / 1e4;
const CONNECTABLE = new Set(["wire", "bus", "junction", "no_connect", "bus_entry", "label", "global_label", "hierarchical_label", "netclass_flag", "directive_label", "symbol", "sheet"]);

/** IsPointOnSegment (libs/kimath/src/trigo.cpp) */
export function isPointOnSegment(s: P, e: P, t: P): boolean {
  const vx = e[0] - s[0], vy = e[1] - s[1], px = t[0] - s[0], py = t[1] - s[1];
  if (vx * py - vy * px) return false;
  return vx * px + vy * py >= px * px + py * py;
}
/** The (stroke …) as STROKE_PARAMS: width (IU), style (the token, "default" when absent), colour. */
function strokeOf(n: SNode): { w: number; style: string; color: string } {
  const st = K().kid(n, "stroke"), w = st ? K().kid(st, "width") : null, t = st ? K().kid(st, "type") : null, c = st ? K().kid(st, "color") : null;
  return { w: w ? iu(w[1]) : 0, style: t ? String(t[1]) : "default", color: c ? c.slice(1).join(",") : "0,0,0,0" };
}
const sameStroke = (a: SNode, b: SNode): boolean => { const x = strokeOf(a), y = strokeOf(b); return x.w === y.w && x.style === y.style && x.color === y.color; };
/** SCH_LINE::IsStrokeEquivalent: same width and colour, the style equal or default against solid. */
const strokeEquivalent = (a: SNode, b: SNode): boolean => {
  const x = strokeOf(a), y = strokeOf(b);
  if (x.w !== y.w || x.color !== y.color) return false;
  return x.style === y.style || (x.style === "default" && y.style === "solid") || (x.style === "solid" && y.style === "default");
};

/**
 * SCH_LINE::MergeOverlap( aScreen, aLine, true ) of `self` with `other` (aLine): the merged ends, or null.  `junction`
 * is aScreen->IsJunction.
 */
export function mergeOverlap(self: [P, P], other: [P, P], junction: (p: P) => boolean): [P, P] | null {
  const less = (l: P, r: P): boolean => (l[0] === r[0] ? l[1] < r[1] : l[0] < r[0]);
  let ls = other[0], le = other[1], rs = self[0], re = self[1];
  if (!eq(ls, less(le, ls) ? le : ls)) [ls, le] = [le, ls];
  if (!eq(rs, less(re, rs) ? re : rs)) [rs, re] = [re, rs];
  if (less(rs, ls)) { [ls, rs] = [rs, ls]; [le, re] = [re, le]; }
  const os = rs, oe = re;
  if (less(re, le)) { rs = ls; re = le; }
  if (less(le, os)) return null;
  if (eq(ls, os) && eq(le, oe)) return [ls, le];
  let colinear: boolean;
  if (ls[1] === le[1] && os[1] === oe[1]) colinear = ls[1] === os[1];
  else if (ls[0] === le[0] && os[0] === oe[0]) colinear = ls[0] === os[0];
  else {
    const dx = le[0] - ls[0], dy = le[1] - ls[1];
    colinear = (os[1] - ls[1]) * dx === (os[0] - ls[0]) * dy && (oe[1] - ls[1]) * dx === (oe[0] - ls[0]) * dy;
  }
  if (!colinear) return null;
  if (eq(le, rs) && junction(le)) return null;
  return [ls, re];
}

/** A line node with new ends (mm in the node, as the file has them). */
function withEnds(n: SNode, a: P, b: P): SNode {
  const c = K().cloneNode(n) as SNode, pts = K().kid(c, "pts") as SNode;
  pts.splice(1, pts.length - 1, ["xy", mm(a[0]), mm(a[1])], ["xy", mm(b[0]), mm(b[1])]);
  return c;
}

/** A uuid for an item KiCad creates with a new KIID (new SCH_JUNCTION, SCH_LINE::Duplicate); `fresh` hands them out
 *  (KiCadCanvas.newUuid by default; a test passes a counter). */
let fresh: () => string = () => K().newUuid();
export function setUuidSource(f: (() => string) | null): void { fresh = f || (() => K().newUuid()); }
const withUuid = (n: SNode, u: string): SNode => { const c = K().cloneNode(n) as SNode; const k = K().kid(c, "uuid") as SNode | null; if (k) k[1] = u; else c.push(["uuid", u]); return c; };

/**
 * Replays the open's fixup and cleanup on `tree` (the screen's tree, `of` its entries).  `doc` is the sheet as read;
 * it is not changed.  `rootVersion` is the root screen's GetFileFormatVersionAtLoad() (Infinity: CleanUp alone, as
 * SCHEMATIC::RecalculateConnections( GLOBAL_CLEANUP ) runs it after a Rescue).  New items (the junctions and segments
 * the fixup adds, the merged lines) are KItems of their own, entered in `of`, their ids the uuids KiCad gives them: a
 * new KIID for a junction and for SCH_LINE::Duplicate's segment, the first line's own for MergeOverlap's new SCH_LINE(
 * *aLine ) (EDA_ITEM's copy constructor keeps m_Uuid).  Returns the sheet as the screen then holds it.
 */
export function openCleanUp(doc: KDoc, tree: EERTree<KItem>, of: Map<KItem, ScreenEntry<KItem>>, rootVersion: number, s: BoxSettings): KDoc {
  const sim = Object.assign({}, doc, { items: new Map(doc.items) }) as KDoc;
  const tid = new Map<string, KItem>();   // an item's tree identity by id (a broken wire keeps its own)
  for (const e of of.values()) tid.set(e.item.id, e.item);
  let seq = 0;
  const cur = (t: KItem): KItem => sim.items.get(t.id) || t;
  const ends = (t: KItem): [P, P] => linePoints(cur(t).node) as [P, P];
  const append = (kind: string, node: SNode, keepUuid = false): KItem => {
    ++seq;
    const id = keepUuid ? String((K().kid(node, "uuid") || [])[1] ?? "") : fresh();
    if (!keepUuid) node = withUuid(node, id);
    const it = { id, kind, node } as unknown as KItem;
    const key = itemTreeKey(it, s)!;
    const e: ScreenEntry<KItem> = { item: it, type: kind === "junction" ? KICAD_T.SCH_JUNCTION_T : KICAD_T.SCH_LINE_T, box: key.box, pen: key.pen };
    of.set(it, e); tid.set(it.id, it); sim.items.set(it.id, it); tree.insert(it, e.type, e.box, e.pen);
    return it;
  };
  const remove = (t: KItem): void => { const e = of.get(t)!; tree.remove(t, e.type, e.box, e.pen); sim.items.delete(t.id); };
  const pos = (t: KItem): P => { const a = K().kid(cur(t).node, "at") || []; return [iu(a[1]), iu(a[2])]; };
  const toMM = (p: P): [number, number] => [mm(p[0]), mm(p[1])];
  const toIU = (p: number[]): P => [iu(p[0]), iu(p[1])];

  // ---- SCHEMATIC::FixupJunctionsAfterImport
  if (rootVersion < IMPLIED_JUNCTIONS_VERSION) {
    // SCH_SCREEN::GetNeededJunctions( every item ): the connectable items' connection points, plus every point of
    // GetConnections() on a line; sorted by x then y, unique, those where IsExplicitJunctionNeeded
    const conns = screenConnections(sim).map(toIU);
    let pts: P[] = [];
    for (const t of tree.items()) {
      const it = cur(t); if (!CONNECTABLE.has(it.kind)) continue;
      for (const p of connPoints(sim, it)) pts.push(toIU(p));
      if (it.kind === "wire" || it.kind === "bus") { const [a, b] = ends(t); for (const c of conns) if (isPointOnSegment(a, b, c)) pts.push(c); }
    }
    stdSort(pts, (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]));
    pts = pts.filter((p, i) => i === 0 || !eq(p, pts[i - 1]));
    pts = pts.filter((p) => explicitJunctionNeeded(sim, toMM(p)));
    for (const p of pts) {
      append("junction", ["junction", ["at", mm(p[0]), mm(p[1])], ["diameter", 0], ["color", 0, 0, 0, 0]]);
      // GetBusesAndWires( point, true ): Overlapping( SCH_LINE_T, point ) in the tree's order
      const hit = tree.overlapping(KICAD_T.SCH_LINE_T, p[0], p[1], p[0], p[1]).filter((t) => {
        const it = cur(t); if (it.kind !== "wire" && it.kind !== "bus") return false;
        const [a, b] = ends(t); return !(eq(a, p) || eq(b, p)) && isPointOnSegment(a, b, p);
      });
      for (const t of hit) {
        const it = cur(t), [a, b] = ends(t);
        sim.items.set(t.id, Object.assign({}, it, { node: withEnds(it.node, a, p) }));   // SetEndPoint( aPoint ): the tree keeps its key
        append(it.kind, withEnds(it.node, p, b));                                          // the duplicate from aPoint, Appended
      }
    }
  }

  // ---- SCHEMATIC::CleanUp( &dummy, screen )
  const deleted = new Set<KItem>(), added: KItem[] = [];
  let changed = true;
  const removeItem = (t: KItem): void => { changed = true; if (deleted.has(t)) return; deleted.add(t); remove(t); const k = added.indexOf(t); if (k >= 0) added.splice(k, 1); };
  const junctions: KItem[] = [], drop: KItem[] = [];
  for (const t of tree.ofType(KICAD_T.SCH_JUNCTION_T)) (explicitJunctionAllowed(sim, toMM(pos(t))) ? junctions : drop).push(t);
  for (const t of drop) removeItem(t);
  const ncs = tree.ofType(KICAD_T.SCH_NO_CONNECT_T);
  for (const list of [junctions, ncs]) {
    // alg::for_all_pairs
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      if (deleted.has(list[i]) || deleted.has(list[j])) continue;
      if (eq(pos(list[i]), pos(list[j]))) removeItem(list[j]);
    }
  }
  const minX = (l: [P, P]): number => Math.min(l[0][0], l[1][0]), maxX = (l: [P, P]): number => Math.max(l[0][0], l[1][0]);
  const minY = (l: [P, P]): number => Math.min(l[0][1], l[1][1]), maxY = (l: [P, P]): number => Math.max(l[0][1], l[1][1]);
  while (changed) {
    changed = false;
    const lines = tree.ofType(KICAD_T.SCH_LINE_T).filter((t) => { const k = cur(t).kind; return k === "wire" || k === "bus"; });
    stdSort(lines, (a, b) => minX(ends(a)) < minX(ends(b)));
    for (let i = 0; i < lines.length; i++) {
      const first = lines[i]; if (deleted.has(first)) continue;
      const f = ends(first);
      if (eq(f[0], f[1])) { removeItem(first); continue; }
      const right = maxX(f);
      for (let j = i + 1; j < lines.length; j++) {
        const second = lines[j], g = ends(second);
        if (minX(g) > right) break;
        if (!(Math.max(minY(f), minY(g)) <= Math.min(maxY(f), maxY(g)))) continue;
        if (deleted.has(second)) continue;
        const fi = cur(first), si = cur(second);
        const parallel = !((g[1][0] - g[0][0]) * (f[1][1] - f[0][1]) - (g[1][1] - g[0][1]) * (f[1][0] - f[0][0]));   // second->IsParallel( first )
        if (!parallel || !strokeEquivalent(si.node, fi.node) || si.kind !== fi.kind) continue;
        if ((eq(f[0], g[0]) || eq(f[1], g[0])) && (eq(f[0], g[1]) || eq(f[1], g[1]))) { removeItem(second); continue; }
        if (!sameStroke(si.node, fi.node)) continue;   // MergeOverlap: GetStroke() != aLine->GetStroke()
        const m = mergeOverlap(g, f, (q) => isJunctionPoint(sim, toMM(q)));
        if (m) {
          removeItem(first); removeItem(second);
          added.push(append(fi.kind, withEnds(fi.node, m[0], m[1]), true));   // new SCH_LINE( *aLine ) with the merged ends
          break;
        }
      }
    }
  }
  // dummy.Push: each CHT_ADD entry still staged, SCH_SCREEN::Update (Remove, then Append)
  for (const t of added) { const e = of.get(t)!; if (tree.remove(t, e.type, e.box, e.pen)) tree.insert(t, e.type, e.box, e.pen); }
  return sim;
}

/**
 * What turns `before` into `after` (both the same sheet), as the document changes the web sends: an item gone is
 * REMOVED, a new one ADDED, one whose node differs MODIFIED (a merged line keeps its first line's uuid, so it is that
 * line MODIFIED when the first line was in the file).  In `after`'s order.
 */
export function sheetChanges(before: KDoc, after: KDoc): KChange[] {
  const out: KChange[] = [];
  for (const [id, it] of before.items) if (!after.items.has(id)) out.push({ id, kind: "REMOVED", typeName: K().typeNameOf(it), properties: [] } as unknown as KChange);
  for (const [id, it] of after.items) {
    const was = before.items.get(id);
    if (was && was.node === it.node) continue;
    const sexpr = K().serializeItem(after, { kind: it.kind, node: it.node } as KItem);
    if (was && K().serializeItem(before, was) === sexpr) continue;
    out.push({ id, kind: was ? "MODIFIED" : "ADDED", typeName: K().typeNameOf(it), sexpr } as unknown as KChange);
  }
  return out;
}
