// proposals.ts — how the assistant changes a design: it doesn't.  `propose_changes` turns the
// model's structured edits into ordinary collaboration changes (the same ADDED / MODIFIED /
// REMOVED records the editor's own tools produce), validates them against the live document and
// parks them as a proposal.  A person accepts it — then the changes go through commitChanges(),
// i.e. the normal op pipeline as one undo step — or rejects it, and nothing happens.
//
// Building a proposal never touches the document: nodes are cloned before they are edited, and
// new items are serialised without being added.

/* eslint-disable @typescript-eslint/no-explicit-any */
import * as VM from "../canvas/variant-model";
import * as HLB from "../canvas/hidden-labels";
import * as PP from "../canvas/pin-planning";
import { moveDrawOrder, pruneRanks, ranksFromProject, type DrawOrderMove } from "../canvas/draw-order";
import { globalizeLabels } from "./labels";
import { ALIGN_MODES, SmartGuides, alignOffsets, smartGuideSettings, type AlignMode } from "../tools/smart-guides";
import { ED, K, ToolError, centreOn, fieldsOf, findByRef, openEntry, partModels, schNets } from "./design";
import { dividerSpans, isDivider, pieces } from "./layout";
import { fitLocalLabels, formatSchematic } from "./schematic-format";
import { optimizeSymbol } from "./optimize-symbol";
import { projectDocs, resolveDoc } from "./design";
import { footprintNode, kicadFootprint, kicadSymbol, vendorPart, vendorSymbol } from "./library";
import { fieldShifts, inlineFieldShifts, passiveFieldShifts, snugFieldShifts, itemsWithin } from "./layout";
import { planSilk } from "./silkscreen";
import { planModelFit } from "./model-fit";
import { backdrills as viaBackdrills, setBackdrills } from "../editor/pcbdialogs/track-via-model";
import { CUSTOM_COLORS, FAB_STACKUPS, fabSourceJson, matchFabOptions, type BoardKind, applyFabStackup, buildThickness, colorCss, flexPartOf } from "../editor/pcbdialogs/fab-stackups";
import { COPPER_FINISHES, boardFinish, setupWithStackup, stackupLayers, stackupText } from "../canvas/board-setup";
import { BOARD_OPS, SHEET_OPS, boardOp, prepareBlock, prepareBoardOp, sheetOp } from "./board-ops";
import { candidateLine, findLayouts, pickCandidate, type ReuseCandidate } from "./layout-reuse";
import { childOf, homePath, isHierarchy, joinPath, loadSheets, nextPage, otherRefs, projectNetlist, sheetField, sheetFiles, type SheetDoc } from "./hierarchy";

const W = window as any;
const SCH = (): any => (W.CollabTools && W.CollabTools.sch) || null;
const PCB = (): any => W.PcbTools || null;

export interface Edit { op: string; [k: string]: any }
/** A straight track's identity: layer and both ends (either way round), to tell a track laid twice. */
function segKey(node: any): string | null {
  const k = K(); if (!Array.isArray(node) || node[0] !== "segment") return null;
  const a = k.kid(node, "start"), b = k.kid(node, "end"), l = k.kid(node, "layer"); if (!a || !b || !l) return null;
  const p = (n: any) => `${Math.round(k.num(n[1]) * 1e4)},${Math.round(k.num(n[2]) * 1e4)}`; const [x, y] = [p(a), p(b)].sort();
  return `${k.str(l[1])}|${x}|${y}`;
}
function segKeys(doc: any): Set<string> {
  const out = new Set<string>(); for (const it of doc.items.values() as Iterable<any>) if (it.kind === "segment") { const key = segKey(it.node); if (key) out.add(key); }
  return out;
}

export interface EditLine { kind: "add" | "modify" | "remove"; text: string; ids: string[] }
export interface Proposal {
  id: string; title: string; rationale: string; docId: string; docPath: string;
  lines: EditLine[]; changes: any[];
  /** each touched item as it was when the proposal was made: an item someone has changed since makes it stale */
  basis: Record<string, string>;
  /** This edit also depends on the embedded source symbol and an unused cache name. */
  optimized?: string;
  status: "pending" | "accepted" | "rejected" | "stale";
  note?: string;
  /** schematics: how pin connections differ once applied. Empty: unchanged. Absent: not checked. */
  connectivity?: string[];
  /** extra facts for the model about what an edit did (the autorouter's summary) */
  details?: unknown[];
  /** board rules to write into the project file when accepted (set_rules) */
  rules?: Record<string, number | string>;
}

const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const num = (v: unknown, what: string): number => { if (typeof v !== "number" || !isFinite(v)) throw new ToolError(`${what} must be a number.`); return v; };
const text = (v: unknown, what: string): string => { if (typeof v !== "string" || !v.trim()) throw new ToolError(`${what} is required.`); return v; };
const fmt = (v: number) => String(r4(v));

function target(doc: any, e: Edit): any {
  if (typeof e.id === "string" && e.id) { const it = doc.items.get(e.id); if (!it) throw new ToolError(`no item with id ${e.id} on the open document`); return it; }
  if (typeof e.ref === "string" && e.ref) {
    const hits = findByRef(doc, e.ref);
    if (!hits.length) throw new ToolError(`no component ${e.ref} on the open document`);
    return hits;   // a multi-unit symbol is several items sharing one reference
  }
  throw new ToolError("needs ref or id");
}
const one = (t: any, e: Edit): any => { if (Array.isArray(t)) { if (t.length > 1 && e.op !== "set_field" && e.op !== "remove") throw new ToolError(`${e.ref} has ${t.length} units; address one by id`); return t[0]; } return t; };
const all = (t: any): any[] => (Array.isArray(t) ? t : [t]);
const nameOf = (it: any) => it.ref || `${it.kind} ${String(it.id).slice(0, 8)}`;

// ---------------------------------------------------------------- change records

export function modified(doc: any, it: any, node: any): any {
  if (doc.type === "sch") { const s = SCH(); return { id: it.id, kind: "MODIFIED", typeName: s._.typeNameFor(it), sexpr: s._.itemSexpr(doc, it.kind, node) }; }
  const P = PCB(); const shell = { id: it.id, kind: it.kind, node, docType: "pcb" };
  return K().boardChangeExtras(doc, shell, { id: it.id, kind: "MODIFIED", typeName: P.typeNameOf(shell), sexpr: P.wrapBoard(node) });
}
export function added(doc: any, node: any): any {
  const k = K(); if (!k.uuidOf(node)) node.push(["uuid", k.newUuid()]);
  const id = k.uuidOf(node); const shell = { id, kind: node[0], node, docType: doc.type };
  if (doc.type === "sch") { const s = SCH(); return { id, kind: "ADDED", typeName: s._.typeNameFor(shell), sexpr: s._.itemSexpr(doc, node[0], node) }; }
  const P = PCB();
  return k.boardChangeExtras(doc, shell, { id, kind: "ADDED", typeName: P.typeNameOf(shell), sexpr: P.wrapBoard(node) });
}
export function removed(doc: any, it: any): any {
  const typeName = doc.type === "sch" ? SCH()._.typeNameFor(it) : PCB().typeNameOf(it);
  return { id: it.id, kind: "REMOVED", typeName, properties: [] };
}

// ---------------------------------------------------------------- the edits

function setField(doc: any, it: any, field: string, value: string): any {
  const k = K(); const node = k.cloneNode(it.node);
  let p = k.kids(node, "property").find((q: any) => k.str(q[1]) === field);
  if (p) p[2] = value;
  else {
    const [x, y] = k.atOf(node);
    p = doc.type === "sch"
      ? ["property", field, value, ["at", r4(x), r4(y), 0], ["hide", "yes"], ["effects", ["font", ["size", 1.27, 1.27]]]]
      : ["property", field, value, ["at", 0, 0, 0], ["layer", it.layer === "B.Cu" ? "B.Fab" : "F.Fab"], ["hide", "yes"], ["uuid", k.newUuid()], ["effects", ["font", ["size", 1, 1], ["thickness", 0.15]]]];
    const at = node.findIndex((c: any) => Array.isArray(c) && (c[0] === "pin" || c[0] === "instances" || c[0] === "pad" || c[0] === "fp_line" || c[0] === "fp_text" || c[0] === "model"));
    if (at >= 0) node.splice(at, 0, p); else node.push(p);
  }
  // a symbol's reference also lives in its per-instance data, which is what the desktop reads
  if (field === "Reference" && doc.type === "sch") for (const inst of k.kids(node, "instances")) for (const pr of k.kids(inst, "project")) for (const pa of k.kids(pr, "path")) { const r = k.kid(pa, "reference"); if (r) r[1] = value; }
  return modified(doc, it, node);
}

function moveItem(doc: any, it: any, x: number, y: number, rot: number | undefined, side?: string): any {
  const k = K(); const node = k.cloneNode(it.node);
  if (doc.type === "sch" && (it.kind === "wire" || it.kind === "bus" || it.kind === "polyline")) {
    const pts = k.ptsOf(node); if (!pts.length) throw new ToolError("that line has no points");
    const dx = x - pts[0][0], dy = y - pts[0][1]; k.setPts(node, pts.map((p: number[]) => [p[0] + dx, p[1] + dy]));
    return modified(doc, it, node);
  }
  if (!k.kid(node, "at") && !k.kid(node, "transform")) throw new ToolError(`a ${it.kind} has no single position; remove it and add it again where it should go`);
  const [ox, oy, orot] = k.atOf(node); const dx = x - ox, dy = y - oy;
  if (doc.type === "pcb" && it.kind === "footprint") {
    const P = PCB();
    if (side && (side === "back") !== (k.str((k.kid(node, "layer") || [])[1]) === "B.Cu")) P.flipNode(node, ox, doc);
    P.translateNode(node, dx, dy);
    const cur = k.atOf(node)[2] || 0;
    if (rot !== undefined && rot !== cur) P.rotateNode(node, x, y, rot - cur);
  } else {
    k.setAt(node, r4(x), r4(y), rot);
    if (it.kind === "symbol") for (const p of k.kids(node, "property")) { const a = k.kid(p, "at"); if (a) { a[1] = r4(k.num(a[1]) + dx); a[2] = r4(k.num(a[2]) + dy); } }
  }
  return modified(doc, it, node);
}

/** Where the open sheet hangs in the project's hierarchy, read before a proposal is built (fetchSources): the path
 *  its items record, the references the other sheets use, and the pages given out in this proposal. */
let HIER: { path: string; home: string | null; refs: Set<string>; sheets: SheetDoc[]; pages: string[] } | null = null;
const hierHere = (doc: any): typeof HIER => (HIER && openEntry() && HIER.path === openEntry()!.path && doc === ED()?.kdoc ? HIER : null);

function nextRef(doc: any, prefix: string, taken: Set<string>): string {
  for (const it of doc.items.values()) if (it.kind === "symbol" && it.ref) taken.add(it.ref);
  const h = hierHere(doc); if (h) for (const r of h.refs) taken.add(r);   // one numbering over the whole hierarchy
  let n = 1; while (taken.has(prefix + n)) n++;
  taken.add(prefix + n); return prefix + n;
}

/** Project name and sheet path a new symbol records: what the sheet's other items say, else the root sheet's own uuid. */
function instanceHome(doc: any): { project: string; path: string } | null {
  let found: { path: string | null; project: string | null } = { path: null, project: null };
  try { found = SCH()._.sheetPathHere(doc); } catch { /* older tool module */ }
  // KiCad's project name is the .kicad_pro's base name; the editor lists only sheets and boards, so read it from the project's own docs
  const st = ED()?.api?.state || {}; const all: any[] = (st.project && st.project.docs) || projectDocs();
  const pro = all.find((d: any) => d && (d.docType === "kicad_pro" || /\.kicad_pro$/.test(d.path || "")));
  const project = found.project || (pro ? String(pro.path).split("/").pop()!.replace(/\.kicad_pro$/, "") : String((st.project && st.project.name) || ""));
  // an empty sub-sheet has nothing to read the path from: it is the path of the sheet symbols that show it
  const h = hierHere(doc);
  const path = found.path || (h && h.home) || (doc.uuid ? "/" + doc.uuid : "");
  return project && path ? { project, path } : null;
}

// Work on the proposed nodes only. Include wires and labels drawn later in the same batch when
// checking for bends and collisions. Each changed symbol still has a single collaboration record.
function arrangeNewItems(doc: any, nodes: Map<string, any>, changes: any[]) {
  if (!nodes.size) return;
  const k = K(), view = { ...doc, items: new Map(doc.items), lib: new Map(doc.lib) };
  for (const c of changes) {
    if (nodes.has(c.id)) continue;
    if (c.kind === "REMOVED") view.items.delete(c.id);
    else if (c.sexpr) k.applyChange(view, c, ED().IU);
  }
  for (const [id, node] of nodes) k.addItem(view, node, id);
  // Honour explicit coordinates in add_label and add_wire. The separate
  // format_schematic step can lengthen a short stub after checking its net.
  const labels = new Set([...nodes].filter(([, node]) => node[0] === "label").map(([id]) => id));
  if (labels.size) fitLocalLabels(view, (id, node) => {
    nodes.set(id, node);
    k.addItem(view, node, id);
  }, labels);
  if (labels.size === nodes.size) return;
  for (const m of passiveFieldShifts(view, { ids: new Set(nodes.keys()) })) {
    const p = k.kids(nodes.get(m.id), "property").find((p: any) => k.str(p[1]) === m.field);
    const at = p && k.kid(p, "at"); if (!at) continue;
    at[1] = r4(k.num(at[1]) + m.dx); at[2] = r4(k.num(at[2]) + m.dy);
  }
}

function addSymbol(doc: any, e: Edit, taken: Set<string>): { change: any; ref: string; node: any } {
  const s = SCH(); const k = K(); const got = e.__lib as { libId: string; node: any; fields?: Record<string, string>; value?: string } | undefined;
  const libId = got ? got.libId : text(e.lib_id, "lib_id");
  if (got && !k.resolveLib(doc, libId)) doc.lib.set(libId, got.node);   // the sheet's own copy wins when it has one; an unused definition is not written out
  if (!k.resolveLib(doc, libId)) throw new ToolError(`symbol ${libId} is not on this sheet and was not found in KiCad's libraries; look it up with find_parts`);
  if (got && got.fields) e = Object.assign({}, e, { value: e.value || got.value, fields: Object.assign({}, got.fields, e.fields || {}) });
  const rot = e.rotation === undefined ? 0 : num(e.rotation, "rotation");
  if (![0, 90, 180, 270].includes(((rot % 360) + 360) % 360)) throw new ToolError("a symbol's rotation is 0, 90, 180 or 270");
  const node = s._.symbolNode(doc, libId, [num(e.x, "x"), num(e.y, "y")], ((rot % 360) + 360) % 360, e.mirror || "");
  const prop = (name: string) => k.kids(node, "property").find((q: any) => k.str(q[1]) === name);
  const unit = e.unit === undefined ? 1 : num(e.unit, "unit"); if (unit !== 1) { const un = k.kid(node, "unit"); if (un) un[1] = unit; }
  const refP = prop("Reference"); let ref = typeof e.reference === "string" && e.reference ? e.reference : "";
  if (ref && unit === 1 && findByRef(doc, ref).length) throw new ToolError(`reference ${ref} is already used on this sheet`);
  { const h = hierHere(doc); if (ref && unit === 1 && h && h.refs.has(ref)) throw new ToolError(`reference ${ref} is already used on another sheet of this project; a part is drawn on one sheet (remove it there first to move it)`); }
  if (!ref) { const cur = refP ? k.str(refP[2]) : "U?"; ref = nextRef(doc, /^#/.test(cur) ? cur.replace(/\?$/, "") + "0" : cur.replace(/\?$/, "") || "U", taken); } else taken.add(ref);
  if (refP) refP[2] = ref;
  if (typeof e.value === "string" && e.value) { const v = prop("Value"); if (v) v[2] = e.value; }
  for (const [name, value] of Object.entries(e.fields || {})) {
    const p = prop(name);
    if (p) p[2] = String(value);
    else { const [x, y] = k.atOf(node); const np = ["property", name, String(value), ["at", r4(x), r4(y), 0], ["hide", "yes"], ["effects", ["font", ["size", 1.27, 1.27]]]]; const at = node.findIndex((c: any) => Array.isArray(c) && (c[0] === "pin" || c[0] === "instances")); if (at >= 0) node.splice(at, 0, np); else node.push(np); }
  }
  // where it sits in the hierarchy, as KiCad writes it: without (instances …) desktop KiCad annotates the symbol
  // afresh and its schematic parity check no longer finds the pins of the board's footprints
  const home = instanceHome(doc);
  if (home) { const old = node.findIndex((c: any) => Array.isArray(c) && c[0] === "instances"); if (old >= 0) node.splice(old, 1);
    node.push(["instances", ["project", home.project, ["path", home.path, ["reference", ref], ["unit", unit]]]]); }
  // SCH_DRAWING_TOOLS::PlaceSymbol autoplaces the fields of every symbol it places (m_AutoplaceFields.enable): the
  // library's positions are drawn for unit A, so another unit (or a turned symbol) would keep text far from its body
  let out = node;
  if (s._.autoplaceNode) { try { const placed = s._.autoplaceNode(doc, { node, id: "__new", kind: "symbol" }, { manual: false, compactPower: true }); if (placed) out = placed; } catch { /* keep the library's positions */ } }
  // a power symbol turned on its side reads best with its name on its own row, beyond its tip,
  // where it cannot land on the label of the pin above or below
  const turn = ((rot % 360) + 360) % 360;
  if ((turn === 90 || turn === 270) && s._.isPowerSymbol(doc, libId) && s._.bodyBox && k.symbolTransform) {
    try {
      const box = s._.bodyBox(doc, { node: out, id: "__new", kind: "symbol" }); const [x, y] = k.atOf(out); const T = k.symbolTransform(turn, e.mirror || "");
      const left = (box[0] + box[2]) / 2 < x, v = k.kids(out, "property").find((q: any) => k.str(q[1]) === "Value");
      const fixed = v && k.kid(v, "do_not_autoplace");
      if (v && (!fixed || k.str(fixed[1]) === "no")) {
        const at = k.kid(v, "at"); if (at) { at[1] = r4(left ? box[0] - 0.635 : box[2] + 0.635); at[2] = r4(y); }
        const flip = (T[1] !== 0 ? T[1] : T[0]) < 0, hj = left ? "right" : "left", stored = flip ? (hj === "left" ? "right" : "left") : hj;
        let ef = k.kid(v, "effects"); if (!ef) { ef = ["effects", ["font", ["size", 1.27, 1.27]]]; v.push(ef); }
        const j = ef.findIndex((c: any) => Array.isArray(c) && c[0] === "justify"); if (j >= 0) ef.splice(j, 1); ef.push(["justify", stored]);
      }
    } catch { /* keep the autoplaced position */ }
  }
  // Initial two-pin placement. Once the whole batch is known, arrangeNewItems checks for a free
  // row along the wire and a clear side for upright parts.
  if (!s._.isPowerSymbol(doc, libId) && s._.bodyBox && s._.symbolPins && k.symbolTransform) {
    try {
      const probe = { node: out, id: "__new", kind: "symbol" }; const pins = s._.symbolPins(doc, probe).filter((p: any) => !p.hidden);
      if (pins.length === 2) {
        const box = s._.bodyBox(doc, probe); const [x, y] = k.atOf(out); const T = k.symbolTransform(turn, e.mirror || "");
        const lying = Math.abs(pins[0].y - pins[1].y) < 0.01, standing = Math.abs(pins[0].x - pins[1].x) < 0.01;
        const put = (name: string, px: number, py: number, hj: "left" | "center") => {
          const f = k.kids(out, "property").find((q: any) => k.str(q[1]) === name); if (!f) return;
          const fixed = k.kid(f, "do_not_autoplace"); if (fixed && k.str(fixed[1]) !== "no") return;
          const at = k.kid(f, "at"); if (!at) return; at[1] = r4(px); at[2] = r4(py); at[3] = turn === 90 || turn === 270 ? 90 : 0;   // a field turns with its symbol; this keeps it upright
          let ef = k.kid(f, "effects"); if (!ef) { ef = ["effects", ["font", ["size", 1.27, 1.27]]]; f.push(ef); }
          const j = ef.findIndex((c: any) => Array.isArray(c) && c[0] === "justify"); if (j >= 0) ef.splice(j, 1);
          if (hj === "left") { const flip = (T[1] !== 0 ? T[1] : T[0]) < 0; ef.push(["justify", flip ? "right" : "left"]); }
        };
        const gap = 0.4, half = 0.635;   // clear of the body by 0.4 mm; half the 1.27 mm text height
        if (lying) { put("Reference", x, box[1] - gap - half, "center"); put("Value", x, box[3] + gap + half, "center"); }
        else if (standing) { put("Reference", box[2] + 0.635, y - 0.9, "left"); put("Value", box[2] + 0.635, y + 0.9, "left"); }
      }
    } catch { /* keep what the library or the autoplacer gave */ }
  }
  return { change: added(doc, out), ref, node: out };
}

function points(e: Edit): number[][] {
  const pts = e.points;
  if (!Array.isArray(pts) || pts.length < 2 || pts.some((p: any) => !Array.isArray(p) || p.length !== 2 || p.some((v: any) => typeof v !== "number" || !isFinite(v)))) throw new ToolError("points must be a list of at least two [x, y] pairs");
  return pts;
}

function boardNet(doc: any, name: string): any {
  // a net of a sheet's local label is "/NAME" on the board: either spelling finds it
  const all = PCB().boardNets(doc); const bare = String(name).replace(/^\//, "");
  let n = all.find((x: any) => x.name === name) || all.find((x: any) => x.name === "/" + bare) || all.find((x: any) => x.name === bare);
  // a local net of a sub-sheet carries the sheet's path ("/Power/EN"): its bare name finds it when only one sheet has it
  if (!n) { const deep = all.filter((x: any) => String(x.name).endsWith("/" + bare)); if (deep.length === 1) n = deep[0]; else if (deep.length > 1) throw new ToolError(`"${name}" is a net of several sheets on the board (${deep.map((x: any) => x.name).join(", ")}); give its full name`); }
  if (!n) throw new ToolError(`there is no net "${name}" on the board`);
  return n;
}

// ---------------------------------------------------------------- schematic to board

interface SyncAdd { ref: string; value: string; fpid: string; x: number; y: number; node: any; padNets: Record<string, string> }
interface SyncUpdate { item: any; node: any; what: string; padNets: Record<string, string> }
interface SyncPlan { adds: SyncAdd[]; updates: SyncUpdate[]; extra: string[]; nets: number; problems: string[]; copper: { item: any; node: any }[]; renamed: Record<string, string> }
const VENDOR_FIELDS: [string, string][] = [["LCSC", "lcsc"], ["Mouser", "mouser"], ["DigiKey", "digikey"]];

/**
 * KiCad's "Update PCB from Schematic", as a plan: every part of the project's sheets that should be
 * on the board and is not gets its footprint, with each pad on its pin's net; a part that is there
 * gets its pad nets and value brought into line.  Nothing is removed.
 */
/** A placed symbol's path as a board footprint records it: the sheet path below the root, then the symbol's uuid. */
function symbolPath(doc: any, node: any): string {
  const k = K(); const u = k.kid(node, "uuid"); if (!u) return "";
  let sheet = "";
  for (const inst of k.kids(node, "instances")) for (const pr of k.kids(inst, "project")) for (const pa of k.kids(pr, "path")) { sheet = k.str(pa[1]); break; }
  const below = sheet.split("/").filter(Boolean).slice(1);   // drop the root sheet's uuid
  return "/" + [...below, k.str(u[1])].join("/");
}

async function planSync(board: any, e: Edit): Promise<SyncPlan> {
  const k = K(); const P = PCB(); const s = SCH(); if (!s) throw new ToolError("The schematic tools are not loaded.");
  const sheets = projectDocs().filter((d) => d.docType === "kicad_sch" && (!e.schematic || d.path === e.schematic || d.path.endsWith("/" + e.schematic)));
  if (!sheets.length) throw new ToolError(e.schematic ? `there is no schematic ${e.schematic} in this project` : "this project has no schematic");
  const parts = new Map<string, { ref: string; value: string; fpid: string; fields: Record<string, string>; pins: Map<string, string>; path: string; sheetfile: string; sheetname?: string }>(); const netNames = new Set<string>(); const lone = new Set<string>();   // lone: a pin on its own keeps KiCad's unconnected-(…) net on its pad, but is not counted as a net to route
  const problems: string[] = [];
  // A project with sub-sheets is read as one hierarchy (the editor's own netlist, canvas/pcb-netlist.ts): sheet pins
  // join their hierarchical labels, a sub-sheet's local nets carry its path, and each part is tied to its symbol by
  // the path of sheets above it.  A named single file, or a project of flat files, is read file by file as before.
  let hier = false;
  if (!e.schematic && sheets.length > 1) {
    const all = await loadSheets();
    if (isHierarchy(all)) {
      hier = true; const nl = projectNetlist(all);
      for (const w of (nl.warnings || []) as string[]) if (problems.length < 8) problems.push(w);
      for (const c of nl.components as any[]) {
        if (!c.ref || /^#/.test(c.ref) || c.excludeFromBoard) continue;
        if (parts.has(c.ref)) { problems.push(`reference ${c.ref} is used by two parts; annotate the schematic so each part has its own`); continue; }
        const fields: Record<string, string> = Object.assign({}, c.fields, { Reference: c.ref, Value: c.value || "", Footprint: c.footprint || "" });
        const pins = new Map<string, string>(); for (const [pad, pn] of c.pins as Map<string, { net: string }>) if (pn && pn.net) pins.set(String(pad), pn.net);
        parts.set(c.ref, { ref: c.ref, value: c.value || "", fpid: c.footprint || "", fields, pins, path: (c.paths && c.paths[0]) || "", sheetfile: c.sheetFile || "", sheetname: c.sheetName || "/" });
      }
      for (const [name, pins] of nl.nets as Map<string, unknown[]>) { if (/^unconnected-\(/.test(name)) lone.add(name); else if (pins.length) netNames.add(name); }
    }
  }
  for (const sh of hier ? [] : sheets) {
    const { doc } = await resolveDoc(sh.path);
    const multi = sheets.length > 1; const nets = schNets(doc);
    const local = (n: { board: string }) => n.board;   // as desktop KiCad names it, so its schematic parity check agrees; unnamed nets are named from a pin, unique across sheets
    const pinNet = new Map<string, string>();
    for (const n of nets) { if (n.pins.length < 1) continue; const name = local(n); for (const p of n.pins) pinNet.set(`${p.ref}\u0000${p.number}`, name); if (n.pins.length > 1 || n.named) netNames.add(name); else if (n.pins.length === 1) lone.add(name); }
    for (const it of doc.items.values() as Iterable<any>) {
      if (it.kind !== "symbol" || !it.ref || /^#/.test(it.ref)) continue;
      const ob = k.kid(it.node, "on_board"); if (ob && k.str(ob[1]) === "no") continue;
      const f = fieldsOf(it.node); let part = parts.get(it.ref);
      if (!part) { part = { ref: it.ref, value: f.Value || "", fpid: f.Footprint || "", fields: f, pins: new Map(), path: symbolPath(doc, it.node), sheetfile: sh.path.split("/").pop() || sh.path }; parts.set(it.ref, part); }
      for (const p of s._.symbolPins(doc, it)) { const net = pinNet.get(`${it.ref}\u0000${p.number}`); if (net && (netNames.has(net) || lone.has(net))) part.pins.set(String(p.number), net); }
    }
  }
  if (/\?$/.test(Array.from(parts.keys()).join(" ")) || Array.from(parts.keys()).some((r) => /\?$/.test(r))) problems.push("some symbols are not annotated (their reference ends in ?); annotate the schematic first");

  // nets as this board writes them: by name where the board already does, else code and name with new codes after the highest in use
  const style = P.netStyle(board); const codes = new Map<string, number>(); let top = 0;
  for (const n of P.boardNets(board)) { if (n.code > 0) { codes.set(n.name, n.code); top = Math.max(top, n.code); } }
  const netOf = (name: string) => { if (style === "name") return ["net", name]; let c = codes.get(name); if (!c) { c = ++top; codes.set(name, c); } return ["net", c, name]; };

  const onBoard = new Map<string, any>(); for (const it of board.items.values() as Iterable<any>) if (it.kind === "footprint" && it.ref) onBoard.set(it.ref, it);
  const adds: SyncAdd[] = [], updates: SyncUpdate[] = [];
  const moved = new Map<string, Set<string>>();      // each net the board's pads are on now -> the nets the schematic puts those pads on
  const placements: Record<string, any> = e.placements && typeof e.placements === "object" ? e.placements : {};
  // park new parts in rows to the right of what is there (or from a sensible origin on an empty board)
  const bb = board.bbox && isFinite(board.bbox[0]) && board.items.size ? board.bbox : null;
  const x0 = bb ? bb[2] + 10 : 100, y0 = bb ? bb[1] : 60; let cx = x0, cy = y0, rowH = 0;
  const refs = Array.from(parts.keys()).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  for (const ref of refs) {
    const part = parts.get(ref)!; const have = onBoard.get(ref);
    const haveId = have ? String(have.node[1] || "") : "";
    if (have && e.replace_footprints === true && part.fpid && haveId !== part.fpid) {
      // Change Footprint (replace_footprints): BOARD::ExchangeFootprint puts the library's footprint where this one is
      // (place, turn, side, lock, uuid, fields), then the pads take the schematic's nets by number
      try {
        const given = e.footprints && typeof e.footprints === "object" ? e.footprints[part.fpid] : undefined;
        const sexpr = typeof given === "string" && given ? given : await kicadFootprint(part.fpid);
        const padNets: Record<string, string> = {};
        const fresh = footprintNode(part.fpid, sexpr, ref, part.value, {}, (pad) => { const n = part.pins.get(pad); if (!n) return null; padNets[pad] = n; return netOf(n); });
        const ex = P.exchange.exchangeFootprint(have.node, fresh);
        const node = ex.node;
        for (const pad of k.kids(node, "pad")) {
          const i = pad.findIndex((q: any) => Array.isArray(q) && q[0] === "net"); if (i >= 0) pad.splice(i, 1);
          const want = part.pins.get(k.str(pad[1])); if (want) pad.push(netOf(want));
        }
        updates.push({ item: have, node, what: `footprint ${haveId} → ${part.fpid}`, padNets });
      } catch (err) { problems.push(`${ref}: ${err instanceof Error ? err.message : String(err)}`); }
      continue;
    }
    if (have) {
      const node = k.cloneNode(have.node); const what: string[] = []; const padNets: Record<string, string> = {};
      for (const pad of k.kids(node, "pad")) {
        const num = k.str(pad[1]); const want = part.pins.get(num) || ""; const cur = P.netOf(pad).name || ""; if (want) padNets[num] = want;
        if (cur) { let to = moved.get(cur); if (!to) moved.set(cur, to = new Set()); to.add(want); }
        if (want === cur) continue;
        const i = pad.findIndex((q: any) => Array.isArray(q) && q[0] === "net"); if (i >= 0) pad.splice(i, 1); if (want) pad.push(netOf(want));
        what.push(`pad ${num} ${cur || "no net"} → ${want || "no net"}`);
      }
      const vp = k.kids(node, "property").find((q: any) => k.str(q[1]) === "Value"); if (vp && part.value && k.str(vp[2]) !== part.value) { what.push(`value ${k.str(vp[2])} → ${part.value}`); vp[2] = part.value; }
      // a part that moved to another sheet keeps its footprint, place and routing: only its tie to the symbol follows
      if (hier && part.path) {
        const tie: [string, string][] = [["path", part.path], ["sheetname", part.sheetname || "/"], ["sheetfile", part.sheetfile]]; let moved2 = false;
        for (const [key, val] of tie) { const cur = k.kid(node, key); if (cur) { if (k.str(cur[1]) !== val) { cur[1] = val; moved2 = true; } } else if (key === "path") { const at = node.findIndex((c: any) => Array.isArray(c) && (c[0] === "attr" || c[0] === "fp_line" || c[0] === "fp_text" || c[0] === "pad")); if (at >= 0) node.splice(at, 0, tie.map((t) => [t[0], t[1]])[0]); else node.push([key, val]); moved2 = true; } }
        if (moved2) what.push(`now on sheet ${part.sheetname || "/"}`);
      }
      if (what.length) updates.push({ item: have, node, what: what.slice(0, 4).join(", ") + (what.length > 4 ? ` and ${what.length - 4} more` : ""), padNets });
      continue;
    }
    try {
      let fpid = part.fpid, sexpr = "";
      const vend = VENDOR_FIELDS.find(([f]) => part.fields[f]);
      const given = e.footprints && typeof e.footprints === "object" ? e.footprints[fpid] : undefined;   // footprint text that comes with the edit (the harness's generated parts)
      if (typeof given === "string" && given) sexpr = given;
      else if (fpid) { try { sexpr = await kicadFootprint(fpid); } catch (err) { if (!vend) throw err; } }
      if (!sexpr && vend) { const vp = await vendorPart(vend[1], part.fields[vend[0]]); const fp = vp.cad && vp.cad.footprint; if (fp) { sexpr = fp.sexpr; fpid = fpid || fp.fpid; } }
      if (!sexpr) throw new ToolError(fpid ? `footprint ${fpid} was not found` : "no Footprint field");
      const extra: Record<string, string> = {}; for (const [name, v] of Object.entries(part.fields)) if (!["Reference", "Value", "Footprint"].includes(name) && !name.startsWith("ki_") && v && v !== "~") extra[name] = v;
      const padNets: Record<string, string> = {};
      const node = footprintNode(fpid, sexpr, ref, part.value, extra, (pad) => { const n = part.pins.get(pad); if (!n) return null; padNets[pad] = n; return netOf(n); });
      // its extent, to park it without overlapping its neighbours
      const probe = k.parseDoc('(kicad_pcb (version 20241229) (generator "pcbnew"))', "kicad_pcb"); const pit = k.addItem(probe, k.cloneNode(node)); const b = pit.bbox || [-2, -2, 2, 2];
      const pl = placements[ref]; let x: number, y: number;
      if (pl && typeof pl.x === "number" && typeof pl.y === "number") {
        x = pl.x; y = pl.y; if (pl.side === "back") P.flipNode(node, 0, board);
        if (typeof pl.rotation === "number" && pl.rotation) P.rotateNode(node, 0, 0, pl.rotation);
      } else {
        const w = b[2] - b[0], h = b[3] - b[1];
        if (cx > x0 && cx + w > x0 + 90) { cx = x0; cy += rowH + 2; rowH = 0; }
        x = r4(cx - b[0]); y = r4(cy - b[1]); cx += w + 2; rowH = Math.max(rowH, h);
      }
      // tie the footprint to its symbol the way KiCad does, by the symbol's uuid path, so update and parity match on it
      if (part.path) { const at = node.findIndex((c: any) => Array.isArray(c) && (c[0] === "attr" || c[0] === "fp_line" || c[0] === "fp_text" || c[0] === "pad"));
        const tie = [["path", part.path], ["sheetname", part.sheetname || "/"], ["sheetfile", part.sheetfile]]; if (at >= 0) node.splice(at, 0, ...tie); else node.push(...tie); }
      P.translateNode(node, x, y);
      adds.push({ ref, value: part.value, fpid, x, y, node, padNets });
    } catch (err) { problems.push(`${ref}: ${err instanceof Error ? err.message : String(err)}`); }
  }
  const extra = Array.from(onBoard.keys()).filter((r) => !parts.has(r)).sort();
  // A net whose pads all went to one other name was renamed on the sheet (a label became global, a wired net lost its
  // label, a sheet was redrawn): its tracks, vias and zones take the new name too, so a routed board stays routed.
  const renamed: Record<string, string> = {}; const copper: { item: any; node: any }[] = [];
  for (const [cur, to] of moved) { const [only] = Array.from(to); if (to.size === 1 && only && only !== cur) renamed[cur] = only; }
  if (Object.keys(renamed).length) for (const it of board.items.values() as Iterable<any>) {
    if (it.kind !== "segment" && it.kind !== "arc" && it.kind !== "via" && it.kind !== "zone") continue;
    // a track or via in a board kept before 20251028 says only (net N): its name is the board's (net N "name")
    const nr = P.netOf(it.node), to = renamed[nr.name || (nr.code > 0 ? String((board.nets as Map<number, string>).get(nr.code) || "") : "")]; if (!to) continue;
    const node = k.cloneNode(it.node); const ref = netOf(to);
    for (const c of node) {
      if (!Array.isArray(c)) continue;
      if (c[0] === "net") { if (typeof c[1] === "number") { c[1] = ref.length === 3 ? ref[1] : c[1]; if (c.length > 2) c[2] = to; } else c[1] = to; }
      else if (c[0] === "net_name") c[1] = to;
    }
    copper.push({ item: it, node });
  }
  return { adds, updates, extra, nets: netNames.size, problems, copper, renamed };
}

/** Turn the model's edits into changes plus a line of plain words for each.  Throws ToolError naming the edit at fault. */
export async function buildProposal(input: { title?: string; rationale?: string; edits?: Edit[] }): Promise<Proposal> {
  // a run the person cancelled (cancel_run) lays nothing more down: a script's later edits are refused
  { const ed = ED(); if (ed && typeof ed.runControl === "function" && ed.runControl() === 2) throw coded("CANCELLED", "this run was cancelled; no further changes are made"); }
  // every edit's fields are checked before any of them computes
  if (Array.isArray(input.edits)) input.edits.forEach((e, i) => checkOpFields(e, i, input.edits!.length));
  await fetchSources(input.edits);
  return build(input);
}

/** What KiCad's netlist updater answered for an `update_from_schematic` edit with engine "kicad". */
interface KicadSyncPlan { changes: any[]; report: { severity: string; text: string }[]; errors: number; warnings: number; newFootprints: number; error?: string }
/**
 * `update_from_schematic` with engine "kicad": Tools > Update PCB from Schematic as the desktop runs it.  KiCad's
 * netlist exporter writes the schematic's netlist, KiCad's updater (BOARD_NETLIST_UPDATER) applies it to the board,
 * and the changes come back for the proposal.  The footprints the netlist names that the board does not hold go
 * to the engine as a footprint library.  Undefined when there is no engine here.
 */
async function planKicadSync(board: any, e: Edit): Promise<KicadSyncPlan | undefined> {
  const ed = ED(); if (!ed) return undefined;
  const eng = ed.engine && typeof ed.engine.usable === "function" && ed.engine.usable() ? ed.engine : null;
  const netlistOf: (() => Promise<string | null>) | null = typeof ed.engineSchNetlist === "function" ? ed.engineSchNetlist : eng && typeof eng.schNetlist === "function" ? eng.schNetlist : null;
  const update: ((netlist: string, options: Record<string, unknown>, libs: Record<string, string>) => Promise<any | null>) | null =
    typeof ed.engineNetlistPlan === "function" ? ed.engineNetlistPlan : eng && typeof eng.netlistPlan === "function" ? eng.netlistPlan : null;
  if (!netlistOf || !update) return undefined;
  const netlist = await netlistOf(); if (!netlist) return { changes: [], report: [], errors: 0, warnings: 0, newFootprints: 0, error: "KiCad could not write the schematic's netlist (is the schematic annotated and free of errors?)" };
  // the footprints the netlist names: the ones the board has none of are read from the libraries
  const k = K(); const have = new Set<string>();
  for (const it of board.items.values() as Iterable<any>) if (it.kind === "footprint") have.add(k.str(it.node[1]));
  const wanted = new Set<string>(); for (const m of netlist.matchAll(/\(footprint "((?:[^"\\]|\\.)*)"\)/g)) { const id = m[1].replace(/\\(.)/g, "$1"); if (id && (!have.has(id) || e.replace_footprints === true)) wanted.add(id); }
  const libs: Record<string, string> = {}; const nicks = new Set<string>();
  for (const fpid of wanted) {
    const i = fpid.indexOf(":"); if (i <= 0) continue;
    const nick = fpid.slice(0, i), name = fpid.slice(i + 1); if (/[\\/]/.test(nick) || /[\\/]/.test(name)) continue;
    const given = e.footprints && typeof e.footprints === "object" ? e.footprints[fpid] : undefined;
    let sexpr = typeof given === "string" ? given : "";
    if (!sexpr) { try { sexpr = await kicadFootprint(fpid); } catch { sexpr = ""; } }
    if (!sexpr) continue;   // the updater reports the footprint as not found
    libs[`jx-libs/${nick}.pretty/${name}.kicad_mod`] = sexpr; nicks.add(nick);
  }
  if (nicks.size) libs["fp-lib-table"] = "(fp_lib_table\n  (version 7)\n" + [...nicks].sort().map((n) => `  (lib (name ${JSON.stringify(n)})(type "KiCad")(uri ${JSON.stringify("${KIPRJMOD}/jx-libs/" + n + ".pretty")})(options "")(descr ""))\n`).join("") + ")\n";
  const a = await update(netlist, { lookup_by_timestamp: e.relink_by_reference !== true, replace_footprints: e.replace_footprints === true, delete_unused: e.delete_unused === true, override_locks: e.override_locks === true,
    update_fields: e.update_fields !== false, remove_extra_fields: e.remove_extra_fields === true, transfer_groups: e.transfer_groups === true }, libs);
  if (!a) return undefined;
  if (a.busy) return { changes: [], report: [], errors: 0, warnings: 0, newFootprints: 0, error: "a route is in progress on this board; finish or cancel it first" };
  return { changes: a.changes || [], report: a.report || [], errors: a.errors || 0, warnings: a.warnings || 0, newFootprints: a.new_footprints || 0, error: a.ok ? undefined : a.error || "KiCad's updater stopped with errors" };
}

/** What KiCad's router answered for a `route` edit. */
interface KicadRoutePlan { changes: any[]; nets: string[]; mode: string; width?: number; finished: boolean; note?: string; error?: string; blocked?: RouteBlockers }
/** Why a route stopped short: how far its copper got and, per leg still to go, what stands in the way and where a via fits. */
interface RouteBlockers { reached?: number[]; next_point?: number; legs: any[] }
const ROUTER_MODES: Record<string, number> = { highlight: 0, shove: 1, walkaround: 2 };   // PNS::PNS_MODE: RM_MarkObstacles, RM_Shove, RM_Walkaround
/**
 * A `route` edit run on KiCad's interactive router: {points: [[x, y] …], layer?, layers?, router_mode?, width?, diff_pair?}.
 * The MCP host runs the engine on the board's text (engine/node.ts); the page runs its own engine when it is
 * switched on and puts its board back afterwards (engine/bridge.ts engineRoutePlan).  Undefined when neither has one.
 */
async function planKicadRoute(doc: any, e: Edit): Promise<KicadRoutePlan | undefined> {
  const ed = ED(); if (!ed) return undefined;
  const run: ((commands: Record<string, unknown>[]) => Promise<{ answers: any[]; changes: any[] } | null>) | null =
    typeof ed.engineRoutePlan === "function" ? ed.engineRoutePlan : ed.engine && typeof ed.engine.usable === "function" && ed.engine.usable() && typeof ed.engine.routePlan === "function" ? ed.engine.routePlan : null;
  if (!run) return undefined;
  const pts: any[] = Array.isArray(e.points) ? e.points : [];
  if (pts.length < 2 || pts.some((p) => !Array.isArray(p) || !isFinite(Number(p[0])) || !isFinite(Number(p[1])))) return { changes: [], nets: [], mode: "", finished: false, error: "route: points is [[x, y], [x, y], …] in mm, two or more: the start (on a pad, via or track of the net), the corners to pass, the end" };
  const mode = typeof e.router_mode === "string" ? e.router_mode : "walkaround";
  if (!(mode in ROUTER_MODES)) return { changes: [], nets: [], mode, finished: false, error: "route: router_mode is walkaround, shove or highlight" };
  const copper: string[] = (doc.copper && doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"]);
  const layers: (string | null)[] = Array.isArray(e.layers) ? e.layers.map((l: any) => (typeof l === "string" ? l : null)) : [];
  const first = typeof e.layer === "string" ? e.layer : layers[0] || copper[0];
  for (const l of [first, ...layers]) if (l && !copper.includes(l)) return { changes: [], nets: [], mode, finished: false, error: `route: ${l} is not a copper layer of this board (${copper.join(", ")})` };
  const nm = (v: unknown) => Math.round(Number(v) * 1e6);
  // a point whose layer differs from the one before carries the layer the track goes on to: a via there
  let cur = first; const points = pts.map((p, i) => { const next = i > 0 && i < pts.length - 1 && layers[i] && layers[i] !== cur ? layers[i] : null; if (next) cur = next; return next ? [nm(p[0]), nm(p[1]), next] : [nm(p[0]), nm(p[1])]; });
  const editor: Record<string, unknown> = { activeLayer: first, layerPair: [copper[0], copper[copper.length - 1]], visibleLayers: copper, grid: { size: [1000, 1000], origin: [0, 0], snap: false }, magneticPads: true, magneticTracks: true };
  if (typeof e.width === "number" && e.width > 0) { editor.useCustomTrackVia = true; editor.customTrackWidth = nm(e.width); editor.useConnectedWidth = false; }
  const cmd = { op: "path", mode: e.diff_pair === true ? "diffpair" : "single", points, noGrid: true, settings: { mode: ROUTER_MODES[mode], free_angle_mode: false }, editor };
  const r = await run([cmd]); if (!r) return undefined;
  const a = r.answers[r.answers.length - 1] || {};
  if (!r.changes.length && a.error) return { changes: [], nets: [], mode, finished: false, error: `KiCad's router: ${a.error}` };
  // the nets come from the tracks laid; the change's own net name is what the engine wrote
  const nets = Array.from(new Set(r.changes.map((c: any) => c.netName).filter(Boolean))) as string[];
  return { changes: r.changes, nets, mode, finished: !!a.finished, note: a.error, width: typeof e.width === "number" ? e.width : undefined };
}

/**
 * A `route` edit that stopped short or laid nothing: probe the legs still to go with the Route Planner's prober
 * (kind route_plan, probes_only; autoroute/ar_router_planner.cpp) so the answer says what is in the way and where a
 * via fits, instead of only that the router stopped.  From the end of the copper laid nearest the last point.
 */
async function routeBlockers(doc: any, e: Edit, plan: KicadRoutePlan): Promise<RouteBlockers | undefined> {
  const ed = ED(); if (!ed) return undefined;
  const run: ((r: Record<string, unknown>) => Promise<Record<string, unknown> | null>) | null =
    typeof ed.engineAnalysis === "function" ? ed.engineAnalysis : ed.engine && typeof ed.engine.hasAnalysis === "function" && ed.engine.hasAnalysis("route_plan") && typeof ed.engine.analysis === "function" ? ed.engine.analysis : null;
  if (!run) return undefined;
  const pts: number[][] = (e.points as any[]).map((p) => [Number(p[0]), Number(p[1])]);
  const layers: (string | null)[] = Array.isArray(e.layers) ? e.layers.map((l: any) => (typeof l === "string" ? l : null)) : [];
  const copper: string[] = doc.copper && doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"];
  let cur = typeof e.layer === "string" ? e.layer : layers[0] || copper[0];
  const legLayer: string[] = []; for (let i = 0; i < pts.length - 1; i++) { if (i > 0 && layers[i]) cur = layers[i] as string; legLayer.push(cur); }
  // the end of the laid track nearest the last point, and the waypoint after it
  const ends: number[][] = [];
  for (const c of plan.changes) { const sx = typeof c.sexpr === "string" ? c.sexpr : typeof c.itemSexpr === "string" ? c.itemSexpr : ""; if (c.kind !== "ADDED" || !sx) continue;
    for (const m of sx.matchAll(/\((?:start|end|at) ([-\d.]+) ([-\d.]+)/g)) ends.push([Number(m[1]), Number(m[2])]); }
  const last = pts[pts.length - 1]; const d = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const reached = ends.length ? ends.reduce((a, b) => (d(b, last) < d(a, last) ? b : a)) : undefined;
  // the leg the copper got to: the first waypoint not yet closer to the end than what was laid
  let next = 1; if (reached) { const left = d(reached, last); let along = 0; for (let i = pts.length - 2; i >= 0; i--) { along += d(pts[i], pts[i + 1]); if (along >= left - 1e-6) { next = i + 1; break; } } }
  const probes: Record<string, unknown>[] = [];
  const net = plan.nets[0];
  for (let i = next; i < pts.length && probes.length < 8; i++) {
    const from = i === next && reached ? reached : pts[i - 1];
    if (d(from, pts[i]) < 1e-3) continue;
    probes.push({ from, to: pts[i], layer: legLayer[i - 1], net });
  }
  if (!probes.length) return reached ? { reached, next_point: next, legs: [] } : undefined;
  const a: any = await run({ kind: "route_plan", probes_only: true, probes });
  if (!a || a.error || !Array.isArray(a.probes)) return reached ? { reached, next_point: next, legs: [] } : undefined;
  return { reached: reached ? reached.map((v) => Math.round(v * 1e4) / 1e4) : undefined, next_point: next,
    legs: a.probes.map((p: any) => ({ from: p.from, to: p.to, net: p.net, layer: p.blocked && p.blocked[0] ? p.blocked[0].layer : p.clear_on && p.clear_on[0], clear: !p.blocked, blocked_by: p.blocked && p.blocked[0] ? p.blocked[0].blocked_by : undefined, via_sites: p.via_sites, error: p.error })) };
}

/** KiCad's router session on the engine, for the edits below (the MCP host's or the page's, as planKicadRoute). */
function kicadRouter(): ((commands: Record<string, unknown>[]) => Promise<{ answers: any[]; changes: any[] } | null>) | null {
  const ed = ED(); if (!ed) return null;
  return typeof ed.engineRoutePlan === "function" ? ed.engineRoutePlan : ed.engine && typeof ed.engine.usable === "function" && ed.engine.usable() && typeof ed.engine.routePlan === "function" ? ed.engine.routePlan : null;
}
/** engine: "ts" on an autoroute or auto_place edit (or JX_AUTOROUTE=ts in the process) keeps the TypeScript twin, to compare the two. */
const twinAsked = (e: Edit): boolean => { if (e.engine !== undefined && e.engine !== "ts" && e.engine !== "core") throw coded("INVALID_PARAM", `${e.op}: engine is "core" (the shared C++ engine, the default) or "ts"`, "engine");
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process; return e.engine === "ts" || (e.engine !== "core" && !!env && !!env.env && env.env.JX_AUTOROUTE === "ts"); };
/** The fields each long-running op reads.  Any other field of such an edit is refused by name before anything runs:
 *  a misspelt option that is quietly ignored gives a run that looks right and is not the one asked for. */
const OP_FIELDS: Record<string, string[]> = {
  optimize_symbol: ["ref", "id"],
  autoroute: ["nets", "net_options", "order", "keepouts", "groups", "separate", "fence", "plan", "view", "pair_escape", "max_uncoupled", "layers", "allow_vias", "zones", "time_s", "max_vias",
    "planes", "critical_first", "fanout_lanes", "escapes", "ripup", "via_cost", "explain", "precheck", "early_stop", "retry_open", "pours", "engine"],
  auto_place: ["parts", "outline", "spacing", "fit", "max_fill", "candidates", "engine"],
};
/** A failure with a stable code in front (INVALID_PARAM, CANCELLED, ...): the MCP server turns it into the error envelope. */
export function coded(code: string, message: string, field?: string): ToolError { return new ToolError(`${code}${field ? ` [${field}]` : ""}: ${message}`); }
function checkOpFields(e: Edit, i: number, n: number): void {
  const known = e && typeof e === "object" && typeof e.op === "string" ? OP_FIELDS[e.op] : undefined; if (!known) return;
  const norm = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const key of Object.keys(e)) {
    if (key === "op" || key.startsWith("__") || known.includes(key)) continue;
    // the nearest known name: the same letters, one inside the other, or two slips of the keyboard away
    const dist = (x: string, y: string): number => { let row = Array.from({ length: y.length + 1 }, (_, j) => j);
      for (let a = 1; a <= x.length; a++) { const next = [a]; for (let b = 1; b <= y.length; b++) next[b] = Math.min(row[b] + 1, next[b - 1] + 1, row[b - 1] + (x[a - 1] === y[b - 1] ? 0 : 1)); row = next; }
      return row[y.length]; };
    const near = known.find((f) => norm(f) === norm(key)) || known.find((f) => norm(f).startsWith(norm(key)) || norm(key).startsWith(norm(f))) || known.find((f) => dist(norm(f), norm(key)) <= 2);
    throw coded("INVALID_PARAM", `${n > 1 ? `edit ${i + 1}: ` : ""}${e.op} has no field "${key}"${near ? `; did you mean "${near}"?` : "."} Its fields: ${known.join(", ")}.`, key);
  }
}
/** An autoroute edit as the router's options (the board's own net names), with what the edit asked to look at. */
function routeRequest(doc: any, e: Edit, R: any): { nets: string[] | null; view: any; ropts: Record<string, any> } {
  if (e.nets !== undefined && (!Array.isArray(e.nets) || !e.nets.length)) throw new ToolError("nets must be a non-empty list of net names, or left out for every unrouted net");
  const nets: string[] | null = e.nets ? e.nets.map((n: unknown) => boardNet(doc, text(n, "net")).name) : null;
  const netOpts: Record<string, any> = {};
  for (const [name, o] of Object.entries((e.net_options && typeof e.net_options === "object" ? e.net_options : {}) as Record<string, any>)) {
    const net = boardNet(doc, name).name; if (!o || typeof o !== "object") continue;
    netOpts[net] = { layers: Array.isArray(o.layers) && o.layers.length ? o.layers : undefined, width: typeof o.width === "number" ? o.width : undefined, allowVias: typeof o.allow_vias === "boolean" ? o.allow_vias : undefined,
      maxVias: typeof o.max_vias === "number" ? o.max_vias : undefined, avoid: Array.isArray(o.avoid) ? o.avoid : undefined, viaAvoid: Array.isArray(o.via_avoid) ? o.via_avoid : undefined,
      // named: what the schematic's author called a net that carries no label (it is wired inside its block), so its name still says what it carries
      kind: ["analog", "rf", "switching", "fast", "digital", "supply"].includes(o.kind) ? o.kind : typeof o.named === "string" && o.named && R.netKind ? R.netKind(o.named) : undefined, impedance: typeof o.impedance === "number" && o.impedance > 0 ? o.impedance : undefined };
    if (o.kind !== undefined && !netOpts[net].kind) throw new ToolError(`net_options.${name}.kind must be one of analog, rf, switching, fast, digital, supply`);
  }
  const order = Array.isArray(e.order) ? e.order.map((n: unknown) => boardNet(doc, text(n, "net")).name) : undefined;
  const keepouts = Array.isArray(e.keepouts) ? e.keepouts.filter((q: any) => q && Array.isArray(q.box) && q.box.length === 4).map((q: any) => ({ layers: Array.isArray(q.layers) ? q.layers : undefined, box: q.box })) : undefined;
  const num = (v: unknown) => typeof v === "number" && v >= 0 ? v : undefined;
  // clusters: {name: [refs]}; connections inside one cluster are laid before any between clusters
  const groups: Record<string, string[]> | undefined = e.groups && typeof e.groups === "object" && !Array.isArray(e.groups) ? Object.fromEntries(Object.entries(e.groups as Record<string, unknown>).filter(([, v]) => Array.isArray(v)).map(([n, v]) => [n, (v as unknown[]).map(String)])) : undefined;
  const separate = e.separate === false ? false : e.separate && typeof e.separate === "object" ? { quiet: num(e.separate.quiet), noisy: num(e.separate.noisy) } : undefined;
  const fence = e.fence === false ? false : e.fence && typeof e.fence === "object" ? { spacing: num(e.fence.spacing), nets: Array.isArray(e.fence.nets) ? e.fence.nets.map((n: unknown) => boardNet(doc, text(n, "net")).name) : undefined, returnVias: e.fence.return_vias === false ? false : undefined } : undefined;
  // the routing AI's own paths (plan.paths: {net: [[[x, y, layer], ...], ...]}), by the board's net names
  const planPaths = e.plan && typeof e.plan === "object" && e.plan.paths && typeof e.plan.paths === "object" ? Object.fromEntries(Object.entries(e.plan.paths as Record<string, unknown>).filter(([, v]) => Array.isArray(v)).map(([n, v]) => [boardNet(doc, n).name, (v as unknown[]).filter(Array.isArray)])) : undefined;
  // view: look at a part (or a box) instead of routing: its pin rows, the free channels per layer, the open connections and the plan's hot spots
  const view = e.view && typeof e.view === "object" ? { ref: typeof e.view.ref === "string" ? e.view.ref : undefined, box: Array.isArray(e.view.box) && e.view.box.length === 4 ? e.view.box.map(Number) : undefined, depths: Array.isArray(e.view.depths) ? e.view.depths.map(Number).filter((v: number) => isFinite(v) && v >= 0) : undefined, margin: num(e.view.margin) } : undefined;
  const ropts: Record<string, any> = { separate, fence, nets, pairEscape: e.pair_escape === false ? false : undefined, maxUncoupled: typeof e.max_uncoupled === "number" && e.max_uncoupled > 0 ? e.max_uncoupled : undefined, layers: Array.isArray(e.layers) && e.layers.length ? e.layers : null, allowVias: e.allow_vias !== false, zones: e.zones === false ? false : undefined, timeMs: Math.round(1000 * Math.min(900, Math.max(5, typeof e.time_s === "number" ? e.time_s : 20))), order, netOpts, keepouts, groups, groupsFirst: e.groups === false ? false : undefined, maxViasPerConnection: typeof e.max_vias === "number" && e.max_vias >= 0 ? Math.floor(e.max_vias) : undefined, planes: e.planes === true ? true : undefined, criticalFirst: e.critical_first === false ? false : undefined, fanoutLanes: e.fanout_lanes === false ? false : typeof e.fanout_lanes === "number" ? e.fanout_lanes : undefined, escapes: e.escapes === true || e.escapes === false ? e.escapes : typeof e.escapes === "number" && e.escapes >= 0 ? e.escapes : e.escapes && typeof e.escapes === "object" ? { depth: num(e.escapes.depth), spread: num(e.escapes.spread), small: e.escapes.small === true ? true : undefined } : undefined, plan: e.plan === true || e.plan === false ? e.plan : e.plan && typeof e.plan === "object" ? { tile: num(e.plan.tile), iters: num(e.plan.iters), layerCost: num(e.plan.layer_cost), outside: num(e.plan.outside), mask: e.plan.mask === true ? true : undefined, vias: e.plan.vias === true ? true : undefined, open: num(e.plan.open), steer: e.plan.steer === "all" || e.plan.steer === "none" || e.plan.steer === "moved" ? e.plan.steer : undefined, order: e.plan.order === false ? false : undefined, rip: e.plan.rip === false ? false : undefined, paths: planPaths, ring: num(e.plan.ring), strict: e.plan.strict === true ? true : undefined } : undefined, view, ripup: e.ripup === "mincut" || e.ripup === "near" || e.ripup === "ladder" ? e.ripup : undefined, weights: typeof e.via_cost === "number" && e.via_cost >= 0 ? { via: e.via_cost } : undefined, precheck: e.precheck === false ? false : undefined, earlyStop: e.early_stop === false ? false : undefined, retryOpen: e.retry_open === false ? false : undefined };
  // pours: true, or { nets, currents: {net: amps}, temp_rise, min_current, ground, stitch_spacing, stitch } (board engine only)
  if (e.pours !== undefined && e.pours !== false) {
    if (e.pours === true) ropts.pours = true;
    else if (e.pours && typeof e.pours === "object" && !Array.isArray(e.pours)) {
      const q = e.pours as Record<string, any>; const known = ["nets", "currents", "temp_rise", "min_current", "ground", "stitch_spacing", "stitch"];
      for (const k of Object.keys(q)) if (!known.includes(k)) throw coded("INVALID_PARAM", `autoroute: pours has no field "${k}". Its fields: ${known.join(", ")}.`, "pours." + k);
      const currents: Record<string, number> = {};
      if (q.currents !== undefined) { if (!q.currents || typeof q.currents !== "object") throw coded("INVALID_PARAM", "pours.currents must be an object of net name to amps", "pours.currents");
        for (const [n, a] of Object.entries(q.currents as Record<string, unknown>)) { if (typeof a !== "number" || !(a >= 0)) throw coded("INVALID_PARAM", `pours.currents.${n} must be 0 or more (amps)`, "pours.currents"); currents[boardNet(doc, n).name] = a; } }
      ropts.pours = { nets: Array.isArray(q.nets) ? q.nets.map((n: unknown) => boardNet(doc, text(n, "net")).name) : undefined, currents: Object.keys(currents).length ? currents : undefined,
        tempRise: num(q.temp_rise), minCurrent: num(q.min_current), ground: q.ground === false ? false : undefined, stitchSpacing: num(q.stitch_spacing), stitch: q.stitch === false ? false : undefined };
    } else throw coded("INVALID_PARAM", "pours must be true, false or an object", "pours");
    ropts.zones = true;
  }
  return { nets, view, ropts };
}
/**
 * An autoroute edit on the board engine (pcbnew/analysis/autoroute, the router the desktop and the web dialog run), as
 * a job: the MCP host hears its progress and log and can stop or cancel it (get_run, cancel_run).  Undefined when there
 * is no engine here: the TypeScript twin then routes.
 */
async function planEngineRoute(doc: any, e: Edit): Promise<Record<string, any> | undefined> {
  const ed = ED(); if (!ed) return undefined; const R = (window as any).PcbAutoRouter;
  const run: ((r: Record<string, unknown>) => Promise<Record<string, any> | null>) | null = typeof ed.engineAnalysisJob === "function" ? ed.engineAnalysisJob
    : typeof ed.engineAnalysis === "function" ? ed.engineAnalysis : ed.engine && typeof ed.engine.hasAnalysis === "function" && ed.engine.hasAnalysis("autoroute") && typeof ed.engine.analysis === "function" ? ed.engine.analysis : null;
  if (!run) return undefined;
  const { ropts } = routeRequest(doc, e, R);
  const a = await run({ kind: "autoroute", options: ropts });
  if (!a) return undefined;
  if (a.cancelled) throw coded("CANCELLED", "the autoroute was cancelled; nothing was changed");
  if (a.error) { if (a.code === "INVALID_PARAM") throw coded("INVALID_PARAM", String(a.error), String(a.field || "")); return undefined; }
  if (!Array.isArray(a.items)) return undefined;
  const P = PCB(), table = P.netTable(doc); const netObj = (name: string) => (name ? table.byName.get(name) || { code: 0, name } : null);
  a.items = a.items.map((i: any) => ({ netName: i.netName, conn: i.conn, node: i.kind === "via"
    ? P.viaNode(doc, i.x, i.y, i.size, i.drill, netObj(i.netName), i.span && i.span.length ? i.span : null)
    : P.segmentNode(doc, [i.x1, i.y1], [i.x2, i.y2], i.width, i.layer, netObj(i.netName)) }));
  // the pours the engine planned (pours option), as zone nodes to add with the tracks
  a.zoneNodes = Array.isArray(a.zones) ? a.zones.map((z: any) => ({ netName: z.netName, node: P.pourZoneNode(doc, z, netObj(z.netName)) })) : [];
  a.__core = true;
  return a;
}
/** An auto_place edit as the placer's options. */
function placeRequest(doc: any, e: Edit): Record<string, any> {
  const specs = (Array.isArray(e.parts) ? e.parts : []).map((q: any) => { if (!q || typeof q.ref !== "string") throw new ToolError("each entry of parts needs a ref");
    if (!findByRef(doc, q.ref).length) throw new ToolError(`there is no ${q.ref} on the board`);
    return { ref: q.ref, group: q.group, near: q.near, anchor: q.anchor === true ? true : undefined, side: q.side, edge: q.edge, rot: typeof q.rotation === "number" ? q.rotation : undefined,
      fixed: q.fixed && typeof q.fixed.x === "number" && typeof q.fixed.y === "number" ? { x: q.fixed.x, y: q.fixed.y, rot: q.fixed.rotation || 0 } : undefined }; });
  const outline = Array.isArray(e.outline) && e.outline.length === 4 && e.outline.every((v: any) => typeof v === "number") ? e.outline : undefined;
  return { footprints: specs.length ? specs : undefined, outline, spacing: typeof e.spacing === "number" ? e.spacing : undefined, fit: e.fit === true, maxFill: typeof e.max_fill === "number" ? e.max_fill : undefined };
}
/** An auto_place edit on the board engine (pcbnew/analysis/autoplace.cpp), as a job like planEngineRoute.  Undefined without an engine. */
async function planEnginePlace(doc: any, e: Edit): Promise<Record<string, any> | undefined> {
  const ed = ED(); if (!ed) return undefined;
  const run: ((r: Record<string, unknown>) => Promise<Record<string, any> | null>) | null = typeof ed.engineAnalysisJob === "function" ? ed.engineAnalysisJob
    : typeof ed.engineAnalysis === "function" ? ed.engineAnalysis : ed.engine && typeof ed.engine.hasAnalysis === "function" && ed.engine.hasAnalysis("autoplace") && typeof ed.engine.analysis === "function" ? ed.engine.analysis : null;
  if (!run) return undefined;
  const n = typeof e.candidates === "number" && e.candidates > 1 ? e.candidates : 0;
  const a = await run({ kind: "autoplace", ...placeRequest(doc, e), candidates: n || undefined });
  if (!a) return undefined;
  if (a.cancelled) throw coded("CANCELLED", "the placement was cancelled; nothing was changed");
  if (a.error || !(Array.isArray(a.placements) || Array.isArray(a.candidates))) return undefined;
  return a;
}
/**
 * sketch_route / route_bus / sketch_place on the shared C++ core (pcbnew/analysis/sketch_route.cpp, what the web
 * tools and the desktop run): the MCP host asks the engine on the board's text, the page its own engine.  Undefined
 * when neither has one; { error } when the request is not well formed.
 */
const SKETCH_OPS = new Set(["sketch_route", "route_bus", "sketch_place", "active_route", "route_multiple"]);
async function planSketch(doc: any, e: Edit): Promise<Record<string, any> | undefined> {
  const ed = ED(); if (!ed) return undefined;
  const okPt = (p: unknown) => Array.isArray(p) && p.length >= 2 && isFinite(Number(p[0])) && isFinite(Number(p[1]));
  const runOn = (request: Record<string, unknown>) => {
    const run: ((r: Record<string, unknown>) => Promise<Record<string, unknown> | null>) | null =
      typeof ed.engineAnalysis === "function" ? ed.engineAnalysis : ed.engine && typeof ed.engine.hasAnalysis === "function" && ed.engine.hasAnalysis(request.kind) && typeof ed.engine.analysis === "function" ? ed.engine.analysis : null;
    return run ? run(request).then((a) => a || undefined) : Promise.resolve(undefined);
  };
  const copperLayers: string[] = doc.copper && doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"];
  if (e.op === "active_route") {
    // picked connections routed at once, group by group (pcbnew/analysis/active_route.cpp)
    const request: Record<string, unknown> = { kind: "active_route" };
    if (e.nets !== undefined) { if (!Array.isArray(e.nets) || !e.nets.length) return { error: "active_route: nets must be a non-empty list of net names" }; try { request.nets = e.nets.map((n: unknown) => boardNet(doc, String(n)).name); } catch (err) { return { error: `active_route: ${(err as Error).message}` }; } }
    if (e.refs !== undefined) { const refs: string[] = Array.isArray(e.refs) ? e.refs.map(String) : []; if (!refs.length) return { error: "active_route: refs must be a non-empty list of footprint references" }; for (const r of refs) if (!findByRef(doc, r).length) return { error: `active_route: there is no ${r} on the board` }; request.refs = refs; }
    if (e.pads !== undefined) {
      const pads: [string, string][] = [];
      for (const p of Array.isArray(e.pads) ? e.pads : []) { const s = String(p); const i = s.lastIndexOf("."); if (i <= 0 || i === s.length - 1) return { error: `active_route: a pad is written REF.PAD (U1.3), not ${s}` }; if (!findByRef(doc, s.slice(0, i)).length) return { error: `active_route: there is no ${s.slice(0, i)} on the board` }; pads.push([s.slice(0, i), s.slice(i + 1)]); }
      if (!pads.length) return { error: "active_route: pads must be a non-empty list of REF.PAD" }; request.pads = pads;
    }
    if (e.layers !== undefined) { if (!Array.isArray(e.layers) || !e.layers.length) return { error: "active_route: layers must be a non-empty list of copper layers" }; for (const l of e.layers) if (!copperLayers.includes(String(l))) return { error: `active_route: ${l} is not a copper layer of this board` }; request.layers = e.layers.map(String); }
    if (e.path !== undefined) { if (!Array.isArray(e.path) || e.path.length < 2 || !e.path.every(okPt)) return { error: "active_route: path is the guide to follow, [[x, y], ...] in mm, two points or more" }; request.guide = e.path.map((p: any) => [Number(p[0]), Number(p[1])]); }
    if (typeof e.gap === "number") request.gap = e.gap;
    if (typeof e.width === "number") request.width = e.width;
    request.vias = e.allow_vias === true;
    if (typeof e.time_s === "number") request.time_ms = Math.round(1000 * Math.min(300, Math.max(2, e.time_s)));
    return runOn(request);
  }
  if (e.op === "route_multiple") {
    // a group of tracks from the pads along a path, stopping side by side at its end (sketch_route's open ended lanes)
    if (!Array.isArray(e.path) || e.path.length < 1 || !e.path.every(okPt)) return { error: "route_multiple: path is where the group goes from its pads, [[x, y], ...] in mm" };
    if (!Array.isArray(e.nets) || !e.nets.length) return { error: "route_multiple: nets lists the nets to route together" };
    let nets: string[]; try { nets = e.nets.map((n: unknown) => boardNet(doc, String(n)).name); } catch (err) { return { error: `route_multiple: ${(err as Error).message}` }; }
    if (e.layer !== undefined && !copperLayers.includes(e.layer)) return { error: `route_multiple: ${e.layer} is not a copper layer of this board` };
    const request: Record<string, unknown> = { kind: "sketch_route", mode: "auto", nets, path: e.path.map((p: any) => [Number(p[0]), Number(p[1])]), layer: e.layer, gap: typeof e.gap === "number" ? e.gap : undefined, width: typeof e.width === "number" ? e.width : undefined,
      open_end: e.open_end === true ? true : e.open_end === false ? undefined : "auto", vias: e.allow_vias === true, stitch: false, layers: e.allow_vias === true || !e.layer ? undefined : [e.layer],
      time_ms: typeof e.time_s === "number" ? Math.round(1000 * Math.min(300, Math.max(2, e.time_s))) : undefined };
    if (e.from && typeof e.from === "object" && !Array.isArray(e.from)) {
      const from: Record<string, number[][]> = {};
      for (const [n, pts] of Object.entries(e.from as Record<string, unknown>)) { if (!Array.isArray(pts) || !pts.every(okPt)) return { error: "route_multiple: from maps a net to the points it may start at, {net: [[x, y], ...]}" }; let name: string; try { name = boardNet(doc, n).name; } catch (err) { return { error: `route_multiple: ${(err as Error).message}` }; } from[name] = pts.map((p: any) => [Number(p[0]), Number(p[1])]); }
      request.from = from;
    }
    return runOn(request);
  }
  if (!Array.isArray(e.path) || e.path.length < 2 || !e.path.every(okPt)) return { error: `${e.op}: path is the rough line to follow, [[x, y], ...] in mm, two points or more` };
  const path = e.path.map((p: any) => [Number(p[0]), Number(p[1])]);
  let request: Record<string, unknown>;
  if (e.op === "sketch_place") {
    const refs: string[] = Array.isArray(e.refs) ? e.refs.map(String) : [];
    if (!refs.length) return { error: "sketch_place: refs lists the footprints to place" };
    for (const r of refs) if (!findByRef(doc, r).length) return { error: `sketch_place: there is no ${r} on the board` };
    if (e.rotate !== undefined && !["keep", "along", "across"].includes(e.rotate)) return { error: "sketch_place: rotate is keep, along or across" };
    if (e.sort !== undefined && !["path", "ref", "net"].includes(e.sort)) return { error: "sketch_place: sort is path, ref or net" };
    request = { kind: "sketch_place", path, footprints: refs, closed: typeof e.closed === "boolean" ? e.closed : undefined, spacing: typeof e.spacing === "number" ? e.spacing : undefined,
      rotate: e.rotate, angle_step: typeof e.angle_step === "number" ? e.angle_step : undefined, order: e.sort, grid: typeof e.grid === "number" ? e.grid : undefined };
  } else {
    let nets: string[] | undefined;
    if (e.nets !== undefined) { if (!Array.isArray(e.nets) || !e.nets.length) return { error: `${e.op}: nets must be a non-empty list of net names, or left out for the connections whose ends lie at the ends of the path` }; try { nets = e.nets.map((n: unknown) => boardNet(doc, String(n)).name); } catch (err) { return { error: `${e.op}: ${(err as Error).message}` }; } }
    if (e.op === "route_bus" && (!nets || nets.length < 2)) return { error: "route_bus: nets lists the two or more nets of the bus" };
    if (e.layer !== undefined && !(doc.copper && doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"]).includes(e.layer)) return { error: `${e.op}: ${e.layer} is not a copper layer of this board` };
    request = { kind: "sketch_route", path, nets, layer: e.layer, mode: e.op === "route_bus" ? "bus" : "auto", gap: typeof e.gap === "number" ? e.gap : undefined, width: typeof e.width === "number" ? e.width : undefined,
      reach: typeof e.reach === "number" ? e.reach : undefined, vias: e.allow_vias === false ? false : undefined, time_ms: typeof e.time_s === "number" ? Math.round(1000 * Math.min(300, Math.max(2, e.time_s))) : undefined };
  }
  const run: ((r: Record<string, unknown>) => Promise<Record<string, unknown> | null>) | null =
    typeof ed.engineAnalysis === "function" ? ed.engineAnalysis : ed.engine && typeof ed.engine.hasAnalysis === "function" && ed.engine.hasAnalysis(request.kind) && typeof ed.engine.analysis === "function" ? ed.engine.analysis : null;
  if (!run) return undefined;
  const a = await run(request); return a || undefined;
}
/** What KiCad's engine answered for route_selected / tune / teardrops / regenerate. */
interface KicadEnginePlan { changes: any[]; detail: Record<string, unknown>; line: string; error?: string }
const ENGINE_OPS = new Set(["route_selected", "tune", "teardrops", "regenerate", "tune_flight"]);
/**
 * The edits that run one of KiCad's own tools on the engine (PNS_HEADLESS_SESSION, pcbnew/router):
 *   route_selected {refs?: [...], ids?: [...]}            Route > Autoroute Selected: every unrouted end of the parts /
 *                                                          tracks, Attempt Finish on each; what it cannot finish is listed
 *   tune {at: [x, y], to: [x, y], net?, layer? (the track to pick: in a bus stacked over layers the nearest one may be another net's), mode?, target? tolerance?, side?: auto|left|right|as_given, min?, max?, spacing? amplitude?, corner?: round|chamfer, single_sided?}
 *                                                          the length tuner: a pattern on the track at `at`, stretched to `to`;
 *                                                          a stretch that is tuned already has its old pattern replaced
 *                                                          (replace: false refuses instead, as the desktop's tool does)
 *   teardrops {how?: rebuild | remove}                     Edit > Teardrops on the whole board
 *   regenerate {ids?: [...]}                               tuning patterns rebuilt on the copper as it is (all when no ids)
 * Undefined when there is no engine.
 */
async function planKicadEngine(doc: any, e: Edit): Promise<KicadEnginePlan | undefined> {
  const fail = (error: string): KicadEnginePlan => ({ changes: [], detail: {}, line: "", error });
  if (e.op === "tune_flight") {
    // a group of nets brought to one flight time, each with one tuning pattern on its stretch (pcbnew/analysis/hand_tune.cpp)
    const ed = ED(); const analyse: ((r: { kind: string; [k: string]: unknown }) => Promise<any>) | null = !ed ? null : typeof ed.engineAnalysis === "function" ? ed.engineAnalysis
      : ed.engine && typeof ed.engine.hasAnalysis === "function" && ed.engine.hasAnalysis("tune_flight") && typeof ed.engine.analysis === "function" ? ed.engine.analysis : null;
    if (!analyse) return undefined;
    if (!Array.isArray(e.nets) || !e.nets.length) return fail("tune_flight: nets lists the nets to bring to one flight time");
    const req: Record<string, unknown> = { kind: "tune_flight" };
    for (const k of ["nets", "match", "target_ps", "tolerance_ps", "area", "stretches", "from", "to", "measure", "side", "amplitude", "spacing", "corner", "single_sided", "replace", "passes"]) if (e[k] !== undefined) req[k] = e[k];
    const a = await analyse(req as { kind: string }); if (!a) return undefined;
    if (typeof a.error === "string") return fail(a.error);
    const changes: any[] = Array.isArray(a.changes) ? a.changes : []; const rows: any[] = Array.isArray(a.nets) ? a.nets : [];
    const detail = { ok: a.ok, target_ps: a.target_ps, target_from: a.target_from, tolerance_ps: a.tolerance_ps, measured: a.measured, passes: a.passes, patterns: a.patterns, nets: rows };
    if (!changes.length) return a.ok ? { changes: [], detail, line: "", error: `tune_flight: every net is already within ${a.tolerance_ps} ps of ${a.target_ps} ps; nothing to tune` }
      : fail(`tune_flight: no pattern could be laid: ${JSON.stringify(rows.filter((r) => !r.ok).map((r) => ({ net: r.net, error_ps: r.error_ps, note: r.note })))}`);
    const off = rows.filter((r) => !r.ok).length;
    return { changes, detail, line: `Tune ${rows.length} net${rows.length === 1 ? "" : "s"} to ${a.target_ps} ps (${a.measured}): ${a.patterns} pattern${a.patterns === 1 ? "" : "s"}${off ? `, ${off} still off` : ", all within " + a.tolerance_ps + " ps"}` };
  }
  const run = kicadRouter(); if (!run) return undefined;
  const nm = (v: unknown) => Math.round(Number(v) * 1e6);
  const okPt = (p: unknown) => Array.isArray(p) && p.length >= 2 && isFinite(Number(p[0])) && isFinite(Number(p[1]));
  if (e.op === "route_selected") {
    const ids: string[] = [];
    for (const r of Array.isArray(e.refs) ? e.refs : []) { const it = [...doc.items.values()].find((x: any) => x.kind === "footprint" && x.ref === r); if (!it) return fail(`route_selected: no footprint ${r}`); ids.push(it.id); }
    for (const id of Array.isArray(e.ids) ? e.ids : []) { if (!doc.items.has(String(id))) return fail(`route_selected: no item ${id}`); ids.push(String(id)); }
    if (!ids.length) return fail("route_selected: give refs (footprints) or ids (tracks, vias) whose unrouted connections to route");
    const r = await run([{ op: "routeSelected", ids, mode: "auto" }]); if (!r) return undefined;
    const a = r.answers[r.answers.length - 1] || {};
    const failed = Array.isArray(a.failed) ? a.failed.map((f: any) => ({ at: [f.at[0] / 1e6, f.at[1] / 1e6], net: f.net, reason: f.error })) : [];
    return { changes: r.changes, detail: { routed: a.routed || 0, failed }, line: `Autoroute ${ids.length} selected item${ids.length === 1 ? "" : "s"} with KiCad's router: ${a.routed || 0} connection${a.routed === 1 ? "" : "s"} routed${failed.length ? `, ${failed.length} left` : ""}`, error: !r.changes.length && a.error ? `KiCad's router: ${a.error}` : undefined };
  }
  if (e.op === "tune") {
    if (!okPt(e.at) || !okPt(e.to)) return fail("tune: at is a point on the track to tune and to is where the pattern ends, both [x, y] in mm");
    const mode = e.mode === "diff_pair" || e.mode === "diffpair" ? "diffpair" : e.mode === "skew" ? "skew" : "single";
    const meander: Record<string, unknown> = {};
    const tgt = (v: unknown) => (typeof v === "number" && v > 0 ? nm(v) : null);
    const t = tgt(e.target), lo = tgt(e.min), hi = tgt(e.max);
    if (t !== null || lo !== null || hi !== null) {
      const opt = t !== null ? t : Math.round(((lo || 0) + (hi || lo || 0)) / 2);
      // a bare target gets KiCad's own window round it (MEANDER_SETTINGS::DEFAULT_LENGTH_TOLERANCE, 0.1 mm), or
      // `tolerance` mm: with min = max = target a pattern a few nm off read "too short" / "too long" although it was tuned
      const tol = typeof e.tolerance === "number" && e.tolerance >= 0 ? nm(e.tolerance) : nm(0.1);
      const range = { min: lo !== null ? lo : opt - tol, opt, max: hi !== null ? hi : opt + tol };
      if (mode === "skew") meander.targetSkew = range; else meander.targetLength = range;
      meander.overrideCustomRules = true;
    }
    if (typeof e.spacing === "number") meander.spacing = nm(e.spacing);
    if (typeof e.amplitude === "number") meander.maxAmplitude = nm(e.amplitude);
    if (e.corner === "round" || e.corner === "chamfer") meander.cornerStyle = e.corner;
    if (typeof e.single_sided === "boolean") meander.singleSided = e.single_sided;
    const at = { x: nm(e.at[0]), y: nm(e.at[1]) }; let to = { x: nm(e.to[0]), y: nm(e.to[1]) };
    const head = [{ op: "tune", step: "cancel", mode }, { op: "tune", step: "hover", mode, threshold: nm(0.5), ...at, ...(typeof e.net === "string" && e.net ? { net: e.net } : {}), ...(typeof e.layer === "string" && e.layer ? { layer: e.layer } : {}) }, { op: "tune", step: "start", mode, meander, replace: e.replace !== false, ...at, ex: nm(e.to[0]), ey: nm(e.to[1]) }];
    // KiCad lays the meanders on the side of the track the pointer is on; an end given on the track itself leaves the
    // side to chance, and on the side of a neighbour (a pair's other line) nothing fits.  Unless side is given, the
    // tuner is previewed with the end a millimetre to each side and the better side is laid: tuned first, then the
    // length nearest the target.
    const ux = to.x - at.x, uy = to.y - at.y, ul = Math.hypot(ux, uy);
    if (ul > 0 && e.side !== "as_given") {
      const off = (sg: number) => ({ x: Math.round(to.x - (uy / ul) * nm(1) * sg), y: Math.round(to.y + (ux / ul) * nm(1) * sg) });
      const sides = e.side === "left" ? [off(-1)] : e.side === "right" ? [off(1)] : [to, off(1), off(-1)];
      if (sides.length > 1) {
        const goal = t !== null ? t : lo !== null && hi !== null ? (lo + hi) / 2 : null; let best: { p: typeof to; score: number } | null = null;
        for (const p of sides) {
          const pr = await run([...head, { op: "tune", step: "move", mode, ...p }, { op: "tune", step: "cancel", mode }]); if (!pr) return undefined;
          const mv = pr.answers[3] || {}; if (!pr.answers[1] || !pr.answers[1].picked) break;
          const score = (mv.status === "tuned" ? 0 : 1e15) + (goal !== null && typeof mv.length === "number" ? Math.abs(mv.length - goal) : 0);
          if (!best || score < best.score) best = { p, score };
        }
        if (best) to = best.p;
      } else to = sides[0];
    }
    const cmds = [...head, { op: "tune", step: "move", mode, ...to }, { op: "tune", step: "fix", mode, ...to }];
    const r = await run(cmds); if (!r) return undefined;
    const moved = r.answers[3] || {}, a = r.answers[r.answers.length - 1] || {};
    if (!r.answers[1] || !r.answers[1].picked) return fail("tune: no track at that point (within 0.5 mm)");
    // a refused start (a pattern already there and replace: false, nothing to tune) is the reason; the fix after it only
    // says it had no pattern
    if (r.answers[2] && r.answers[2].ok === false && !r.changes.length) return fail(r.answers[2].error || "tune: KiCad's tuner did not start");
    if (!r.changes.length) return fail(a.error || (r.answers[2] && r.answers[2].error) || "tune: KiCad's tuner added nothing");
    const len = typeof moved.length === "number" ? moved.length / 1e6 : null;
    const replaced = !!(r.answers[2] && r.answers[2].replaced);   // the stretch carried a pattern already: it was taken out first
    return { changes: r.changes, detail: { status: moved.status, status_text: moved.statusText, length_mm: len === null ? undefined : +len.toFixed(4), replaced: replaced || undefined, ungrouped: a.ungrouped ? true : undefined },
      line: `Tune a track with KiCad's length tuner (${mode === "diffpair" ? "differential pair" : mode})${moved.statusText ? `: ${moved.statusText}` : ""}` };
  }
  if (e.op === "teardrops") {
    const how = e.how === "remove" ? "remove" : "rebuild";
    const r = await run([{ op: "teardrops", how }]); if (!r) return undefined;
    const added = r.changes.filter((c: any) => c.kind === "ADDED").length, gone = r.changes.filter((c: any) => c.kind === "REMOVED").length;
    if (!r.changes.length) return fail(how === "remove" ? "teardrops: the board has no teardrops" : "teardrops: nothing to change (no pad or via has teardrops switched on, or they are all up to date)");
    return { changes: r.changes, detail: { added, removed: gone }, line: how === "remove" ? `Remove ${gone} teardrop${gone === 1 ? "" : "s"}` : `Rebuild teardrops: ${added} added, ${gone} removed` };
  }
  // regenerate
  const ids = Array.isArray(e.ids) ? e.ids.map(String) : null;
  const r = await run([ids ? { op: "regenerate", ids } : { op: "regenerate", all: true }]); if (!r) return undefined;
  if (!r.changes.length) return fail("regenerate: the tuning patterns already match their copper");
  return { changes: r.changes, detail: { changed: r.changes.length }, line: `Regenerate ${ids ? ids.length : "every"} tuning pattern${ids && ids.length === 1 ? "" : "s"}` };
}

/** What the engine answered for align_centres: moves in mm, and the items it left alone. */
interface AlignCentresPlan { moves: { id: string; dx: number; dy: number; part: string }[]; skipped: { id: string; reason: string }[]; error?: string }
/**
 * Edit > Align Vias and Holes to Part Centres on the shared core (pcbnew/analysis/board_extras.cpp, kind align_centres):
 * {refs?/ids?: the vias and mounting holes, target?: the part whose centre they go to, axis?: both | x | y}.
 * The MCP host runs it on the board's text in this process, the page on its own engine.  Undefined when neither has one.
 */
async function planAlignCentres(doc: any, e: Edit): Promise<AlignCentresPlan | undefined> {
  const ed = ED(); if (!ed) return undefined;
  const run: ((r: { kind: string; [k: string]: unknown }) => Promise<any>) | null = typeof ed.engineAnalysis === "function" ? ed.engineAnalysis
    : ed.engine && typeof ed.engine.hasAnalysis === "function" && ed.engine.hasAnalysis("align_centres") ? ed.engine.analysis : null;
  if (!run) return undefined;
  const fail = (error: string): AlignCentresPlan => ({ moves: [], skipped: [], error });
  const idOf = (n: string): string | null => { if (doc.items.has(n)) return n; const hit = [...doc.items.values()].find((x: any) => x.kind === "footprint" && x.ref === n); return hit ? hit.id : null; };
  const names: string[] = (Array.isArray(e.refs) ? e.refs : e.ref ? [e.ref] : []).map(String).concat((Array.isArray(e.ids) ? e.ids : e.id ? [e.id] : []).map(String));
  if (!names.length) return fail("align_centres: give ids (vias) or refs (mounting holes) to move, and target: the part whose centre they go to");
  const ids: string[] = []; for (const n of names) { const id = idOf(n); if (!id) return fail(`align_centres: no item or footprint ${n}`); ids.push(id); }
  const req: Record<string, unknown> = { kind: "align_centres", ids };
  if (e.target !== undefined) { const t = idOf(String(e.target)); if (!t) return fail(`align_centres: no footprint ${e.target}`); req.target = t; }
  if (e.axis !== undefined) { if (e.axis !== "both" && e.axis !== "x" && e.axis !== "y") return fail("align_centres: axis is both, x or y"); req.axis = e.axis; }
  const a = await run(req as { kind: string }); if (!a) return undefined;
  if (typeof a.error === "string") return fail(a.error);
  return { moves: Array.isArray(a.moves) ? a.moves : [], skipped: Array.isArray(a.skipped) ? a.skipped : [] };
}

/** What an edit needs from a library or a vendor is fetched first, so that building stays one synchronous pass over the document. */
async function fetchSources(edits: Edit[] | undefined): Promise<void> {
  const doc = ED()?.kdoc; if (!doc || !Array.isArray(edits)) return;
  HIER = null;
  if (doc.type === "sch") {
    // the hierarchy the sheet is part of: read once, when an edit needs it (a part's instance path and reference, a new sheet's page)
    const open = openEntry(); const many = projectDocs().filter((d) => d.docType === "kicad_sch").length > 1;
    const needs = edits.some((e) => e && typeof e === "object" && (e.op === "add_sheet" || e.op === "sheet_pins" || (many && (e.op === "add_symbol" || e.op === "place_design_block"))));
    if (open && needs) {
      try { const sheets = await loadSheets(); HIER = { path: open.path, home: homePath(sheets, open.path), refs: otherRefs(sheets, open.path), sheets, pages: [] }; }
      catch { HIER = null; }
    }
    // a new sub-sheet's file is made first (one after the other: two sheets of one call may show the same file)
    for (const e of edits) {
      if (!e || typeof e !== "object" || (e.op !== "add_sheet" && e.op !== "sheet_pins")) continue;
      try {
        const here = HIER ? HIER.sheets.find((s) => s.path === HIER!.path) || null : null;
        if (e.op === "add_sheet") {
          const name = text(e.name, "name"); if (/[\/]/.test(name)) throw new ToolError("a sheet's name cannot hold a slash");
          let file = String(typeof e.file === "string" && e.file.trim() ? e.file : name.toLowerCase().replace(/[^a-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "sheet").trim().replace(/\\/g, "/").replace(/^\/+/, "");
          if (!/\.kicad_sch$/i.test(file)) file += ".kicad_sch";
          const dir = open ? open.path.split("/").slice(0, -1).join("/") : ""; const target = joinPath(dir, file);
          if (open && target === open.path) throw new ToolError("a sheet cannot show its own file");
          const have = projectDocs().find((d) => d.docType === "kicad_sch" && d.path === target);
          if (have) e.__sheet = { file, path: target, created: false };
          else {
            if (!sheetFiles.ensure) throw new ToolError("a new sheet file cannot be made from here");
            const made = await sheetFiles.ensure(target, SCH()._.emptySheetDoc(Number(doc.version) || 0));
            e.__sheet = { file, path: made.path || target, created: made.created };
          }
        } else {
          const want = text(e.sheet, "sheet").toLowerCase().replace(/\.kicad_sch$/, "");
          const it = Array.from(doc.items.values() as Iterable<any>).find((x) => x.kind === "sheet" && (sheetField(x.node, "name").toLowerCase() === want || sheetField(x.node, "file").toLowerCase().replace(/\.kicad_sch$/, "").split("/").pop() === want || x.id === e.sheet));
          if (!it) throw new ToolError(`there is no sheet symbol "${e.sheet}" on this sheet; its sheets are: ${Array.from(doc.items.values() as Iterable<any>).filter((x) => x.kind === "sheet").map((x) => sheetField(x.node, "name")).join(", ") || "(none)"}`);
          const child = here && HIER ? childOf(HIER.sheets, here, it.node) : null;
          const labels: { name: string; shape: string }[] = [];
          if (child) for (const o of child.doc.items.values() as Iterable<any>) if (o.kind === "hierarchical_label") { const sh = K().kid(o.node, "shape"); const nm = K().str(o.node[1]); if (!labels.some((l) => l.name === nm)) labels.push({ name: nm, shape: sh ? K().str(sh[1]) : "input" }); }
          labels.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
          e.__pins = { id: it.id, labels, found: !!child };
        }
      } catch (err) { e.__error = err instanceof Error ? err.message : String(err); }
    }
  }
  await Promise.all(edits.map(async (e) => {
    if (!e || typeof e !== "object") return;
    try {
      if (e.op === "add_symbol" && doc.type === "sch") {
        if (typeof e.symbol === "string" && e.symbol) e.__lib = inlineSymbol(e);   // a definition that comes with the edit (the harness's generated parts)
        else if (e.part && typeof e.part === "object") e.__lib = await vendorSymbol(String(e.part.vendor || "lcsc"), String(e.part.id || ""), e.split_units ?? e.part.split_units ?? "auto");
        else if (typeof e.lib_id === "string" && !K().resolveLib(doc, e.lib_id)) e.__lib = { libId: e.lib_id, node: await kicadSymbol(e.lib_id) };
      } else if (e.op === "update_from_schematic" && doc.type === "pcb") { if (e.engine === "kicad") e.__ksync = await planKicadSync(doc, e); else e.__sync = await planSync(doc, e); }
      else if (e.op === "fill_zones" && doc.type === "pcb") e.__fill = await planFill(doc, edits.length);
      else if (e.op === "assign_models" && doc.type === "pcb") e.__models = await partModels(doc);
      else if (e.op === "migrate_wrl_models" && doc.type === "pcb") e.__wrl = await (await import("../editor/pcbdialogs/migrate-3d-models")).planWrlEdit(doc, Array.isArray(e.refs) ? e.refs.map(String) : null, e.convert !== false);
      else if (e.op === "align_models" && doc.type === "pcb") e.__fit = await planModelFit(doc, Array.isArray(e.refs) ? e.refs : null);
      else if (e.op === "route" && doc.type === "pcb") { e.__kroute = await planKicadRoute(doc, e); if (e.__kroute && !e.__kroute.error && (!e.__kroute.finished || !e.__kroute.changes.length)) e.__kroute.blocked = await routeBlockers(doc, e, e.__kroute); }
      else if (ENGINE_OPS.has(e.op) && doc.type === "pcb") e.__kengine = await planKicadEngine(doc, e);
      else if (SKETCH_OPS.has(e.op) && doc.type === "pcb") e.__sketch = await planSketch(doc, e);
      // the engine reads the board as it stands: an edit that follows others of the same call is planned on the document they changed, by the twin
      else if (e.op === "autoroute" && doc.type === "pcb" && edits[0] === e && !(e.view && typeof e.view === "object") && !twinAsked(e)) e.__route = await planEngineRoute(doc, e);
      else if (e.op === "auto_place" && doc.type === "pcb" && edits[0] === e && !twinAsked(e)) e.__place = await planEnginePlace(doc, e);
      else if (e.op === "align_centres" && doc.type === "pcb") e.__align = await planAlignCentres(doc, e);
      else if (e.op === "reuse_layout" && doc.type === "pcb") {
        // Reuse Past Layout (ai/layout-reuse.ts, pcbnew/analysis/layout_reuse.cpp): found and planned before the proposal
        const ref = typeof e.ref === "string" ? e.ref : ""; if (!ref) throw new ToolError("reuse_layout: ref is the chip whose layout to reuse (U3)");
        const ans = await findLayouts(doc, { ref, template: e.template, radius: typeof e.radius === "number" ? e.radius : undefined, routing: e.routing !== false, self: e.self !== false,
          online: e.online !== false, projects: Array.isArray(e.projects) ? e.projects.map(String) : undefined }, openEntry()?.docId || null);
        e.__reuse = { answer: ans, pick: pickCandidate(ans, e.template ? 0 : e.candidate) };
      }
      else if (e.op === "place_design_block") await prepareBlock(e, doc.type === "sch" ? "sch" : "pcb");
      else if (BOARD_OPS.has(e.op) && doc.type === "pcb") await prepareBoardOp(e, doc);
    } catch (err) { e.__error = err instanceof Error ? err.message : String(err); }
  }));
}

/**
 * KiCad's "Fill All Zones" for the board as it stands: every zone's fill outlines per layer, worked out by the
 * same filler the editor uses.  A fill depends on all the copper around it, so the edit stands alone in its call.
 */
async function planFill(doc: any, count: number): Promise<any[]> {
  if (count !== 1) throw new ToolError("fill_zones must be the only edit of its call: a fill is worked out from the board as it stands, so apply the tracks, vias and zones first");
  const F = (globalThis as any).KiCadFab; if (!F || !F.fillZones) throw new ToolError("the zone filler is not loaded in this editor");
  const k = K(); const P = PCB(); const s = P.designSettings(ED().proSettings || null);
  if (![...doc.items.values()].some((it: any) => it.kind === "zone" && !k.kid(it.node, "keepout"))) throw new ToolError("the board has no copper zone to fill; add one first");
  const rules = { netClearance: (n: string) => { const nc = P.netclassOf(s, n); return nc && nc.clearance !== undefined ? nc.clearance : s.clearance; },
    minClearance: s.minClearance || 0, holeClearance: s.holeClearance || 0, edgeClearance: s.edgeClearance };
  const quiet = { phase() { /* no dialog here */ }, advance() { /* no dialog here */ }, cancelled: () => false, yield: () => Promise.resolve() };
  // text set in an outline font is cleared around its real outlines: the font files first
  if (typeof k.loadFontsFor === "function") { try { await k.loadFontsFor(doc); } catch { /* the fill then clears around the stroke font's box */ } }
  return (await F.fillZones({ doc, setup: null }, rules, null, quiet)) || [];
}

/** A symbol definition given with the edit itself, as library text: one (symbol "Name" ...) node, or a whole (kicad_symbol_lib ...). */
function inlineSymbol(e: Edit): { libId: string; node: any } {
  const k = K(); const trees = k.parseAll(String(e.symbol));
  let node = trees.find((t: any) => Array.isArray(t) && t[0] === "symbol");
  if (!node) { const lib = trees.find((t: any) => Array.isArray(t) && t[0] === "kicad_symbol_lib"); const want = typeof e.lib_id === "string" ? e.lib_id.split(":").pop() : "";
    const all = lib ? k.kids(lib, "symbol") : []; node = all.find((s: any) => k.str(s[1]) === want) || all[0]; }
  if (!node) throw new ToolError("symbol must be one (symbol ...) definition in KiCad's library format");
  node = k.cloneNode(node); const name = k.str(node[1]).split(":").pop() as string;
  const libId = typeof e.lib_id === "string" && e.lib_id.includes(":") ? e.lib_id : `Generated:${name}`; const own = libId.split(":").pop() as string;
  for (const c of node) if (Array.isArray(c) && c[0] === "symbol" && typeof c[1] === "string" && c[1].startsWith(name + "_")) c[1] = own + c[1].slice(name.length);
  node[1] = libId; e.lib_id = libId;
  return { libId, node };
}

/** One cavity of an add_cavity edit (or of set_stackup's cavities): its rule area, and the line the card shows. */
function cavityEdits(doc: any, e: Edit, EM: any, what = "add_cavity"): { change: any; text: string }[] {
  const floor = text(e.floor, `${what}: floor`), ceiling = text(e.ceiling, `${what}: ceiling`);
  const spec = { floor, ceiling, open: e.open === undefined ? floor !== ceiling && (ceiling === "F.Cu" || ceiling === "B.Cu") : !!e.open };
  const bad = EM.cavitySpecProblem(doc, spec); if (bad) throw new ToolError(`${what}: ${bad}`);
  let pts: number[][] = [];
  if (Array.isArray(e.points) && e.points.length) pts = points(e);
  else if (typeof e.ref === "string" && e.ref) { const it = one(target(doc, e), e); pts = EM.cavityAround(doc, it.id, e.margin === undefined ? 0.25 : num(e.margin, `${what}: margin`)); }
  if (pts.length < 3) throw new ToolError(`${what}: points is the cavity's outline (three or more corners), or ref a part to cut it around`);
  const d = EM.cavityDepth(EM.stackGeometry(doc), spec);
  return [{ change: EM.addCavityChange(doc, pts.map((q) => [q[0], q[1]]), spec), text: `Add ${EM.cavityName(spec)}${d ? ` (${fmt(d.height)} mm of room${d.mill !== null ? `, routed ${fmt(d.mill)} mm deep` : ""})` : ""}` }];
}
function build(input: { title?: string; rationale?: string; edits?: Edit[] }): Proposal {
  const ed = ED(); const doc = ed?.kdoc; const open = openEntry();
  if (!doc || !open) throw new ToolError("No document is open in the editor, so there is nothing to change.");
  const edits = input.edits; if (!Array.isArray(edits) || !edits.length) throw new ToolError("edits must be a non-empty list.");
  if (edits.length > 400) throw new ToolError("That is too many edits for one proposal; split it into steps a person can review.");
  const isSch = doc.type === "sch"; const k = K();
  const changes: any[] = [], lines: EditLine[] = [], basis: Record<string, string> = {}, problems: string[] = []; const details: unknown[] = []; let rules: Record<string, number | string> | undefined; let rfPro: any;
  const touched = new Map<string, string>(); const taken = new Set<string>();
  const placements = new Map<string, any>();
  let optimized: string | undefined;
  const dividers: [number, number, number, number][] = [];
  const touch = (it: any, op: string) => { const prev = touched.get(it.id); if (prev) throw new ToolError(`${nameOf(it)} is already changed by an earlier edit (${prev}); combine them or split the proposal`); touched.set(it.id, op); basis[it.id] = k.serialize(it.node); };
  const schOnly = (op: string) => { if (!isSch) throw new ToolError(`${op} is a schematic edit and the board is open`); };
  const pcbOnly = (op: string) => { if (isSch) throw new ToolError(`${op} is a board edit and a schematic sheet is open`); };

  edits.forEach((e, i) => {
    try {
      if (!e || typeof e !== "object" || typeof e.op !== "string") throw new ToolError("needs an op");
      if (e.__error) throw new ToolError(e.__error);
      switch (e.op) {
        case "set_field": {
          const field = text(e.field, "field"); if (typeof e.value !== "string") throw new ToolError("value must be a string");
          const items = all(target(doc, e)).filter((it) => it.kind === "symbol" || it.kind === "footprint");
          if (!items.length) throw new ToolError("fields belong to symbols and footprints");
          const before = fieldsOf(items[0].node)[field];
          if (before === e.value) throw new ToolError(`${nameOf(items[0])} ${field} is already "${e.value}"`);
          for (const it of items) { touch(it, e.op); changes.push(setField(doc, it, field, e.value)); }
          lines.push({ kind: "modify", text: before === undefined ? `${nameOf(items[0])}: add field ${field} = "${e.value}"` : `${nameOf(items[0])}: ${field} "${before}" → "${e.value}"`, ids: items.map((it) => it.id) });
          break;
        }
        case "move": {
          const it = one(target(doc, e), e); touch(it, e.op);
          const x = num(e.x, "x"), y = num(e.y, "y"); const rot = e.rotation === undefined ? undefined : num(e.rotation, "rotation");
          const side = e.side === undefined ? undefined : e.side === "back" || e.side === "front" ? e.side : (() => { throw new ToolError("side is front or back"); })();
          if (side && !(doc.type === "pcb" && it.kind === "footprint")) throw new ToolError("side applies to footprints on the board");
          const mc = moveItem(doc, it, x, y, rot, side); changes.push(mc);
          lines.push({ kind: "modify", text: `Move ${nameOf(it)} to (${fmt(x)}, ${fmt(y)})${rot !== undefined ? `, rotated ${rot}°` : ""}${side ? `, ${side} side` : ""}`, ids: [it.id] });
          if (e.shove === true) {
            // ours: Shove Footprints While Moving (tools/pcb-tools/fp-shove.ts): the footprints in the way pushed aside
            if (!(doc.type === "pcb" && it.kind === "footprint")) throw new ToolError("shove applies to footprints on the board");
            const SH = PCB().fpShove; const was = it.node.slice(); const moved = K().parse(mc.sexpr); const fpNode = moved && moved[0] === "kicad_pcb" ? moved.find((c: any) => Array.isArray(c) && c[0] === "footprint") : moved;
            let plan: any;
            try { it.node.length = 0; it.node.push(...(fpNode || was)); K().replaceChange(doc, it); plan = SH.shovePlan(doc, [it.id]); }
            finally { it.node.length = 0; it.node.push(...was); K().replaceChange(doc, it); }
            for (const m of plan.moves) {
              const o = doc.items.get(m.id); if (!o) continue; touch(o, e.op);
              const n = K().cloneNode(o.node); PCB().translateNode(n, m.dx, m.dy); changes.push(modified(doc, o, n));
            }
            if (plan.moves.length) lines.push({ kind: "modify", text: `Shove ${plan.moves.map((m: any) => m.ref || m.id).join(", ")} out of the way`, ids: plan.moves.map((m: any) => m.id) });
            if (plan.blocked.length) lines.push({ kind: "modify", text: `Still overlapping (locked footprints stop the shove): ${plan.blocked.join(", ")}`, ids: [] });
          }
          break;
        }
        case "remove": {
          const items = all(target(doc, e));
          for (const it of items) { touch(it, e.op); changes.push(removed(doc, it)); }
          lines.push({ kind: "remove", text: `Remove ${nameOf(items[0])}${items[0].value ? ` (${items[0].value})` : ""}`, ids: items.map((it) => it.id) });
          break;
        }
        case "add_symbol": {
          schOnly(e.op); const { change, ref, node } = addSymbol(doc, e, taken); changes.push(change);
          if (!/^#/.test(ref)) placements.set(change.id, node);
          const split = e.__lib && Array.isArray(e.__lib.units) ? e.__lib.units as { name: string }[] : null;
          lines.push({ kind: "add", text: `Add ${ref}${e.value ? ` ${e.value}` : ""} (${e.lib_id}) at (${fmt(e.x)}, ${fmt(e.y)})${split ? `, its symbol split into ${split.length} units (${split.map((u) => u.name).join(", ")})` : ""}`, ids: [change.id] });
          break;
        }
        case "add_wire": {
          schOnly(e.op); const pts = points(e); const ids: string[] = [];
          for (let j = 1; j < pts.length; j++) {
            if (pts[j][0] === pts[j - 1][0] && pts[j][1] === pts[j - 1][1]) continue;
            const c = added(doc, SCH()._.lineNode("wire", pts[j - 1], pts[j])); changes.push(c); ids.push(c.id);
          }
          if (!ids.length) throw new ToolError("the wire has no length");
          lines.push({ kind: "add", text: `Add wire ${pts.map((p) => `(${fmt(p[0])}, ${fmt(p[1])})`).join(" → ")}`, ids });
          break;
        }
        case "add_label": {
          schOnly(e.op); const kind = e.kind || "label";
          if (!["label", "global_label", "hierarchical_label"].includes(kind)) throw new ToolError("kind is label, global_label or hierarchical_label");
          const node = SCH()._.labelNode(kind, text(e.text, "text"), [num(e.x, "x"), num(e.y, "y")], e.rotation || 0);
          if (e.shape !== undefined && kind !== "label") {
            if (!["input", "output", "bidirectional", "tri_state", "passive"].includes(e.shape)) throw new ToolError("shape is input, output, bidirectional, tri_state or passive");
            const sh = node.find((c: any) => Array.isArray(c) && c[0] === "shape"); if (sh) sh[1] = e.shape;
          }
          if (e.hidden === true) HLB.setLabelHidden(node, true);   // ours: a hidden net label (canvas/hidden-labels.ts)
          const c = added(doc, node); changes.push(c);
          if (kind === "label" && !e.hidden) placements.set(c.id, node);
          lines.push({ kind: "add", text: `Add ${e.hidden === true ? "hidden " : ""}${kind.replace("_", " ")} "${e.text}" at (${fmt(e.x)}, ${fmt(e.y)})`, ids: [c.id] });
          break;
        }
        case "hide_labels": {
          // ours (forum request "hidden net labels"): labels that name their net without being drawn, (hide yes) in their
          // effects as KiCad stores invisible text; by id, or every label with one of the names; hidden: false shows them again
          schOnly(e.op); const hide = e.hidden !== false;
          const ids = Array.isArray(e.ids) ? e.ids.map(String) : typeof e.id === "string" ? [e.id] : [];
          const names = new Set((Array.isArray(e.names) ? e.names : typeof e.name === "string" ? [e.name] : []).map((s: unknown) => String(s)));
          if (!ids.length && !names.size) throw new ToolError("give ids (label ids) or names (net label texts)");
          const hit: any[] = [];
          for (const id of ids) { const it = doc.items.get(id); if (!it) throw new ToolError(`no item with id ${id} on the open document`); if (!HLB.canHide(it.kind)) throw new ToolError(`${id} is a ${it.kind}, not a label, global label or hierarchical label`); hit.push(it); }
          if (names.size) for (const it of doc.items.values()) if (HLB.canHide(it.kind) && names.has(String(it.node[1])) && !hit.includes(it)) hit.push(it);
          if (!hit.length) throw new ToolError(`no label named ${Array.from(names).join(", ")} on this sheet`);
          const todo = hit.filter((it) => HLB.isLabelHidden(it.node) !== hide);
          for (const it of todo) { touch(it, e.op); const n = K().cloneNode(it.node); HLB.setLabelHidden(n, hide); changes.push(modified(doc, it, n)); }
          lines.push({ kind: "modify", text: `${hide ? "Hide" : "Show"} ${todo.length} net label${todo.length === 1 ? "" : "s"}${todo.length < hit.length ? ` (${hit.length - todo.length} already ${hide ? "hidden" : "shown"})` : ""}: ${Array.from(new Set(hit.map((it) => String(it.node[1])))).slice(0, 12).join(", ")}`, ids: todo.map((it) => it.id) });
          break;
        }
        case "globalize_labels": {
          // plain labels on wire ends become global labels with a direction shape (a stub that goes elsewhere says so)
          schOnly(e.op); if (e.kind !== undefined && e.kind !== "global_label" && e.kind !== "hierarchical_label") throw new ToolError("globalize_labels: kind is global_label (the default) or hierarchical_label (the ports of a sub-sheet; give names)");
          const hk = e.kind === "hierarchical_label"; if (hk && !(Array.isArray(e.names) && e.names.length)) throw new ToolError("globalize_labels with kind hierarchical_label: names lists the nets that leave this sheet through its sheet pins");
          const res = globalizeLabels(doc, { added, removed }, { names: Array.isArray(e.names) ? e.names.map(String) : undefined, all: e.all === true, kind: hk ? "hierarchical_label" : undefined });
          if (!res.converted.length) throw new ToolError(hk ? "there is no label of those names on a wire end or a pin to make hierarchical" : "there is no plain label on a wire end or a pin to make global");
          changes.push(...res.changes);
          lines.push({ kind: "modify", text: `${res.converted.length} label${res.converted.length > 1 ? "s" : ""} made ${hk ? "hierarchical" : "global"} with a direction shape: ${Array.from(new Set(res.converted)).slice(0, 12).join(", ")}`, ids: res.ids });
          details.push({ globalize_labels: { converted: res.converted.length, names: Array.from(new Set(res.converted)) } });
          break;
        }
        case "add_sheet": {
          // Place > Draw Sheet: a sheet symbol for a sub-sheet whose file is a document of the project (made empty when
          // it was not there, see fetchSources).  The sheet's parts are then drawn in that document.
          schOnly(e.op); const m = e.__sheet as { file: string; path: string; created: boolean } | undefined; if (!m) throw new ToolError("add_sheet: the sheet's file could not be worked out");
          const name = text(e.name, "name"); const sheetsHere = Array.from(doc.items.values() as Iterable<any>).filter((x) => x.kind === "sheet");
          if (sheetsHere.some((x) => sheetField(x.node, "name").toLowerCase() === name.toLowerCase())) throw new ToolError(`this sheet already has a sheet named "${name}"`);
          const g = 1.27, snap = (v: number) => Math.round(v / g) * g;
          const w = snap(e.width === undefined ? 40.64 : num(e.width, "width")), h = snap(e.height === undefined ? 20.32 : num(e.height, "height"));
          if (w < 5.08 || h < 5.08) throw new ToolError("a sheet symbol is at least 5.08 mm wide and high");
          let x: number, y: number;
          if (e.x !== undefined || e.y !== undefined) { x = snap(num(e.x, "x")); y = snap(num(e.y, "y")); }
          else {
            // the next free place in rows of sheet symbols, under what is drawn on the sheet
            const boxes: number[][] = sheetsHere.map((it) => { const a = k.atOf(it.node), sz = k.kid(it.node, "size"); return [a[0], a[1], a[0] + Number(sz ? sz[1] : 0), a[1] + Number(sz ? sz[2] : 0)]; });
            for (const pg of (e.__taken as number[][] | undefined) || []) boxes.push(pg);
            let floor = 25.4; for (const it of doc.items.values() as Iterable<any>) { if (it.kind === "sheet" || !it.bbox || !isFinite(it.bbox[3])) continue; floor = Math.max(floor, snap(it.bbox[3] + 12.7)); }
            const top = boxes.length ? Math.min(floor, Math.min(...boxes.map((b) => b[1]))) : floor;
            x = 25.4; y = snap(top);
            const hits = () => boxes.some((b) => x < b[2] + 10 && x + w > b[0] - 10 && y < b[3] + 10 && y + h > b[1] - 10);
            for (let i = 0; i < 400 && hits(); i++) { x = snap(x + w + 15.24); if (x + w > 25.4 + 4 * (40.64 + 15.24)) { x = 25.4; y = snap(y + h + 15.24); } }
          }
          for (const o of edits) if (o && o.op === "add_sheet" && o !== e) { (o.__taken = o.__taken || []).push([x, y, x + w, y + h]); }
          const node = SCH()._.sheetNode([x, y], [x + w, y + h], name, m.file);
          const home = instanceHome(doc); const hh = hierHere(doc);
          if (home) { const page = String(nextPage(hh ? hh.sheets : [], hh ? hh.pages : [])); if (hh) hh.pages.push(page); node.push(["instances", ["project", home.project, ["path", home.path, ["page", page]]]]); }
          const c = added(doc, node); changes.push(c);
          lines.push({ kind: "add", text: `Add sheet "${name}" (${m.path}${m.created ? ", a new file" : ""}) at (${fmt(x)}, ${fmt(y)})`, ids: [c.id] });
          details.push({ add_sheet: { name, document: m.path, created: m.created, id: c.id } });
          break;
        }
        case "sheet_pins": {
          // Place > Sheet Pins, all at once: a pin on the sheet symbol for each hierarchical label of its sub-sheet that
          // has none (inputs on the left, the rest on the right), the symbol grown to hold them.  labels: true ends each
          // new pin in a short wire with the pin's name on it, so two sheets' pins of one name are joined here.
          schOnly(e.op); const m = e.__pins as { id: string; labels: { name: string; shape: string }[]; found: boolean } | undefined; if (!m) throw new ToolError("sheet_pins: the sheet could not be read");
          const it = doc.items.get(m.id); if (!it) throw new ToolError("sheet_pins: the sheet symbol is gone");
          const shapes = ["input", "output", "bidirectional", "tri_state", "passive"];
          let want: { name: string; shape: string; side?: string }[];
          if (Array.isArray(e.ports) && e.ports.length) want = e.ports.map((q: any) => { const o = typeof q === "string" ? { name: q } : q || {}; const nm = text(o.name, "ports[].name"); const lab = m.labels.find((l) => l.name === nm);
            if (o.shape !== undefined && !shapes.includes(o.shape)) throw new ToolError("a sheet pin's shape is input, output, bidirectional, tri_state or passive");
            if (o.edge !== undefined && !["left", "right", "top", "bottom"].includes(o.edge)) throw new ToolError("a sheet pin's edge is left, right, top or bottom");
            return { name: nm, shape: o.shape || (lab ? lab.shape : "bidirectional"), side: o.edge }; });
          else { if (!m.found) throw new ToolError("sheet_pins: the sheet's file is not a document of this project, so its hierarchical labels cannot be read; give ports"); want = m.labels; }
          const node = k.cloneNode(it.node); const have = new Set<string>(k.kids(node, "pin").map((p: any) => k.str(p[1])));
          const fresh = want.filter((p, i) => !have.has(p.name) && want.findIndex((q) => q.name === p.name) === i);
          if (!fresh.length) throw new ToolError(want.length ? "every one of those pins is on the sheet symbol already" : "the sub-sheet has no hierarchical labels: a net leaves a sub-sheet through a hierarchical label (add_label kind hierarchical_label), or by a global label, which needs no pin");
          touch(it, e.op);
          const a = k.atOf(node), sz = k.kid(node, "size"); const x0 = a[0], y0 = a[1], w = Number(sz[1]); let h = Number(sz[2]); const g = 2.54, r = (v: number) => Math.round(v * 1e4) / 1e4;
          const used: Record<string, Set<number>> = { left: new Set(), right: new Set(), top: new Set(), bottom: new Set() };
          for (const p of k.kids(node, "pin")) { const pa = k.atOf(p); const side = Math.abs(pa[0] - x0) < 1e-3 ? "left" : Math.abs(pa[0] - (x0 + w)) < 1e-3 ? "right" : Math.abs(pa[1] - y0) < 1e-3 ? "top" : "bottom"; used[side].add(Math.round((side === "left" || side === "right" ? pa[1] - y0 : pa[0] - x0) * 100)); }
          const placed: { name: string; side: string; x: number; y: number }[] = [];
          for (const p of fresh) {
            const side = p.side || (p.shape === "input" ? "left" : "right"); const vertical = side === "left" || side === "right";
            let off = g; while (used[side].has(Math.round(off * 100))) off += g; used[side].add(Math.round(off * 100));
            if (vertical && off > h - g / 2) h = off + g;
            if (!vertical && off > w - g / 2) throw new ToolError(`the sheet symbol is too narrow for another pin on its ${side}; put it on the left or right`);
            placed.push({ name: p.name, side, x: side === "left" ? x0 : side === "right" ? x0 + w : x0 + off, y: side === "top" ? y0 : side === "bottom" ? -1 : y0 + off });
            const pin = SCH()._.sheetPinNode(p.name, [0, 0], side); pin[2] = p.shape; (pin as any).__off = off;
            const at = node.findIndex((c: any) => Array.isArray(c) && c[0] === "instances"); if (at >= 0) node.splice(at, 0, pin); else node.push(pin);
          }
          const grew = h - Number(sz[2]); sz[2] = r(h);
          // the pins take their places on the grown symbol; the file name under it moves down with its edge
          for (const p of k.kids(node, "pin")) { const off = (p as any).__off as number | undefined; const pa = k.atOf(p);
            if (off !== undefined) { const pl = placed.find((q) => q.name === k.str(p[1]))!; if (pl.side === "bottom") pl.y = y0 + h; k.setAt(p, r(pl.x), r(pl.y), pa[2] || 0); delete (p as any).__off; }
            else if (grew > 0 && Math.abs(pa[1] - (y0 + h - grew)) < 1e-3) k.setAt(p, pa[0], r(y0 + h), pa[2] || 0); }
          if (grew > 0) { const fp = k.kids(node, "property").find((q: any) => /^Sheet ?file$/i.test(k.str(q[1]))); if (fp) { const fa = k.atOf(fp); k.setAt(fp, fa[0], r(fa[1] + grew), fa[2] || 0); } }
          changes.push(modified(doc, it, node)); const ids = [it.id];
          if (e.labels === true) for (const pl of placed) {
            if (pl.side !== "left" && pl.side !== "right") continue;
            const len = Math.max(5.08, Math.ceil((k.textWidth(pl.name, 1.27, 0) + 1.27) / 1.27) * 1.27); const far = pl.side === "left" ? pl.x - len : pl.x + len;
            const cw = added(doc, SCH()._.lineNode("wire", [r(pl.x), r(pl.y)], [r(far), r(pl.y)])); changes.push(cw); ids.push(cw.id);
            const cl = added(doc, SCH()._.labelNode("label", pl.name, [r(far), r(pl.y)], pl.side === "left" ? 0 : 180)); changes.push(cl); ids.push(cl.id);
          }
          lines.push({ kind: "modify", text: `Sheet "${sheetField(it.node, "name")}": add pin${placed.length > 1 ? "s" : ""} ${placed.map((p) => p.name).slice(0, 16).join(", ")}${placed.length > 16 ? ` and ${placed.length - 16} more` : ""}`, ids });
          details.push({ sheet_pins: { sheet: sheetField(it.node, "name"), added: placed.map((p) => ({ name: p.name, side: p.side, x: r(p.x), y: r(p.y) })) } });
          break;
        }
        case "add_junction": case "add_no_connect": {
          schOnly(e.op); const p = [num(e.x, "x"), num(e.y, "y")];
          const c = added(doc, e.op === "add_junction" ? SCH()._.junctionNode(p) : SCH()._.noConnectNode(p)); changes.push(c);
          lines.push({ kind: "add", text: `Add ${e.op === "add_junction" ? "junction" : "no-connect flag"} at (${fmt(p[0])}, ${fmt(p[1])})`, ids: [c.id] });
          break;
        }
        case "add_text": {
          const t = text(e.text, "text"); const x = num(e.x, "x"), y = num(e.y, "y");
          const node = isSch ? SCH()._.labelNode("text", t, [x, y], 0) : PCB().textNode(t, x, y, typeof e.layer === "string" && e.layer ? e.layer : "Cmts.User");
          if (isSch && (e.size !== undefined || e.bold || e.italic || e.centered || e.black)) {
            // a heading or a note: its own size and weight, the way the Text Properties dialog writes them
            const size = e.size === undefined ? 1.27 : num(e.size, "size"); if (size < 0.5 || size > 20) throw new ToolError("size is the text height in millimetres, 0.5 to 20");
            const font = k.kid(k.kid(node, "effects"), "font"); const sz = k.kid(font, "size"); sz[1] = r4(size); sz[2] = r4(size);
            if (e.bold) { font.push(["thickness", r4(size / 5)]); font.push(["bold", "yes"]); }
            if (e.italic) font.push(["italic", "yes"]);
            if (e.black) font.push(["color", 0, 0, 0, 1]);
            if (e.centered) {
              const effects = k.kid(node, "effects"), j = k.kid(effects, "justify");
              if (j) effects.splice(effects.indexOf(j), 1);
            }
          }
          const c = added(doc, node); changes.push(c);
          lines.push({ kind: "add", text: `Add text "${t.length > 40 ? t.slice(0, 40) + "…" : t}" at (${fmt(x)}, ${fmt(y)})`, ids: [c.id] });
          break;
        }
        case "add_track": {
          pcbOnly(e.op); const P = PCB(); const pts = points(e); const net = boardNet(doc, text(e.net, "net")); const layer = text(e.layer, "layer");
          if (!doc.copper.includes(layer)) throw new ToolError(`${layer} is not a copper layer of this board (${doc.copper.join(", ")})`);
          const s = P.designSettings(ed.proSettings || null); const width = e.width === undefined ? s.trackWidth : num(e.width, "width");
          if (!(width > 0)) throw new ToolError("width must be positive"); const ids: string[] = [];
          // no square corners (the person's rule): a bend of 90° or sharper is cut with a 45° piece, except on antenna and RF nets or when square: true
          const W = globalThis as any; const R = W.PcbAutoRouter;
          if (e.square !== true && pts.length > 2 && !(R && R.netKind && R.netKind(net.name) === "rf") && !/(^|[/_\-])(RF|ANT|ANTENNA|LNA)(\d|_|$|[/_\-])/i.test(net.name)) {
            for (let j = pts.length - 2; j >= 1; j--) {
              const v = pts[j], a = pts[j - 1], b = pts[j + 1]; const la = Math.hypot(a[0] - v[0], a[1] - v[1]), lb = Math.hypot(b[0] - v[0], b[1] - v[1]); if (la < 1e-6 || lb < 1e-6) continue;
              const cos = ((a[0] - v[0]) * (b[0] - v[0]) + (a[1] - v[1]) * (b[1] - v[1])) / (la * lb); if (cos < Math.cos(91 * Math.PI / 180)) continue;
              const d = Math.min(1.0, 3 * width, la / 2, lb / 2); const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
              pts.splice(j, 1, [r6(v[0] + (a[0] - v[0]) / la * d), r6(v[1] + (a[1] - v[1]) / la * d)], [r6(v[0] + (b[0] - v[0]) / lb * d), r6(v[1] + (b[1] - v[1]) / lb * d)]);
            }
          }
          const have = segKeys(doc);
          // neck down into pads narrower than the track (the router's Neck down into small pads), unless neck_down: false
          const neckPads = e.neck_down === false ? [] : P.neckDown.netPads(doc, net, layer); let necked = 0;
          const pieces: { a: number[]; b: number[]; width: number }[] = [];
          for (let j = 1; j < pts.length; j++) { const ps = P.neckDown.neckPieces(neckPads, pts[j - 1], pts[j], width); if (ps.some((q: any) => q.width !== width)) necked++; pieces.push(...ps); }
          for (const pc of pieces) { const node = P.segmentNode(doc, pc.a, pc.b, pc.width, layer, net); const key = segKey(node); if (key && have.has(key)) continue; if (key) have.add(key); const c = added(doc, node); changes.push(c); ids.push(c.id); }
          lines.push({ kind: "add", text: `Add ${fmt(width)} mm track on ${layer}, net ${net.name}, ${pts.length - 1} segment${pts.length > 2 ? "s" : ""}${necked ? `, necked down into ${necked === 1 ? "a smaller pad" : "smaller pads"}` : ""}`, ids });
          break;
        }
        case "reuse_layout": {
          // a chip's cluster as it was placed on another board (ai/layout-reuse.ts): the parts moved, the copper added
          pcbOnly(e.op); const P = PCB(); const c: ReuseCandidate = e.__reuse && e.__reuse.pick; if (!c) throw new ToolError("the layout reuse did not run");
          const plan = c.plan; const ids: string[] = []; const have = segKeys(doc);
          if (plan.overlaps.length && e.anyway !== true) throw new ToolError(`the layout would put ${plan.overlaps.slice(0, 6).map((o) => `${o.ref} on ${o.with}`).join(", ")}${plan.overlaps.length > 6 ? ", ..." : ""}; move those parts first, or pass anyway: true`);
          for (const m of plan.moves) {
            const it = findByRef(doc, m.ref).find((x: any) => x.kind === "footprint"); if (!it) continue;
            touch(it, e.op); const mc = moveItem(doc, it, m.x, m.y, m.rotation, m.side); changes.push(mc); ids.push(it.id);
          }
          let copper = 0;
          if (e.routing !== false) {
            for (const t of plan.tracks) {
              const net = boardNet(doc, t.net);
              const node = t.mid ? P.arcTrackNode(doc, t.start, t.mid, t.end, t.width, t.layer, net) : P.segmentNode(doc, t.start, t.end, t.width, t.layer, net);
              const key = segKey(node); if (key && have.has(key)) continue; if (key) have.add(key);
              const ch = added(doc, node); changes.push(ch); ids.push(ch.id); copper++;
            }
            for (const v of plan.vias) {
              const net = boardNet(doc, v.net); const node = P.viaNode(doc, v.at[0], v.at[1], v.size, v.drill, net, v.layers);
              if (v.via_type && v.via_type !== "through" && !(v.layers[0] === "F.Cu" && v.layers[1] === "B.Cu")) node.splice(1, 0, v.via_type);
              const ch = added(doc, node); changes.push(ch); ids.push(ch.id); copper++;
            }
          }
          if (!ids.length) throw new ToolError(`nothing would change: ${candidateLine(c)}`);
          lines.push({ kind: "modify", text: `Reuse the layout of ${e.ref} from ${c.source.name} (${c.ref}): ${plan.moves.length} part${plan.moves.length === 1 ? "" : "s"} placed${copper ? `, ${copper} track${copper === 1 ? "" : "s"} and vias added` : ""}`, ids });
          details.push({ reuse_layout: { source: c.source, chip: c.ref, matched: plan.matched, members: plan.members, pairs: plan.pairs, unmatched: plan.unmatched, left: plan.left,
            overlaps: plan.overlaps.length ? plan.overlaps : undefined, conflicts: plan.conflicts.length ? plan.conflicts : undefined, notes: plan.notes.length ? plan.notes : undefined } });
          break;
        }
        case "add_via": {
          pcbOnly(e.op); const P = PCB(); const net = boardNet(doc, text(e.net, "net")); const s = P.designSettings(ed.proSettings || null);
          const size = e.size === undefined ? s.viaDiameter : num(e.size, "size"), drill = e.drill === undefined ? s.viaDrill : num(e.drill, "drill");
          if (!(drill > 0 && size > drill)) throw new ToolError("a via's size must be larger than its drill");
          {   // a via of the same net already standing on the spot: a second one on top adds nothing (stitching run twice stacked hundreds)
            const k = K(), vx = num(e.x, "x"), vy = num(e.y, "y"); let same: any = null;
            for (const it of doc.items.values() as Iterable<any>) { if (it.kind !== "via" || touched.has(it.id)) continue; const at = k.kid(it.node, "at"); if (!at || Math.abs(k.num(at[1]) - vx) > 1e-3 || Math.abs(k.num(at[2]) - vy) > 1e-3) continue; same = it; break; }
            if (same) { lines.push({ kind: "add", text: `A via already stands at (${fmt(e.x)}, ${fmt(e.y)}): none added`, ids: [same.id] }); break; }
          }
          const c = added(doc, P.viaNode(doc, num(e.x, "x"), num(e.y, "y"), size, drill, net)); changes.push(c);
          lines.push({ kind: "add", text: `Add via ${fmt(size)}/${fmt(drill)} mm on net ${net.name} at (${fmt(e.x)}, ${fmt(e.y)})`, ids: [c.id] });
          break;
        }
        case "auto_place": {
          pcbOnly(e.op); const P = PCB(); const R = (window as any).PcbAutoRouter;
          if (!R || !R.place || !R.placementChanges) throw new ToolError("the placement engine is not loaded in this editor");
          const popts = placeRequest(doc, e); const core = e.__place as any;
          // candidates: N placements ranked, the best one proposed (router/place.ts placeCandidates)
          let ranking: any[] | undefined;
          const res = core && Array.isArray(core.placements) ? core : (core && Array.isArray(core.candidates)) || (typeof e.candidates === "number" && e.candidates > 1 && R.placeCandidates) ? (() => {
            const list = core ? core.candidates : R.placeCandidates(k, P, doc, P.designSettings(ed.proSettings || null), popts, e.candidates); if (!list.length) throw new ToolError("no placement candidate finished");
            ranking = list.map((c: any) => ({ rank: c.rank, choice: c.choice, cost: c.cost, ratsnest_mm: c.result.score.ratsnest, clashes: c.result.score.overlaps + c.result.score.courtyardClashes, outside: c.result.score.outside, area_mm2: c.result.score.area }));
            return list[0].result; })() : R.place(k, P, doc, P.designSettings(ed.proSettings || null), popts);
          const cs: any[] = R.placementChanges(k, P, doc, res.placements); if (!cs.length) throw new ToolError("the placement engine moved nothing");
          for (const c of cs) { const it = doc.items.get(c.id); if (it) touch(it, e.op); changes.push(c); }
          if (e.fit === true) {
            // the board pulled in round its parts: the rectangle on Edge.Cuts takes the size the placement settled on
            const edges = (Array.from(doc.items.values()) as any[]).filter((it) => { const l = k.kid(it.node, "layer"); return l && k.str(l[1]) === "Edge.Cuts"; });
            const O = res.outline as number[]; const rect = edges.length && edges.every((it) => it.node[0] === "gr_rect") ? edges[0] : null;
            if (rect && !touched.has(rect.id)) {
              const node = k.cloneNode(rect.node); const a = k.kid(node, "start"), b = k.kid(node, "end"); a[1] = r4(O[0]); a[2] = r4(O[1]); b[1] = r4(O[2]); b[2] = r4(O[3]);
              touch(rect, e.op); changes.push(modified(doc, rect, node)); cs.push({ id: rect.id });
              for (const extra of edges.slice(1)) if (!touched.has(extra.id)) { touch(extra, e.op); changes.push(removed(doc, extra)); }     // a second rectangle drawn over the first
            } else if (!edges.length) {
              const c = added(doc, k.parse(`(gr_rect (start ${r4(O[0])} ${r4(O[1])}) (end ${r4(O[2])} ${r4(O[3])}) (stroke (width 0.05) (type solid)) (fill no) (layer "Edge.Cuts"))`)); changes.push(c); cs.push(c);
            }
          }
          const byGroup = new Map<string, string[]>(); for (const pl of res.placements) { const g = pl.group || "ungrouped"; if (!byGroup.has(g)) byGroup.set(g, []); byGroup.get(g)!.push(pl.ref); }
          lines.push({ kind: "modify", text: `Place ${res.placements.length} footprint${res.placements.length === 1 ? "" : "s"} in ${byGroup.size} group${byGroup.size === 1 ? "" : "s"} inside (${res.outline.map(fmt).join(", ")})`, ids: cs.map((c) => c.id) });
          // the answer stays small on a big board: counts and the first few names, the groups without their member
          // lists, every placement only for a board of a few dozen parts (get_geometry has them all)
          const sc = res.score; const head = <T,>(l: T[], n: number) => (l.length > n ? l.slice(0, n) : l);
          const score = { ratsnest: sc.ratsnest, overlaps: sc.overlaps, courtyardClashes: sc.courtyardClashes, outside: sc.outside, area: sc.area, fill: res.fill,
            clashes: sc.clashes.length ? head(sc.clashes, 8) : undefined, outsideRefs: sc.outsideRefs.length ? head(sc.outsideRefs, 12) : undefined };
          const small = res.placements.length <= 40;
          details.push({ auto_place: { candidates: ranking, outline: res.outline.map(r4), outline_from_board: res.outlineFromBoard, score, placed: res.placements.length,
            groups: small ? res.groups : res.groups.map((g: any) => ({ name: g.name, anchor: g.anchor, parts: g.refs.length, box: g.box })), unknown_refs: res.unknown, turned: res.turned, motion_sensors: res.motion_sensors,
            placements: small ? res.placements.map((pl: any) => ({ ref: pl.ref, x: r4(pl.x), y: r4(pl.y), rotation: pl.rot, side: pl.side })) : undefined,
            note: "overlaps, courtyardClashes and outside should be 0 (clashes and outsideRefs list the first few); fill is the share of the board the courtyards cover (the owner's boards: 0.37 to 0.46; fit: true pulls the outline in); ratsnest is the total length of the connections still to route, lower is better. Adjust groups, anchors, edges or the outline and propose again if the score or the picture is poor." } });
          break;
        }
        case "update_from_schematic": {
          if (e.engine === "kicad") {
            // KiCad's own updater on the wasm engine: what Tools > Update PCB from Schematic does on the desktop
            pcbOnly(e.op); const kp = e.__ksync as KicadSyncPlan | undefined;
            if (!kp) throw new ToolError("KiCad's engine is not available here: this server was built without it, or it could not start in this editor. Leave engine out to update without it.");
            if (kp.error && !kp.changes.length) throw new ToolError(kp.error + (kp.report.length ? ": " + kp.report.filter((m) => m.severity === "error").map((m) => m.text).slice(0, 6).join("; ") : ""));
            const ids: string[] = []; let addedN = 0, removedN = 0, modifiedN = 0; const addedIds: string[] = [];
            for (const c of kp.changes) {
              if (c.kind === "REMOVED") { const it = doc.items.get(c.id); if (!it) continue; touch(it, e.op); changes.push(removed(doc, it)); removedN++; continue; }
              const it = doc.items.get(c.id); if (it) touch(it, e.op);
              changes.push(c); ids.push(c.id);
              if (c.kind === "ADDED") { addedN++; addedIds.push(c.id); } else modifiedN++;
            }
            const said = kp.report.filter((m) => m.severity === "action" || m.severity === "warning" || m.severity === "error").map((m) => m.text.trim()).filter(Boolean);
            if (!changes.length && !kp.changes.length) throw new ToolError("the board already matches the schematic" + (said.length ? `: ${said.slice(0, 6).join("; ")}` : ""));
            details.push({ update_from_schematic: { engine: "kicad", added: addedN, changed: modifiedN, removed: removedN, new_footprints: kp.newFootprints, errors: kp.errors, warnings: kp.warnings, report: said.slice(0, 60),
              note: kp.newFootprints ? "KiCad's updater put the new footprints in a block at the origin, as the desktop does before it hands them to the cursor; place them next (move edits or auto_place)." : undefined } });
            lines.push({ kind: "modify", text: `Update the board from the schematic with KiCad's updater: ${addedN} added, ${modifiedN} changed, ${removedN} removed`, ids });
            break;
          }
          pcbOnly(e.op); const plan = e.__sync as SyncPlan | undefined; if (!plan) throw new ToolError("the schematic could not be read");
          if (plan.problems.length && !plan.adds.length && !plan.updates.length) throw new ToolError(plan.problems.join("; "));
          for (const a of plan.adds) { const c = added(doc, a.node); c.padNets = a.padNets; changes.push(c); lines.push({ kind: "add", text: `Add ${a.ref} ${a.value} (${a.fpid}) at (${fmt(a.x)}, ${fmt(a.y)})`, ids: [c.id] }); }
          for (const u of plan.updates) { touch(u.item, e.op); const c = modified(doc, u.item, u.node); c.padNets = u.padNets; changes.push(c); lines.push({ kind: "modify", text: `Update ${u.item.ref}: ${u.what}`, ids: [u.item.id] }); }
          for (const c of plan.copper) { touch(c.item, e.op); changes.push(modified(doc, c.item, c.node)); }
          const names = Object.entries(plan.renamed); if (names.length) lines.push({ kind: "modify", text: `Rename ${names.length} net${names.length === 1 ? "" : "s"} on tracks, vias and zones: ${names.slice(0, 4).map(([a, b]) => `${a} → ${b}`).join(", ")}${names.length > 4 ? ` and ${names.length - 4} more` : ""}`, ids: plan.copper.map((c) => c.item.id) });
          if (!plan.adds.length && !plan.updates.length) throw new ToolError("the board already matches the schematic: every part is on it with the right nets" + (plan.extra.length ? `; on the board but not in the schematic: ${plan.extra.join(", ")}` : ""));
          details.push({ update_from_schematic: { added: plan.adds.map((a) => a.ref), updated: plan.updates.map((u) => u.item.ref), nets: plan.nets, not_in_schematic: plan.extra, problems: plan.problems, nets_renamed: names.length ? plan.renamed : undefined, copper_renamed: plan.copper.length || undefined,
            note: !plan.adds.length ? undefined : plan.adds.every((a) => e.placements && typeof e.placements === "object" && e.placements[a.ref]) ? "New footprints are at the positions given in placements."
              : "New footprints without a position in placements are parked in rows beside the board; place them next (move edits, or give placements with this edit)." } });
          break;
        }
        case "route": {
          // KiCad's own interactive router (the desktop's PNS, on the wasm engine): the track it lays through the points
          pcbOnly(e.op); const plan = e.__kroute as KicadRoutePlan | undefined; if (!plan) throw new ToolError("KiCad's router is not available here: this server was built without the engine, or it could not start in this editor");
          if (plan.error) throw new ToolError(plan.error);
          const ids: string[] = []; let tracks = 0, vias = 0, removedN = 0;
          for (const c of plan.changes) {
            if (c.kind === "REMOVED") { const it = doc.items.get(c.id); if (!it) continue; touch(it, e.op); changes.push(removed(doc, it)); removedN++; continue; }
            const it = doc.items.get(c.id); if (it) touch(it, e.op);
            changes.push(c); ids.push(c.id);
            if (c.kind === "ADDED") { if (c.typeName === "PCB_VIA") vias++; else tracks++; }
          }
          const why = plan.blocked && plan.blocked.legs.length ? "; in the way: " + JSON.stringify(plan.blocked.legs.filter((l) => !l.clear).slice(0, 4)) : "";
          if (!ids.length) throw new ToolError("KiCad's router laid nothing between those points" + (plan.note ? `: ${plan.note}` : "") + why);
          details.push({ route: { engine: "kicad", mode: plan.mode, tracks, vias, stopped_at: plan.blocked && plan.blocked.reached, next_point: plan.blocked ? plan.blocked.next_point : undefined, in_the_way: plan.blocked && plan.blocked.legs.length ? plan.blocked.legs : undefined, pushed: plan.changes.filter((c) => c.kind === "MODIFIED").length || undefined, removed: removedN || undefined, nets: plan.nets, width_mm: plan.width, finished: plan.finished,
            note: plan.finished ? "Routed with KiCad's interactive router (the desktop's own code): what dragging the Route tool through these points gives." : "The router stopped short of the last point (something is in the way in this mode); what it did lay is in the edit. Try router_mode \"shove\", another layer, or points that lead round the obstacle." } });
          lines.push({ kind: "add", text: `Route ${plan.nets.join(", ") || "a track"} with KiCad's router (${plan.mode}): ${tracks} track segment${tracks === 1 ? "" : "s"}${vias ? `, ${vias} via${vias === 1 ? "" : "s"}` : ""}`, ids });
          break;
        }
        case "route_selected": case "tune": case "teardrops": case "regenerate": case "tune_flight": {
          // one of KiCad's own tools on the engine (planKicadEngine)
          pcbOnly(e.op); const plan = e.__kengine as KicadEnginePlan | undefined; if (!plan) throw new ToolError("KiCad's engine is not available here: this server was built without it, or it could not start in this editor");
          if (plan.error) throw new ToolError(plan.error);
          const ids: string[] = [];
          for (const c of plan.changes) {
            const it = doc.items.get(c.id);
            if (c.kind === "REMOVED") { if (!it) continue; touch(it, e.op); changes.push(removed(doc, it)); continue; }
            if (it) touch(it, e.op);
            changes.push(c); ids.push(c.id);
          }
          details.push({ [e.op]: Object.assign({ engine: "kicad" }, plan.detail) });
          lines.push({ kind: e.op === "teardrops" && e.how === "remove" ? "remove" : "add", text: plan.line, ids });
          break;
        }
        case "autoroute": {
          pcbOnly(e.op); const P = PCB(); const R = (window as any).PcbAutoRouter;
          if (!R || !R.route) throw new ToolError("the autorouter is not loaded in this editor");
          const { nets, view, ropts } = routeRequest(doc, e, R); const core = e.__route as any;
          // the shared C++ router on the board engine when it ran (fetchSources), else its TypeScript twin here
          if (ropts.pours && !core) throw coded("UNSUPPORTED", "autoroute: pours are planned by the board engine, which is not running here; leave pours out or use an editor with the engine");
          const res = core || R.route(k, P, doc, P.designSettings(ed.proSettings || null), ropts);
          const failed = (res.failed || []).map((f: any) => ({ net: f.net, from: f.a.map(r4), to: f.b.map(r4) }));
          if (view) { details.push({ autoroute: { view: res.view, connections: res.total, plan: res.plan ? { given: res.plan.given, given_missed: res.plan.givenMissed, overflow_mm: res.plan.overflow, ms: res.plan.ms } : undefined } }); lines.push({ kind: "add", text: "Looked at the routing round " + (view.ref || "the box") + " (nothing laid)", ids: [] }); break; }
          if (!res.total) throw new ToolError(`nothing to route: every connection ${nets ? "of " + nets.join(", ") : "on the board"} is already made`);
          if (!res.items.length) {
            // a differential pair that could not be laid says why (the reason is otherwise lost with the refused edit)
            const pairWhy = (res.pairs || []).filter((x: any) => !x.coupled && x.reason).map((x: any) => `${x.p}/${x.n}: ${x.reason}`);
            throw new ToolError(`the autorouter could not make any of the ${res.total} missing connection${res.total === 1 ? "" : "s"} within the design rules: ${JSON.stringify(failed.slice(0, 12))}${pairWhy.length ? `; pairs not laid: ${pairWhy.slice(0, 6).join("; ")}` : ""}`);
          }
          const ids: string[] = [];
          const have = segKeys(doc);      // a track the router lays over copper already there (a re-route of a half-routed net) is not laid twice
          for (const it of res.items) { const key = segKey(it.node); if (key && have.has(key)) continue; if (key) have.add(key); const c = added(doc, it.node); if (!c.netName && it.netName) c.netName = it.netName; changes.push(c); ids.push(c.id); }   // not P.addedChange: that one inserts into the live board
          for (const z of (core && Array.isArray(core.zoneNodes) ? core.zoneNodes : [])) { const c = added(doc, z.node); if (!c.netName && z.netName) c.netName = z.netName; changes.push(c); ids.push(c.id); }
          const conns: any[] = Array.isArray(res.connections) ? res.connections : [];
          details.push({ autoroute: { engine: core ? "core" : "ts", connections: res.total, routed: res.routed, segments: res.segments, vias: res.vias, length_mm: r4(res.length),
            // the run as a job: how it ended, the pads found closed in before routing, what the exact check took off again, and (explain: true) its log
            stopped: res.stopped || undefined, sealed: Array.isArray(res.sealed) && res.sealed.length ? res.sealed.slice(0, 20).map((x: any) => ({ net: x.net, pad: x.pad, detail: x.detail })) : undefined,
            retried: res.layersOpened || res.failedFirst ? { layers_opened: res.layersOpened || undefined, open_nets_first: res.failedFirst || undefined } : undefined,
            self_check: res.selfCheck ? { checked: res.selfCheck.checked, removed: res.selfCheck.removed.length ? res.selfCheck.removed.slice(0, 12) : 0 } : undefined,
            log: e.explain === true && Array.isArray(res.log) ? res.log.slice(-200) : undefined,
            unrouted: conns.length ? conns.filter((c) => !c.routed).slice(0, 40).map((c) => ({ net: c.net, from: c.from && c.from.pad, to: c.to && c.to.pad, reason: c.reason, detail: c.detail, blocked_by_nets: c.blockedBy && c.blockedBy.nets })) : failed.slice(0, 40),
            longest_detours: conns.filter((c) => c.routed && c.detourRatio > 1.6).sort((a, b) => b.detourRatio - a.detourRatio).slice(0, 12).map((c) => ({ net: c.net, from: c.from && c.from.pad, to: c.to && c.to.pad, length_mm: r4(c.length), detour_ratio: r4(c.detourRatio), vias: c.vias, layers: c.layers })),
            fanout: res.fanout && res.fanout.escapes + res.fanout.boxed.length ? { escapes: res.fanout.escapes, ring: res.fanout.ring, via: res.fanout.via, used: res.fanout.used, rows: res.fanout.rows, kept: res.fanout.kept, open: res.fanout.open, boxed: res.fanout.boxed.slice(0, 20).map((b: any) => ({ pad: b.pad, net: b.net, reason: b.reason, blocked_by: b.blockedBy })) } : undefined,
            plan: res.plan ? { tile_mm: res.plan.tile, tiles: res.plan.tiles, connections: res.plan.conns, iterations: res.plan.iterations, overflow_first_mm: res.plan.overflowFirst, overflow_mm: res.plan.overflow, crossings_left: res.plan.crossings, relayered: res.plan.relayered, moved: res.plan.moved, contested: res.plan.contested, via_connections: res.plan.viaConns, ms: res.plan.ms, inside: res.plan.inside, outside: res.plan.outside, given: res.plan.given, given_inside: res.plan.givenInside, given_missed: res.plan.givenMissed, given_outside: res.plan.givenOutside } : undefined,
            ladder: res.ladder ? { rescued: res.ladder.rescued, rescue_rungs: res.ladder.rungs, mincut: res.ladder.mincut, permuted: res.ladder.permuted, orders: res.ladder.orders, feedback: res.ladder.feedback, tried: res.ladder.tried, rolled_back: res.ladder.rolledBack } : undefined,
            groups: res.groups && res.groups.inside ? { clusters: res.groups.clusters, inside: res.groups.inside, routed: res.groups.insideRouted, vias: res.groups.insideVias } : undefined,
            // explain: true asks for the reasoning behind the run: which nets went first, which parts formed which cluster, and every connection that changed layer or wandered
            explain: e.explain === true ? { critical_first: res.groups ? res.groups.critical : [], clusters: res.groups ? res.groups.members : {},
              layer_changes: conns.filter((c) => c.routed && c.vias > 0).slice(0, 80).map((c) => ({ net: c.net, from: c.from && c.from.pad, to: c.to && c.to.pad, vias: c.vias, layers: c.layers, length_mm: r4(c.length), straight_mm: c.detourRatio ? r4(c.length / c.detourRatio) : undefined })) } : undefined,
            domains: res.domains ? { kept_apart: res.domains.kinds, quiet_mm: res.domains.quiet, noisy_mm: res.domains.noisy, relaxed: res.domains.relaxed } : undefined,
            pours: Array.isArray(res.pours) ? { zones: Array.isArray(res.zones) ? res.zones.length : 0, nets: res.pours.map((p: any) => ({ net: p.net, role: p.role, layers: p.layers, plane: p.plane, current_a: p.current, current_from: p.source, width_mm: p.width, laid_width_mm: p.laidWidth || undefined,
              via_amps: p.viaAmps, array_vias: p.viasWanted ? { placed: p.viasPlaced, wanted: p.viasWanted } : undefined, stitching_vias: p.stitchVias, notes: p.notes && p.notes.length ? p.notes : undefined })),
              note: "The pours are added unfilled: apply a fill_zones edit next (its own call), then run_checks for clearance and the current-carrying checks." } : undefined,
            ground_vias: Array.isArray(res.fences) && res.fences.length ? res.fences.map((f: any) => ({ net: f.net, ground: f.ground, fence: f.fence, return_vias: f.returns, spacing_mm: f.spacing, note: f.note })) : undefined,
            note: "Judge this before the person does: a net left unrouted, a power net with a long detour or many vias, or a sensitive net crossing the board is a reason to change the placement or the net order and options and propose again instead." } });
          lines.push({ kind: "add", text: `Autoroute ${nets ? nets.join(", ") : "all unrouted nets"}: ${res.routed} of ${res.total} connection${res.total === 1 ? "" : "s"}, ${res.segments} track segment${res.segments === 1 ? "" : "s"}, ${res.vias} via${res.vias === 1 ? "" : "s"}, ${Math.round(res.length * 10) / 10} mm${failed.length ? ` (${failed.length} left unrouted)` : ""}`, ids });
          break;
        }
        case "active_route": {
          // the picked connections routed at once, group by group (planSketch, the shared C++ core's active_route)
          pcbOnly(e.op); const P = PCB(); const a = e.__sketch as Record<string, any> | undefined;
          if (!a) throw new ToolError("the board engine is not available here: this server was built without it, or it could not start in this editor");
          const items: any[] = Array.isArray(a.items) ? a.items : [];
          if (a.error && !items.length) throw new ToolError(`active_route: ${String(a.error)}`);
          const failed: any[] = Array.isArray(a.failed) ? a.failed : [];
          if (!items.length) throw new ToolError(`active_route: none of the ${a.total} connection${a.total === 1 ? "" : "s"} could be routed on the allowed layers within the design rules${failed.length ? ": " + JSON.stringify(failed.slice(0, 12)) : ""}`);
          const ids: string[] = []; const have = segKeys(doc); let segs = 0, vias = 0;
          for (const i of items) {
            const net = i.netName ? boardNet(doc, i.netName) : null;
            const node = i.kind === "via" ? P.viaNode(doc, i.x, i.y, i.size, i.drill, net, i.span && i.span.length ? i.span : null) : P.segmentNode(doc, [i.x1, i.y1], [i.x2, i.y2], i.width, i.layer, net);
            const key = segKey(node); if (key && have.has(key)) continue; if (key) have.add(key);
            const c = added(doc, node); if (!c.netName && i.netName) c.netName = i.netName; changes.push(c); ids.push(c.id); if (i.kind === "via") vias++; else segs++;
          }
          const groups: any[] = Array.isArray(a.groups) ? a.groups : [];
          details.push({ active_route: { connections: a.total, routed: a.routed, segments: segs, vias,
            groups: groups.map((g) => ({ layer: g.layer, nets: g.nets, routed: g.routed, of: g.total, bundle_width_mm: g.width, gap_mm: g.gap, centre_line: g.centre })),
            unrouted: failed.length ? failed : undefined, notes: Array.isArray(a.notes) && a.notes.length ? a.notes : undefined,
            note: "Connections that leave together and arrive together were laid as one group of parallel tracks. Check with run_checks and render_view." } });
          lines.push({ kind: "add", text: `ActiveRoute: ${a.routed} of ${a.total} connection${a.total === 1 ? "" : "s"} in ${groups.length} group${groups.length === 1 ? "" : "s"}, ${segs} track segment${segs === 1 ? "" : "s"}${vias ? `, ${vias} via${vias === 1 ? "" : "s"}` : ""}${failed.length ? ` (${failed.length} left open)` : ""}`, ids });
          break;
        }
        case "sketch_route": case "route_bus": case "route_multiple": {
          // tracks along a rough line: one net, or several side by side as a bus (planSketch, the shared C++ core)
          pcbOnly(e.op); const P = PCB(); const a = e.__sketch as Record<string, any> | undefined;
          if (!a) throw new ToolError("the board engine is not available here: this server was built without it, or it could not start in this editor");
          const items: any[] = Array.isArray(a.items) ? a.items : [];
          if (a.error && !items.length) throw new ToolError(String(a.error));
          const failed: any[] = Array.isArray(a.failed) ? a.failed : [];
          if (!items.length) throw new ToolError(`${e.op}: nothing could be laid along that path within the design rules${failed.length ? ": " + JSON.stringify(failed.slice(0, 12)) : ""}`);
          const ids: string[] = []; const have = segKeys(doc); let segs = 0, vias = 0;
          for (const i of items) {
            const net = i.netName ? boardNet(doc, i.netName) : null;
            const node = i.kind === "via" ? P.viaNode(doc, i.x, i.y, i.size, i.drill, net, i.span && i.span.length ? i.span : null) : P.segmentNode(doc, [i.x1, i.y1], [i.x2, i.y2], i.width, i.layer, net);
            const key = segKey(node); if (key && have.has(key)) continue; if (key) have.add(key);
            const c = added(doc, node); if (!c.netName && i.netName) c.netName = i.netName; changes.push(c); ids.push(c.id); if (i.kind === "via") vias++; else segs++;
          }
          const bus = a.bus || {};
          details.push({ [e.op]: { nets: a.total, routed: a.routed, segments: segs, vias, layer: bus.layer, bundle_width_mm: bus.width, gap_mm: bus.gap, order: bus.nets, centre_line: bus.centre,
            open_end: e.op === "route_multiple" ? !!a.open_end : undefined,
            members: a.members, unrouted: failed.length ? failed : undefined, notes: Array.isArray(a.notes) && a.notes.length ? a.notes : undefined,
            note: "start/end of a member: direct = a straight run and one 45 degree jog onto its lane; routed = finished by the autorouter; open = still to connect. Check with run_checks and render_view." } });
          lines.push({ kind: "add", text: `${e.op === "route_bus" ? "Route bus" : e.op === "route_multiple" ? "Route multiple tracks" : "Sketch route"} ${(bus.nets || []).join(", ") || "along the path"}: ${a.routed} of ${a.total} net${a.total === 1 ? "" : "s"}, ${segs} track segment${segs === 1 ? "" : "s"}${vias ? `, ${vias} via${vias === 1 ? "" : "s"}` : ""}${failed.length ? ` (${failed.length} left open)` : ""}`, ids });
          break;
        }
        case "sketch_place": {
          // footprints spread along a line or packed inside a loop (planSketch, the shared C++ core)
          pcbOnly(e.op); const P = PCB(); const R = (window as any).PcbAutoRouter; const a = e.__sketch as Record<string, any> | undefined;
          if (!a) throw new ToolError("the board engine is not available here: this server was built without it, or it could not start in this editor");
          if (a.error) throw new ToolError(String(a.error));
          if (!R || !R.placementChanges) throw new ToolError("the placement engine is not loaded in this editor");
          const cs: any[] = R.placementChanges(k, P, doc, a.placements || []); if (!cs.length) throw new ToolError("sketch_place: every footprint already stands where the path puts it, or none fits");
          const ids: string[] = []; for (const c of cs) { const it = doc.items.get(c.id); if (it) touch(it, e.op); changes.push(c); ids.push(c.id); }
          details.push({ sketch_place: { mode: a.mode, placed: (a.placements || []).map((q: any) => ({ ref: q.ref, x: q.x, y: q.y, rotation: q.rot })), unplaced: a.unplaced && a.unplaced.length ? a.unplaced : undefined, notes: a.notes && a.notes.length ? a.notes : undefined } });
          lines.push({ kind: "modify", text: `Place ${cs.length} footprint${cs.length === 1 ? "" : "s"} ${a.mode === "area" ? "inside the loop" : "along the line"}`, ids });
          break;
        }
        case "fill_zones": {
          pcbOnly(e.op); const F = (globalThis as any).KiCadFab; const P = PCB(); const res: any[] = e.__fill || [];
          const copper = doc.copper && doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"]; const ids: string[] = []; let outlines = 0, islands = 0;
          const scratch = Object.assign({}, doc, { items: new Map(doc.items) });
          for (const r of res) {
            const it = doc.items.get(r.id); if (!it) continue;
            for (const l of r.layers) { outlines += l.outlines.length; islands += l.islands ? l.islands.size : 0; }
            const node = F.filledZoneNode(it.node, r, copper, (n: any) => k.cloneNode(n));
            scratch.items.set(it.id, Object.assign({}, it, { node }));
            if (k.serialize(node) === k.serialize(it.node)) continue;
            touch(it, e.op); changes.push(modified(doc, it, node)); ids.push(it.id);
          }
          // what the fills leave open, counted on the board as it will be: the connections a pour was expected to make
          const open: Record<string, number> = {}; let left = 0;
          try { for (const l of P.ratsnest(scratch)) { open[l.name] = (open[l.name] || 0) + 1; left++; } } catch { /* the count is a courtesy */ }
          details.push({ fill_zones: { zones: res.length, refilled: ids.length, outlines, islands, unconnected: left, unconnected_by_net: left ? open : undefined } });
          if (!ids.length) throw new ToolError("the zones are already filled for the board as it stands");
          lines.push({ kind: "modify", text: `Fill ${res.length} zone${res.length === 1 ? "" : "s"}: ${outlines} filled area${outlines === 1 ? "" : "s"}${islands ? `, ${islands} isolated` : ""}${left ? `, ${left} connection${left === 1 ? "" : "s"} still open` : ""}`, ids });
          break;
        }
        case "set_rules": {
          const out: Record<string, number | string> = {}; const said: string[] = [];
          for (const [key, label] of RULE_KEYS) { const v = (e as any)[key]; if (v === undefined) continue; const n = num(v, key); if (n < 0 || n > 10) throw new ToolError(`${key} is in millimetres, between 0 and 10`); out[key] = n; said.push(`${label} ${fmt(n)} mm`); }
          if (!said.length) throw new ToolError("set_rules needs at least one of: " + RULE_KEYS.map((r) => r[0]).join(", "));
          const cls = typeof e.net_class === "string" && e.net_class ? e.net_class : "Default"; out.net_class = cls;
          rules = Object.assign(rules || {}, out);
          lines.push({ kind: "modify", text: `Board rules (net class ${cls}): ${said.join(", ")}`, ids: [] });
          break;
        }
        case "set_diff_pairs": {
          // Schematic Setup > Project > Differential Pairs: nets that are a pair whatever their names, written to the project's
          // net settings ("diff_pairs") when accepted; the router, the length tuner and the rules then treat them as a pair
          const rows: any[] = Array.isArray(e.pairs) ? e.pairs : null as any; if (!rows) throw new ToolError("set_diff_pairs: pairs is a list of {name?, p, n}: the positive and the negative net's full names; an empty list removes them all");
          const known = doc.type === "pcb" ? new Set<string>(Array.from((doc.nets as Map<number, string>).values())) : null; const seen = new Set<string>(); const out: { name: string; p: string; n: string }[] = [];
          for (const r of rows) {
            const p = r && typeof r.p === "string" ? r.p.trim() : "", n = r && typeof r.n === "string" ? r.n.trim() : "";
            if (!p || !n || p === n) throw new ToolError("set_diff_pairs: every pair needs p and n, two different net names");
            for (const net of [p, n]) { if (seen.has(net)) throw new ToolError(`set_diff_pairs: ${net} is in two pairs`); seen.add(net); if (known && !known.has(net)) throw new ToolError(`set_diff_pairs: the board has no net ${net} (list_nets gives the names)`); }
            out.push({ name: typeof r.name === "string" && r.name.trim() ? r.name.trim() : p, p, n });
          }
          const r = rules = rules || {}; const list = typeof r.pro_edits === "string" ? JSON.parse(r.pro_edits) : [];
          list.push({ path: ["net_settings", "diff_pairs"], value: out }); r.pro_edits = JSON.stringify(list);
          lines.push({ kind: "modify", text: out.length ? `Differential pairs by name: ${out.map((d) => `${d.name} (${d.p} / ${d.n})`).join(", ")}` : "Remove the differential pairs defined by name", ids: [] });
          details.push({ diff_pairs: { pairs: out, note: "These nets now route, tune and check as differential pairs (Route Differential Pair, the route edit with diff_pair, diff pair gap and skew rules). Nets ending in _P / _N or + / - are pairs without being listed." } });
          break;
        }
        case "set_rigid_flex": {
          // Place > Rigid-Flex > Rigid-Flex Setup: the flex stackups (copper layers, thicknesses, coverlay) and the checks'
          // settings, written to the project file (junction.rigid_flex) when accepted
          pcbOnly(e.op); const RF = PCB().rigidFlex; if (!RF) throw new ToolError("the rigid-flex tools are not loaded in this editor");
          const rows: any[] = Array.isArray(e.stackups) ? e.stackups : []; if (!rows.length) throw new ToolError("stackups is a list of {name, layers: copper layers of the board, copper_thickness?, core_thickness?, core_material?, coverlay_top?, coverlay_bottom?, dynamic?} in mm");
          for (const r of rows) {
            if (!r || typeof r.name !== "string" || !r.name.trim()) throw new ToolError("every flex stackup needs a name");
            const ls: unknown[] = Array.isArray(r.layers) ? r.layers : []; if (!ls.length) throw new ToolError(`flex stackup ${r.name}: layers are the copper layers that run through the flex`);
            for (const l of ls) if (!doc.copper.includes(l)) throw new ToolError(`flex stackup ${r.name}: ${l} is not a copper layer of this board (${doc.copper.join(", ")})`);
          }
          const was = RF.rigidFlexSettings(rfPro ?? (ed.proSettings || null));
          const merged = RF.rigidFlexSettings({ junction: { rigid_flex: Object.assign(RF.rigidFlexJson(was), { stackups: rows }, e.transition_clearance === undefined ? {} : { transition_clearance: num(e.transition_clearance, "transition_clearance") }) } });
          rfPro = { junction: { rigid_flex: RF.rigidFlexJson(merged) } };
          rules = Object.assign(rules || {}, { rigid_flex: JSON.stringify(rfPro.junction.rigid_flex) });
          for (const c of RF.syncFlexAreaChanges(doc, merged, new Map())) { changes.push(c); }
          lines.push({ kind: "modify", text: `Rigid-flex stackups: ${merged.stackups.map((t: any) => `${t.name} (${t.layers.join(", ")}, ${fmt(RF.flexThickness(t))} mm)`).join("; ")}`, ids: [] });
          break;
        }
        case "add_flex_area": {
          // a flex region, bend area or stiffener: a named rule area (KiCad keeps its copper rules; the rigid-flex
          // checks and outputs read the name), as Place > Rigid-Flex draws it
          pcbOnly(e.op); const RF = PCB().rigidFlex; if (!RF) throw new ToolError("the rigid-flex tools are not loaded in this editor");
          const area = String(e.area || ""); if (!["flex", "bend", "stiffener"].includes(area)) throw new ToolError("area is flex, bend or stiffener");
          const pts = points(e); if (pts.length < 3) throw new ToolError("points is the area's outline, three or more corners");
          const st = RF.rigidFlexSettings(rfPro ?? (ed.proSettings || null)); let name = "", stack: any = null, side: string | undefined;
          if (area === "flex") {
            const want = e.stackup === undefined ? (st.stackups[0] && st.stackups[0].name) : String(e.stackup);
            stack = st.stackups.find((t: any) => t.name === want) || null;
            if (!stack) throw new ToolError(st.stackups.length ? `there is no flex stackup "${want}" (the stackups are ${st.stackups.map((t: any) => t.name).join(", ")})` : "the board has no flex stackup yet: set_rigid_flex first, in the same or an earlier change");
            name = RF.flexName(stack.name);
          } else if (area === "bend") {
            const radius = num(e.radius, "radius"), angle = e.angle === undefined ? 90 : num(e.angle, "angle"), inner = e.inner === "bottom" ? "bottom" : "top";
            if (!(radius > 0) || !(angle > 0 && angle <= 360)) throw new ToolError("a bend needs radius > 0 mm and angle in (0, 360] degrees");
            name = RF.bendName({ radius, angle, inner });
          } else {
            side = e.side === "top" || e.side === "front" ? "top" : "bottom";
            const thickness = e.thickness === undefined ? 0.2 : num(e.thickness, "thickness"); if (!(thickness > 0)) throw new ToolError("thickness must be positive");
            name = RF.stiffenerName({ material: typeof e.material === "string" && e.material ? e.material : "FR4", thickness, side });
          }
          const node = RF.flexAreaNode(doc, pts.map((q) => [q[0], q[1]]), area, name, stack, side);
          const c = added(doc, node); changes.push(c);
          lines.push({ kind: "add", text: `Add ${area === "flex" ? "flex region" : area === "bend" ? "bend area" : "stiffener"} "${name}"`, ids: [c.id] });
          break;
        }
        case "add_cavity": {
          // Place > Embedded Components > Draw Cavity: a rule area named "Cavity: <floor> to <ceiling>, open|closed"
          // (pcb-tools/embedded.ts); the outline is points, or a rectangle around a part (ref) margin mm out
          pcbOnly(e.op); const EM = PCB().embedded; if (!EM) throw new ToolError("the embedded-component tools are not loaded in this editor");
          for (const c of cavityEdits(doc, e, EM)) { changes.push(c.change); lines.push({ kind: "add", text: c.text, ids: [c.change.id] }); }
          break;
        }
        case "embed": {
          // Place > Embedded Components > Place on Inner Layer: the parts' pads onto an inner copper layer, and (unless
          // cavity: false) a cavity cut around each, open to the side the part faces unless open: false
          pcbOnly(e.op); const EM = PCB().embedded; if (!EM) throw new ToolError("the embedded-component tools are not loaded in this editor");
          const layer = text(e.layer, "layer"); const refs: string[] = Array.isArray(e.refs) ? e.refs.map(String) : e.ref ? [String(e.ref)] : [];
          if (!refs.length) throw new ToolError("refs is the parts to embed");
          const cu = ["F.Cu", ...(doc.copper as string[]).filter((l: string) => /^In\d+\.Cu$/.test(l)).sort((a: string, b: string) => parseInt(a.slice(2), 10) - parseInt(b.slice(2), 10)), "B.Cu"];
          for (const ref of refs) {
            const it = one(target(doc, { op: e.op, ref }), e); if (it.kind !== "footprint") throw new ToolError(`${ref} is not a footprint`);
            touch(it, e.op);
            let c: any; try { c = EM.embedChange(doc, it.id, layer); } catch (err) { throw new ToolError(`${ref}: ${(err as Error).message}`); }
            changes.push(c); lines.push({ kind: "modify", text: `${ref}: onto ${layer} (embedded)`, ids: [it.id] });
            if (e.cavity !== false) {
              const up = it.layer !== "B.Cu", open = e.open !== false, i0 = cu.indexOf(layer);
              const spec = { floor: layer, ceiling: open ? (up ? "F.Cu" : "B.Cu") : (up ? cu[i0 - 1] : cu[i0 + 1]), open };
              const pts = EM.cavityAround(doc, it.id, e.margin === undefined ? 0.25 : num(e.margin, "margin"));
              let cc: any; try { cc = EM.addCavityChange(doc, pts, spec); } catch (err) { throw new ToolError(`${ref}: ${(err as Error).message}`); }
              const d = EM.cavityDepth(EM.stackGeometry(doc), spec);
              changes.push(cc); lines.push({ kind: "add", text: `${EM.cavityName(spec)} around ${ref}${d ? ` (${fmt(d.height)} mm of room)` : ""}`, ids: [cc.id] });
            }
          }
          break;
        }
        case "unembed": {
          // Place > Embedded Components > Return to Surface
          pcbOnly(e.op); const EM = PCB().embedded; if (!EM) throw new ToolError("the embedded-component tools are not loaded in this editor");
          const refs: string[] = Array.isArray(e.refs) ? e.refs.map(String) : e.ref ? [String(e.ref)] : [];
          if (!refs.length) throw new ToolError("refs is the embedded parts to put back on the surface");
          for (const ref of refs) {
            const it = one(target(doc, { op: e.op, ref }), e); touch(it, e.op);
            let c: any; try { c = EM.unembedChange(doc, it.id); } catch (err) { throw new ToolError(`${ref}: ${(err as Error).message}`); }
            changes.push(c); lines.push({ kind: "modify", text: `${ref}: back on the ${it.layer === "B.Cu" ? "bottom" : "top"} surface`, ids: [it.id] });
          }
          break;
        }
        case "set_embedded": {
          // Embedded Components Setup's checks, written to the project file (junction.embedded) when accepted
          pcbOnly(e.op); const EM = PCB().embedded; if (!EM) throw new ToolError("the embedded-component tools are not loaded in this editor");
          const was = EM.embeddedSettings(ed.proSettings || null), j = EM.embeddedJson(was); const said: string[] = [];
          for (const key of ["wall_clearance", "copper_clearance", "height_margin", "depth_tolerance"]) if (e[key] !== undefined) { const v = num(e[key], key); if (v < 0) throw new ToolError(`${key} is 0 or more mm`); j[key] = v; said.push(`${key.replace(/_/g, " ")} ${fmt(v)} mm`); }
          if (!said.length) throw new ToolError("give wall_clearance, copper_clearance, height_margin or depth_tolerance in mm");
          const r = rules = rules || {}; const list = typeof r.pro_edits === "string" ? JSON.parse(r.pro_edits) : [];
          list.push({ path: ["junction", "embedded"], value: j }); r.pro_edits = JSON.stringify(list);
          lines.push({ kind: "modify", text: `Embedded component checks: ${said.join(", ")}`, ids: [] });
          break;
        }
        case "add_item": {
          const trees = k.parseAll(text(e.sexpr, "sexpr"));
          if (trees.length !== 1 || !Array.isArray(trees[0])) throw new ToolError("sexpr must be exactly one item");
          let node = trees[0]; const kind = String(node[0]);
          if (!isSch && PCB() && PCB().assignNet) { const nn = PCB().assignNet.normalizeNet(doc, node); if (nn.error) throw new ToolError(nn.error); node = nn.node; }   // (net "GND") on a numbered board, a zone's net_name: in the board's own form
          const scratch = Object.assign({}, doc, { items: new Map() });
          if (!k.uuidOf(node)) node.push(["uuid", k.newUuid()]);
          if (doc.items.has(k.uuidOf(node))) throw new ToolError("that uuid is already in the document; leave the uuid out and one is assigned");
          let probe: any = null; try { probe = k.addItem(scratch, k.cloneNode(node)); } catch { /* reported below */ }
          if (!probe) throw new ToolError(`"${kind}" is not an item kind a ${isSch ? "schematic sheet" : "board"} holds, or the item is malformed`);
          const c = added(doc, node); changes.push(c);
          lines.push({ kind: "add", text: `Add ${kind.replace(/_/g, " ")}`, ids: [c.id] });
          break;
        }
        case "optimize_symbol": {
          schOnly(e.op);
          if (edits.length !== 1 || !!e.ref === !!e.id) throw new ToolError("Run optimize_symbol alone with one symbol ref or id.");
          const it = one(target(doc, e), e);
          const result = optimizeSymbol(doc, it);
          if (!result) throw new ToolError("No safe trim for this symbol. Only plain rectangular ICs with spare room on pin-free edges are supported.");
          touch(it, e.op);
          optimized = it.id;
          changes.push({ id: it.id, kind: "MODIFIED", typeName: SCH()._.typeNameFor(it), sexpr: result.sexpr });
          lines.push({ kind: "modify", text: result.summary, ids: [it.id] });
          break;
        }
        case "format_schematic": {
          schOnly(e.op);
          if (edits.length !== 1) throw new ToolError("Run format_schematic separately after drawing.");
          const formatted = formatSchematic(doc);
          for (const [id, node] of formatted) {
            const it = doc.items.get(id); touch(it, e.op);
            changes.push(node ? modified(doc, it, node) : removed(doc, it));
          }
          if (formatted.size) lines.push({ kind: "modify", text: `Tidy ${formatted.size} items without changing connections or part data`, ids: [...formatted.keys()] });
          break;
        }
        case "add_divider": {
          schOnly(e.op);
          const x0 = num(e.x0, "x0"), y0 = num(e.y0, "y0"), x1 = num(e.x1, "x1"), y1 = num(e.y1, "y1");
          if ((x0 === x1) === (y0 === y1)) throw new ToolError("A divider needs distinct points on one row or column.");
          dividers.push([x0, y0, x1, y1]);
          break;
        }
        case "add_rectangle": {
          schOnly(e.op); const x0 = num(e.x0, "x0"), y0 = num(e.y0, "y0"), x1 = num(e.x1, "x1"), y1 = num(e.y1, "y1");
          if (Math.abs(x1 - x0) < 1 || Math.abs(y1 - y0) < 1) throw new ToolError("a rectangle needs two opposite corners at least a millimetre apart");
          const style = e.style === undefined ? "dash" : String(e.style);
          if (!["default", "solid", "dash", "dot", "dash_dot", "dash_dot_dot"].includes(style)) throw new ToolError("style is solid, dash, dot, dash_dot or dash_dot_dot");
          if (style === "dash" && e.width === undefined) {
            dividers.push([x0, y0, x1, y0], [x1, y0, x1, y1], [x1, y1, x0, y1], [x0, y1, x0, y0]);
            break;
          }
          const node = SCH()._.rectangleNode([x0, y0], [x1, y1]); const st = k.kid(node, "stroke");
          if (st) { const ty = k.kid(st, "type"); if (ty) ty[1] = style; if (e.width !== undefined) { const wd = k.kid(st, "width"); if (wd) wd[1] = r4(num(e.width, "width")); } }
          const c = added(doc, node); changes.push(c);
          lines.push({ kind: "add", text: `Add frame (${fmt(Math.min(x0, x1))}, ${fmt(Math.min(y0, y1))}) to (${fmt(Math.max(x0, x1))}, ${fmt(Math.max(y0, y1))})`, ids: [c.id] });
          break;
        }
        case "autoplace_fields": {
          // KiCad's Autoplace Fields (O): reference and value beside the body, on the side with the fewest pins and nothing in the way
          schOnly(e.op); const s = SCH(); const want = Array.isArray(e.refs) && e.refs.length ? new Set(e.refs.map((r: unknown) => String(r).toLowerCase())) : null;
          const within = Array.isArray(e.within) && e.within.length === 4 ? e.within.map((v: unknown) => num(v, "within")) : null;
          const ids: string[] = [], placed = new Map<string, any>();
          for (const it of Array.from(doc.items.values()) as any[]) {
            if (it.kind !== "symbol" || touched.has(it.id) || s._.isLockedNode(it.node)) continue;
            if (want && !want.has(String(it.ref || "").toLowerCase())) continue;
            if (!want && !e.power && /^#/.test(it.ref || "")) continue;
            if (within && !(it.x >= within[0] && it.x <= within[2] && it.y >= within[1] && it.y <= within[3])) continue;
            let node: any = null; try { node = s._.autoplaceNode(doc, it, { manual: true, compactPower: true }); } catch { node = null; }
            if (node) placed.set(it.id, node);
          }
          arrangeNewItems(doc, placed, changes);
          for (const [id, node] of placed) {
            const it = doc.items.get(id);
            if (k.serialize(node) === k.serialize(it.node)) continue;
            touch(it, e.op); changes.push(modified(doc, it, node)); ids.push(it.id);
          }
          if (want && !ids.length && e.refs.some((r: unknown) => !findByRef(doc, String(r)).length)) throw new ToolError(`no component ${e.refs.find((r: unknown) => !findByRef(doc, String(r)).length)} on the open document`);
          lines.push({ kind: "modify", text: `Autoplace the fields of ${ids.length} symbol${ids.length === 1 ? "" : "s"}`, ids });
          break;
        }
        case "clear_fields": {
          // the look a person takes after Autoplace Fields: a reference or value still drawn over a label, a wire or a part moves to the nearest clear spot
          schOnly(e.op); const within = Array.isArray(e.within) && e.within.length === 4 ? e.within.map((v: unknown) => num(v, "within")) : undefined;
          const by = new Map<string, { field: string; dx: number; dy: number }[]>();
          const scope = { refs: Array.isArray(e.refs) ? e.refs.map(String) : undefined, within };
          const shifts = e.snug && e.inline ? passiveFieldShifts(doc, scope)
            : e.snug ? snugFieldShifts(doc, scope) : e.inline ? inlineFieldShifts(doc, scope.refs || [], within)
            : fieldShifts(doc, { ...scope, power: e.power === true });
          for (const f of shifts) { if (!by.has(f.id)) by.set(f.id, []); by.get(f.id)!.push(f); }
          const ids: string[] = [];
          for (const [id, moves] of by) {
            const it = doc.items.get(id); if (!it || touched.has(it.id)) continue; const node = k.cloneNode(it.node); let any = false;
            for (const m of moves) { const p = k.kids(node, "property").find((q: any) => k.str(q[1]) === m.field); const at = p && k.kid(p, "at"); if (!at) continue; at[1] = r4(k.num(at[1]) + m.dx); at[2] = r4(k.num(at[2]) + m.dy); any = true; }
            if (!any) continue; touch(it, e.op); changes.push(modified(doc, it, node)); ids.push(it.id);
          }
          if (ids.length) lines.push({ kind: "modify", text: `Move the fields of ${ids.length} symbol${ids.length === 1 ? "" : "s"} clear of what they were drawn over`, ids });      // nothing moved is not an edit worth a line in the history
          break;
        }
        case "cleanup": {
          // KiCad's Cleanup Tracks & Vias: collinear and doubled segments become one, a via on top of another goes, a track wholly inside a pad goes
          pcbOnly(e.op); const P = PCB(); if (!P.cleanupPlan) throw new ToolError("the track clean-up is not loaded in this editor");
          const plan = P.cleanupPlan(doc, { shorts: e.shorts === true, vias: e.vias !== false, merge: e.merge !== false, dangling: e.dangling === true, danglingVias: e.dangling === true, inPads: e.in_pads === true });
          const ids: string[] = []; const by: Record<string, number> = {};
          for (const { item, node } of plan.replace) { if (touched.has(item.id) || plan.remove.has(item.id)) continue; touch(item, e.op); changes.push(modified(doc, item, node)); ids.push(item.id); }
          let gone = 0; for (const id of plan.remove) { const it = doc.items.get(id); if (!it || touched.has(id)) continue; touch(it, e.op); changes.push(removed(doc, it)); ids.push(id); gone++; }
          for (const it of plan.items) by[it.code] = (by[it.code] || 0) + 1;
          if (!ids.length) throw new ToolError("the tracks and vias are clean already: nothing to merge or remove");
          lines.push({ kind: "modify", text: `Clean up tracks and vias: ${gone} removed, ${plan.replace.length} merged or shortened`, ids });
          details.push({ cleanup: { removed: gone, changed: plan.replace.length, by_kind: by } });
          break;
        }
        case "silkscreen": {
          // the last pass of a layout: every reference readable beside its part and on nothing, net names beside connector pins
          pcbOnly(e.op);
          const plan = planSilk(doc, { size: typeof e.size === "number" ? e.size : undefined, minSize: typeof e.min_size === "number" ? e.min_size : undefined,
            refs: Array.isArray(e.refs) ? e.refs.map(String) : undefined, unhide: e.unhide === true, keepRefs: e.references === false,
            pinLabels: e.pin_labels === true ? true : Array.isArray(e.pin_labels) ? e.pin_labels.map(String) : false,
            mark: Array.isArray(e.mark) && e.mark.every((l: unknown) => Array.isArray(l)) ? { shapes: e.mark.map((l: unknown[]) => l.map(String)), size: typeof e.mark_size === "number" ? e.mark_size : undefined, layer: typeof e.layer === "string" ? e.layer : undefined } : undefined });
          const ids: string[] = [];
          for (const [id, node] of plan.nodes) { const it = doc.items.get(id); if (!it || touched.has(id)) continue; touch(it, e.op); changes.push(modified(doc, it, node)); ids.push(id); }
          for (const node of plan.adds) { const c = added(doc, node); changes.push(c); ids.push(c.id); }
          const rp = plan.report; const nl = Object.values(rp.pin_labels).reduce((n, l) => n + l.length, 0);
          lines.push({ kind: "modify", text: `Silkscreen: ${rp.references} reference${rp.references === 1 ? "" : "s"} placed clear of pads, other silkscreen, other parts and the edge (${Object.keys(rp.resized).length} made smaller, ${rp.turned.length} turned, ${rp.hidden.length} hidden)${nl ? `, ${nl} pin name${nl === 1 ? "" : "s"} printed` : ""}`, ids });
          details.push({ silkscreen: rp });
          break;
        }
        case "assign_models": {
          // a part whose own 3D model KiCad's library does not have gets the closest model it does have written into its footprint
          pcbOnly(e.op); const plan: any[] = Array.isArray(e.__models) ? e.__models : [];
          const only = Array.isArray(e.refs) ? new Set(e.refs.map(String)) : null; const loose = e.similar !== false;
          const ids: string[] = []; const done: { ref: string; model: string; match: string }[] = []; const left: { ref: string; reason: string }[] = [];
          for (const p of plan) {
            const it = doc.items.get(p.it.id); if (!it || (only && !only.has(it.ref))) continue;
            if (p.state === "none") { left.push({ ref: it.ref || "?", reason: p.reason || "no model comes close" }); continue; }
            if (p.state !== "replaced" || !p.replacement) continue;
            if (!loose && p.replacement.match === "similar") { left.push({ ref: it.ref || "?", reason: `only a similar part's model is there (${p.replacement.library}/${p.replacement.name})` }); continue; }
            if (touched.has(it.id)) continue;
            const path = "${KICAD10_3DMODEL_DIR}/" + `${p.replacement.library}.3dshapes/${p.replacement.name}.step`;
            const node = k.cloneNode(it.node); const [wl, wn] = String(p.wanted || "").split("/");
            // the entry that names the missing model keeps its offset, scale and rotation and takes the new path
            const old = k.kids(node, "model").find((m: any) => { const s = k.str(m[1]).replace(/\\/g, "/"); return !!wl && s.includes(`${wl}.3dshapes/${wn}.`); });
            if (old) old[1] = k.parse(`(model ${JSON.stringify(path)})`)[1];
            else node.push(k.parse(`(model ${JSON.stringify(path)} (offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))`));
            touch(it, e.op); changes.push(modified(doc, it, node)); ids.push(it.id);
            done.push({ ref: it.ref || "?", model: `${p.replacement.library}/${p.replacement.name}`, match: p.replacement.match });
          }
          if (!ids.length) { if (e.if_needed === true) { details.push({ assign_models: { assigned: [], without_model: left } }); break; } throw new ToolError(left.length ? `no replacement model was found: ${left.slice(0, 6).map((l) => `${l.ref} (${l.reason})`).join("; ")}` : "every part already shows its own 3D model"); }
          lines.push({ kind: "modify", text: `3D models: ${done.length} part${done.length === 1 ? "" : "s"} given the closest model of KiCad's library (${done.slice(0, 4).map((d) => d.ref).join(", ")}${done.length > 4 ? ", ..." : ""})`, ids });
          details.push({ assign_models: { assigned: done, without_model: left } });
          break;
        }
        case "migrate_wrl_models": {
          // Tools > Migrate 3D Models' load notice: each VRML reference whose file is missing takes the STEP model of the
          // same name; the ones with none were found or converted to STEP on the server first (planWrlEdit).  Only the
          // footprints' model file names change.
          pcbOnly(e.op); const plan = e.__wrl as { replacements: [string, string][]; found: { file: string; status: string; path?: string; source: string; detail?: string }[]; left: string[] } | undefined;
          if (!plan) throw new ToolError("the 3D models could not be looked at");
          const repl = new Map(plan.replacements); const only = Array.isArray(e.refs) ? new Set(e.refs.map(String)) : null;
          const ids: string[] = []; let rewritten = 0;
          for (const it of doc.items.values()) {
            if (it.kind !== "footprint" || (only && !only.has(it.ref || "")) || touched.has(it.id)) continue;
            if (!k.kids(it.node, "model").some((m: any) => repl.has(k.str(m[1])))) continue;
            const node = k.cloneNode(it.node);
            for (const m of k.kids(node, "model")) { const to = repl.get(k.str(m[1])); if (to) { m[1] = k.parse(`(model ${JSON.stringify(to)})`)[1]; rewritten++; } }
            touch(it, e.op); changes.push(modified(doc, it, node)); ids.push(it.id);
          }
          const result = { rewritten, replaced: plan.replacements.map(([from, to]) => ({ from, to })), found: plan.found, still_missing: plan.left };
          if (!ids.length) { if (e.if_needed === true || !plan.left.length) { details.push({ migrate_wrl_models: result }); break; } throw new ToolError(`no STEP model was found for ${plan.left.slice(0, 6).join(", ")}: ${plan.found.filter((f) => f.status === "not_found").map((f) => f.detail).filter(Boolean).slice(0, 3).join("; ") || "nothing of that name"}`); }
          lines.push({ kind: "modify", text: `3D models: ${rewritten} WRL reference${rewritten === 1 ? "" : "s"} pointed at STEP models${plan.found.length ? ` (${plan.found.filter((f) => f.status !== "not_found").length} found or converted)` : ""}`, ids });
          details.push({ migrate_wrl_models: result });
          break;
        }
        case "align_models": {
          // a 3D model whose pins miss the pads (checked at pin 1 and the pad farthest from it) takes the turn that lands it
          pcbOnly(e.op); const plan = e.__fit as import("./model-fit").FitPlan | undefined;
          if (!plan) throw new ToolError("the 3D models could not be loaded here");
          const ids: string[] = []; const turned: { ref: string; model: string; turn: number }[] = []; const left: { ref: string; model: string; off: unknown }[] = [];
          const byId = new Map<string, typeof plan.misaligned>();
          for (const row of plan.misaligned) { if (row.turn === null) { left.push({ ref: row.ref, model: row.model, off: row.off }); continue; } byId.set(row.id, [...(byId.get(row.id) || []), row]); }
          if (e.fix !== false) for (const [id, rows] of byId) {
            const it = doc.items.get(id); if (!it || touched.has(id)) continue;
            const node = k.cloneNode(it.node);
            const shown = k.kids(node, "model").filter((m: any) => { const h = k.kid(m, "hide"); return !h || k.str(h[1]) === "no"; });
            for (const row of rows) {
              const m = shown[row.index]; if (!m) continue;
              let rot = k.kid(m, "rotate"); if (!rot) { rot = k.parse("(rotate (xyz 0 0 0))"); m.push(rot); }
              let xyz = k.kid(rot, "xyz"); if (!xyz) { xyz = ["xyz", 0, 0, 0]; rot.push(xyz); }
              const z = ((k.num(xyz[3]) + row.turn! + 180) % 360 + 360) % 360 - 180; xyz[3] = z;
              turned.push({ ref: row.ref, model: row.model, turn: row.turn! });
            }
            touch(it, e.op); changes.push(modified(doc, it, node)); ids.push(id);
          }
          if (ids.length) lines.push({ kind: "modify", text: `3D models turned onto their pads: ${turned.slice(0, 5).map((t) => `${t.ref} ${t.turn}°`).join(", ")}${turned.length > 5 ? ", ..." : ""}`, ids });
          details.push({ align_models: { checked: plan.checked, aligned: plan.aligned, turned, misaligned: e.fix === false ? plan.misaligned.map((r) => ({ ref: r.ref, model: r.model, off: r.off, turn: r.turn })) : left, not_loaded: plan.not_loaded, note: plan.note } });
          break;
        }
        case "align": {
          // Align / Distribute (tools/smart-guides.ts alignOffsets): edges, centres, pins / pads in a line, equal gaps
          const MODES: string[] = ALIGN_MODES;
          const mode = String(e.mode || ""); if (!MODES.includes(mode)) throw new ToolError(`mode is one of ${MODES.join(", ")}`);
          const names: string[] = (Array.isArray(e.refs) ? e.refs : []).map(String).concat((Array.isArray(e.ids) ? e.ids : []).map(String));
          const items = names.map((n) => one(target(doc, doc.items.has(n) ? { op: "align", id: n } as Edit : { op: "align", ref: n } as Edit), e));
          const geo = (it: any) => { const t = doc.type === "sch" ? SCH()._.smartDrag.schGuideTarget(doc, it) : PCB().smartMove.boardGuideTarget(it); if (!t) throw new ToolError(`${nameOf(it)} has no outline to align`); return { id: it.id, box: t.box, points: t.points }; };
          const to = e.to ? one(target(doc, doc.items.has(String(e.to)) ? { op: "align", id: String(e.to) } as Edit : { op: "align", ref: String(e.to) } as Edit), e) : null;
          const group = mode.startsWith("group_");
          if (items.length < (mode.startsWith("distribute") ? 3 : to || group ? 1 : 2)) throw new ToolError(mode.startsWith("distribute") ? "distribute needs three or more items" : "give two or more refs (the first is the reference), or refs and to");
          // group_*: the items as one block, to `to`, else to the board outline (Edge.Cuts) / the page inside its margins
          let frame: number[] | null = null;
          if (group && !to) {
            if (doc.type === "sch") { const pg = (doc as any).page, su = ((doc as any).drawingSheet && (doc as any).drawingSheet.setup) || { left: 10, right: 10, top: 10, bottom: 10 }; if (pg) frame = [su.left, su.top, pg[0] - su.right, pg[1] - su.bottom]; }
            else for (const it of doc.items.values()) { if (!/^gr_/.test(it.kind) || !it.bbox) continue; const l = k.kid(it.node, "layer"); if (!l || k.str(l[1]) !== "Edge.Cuts") continue; frame = frame ? [Math.min(frame[0], it.bbox[0]), Math.min(frame[1], it.bbox[1]), Math.max(frame[2], it.bbox[2]), Math.max(frame[3], it.bbox[3])] : it.bbox.slice(); }
            if (!frame) throw new ToolError(doc.type === "sch" ? "the sheet has no page size to align to" : "the board has no outline (Edge.Cuts) to align to; give `to`");
          }
          const offs = alignOffsets(items.map(geo), mode as AlignMode, to ? geo(to) : null, frame);
          const moved: string[] = [];
          for (const it of items) {
            let d = offs.get(it.id); if (!d || touched.has(it.id)) continue;
            // the schematic keeps pins on the 1.27 mm connection grid
            if (doc.type === "sch" && (group || geo(it).points?.length)) d = [Math.round(d[0] / 1.27) * 1.27, Math.round(d[1] / 1.27) * 1.27];
            if (Math.abs(d[0]) < 1e-6 && Math.abs(d[1]) < 1e-6) continue;
            touch(it, e.op); const node = k.cloneNode(it.node);
            if (doc.type === "sch") SCH()._.shiftNode(it.kind, node, r4(d[0]), r4(d[1])); else PCB().translateNode(node, r4(d[0]), r4(d[1]));
            changes.push(modified(doc, it, node)); moved.push(it.id);
          }
          if (!moved.length) { if (e.if_needed === true) break; throw new ToolError("those items are already aligned that way"); }
          lines.push({ kind: "modify", text: `Align ${moved.length} item${moved.length === 1 ? "" : "s"} (${mode.replace("_", " ")})${to ? ` to ${nameOf(to)}` : ""}`, ids: moved });
          break;
        }
        case "measure": {
          // a measurement between two parts (Figma's redline): an orthogonal dimension across the gap between them
          if (doc.type === "sch") throw new ToolError("measure is for the board (a schematic has no dimensions)");
          const names: string[] = (Array.isArray(e.refs) ? e.refs : []).map(String).concat((Array.isArray(e.ids) ? e.ids : []).map(String));
          const items = names.map((n) => one(target(doc, doc.items.has(n) ? { op: "measure", id: n } as Edit : { op: "measure", ref: n } as Edit), e));
          if (items.length !== 2) throw new ToolError("measure takes exactly two refs (or ids)");
          const node = PCB().measureBetweenNode(doc, items.map((it: any) => it.id), typeof e.layer === "string" && e.layer ? e.layer : "Cmts.User");
          if (!node) throw new ToolError("those items have no outline to measure between");
          const c = added(doc, node); changes.push(c);
          lines.push({ kind: "add", text: `Measure between ${items.map(nameOf).join(" and ")}`, ids: [c.id] });
          break;
        }
        case "net_pattern": {
          // Appearance > Nets, right-click > Striped / Dashed / Dotted Tracks (ours): a pattern over the net's tracks,
          // kept in the project's net settings (junction_net_patterns) so everyone sees it
          pcbOnly(e.op); const name = text(e.net, "net"); const pat = e.pattern === null || e.pattern === undefined || e.pattern === "solid" || e.pattern === "none" ? null : String(e.pattern);
          if (pat && !["stripes", "dashes", "dots"].includes(pat)) throw new ToolError("pattern is stripes, dashes, dots or solid");
          const r = rules = rules || {}; const list: { path: string[]; value: any }[] = typeof r.pro_edits === "string" ? JSON.parse(r.pro_edits) : [];
          const path = ["net_settings", "junction_net_patterns"]; const prev = list.filter((x) => x.path.join("/") === path.join("/")).pop();
          let cur: Record<string, string> = {}; if (prev) cur = Object.assign({}, prev.value); else { try { const j = JSON.parse(String(ed.proSettings || "{}")); const m = j && j.net_settings && j.net_settings.junction_net_patterns; if (m && typeof m === "object") cur = Object.assign({}, m); } catch { /* no project file */ } }
          if (pat) cur[name] = pat; else delete cur[name];
          list.push({ path, value: cur }); r.pro_edits = JSON.stringify(list);
          lines.push({ kind: "modify", text: pat ? `Draw net ${name}'s tracks ${pat === "stripes" ? "striped" : pat === "dashes" ? "dashed" : "dotted"}` : `Draw net ${name}'s tracks solid`, ids: [] });
          break;
        }
        case "draw_order": {
          // Edit > Draw Order (ours, editor/draw-order.ts): stacking within a layer, kept in the project file
          // (board.junction_draw_order) so everyone sees the same order
          pcbOnly(e.op); const how = String(e.move || "");
          if (!["front", "back", "forward", "backward"].includes(how)) throw new ToolError("move is front, back, forward or backward");
          const ids: string[] = (Array.isArray(e.ids) ? e.ids : e.id ? [e.id] : []).map(String);
          if (!ids.length) throw new ToolError("give ids of the board items to restack (get_items lists them)");
          for (const id of ids) { const it = doc.items.get(id); if (!it) throw new ToolError(`no item ${id}`); if (it.kind === "footprint") throw new ToolError(`${nameOf(it)} is a footprint: draw order is for shapes, text, images, tracks and zones`); }
          const r = rules = rules || {}; const list: { path: string[]; value: any }[] = typeof r.pro_edits === "string" ? JSON.parse(r.pro_edits) : [];
          const path = ["board", "junction_draw_order"]; const prev = list.filter((x) => x.path.join("/") === path.join("/")).pop();
          let cur: Record<string, number> = {}; if (prev) cur = Object.assign({}, prev.value); else { try { cur = ranksFromProject(JSON.parse(String(ed.proSettings || "{}"))); } catch { /* no project file */ } }
          const next = pruneRanks(moveDrawOrder(doc.items.values(), cur, ids, how as DrawOrderMove), (id) => doc.items.has(id));
          if (JSON.stringify(next) === JSON.stringify(cur)) throw new ToolError(how === "front" || how === "forward" ? "those items are in front already" : "those items are at the back already");
          list.push({ path, value: next }); r.pro_edits = JSON.stringify(list);
          lines.push({ kind: "modify", text: `${how === "front" ? "Bring to front" : how === "back" ? "Send to back" : how === "forward" ? "Bring forward" : "Send backward"}: ${ids.length} item${ids.length === 1 ? "" : "s"}`, ids });
          break;
        }
        case "channel_flags": {
          // ours: Tools > Variants > Per-Channel Population (canvas/variant-model.ts setChannelFlags): Do Not Populate /
          // Exclude from BOM of one channel's part (the reference that sheet instance gives it) in a design variant
          schOnly(e.op); const ref = text(e.ref, "ref"); const variant = typeof e.variant === "string" ? e.variant : "";
          if (e.dnp === undefined && e.exclude_from_bom === undefined) throw new ToolError("give dnp and/or exclude_from_bom (true or false)");
          let hit: any = null, path: string | null = null;
          for (const it of doc.items.values()) { if (it.kind !== "symbol") continue; const p = VM.instancePathOfRef(it.node, ref); if (p) { hit = it; path = p; break; } }
          if (!hit || !path) throw new ToolError(`no part ${ref} on this sheet (a channel's part carries the reference of its sheet instance, as get_bom lists it)`);
          touch(hit, e.op);
          const flags: any = {}; if (e.dnp !== undefined) flags.dnp = e.dnp === true; if (e.exclude_from_bom !== undefined) flags.excludedFromBOM = e.exclude_from_bom === true;
          const r = VM.setChannelFlags(hit.node, variant, path, flags, typeof doc.version === "number" ? doc.version : null);
          if (r.error) throw new ToolError(`${ref}: ${r.error}`);
          changes.push(modified(doc, hit, r.node));
          const what = [flags.dnp !== undefined ? (flags.dnp ? "do not populate" : "populate") : "", flags.excludedFromBOM !== undefined ? (flags.excludedFromBOM ? "exclude from BOM" : "include in BOM") : ""].filter(Boolean).join(", ");
          lines.push({ kind: "modify", text: `${ref}: ${what}${variant && !VM.isDefaultVariant(variant) ? ` in variant ${variant}` : ""} (this channel only)`, ids: [hit.id] });
          break;
        }
        case "annotate": {
          // Tools > Annotate Schematic on this sheet (sch-tools/annotate.ts): new symbols numbered, or with reset every one;
          // a locked symbol keeps its reference on a reset unless keep_locked is false (ours)
          schOnly(e.op); const S2 = SCH(); if (!S2 || !S2.annotateChanges) throw new ToolError("the schematic tools are still loading");
          const reset = e.reset === true; const order = e.order === "y" ? "y" : "x";
          const ch: any[] = S2.annotateChanges(doc, { keep: !reset, order, start: typeof e.start === "number" ? Math.max(0, Math.trunc(e.start)) : 0, keepLocked: e.keep_locked !== false, refPrefix: typeof e.ref_prefix === "string" ? e.ref_prefix : undefined });
          if (!ch.length) throw new ToolError(reset ? "annotating again changes no reference" : "every symbol on this sheet is annotated already (reset: true renumbers them)");
          for (const c of ch) { const it = doc.items.get(c.id); if (it) touch(it, e.op); changes.push(c); }
          lines.push({ kind: "modify", text: `Annotate ${ch.length} symbol${ch.length === 1 ? "" : "s"}${reset ? " (reset" + (e.keep_locked !== false ? ", locked symbols kept)" : ")") : ""}`, ids: ch.map((c: any) => c.id) });
          break;
        }
        case "set_net": {
          // Route > Assign Net by Clicking (tools/pcb-tools/assign-net.ts): tracks, vias, zones and copper shapes onto a net
          pcbOnly(e.op); const AN = PCB().assignNet; const name = e.net === undefined || e.net === null ? "" : String(e.net);
          const net = AN.boardNetByName(doc, name); if (!net) throw new ToolError(`the board has no net named ${name} (list_nets lists them)`);
          const ids: string[] = (Array.isArray(e.ids) ? e.ids : e.id ? [e.id] : []).map(String);
          if (!ids.length) throw new ToolError("give ids of the tracks, vias, zones or copper shapes (get_items lists them)");
          const items = ids.map((id) => { const it = doc.items.get(id); if (!it) throw new ToolError(`no item ${id}`); if (!AN.takesNet(it)) throw new ToolError(`${nameOf(it)} cannot take a net (tracks, vias, zones and shapes on copper do; a pad's net comes from the schematic)`); if (touched.has(it.id)) throw new ToolError(`${nameOf(it)} is already changed in this call`); return it; });
          const ch = AN.assignNetChanges(doc, items.map((it: any) => it.id), net);
          if (!ch.length) { if (e.if_needed === true) break; throw new ToolError(`those items are on ${name || "no net"} already`); }
          for (const c of ch) { const it = doc.items.get(c.id); if (it) touch(it, e.op); changes.push(c); }
          lines.push({ kind: "modify", text: `Put ${ch.length} item${ch.length === 1 ? "" : "s"} on ${name ? `net ${name}` : "no net"}`, ids: ch.map((c: any) => c.id) });
          break;
        }
        case "star_net_tie": {
          // ours: Place > Star Net Tie (tools/pcb-tools/star-net-tie.ts): nets joined at one point by a board-only net-tie footprint
          pcbOnly(e.op); const ST = PCB().starNetTie; const nets: string[] = Array.isArray(e.nets) ? e.nets.map(String) : [];
          if (!Array.isArray(e.at) || e.at.length < 2) throw new ToolError("at is the star point [x, y] in mm");
          const at: [number, number] = [num(e.at[0], "at"), num(e.at[1], "at")];
          const o: any = { nets, at, layer: e.layer === "B.Cu" ? "B.Cu" : "F.Cu" };
          for (const kk of ["arm", "width", "pad", "angle"]) if (e[kk] !== undefined) o[kk] = num(e[kk], kk);
          if (e.ref) o.ref = String(e.ref);
          const t = ST.starNetTieText(doc, o); if (t.error) throw new ToolError(t.error);
          changes.push(added(doc, K().parse(t.text)));
          lines.push({ kind: "add", text: `Star net tie ${t.ref} joining ${nets.join(", ")} at (${at[0]}, ${at[1]}) on ${o.layer}`, ids: [] });
          break;
        }
        case "free_pad": {
          // ours: Place > Free Pad (tools/pcb-tools/free-pad.ts): one pad with no component, a board-only footprint
          pcbOnly(e.op); const FP = PCB().freePad;
          const x = num(e.x, "x"), y = num(e.y, "y");
          const o: any = { at: [x, y], layer: e.layer === "B.Cu" ? "B.Cu" : "F.Cu" };
          if (Array.isArray(e.size)) o.size = [num(e.size[0], "size"), num(e.size[1], "size")]; else if (e.size !== undefined) o.size = num(e.size, "size");
          if (e.drill !== undefined) o.drill = num(e.drill, "drill");
          for (const kk of ["shape", "net", "ref"]) if (e[kk] !== undefined && e[kk] !== null) o[kk] = String(e[kk]);
          const t = FP.freePadText(doc, o); if (t.error) throw new ToolError(t.error);
          changes.push(added(doc, K().parse(t.text)));
          lines.push({ kind: "add", text: `Free pad ${t.ref} at (${x}, ${y})${o.drill ? ` drilled ${o.drill} mm` : ` on ${o.layer}`}${o.net ? ` on net ${o.net}` : ""}`, ids: [] });
          break;
        }
        case "pad_delays": {
          // ours: File > Import > Pad-to-Die Delays (canvas/pin-planning.ts): a package delay / length table, or the values
          // given, onto one footprint's pads as (die_delay ps) / (die_length mm)
          pcbOnly(e.op); const it = one(target(doc, e), e); if (!it || it.kind !== "footprint") throw new ToolError("ref names a footprint");
          let rows: PP.PadDelay[] = [];
          if (typeof e.csv === "string" && e.csv.trim()) { const t = PP.readTable(e.csv); if (!t) throw new ToolError("csv has no pin or ball column"); rows = PP.padDelays(t); }
          else if (Array.isArray(e.delays)) rows = e.delays.map((d: any) => ({ number: String(d && d.pad !== undefined ? d.pad : ""), delayPs: d && d.delay_ps !== undefined ? num(d.delay_ps, "delay_ps") : undefined, lengthMm: d && d.length_mm !== undefined ? num(d.length_mm, "length_mm") : undefined })).filter((d: PP.PadDelay) => d.number);
          else throw new ToolError("give csv (a delay / length table) or delays [{pad, delay_ps?, length_mm?}]");
          if (!rows.length) throw new ToolError("the table gives no pad delays or lengths");
          touch(it, e.op);
          const node = k.cloneNode(it.node); const r = PP.applyPadDelays(node, rows, { clear: e.clear === true });
          if (!r.pads && !e.clear) throw new ToolError(`none of the pads listed are on ${it.ref || "the footprint"}`);
          changes.push(modified(doc, it, node));
          lines.push({ kind: "modify", text: `${it.ref || "Footprint"}: pad-to-die values on ${r.pads} pad${r.pads === 1 ? "" : "s"}${r.missing.length ? ` (${r.missing.length} listed pads not on it)` : ""}`, ids: [it.id] });
          break;
        }
        case "keepout": {
          // ours: shapes as keep-outs (tools/pcb-tools/keepout-shapes.ts, canvas/keepout-layer.ts): existing shapes moved to
          // the keep-out layer, or a new rectangle / circle / polygon / line drawn on it; the layer is made when missing
          pcbOnly(e.op); const KS = PCB().keepoutShapes; const k = K(); const target = e.target === undefined || e.target === null ? "all" : String(e.target);
          const ids: string[] = (Array.isArray(e.ids) ? e.ids : e.id ? [e.id] : []).map(String);
          if (ids.length) {
            for (const id of ids) { const it = doc.items.get(id); if (!it) throw new ToolError(`no item ${id}`); if (touched.has(id)) throw new ToolError(`${nameOf(it)} is already changed in this call`); }
            const r = KS.useAsKeepoutChanges(doc, ids, target); if (r.error) throw new ToolError(r.error);
            for (const c of r.changes) { const it = doc.items.get(c.id); if (it) touch(it, e.op); changes.push(c); }
            lines.push({ kind: "modify", text: `${r.moved} shape${r.moved === 1 ? "" : "s"} to the keep-out layer ${r.layer}${r.created ? " (new)" : ""}`, ids });
            break;
          }
          const got = KS.keepoutLayerChange(doc, target); if (got.error) throw new ToolError(got.error);
          const w = e.width === undefined ? 0.1 : num(e.width, "width"); const r4k = (v: number) => Math.round(v * 1e4) / 1e4; const L = JSON.stringify(got.layer);
          const stroke = `(stroke (width ${r4k(w)}) (type solid))`; let sx = "";
          const P2 = (p: any, what: string): number[] => { if (!Array.isArray(p) || p.length < 2) throw new ToolError(`${what} points are [x, y] pairs in mm`); return [num(p[0], what), num(p[1], what)]; };
          if (Array.isArray(e.rect)) { const [x0, y0, x1, y1] = e.rect.map((v: unknown) => num(v, "rect")); sx = `(gr_rect (start ${r4k(x0)} ${r4k(y0)}) (end ${r4k(x1)} ${r4k(y1)}) ${stroke} (fill no) (layer ${L}))`; }
          else if (e.circle && typeof e.circle === "object") { const x = num(e.circle.x, "circle.x"), y = num(e.circle.y, "circle.y"), r = num(e.circle.r, "circle.r"); if (!(r > 0)) throw new ToolError("circle.r is the radius in mm"); sx = `(gr_circle (center ${r4k(x)} ${r4k(y)}) (end ${r4k(x + r)} ${r4k(y)}) ${stroke} (fill no) (layer ${L}))`; }
          else if (Array.isArray(e.polygon)) { const pts = e.polygon.map((p: any) => P2(p, "polygon")); if (pts.length < 3) throw new ToolError("a polygon needs three points or more"); sx = `(gr_poly (pts ${pts.map((p: number[]) => `(xy ${r4k(p[0])} ${r4k(p[1])})`).join(" ")}) ${stroke} (fill no) (layer ${L}))`; }
          else if (Array.isArray(e.line)) { const pts = e.line.map((p: any) => P2(p, "line")); if (pts.length < 2) throw new ToolError("a line needs two points or more"); for (let i = 1; i < pts.length; i++) { const c = added(doc, k.parse(`(gr_line (start ${r4k(pts[i - 1][0])} ${r4k(pts[i - 1][1])}) (end ${r4k(pts[i][0])} ${r4k(pts[i][1])}) ${stroke} (layer ${L}))`)); changes.push(c); } }
          else throw new ToolError("give ids of shapes to use as keep-outs, or a new one: rect [x0, y0, x1, y1], circle {x, y, r}, polygon [[x, y], ...] or line [[x, y], ...]");
          if (got.change) changes.unshift(got.change);
          if (sx) changes.push(added(doc, k.parse(sx)));
          lines.push({ kind: "add", text: `Keep-out ${e.rect ? "rectangle" : e.circle ? "circle" : e.polygon ? "polygon" : "barrier line"} on ${got.layer}${got.change ? " (new keep-out layer)" : ""}, keeping copper out on ${target === "all" ? "every copper layer" : target}`, ids: [] });
          break;
        }
        case "align_centres": {
          // Edit > Align Vias and Holes to Part Centres (planAlignCentres, on the shared core)
          pcbOnly(e.op); const plan = e.__align as AlignCentresPlan | undefined;
          if (!plan) throw new ToolError("align_centres runs on the board engine, which is not available here");
          if (plan.error) throw new ToolError(plan.error);
          const moved: string[] = [];
          for (const m of plan.moves) {
            const it = doc.items.get(m.id); if (!it) continue; if (touched.has(it.id)) throw new ToolError(`${nameOf(it)} is already changed in this call`);
            for (const c of PCB().moveExactChanges(doc, [m.id], { dx: m.dx, dy: m.dy })) { const ci = doc.items.get(c.id); if (ci) touch(ci, e.op); changes.push(c); }
            moved.push(m.id);
          }
          if (plan.skipped.length) details.push({ align_centres: { skipped: plan.skipped } });
          if (!moved.length) throw new ToolError(plan.skipped.length ? `nothing moved: ${plan.skipped.map((s) => s.reason).join("; ")}` : "those items are on their part's centre already");
          const parts = Array.from(new Set(plan.moves.map((m) => m.part)));
          lines.push({ kind: "modify", text: `Align ${moved.length} via${moved.length === 1 ? "" : "s"} / hole${moved.length === 1 ? "" : "s"} to the centre of ${parts.join(", ")}${plan.skipped.length ? ` (${plan.skipped.length} left alone)` : ""}`, ids: moved });
          break;
        }
        case "align_to_grid": {
          // Edit > Align to Grid / Inspect > Off-Grid Items' Fix (tools/pcb-tools/off-grid.ts)
          if (doc.type === "sch") throw new ToolError("align_to_grid is for the board: schematic items are placed on the 1.27 mm grid already");
          const g = e.grid; const grid = Array.isArray(g) ? [num(g[0], "grid"), num(g[1] ?? g[0], "grid")] : [num(g, "grid"), num(g, "grid")];
          if (!(grid[0] > 0) || !(grid[1] > 0)) throw new ToolError("grid is the grid in mm (0.5, or [x, y]), larger than zero");
          const origin = Array.isArray(e.origin) ? [num(e.origin[0], "origin"), num(e.origin[1], "origin")] : null;
          const OG = PCB().offGrid; let ch: any[];
          if (e.off_grid === true) {
            const rep = OG.offGridReport(doc, { grid, origin, tolerance: e.tolerance, graphics: e.graphics === true, footprints: e.footprints, vias: e.vias, tracks: e.tracks });
            ch = OG.fixOffGridChanges(doc, rep.rows.filter((r: any) => r.kind === "track_end" || !touched.has(r.id)), { grid, origin });
          } else {
            const names: string[] = (Array.isArray(e.refs) ? e.refs : e.ref ? [e.ref] : []).map(String).concat((Array.isArray(e.ids) ? e.ids : e.id ? [e.id] : []).map(String));
            if (!names.length) throw new ToolError("give refs / ids of the items to put on the grid, or off_grid: true for everything that is off it");
            const items = names.map((n) => one(target(doc, doc.items.has(n) ? { op: "align_to_grid", id: n } as Edit : { op: "align_to_grid", ref: n } as Edit), e));
            ch = OG.alignToGridChanges(doc, items.filter((it: any) => !touched.has(it.id)).map((it: any) => it.id), { grid, origin });
          }
          if (!ch.length) { if (e.if_needed === true || e.off_grid === true) break; throw new ToolError("those items are on the grid already"); }
          for (const c of ch) { const it = doc.items.get(c.id); if (it) touch(it, e.op); changes.push(c); }
          lines.push({ kind: "modify", text: `Align ${ch.length} item${ch.length === 1 ? "" : "s"} to the ${fmt(grid[0])}${grid[1] !== grid[0] ? ` × ${fmt(grid[1])}` : ""} mm grid`, ids: ch.map((c: any) => c.id) });
          break;
        }
        case "snap": {
          // a move with the editor's smart guides: the item goes to x, y (or stays) and is pulled onto the nearest
          // alignment with the parts around it within tolerance (pins / pads, edges, centres, courtyards, equal spacing)
          const it = one(target(doc, e), e); if (touched.has(it.id)) throw new ToolError(`${nameOf(it)} is already changed in this call`);
          const mine = doc.type === "sch" ? SCH()._.smartDrag.schGuideTarget(doc, it) : PCB().smartMove.boardGuideTarget(it);
          if (!mine) throw new ToolError(`${nameOf(it)} has no outline to snap`);
          const [ox, oy] = k.atOf(it.node); const x = e.x === undefined ? ox : num(e.x, "x"), y = e.y === undefined ? oy : num(e.y, "y");
          const tol = e.tolerance === undefined ? 0.5 : num(e.tolerance, "tolerance");
          const settings = smartGuideSettings({ enabled: true, points: e.pins !== false, edges: e.edges !== false, centers: e.centers !== false, courtyard: e.courtyard !== false, spacing: e.equal_spacing !== false, geometry: e.geometry !== false, midpoints: e.midpoints !== false, distances: true });
          const others = doc.type === "sch" ? SCH()._.smartDrag.schGuideTargets(doc, new Set([it.id]), null) : PCB().smartMove.boardGuideTargets(doc, new Set([it.id]), null);
          const conn = doc.type === "sch" ? (mine.points || [])[0] : null;
          const accept = conn ? (axis: 0 | 1, off: number) => SCH()._.smartDrag.onConnectionGrid(conn[axis], off, 1.27) : undefined;
          const raw = [x - ox, y - oy];
          const fb = doc.type === "sch" && conn ? [Math.round((conn[0] + raw[0]) / 1.27) * 1.27 - conn[0], Math.round((conn[1] + raw[1]) / 1.27) * 1.27 - conn[1]] : raw;
          const r = new SmartGuides(others, settings).solve({ box: mine.box, courtyard: mine.courtyard, points: mine.points }, { raw, fallback: fb, threshold: tol, accept });
          const d = [r4(r.delta[0]), r4(r.delta[1])];
          if (Math.abs(d[0]) < 1e-6 && Math.abs(d[1]) < 1e-6) { if (e.if_needed === true) break; throw new ToolError(`${nameOf(it)} is already lined up there (nothing within ${fmt(tol)} mm to snap to, or it is already on it)`); }
          touch(it, e.op); const node = k.cloneNode(it.node);
          if (doc.type === "sch") SCH()._.shiftNode(it.kind, node, d[0], d[1]); else PCB().translateNode(node, d[0], d[1]);
          changes.push(modified(doc, it, node));
          const how = (a: 0 | 1) => (r.snapped[a] ? ` ${a ? "y" : "x"} on ${r.how[a] === "point" ? (doc.type === "sch" ? "a pin" : "a pad") : r.how[a] === "spacing" ? "equal spacing" : `a ${r.how[a]}`}` : "");
          lines.push({ kind: "modify", text: `Snap ${nameOf(it)} to (${fmt(ox + d[0])}, ${fmt(oy + d[1])})${r.snapped[0] || r.snapped[1] ? ":" + how(0) + (r.snapped[0] && r.snapped[1] ? "," : "") + how(1) : ", nothing to line up with"}`, ids: [it.id] });
          break;
        }
        case "move_region": {
          // everything wholly inside a box moves together, so a finished block keeps its wiring
          schOnly(e.op); const s = SCH(); const box = [num(e.x0, "x0"), num(e.y0, "y0"), num(e.x1, "x1"), num(e.y1, "y1")]; const dx = num(e.dx, "dx"), dy = num(e.dy, "dy");
          if (box[2] <= box[0] || box[3] <= box[1]) throw new ToolError("the box is given as x0, y0 (top left) and x1, y1 (bottom right)");
          const ids = itemsWithin(doc, box);
          if (!ids.length) throw new ToolError("nothing lies wholly inside that box");
          for (const id of ids) { const it = doc.items.get(id); if (!it || touched.has(id)) continue; touch(it, e.op); const node = k.cloneNode(it.node); s._.shiftNode(it.kind, node, r4(dx), r4(dy)); changes.push(modified(doc, it, node)); }
          lines.push({ kind: "modify", text: `Move ${ids.length} item${ids.length === 1 ? "" : "s"} by (${fmt(dx)}, ${fmt(dy)})`, ids });
          break;
        }
        case "pad_connection": {
          // Pad Properties, Connections: how this pad joins a zone of its net.  Solid is the usual cure for a thermal relief with too few spokes.
          pcbOnly(e.op); const it = one(target(doc, e), e); if (it.kind !== "footprint") throw new ToolError("pad_connection applies to a footprint's pads");
          const code = ({ inherit: null, none: 0, thermal: 1, solid: 2 } as Record<string, number | null>)[String(e.connect)]; if (code === undefined) throw new ToolError("connect is solid, thermal, none or inherit");
          const want = (Array.isArray(e.pads) ? e.pads : [e.pad]).filter((v: unknown) => v !== undefined).map(String); if (!want.length) throw new ToolError("give pad (or pads): the pad numbers");
          const node = k.cloneNode(it.node); const hit: string[] = [];
          for (const pad of k.kids(node, "pad")) {
            if (!want.includes(k.str(pad[1]))) continue; hit.push(k.str(pad[1]));
            const at = pad.findIndex((q: any) => Array.isArray(q) && q[0] === "zone_connect"); if (at >= 0) pad.splice(at, 1);
            if (code !== null) { const before = pad.findIndex((q: any) => Array.isArray(q) && ["thermal_bridge_width", "thermal_bridge_angle", "thermal_gap", "options", "primitives", "tenting", "uuid", "tstamp", "teardrops"].includes(q[0])); pad.splice(before >= 0 ? before : pad.length, 0, ["zone_connect", code]); }
          }
          const missing = want.find((w: string) => !hit.includes(w)); if (missing) throw new ToolError(`${nameOf(it)} has no pad ${missing}`);
          if (k.serialize(node) === k.serialize(it.node)) { if (e.if_needed === true) break; throw new ToolError(`${nameOf(it)} pad ${want.join(", ")} already connects that way`); }
          touch(it, e.op); changes.push(modified(doc, it, node));
          lines.push({ kind: "modify", text: `${nameOf(it)} pad ${want.join(", ")}: zone connection ${e.connect}`, ids: [it.id] });
          break;
        }
        case "retrace": {
          // Route > Retrace: fit routed copper to the rules as they stand (widths from the custom rules or net class,
          // pair gaps from diff_pair_gap), keeping each path; a change that would break a clearance is left out
          pcbOnly(e.op); const RT = PCB().retrace; if (!RT) throw new ToolError("the retrace tool is not loaded in this editor");
          const plan = RT.retracePlan(doc, PCB().designSettings(ed.proSettings || null), { ids: Array.isArray(e.ids) ? e.ids.map(String) : null, nets: Array.isArray(e.nets) ? e.nets.map(String) : null, widths: e.widths !== false, gaps: e.gaps !== false });
          if (!plan.changes.length) { if (e.if_needed === true) break; throw new ToolError(plan.skipped.length ? `Nothing could be retraced: ${plan.skipped.slice(0, 6).map((r: any) => `${r.net} on ${r.layer} (${r.what}): ${r.reason}`).join("; ")}` : "Every track already matches the rules."); }
          for (const c of plan.changes) { if (c.kind === "MODIFIED") { const it = doc.items.get(c.id); if (it) touch(it, e.op); } changes.push(c); }
          details.push({ retrace: { changed: plan.rows, kept: plan.skipped } });
          lines.push({ kind: "modify", text: plan.label + (plan.skipped.length ? ` (${plan.skipped.length} kept: they would break a clearance)` : ""), ids: plan.rows.map((r: any) => r.id) });
          break;
        }
        case "assign_testpoints": {
          // Tools > Testpoint Manager: one test point per net that has none (a test pad, a through-hole pad, a via
          // opened in the mask on the probe side, then a part's own pad when allowed), keeping the probe pitch
          pcbOnly(e.op); const T = PCB().testpoints; if (!T) throw new ToolError("the testpoint tools are not loaded in this editor");
          const side = e.side === undefined ? undefined : String(e.side); if (side !== undefined && !["top", "bottom", "both"].includes(side)) throw new ToolError("side is top, bottom or both");
          const opt = (v: unknown, name: string) => v === undefined ? undefined : num(v, name);
          const rules = { side, minSize: opt(e.min_size, "min_size"), minPitch: opt(e.min_pitch, "min_pitch"), edgeClearance: opt(e.edge_clearance, "edge_clearance"), partClearance: opt(e.part_clearance, "part_clearance"), componentPads: e.component_pads === true ? true : undefined, skipSinglePad: e.single_pad_nets === true ? false : undefined };
          for (const k of Object.keys(rules)) if ((rules as any)[k] === undefined) delete (rules as any)[k];
          const nets = Array.isArray(e.nets) ? e.nets.map(String) : null;
          const r = e.clear === true ? Object.assign(T.clearTestpoints(doc, { nets, vias: true }), { picked: [], left: [] }) : T.assignTestpoints(doc, rules, { nets });
          if (!r.changes.length) { if (e.if_needed === true) break; throw new ToolError(e.clear === true ? "There is no test point to clear." : r.left.length ? `No test point could be assigned: ${r.left.slice(0, 8).map((l: any) => `${l.net} (${l.reason})`).join("; ")}` : "Every net already has a test point."); }
          for (const c of r.changes) { const it = doc.items.get(c.id); if (it) touch(it, e.op); changes.push(c); }
          details.push({ assign_testpoints: { assigned: r.picked.map((p: any) => ({ net: p.net, kind: p.point.kind, ref: p.point.ref || undefined, pad: p.point.pad || undefined, x: p.point.x, y: p.point.y })), without: r.left } });
          lines.push({ kind: "modify", text: r.label + (r.left.length ? ` (${r.left.length} net${r.left.length === 1 ? "" : "s"} left without one)` : ""), ids: r.changes.map((c: any) => c.id) });
          break;
        }
        case "set_backdrill": {
          // Via Properties, Backdrill: drill the barrel out from an outer layer down through `end`, so a fast signal's via
          // leaves no stub past the last layer it is joined on (the secondary drill is the top one, the tertiary the
          // bottom one, as the dialog writes them).  sim/si-check.ts plans these; the drill files carry them.
          pcbOnly(e.op);
          let it: any = null;
          if (typeof e.id === "string" && e.id) it = one(target(doc, e), e);
          else if (typeof e.x === "number" && typeof e.y === "number") { for (const c of doc.items.values() as Iterable<any>) { if (c.kind !== "via") continue; const at = k.kid(c.node, "at"); if (at && Math.abs(k.num(at[1]) - e.x) < 1e-3 && Math.abs(k.num(at[2]) - e.y) < 1e-3) { it = c; break; } } if (!it) throw new ToolError(`no via at (${fmt(e.x)}, ${fmt(e.y)})`); }
          else throw new ToolError("set_backdrill takes the via's id, or its x and y");
          if (it.kind !== "via") throw new ToolError(`${nameOf(it)} is not a via`);
          const side = e.start === "F.Cu" || e.side === "top" ? "F.Cu" : e.start === "B.Cu" || e.side === "bottom" ? "B.Cu" : null;
          if (!side) throw new ToolError("say which side to drill from: start \"F.Cu\" or \"B.Cu\" (side top or bottom)");
          const node = k.cloneNode(it.node); const cur = viaBackdrills(node);
          const parse = (t: string) => k.parse(t);
          const copper: string[] = doc.copper && doc.copper.length ? doc.copper : ["F.Cu", "B.Cu"];
          let next: { size: number; end: string } | null = null;
          if (e.clear !== true) {
            const end = text(e.end, "end"); if (!copper.includes(end)) throw new ToolError(`${end} is not a copper layer of this board (${copper.join(", ")})`);
            if (end === (side === "F.Cu" ? copper[copper.length - 1] : copper[0])) throw new ToolError("a backdrill through the whole board is a plain hole; end it before the far side");
            const drillN = k.kid(node, "drill"); const hole = drillN ? k.num(drillN[1]) : 0.3;
            const size = e.size === undefined ? r4(hole + 0.2) : num(e.size, "size"); if (!(size > hole)) throw new ToolError(`the backdrill (${fmt(size)} mm) must be larger than the via's hole (${fmt(hole)} mm)`);
            next = { size, end };
          }
          const front = side === "F.Cu" ? next : cur.front, back = side === "B.Cu" ? next : cur.back;
          setBackdrills(node, front, back, parse);
          if (k.serialize(node) === k.serialize(it.node)) { if (e.if_needed === true) break; throw new ToolError(`that via is already ${next ? `backdrilled that way` : "not backdrilled from " + side}`); }
          touch(it, e.op); changes.push(modified(doc, it, node));
          const at = k.kid(node, "at");
          lines.push({ kind: "modify", text: next ? `Backdrill the via at (${fmt(k.num(at[1]))}, ${fmt(k.num(at[2]))}) from ${side} through ${next.end}, ${fmt(next.size)} mm` : `Remove the ${side} backdrill of the via at (${fmt(k.num(at[1]))}, ${fmt(k.num(at[2]))})`, ids: [it.id] });
          break;
        }
        case "set_layers": {
          // the copper layer count (Board Setup, Board Editor Layers): inner layers appear as signal layers, or go away when nothing is on them
          pcbOnly(e.op); const BS = k.boardSetup; if (!BS || !BS.setCopperCount) throw new ToolError("the board setup tools are not loaded in this editor");
          const count = num(e.count, "count"); if (count < 2 || count > 32 || count % 2) throw new ToolError("count is the number of copper layers: 2, 4, 6, ... 32");
          const node: any[] = ["layers"]; for (const [name, l] of doc.layers as Map<string, any>) node.push(l.userName ? [l.id, name, l.type, l.userName] : [l.id, name, l.type]);
          const before = BS.layerRows(node); const now = doc.copper.length || before.filter((r: any) => r.copper).length;
          if (count === now) throw new ToolError(`the board already has ${count} copper layers`);
          const rows = BS.setCopperCount(before, count); const keep = new Set(rows.filter((r: any) => r.copper).map((r: any) => r.name));
          const planes = Array.isArray(e.planes) ? new Set(e.planes.map(String)) : new Set<string>();
          for (const r of rows) if (r.copper && planes.has(r.name)) r.type = "power";
          const gone = (doc.copper as string[]).filter((l) => !keep.has(l));
          if (gone.length) for (const it of doc.items.values() as Iterable<any>) { const ly = it.layer || (it.node && k.kid(it.node, "layer") ? k.str(k.kid(it.node, "layer")[1]) : ""); if (gone.includes(ly)) throw new ToolError(`${ly} still has copper on it (${nameOf(it)}); remove it before taking the layer away`); }
          const c = BS.boardSetupChange({ layers: BS.layersText(rows) }); c.was = { layers: BS.layersText(before) };
          changes.push(c);
          lines.push({ kind: "modify", text: `Copper layers ${now} → ${count} (${rows.filter((r: any) => r.copper).map((r: any) => r.name).join(", ")})`, ids: [] });
          break;
        }
        case "set_stackup": {
          // Board Setup, Physical Stackup: the copper and dielectric layers top to bottom with their thickness and material, the
          // solder mask (a flex board's coverlay), the copper finish, and the board thickness that follows from them
          pcbOnly(e.op); const BS = k.boardSetup; if (!BS || !BS.boardSetupChange) throw new ToolError("the board setup tools are not loaded in this editor");
          if (e.fab_options !== undefined && e.fab_stackup === undefined) {
            // the Board Setup order dropdowns: {vendor, type, layers, thickness, outer, inner, residual, material, build}
            const o = e.fab_options || {}; if (!o.vendor) throw new ToolError("fab_options needs vendor (and type, default rigid)");
            const m = matchFabOptions(String(o.vendor), (o.type || "rigid") as BoardKind, { layers: o.layers, thickness: o.thickness, outer: o.outer_copper ?? o.outer, inner: o.inner_copper ?? o.inner, residual: o.residual_copper ?? o.residual, material: o.material, build: o.stackup ?? o.build });
            if ("error" in m) throw new ToolError(`fab_options: ${m.error}`);
            e.fab_stackup = m.build.id;
          }
          if (e.fab_stackup !== undefined) {
            // a manufacturer's published stackup (Board Setup > Physical Stackup > Manufacturer stackups), every row filled
            // in with the fab's colours; a rigid-flex one also sets its flex stackup as set_rigid_flex would
            const want = String(e.fab_stackup).trim().toLowerCase(), build = FAB_STACKUPS.find((b) => b.id.toLowerCase() === want);
            if (!build) {
              const near = FAB_STACKUPS.filter((b) => want.split(/\s+/).every((w) => b.id.toLowerCase().includes(w))).slice(0, 8).map((b) => b.id);
              throw new ToolError(`there is no manufacturer stackup "${e.fab_stackup}"${near.length ? ` (close: ${near.join("; ")})` : ""}; get_constraints with fab_stackups lists them`);
            }
            const have = doc.copper as string[];
            if (build.copper.length !== have.length) throw new ToolError(`${build.id} has ${build.copper.length} copper layers in KiCad's stack and the board ${have.length}: set_layers to ${build.copper.length} copper layers first`);
            const color = (v: unknown, what: string): string | undefined => {
              if (v === undefined || v === null || v === "") return undefined;
              const c = CUSTOM_COLORS[String(v)] || String(v);
              if (!colorCss(c)) throw new ToolError(`${what} is a KiCad stackup colour (Green, Red, Blue, Purple, Black, White, Yellow), one of ${Object.keys(CUSTOM_COLORS).join(", ")}, or #RRGGBBAA`);
              return c;
            };
            const oldSetup = (doc.boardSetup && doc.boardSetup.setup) || doc.setupNode || null; const oldGen = (doc.boardSetup && doc.boardSetup.general) || doc.generalNode || null;
            const stack = applyFabStackup(build, oldSetup ? stackupLayers(oldSetup) : [], { mask: color(e.mask_color, "mask_color"), silk: color(e.silk_color, "silk_color"), coverlay: color(e.coverlay_color, "coverlay_color") });
            const fin = boardFinish(oldSetup);
            if (e.finish !== undefined) { if (!COPPER_FINISHES.includes(String(e.finish))) throw new ToolError(`finish is one of: ${COPPER_FINISHES.join(", ")}`); fin.copperFinish = String(e.finish); }
            const setup = setupWithStackup(oldSetup, stackupText(stack, fin, !!e.controlled));
            const thick = e.thickness === undefined ? buildThickness(build) : num(e.thickness, "thickness");
            const general: any[] = oldGen ? k.parse(BS.sectionText(oldGen)) : k.parse("(general (thickness 1.6) (legacy_teardrops no))");
            const gt = general.findIndex((n: any) => Array.isArray(n) && n[0] === "thickness"); if (gt > 0) general[gt] = ["thickness", thick]; else general.splice(1, 0, ["thickness", thick]);
            const c = BS.boardSetupChange({ setup: BS.sectionText(setup), general: BS.sectionText(general) });
            c.was = { setup: oldSetup ? BS.sectionText(oldSetup) : "", general: oldGen ? BS.sectionText(oldGen) : "" };
            changes.push(c);
            const part = flexPartOf(build), RF = PCB().rigidFlex;
            if (part && RF) {
              const was = RF.rigidFlexSettings(rfPro ?? (ed.proSettings || null));
              was.stackups = [...was.stackups.filter((t: any) => t.name !== part.name), RF.flexStackup(part)];
              rfPro = { junction: { rigid_flex: RF.rigidFlexJson(was) } };
              rules = Object.assign(rules || {}, { rigid_flex: JSON.stringify(rfPro.junction.rigid_flex) });
            }
            // the Physical Stackup page shows it as the manufacturer stackup it is (junction.fab_stackup)
            { const r = rules = rules || {}; const list = typeof r.pro_edits === "string" ? JSON.parse(r.pro_edits) : [];
              list.push({ path: ["junction", "fab_stackup"], value: fabSourceJson("manufacturer", build) }); r.pro_edits = JSON.stringify(list); }
            lines.push({ kind: "modify", text: `Physical stackup: ${build.id} (${build.vendor}, ${fmt(thick)} mm${build.derived ? ", derived from the fab's totals" : ""})${part ? `; flex stackup "${part.name}" on ${part.layers.join(", ")}` : ""}`, ids: [] });
            break;
          }
          const rows: any[] = Array.isArray(e.layers) ? e.layers : []; if (!rows.length) throw new ToolError("layers is the stack top to bottom: {name, type: copper, thickness} and {type: core or prepreg, thickness, material, epsilon_r, loss_tangent} between them");
          const cu = rows.filter((r) => r && r.type === "copper").map((r) => String(r.name)); const have = (doc.copper as string[]).slice();
          if (cu.join(",") !== have.join(",")) throw new ToolError(`the stackup's copper layers (${cu.join(", ") || "none"}) must be the board's, top to bottom (${have.join(", ")}); set_layers changes the layer count`);
          const q = (s: any) => JSON.stringify(String(s)); const out: string[] = []; let total = 0, nd = 0, prev = "";
          const mask = e.mask === false ? null : Object.assign({ thickness: 0.01 }, e.mask && typeof e.mask === "object" ? e.mask : {});
          const maskRow = (side: string, name: string) => { const t = num(mask.thickness, "mask thickness"); if (t < 0 || t > 0.5) throw new ToolError("the solder mask or coverlay is 0 to 0.5 mm thick"); total += t;
            return `(layer ${q(name)} (type ${q(side + " Solder Mask")})${mask.color ? ` (color ${q(mask.color)})` : ""} (thickness ${fmt(t)})${mask.material ? ` (material ${q(mask.material)})` : ""}${mask.epsilon_r ? ` (epsilon_r ${fmt(num(mask.epsilon_r, "mask epsilon_r"))})` : ""}${mask.loss_tangent ? ` (loss_tangent ${fmt(num(mask.loss_tangent, "mask loss_tangent"))})` : ""})`; };
          out.push('(layer "F.SilkS" (type "Top Silk Screen"))', '(layer "F.Paste" (type "Top Solder Paste"))'); if (mask) out.push(maskRow("Top", "F.Mask"));
          for (const r of rows) {
            if (!r || typeof r !== "object") throw new ToolError("each stackup layer is an object");
            const t = num(r.thickness, "thickness"); if (!(t > 0 && t <= 10)) throw new ToolError("a layer's thickness is in millimetres, above 0 and at most 10");
            if (r.type === "copper") { if (prev === "copper") throw new ToolError(`there is no dielectric between two copper layers above ${r.name}`); out.push(`(layer ${q(r.name)} (type "copper") (thickness ${fmt(t)}))`); }
            else if (r.type === "core" || r.type === "prepreg") {
              if (!prev) throw new ToolError("the stack starts with the top copper layer");
              const er = r.epsilon_r === undefined ? 4.5 : num(r.epsilon_r, "epsilon_r"); if (!(er >= 1 && er <= 20)) throw new ToolError("epsilon_r is the dielectric constant, 1 to 20");
              const lt = r.loss_tangent === undefined ? 0.02 : num(r.loss_tangent, "loss_tangent");
              const body = `(type ${q(r.type)}) (thickness ${fmt(t)}) (material ${q(r.material || "FR4")}) (epsilon_r ${fmt(er)}) (loss_tangent ${fmt(lt)})`;
              if (prev === "copper") out.push(`(layer "dielectric ${++nd}" ${body})`); else out[out.length - 1] = out[out.length - 1].replace(/\)$/, ` addsublayer ${body})`);   // two sheets between the same copper: KiCad's sub-layers
            } else throw new ToolError(`a stackup layer's type is copper, core or prepreg, not "${r.type}"`);
            total += t; prev = r.type === "copper" ? "copper" : "dielectric";
          }
          if (prev !== "copper") throw new ToolError("the stack ends with the bottom copper layer");
          if (mask) out.push(maskRow("Bottom", "B.Mask")); out.push('(layer "B.Paste" (type "Bottom Solder Paste"))', '(layer "B.SilkS" (type "Bottom Silk Screen"))');
          const oldSetup = (doc.boardSetup && doc.boardSetup.setup) || doc.setupNode || null; const oldGen = (doc.boardSetup && doc.boardSetup.general) || doc.generalNode || null; const oldSt = oldSetup ? k.kid(oldSetup, "stackup") : null;
          const finish = e.finish === undefined ? (oldSt && k.kid(oldSt, "copper_finish") ? k.str(k.kid(oldSt, "copper_finish")[1]) : "None") : String(e.finish);
          if (BS.COPPER_FINISHES && !BS.COPPER_FINISHES.includes(finish)) throw new ToolError(`finish is one of: ${BS.COPPER_FINISHES.join(", ")}`);
          out.push(`(copper_finish ${q(finish)})`, `(dielectric_constraints ${e.controlled ? "yes" : "no"})`);
          for (const key of ["edge_connector", "edge_plating"]) { const n = oldSt ? k.kid(oldSt, key) : null; if (n) out.push(`(${key} ${k.str(n[1])})`); }
          const st = k.parse(`(stackup ${out.join(" ")})`);
          const setup: any[] = oldSetup ? k.parse(BS.sectionText(oldSetup)) : k.parse("(setup (pad_to_mask_clearance 0) (allow_soldermask_bridges_in_footprints no))");
          const at = setup.findIndex((n: any) => Array.isArray(n) && n[0] === "stackup"); if (at > 0) setup[at] = st; else setup.splice(1, 0, st);
          const thick = e.thickness === undefined ? +total.toFixed(4) : num(e.thickness, "thickness"); if (!(thick > 0 && thick <= 20)) throw new ToolError("thickness is the finished board thickness in millimetres");
          const general: any[] = oldGen ? k.parse(BS.sectionText(oldGen)) : k.parse("(general (thickness 1.6) (legacy_teardrops no))");
          const gt = general.findIndex((n: any) => Array.isArray(n) && n[0] === "thickness"); if (gt > 0) general[gt] = ["thickness", thick]; else general.splice(1, 0, ["thickness", thick]);
          const c = BS.boardSetupChange({ setup: BS.sectionText(setup), general: BS.sectionText(general) });
          c.was = { setup: oldSetup ? BS.sectionText(oldSetup) : "", general: oldGen ? BS.sectionText(oldGen) : "" };
          changes.push(c);
          // a stackup given layer by layer is a custom one (junction.fab_stackup)
          { const r = rules = rules || {}; const list = typeof r.pro_edits === "string" ? JSON.parse(r.pro_edits) : [];
            list.push({ path: ["junction", "fab_stackup"], value: fabSourceJson("custom", null) }); r.pro_edits = JSON.stringify(list); }
          lines.push({ kind: "modify", text: `Physical stackup: ${cu.length} copper layers, ${nd} dielectric${nd === 1 ? "" : "s"}, ${fmt(thick)} mm thick${finish !== "None" ? ", " + finish : ""}${e.title ? ` (${String(e.title).slice(0, 80)})` : ""}`, ids: [] });
          if (Array.isArray(e.cavities) && e.cavities.length) {
            // cavities cut into this stackup, in the same change (their depths follow from the layers above)
            const EM = PCB().embedded; if (!EM) throw new ToolError("the embedded-component tools are not loaded in this editor");
            for (const [n, cv] of (e.cavities as any[]).entries()) for (const c of cavityEdits(doc, Object.assign({ op: "add_cavity" }, cv), EM, `cavities[${n}]`)) { changes.push(c.change); lines.push({ kind: "add", text: c.text, ids: [c.change.id] }); }
          }
          break;
        }
        case "set_page": {
          // File, Page Settings: the paper and the title block's own lines (title, revision, date, company)
          schOnly(e.op); const paper = e.paper === undefined ? String(doc.paper || "A4") : text(e.paper, "paper");
          const lines4 = ["title", "rev", "date", "company"].filter((key) => e[key] !== undefined);
          if (e.paper === undefined && !lines4.length) throw new ToolError("give paper, or title, rev, date or company for the title block");
          if (e.paper !== undefined && !["A5", "A4", "A3", "A2", "A1", "A0", "A", "B", "C", "D", "E", "USLetter", "USLegal", "USLedger", "User"].includes(paper)) throw new ToolError("paper is A5, A4, A3, A2, A1, A0, A, B, C, D, E, USLetter, USLegal, USLedger, or User with width and height in millimetres");
          // a page of the person's own size (Page Settings, "User (Custom)"): KiCad takes 25.4 mm to 1.2 m a side
          const custom = e.paper !== undefined && paper === "User"; const cw = custom ? num(e.width, "width") : 0, ch = custom ? num(e.height, "height") : 0;
          if (custom && !(cw >= 25.4 && cw <= 1200 && ch >= 25.4 && ch <= 1200)) throw new ToolError("a User page is 25.4 to 1200 mm wide and high");
          if (e.paper !== undefined && !lines4.length && doc.paper === paper && !doc.portrait && (!custom || (Math.abs(doc.page[0] - cw) < 0.01 && Math.abs(doc.page[1] - ch) < 0.01))) throw new ToolError(`the page is already ${paper}`);
          const old = doc.titleBlock || {}; const tb: Record<string, any> = { ...old }; for (const key of lines4) tb[key] = String(e[key]);
          const block = (t: Record<string, any>) => { const out: string[] = []; for (const key of ["title", "date", "rev", "company"]) if (t[key]) out.push(`(${key} ${JSON.stringify(String(t[key]))})`); for (let n = 1; n <= 9; n++) if (t["comment" + n]) out.push(`(comment ${n} ${JSON.stringify(String(t["comment" + n]))})`); return out.length ? `(title_block ${out.join(" ")})` : ""; };
          const wasPaper = doc.paper === "User" ? `(paper "User" ${r4(doc.page[0])} ${r4(doc.page[1])})` : `(paper "${doc.paper || "A4"}"${doc.portrait ? " portrait" : ""})`;
          changes.push({ id: "00000000-0000-0000-0000-0000000d0c00", kind: "MODIFIED", typeName: "PAGE_SETTINGS", docProps: { paper: e.paper === undefined ? wasPaper : custom ? `(paper "User" ${r4(cw)} ${r4(ch)})` : `(paper "${paper}")`, titleBlock: block(tb) },
            was: { titleBlock: block(old), paper: wasPaper } });
          lines.push({ kind: "modify", text: (e.paper !== undefined ? `Page size ${doc.paper || "A4"} → ${custom ? `${fmt(cw)} x ${fmt(ch)} mm` : paper}` : "Title block") + (lines4.length ? `: ${lines4.map((key) => `${key} "${e[key]}"`).join(", ")}` : ""), ids: [] });
          break;
        }
        default: {
          if (typeof e.op !== "string" || !e.op) throw new ToolError(`it has no op. An edit names what it does: { op: "set_page", title: "Main" }, { op: "move", ref: "R1", x: 50, y: 40 }`);
          if (!BOARD_OPS.has(e.op) && !SHEET_OPS.has(e.op)) throw new ToolError(`unknown op "${e.op}"`);
          const both = SHEET_OPS.has(e.op) && BOARD_OPS.has(e.op);
          if (!both) { if (SHEET_OPS.has(e.op)) schOnly(e.op); else pcbOnly(e.op); }
          (SHEET_OPS.has(e.op) && (isSch || !both) ? sheetOp : boardOp)(e, { doc, changes, lines, details, touch, touched, modified: (it, node) => modified(doc, it, node), pro: (path, value) => {
            const r = rules = rules || {}; const list = typeof r.pro_edits === "string" ? JSON.parse(r.pro_edits) : [];
            list.push({ path, value }); r.pro_edits = JSON.stringify(list);
          } });
        }
      }
    } catch (err) {
      if (!(err instanceof ToolError)) console.warn("assistant: edit failed", e, err);
      problems.push(`edit ${i + 1} (${e && e.op}): ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  if (problems.length) throw new ToolError(`No proposal was shown, because ${problems.length === 1 ? "an edit is" : "some edits are"} invalid:\n- ${problems.join("\n- ")}`);
  if (placements.size) {
    arrangeNewItems(doc, placements, changes);
    for (const c of changes) if (placements.has(c.id)) {
      const node = placements.get(c.id);
      c.sexpr = SCH()._.itemSexpr(doc, node[0], node);
    }
  }
  if (dividers.length) {
    // Include every change in the batch, even labels or notes supplied after the divider.
    const scratch = { ...doc, items: new Map(doc.items), lib: new Map(doc.lib) };
    for (const c of changes) {
      if (c.kind === "REMOVED") scratch.items.delete(c.id);
      else if (c.sexpr) k.applyChange(scratch, c, ED().IU);
    }
    const { full, list } = pieces(scratch);
    const obstacles = [...full].filter(([id]) => {
      const it = scratch.items.get(id);
      return it.kind !== "rectangle" && !isDivider(it);
    }).map(([, box]) => box);
    const edges = list.filter(p => p.kind === "frame").map(p => p.box);
    const ids: string[] = [];
    for (const line of dividers) {
      const vertical = line[0] === line[2];
      const parallel = edges.filter(b => vertical ? b[0] === b[2] && b[0] === line[0] : b[1] === b[3] && b[1] === line[1]);
      for (const span of dividerSpans(line, obstacles, parallel)) {
        const [x0, y0, x1, y1] = span, node = SCH()._.polylineNode([[x0, y0], [x1, y1]]);
        const stroke = k.kid(node, "stroke");
        k.kid(stroke, "type")[1] = "dash"; k.kid(stroke, "width")[1] = 0.13;
        stroke.push(["color", 159, 58, 51, 1]);
        const change = added(doc, node);
        changes.push(change); edges.push(span); ids.push(change.id);
      }
    }
    lines.push({ kind: "add", text: `Draw ${ids.length} clear section dividers`, ids });
  }
  return { id: "p" + Math.random().toString(36).slice(2, 9), title: String(input.title || "Proposed change").slice(0, 120), rationale: String(input.rationale || "").slice(0, 600),
    docId: open.docId, docPath: open.path, lines, changes, basis, optimized, status: "pending", rules, details: details.length ? details : undefined, connectivity: isSch ? connectivityDiff(doc, changes) : undefined };
}

/**
 * Which pins end up connected differently if the changes are applied to a schematic: the nets are
 * worked out on the sheet as it is and on a scratch copy with the changes, and compared pin by pin.
 * This is what catches a moved symbol that left its wires behind, or a wire that lands on a pin it
 * should not. Undefined when the check itself could not run.
 */
function connectivityDiff(doc: any, changes: any[]): string[] | undefined {
  try {
    const k = K(); const ed = ED();
    const scratch = Object.assign({}, doc, { items: new Map(doc.items), lib: new Map(doc.lib) });
    for (const c of changes) { if (c.kind === "REMOVED") scratch.items.delete(c.id); else k.applyChange(scratch, c, ed.IU); }
    const groups = (d: any) => {
      const of = new Map<string, string[]>();
      for (const n of schNets(d)) { const pins = n.pins.map((q) => `${q.ref}.${q.number}`); for (const q of pins) of.set(q, pins); }
      return of;
    };
    const before = groups(doc), after = groups(scratch); const out: string[] = []; const seen = new Set<string>();
    for (const [pin, was] of before) {
      const now = after.get(pin); if (!now) continue;   // the part was removed: said by the edit itself
      const lost = was.filter((q) => after.has(q) && !now.includes(q)), gained = now.filter((q) => before.has(q) && !was.includes(q));
      if (!lost.length && !gained.length) continue;
      const key = [pin, ...lost, "|", ...gained].sort().join(","); if (seen.has(key)) continue; seen.add(key);
      out.push(`${pin}: ${lost.length ? `no longer connected to ${lost.slice(0, 6).join(", ")}` : ""}${lost.length && gained.length ? "; " : ""}${gained.length ? `now connected to ${gained.slice(0, 6).join(", ")}` : ""}`);
    }
    return out.slice(0, 24);
  } catch (e) { console.warn("assistant: connectivity check failed", e); return undefined; }
}

/** Why a pending proposal can no longer be applied as it stands, or null when it can. */
export function staleReason(p: Proposal): string | null {
  const ed = ED(); const doc = ed?.kdoc; const open = openEntry(); const k = K();
  if (!doc || !open || open.docId !== p.docId) return `Open ${p.docPath} to apply this.`;
  for (const [id, was] of Object.entries(p.basis)) {
    const it = doc.items.get(id);
    if (!it) return "An item this would change has been deleted since.";
    if (k.serialize(it.node) !== was) return `${nameOf(it)} has been edited since this was proposed.`;
  }
  for (const c of p.changes) if (c.kind === "ADDED" && doc.items.has(c.id)) return "This has already been applied.";
  if (p.optimized) {
    const stale = "The symbol or its surroundings have changed. Propose the symbol trim again.";
    try {
      if (optimizeSymbol(doc, doc.items.get(p.optimized))?.sexpr !== p.changes[0].sexpr) return stale;
    } catch { return stale; }
  }
  return null;
}

const RULE_KEYS: [string, string][] = [["clearance", "clearance"], ["track_width", "track width"], ["via_diameter", "via diameter"], ["via_drill", "via drill"],
  ["min_track_width", "minimum track width"], ["min_clearance", "minimum clearance"], ["edge_clearance", "copper to edge clearance"], ["hole_clearance", "copper to hole clearance"], ["min_text_height", "minimum silkscreen text height"], ["min_groove_width", "minimum groove for creepage"]];
/** The rules of a set_rules edit written into a .kicad_pro: the net class's own values, and the board-wide minimums. */
export function writeRules(pro: any, r: Record<string, number | string>): void {
  if (Object.keys(r).every((key) => key === "pro_edits")) { for (const ed of JSON.parse(String(r.pro_edits)) as { path: string[]; value: unknown }[]) setPath(pro, ed.path, ed.value); return; }
  const ns = pro.net_settings = pro.net_settings || { classes: [], meta: { version: 4 } }; if (!Array.isArray(ns.classes)) ns.classes = [];
  const name = String(r.net_class || "Default"); let c = ns.classes.find((x: any) => x && x.name === name);
  if (!c) { c = { bus_width: 12, clearance: 0.2, diff_pair_gap: 0.25, diff_pair_via_gap: 0.25, diff_pair_width: 0.2, line_style: 0, microvia_diameter: 0.3, microvia_drill: 0.1, name,
    pcb_color: "rgba(0, 0, 0, 0.000)", schematic_color: "rgba(0, 0, 0, 0.000)", track_width: 0.2, via_diameter: 0.4, via_drill: 0.25, wire_width: 6 }; ns.classes.push(c); }
  for (const key of ["clearance", "track_width", "via_diameter", "via_drill"]) if (typeof r[key] === "number") c[key] = r[key];
  const board = pro.board = pro.board || {}; const ds = board.design_settings = board.design_settings || {}; const rules = ds.rules = ds.rules || {};
  if (typeof r.min_track_width === "number") rules.min_track_width = r.min_track_width;
  if (typeof r.min_clearance === "number") rules.min_clearance = r.min_clearance;
  if (typeof r.edge_clearance === "number") rules.min_copper_edge_clearance = r.edge_clearance;
  if (typeof r.hole_clearance === "number") rules.min_hole_clearance = r.hole_clearance;
  if (typeof r.min_text_height === "number") rules.min_text_height = r.min_text_height;
  if (typeof r.min_groove_width === "number") rules.min_groove_width = r.min_groove_width;
  // other project settings an edit writes (Edit Teardrops' targets): [{path, value}] from the top of the file
  if (typeof r.pro_edits === "string") for (const ed of JSON.parse(r.pro_edits) as { path: string[]; value: unknown }[]) setPath(pro, ed.path, ed.value);
  if (typeof r.rigid_flex === "string") { const j = pro.junction = pro.junction && typeof pro.junction === "object" ? pro.junction : {}; j.rigid_flex = JSON.parse(r.rigid_flex); }
  // a via the net class asks for is one the board's minimums allow: lower them to it (KiCad's stock minimums are a 0.5 mm via on a 0.3 mm hole)
  const vd = typeof c.via_diameter === "number" ? c.via_diameter : 0, vh = typeof c.via_drill === "number" ? c.via_drill : 0;
  if (vd > 0 && (rules.min_via_diameter === undefined ? 0.5 : rules.min_via_diameter) > vd) rules.min_via_diameter = vd;
  if (vh > 0 && (rules.min_through_hole_diameter === undefined ? 0.3 : rules.min_through_hole_diameter) > vh) rules.min_through_hole_diameter = vh;
  if (vd > vh && vh > 0) { const ann = +((vd - vh) / 2).toFixed(4); if ((rules.min_via_annular_width === undefined ? 0.1 : rules.min_via_annular_width) > ann) rules.min_via_annular_width = ann; }
}

/** Set (or with undefined, delete) the value at a path of a project file's JSON. */
export function setPath(pro: any, path: string[], value: unknown): void {
  let at = pro; for (const key of path.slice(0, -1)) { if (!at[key] || typeof at[key] !== "object") at[key] = {}; at = at[key]; }
  const last = path[path.length - 1]; if (value === undefined) delete at[last]; else at[last] = JSON.parse(JSON.stringify(value));
}
export function getPath(pro: any, path: string[]): unknown {
  let at = pro; for (const key of path) { if (!at || typeof at !== "object") return undefined; at = at[key]; }
  return at === undefined ? undefined : JSON.parse(JSON.stringify(at));
}

/** Apply an accepted proposal through the editor's own commit path: local apply, op to the server, one undo step. */
export function applyProposal(p: Proposal): { ok: boolean; reason?: string } {
  const ed = ED();
  if (ed.viewOnly) return { ok: false, reason: "You have view-only access to this project." };
  const stale = staleReason(p); if (stale) return { ok: false, reason: stale };
  if (p.rules) { const r = p.rules; const save = ed.dialogs && ed.dialogs.saveProject; if (!save) return { ok: false, reason: "This editor cannot change the project's board rules." };
    save((pro: any) => writeRules(pro, r), "board rules").catch((err: unknown) => console.warn("board rules were not saved:", err)); }
  if (p.changes.length) ed.api.commitChanges(p.changes, "AI: " + p.title);
  clearPreview();
  return { ok: true };
}

// ---------------------------------------------------------------- canvas preview

const NS = "http://www.w3.org/2000/svg";
const COLOR = { add: "#1f9d55", modify: "#d98e04", remove: "#d64545" };
let previewOf: string | null = null, previewed: Proposal | null = null, lastZoom = 0;

function layer(): SVGGElement | null {
  const root = document.getElementById("ovRoot"); if (!root) return null;
  let g = document.getElementById("aiG") as unknown as SVGGElement | null;
  if (!g) { g = document.createElementNS(NS, "g") as SVGGElement; g.setAttribute("id", "aiG"); g.setAttribute("pointer-events", "none"); root.appendChild(g); }
  return g;
}

export function clearPreview(): void {
  const g = document.getElementById("aiG"); if (g) g.replaceChildren();
  previewed = null;
  if (previewOf) { previewOf = null; try { ED().api.toolCtx().setHighlight(null); } catch { /* editor gone */ } }
}
export const previewing = () => previewOf;
/** The boxes are sized in screen pixels, so a zoom redraws them (the view is left where the person put it). */
export function refreshPreview(): void {
  const ed = ED(); if (!previewed || !ed || ed.zoom === lastZoom) return;
  const p = previewed; noScroll = true; try { showPreview(p); } finally { noScroll = false; }
}
let noScroll = false;

/**
 * Show what a proposal would do, on the canvas, without doing it: the new and changed items are
 * drawn from a scratch copy as a ghost over the sheet, and every touched item gets a box —
 * green for new, amber for changed, red for removed.
 */
export function showPreview(p: Proposal, quiet = false): void {
  clearPreview();
  const ed = ED(); const doc = ed?.kdoc; const g = layer(); const k = K(); if (!doc || !g || openEntry()?.docId !== p.docId) return;
  previewOf = p.id; previewed = p; lastZoom = ed.zoom;
  const scratch = Object.assign({}, doc, { items: new Map(), lib: new Map(doc.lib) });
  for (const c of p.changes) if (c.kind !== "REMOVED") { try { k.applyChange(scratch, c, ed.IU); } catch (e) { console.warn("assistant: preview item skipped", e); } }
  const boxes: { b: number[]; kind: keyof typeof COLOR }[] = [];
  const grow = (b: number[] | null, m: number) => (b ? [b[0] - m, b[1] - m, b[2] + m, b[3] + m] : null);
  for (const c of p.changes) {
    const now = doc.items.get(c.id), next: any = scratch.items.get(c.id);
    if (c.kind === "REMOVED") { const b = grow(now && now.bbox, 0.4); if (b) boxes.push({ b, kind: "remove" }); }
    else if (c.kind === "ADDED") { const b = grow(next && next.bbox, 0.4); if (b) boxes.push({ b, kind: "add" }); }
    else { const b = grow((next && next.bbox) || (now && now.bbox), 0.4); if (b) boxes.push({ b, kind: "modify" }); }
  }
  // the ghost: only what is new or changed, drawn by the same painter as the sheet
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const it of scratch.items.values() as Iterable<any>) if (it.bbox) { x0 = Math.min(x0, it.bbox[0]); y0 = Math.min(y0, it.bbox[1]); x1 = Math.max(x1, it.bbox[2]); y1 = Math.max(y1, it.bbox[3]); }
  if (isFinite(x0)) {
    try {
      const svg: string = k.renderSvg(scratch, { bbox: [x0 - 2, y0 - 2, x1 + 2, y1 + 2], background: null, frame: false, hidden: ed.hiddenLayers });
      const parsed = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
      const vb = (parsed.getAttribute("viewBox") || "").split(/\s+/).map(Number);
      if (vb.length === 4 && vb.every(isFinite)) {
        const ghost = document.importNode(parsed, true) as unknown as SVGSVGElement;
        ghost.setAttribute("x", String(vb[0])); ghost.setAttribute("y", String(vb[1])); ghost.setAttribute("width", String(vb[2])); ghost.setAttribute("height", String(vb[3]));
        ghost.setAttribute("opacity", "0.85"); g.appendChild(ghost);
      }
    } catch (e) { console.warn("assistant: ghost preview failed", e); }
  }
  const px = 1 / Math.max(0.5, (document.getElementById("world")?.getBoundingClientRect().width || 1000) / (ed.vb[2] / (ed.vbPerMm || 1)));
  for (const { b, kind } of boxes) {
    const r = document.createElementNS(NS, "rect");
    r.setAttribute("x", String(b[0])); r.setAttribute("y", String(b[1])); r.setAttribute("width", String(Math.max(b[2] - b[0], 0.2))); r.setAttribute("height", String(Math.max(b[3] - b[1], 0.2)));
    r.setAttribute("fill", COLOR[kind]); r.setAttribute("fill-opacity", "0.10"); r.setAttribute("stroke", COLOR[kind]); r.setAttribute("stroke-width", String(1.6 * px));
    r.setAttribute("stroke-dasharray", kind === "add" ? "" : `${5 * px} ${3 * px}`); r.setAttribute("rx", String(2 * px));
    g.appendChild(r);
  }
  // bring it into view when it is off screen
  if (boxes.length && !noScroll && !quiet) {
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
    for (const { b } of boxes) { bx0 = Math.min(bx0, b[0]); by0 = Math.min(by0, b[1]); bx1 = Math.max(bx1, b[2]); by1 = Math.max(by1, b[3]); }
    const stage = document.getElementById("stage"), world = document.getElementById("world");
    if (stage && world) {
      const sr = stage.getBoundingClientRect(), wr = world.getBoundingClientRect(); const per = ed.vbPerMm || 1;
      const toX = (x: number) => wr.left + ((x - ed.vb[0] / per) / (ed.vb[2] / per)) * wr.width, toY = (y: number) => wr.top + ((y - ed.vb[1] / per) / (ed.vb[3] / per)) * wr.height;
      const cx = toX((bx0 + bx1) / 2), cy = toY((by0 + by1) / 2);
      if (cx < sr.left + 40 || cx > sr.right - 40 || cy < sr.top + 40 || cy > sr.bottom - 40) centreOn((bx0 + bx1) / 2, (by0 + by1) / 2);
    }
  }
}
