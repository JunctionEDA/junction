// fab/system-drawing.ts — a multi-board system as a picture: the layout from above, and the boards in 3D.
//
// Both views draw the boards as they are placed in the system (system/space.ts): every board as its outline
// extruded by its thickness, every part as its outline extruded by its height, the connectors in copper, and the
// links between them.  `view: "top"` is the layout view the System Editor arranges boards in (it picks and drags on
// the same placing); `view: "3d"` is an orthographic view from any direction (azimuth and elevation in degrees),
// faces drawn far to near and shaded by which way they face, as the System Editor's 3D view and render_view show it.
import type { PlotItem, PlotPage, Viewport } from "./plotter";
import { strokeTextPrims } from "./plot";
import { primItems } from "./pageplot";
import type { ItemDoc } from "../../../shared/itemdoc/itemdoc";
import type { BoardFacts } from "../system/boards";
import { boardsOf, linksOf, placementOf, str } from "../system/format";
import { boardBodies, toSystem, type Body } from "../system/space";

type Pt = [number, number];
type Box = [number, number, number, number];
const ID_VP: Viewport = { offset: [0, 0], scale: 1, mirror: false, pageW: 0 };
function text(out: PlotItem[], s: string, x: number, y: number, size: number, h: "left" | "center" | "right" = "center", v: "top" | "middle" | "bottom" = "middle", color = "#000000", bold = false): void {
  if (!s) return; try { primItems(strokeTextPrims(s, x, y, size, size * (bold ? 0.17 : 0.12), h, v), ID_VP, color, "#FFFFFF", out); } catch { /* not drawable */ }
}

export interface SystemView {
  view?: "top" | "3d";
  /** 3D: the turn about z and the angle above the horizon, degrees */
  azimuth?: number; elevation?: number;
  /** pixels the page should fill (the editor's canvas), mm; the page is sized to the boards otherwise */
  size?: [number, number];
  /** board item ids or "<board id>:<ref>" to draw in the selection colour */
  highlight?: string[];
  /** board names, link names and references */
  labels?: boolean;
  /** dark background (the editor in a dark theme) */
  dark?: boolean;
}
export interface RenderedSystem { page: PlotPage; scale: number; offset: Pt; view: "top" | "3d"; extent: Box }

const BOARD = "#2D6A3E", BOARD_EDGE = "#1C4527", PART = "#A8AEB6", PART_DOWN = "#7A8088", CONN = "#C9A227", SEL = "#3B82F6", LINK = "#D97706";
function shade(hex: string, k: number): string {
  const n = parseInt(hex.slice(1), 16); const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.max(0, Math.min(255, Math.round(v * k))));
  return "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase();
}

export function renderSystem(sys: ItemDoc, boards: Map<string, BoardFacts | null>, o: SystemView = {}): RenderedSystem {
  const view = o.view === "3d" ? "3d" : "top";
  const hi = new Set(o.highlight || []);
  const bodies: (Body & { color: string; conn: boolean; sel: boolean })[] = [];
  const sysBoards = boardsOf(sys).filter((b) => !b.hidden);
  for (const b of sysBoards) {
    const f = boards.get(b.docId); if (!f) continue;
    const conns = new Set(f.parts.filter((p) => p.connector).map((p) => p.ref));
    const pl = placementOf(b);
    for (const body of boardBodies(b, f)) {
      const isConn = body.kind === "part" && conns.has(body.ref || "");
      const part = body.kind === "part" ? f.parts.find((p) => p.ref === body.ref) : null;
      const down = part ? ((part.side === "front") === pl.flip) : false;
      bodies.push({ ...body, conn: isConn, sel: hi.has(b.id) || (!!body.ref && hi.has(`${b.id}:${body.ref}`)), color: body.kind === "board" ? BOARD : isConn ? CONN : down ? PART_DOWN : PART });
    }
  }
  const az = ((o.azimuth ?? -35) * Math.PI) / 180, el = ((view === "top" ? 90 : o.elevation ?? 32) * Math.PI) / 180;
  const ca = Math.cos(az), sa = Math.sin(az), ce = Math.cos(el), se = Math.sin(el);
  // system space → (screen x, screen y, depth): turned about z, then seen from the y side and above
  const proj = (x: number, y: number, z: number): [number, number, number] => {
    const xr = x * ca - y * sa, yr = x * sa + y * ca;
    return view === "top" ? [x, y, z] : [xr, yr * se - z * ce, yr * ce + z * se];
  };
  // the extent, then the page
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const b of bodies) for (const p of b.pts) for (const z of [b.z0, b.z1]) { const [sx, sy] = proj(p[0], p[1], z); x0 = Math.min(x0, sx); x1 = Math.max(x1, sx); y0 = Math.min(y0, sy); y1 = Math.max(y1, sy); }
  if (!Number.isFinite(x0)) { x0 = -50; y0 = -40; x1 = 50; y1 = 40; }
  const margin = 12;
  const ext: Box = [x0, y0, x1, y1];
  let w: number, h: number, scale: number, offset: Pt;
  if (o.size) {
    [w, h] = o.size; scale = Math.min((w - 2 * margin) / Math.max(1, x1 - x0), (h - 2 * margin) / Math.max(1, y1 - y0));
    offset = [(w - (x1 - x0) * scale) / 2 - x0 * scale, (h - (y1 - y0) * scale) / 2 - y0 * scale];
  } else {
    scale = Math.min(1, 380 / Math.max(1, x1 - x0, y1 - y0)); w = (x1 - x0) * scale + 2 * margin; h = (y1 - y0) * scale + 2 * margin;
    offset = [margin - x0 * scale, margin - y0 * scale];
  }
  const P = (x: number, y: number, z: number): Pt => { const [sx, sy] = proj(x, y, z); return [offset[0] + sx * scale, offset[1] + sy * scale]; };
  const items: PlotItem[] = [];
  const ink = o.dark ? "#E5E7EB" : "#111827";

  if (view === "top") {
    // low to high, so a board above hides what is under it
    const order = [...bodies].sort((a, b) => a.z1 - b.z1 || (a.kind === "board" ? -1 : 1));
    for (const b of order) {
      const pts = b.pts.map((p) => P(p[0], p[1], b.z1));
      const facesUp = b.kind === "board" || b.color !== PART_DOWN;
      if (b.kind === "board") { items.push({ k: "fill", polys: [pts], color: BOARD, alpha: 0.92 }); items.push({ k: "line", pts, w: 0.35, color: b.sel ? SEL : BOARD_EDGE, closed: true }); }
      else if (facesUp) { items.push({ k: "fill", polys: [pts], color: b.color }); items.push({ k: "line", pts, w: 0.12, color: b.sel ? SEL : shade(b.color, 0.6), closed: true }); }
      else if (b.conn) items.push({ k: "line", pts, w: 0.2, color: b.sel ? SEL : CONN, closed: true });
      if (b.sel && b.kind === "part") items.push({ k: "line", pts, w: 0.45, color: SEL, closed: true });
    }
  } else {
    // every face of every body, far to near
    type Face = { pts: Pt[]; depth: number; color: string; edge: string };
    const faces: Face[] = [];
    for (const b of bodies) {
      const n = b.pts.length; if (n < 3) continue;
      let area = 0; for (let i = 0; i < n; i++) { const p = b.pts[i], q = b.pts[(i + 1) % n]; area += p[0] * q[1] - q[0] * p[1]; }
      const sgn = area > 0 ? 1 : -1;
      const base = b.sel ? SEL : b.color;
      const d = (x: number, y: number, z: number) => proj(x, y, z)[2];
      const cx = b.pts.reduce((s, p) => s + p[0], 0) / n, cy = b.pts.reduce((s, p) => s + p[1], 0) / n;
      if (se > 0) faces.push({ pts: b.pts.map((p) => P(p[0], p[1], b.z1)), depth: d(cx, cy, b.z1), color: base, edge: shade(base, 0.55) });
      else faces.push({ pts: b.pts.map((p) => P(p[0], p[1], b.z0)), depth: d(cx, cy, b.z0), color: shade(base, 0.5), edge: shade(base, 0.35) });
      for (let i = 0; i < n; i++) {
        const p = b.pts[i], q = b.pts[(i + 1) % n];
        // the outward normal in the plane: (dy, −dx) for a loop of positive area
        const nx = (q[1] - p[1]) * sgn, ny = -(q[0] - p[0]) * sgn;
        const nyr = nx * sa + ny * ca;   // towards the viewer after the turn
        if (nyr <= 1e-9) continue;
        const lit = 0.62 + 0.3 * Math.max(0, (nx * ca - ny * sa) / (Math.hypot(nx, ny) || 1));
        faces.push({ pts: [P(p[0], p[1], b.z0), P(q[0], q[1], b.z0), P(q[0], q[1], b.z1), P(p[0], p[1], b.z1)], depth: d((p[0] + q[0]) / 2, (p[1] + q[1]) / 2, (b.z0 + b.z1) / 2) - 1e-3, color: shade(b.kind === "board" ? BOARD_EDGE : base, b.kind === "board" ? 1.3 * lit : lit), edge: shade(base, 0.45) });
      }
    }
    faces.sort((a, b) => a.depth - b.depth);
    for (const f of faces) { items.push({ k: "fill", polys: [f.pts], color: f.color }); items.push({ k: "line", pts: f.pts, w: 0.08, color: f.edge, closed: true }); }
  }

  // links: a line between the two connectors, the link's name at its middle
  const byId = new Map(sysBoards.map((b) => [b.id, b]));
  for (const l of linksOf(sys)) {
    const a = byId.get(str(l.a && l.a.board)), b = byId.get(str(l.b && l.b.board)); if (!a || !b) continue;
    const fa = boards.get(a.docId), fb = boards.get(b.docId); if (!fa || !fb) continue;
    const pa = fa.parts.find((p) => p.ref === l.a.ref), pb = fb.parts.find((p) => p.ref === l.b.ref); if (!pa || !pb) continue;
    const qa = toSystem(placementOf(a), fa, [pa.x, pa.y]), qb = toSystem(placementOf(b), fb, [pb.x, pb.y]);
    const za = placementOf(a).z + fa.thickness, zb = placementOf(b).z + fb.thickness;
    const A = P(qa[0], qa[1], za), Bp = P(qb[0], qb[1], zb);
    const sel = hi.has(l.id);
    items.push({ k: "line", pts: [A, Bp], w: sel ? 0.6 : 0.35, color: sel ? SEL : LINK });
    items.push({ k: "circle", x: A[0], y: A[1], r: 0.9, w: 0, fill: true, color: sel ? SEL : LINK });
    items.push({ k: "circle", x: Bp[0], y: Bp[1], r: 0.9, w: 0, fill: true, color: sel ? SEL : LINK });
  }
  if (o.labels !== false) {
    for (const b of sysBoards) {
      const f = boards.get(b.docId); if (!f) continue;
      // the name in the board's corner (stacked boards' names then do not sit on each other), sized to the board
      const base = Math.max(1, Math.min(2, ((f.box[2] - f.box[0]) / Math.max(6, b.name.length)) * 0.4));
      const sz = o.size ? Math.max(11, base * scale) : base * scale, pad = 0.8 + base * 0.3;
      const loop = f.outline[0] ? f.outline[0].map((q) => toSystem(placementOf(b), f, q)) : [toSystem(placementOf(b), f, [f.box[0], f.box[1]])];
      const c: Pt = view === "top" ? [Math.min(...loop.map((q) => q[0])) + pad, Math.min(...loop.map((q) => q[1])) + pad] : toSystem(placementOf(b), f, [(f.box[0] + f.box[2]) / 2, (f.box[1] + f.box[3]) / 2]);
      const at = P(c[0], c[1], placementOf(b).z + f.thickness + 0.01);
      text(items, b.name, at[0], at[1], sz, view === "top" ? "left" : "center", view === "top" ? "top" : "middle", view === "top" ? "#FFFFFF" : ink, true);
      if (view === "top") for (const p of f.parts) if (p.connector) {
        const q = toSystem(placementOf(b), f, [p.x, p.y]); const s = P(q[0], q[1], 0);
        text(items, p.ref, s[0], s[1] - 2.2, 1.6, "center", "bottom", "#FDE68A");
      }
    }
  }
  return { page: { w, h, name: view === "top" ? "System layout" : "System 3D", items, background: o.dark ? "#16181D" : "#F5F6F8" }, scale, offset, view, extent: ext };
}
