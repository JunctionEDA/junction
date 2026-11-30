// pcb-tools/panelize.ts — File > Fabrication Outputs > Panelize (Altium's Embedded Board Array, KiKit's panelize):
// the board repeated nx by ny times on a new panel board, with rails, the separation between copies (milled channels
// bridged by tabs, the same tabs perforated by mouse bites, or V-score lines with the copies butted together),
// fiducials and tooling holes on the rails, written as a .kicad_pcb that the fab writers and KiCad open as any board.
//
// Each copy keeps its parts and copper; its nets are renamed Board_<n>-<net> (KiKit's convention) so the copies are
// not one net to the ratsnest and DRC, and every uuid is new.  The milled outline is drawn on Edge.Cuts as the
// boundary between substrate and cutter: the rails' inner edge, each copy's outline, both broken where a tab bridges
// them, and the tab's two sides across the channel.  A tab only lands on a straight, axis-aligned stretch of the
// outline; where the outline is curved there the tab is moved along the edge or left out (reported).
import { K } from "./state";
import { clone, r6 } from "./util";

export type Separation = "tabs" | "mousebites" | "vscore";
export interface PanelOptions {
  nx?: number; ny?: number;
  /** milled channel between copies and to the rails, mm (default 2; 0 for vscore) */
  spacing?: number;
  /** which sides get a rail: "tb" (default), "lr", "all" or "none" */
  rails?: "tb" | "lr" | "all" | "none";
  rail_width?: number;
  separation?: Separation;
  /** tab width along the edge, mm (default 3, 5 for mouse bites) */
  tab_width?: number;
  /** tabs per edge; 0 or absent: one per 35 mm of edge, 1 to 4 */
  tabs_per_edge?: number;
  mousebite_drill?: number; mousebite_pitch?: number; mousebite_offset?: number;
  /** "top", "both" or "none" (default top, both when parts sit on the bottom) */
  fiducials?: "top" | "both" | "none";
  tooling_holes?: boolean; tooling_drill?: number;
  /** the name written on the rail */
  name?: string;
}
export interface PanelReport { text: string; width: number; height: number; boards: number; tabs: number; holes: number; vscores: number; board_size: [number, number]; warnings: string[] }

const HEADER = new Set(["version", "generator", "generator_version", "general", "paper", "title_block", "layers", "setup", "property", "embedded_fonts", "embedded_files"]);
const COORD = new Set(["at", "start", "end", "center", "mid", "xy"]);
const OUTLINE_KINDS = new Set(["gr_line", "gr_arc", "gr_rect", "gr_circle", "gr_poly", "gr_curve"]);
const qs = (v: string) => '"' + v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n") + '"';
const mk = (t: string): SNode => K.parse(t) as SNode;
const n6 = (v: number) => String(r6(v));
const isList = (c: unknown): c is SNode => Array.isArray(c);
const layerOfNode = (n: SNode) => { const l = K.kid(n, "layer"); return l ? K.str(l[1]) : ""; };

function shift(n: SNode, dx: number, dy: number, deep: boolean): void {
  for (const c of n) {
    if (!isList(c)) continue;
    if (COORD.has(c[0] as string) && typeof c[1] === "number" && typeof c[2] === "number") { c[1] = r6(c[1] + dx); c[2] = r6(c[2] + dy); continue; }
    if (deep) shift(c, dx, dy, true);
  }
}
function renew(n: SNode, map: Map<string, string>): void {
  for (const c of n) if (isList(c)) {
    if ((c[0] === "uuid" || c[0] === "tstamp") && typeof c[1] === "string") { const o = c[1]; let u = map.get(o); if (!u) map.set(o, u = K.newUuid()); c[1] = u; }
    else renew(c, map);
  }
}
function remember(n: SNode, map: Map<string, string>): void {   // members lists are fixed up after every uuid of the copy is new
  for (const c of n) if (isList(c)) { if (c[0] === "members") for (let i = 1; i < c.length; i++) { const u = map.get(String(c[i])); if (u) c[i] = u; } else remember(c, map); }
}
function renameNets(n: SNode, prefix: string, codeMap: Map<number, number> | null): void {
  for (const c of n) if (isList(c)) {
    if (c[0] === "net") {
      if (typeof c[1] === "number") { if (codeMap && c[1] > 0) { c[1] = codeMap.get(c[1]) ?? c[1]; if (typeof c[2] === "string" && c[2]) c[2] = prefix + c[2]; } }
      else if (typeof c[1] === "string" && c[1]) c[1] = prefix + c[1];
    } else if (c[0] === "net_name" && typeof c[1] === "string" && c[1]) c[1] = prefix + c[1];
    else renameNets(c, prefix, codeMap);
  }
}

interface Seg { x0: number; y0: number; x1: number; y1: number; node: SNode }
/** gr_rect on Edge.Cuts as four gr_lines, so its sides can be broken for tabs. */
function rectLines(n: SNode): SNode[] {
  const s = K.kid(n, "start"), e = K.kid(n, "end"); if (!s || !e) return [n];
  const [x0, y0, x1, y1] = [Number(s[1]), Number(s[2]), Number(e[1]), Number(e[2])];
  const w = K.kid(K.kid(n, "stroke") || [], "width"); const width = w ? Number(w[1]) : 0.05;
  return [[x0, y0, x1, y0], [x1, y0, x1, y1], [x1, y1, x0, y1], [x0, y1, x0, y0]].map(([a, b, c, d]) => lineNode(a, b, c, d, width));
}
function lineNode(x0: number, y0: number, x1: number, y1: number, width = 0.05, layer = "Edge.Cuts"): SNode {
  return mk(`(gr_line (start ${n6(x0)} ${n6(y0)}) (end ${n6(x1)} ${n6(y1)}) (stroke (width ${n6(width)}) (type solid)) (layer ${qs(layer)}) (uuid ${qs(K.newUuid())}))`);
}
function segOf(n: SNode): Seg | null {
  if (n[0] !== "gr_line") return null; const s = K.kid(n, "start"), e = K.kid(n, "end"); if (!s || !e) return null;
  return { x0: Number(s[1]), y0: Number(s[2]), x1: Number(e[1]), y1: Number(e[2]), node: n };
}
/** Cut [t0, t1] out of the straight outline lines lying on x = c (vertical) or y = c (horizontal): false when no line covers it. */
function cutGap(lines: SNode[], vertical: boolean, c: number, t0: number, t1: number): boolean {
  const eps = 1e-3;
  for (let i = 0; i < lines.length; i++) {
    const s = segOf(lines[i]); if (!s) continue;
    if (vertical ? (Math.abs(s.x0 - c) > eps || Math.abs(s.x1 - c) > eps) : (Math.abs(s.y0 - c) > eps || Math.abs(s.y1 - c) > eps)) continue;
    const a = vertical ? s.y0 : s.x0, b = vertical ? s.y1 : s.x1; const lo = Math.min(a, b), hi = Math.max(a, b);
    if (lo > t0 + eps || hi < t1 - eps) continue;
    const w = K.kid(K.kid(s.node, "stroke") || [], "width"); const width = w ? Number(w[1]) : 0.05;
    const parts: SNode[] = [];
    const piece = (p: number, q: number) => { if (q - p > eps) parts.push(vertical ? lineNode(c, p, c, q, width) : lineNode(p, c, q, c, width)); };
    piece(lo, t0); piece(t1, hi);
    lines.splice(i, 1, ...parts); return true;
  }
  return false;
}
/** Where n tabs of width w sit along [lo, hi] (their start coordinates), moved off curved stretches when the outline allows. */
function tabStarts(lo: number, hi: number, n: number, w: number): number[] {
  const L = hi - lo; if (L < w + 0.5) return [];
  const out: number[] = []; for (let k = 0; k < n; k++) out.push(lo + (L * (k + 0.5)) / n - w / 2);
  return out;
}

function holesFootprint(x: number, y: number, pads: [number, number][], drill: number, name: string): SNode {
  const ps = pads.map(([px, py], i) => `(pad "" np_thru_hole circle (at ${n6(px - x)} ${n6(py - y)}) (size ${n6(drill)} ${n6(drill)}) (drill ${n6(drill)}) (layers "*.Cu" "*.Mask") (uuid ${qs(K.newUuid())}))`).join(" ");
  return mk(`(footprint ${qs("Panel:" + name)} (layer "F.Cu") (uuid ${qs(K.newUuid())}) (at ${n6(x)} ${n6(y)})`
    + ` (property "Reference" ${qs("KI" + name.slice(0, 2).toUpperCase())} (at 0 0 0) (layer "F.SilkS") (hide yes) (uuid ${qs(K.newUuid())}) (effects (font (size 1 1) (thickness 0.15))))`
    + ` (property "Value" ${qs(name)} (at 0 0 0) (layer "F.Fab") (hide yes) (uuid ${qs(K.newUuid())}) (effects (font (size 1 1) (thickness 0.15))))`
    + ` (attr exclude_from_pos_files exclude_from_bom allow_missing_courtyard) ${ps})`);
}
function fiducialFootprint(x: number, y: number, back: boolean, i: number): SNode {
  const cu = back ? "B.Cu" : "F.Cu", mask = back ? "B.Mask" : "F.Mask";
  return mk(`(footprint "Panel:Fiducial_1mm_Mask2mm" (layer ${qs(cu)}) (uuid ${qs(K.newUuid())}) (at ${n6(x)} ${n6(y)})`
    + ` (property "Reference" ${qs("FID" + i)} (at 0 -1.5 0) (layer ${qs(back ? "B.Fab" : "F.Fab")}) (hide yes) (uuid ${qs(K.newUuid())}) (effects (font (size 0.8 0.8) (thickness 0.12))${back ? " (justify mirror)" : ""}))`
    + ` (property "Value" "Fiducial" (at 0 1.5 0) (layer ${qs(back ? "B.Fab" : "F.Fab")}) (hide yes) (uuid ${qs(K.newUuid())}) (effects (font (size 0.8 0.8) (thickness 0.12))${back ? " (justify mirror)" : ""}))`
    + ` (attr smd exclude_from_bom allow_missing_courtyard)`
    + ` (pad "" smd circle (at 0 0) (size 1 1) (layers ${qs(cu)} ${qs(mask)}) (solder_mask_margin 0.5) (property pad_prop_fiducial_glob) (uuid ${qs(K.newUuid())})))`);
}

/** The panel board's file text and what it holds.  fileText is the source board's file (for its header); the items are the live document's. */
export function panelize(doc: KDoc, fileText: string | null, o: PanelOptions = {}): PanelReport {
  const nx = Math.round(o.nx ?? 2), ny = Math.round(o.ny ?? 2);
  if (!(nx >= 1 && ny >= 1 && nx * ny >= 2 && nx * ny <= 400)) throw new Error("nx and ny are whole numbers with 2 to 400 boards in all");
  const sep: Separation = o.separation || "tabs"; if (!["tabs", "mousebites", "vscore"].includes(sep)) throw new Error("separation is tabs, mousebites or vscore");
  const g = sep === "vscore" ? 0 : Math.max(0.5, o.spacing ?? 2);
  const rails = o.rails || "tb"; if (!["tb", "lr", "all", "none"].includes(rails)) throw new Error("rails is tb, lr, all or none");
  const rw = rails === "none" ? 0 : Math.max(2, o.rail_width ?? 5);
  const R = { t: rails === "tb" || rails === "all", b: rails === "tb" || rails === "all", l: rails === "lr" || rails === "all", r: rails === "lr" || rails === "all" };
  const tabW = o.tab_width ?? (sep === "mousebites" ? 5 : 3);
  const warnings: string[] = [];
  // the source outline and its box
  const items = [...doc.items.values()];
  const edge = items.filter((it) => OUTLINE_KINDS.has(it.kind) && layerOfNode(it.node) === "Edge.Cuts");
  if (!edge.length) throw new Error("The board has no outline on Edge.Cuts to repeat.");
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
  for (const it of edge) { const b = it.bbox; if (!b) continue; bx0 = Math.min(bx0, b[0]); by0 = Math.min(by0, b[1]); bx1 = Math.max(bx1, b[2]); by1 = Math.max(by1, b[3]); }
  // the bbox of a stroked line includes half its width: snap to the lines' own coordinates
  const coords = edge.flatMap((it) => ["start", "end", "center", "mid"].map((k) => K.kid(it.node, k)).filter(Boolean).map((c) => [Number(c![1]), Number(c![2])] as [number, number]));
  if (coords.length) { const xs = coords.map((c) => c[0]), ys = coords.map((c) => c[1]); const near = (a: number, b: number) => Math.abs(a - b) < 0.5; const mnx = Math.min(...xs), mxx = Math.max(...xs), mny = Math.min(...ys), mxy = Math.max(...ys); if (near(mnx, bx0) && near(mxx, bx1) && near(mny, by0) && near(mxy, by1)) { bx0 = mnx; bx1 = mxx; by0 = mny; by1 = mxy; } }
  const W = bx1 - bx0, H = by1 - by0; if (!(W > 0 && H > 0)) throw new Error("The board outline has no area.");
  const curved = edge.some((it) => it.kind !== "gr_line" && it.kind !== "gr_rect");
  if (sep === "vscore" && curved) warnings.push("The outline has arcs or curves: a V-score cuts straight through, so each copy comes out as its outline's bounding rectangle.");
  // the panel's frame
  const wx0 = bx0 - (R.l ? g : 0), wy0 = by0 - (R.t ? g : 0);
  const wx1 = bx0 + nx * W + (nx - 1) * g + (R.r ? g : 0), wy1 = by0 + ny * H + (ny - 1) * g + (R.b ? g : 0);
  const px0 = wx0 - (R.l ? rw : 0), py0 = wy0 - (R.t ? rw : 0), px1 = wx1 + (R.r ? rw : 0), py1 = wy1 + (R.b ? rw : 0);
  // the header: the source file's, with its own net table left out (the copies' nets are rebuilt)
  const root = fileText ? (K.parse(fileText) as SNode) : null;
  const header: SNode[] = root ? root.slice(1).filter((c): c is SNode => isList(c) && HEADER.has(c[0] as string)).map((c) => clone(c)) : [];
  if (!header.length) {
    header.push(mk(`(version ${Number((doc as unknown as { version?: number }).version) || 20260728})`), mk(`(generator "pcbnew")`));
    const ls = [...(doc.layers as Map<string, { id?: number; type?: string }>).entries()].filter(([n]) => /\./.test(n)).map(([n, l]) => `(${l.id ?? 0} ${qs(n)} ${l.type || "user"})`).join(" ");
    header.push(mk(`(layers ${ls})`));
  }
  const codeStyle = items.some((it) => { const n = it.kind === "footprint" ? K.kid(it.node, "pad") : it.node; const net = n && K.kid(n, "net"); return !!net && typeof net[1] === "number"; });
  const srcNets = (doc.nets || new Map()) as Map<number, string>; const maxCode = Math.max(0, ...srcNets.keys());
  const netTable: SNode[] = codeStyle ? [mk(`(net 0 "")`)] : [];
  const out: SNode[] = [];
  const onBack = items.some((it) => it.kind === "footprint" && layerOfNode(it.node) === "B.Cu");
  // the copies
  const outlines: SNode[][] = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const n = j * nx + i + 1, dx = i * (W + g), dy = j * (H + g); const map = new Map<string, string>();
    const prefix = `Board_${n}-`; let codeMap: Map<number, number> | null = null;
    if (codeStyle) { codeMap = new Map(); for (const [c, name] of srcNets) if (c > 0) { const nc = (n - 1) * maxCode + c; codeMap.set(c, nc); netTable.push(mk(`(net ${nc} ${qs(prefix + name)})`)); } }
    const lines: SNode[] = []; const first = out.length;
    for (const it of items) {
      const node = clone(it.node);
      shift(node, dx, dy, it.kind !== "footprint"); renew(node, map); renameNets(node, prefix, codeMap);
      if (OUTLINE_KINDS.has(it.kind) && layerOfNode(node) === "Edge.Cuts") { if (sep === "vscore") continue; lines.push(...(it.kind === "gr_rect" ? rectLines(node) : [node])); continue; }
      out.push(node);
    }
    for (let q = first; q < out.length; q++) remember(out[q], map);
    outlines.push(lines);
  }
  // separation
  let tabs = 0, holes = 0, vscores = 0;
  const frame: SNode[] = [];
  const copyBox = (i: number, j: number) => ({ x0: bx0 + i * (W + g), y0: by0 + j * (H + g), x1: bx0 + i * (W + g) + W, y1: by0 + j * (H + g) + H });
  if (sep === "vscore") {
    frame.push(...rectLines(mk(`(gr_rect (start ${n6(px0)} ${n6(py0)}) (end ${n6(px1)} ${n6(py1)}) (stroke (width 0.05) (type solid)) (fill no) (layer "Edge.Cuts") (uuid ${qs(K.newUuid())}))`)));
    const vx = new Set<number>(), hy = new Set<number>();
    for (let i = R.l ? 0 : 1; i <= (R.r ? nx : nx - 1); i++) vx.add(r6(bx0 + i * W));
    for (let j = R.t ? 0 : 1; j <= (R.b ? ny : ny - 1); j++) hy.add(r6(by0 + j * H));
    const VL = "Cmts.User";
    for (const x of vx) { frame.push(lineNode(x, py0 - 2, x, py1 + 2, 0.1, VL)); frame.push(mk(`(gr_text "V-SCORE" (at ${n6(x)} ${n6(py0 - 3)} 90) (layer ${qs(VL)}) (uuid ${qs(K.newUuid())}) (effects (font (size 1 1) (thickness 0.15))))`)); vscores++; }
    for (const y of hy) { frame.push(lineNode(px0 - 2, y, px1 + 2, y, 0.1, VL)); frame.push(mk(`(gr_text "V-SCORE" (at ${n6(px0 - 3)} ${n6(y)} 0) (layer ${qs(VL)}) (uuid ${qs(K.newUuid())}) (effects (font (size 1 1) (thickness 0.15)) (justify right)))`)); vscores++; }
  } else {
    // the rails: outer edges, inner (window) edges, and the caps where a rail ends at an open side
    const window: Record<"t" | "b" | "l" | "r", SNode[]> = { t: [], b: [], l: [], r: [] };
    if (R.t) { frame.push(lineNode(px0, py0, px1, py0)); window.t.push(lineNode(wx0, wy0, wx1, wy0)); if (!R.l) frame.push(lineNode(px0, py0, px0, wy0)); if (!R.r) frame.push(lineNode(px1, py0, px1, wy0)); }
    if (R.b) { frame.push(lineNode(px0, py1, px1, py1)); window.b.push(lineNode(wx0, wy1, wx1, wy1)); if (!R.l) frame.push(lineNode(px0, wy1, px0, py1)); if (!R.r) frame.push(lineNode(px1, wy1, px1, py1)); }
    if (R.l) { frame.push(lineNode(px0, py0, px0, py1)); window.l.push(lineNode(wx0, wy0, wx0, wy1)); if (!R.t) frame.push(lineNode(px0, py0, wx0, py0)); if (!R.b) frame.push(lineNode(px0, py1, wx0, py1)); }
    if (R.r) { frame.push(lineNode(px1, py0, px1, py1)); window.r.push(lineNode(wx1, wy0, wx1, wy1)); if (!R.t) frame.push(lineNode(wx1, py0, px1, py0)); if (!R.b) frame.push(lineNode(wx1, py1, px1, py1)); }
    const drill = o.mousebite_drill ?? 0.5, pitch = Math.max(drill + 0.1, o.mousebite_pitch ?? 0.75), off = o.mousebite_offset ?? 0.25;
    let skipped = 0;
    /** one tab across the channel between c0 (this side) and c1 (the far side) along [t0, t0 + w] */
    const tab = (vertical: boolean, c0: number, c1: number, t0: number, near: SNode[], far: SNode[] | null, inward0: number, inward1: number) => {
      const t1 = t0 + tabW;
      const ok0 = cutGap(near, vertical, c0, t0, t1); if (!ok0) { skipped++; return; }
      if (far && !cutGap(far, vertical, c1, t0, t1)) { skipped++; // put the near side back: a tab that only reaches one side would leave a loose slot
        near.push(vertical ? lineNode(c0, t0, c0, t1) : lineNode(t0, c0, t1, c0)); return; }
      frame.push(vertical ? lineNode(c0, t0, c1, t0) : lineNode(t0, c0, t0, c1), vertical ? lineNode(c0, t1, c1, t1) : lineNode(t1, c0, t1, c1));
      tabs++;
      if (sep === "mousebites") {
        const count = Math.max(2, Math.floor((tabW - drill) / pitch) + 1); const span = (count - 1) * pitch; const s0 = t0 + (tabW - span) / 2;
        const row = (c: number, inward: number, isBoard: boolean) => {
          if (!isBoard) return; const cc = c + inward * off; const pads: [number, number][] = [];
          for (let k = 0; k < count; k++) { const t = s0 + k * pitch; pads.push(vertical ? [cc, t] : [t, cc]); }
          const mid = pads[Math.floor(pads.length / 2)]; out.push(holesFootprint(mid[0], mid[1], pads, drill, "MouseBites")); holes += pads.length;
        };
        row(c0, inward0, true); row(c1, inward1, !!far && far !== window.t && far !== window.b && far !== window.l && far !== window.r);
      }
    };
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const k = j * nx + i, b = copyBox(i, j), lines = outlines[k];
      const nv = o.tabs_per_edge && o.tabs_per_edge > 0 ? Math.min(8, Math.round(o.tabs_per_edge)) : Math.max(1, Math.min(4, Math.round(H / 35)));
      const nh = o.tabs_per_edge && o.tabs_per_edge > 0 ? Math.min(8, Math.round(o.tabs_per_edge)) : Math.max(1, Math.min(4, Math.round(W / 35)));
      // right: to the next copy, or to the right rail
      if (i < nx - 1) for (const t of tabStarts(b.y0, b.y1, nv, tabW)) tab(true, b.x1, b.x1 + g, t, lines, outlines[k + 1], -1, 1);
      else if (R.r) for (const t of tabStarts(b.y0, b.y1, nv, tabW)) tab(true, b.x1, wx1, t, lines, window.r, -1, 0);
      if (i === 0 && R.l) for (const t of tabStarts(b.y0, b.y1, nv, tabW)) tab(true, b.x0, wx0, t, lines, window.l, 1, 0);
      // down: to the copy below, or to the bottom rail
      if (j < ny - 1) for (const t of tabStarts(b.x0, b.x1, nh, tabW)) tab(false, b.y1, b.y1 + g, t, lines, outlines[k + nx], -1, 1);
      else if (R.b) for (const t of tabStarts(b.x0, b.x1, nh, tabW)) tab(false, b.y1, wy1, t, lines, window.b, -1, 0);
      if (j === 0 && R.t) for (const t of tabStarts(b.x0, b.x1, nh, tabW)) tab(false, b.y0, wy0, t, lines, window.t, 1, 0);
    }
    if (skipped) warnings.push(`${skipped} tab${skipped === 1 ? "" : "s"} left out: the outline is not straight there (a tab needs a straight edge ${tabW} mm long on both sides of the channel).`);
    if (!tabs) warnings.push("No tab holds the copies: give rails, or an outline with straight edges.");
    frame.push(...window.t, ...window.b, ...window.l, ...window.r);
    // a copy with a free side and no tab on it is held only by its other sides: say so when a copy has no tab at all
  }
  for (const l of outlines) frame.push(...l);
  // fiducials and tooling holes on the rails
  const fidMode = o.fiducials || (onBack ? "both" : "top");
  const railY = (top: boolean) => top ? py0 + rw / 2 : py1 - rw / 2, railX = (left: boolean) => left ? px0 + rw / 2 : px1 - rw / 2;
  if (rw > 0) {
    const spots: [number, number][] = [];   // three corners: the missing fourth tells the machine the panel's orientation
    if (R.t || R.b) { const tY = R.t ? railY(true) : railY(false), bY = R.b ? railY(false) : railY(true); spots.push([px0 + 10, tY], [px1 - 10, tY], [px0 + 10, bY]); }
    else { const lX = railX(true), rX = R.r ? railX(false) : railX(true); spots.push([lX, py0 + 10], [lX, py1 - 10], [rX, py0 + 10]); }
    if (fidMode !== "none") { let i = 1; for (const [x, y] of spots) { out.push(fiducialFootprint(x, y, false, i++)); if (fidMode === "both") out.push(fiducialFootprint(x, y, true, i++)); } }
    if (o.tooling_holes !== false) {
      const d = o.tooling_drill ?? 2.0; const pts: [number, number][] = [];
      if (R.t || R.b) { for (const top of [true, false]) if (top ? R.t : R.b) pts.push([px0 + 4, railY(top)], [px1 - 4, railY(top)]); }
      else { for (const left of [true, false]) if (left ? R.l : R.r) pts.push([railX(left), py0 + 4], [railX(left), py1 - 4]); }
      for (const [x, y] of pts) out.push(holesFootprint(x, y, [[x, y]], d, "ToolingHole"));
    }
    if (o.name !== "") {
      const label = `${o.name || "Panel"} ${nx} x ${ny}`;
      const [tx, ty, rot] = R.t ? [(px0 + px1) / 2, railY(true), 0] : R.b ? [(px0 + px1) / 2, railY(false), 0] : [railX(true), (py0 + py1) / 2, 90];
      out.push(mk(`(gr_text ${qs(label)} (at ${n6(tx)} ${n6(ty)} ${rot}) (layer "F.SilkS") (uuid ${qs(K.newUuid())}) (effects (font (size 1.2 1.2) (thickness 0.18))))`));
    }
  } else if (fidMode !== "none") warnings.push("No rails: no fiducials or tooling holes were added (the copies' own fiducials remain).");
  const tree: SNode = ["kicad_pcb", ...header, ...netTable, ...out, ...frame];
  return { text: K.serialize(tree) + "\n", width: r6(px1 - px0), height: r6(py1 - py0), boards: nx * ny, tabs, holes, vscores, board_size: [r6(W), r6(H)], warnings };
}

/** The panel's outline (Edge.Cuts lines and the V-score lines) for the dialog's preview, from the panel's text. */
export function panelPreview(text: string): { lines: [number, number, number, number, string][]; holes: [number, number, number][]; box: [number, number, number, number] } {
  const root = K.parse(text) as SNode; const lines: [number, number, number, number, string][] = []; const holes: [number, number, number][] = [];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const c of root.slice(1)) {
    if (!isList(c)) continue;
    if (c[0] === "gr_line") { const s = segOf(c); const l = layerOfNode(c); if (s && (l === "Edge.Cuts" || l === "Cmts.User")) { lines.push([s.x0, s.y0, s.x1, s.y1, l]); if (l === "Edge.Cuts") { x0 = Math.min(x0, s.x0, s.x1); y0 = Math.min(y0, s.y0, s.y1); x1 = Math.max(x1, s.x0, s.x1); y1 = Math.max(y1, s.y0, s.y1); } } }
    else if (c[0] === "gr_arc" && layerOfNode(c) === "Edge.Cuts") { const [a, m, e] = ["start", "mid", "end"].map((k) => K.kid(c, k)); if (a && m && e) { const p = [a, m, e].map((q) => [Number(q[1]), Number(q[2])]); lines.push([p[0][0], p[0][1], p[1][0], p[1][1], "Edge.Cuts"], [p[1][0], p[1][1], p[2][0], p[2][1], "Edge.Cuts"]); } }
    else if (c[0] === "footprint" && /^Panel:/.test(K.str(c[1]))) { const at = K.kid(c, "at")!; for (const p of K.kids(c, "pad")) { const pa = K.kid(p, "at")!, sz = K.kid(p, "size")!; holes.push([Number(at[1]) + Number(pa[1]), Number(at[2]) + Number(pa[2]), Number(sz[1]) / 2]); } }
  }
  return { lines, holes, box: [x0, y0, x1, y1] };
}

export const panelizeApi = { panelize, panelPreview };
