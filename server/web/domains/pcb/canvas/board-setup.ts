// kicad-canvas / board-setup — the board-level sections of a .kicad_pcb that Board Setup edits:
// (general …), (layers …) and (setup …) with its (stackup …).  Reading them out of the file text, the
// layer table of PANEL_SETUP_LAYERS, the physical stackup rows, solder mask / paste and board finish
// values, and writing the sections back the way PCB_IO_KICAD_SEXPR::formatBoardLayers / formatSetup and
// BOARD_STACKUP::FormatBoardStackup do.
//
// These sections are not items, so they do not travel in item ops.  The web carries them in one change
// of its own — { id: "board-setup", kind: "MODIFIED", typeName: "BOARD_SETUP", properties: [{ name:
// "layers" | "setup" | "general", after: { type: "sexpr", v: "(layers …)" } }] } — which every web client
// applies (applyBoardSetup) and the desktop skips as an unknown item.
// Pure functions; KiCadCanvas.boardSetup for the node tests.
import { kid, kids, num, parse, parseAll, quotedMask, str } from "./sexpr";
import { type PlotParams, plotParamsText, readPlotParams } from "./plot-params";
import { stringFromValue } from "../../../shared/units";

const isList = Array.isArray;
const quote = (s: string): string => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
function idxOf(node: SNode, key: string): number { for (let j = 1; j < node.length; j++) { const c = node[j]; if (isList(c) && c[0] === key) return j; } return -1; }
const kidStr = (node: SNode | null, key: string): string => { const k = node ? (kid(node, key) as SNode | null) : null; return k ? str(k[1]) : ""; };
const kidNum = (node: SNode | null, key: string, def = 0): number => { const k = node ? (kid(node, key) as SNode | null) : null; return k ? num(k[1], def) : def; };
const yes = (node: SNode | null, key: string, def: boolean): boolean => { const k = node ? (kid(node, key) as SNode | null) : null; return k ? str(k[1]) !== "no" : def; };
const fmt = (v: number): string => String(+(+v).toFixed(6));

// ---------------------------------------------------------------- the sections in a file
export interface BoardHeader { general: SNode | null; layers: SNode | null; setup: SNode | null; version: number; variants?: SNode | null }
const HEADER_KEYS = new Set(["general", "layers", "setup", "version", "variants"]);
/**
 * The header sections of a board file, without parsing the whole board: the top level is walked by
 * parentheses and only the wanted lists go through the reader.
 */
export function boardHeader(text: string): BoardHeader {
  const out: BoardHeader = { general: null, layers: null, setup: null, version: 0 };
  const n = text.length;
  let i = text.indexOf("(kicad_pcb"); if (i < 0) return out;
  i += 10;
  let found = 0;
  while (i < n && found < 5) {
    const c = text[i];
    if (c === "(") {
      // the keyword
      let j = i + 1; while (j < n && /[A-Za-z_0-9]/.test(text[j])) j++;
      const key = text.slice(i + 1, j);
      // the matching parenthesis
      let depth = 0, k = i;
      for (; k < n; k++) {
        const ch = text[k];
        if (ch === '"') { k++; while (k < n && text[k] !== '"') { if (text[k] === "\\") k++; k++; } }
        else if (ch === "(") depth++;
        else if (ch === ")") { depth--; if (!depth) break; }
      }
      if (HEADER_KEYS.has(key)) {
        const node = parse(text.slice(i, k + 1)) as SNode | null;
        if (node) { if (key === "version") out.version = num(node[1], 0); else if (key === "general") out.general = node; else if (key === "layers") out.layers = node; else if (key === "variants") out.variants = node; else out.setup = node; found++; }
      } else if (key === "footprint" || key === "segment" || key === "via" || key === "zone" || key === "gr_line") break;   // the header is over
      i = k + 1;
    } else if (c === ")") break;
    else i++;
  }
  return out;
}

// ---------------------------------------------------------------- layers (PANEL_SETUP_LAYERS)
export interface LayerRow {
  /** the canonical name ("F.Cu", "User.1") */
  name: string; id: number;
  /** signal | power | mixed | jumper for copper; user | front | back for the rest */
  type: string;
  /** the user's name for it, "" when it is the canonical one */
  userName: string;
  enabled: boolean; copper: boolean;
  /** required layers cannot be switched off */
  mandatory: boolean;
  /** the panel's description column */
  description: string;
  userDefined: boolean;
}
const D_ON = "On-board, non-copper", D_AUX = "Auxiliary";
/** [canonical name, id, default user name, description, mandatory] in the panel's row order around the copper stack. */
const FRONT_TECH: [string, number, string, string, boolean][] = [
  ["F.CrtYd", 31, "F.Courtyard", "Off-board, testing", true], ["F.Fab", 35, "F.Fab", "Off-board, manufacturing", false], ["F.Adhes", 9, "F.Adhesive", D_ON, false],
  ["F.Paste", 13, "F.Paste", D_ON, false], ["F.SilkS", 5, "F.Silkscreen", D_ON, false], ["F.Mask", 1, "F.Mask", D_ON, false]];
const BACK_TECH: [string, number, string, string, boolean][] = [
  ["B.Mask", 3, "B.Mask", D_ON, false], ["B.SilkS", 7, "B.Silkscreen", D_ON, false], ["B.Paste", 15, "B.Paste", D_ON, false],
  ["B.Adhes", 11, "B.Adhesive", D_ON, false], ["B.Fab", 33, "B.Fab", "Off-board, manufacturing", false], ["B.CrtYd", 29, "B.Courtyard", "Off-board, testing", true]];
const OTHER: [string, number, string, string, boolean][] = [
  ["Edge.Cuts", 25, "Edge.Cuts", "Board contour", true], ["Margin", 27, "Margin", "Board contour setback", true], ["Eco1.User", 21, "User.Eco1", D_AUX, false],
  ["Eco2.User", 23, "User.Eco2", D_AUX, false], ["Cmts.User", 19, "User.Comments", D_AUX, false], ["Dwgs.User", 17, "User.Drawings", D_AUX, false]];
/** LSET::TechAndUserUIOrder — the order formatBoardLayers writes the non-copper layers in. */
const FILE_ORDER = ["F.Adhes", "B.Adhes", "F.Paste", "B.Paste", "F.SilkS", "B.SilkS", "F.Mask", "B.Mask", "Dwgs.User", "Cmts.User", "Eco1.User", "Eco2.User", "Edge.Cuts", "Margin", "F.CrtYd", "B.CrtYd", "F.Fab", "B.Fab"];
export const MAX_USER_LAYERS = 45;
export const copperLayerId = (name: string): number => (name === "F.Cu" ? 0 : name === "B.Cu" ? 2 : 2 * (Number(/^In(\d+)\.Cu$/.exec(name)?.[1] || 0) + 1));
export const userLayerId = (n: number): number => 39 + 2 * (n - 1);
/** The copper stack for a layer count: F.Cu, In1.Cu … In(n-2).Cu, B.Cu. */
export function copperNames(count: number): string[] { const out = ["F.Cu"]; for (let i = 1; i <= count - 2; i++) out.push(`In${i}.Cu`); out.push("B.Cu"); return out; }
export const COPPER_TYPES: [string, string][] = [["signal", "signal"], ["power", "power plane"], ["mixed", "mixed"], ["jumper", "jumper"]];
export const USER_TYPES: [string, string][] = [["user", "Auxiliary"], ["front", "Off-board, front"], ["back", "Off-board, back"]];

/** True when the file numbers its layers the way KiCad 9 and later do (B.Cu is 2, not 31). */
export function modernLayerIds(layers: SNode | null): boolean {
  if (!layers) return true;
  for (const l of layers.slice(1)) if (isList(l) && str(l[1]) === "B.Cu") return num(l[0], 2) === 2;
  return true;
}

/** The panel's rows for a (layers …) section: every layer KiCad offers, enabled or not. */
export function layerRows(layers: SNode | null): LayerRow[] {
  const have = new Map<string, { type: string; userName: string; id: number }>();
  const cu: string[] = [];
  for (const l of (layers || []).slice(1)) {
    if (!isList(l)) continue;
    const name = str(l[1]), type = str(l[2]);
    have.set(name, { type, userName: l[3] !== undefined ? str(l[3]) : "", id: num(l[0], 0) });
    if (/\.Cu$/.test(name)) cu.push(name);
  }
  const stack = cu.length >= 2 ? copperNames(cu.length) : copperNames(2);
  const rows: LayerRow[] = [];
  const tech = (t: [string, number, string, string, boolean]): void => {
    const h = have.get(t[0]);
    rows.push({ name: t[0], id: t[1], type: "user", userName: h && h.userName ? h.userName : "", enabled: !!h || !layers, copper: false, mandatory: t[4], description: t[3], userDefined: false });
  };
  FRONT_TECH.forEach(tech);
  for (const name of stack) { const h = have.get(name); rows.push({ name, id: copperLayerId(name), type: h ? h.type : "signal", userName: h ? h.userName : "", enabled: true, copper: true, mandatory: true, description: "", userDefined: false }); }
  BACK_TECH.forEach(tech);
  OTHER.forEach(tech);
  for (let n = 1; n <= MAX_USER_LAYERS; n++) {
    const name = `User.${n}`, h = have.get(name); if (!h) continue;
    rows.push({ name, id: userLayerId(n), type: h.type === "front" || h.type === "back" ? h.type : "user", userName: h.userName, enabled: true, copper: false, mandatory: false, description: "", userDefined: true });
  }
  return rows;
}
/** The default (KiCad UI) name of a layer: what the name box shows when the user gave none. */
export function defaultLayerName(name: string): string {
  for (const t of [...FRONT_TECH, ...BACK_TECH, ...OTHER]) if (t[0] === name) return t[2];
  return name;
}
/** Why a layer name is not acceptable, or "" (PANEL_SETUP_LAYERS::testLayerNames). */
export function layerNameError(rows: LayerRow[], row: LayerRow, name: string): string {
  if (!name) return "Layer must have a name.";
  if (/[ %$"\\/]/.test(name)) return `%, $, \", \\, / and spaces are forbidden in layer names.`.replace("%, ", "%, ");
  const shown = (r: LayerRow): string => r.userName || (r.copper || r.userDefined ? r.name : defaultLayerName(r.name));
  for (const r of rows) if (r !== row && r.enabled && (shown(r) === name || r.name === name)) return `Layer name '${name}' already in use.`;
  return "";
}

/** (layers …) for the rows, in formatBoardLayers' order: the copper stack, then the technical and user layers. */
export function layersText(rows: LayerRow[]): string {
  const on = rows.filter((r) => r.enabled);
  const line = (r: LayerRow): string => `(${r.id} ${quote(r.name)} ${r.type}${r.userName && r.userName !== r.name ? " " + quote(r.userName) : ""})`;
  const out: string[] = [];
  for (const r of on) if (r.copper) out.push(line(r));
  for (const name of FILE_ORDER) { const r = on.find((x) => x.name === name); if (r) out.push(line(r)); }
  for (const r of on) if (r.userDefined) out.push(line(r));
  return "(layers " + out.join(" ") + ")";
}
/** Set the copper layer count of the rows (2, 4 … 32): inner layers appear as signal layers or go away. */
export function setCopperCount(rows: LayerRow[], count: number): LayerRow[] {
  const n = Math.max(2, Math.min(32, count)), stack = copperNames(n);
  const old = new Map(rows.filter((r) => r.copper).map((r) => [r.name, r]));
  const cu: LayerRow[] = stack.map((name) => old.get(name) || { name, id: copperLayerId(name), type: "signal", userName: "", enabled: true, copper: true, mandatory: true, description: "", userDefined: false });
  const first = rows.findIndex((r) => r.copper), rest = rows.filter((r) => !r.copper);
  return [...rest.slice(0, first), ...cu, ...rest.slice(first)];
}

// ---------------------------------------------------------------- physical stackup (PANEL_SETUP_BOARD_STACKUP)
export interface StackupRow { layer: string; id: string; type: string; material: string; thickness: number | null; locked: boolean; color: string; epsilonR: number | null; lossTangent: number | null; sub: boolean }
/** The rows of the Physical Stackup table for a (setup (stackup …)); [] when the board has no stackup. */
export function stackupRows(setup: SNode | null, userNames?: Map<string, string>): StackupRow[] {
  const st = setup ? (kid(setup, "stackup") as SNode | null) : null; if (!st) return [];
  const rows: StackupRow[] = [];
  for (const l of kids(st, "layer") as SNode[]) {
    const name = str(l[1]), diel = /^dielectric (\d+)$/.exec(name);
    // sub-layers of a dielectric follow an `addsublayer` atom: split the children there
    const groups: SNode[] = [["layer", name]];
    for (let j = 2; j < l.length; j++) { const c = l[j]; if (c === "addsublayer") groups.push(["layer", name]); else if (isList(c)) (groups[groups.length - 1] as SNode).push(c); }
    const type = kidStr(groups[0], "type");
    groups.forEach((g, gi) => {
      const th = kid(g, "thickness") as SNode | null;
      rows.push({ layer: diel ? `Dielectric ${diel[1]}${groups.length > 1 ? ` (${gi + 1}/${groups.length})` : ""}` : (userNames && userNames.get(name)) || name, id: diel ? diel[1] : "",
        type: type === "copper" ? "Copper" : type === "core" ? "Core" : type === "prepreg" ? "PrePreg" : type, material: kidStr(g, "material"),
        thickness: th ? num(th[1], 0) : null, locked: !!th && th.includes("locked"), color: kidStr(g, "color"),
        epsilonR: kid(g, "epsilon_r") ? kidNum(g, "epsilon_r") : null, lossTangent: kid(g, "loss_tangent") ? kidNum(g, "loss_tangent") : null, sub: gi > 0 });
    });
  }
  return rows;
}
/** "Board thickness from stackup": copper and dielectric thicknesses plus the solder masks. */
export function stackupThickness(rows: StackupRow[]): number {
  let t = 0; for (const r of rows) if (r.thickness !== null && (r.type === "Copper" || r.type === "Core" || r.type === "PrePreg" || /Solder Mask/.test(r.type))) t += r.thickness;
  return +t.toFixed(6);
}

export const COPPER_FINISHES = ["None", "ENIG", "ENEPIG", "HAL SnPb", "HAL lead-free", "Hard gold", "Immersion tin", "Immersion nickel", "Immersion silver", "Immersion gold", "HT_OSP", "OSP", "User defined"];
export interface BoardFinish { copperFinish: string; edgeConnector: "no" | "yes" | "bevelled"; edgePlating: boolean; hasStackup: boolean }
export function boardFinish(setup: SNode | null): BoardFinish {
  const st = setup ? (kid(setup, "stackup") as SNode | null) : null;
  const ec = kidStr(st, "edge_connector");
  return { copperFinish: kidStr(st, "copper_finish") || "None", edgeConnector: ec === "bevelled" ? "bevelled" : ec === "yes" ? "yes" : "no", edgePlating: yes(st, "edge_plating", false), hasStackup: !!st };
}

export interface MaskPaste { maskExpansion: number; maskMinWidth: number; pasteClearance: number; pasteRatio: number; allowBridges: boolean; tentFront: boolean; tentBack: boolean }
export function maskPaste(setup: SNode | null): MaskPaste {
  const tent = setup ? (kid(setup, "tenting") as SNode | null) : null;
  // KiCad 8 wrote (tenting front back); 9 and later (tenting (front yes) (back yes))
  const legacy = tent && tent.slice(1).some((x) => !isList(x));
  return { maskExpansion: kidNum(setup, "pad_to_mask_clearance"), maskMinWidth: kidNum(setup, "solder_mask_min_width"), pasteClearance: kidNum(setup, "pad_to_paste_clearance"),
    pasteRatio: kidNum(setup, "pad_to_paste_clearance_ratio"), allowBridges: yes(setup, "allow_soldermask_bridges_in_footprints", false),
    tentFront: tent ? (legacy ? tent.includes("front") : yes(tent, "front", true)) : true, tentBack: tent ? (legacy ? tent.includes("back") : yes(tent, "back", true)) : true };
}
/** BOARD_DESIGN_SETTINGS' via protection defaults (m_FillVias … m_CoverViasBack), read from (tenting) (covering) (plugging) (capping) (filling). */
export interface ViaProtection { fill: boolean; cap: boolean; plugFront: boolean; plugBack: boolean; tentFront: boolean; tentBack: boolean; coverFront: boolean; coverBack: boolean }
export function viaProtection(setup: SNode | null): ViaProtection {
  const m = maskPaste(setup);
  const side = (key: string): SNode | null => setup ? (kid(setup, key) as SNode | null) : null;
  return { fill: yes(setup, "filling", false), cap: yes(setup, "capping", false), plugFront: yes(side("plugging"), "front", false), plugBack: yes(side("plugging"), "back", false),
    tentFront: m.tentFront, tentBack: m.tentBack, coverFront: yes(side("covering"), "front", false), coverBack: yes(side("covering"), "back", false) };
}
export interface DashRatios { dash: number; gap: number }
export function dashRatios(setup: SNode | null): DashRatios {
  const pp = setup ? (kid(setup, "pcbplotparams") as SNode | null) : null;
  return { dash: kidNum(pp, "dashed_line_dash_ratio", 12), gap: kidNum(pp, "dashed_line_gap_ratio", 3) };
}

// ---------------------------------------------------------------- the drill chart (PANEL_SETUP_DRILL_CHART, DRILL_SYMBOL_PROFILE)
export const DRILL_GROUP_KEYS = ["size", "slot", "plating", "span", "operation", "hole_function", "protection", "post_machining"];
export const DRILL_MARK_POLICIES = ["shapes", "letters", "shapes_then_letters", "size_text"];
/** DRILL_SYMBOL_ASSIGNMENT: a group's mark (a curated shape index, a letter, or the hole size as text) and its description. */
export interface DrillAssignment { key: string; mode: "shape" | "letter" | "size_text"; shape: number; letter: string; descr: string }
/**
 * DRILL_SYMBOL_PROFILE.  `name` and `assignments` are read from the file; when an edit leaves `assignments` undefined the
 * profile node's own (name …) and (assignment …) entries are kept as they are.
 */
export interface DrillProfile { groupBy: string[]; markPolicy: string; size: number; width: number; freeze: boolean; name?: string; assignments?: DrillAssignment[] }
export const DRILL_PROFILE_DEFAULT: DrillProfile = { groupBy: ["size", "slot", "plating", "span", "operation", "post_machining"], markPolicy: "shapes_then_letters", size: 1.5, width: 0.15, freeze: true };
export function drillProfile(setup: SNode | null): DrillProfile {
  const p = setup ? (kid(setup, "drill_symbol_profile") as SNode | null) : null;
  if (!p) return { ...DRILL_PROFILE_DEFAULT, groupBy: DRILL_PROFILE_DEFAULT.groupBy.slice() };
  const g = kid(p, "group_by") as SNode | null;
  const assignments: DrillAssignment[] = [];
  for (const a of kids(p, "assignment") as SNode[]) {
    const m = kid(a, "mark") as SNode | null, mode = m ? str(m[1]) : "shape";
    assignments.push({ key: kidStr(a, "key"), mode: mode === "letter" ? "letter" : mode === "size_text" ? "size_text" : "shape",
      shape: mode === "shape" && m ? num(m[2], 0) : 0, letter: mode === "letter" && m ? str(m[2]) : "", descr: kidStr(a, "descr") });
  }
  // DRILL_SYMBOL_PROFILE keeps them in a std::map: sorted by key, one per key
  const byKey = new Map<string, DrillAssignment>(); for (const a of assignments) byKey.set(a.key, a);
  return { groupBy: g ? g.slice(1).map((x) => str(x)) : [], markPolicy: kidStr(p, "default_marks") || "shapes_then_letters", size: kidNum(p, "size", 1.5), width: kidNum(p, "width", 0.15), freeze: yes(p, "freeze_assignments", true),
    name: kidStr(p, "name"), assignments: [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) };
}
/** formatDrillSymbolProfile's (assignment (key "k") (mark shape N | letter "A" | size_text)(descr "…")). */
function drillAssignmentText(a: DrillAssignment): string {
  const mark = a.mode === "shape" ? `shape ${a.shape | 0}` : a.mode === "letter" ? `letter ${quote(a.letter)}` : "size_text";
  return `(assignment (key ${quote(a.key)}) (mark ${mark})${a.descr ? `(descr ${quote(a.descr)})` : ""})`;
}
/** formatDrillSymbolProfile; null for the default profile (nothing is written).  The old node's name and assignments stay. */
function drillProfileText(d: DrillProfile, old: SNode | null): string | null {
  const keys = DRILL_GROUP_KEYS.filter((k) => d.groupBy.includes(k));
  const def = DRILL_PROFILE_DEFAULT;
  const rest = old ? old.slice(1).filter((c) => isList(c) && (c[0] === "name" || c[0] === "assignment")) as SNode[] : [];
  const name = d.assignments ? (d.name ? `(name ${quote(d.name)})` : "") : rest.filter((c) => c[0] === "name").map((c) => ser(c)).join("");
  const assigns = d.assignments ? d.assignments.map(drillAssignmentText).join("") : rest.filter((c) => c[0] === "assignment").map((c) => ser(c)).join("");
  if (!name && !assigns && keys.join() === def.groupBy.join() && d.markPolicy === def.markPolicy && Math.abs(d.size - def.size) < 1e-9 && Math.abs(d.width - def.width) < 1e-9 && d.freeze === def.freeze) return null;
  return `(drill_symbol_profile${name}(group_by${keys.map((k) => " " + k).join("")})(default_marks ${d.markPolicy})(size ${fmt(d.size)})(width ${fmt(d.width)})(freeze_assignments ${d.freeze ? "yes" : "no"})${assigns})`;
}

// ---------------------------------------------------------------- writing the (setup …) section
/** Serialize a header node the way the reader marked it (strings quoted where the file had them quoted). */
function ser(node: SNode | string | number, quotedSlot = false): string {
  if (!isList(node)) return typeof node === "number" ? fmt(node) : quotedSlot || !(/^[A-Za-z_][\w.:*+-]*$/.test(node) || /^0x[0-9a-fA-F_]+$/.test(node)) ? quote(node) : node;
  const q = quotedMask(node) as number;
  return "(" + node.map((c, j) => ser(c as SNode | string | number, j > 0 && j < 30 && ((q >> j) & 1) === 1)).join(" ") + ")";
}
function replaceOrInsert(setup: SNode, key: string, text: string | null, before: string[]): void {
  const i = idxOf(setup, key);
  if (text === null) { if (i > 0) setup.splice(i, 1); return; }
  const node = parse(text) as SNode;
  if (i > 0) { setup[i] = node; return; }
  let at = setup.length;
  for (const b of before) { const j = idxOf(setup, b); if (j > 0) { at = j; break; } }
  setup.splice(at, 0, node);
}
const AFTER_MASK = ["solder_mask_min_width", "pad_to_paste_clearance", "pad_to_paste_clearance_ratio", "allow_soldermask_bridges_in_footprints", "tenting", "covering", "plugging", "capping", "filling", "zone_defaults", "aux_axis_origin", "grid_origin", "pcbplotparams"];
export interface SetupEdit { maskPaste?: MaskPaste; finish?: BoardFinish; dash?: DashRatios; copper?: string[]; boardThickness?: number; drillProfile?: DrillProfile; stackup?: string; vias?: ViaProtection; /** DoSetDrillOrigin / DoSetGridOrigin: formatSetup writes an origin only when it is not 0, 0 */ origins?: { aux?: [number, number]; grid?: [number, number] }; /** (zone_defaults …), null to drop it */ zoneDefaults?: string | null }
/**
 * A copy of the (setup …) node with the edits laid in, in formatSetup's order and omission rules (a zero
 * minimum web width, paste clearance or ratio is not written).  `copper` re-syncs the stackup's copper and
 * dielectric layers with a new copper stack (BOARD_STACKUP::SynchronizeWithBoard: existing layers keep
 * their values, new dielectrics get BuildDefaultStackupList's).
 */
export function editSetup(setup: SNode | null, e: SetupEdit): SNode {
  const out = (setup ? parse(ser(setup)) : parse("(setup (pad_to_mask_clearance 0) (allow_soldermask_bridges_in_footprints no))")) as SNode;
  if (e.maskPaste) {
    const m = e.maskPaste;
    replaceOrInsert(out, "pad_to_mask_clearance", `(pad_to_mask_clearance ${fmt(m.maskExpansion)})`, AFTER_MASK);
    replaceOrInsert(out, "solder_mask_min_width", m.maskMinWidth ? `(solder_mask_min_width ${fmt(m.maskMinWidth)})` : null, AFTER_MASK.slice(1));
    replaceOrInsert(out, "pad_to_paste_clearance", m.pasteClearance ? `(pad_to_paste_clearance ${fmt(m.pasteClearance)})` : null, AFTER_MASK.slice(2));
    replaceOrInsert(out, "pad_to_paste_clearance_ratio", m.pasteRatio ? `(pad_to_paste_clearance_ratio ${fmt(m.pasteRatio)})` : null, AFTER_MASK.slice(3));
    replaceOrInsert(out, "allow_soldermask_bridges_in_footprints", `(allow_soldermask_bridges_in_footprints ${m.allowBridges ? "yes" : "no"})`, AFTER_MASK.slice(4));
    replaceOrInsert(out, "tenting", `(tenting (front ${m.tentFront ? "yes" : "no"}) (back ${m.tentBack ? "yes" : "no"}))`, AFTER_MASK.slice(5));
  }
  if (e.vias) {
    // formatSetup: (tenting …) (covering …) (plugging …) (capping …) (filling …)
    const v = e.vias, yn = (b: boolean): string => (b ? "yes" : "no");
    replaceOrInsert(out, "tenting", `(tenting (front ${yn(v.tentFront)}) (back ${yn(v.tentBack)}))`, AFTER_MASK.slice(5));
    replaceOrInsert(out, "covering", `(covering (front ${yn(v.coverFront)}) (back ${yn(v.coverBack)}))`, AFTER_MASK.slice(6));
    replaceOrInsert(out, "plugging", `(plugging (front ${yn(v.plugFront)}) (back ${yn(v.plugBack)}))`, AFTER_MASK.slice(7));
    replaceOrInsert(out, "capping", `(capping ${yn(v.cap)})`, AFTER_MASK.slice(8));
    replaceOrInsert(out, "filling", `(filling ${yn(v.fill)})`, AFTER_MASK.slice(9));
  }
  // formatSetup: (zone_defaults (property (layer …) (hatch_position (xy …))) …) after the via protection, before aux_axis_origin
  if (e.zoneDefaults !== undefined) replaceOrInsert(out, "zone_defaults", e.zoneDefaults, AFTER_MASK.slice(10));
  if (e.origins) {
    const o = e.origins, at = (key: string, p: [number, number]): string | null => (p[0] || p[1] ? `(${key} ${fmt(p[0])} ${fmt(p[1])})` : null);
    if (o.aux) replaceOrInsert(out, "aux_axis_origin", at("aux_axis_origin", o.aux), ["grid_origin", "drill_symbol_profile", "pcbplotparams"]);
    if (o.grid) replaceOrInsert(out, "grid_origin", at("grid_origin", o.grid), ["drill_symbol_profile", "pcbplotparams"]);
  }
  if (e.drillProfile) {
    // formatDrillSymbolProfile: written after grid_origin, before the plot parameters; a default profile writes nothing
    const old = kid(out, "drill_symbol_profile") as SNode | null;
    replaceOrInsert(out, "drill_symbol_profile", drillProfileText(e.drillProfile, old), ["pcbplotparams"]);
  }
  if (e.stackup) { const node = parse(e.stackup) as SNode, i = idxOf(out, "stackup"); if (i > 0) out[i] = node; else out.splice(1, 0, node); }
  if (e.dash) {
    const pp = kid(out, "pcbplotparams") as SNode | null;
    if (pp) { replaceOrInsert(pp, "dashed_line_dash_ratio", `(dashed_line_dash_ratio ${fmt(e.dash.dash)})`, ["dashed_line_gap_ratio", "svgprecision"]); replaceOrInsert(pp, "dashed_line_gap_ratio", `(dashed_line_gap_ratio ${fmt(e.dash.gap)})`, ["svgprecision"]); }
  }
  let st = kid(out, "stackup") as SNode | null;
  if (e.copper && st) {
    const thickness = e.boardThickness || 1.6, cuT = 0.035, n = e.copper.length;
    const masks = (kids(st, "layer") as SNode[]).filter((l) => /Solder Mask/.test(kidStr(l, "type"))).length;
    const dielT = +Math.max(0.01, (thickness - cuT * n - 0.01 * masks) / Math.max(1, n - 1)).toFixed(6);
    const oldCu = new Map<string, SNode>(), oldDiel = new Map<number, SNode>();
    let firstCu = -1, lastCu = -1;
    for (let j = 1; j < st.length; j++) {
      const l = st[j]; if (!isList(l) || l[0] !== "layer") continue;
      const name = str(l[1]), d = /^dielectric (\d+)$/.exec(name);
      if (d) oldDiel.set(Number(d[1]), l); else if (/\.Cu$/.test(name)) oldCu.set(name, l); else continue;
      if (firstCu < 0) firstCu = j; lastCu = j;
    }
    const mid: SNode[] = [];
    e.copper.forEach((name, k) => {
      mid.push(oldCu.get(name) || (parse(`(layer ${quote(name)} (type "copper") (thickness ${fmt(cuT)}))`) as SNode));
      if (k < n - 1) mid.push(oldDiel.get(k + 1) || (parse(`(layer "dielectric ${k + 1}" (type ${k % 2 === 0 ? '"core"' : '"prepreg"'}) (thickness ${fmt(dielT)}) (material "FR4") (epsilon_r 4.5) (loss_tangent 0.02))`) as SNode));
    });
    if (firstCu > 0) st.splice(firstCu, lastCu - firstCu + 1, ...mid);
  }
  if (e.finish) {
    if (!st && (e.finish.copperFinish !== "None" || e.finish.edgeConnector !== "no" || e.finish.edgePlating)) { st = parse("(stackup (dielectric_constraints no))") as SNode; out.splice(1, 0, st); }
    if (st) {
      const f = e.finish, tail = ["dielectric_constraints", "edge_connector", "edge_plating"];
      replaceOrInsert(st, "copper_finish", `(copper_finish ${quote(f.copperFinish)})`, tail);
      replaceOrInsert(st, "edge_connector", f.edgeConnector === "no" ? null : `(edge_connector ${f.edgeConnector})`, ["edge_plating"]);
      replaceOrInsert(st, "edge_plating", f.edgePlating ? "(edge_plating yes)" : null, []);
    }
  }
  return out;
}
export const sectionText = (node: SNode): string => ser(node);

/** A copy of the (setup …) node with its (pcbplotparams …) replaced (appended when it has none: it is the section's last token). */
export function setupWithPlotParams(setup: SNode | null, p: PlotParams, version: number): SNode {
  const out = (setup ? parse(ser(setup)) : parse("(setup)")) as SNode;
  const node = parse(plotParamsText(p, version)) as SNode;
  for (let j = 1; j < out.length; j++) { const c = out[j]; if (isList(c) && c[0] === "pcbplotparams") { out[j] = node; return out; } }
  out.push(node);
  return out;
}

// ---------------------------------------------------------------- the BOARD_SETUP change
export const BOARD_SETUP_TYPE = "BOARD_SETUP";
export function boardSetupChange(sections: { layers?: string; setup?: string; general?: string }): KChange {
  const properties: NonNullable<KChange["properties"]> = [];
  for (const name of ["general", "layers", "setup"] as const) { const v = sections[name]; if (v) properties.push({ name, after: { type: "sexpr", v } }); }
  return { id: "board-setup", kind: "MODIFIED", typeName: BOARD_SETUP_TYPE, properties };
}
/**
 * The board's own embedded files are a section too ((embedded_files …) after the items): a property "embedded_file"
 * carries one (file …) that replaces the board's file of its name, or joins them.  A board KiCad saved keeps there the
 * data of every footprint's embedded file (BOARD::FixupEmbeddedData copies it back into the footprints by name on load),
 * so a footprint file replaced in the web goes there as well, or KiCad would load the old one over it.
 */
export const EMBEDDED_FILE_PROP = "embedded_file";
/**
 * Board Setup > Embedded Files (PANEL_EMBEDDED_FILES::TransferDataFromWindow): "embedded_file_remove" names a file the
 * board no longer keeps (EMBEDDED_FILES::RemoveFile; an (embedded_files …) left empty is not written), and
 * "embedded_fonts" carries SetAreFontsEmbedded as "yes" / "no" (the (embedded_fonts …) before the files).
 */
export const EMBEDDED_FILE_REMOVE_PROP = "embedded_file_remove";
export const EMBEDDED_FONTS_PROP = "embedded_fonts";
export function embeddedFilesChange(files: string[], more?: { remove?: string[]; fonts?: boolean }): KChange {
  const properties: NonNullable<KChange["properties"]> = files.map((v) => ({ name: EMBEDDED_FILE_PROP, after: { type: "sexpr", v } }));
  for (const name of (more && more.remove) || []) properties.push({ name: EMBEDDED_FILE_REMOVE_PROP, after: { type: "string", v: name } });
  if (more && more.fonts !== undefined) properties.push({ name: EMBEDDED_FONTS_PROP, after: { type: "string", v: more.fonts ? "yes" : "no" } });
  return { id: "board-setup", kind: "MODIFIED", typeName: BOARD_SETUP_TYPE, properties };
}
/**
 * The board's (net_chains …) (after the items) is a section as well: a property "net_chains" carries the whole section,
 * or "" when the board has no chains left (PCB_IO_KICAD_SEXPR writes none then).
 */
export const NET_CHAINS_PROP = "net_chains";
export function netChainsChange(text: string): KChange {
  return { id: "board-setup", kind: "MODIFIED", typeName: BOARD_SETUP_TYPE, properties: [{ name: NET_CHAINS_PROP, after: { type: "sexpr", v: text } }] };
}
/**
 * The board's design variant registry (BOARD::m_variantNames / m_variantDescriptions, the header's (variants …) that
 * formatVariants writes after the setup, properties and nets): a property "variants" carries the whole section, or ""
 * when the board has no variants left.
 */
export const VARIANTS_PROP = "variants";
export function variantsChange(text: string): KChange {
  return { id: "board-setup", kind: "MODIFIED", typeName: BOARD_SETUP_TYPE, properties: [{ name: VARIANTS_PROP, after: { type: "sexpr", v: text } }] };
}
/** formatVariants: (variants (variant (name "A") (description "…")) …), "" with no variant. */
export function variantsSection(list: { name: string; description: string }[]): string {
  if (!list.length) return "";
  const q = (t: string): string => '"' + t.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n") + '"';
  return "(variants" + list.map((v) => `(variant (name ${q(v.name)})` + (v.description ? `(description ${q(v.description)})` : "") + ")").join("") + ")";
}
/**
 * The board's text-variable properties (BOARD::m_properties, the (property "k" "v") entries formatProperties writes
 * after the setup): a property "board_properties" carries all of them as the file writes them, "" when there are none.
 */
export const BOARD_PROPERTIES_PROP = "board_properties";
/** std::map< wxString, wxString >'s order: the keys compared code point by code point. */
function keyOrder(a: string, b: string): number {
  const x = Array.from(a), y = Array.from(b);
  for (let i = 0; i < x.length && i < y.length; i++) { const d = x[i].codePointAt(0)! - y[i].codePointAt(0)!; if (d) return d; }
  return x.length - y.length;
}
/** OUTPUTFORMATTER::Quotes: \n, \r, \\ and \" escaped. */
const quotes = (s: string): string => '"' + s.replace(/[\n\r\\"]/g, (c) => (c === "\n" ? "\\n" : c === "\r" ? "\\r" : "\\" + c)) + '"';
/** PCB_IO_KICAD_SEXPR::formatProperties: one (property "k" "v") per entry, in the map's key order. */
export function boardPropertiesText(props: Record<string, string>): string {
  return Object.keys(props).sort(keyOrder).map((k) => `(property ${quotes(k)} ${quotes(props[k])})`).join("\n");
}
export function boardPropertiesChange(props: Record<string, string>): KChange {
  return { id: "board-setup", kind: "MODIFIED", typeName: BOARD_SETUP_TYPE, properties: [{ name: BOARD_PROPERTIES_PROP, after: { type: "sexpr", v: boardPropertiesText(props) } }] };
}
/** The (property "k" "v") entries at the top level of a board file, as PCB_IO_KICAD_SEXPR_PARSER::parseBOARD_unchecked
 *  collects them (std::map::insert: the first of a repeated key is kept). */
export function boardFileProperties(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const n = text.length;
  let i = text.indexOf("(kicad_pcb"); if (i < 0) return out;
  i += 10;
  while (i < n) {
    const c = text[i];
    if (c === "(") {
      let j = i + 1; while (j < n && /[A-Za-z_0-9]/.test(text[j])) j++;
      const key = text.slice(i + 1, j);
      let depth = 0, k = i;
      for (; k < n; k++) {
        const ch = text[k];
        if (ch === '"') { k++; while (k < n && text[k] !== '"') { if (text[k] === "\\") k++; k++; } }
        else if (ch === "(") depth++;
        else if (ch === ")") { depth--; if (!depth) break; }
      }
      if (key === "property") {
        const node = parse(text.slice(i, k + 1)) as SNode | null;
        if (node && node.length >= 3) { const name = str(node[1]); if (!Object.prototype.hasOwnProperty.call(out, name)) out[name] = str(node[2]); }
      }
      i = k + 1;
    } else if (c === ")") break;
    else i++;
  }
  return out;
}
/**
 * PCB_CONTROL::AppendBoard's text variables: LoadAndAppendBoard leaves the board with the appended file's properties
 * (BOARD::SetProperties at the end of the parse), then every property the board had before is laid back over them —
 * the keys only the appended board has are added, a key both have keeps this board's value.  Null when that adds none.
 */
export function appendBoardProperties(ours: Record<string, string> | null | undefined, appended: string): KChange | null {
  const merged = boardFileProperties(appended), old = ours || {};
  let added = false;
  for (const k of Object.keys(merged)) if (!Object.prototype.hasOwnProperty.call(old, k)) added = true;
  if (!added) return null;
  for (const k of Object.keys(old)) merged[k] = old[k];
  return boardPropertiesChange(merged);
}
/**
 * BOARD::SynchronizeProperties: `if( m_project && !m_project->IsNullProject() ) SetProperties( m_project->GetTextVars() )`
 * — the board's (property …) entries become exactly the project's text variables (.kicad_pro text_variables), the ones
 * only the board had (from an older file, or merged in by Append Board) dropped.  Null when they already are.
 */
export function synchronizeProperties(ours: Record<string, string> | null | undefined, projectVars: Record<string, unknown> | null | undefined): KChange | null {
  const want: Record<string, string> = {}, old = ours || {};
  for (const k of Object.keys(projectVars || {})) { const v = (projectVars as Record<string, unknown>)[k]; want[k] = v === null || v === undefined ? "" : String(v); }
  const ka = Object.keys(old), kb = Object.keys(want);
  if (ka.length === kb.length && kb.every((k) => Object.prototype.hasOwnProperty.call(old, k) && old[k] === want[k])) return null;
  return boardPropertiesChange(want);
}
/** The (file …) `file` into `files` (an (embedded_files …) node): in place of the one of its name, else last. */
export function putEmbeddedFile(files: SNode, file: SNode): void {
  const nameOf = (f: SNode): string => kidStr(f, "name");
  const name = nameOf(file);
  for (let j = 1; j < files.length; j++) { const c = files[j]; if (isList(c) && c[0] === "file" && nameOf(c as SNode) === name) { files[j] = file; return; } }
  files.push(file);
}
/** Lay a BOARD_SETUP change over header sections (a journal replay). */
export function applyHeaderChange(header: BoardHeader, change: KChange): BoardHeader {
  const out = { ...header };
  if (change.typeName !== BOARD_SETUP_TYPE) return out;
  for (const p of change.properties || []) {
    const v = p.after && typeof p.after.v === "string" ? (parse(p.after.v) as SNode | null) : null; if (!v) continue;
    if (p.name === "layers") out.layers = v; else if (p.name === "setup") out.setup = v; else if (p.name === "general") out.general = v; else if (p.name === "variants") out.variants = v;
  }
  for (const p of change.properties || []) if (p.name === VARIANTS_PROP && p.after && p.after.v === "") out.variants = null;
  return out;
}
/** Apply a BOARD_SETUP change to an open board document: its layer table and copper stack.  True when it was one. */
export function applyBoardSetup(doc: KDoc, change: KChange): boolean {
  if (!change || change.typeName !== BOARD_SETUP_TYPE || doc.type !== "pcb") return false;
  for (const p of change.properties || []) {
    if (p.name !== "layers" || !p.after || typeof p.after.v !== "string") continue;
    const node = parse(p.after.v) as SNode | null; if (!node) continue;
    doc.layers.clear(); doc.copper.length = 0;
    for (const l of node.slice(1)) {
      if (!isList(l)) continue;
      const name = str(l[1]), type = str(l[2]);
      doc.layers.set(name, { id: num(l[0], 0), type, userName: l[3] !== undefined ? str(l[3]) : "" });
      if (/\.Cu$/.test(name) && type !== "user") doc.copper.push(name);
    }
  }
  const d = doc as KDoc & { boardSetup?: BoardHeader; setupNode?: SNode | null; generalNode?: SNode | null; stackup?: SNode | null; embeddedFiles?: SNode | null; embeddedFonts?: boolean };
  for (const p of change.properties || []) {
    if (p.name !== EMBEDDED_FILE_PROP || !p.after || typeof p.after.v !== "string") continue;
    const f = parse(p.after.v) as SNode | null; if (!f || f[0] !== "file") continue;
    if (!d.embeddedFiles) d.embeddedFiles = ["embedded_files"];
    putEmbeddedFile(d.embeddedFiles, f);
  }
  for (const p of change.properties || []) {
    if (!p.after || typeof p.after.v !== "string") continue;
    if (p.name === EMBEDDED_FILE_REMOVE_PROP && d.embeddedFiles) {
      const files = d.embeddedFiles;
      for (let j = files.length - 1; j >= 1; j--) { const c = files[j]; if (isList(c) && c[0] === "file" && kidStr(c as SNode, "name") === p.after.v) files.splice(j, 1); }
      if (files.length <= 1) d.embeddedFiles = null;
    } else if (p.name === EMBEDDED_FONTS_PROP) d.embeddedFonts = p.after.v === "yes";
  }
  for (const p of change.properties || []) {
    // BOARD::SetProperties: the text variables ${k} falls back to after the project's
    if (p.name !== BOARD_PROPERTIES_PROP || !p.after || typeof p.after.v !== "string") continue;
    const props: Record<string, string> = {};
    for (const n of parseAll(p.after.v) as SNode[]) if (isList(n) && n[0] === "property" && n.length >= 3 && !Object.prototype.hasOwnProperty.call(props, str(n[1]))) props[str(n[1])] = str(n[2]);
    (doc as KDoc & { boardProperties?: Record<string, string> }).boardProperties = props;
  }
  for (const p of change.properties || []) {
    if (p.name !== NET_CHAINS_PROP || !p.after || typeof p.after.v !== "string") continue;
    const node = p.after.v.trim() ? parse(p.after.v) as SNode | null : null;
    doc.netChainsNode = node && node[0] === "net_chains" ? node : null;
  }
  d.boardSetup = applyHeaderChange(d.boardSetup || { general: null, layers: null, setup: null, version: 0 }, change);
  // the variant registry the toolbar's variant list reads (editor/variant.ts)
  if ((change.properties || []).some((p) => p.name === VARIANTS_PROP)) (doc as KDoc & { variantsNode?: SNode | null }).variantsNode = d.boardSetup.variants || null;
  for (const p of change.properties || []) {
    // the physical stackup and the board thickness follow the sections (impedance work and the 3D view read them)
    if (p.name === "setup" && d.boardSetup.setup) {
      d.setupNode = d.boardSetup.setup; d.stackup = (kid(d.boardSetup.setup, "stackup") as SNode | null) || null;
      // BOARD_DESIGN_SETTINGS' aux and grid origins (the drill / place file origin, the grid origin), 0, 0 when absent
      const o = d as { auxOrigin?: [number, number]; gridOrigin?: [number, number] }, xy = (key: string): [number, number] => { const n = kid(d.setupNode!, key) as SNode | null; return n ? [num(n[1], 0), num(n[2], 0)] : [0, 0]; };
      o.auxOrigin = xy("aux_axis_origin"); o.gridOrigin = xy("grid_origin");
    }
    if (p.name === "general" && d.boardSetup.general) { d.generalNode = d.boardSetup.general; const t = kid(d.boardSetup.general, "thickness") as SNode | null; if (t) doc.thickness = num(t[1], 1.6); }
  }
  return true;
}


// ---------------------------------------------------------------- design rule validation (BOARD_DESIGN_SETTINGS)
export interface RuleIssue { setting: string; message: string }
/** A millimetre value as StringFromValue( units, aAddUnitsText = true ) writes it in an error message. */
export function unitText(mm: number, units: "mm" | "in" | "mil"): string { return stringFromValue(mm, units, "pcb", true); }
const RANGES: [string, number, number][] = [
  ["min_clearance", 0, 25], ["min_connection", 0, 100], ["min_track_width", 0, 25], ["min_via_annular_width", 0, 25], ["min_via_diameter", 0, 25],
  ["min_through_hole_diameter", 0, 25], ["min_microvia_diameter", 0, 10], ["min_microvia_drill", 0, 10], ["min_hole_to_hole", 0, 10], ["min_hole_clearance", 0, 100],
  ["min_silk_clearance", -10, 100], ["min_groove_width", 0, 25], ["min_text_height", 0, 100], ["min_text_thickness", 0, 25], ["min_copper_edge_clearance", -0.01, 25]];
/** BOARD_DESIGN_SETTINGS::ValidateDesignRules over the project's (board.design_settings.rules) values (millimetres). */
export function validateDesignRules(rules: Record<string, number>, units: "mm" | "in" | "mil" = "mm", extra?: { maskExpansion?: number; maskMinWidth?: number; maskToCopper?: number; pasteMargin?: number; pasteRatio?: number }): RuleIssue[] {
  const out: RuleIssue[] = [];
  const range = (k: string, v: number | undefined, lo: number, hi: number): void => { if (v === undefined || !isFinite(v)) return; const iu = Math.round(v * 1e6); if (iu < Math.round(lo * 1e6) || iu > Math.round(hi * 1e6)) out.push({ setting: k, message: `Value must be between ${unitText(lo, units)} and ${unitText(hi, units)}.` }); };
  for (const [k, lo, hi] of RANGES) range(k, rules[k], lo, hi);
  const spokes = rules.min_resolved_spokes; if (spokes !== undefined && (spokes < 0 || spokes > 99)) out.push({ setting: "min_resolved_spokes", message: "Value must be between 0 and 99." });
  range("max_error", rules.max_error, 0.001, 0.1);
  if (extra) {
    range("solder_mask_expansion", extra.maskExpansion, -25, 25); range("solder_mask_min_width", extra.maskMinWidth, 0, 25); range("solder_mask_to_copper_clearance", extra.maskToCopper, 0, 25); range("solder_paste_margin", extra.pasteMargin, -25, 25);
    if (extra.pasteRatio !== undefined && (!isFinite(extra.pasteRatio) || extra.pasteRatio < -1 || extra.pasteRatio > 1)) out.push({ setting: "solder_paste_margin_ratio", message: "Value must be between -1.000 and 1.000." });
  }
  return out;
}
/** BOARD_DESIGN_SETTINGS::GetDesignRuleWarnings: the minimum via diameter below drill + 2 × annulus has no effect. */
export function designRuleWarnings(rules: Record<string, number>, units: "mm" | "in" | "mil" = "mm"): RuleIssue[] {
  const via = rules.min_via_diameter, drill = rules.min_through_hole_diameter, ring = rules.min_via_annular_width;
  if ([via, drill, ring].some((x) => x === undefined || !isFinite(x))) return [];
  const implied = +(drill + 2 * ring).toFixed(6);
  if (Math.round(via * 1e6) >= Math.round(implied * 1e6)) return [];
  return [{ setting: "min_via_diameter", message: `Minimum via diameter (${unitText(via, units)}) is smaller than the minimum drill size (${unitText(drill, units)}) plus twice the minimum annular width (${unitText(ring, units)}), so it has no effect. The effective minimum via diameter is ${unitText(implied, units)}.` }];
}
/** PCB_VIA::ValidateViaParameters for a Pre-defined Sizes row (NaN = the cell is empty). */
export function validateViaParameters(diameter: number, drill: number): { message: string; field: "diameter" | "drill" } | null {
  const has = (v: number): boolean => typeof v === "number" && isFinite(v);
  if (has(diameter) && diameter < 0.001) return { message: "Via diameter is too small.", field: "diameter" };
  if (has(drill) && drill < 0.001) return { message: "Via drill is too small.", field: "drill" };
  if (has(diameter) && !has(drill)) return { message: "No via hole size defined.", field: "drill" };
  if (has(drill) && !has(diameter)) return { message: "No via diameter defined.", field: "diameter" };
  if (has(diameter) && has(drill) && Math.round(diameter * 1e6) <= Math.round(drill * 1e6)) return { message: "Via hole size must be smaller than via diameter", field: "drill" };
  return null;
}

// ---------------------------------------------------------------- the physical stackup, edited (PANEL_SETUP_BOARD_STACKUP)
/** One stackup item as PANEL_SETUP_BOARD_STACKUP edits it: a board layer, or a dielectric with its sub-layers. */
export interface StackupLayer { name: string; type: string; color?: string; thickness?: number; locked?: boolean; material?: string; epsilonR?: number; lossTangent?: number; subs?: StackupSub[];
  /** a dielectric's (spec_frequency …) in Hz and (dielectric_model …): DIELECTRIC_PRMS::m_SpecFreq / m_DielectricModel */
  specFreq?: number; dielectricModel?: DielectricModel }
export interface StackupSub { thickness: number; locked?: boolean; material: string; epsilonR: number; lossTangent: number; color?: string; specFreq?: number; dielectricModel?: DielectricModel }
/** DIELECTRIC_MODEL: CONSTANT, DJORDJEVIC_SARKAR (the file's constant / djordjevic_sarkar) */
export type DielectricModel = "constant" | "djordjevic_sarkar";
/** The first file version that can say (spec_frequency …) and (dielectric_model …). */
export const SPEC_FREQ_VERSION = 20260511;
const dielModel = (g: SNode): DielectricModel => (kidStr(g, "dielectric_model") === "djordjevic_sarkar" ? "djordjevic_sarkar" : "constant");
const specFreqOf = (g: SNode): number => (kid(g, "spec_frequency") ? kidNum(g, "spec_frequency", 1e9) : 1e9);   // DIELECTRIC_PRMS: 1e9 for FR4 when the file does not say
/** The (stackup …) node's layers as editable items. */
export function stackupLayers(setup: SNode | null): StackupLayer[] {
  const st = setup ? (kid(setup, "stackup") as SNode | null) : null; if (!st) return [];
  const out: StackupLayer[] = [];
  for (const l of kids(st, "layer") as SNode[]) {
    const name = str(l[1]);
    const groups: SNode[] = [["layer", name]];
    for (let j = 2; j < l.length; j++) { const c = l[j]; if (c === "addsublayer") groups.push(["layer", name]); else if (isList(c)) (groups[groups.length - 1] as SNode).push(c); }
    const g0 = groups[0], th = kid(g0, "thickness") as SNode | null;
    const item: StackupLayer = { name, type: kidStr(g0, "type"), color: kidStr(g0, "color") || undefined, thickness: th ? num(th[1], 0) : undefined, locked: !!th && th.includes("locked"),
      material: kidStr(g0, "material") || undefined, epsilonR: kid(g0, "epsilon_r") ? kidNum(g0, "epsilon_r") : undefined, lossTangent: kid(g0, "loss_tangent") ? kidNum(g0, "loss_tangent") : undefined };
    if (/^dielectric \d+$/.test(name)) {
      item.specFreq = specFreqOf(g0); item.dielectricModel = dielModel(g0);
      item.subs = groups.slice(1).map((g) => { const t = kid(g, "thickness") as SNode | null; return { thickness: t ? num(t[1], 0) : 0, locked: !!t && t.includes("locked"), material: kidStr(g, "material"), epsilonR: kidNum(g, "epsilon_r", 1), lossTangent: kidNum(g, "loss_tangent", 0), color: kidStr(g, "color") || undefined, specFreq: specFreqOf(g), dielectricModel: dielModel(g) }; });
    }
    out.push(item);
  }
  return out;
}
/** BOARD_STACKUP::FormatBoardStackup: the (stackup …) text for edited layers, with the finish and impedance flags. */
export function stackupText(layers: StackupLayer[], finish: BoardFinish, impedanceControlled: boolean, castellated = false, fileVersion = 0): string {
  const parts: string[] = ["(stackup"];
  const f = (v: number): string => fmt(v);
  // a dielectric's frequency and model; before 20260511 a file cannot say them, so a constant model at the FR4
  // frequency (what an older file means anyway) is left out there
  const freq = (o: { specFreq?: number; dielectricModel?: DielectricModel; material?: string }): string => {
    if (o.specFreq === undefined || !o.material) return "";
    const model = o.dielectricModel || "constant";
    const implied = fileVersion > 0 && fileVersion < SPEC_FREQ_VERSION && model === "constant" && (o.specFreq === 1e9 || o.specFreq === 0);
    return implied ? "" : ` (spec_frequency ${f(o.specFreq)}) (dielectric_model ${model})`;
  };
  for (const l of layers) {
    let t = `(layer ${quote(l.name)} (type ${quote(l.type)})`;
    if (l.color) t += ` (color ${quote(l.color)})`;
    if (l.thickness !== undefined) t += ` (thickness ${f(l.thickness)}${l.locked ? " locked" : ""})`;
    if (l.material) t += ` (material ${quote(l.material)})`;
    if (l.epsilonR !== undefined) t += ` (epsilon_r ${f(l.epsilonR)})`;
    if (l.lossTangent !== undefined) t += ` (loss_tangent ${f(l.lossTangent)})`;
    t += freq(l);
    for (const s of l.subs || []) t += ` addsublayer${s.color ? ` (color ${quote(s.color)})` : ""} (thickness ${f(s.thickness)}${s.locked ? " locked" : ""}) (material ${quote(s.material)}) (epsilon_r ${f(s.epsilonR)}) (loss_tangent ${f(s.lossTangent)})${freq(s)}`;
    parts.push(t + ")");
  }
  if (finish.copperFinish && finish.copperFinish !== "None") parts.push(`(copper_finish ${quote(finish.copperFinish)})`);
  parts.push(`(dielectric_constraints ${impedanceControlled ? "yes" : "no"})`);
  if (finish.edgeConnector !== "no") parts.push(`(edge_connector ${finish.edgeConnector})`);
  if (castellated) parts.push("(castellated_pads yes)");
  if (finish.edgePlating) parts.push("(edge_plating yes)");
  return parts.join(" ") + ")";
}
/** A copy of (setup …) whose (stackup …) is replaced by `text` (inserted first when the board had none). */
export function setupWithStackup(setup: SNode | null, text: string): SNode {
  const out = (setup ? parse(ser(setup)) : parse("(setup (pad_to_mask_clearance 0) (allow_soldermask_bridges_in_footprints no))")) as SNode;
  const node = parse(text) as SNode, i = idxOf(out, "stackup");
  if (i > 0) out[i] = node; else out.splice(1, 0, node);
  return out;
}
/** Board thickness of edited stackup items: every thickness (dielectric sub-layers included). */
export function stackupLayersThickness(layers: StackupLayer[]): number {
  let t = 0; for (const l of layers) { if (l.thickness !== undefined && !/Silk|Paste/.test(l.type)) t += l.thickness; for (const s of l.subs || []) t += s.thickness; }
  return +t.toFixed(6);
}
/** onAdjustDielectricThickness's minimum: the thickness of everything that will not be adjusted (copper, masks, locked and secondary dielectrics). */
export function stackupFixedThickness(layers: StackupLayer[]): number {
  let t = 0;
  for (const l of layers) {
    if (/Silk|Paste/.test(l.type)) continue;
    if (!((l.type === "core" || l.type === "prepreg") && !l.locked)) t += l.thickness || 0;
    for (const s of l.subs || []) t += s.thickness;
  }
  return +t.toFixed(6);
}
/**
 * PANEL_SETUP_BOARD_STACKUP::setDefaultLayerWidths: the unlocked main dielectrics take what is left of `target`;
 * prepregs get 0.1 mm and the cores share the rest, unless a core would be thinner than a prepreg, when all of
 * them share it equally.  KiCad's message when nothing can be adjusted ("All dielectric  thickness layers are locked").
 */
export function adjustDielectrics(layers: StackupLayer[], target: number): string | null {
  const free = layers.filter((l) => (l.type === "core" || l.type === "prepreg") && !l.locked);
  if (!free.length) return "All dielectric  thickness layers are locked";
  const left = target - stackupFixedThickness(layers), PREPREG = 0.1;
  const cores = free.filter((l) => l.type === "core"), pre = free.filter((l) => l.type !== "core");
  let core = cores.length ? (left - PREPREG * pre.length) / cores.length : 0;
  if (!cores.length || core < PREPREG) { const each = left / free.length; for (const l of free) l.thickness = +Math.max(0, each).toFixed(6); return null; }
  for (const l of pre) l.thickness = PREPREG;
  for (const l of cores) l.thickness = +core.toFixed(6);
  return null;
}

/**
 * PCB_CONTROL::AppendBoard's layer synchronisation, as one BOARD_SETUP change (null when nothing changes): the copper
 * layer count grows to the appended board's when that has more (SetCopperLayerCount, the stackup re-synced by
 * BOARD_STACKUP::SynchronizeWithBoard), and every layer the appended board enables is enabled here too (a user layer it
 * defines is added with its type and name).  `from` / `to` are the copper counts for the info-bar message.
 */
export function appendBoardLayers(ours: { layers: SNode | null; setup: SNode | null }, appended: string): { change: KChange; from: number; to: number } | null {
  const theirs = boardHeader(appended); if (!theirs.layers) return null;
  let rows = layerRows(ours.layers);
  const from = rows.filter((r) => r.copper).length, other = layerRows(theirs.layers), to0 = other.filter((r) => r.copper).length;
  const to = Math.max(from, to0);
  let changed = false;
  if (to > from) { rows = setCopperCount(rows, to); changed = true; }
  for (const r of other) {
    if (r.copper || !r.enabled) continue;
    const mine = rows.find((x) => x.name === r.name);
    if (!mine) { rows.push({ ...r }); changed = true; }
    else if (!mine.enabled) { mine.enabled = true; changed = true; }
  }
  if (!changed) return null;
  // the user layers stay in their number order (formatBoardLayers)
  const user = rows.filter((r) => r.userDefined).sort((a, b) => a.id - b.id);
  rows = [...rows.filter((r) => !r.userDefined), ...user];
  const sections: { layers: string; setup?: string } = { layers: layersText(rows) };
  if (to > from) sections.setup = sectionText(editSetup(ours.setup, { copper: rows.filter((r) => r.copper).map((r) => r.name) }));
  return { change: boardSetupChange(sections), from, to };
}

export const boardSetup = { appendBoardLayers, appendBoardProperties, synchronizeProperties, boardFileProperties, boardPropertiesText, boardPropertiesChange, BOARD_PROPERTIES_PROP, boardHeader, layerRows, layersText, setCopperCount, copperNames, layerNameError, defaultLayerName, modernLayerIds, stackupRows, stackupThickness, boardFinish, maskPaste, viaProtection, dashRatios,
  editSetup, sectionText, setupWithPlotParams, validateDesignRules, designRuleWarnings, validateViaParameters, unitText, stackupLayers, stackupText, setupWithStackup, stackupLayersThickness, stackupFixedThickness, adjustDielectrics, drillProfile, DRILL_GROUP_KEYS, DRILL_MARK_POLICIES, DRILL_PROFILE_DEFAULT, readPlotParams, plotParamsText, boardSetupChange, embeddedFilesChange, putEmbeddedFile, EMBEDDED_FILE_PROP, EMBEDDED_FILE_REMOVE_PROP, EMBEDDED_FONTS_PROP, netChainsChange, NET_CHAINS_PROP, variantsChange, variantsSection, VARIANTS_PROP, applyHeaderChange, applyBoardSetup, COPPER_FINISHES, COPPER_TYPES, USER_TYPES, BOARD_SETUP_TYPE };
