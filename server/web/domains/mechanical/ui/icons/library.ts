// library.ts — the custom features (Gears, Power transmission, Laser & CNC, 3D printing, Geometry & utilities,
// Patterns & texture, Threads & fasteners, Enclosures & hardware).  Each is a flat drawing of the thing it makes,
// in KiCad's manner: the thing in blue, a second part in the accent blue, what it sits in grey, the detail a
// person looks for (a groove, a pin, a cut) in red, cut-outs in the separation colour.
import { k, s, f, fo, fe, dot, ring, ell, poly, line, dash, rect, rectO, arr, arcArrow, box, cyl, gearPath, ngon, circ, iso, at, type CadKIcon } from "./_kit";
import { hollow } from "./modify";
import { RULER } from "./inspect";
import { SHEET } from "./surface";

const G = ["$C", "$D", "$E"] as const;
const RR = (x: number, y: number, w: number, h: number, r: number) => `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}V${y + h - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + h}H${x + r}A${r} ${r} 0 0 1 ${x} ${y + h - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`;
/** a closed outline from a polar radius function */
function polar(cx: number, cy: number, n: number, r: (t: number) => number): string {
  const p: number[] = [];
  for (let i = 0; i < n; i++) { const t = (i / n) * Math.PI * 2; p.push(cx + r(t) * Math.cos(t), cy + r(t) * Math.sin(t)); }
  return poly(...p);
}
/** a ratchet wheel: n saw teeth */
function saw(cx: number, cy: number, ro: number, ri: number, n: number): string {
  const p: number[] = [];
  for (let i = 0; i < n; i++) { const a = (i / n) * Math.PI * 2, b = ((i + 1) / n) * Math.PI * 2; p.push(cx + ro * Math.cos(a), cy + ro * Math.sin(a), cx + ri * Math.cos(b), cy + ri * Math.sin(b)); }
  return poly(...p);
}
/** n points round a circle */
const around = (cx: number, cy: number, r: number, n: number, a0 = 0) => Array.from({ length: n }, (_, i) => { const a = a0 + (i / n) * Math.PI * 2; return [cx + r * Math.cos(a), cy + r * Math.sin(a)] as [number, number]; });
/** lattice lines inside a square (x0,y0)–(x1,y1), spacing d, both diagonals */
function lattice(x0: number, y0: number, x1: number, y1: number, d: number): string {
  let p = "";
  const w = x1 - x0;
  for (let c = d; c < 2 * w; c += d) {
    const a = Math.max(0, c - w), b = Math.min(c, w);
    p += `M${x0 + a} ${y0 + c - a}L${x0 + b} ${y0 + c - b}`;
    p += `M${x1 - a} ${y0 + c - a}L${x1 - b} ${y0 + c - b}`;
  }
  return p;
}
/** hexagon squashed to lie in the iso floor */
const isoHex = (cx: number, cy: number, r: number) => poly(...around(cx, cy, 1, 6).flatMap(([x, y]) => [cx + (x - cx) * r, cy + (y - cy) * r * 0.5]));

export const ICONS: Record<string, CadKIcon> = {
  // ================================================================ gears
  "f:cf-spur-gear": k(fe(gearPath(12, 12, 10.5, 8, 12) + circ(12, 12, 3), "$B")),
  "f:cf-helical-gear": k(cyl(12, 18, 8.5, 11) + s(Array.from({ length: 6 }, (_, i) => `M${4.5 + i * 3} ${7.6 + Math.abs(i - 2.5) * 0.4}l2.6 11`).join(""), "$W", 1.2) + ell(12, 7, 8.5, 4.25, "$T") + ell(12, 7, 2.4, 1.2, "$V")),
  "f:cf-herringbone-gear": k(cyl(12, 18, 8.5, 11) + s(Array.from({ length: 5 }, (_, i) => `M${5 + i * 3.4} ${8.5 + Math.abs(i - 2) * 0.5}l2.4 4.5-2.4 4.5`).join(""), "$W", 1.2) + ell(12, 7, 8.5, 4.25, "$T") + ell(12, 7, 2.4, 1.2, "$V")),
  "f:cf-bevel-gear": k(f(poly(2, 18, 7, 7, 17, 7, 22, 18), "$U") + f(poly(12, 7, 17, 7, 22, 18, 12, 18), "$V") + ell(12, 18, 10, 4, "$V") + ell(12, 7, 5, 2, "$T") +
    s("M4 15.5L8.6 7.4M7.4 18.6L10.6 7.2M12 19L12 7M16.6 18.6L13.4 7.2M20 15.5L15.4 7.4", "$W", 1)),
  "f:cf-internal-gear": k(fe(circ(12, 12, 10.5) + gearPath(12, 12, 6, 8, 12), "$B")),
  "f:cf-rack": k(f("M2 14H22V21H2Z" + Array.from({ length: 5 }, (_, i) => `M${2.5 + i * 4} 14L${3.7 + i * 4} 8.5H${5.3 + i * 4}L${6.5 + i * 4} 14Z`).join(""), "$B")),
  "f:cf-planetary": k(ring(12, 12, 10, "$O", 2.4) + f(gearPath(12, 12, 4.2, 3.2, 9), "$B") + around(12, 12, 6.9, 3, -Math.PI / 2).map(([x, y]) => f(gearPath(x, y, 2.9, 2.1, 7), "$A") + dot(x, y, 0.8, "$W")).join("") + dot(12, 12, 1.2, "$W")),
  "f:cf-cycloidal": k(around(12, 12, 10.6, 12).map(([x, y]) => dot(x, y, 1.3, "$O")).join("") + fe(polar(12, 12, 96, (t) => 8 + 1.2 * Math.cos(11 * t)) + circ(12, 12, 2.6), "$B") + around(12, 12, 5, 4, Math.PI / 4).map(([x, y]) => dot(x, y, 1, "$W")).join("")),
  "f:cf-worm": k(f(gearPath(12, 6.5, 6.2, 4.8, 14), "$A") + dot(12, 6.5, 1.5, "$W") + rect(1.5, 13, 21, 7, "$B", 2) + s(Array.from({ length: 6 }, (_, i) => `M${3.5 + i * 3.4} 20l2-7`).join(""), "$W", 1.2)),
  // ================================================================ power transmission
  "f:cf-bearing-seat": k(f("M2 21V10H6A6 6 0 0 0 18 10H22V21Z", "$D") + ring(12, 10, 4.4, "$B", 2.6) + dot(12, 10, 1.8, "$A") + s("M6 10A6 6 0 0 0 18 10", "$R", 2)),
  "f:cf-cam": k(rect(10.5, 0.5, 3, 4, "$D") + fe("M12 4C17 4 19 10 19 14C19 18.5 16 21.5 12 21.5C8 21.5 5 18.5 5 14C5 10 7 4 12 4Z" + circ(12, 14.5, 2.2), "$B") + dot(12, 4.2, 1.6, "$R")),
  "f:cf-chain": k(s(RR(1.5, 7.5, 12, 9, 4.5), "$O", 2.2) + s(RR(10.5, 7.5, 12, 9, 4.5), "$O", 2.2) + dot(6, 12, 2.3, "$B") + dot(12, 12, 2.3, "$B") + dot(18, 12, 2.3, "$B")),
  "f:cf-compression-spring": k(rect(4, 1.5, 16, 2.5, "$B") + rect(4, 20, 16, 2.5, "$B") + s(line(12, 4, 18, 6.3, 6, 8.6, 18, 10.9, 6, 13.2, 18, 15.5, 6, 17.8, 12, 20), "$O", 2)),
  "f:cf-extension-spring": k([7, 9.5, 12, 14.5, 17].map((y) => ell(12, y, 6, 1.6, "none", "$O", 1.8)).join("") + s("M12 5.4V4.5A2.2 2.2 0 1 0 9.8 2.3M12 18.6V19.5A2.2 2.2 0 1 1 14.2 21.7", "$B", 2)),
  "f:cf-torsion-spring": k(ring(12, 14, 5.5, "$O", 2) + ring(12, 14, 3, "$O", 1.5) + s("M8 10L3 3M16 10L21 3", "$B", 2.2) + arcArrow(12, 14, 9.5, 235, 300, "$R", 1.6, 3)),
  "f:cf-d-cut": k(f("M16 3.94A9 9 0 1 0 16 20.06Z", "$B") + s("M16 3.94V20.06", "$R", 2.2)),
  "f:cf-geneva": k(dot(12, 12, 10, "$B") + s("M12 2V7.5M12 16.5V22M2 12H7.5M16.5 12H22", "$W", 2.6) + around(12, 12, 11.2, 4, Math.PI / 4).map(([x, y]) => dot(x, y, 3.6, "$W")).join("") + dot(12, 12, 1.8, "$W")),
  "f:cf-keyway": k(fe(circ(12, 12, 9.5) + circ(12, 12, 4.5), "$B") + rect(10.5, 5.3, 3, 3.2, "$R")),
  "f:cf-ratchet": k(fe(saw(11, 13, 9.5, 6.5, 10) + circ(11, 13, 2.5), "$B") + f("M22.5 2.5L22.5 6L16.5 7.5L19.5 3Z", "$R") + dot(21.5, 3.5, 1, "$W")),
  "f:cf-ring-groove": k(rect(1.5, 8, 21, 8, "$B") + rect(13, 8, 2.6, 8, "$W") + rect(13.4, 5, 1.8, 14, "$R", 0.6) + dash("M1 12H23", "$O", 1, "3 1.4 1 1.4")),
  "f:cf-spline": k(fe(gearPath(12, 12, 10, 7.4, 8) + circ(12, 12, 1.6), "$A") + ring(12, 12, 7.4, "$B", 1)),
  "f:cf-sprocket": k(fe(circ(12, 12, 10) + circ(12, 12, 2.8), "$B") + around(12, 12, 10.6, 12).map(([x, y]) => dot(x, y, 1.75, "$W")).join("")),
  "f:cf-stepped-shaft": k(f("M1.5 9H6.5V6H15.5V8H22.5V16H15.5V18H6.5V15H1.5Z", "$B") + s("M6.5 6.5V17.5M15.5 8.5V15.5", "$W", 1) + dash("M0.5 12H23.5", "$O", 1, "3 1.4 1 1.4")),
  "f:cf-timing-belt": k(dot(7, 12, 4.4, "$A") + dot(17, 12, 4.4, "$A") + dot(7, 12, 1.2, "$W") + dot(17, 12, 1.2, "$W") + s(RR(1.2, 6, 21.6, 12, 6), "$O", 2.4) + s("M8 6V7.6M11 6V7.6M14 6V7.6M17 6V7.6M8 16.4V18M11 16.4V18M14 16.4V18M17 16.4V18", "$O", 1.2)),
  "f:cf-timing-pulley": k(dot(12, 12, 10.6, "$D") + fe(gearPath(12, 12, 8.8, 7.8, 18) + circ(12, 12, 2.6), "$B")),
  "f:cf-v-pulley": k(f("M4 3H20V7L15.5 12L20 17V21H4V17L8.5 12L4 7Z", "$B") + f("M4 7L8.5 12L4 17ZM20 7L15.5 12L20 17Z", "$A") + dash("M1 12H23", "$O", 1, "3 1.4 1 1.4")),
  // ================================================================ laser & CNC, 3D printing
  "f:cf-fab-box-joint": k(f("M2 3H11V7H14V11H11V15H14V19H11V21H2Z", "$B") + fo("M11 3H22V21H11V19H14V15H11V11H14V7H11Z", "$A", "$W", 1)),
  "f:cf-fab-box": k(hollow() + s("M12.5 14.5h-1M12.5 17h-1M12.5 19.5h-1M5.6 10.7l-.8.4M9 12.4l-.8.4M15 12.4l.8.4M18.4 10.7l.8.4", "$W", 1.6)),
  "f:cf-fab-dogbone": k(rect(2, 2, 20, 20, "$B") + rect(6, 6, 12, 12, "$W") + [[6.6, 6.6], [17.4, 6.6], [17.4, 17.4], [6.6, 17.4]].map(([x, y]) => dot(x, y, 2.1, "$W") + ring(x, y, 2.1, "$R", 1.4)).join("")),
  "f:cf-fab-dovetail": k(f("M2 21V13H8L6 8H18L16 13H22V21Z", "$B") + fo("M2 3H22V13H16L18 8H6L8 13H2Z", "$A", "$W", 1)),
  "f:cf-fab-dowel": k(rect(2, 11, 20, 10, "$B") + rect(6, 11, 3, 4, "$W") + rect(15, 11, 3, 4, "$W") + rect(6.3, 4, 2.4, 10, "$R", 1) + rect(15.3, 4, 2.4, 10, "$R", 1)),
  "f:cf-fab-elephant-foot": k(f("M4 3H20V17L17 20H7L4 17Z", "$B") + s("M4 17L7 20M20 17L17 20", "$R", 2.4) + s("M1.5 21.5H22.5", "$O", 1.5)),
  "f:cf-fab-fit-comb": k(rect(2, 3, 20, 5, "$B") + [[3, 1], [6.5, 1.5], [10.5, 2], [15, 2.5], [19, 3]].map(([x, w]) => rect(x, 8, w, 13, "$B")).join("") + s("M2 22.5H22", "$R", 1.4, ' stroke-dasharray="1.4 1.4"')),
  "f:cf-fab-heat-insert": k(cyl(12, 20.5, 8, 10, ...G) + ell(12, 10.5, 3.6, 1.8, "$V") + cyl(12, 13, 3, 4.5, "$G", "$G", "$G") + s("M9.6 9.5v3M11 10v3.5M12.4 10v3.5M13.8 9.6v3", "$W", 0.8) + arr(12, 0.8, 12, 6.8, "$R", 1.8, 3.2, true)),
  "f:cf-fab-honeycomb": k(rect(2, 2, 20, 20, "$B") + [[7, 7], [17, 7], [12, 12], [7, 17], [17, 17], [2, 12], [22, 12]].map(([x, y]) => f(ngon(x, y, 3.3, 6, 0), "$W")).join("")),
  "f:cf-fab-kerf": k(rect(2, 7, 12, 14, "$B") + s("M15 7V21", "$O", 1, ' stroke-dasharray="1.4 1.2"') + f(poly(13.5, 1, 18.5, 1, 17.5, 4.5, 14.5, 4.5), "$O") + s("M16 4.5V22", "$R", 1.4) + arr(20.5, 14, 17, 14, "$R", 1.2, 2.4)),
  "f:cf-fab-laser-joint": k(f("M2 14H14V22H2Z", "$B") + fo("M14 2H22V22H14V20H12V16.5H14V12.5H12V9H14Z", "$A", "$W", 1) + f(poly(4, 1, 9, 1, 8, 4, 5, 4), "$O") + s("M6.5 4V13", "$R", 1.4)),
  "f:cf-fab-lattice": k(rect(2, 2, 20, 20, "$B") + s(lattice(2, 2, 22, 22, 5), "$W", 1.4)),
  "f:cf-fab-living-hinge": k(rect(2, 4, 20, 16, "$B") + [5, 8, 11, 14, 17, 20].map((x, i) => s(`M${x - 0.5} 4V20`, "$W", 1.2, ` stroke-dasharray="5 2" stroke-dashoffset="${i % 2 ? 3.5 : 0}"`)).join("")),
  "f:cf-fab-mortise-tenon": k(f("M2 13H9V16.5H15V13H22V21H2Z", "$B") + fo("M5 3H19V9H15V16.5H9V9H5Z", "$A", "$W", 1)),
  "f:cf-fab-nest": k(rectO(2, 2, 20, 20, "$O", 1.5) + rect(4, 4, 8, 6, "$B") + dot(17.5, 7.5, 3.5, "$B") + f(poly(4, 20, 4, 12, 11, 20), "$B") + f("M13 12H20V20H16V16H13Z", "$B")),
  "f:cf-fab-pip-hinge": k(rect(2, 5, 7.5, 14, "$B") + rect(14.5, 5, 7.5, 14, "$A") + rect(9.5, 3, 5, 4.4, "$B", 2) + rect(9.5, 8.2, 5, 3.6, "$A", 1.8) + rect(9.5, 12.6, 5, 3.6, "$B", 1.8) + rect(9.5, 17, 5, 4, "$A", 2) + dash("M12 1.5V22.5", "$R", 1.4, "2 1.3")),
  "f:cf-fab-pocket-hole": k(rect(2, 9, 20, 12, "$B") + s("M6 21L15.5 11", "$W", 3.6) + arr(4, 23, 17.5, 9, "$R", 1.6, 3)),
  "f:cf-fab-puzzle": k(f("M2 4H12V9A2.8 2.8 0 1 1 12 15V20H2Z", "$B") + fo("M12 4H22V20H12V15A2.8 2.8 0 1 0 12 9Z", "$A", "$W", 1)),
  "f:cf-fab-screw-boss": k(fo(poly(1, 17, 12, 11.5, 23, 17, 12, 22.5), "$C", "$E", 1) + f(poly(4.5, 14.5, 8, 9, 8, 16.5), "$U") + f(poly(19.5, 14.5, 16, 9, 16, 16.5), "$V") + cyl(12, 17, 4, 11) + ell(12, 6, 1.8, 0.9, "$V") + dot(12, 6, 0.6, "$R")),
  "f:cf-fab-snap-annular": k(rect(4, 15, 16, 7, "$D") + rect(7, 13.5, 10, 1.5, "$W") + rect(8.5, 3, 7, 18, "$B") + f(poly(7.5, 6, 16.5, 6, 18, 8, 16.5, 10, 7.5, 10, 6, 8), "$R")),
  "f:cf-fab-snap-hook": k(rect(2, 17, 20, 5, "$D") + rect(7, 5, 3.5, 12, "$B") + f(poly(10.5, 5, 15.5, 5, 10.5, 10.5), "$R")),
  "f:cf-fab-split-pins": k(rect(3, 2, 18, 8, "$B") + rect(3, 14, 18, 8, "$A") + rect(6.5, 7, 2.6, 10, "$R", 1) + rect(14.9, 7, 2.6, 10, "$R", 1) + dash("M1 12H23", "$R", 1.2, "2 1.4")),
  "f:cf-fab-tab-slot": k(fo("M2 13H22V18H2Z", "$A", "$W", 1) + f("M7 3H17V13H14.5V19.5H9.5V13H7Z", "$B") + s("M9.5 13V18M14.5 13V18", "$W", 1)),
  "f:cf-fab-teardrop": k(rect(2, 2, 20, 20, "$B") + fo("M12 3.5L17 9.5A6.4 6.4 0 1 1 7 9.5Z", "$W", "$R", 1.4)),
  "f:cf-fab-tslot": k(rect(2, 2, 20, 20, "$B") + f("M9 2H15V10H20V16H4V10H9Z", "$W") + rect(6.5, 11.5, 11, 3, "$R", 0.8)),
  // ================================================================ geometry & utilities
  "f:cf-geo-airfoil": k(f("M2 13C4.5 7.5 13 7 22 12.5C14 15.5 6 16 2 13Z", "$B") + dash("M1 12.5H23", "$O", 1, "2 1.4")),
  "f:cf-geo-attractor-pattern": k([3.5, 8.5, 13.5].flatMap((y) => [3.5, 8.5, 13.5, 18.5].map((x) => [x, y])).concat([[3.5, 18.5], [8.5, 18.5], [13.5, 18.5]]).map(([x, y]) => dot(x, y, Math.min(2.4, 0.5 + Math.hypot(x - 19, y - 19) / 9), "$B")).join("") + ring(19, 19, 2.4, "$W", 1.2, "$R")),
  "f:cf-geo-auto-fillet": k(f(RR(3, 3, 18, 18, 6), "$B") + s("M3 9A6 6 0 0 1 9 3M15 3A6 6 0 0 1 21 9M21 15A6 6 0 0 1 15 21M9 21A6 6 0 0 1 3 15", "$R", 2.2)),
  "f:cf-geo-cable": k(s("M3 6C11 6 5 18 14 18H17", "$B", 3.6) + rect(17, 15, 5, 6, "$O", 1) + s("M22 16.5h1.5M22 19.5h1.5", "$O", 1.2) + ell(3, 6, 1.2, 2, "$A")),
  "f:cf-geo-centre-of-mass": k(f("M12 12V3.5A8.5 8.5 0 0 1 20.5 12Z", "$B") + f("M12 12V20.5A8.5 8.5 0 0 1 3.5 12Z", "$B") + ring(12, 12, 8.5, "$O", 2) + s("M12 1.5V22.5M1.5 12H22.5", "$O", 1)),
  "f:cf-geo-convex-hull": k(s(poly(3, 14, 8, 4, 18, 3, 21.5, 11, 17, 21, 6, 20), "$R", 2) + [[3, 14], [8, 4], [18, 3], [21.5, 11], [17, 21], [6, 20], [10, 11], [14, 15], [15, 8]].map(([x, y]) => dot(x, y, 1.8, "$B")).join("")),
  "f:cf-geo-equation-curve": k(s("M3 2.5V21H21.5", "$O", 1.5) + s("M3 12C5.5 3 8.5 3 11 12S16.5 21 19 12", "$R", 2.2)),
  "f:cf-geo-fill-pattern": k(s("M4 12C4 5 12 3 17 6C22 9 21 17 15 19C9 21 4 18 4 12Z", "$O", 2) + [[8, 9], [12, 7], [16, 9], [8, 13.5], [12, 11.5], [16, 13.5], [12, 16], [8.5, 17.4], [16.4, 17.4]].map(([x, y]) => dot(x, y, 1.3, "$B")).join("")),
  "f:cf-geo-halftone": k([4, 9, 14, 19].flatMap((y) => [3.5, 8.5, 13.5, 18.5].map((x, i) => dot(x + (y % 10 === 4 ? 0 : 2.5), y, 2.4 - i * 0.55, "$B"))).join("")),
  "f:cf-geo-hollow": k(fe("M3 3H21V21H3ZM6 6V18H18V6Z", "$B") + rect(10.5, 18, 3, 3, "$W") + arr(12, 15, 12, 23.5, "$R", 1.6, 3)),
  "f:cf-geo-lithophane": k(f("M2 20L7 10L10 13.5L14 5L18 11.5L22 8.5V20Z", "$B") + s("M2 21.5H22", "$O", 1.6) + s("M14 5L12.5 11L10 13.5", "$A", 1.2)),
  "f:cf-geo-measure": k(at(-1, -1, 0.75, RULER) + s("M12 14.5L16.5 19.5M16.5 14.5L12 19.5", "$R", 2) + s("M18 15.5H22.5M18 18.5H22.5", "$O", 1.8)),
  "f:cf-geo-phyllotaxis-pattern": k(Array.from({ length: 34 }, (_, i) => { const a = i * 2.39996, r = 1.62 * Math.sqrt(i + 0.6); return dot(12 + r * Math.cos(a), 12 + r * Math.sin(a), 0.7 + i * 0.022, "$B"); }).join("")),
  "f:cf-geo-point-curve": k(s("M3 17C6 7 10 6 13 11S19 17 21 5", "$R", 2) + [[3, 17], [7.6, 8.6], [13, 11], [17.6, 13.4], [21, 5]].map(([x, y]) => dot(x, y, 2, "$B")).join("") + s("M2 22.5H6M2 22.5V18.5", "$O", 1.2)),
  "f:cf-geo-qr-code": k([[2, 2], [15, 2], [2, 15]].map(([x, y]) => rectO(x + 0.75, y + 0.75, 5.5, 5.5, "$O", 1.5) + rect(x + 2.25, y + 2.25, 2.5, 2.5, "$O")).join("") + [[11, 3], [11, 7], [11, 11], [15, 11], [19, 11], [15, 15], [19, 19], [11, 19], [15, 19], [3, 11], [7, 11]].map(([x, y]) => rect(x, y, 2.4, 2.4, "$B")).join("")),
  "f:cf-geo-scale": k(dash(poly(12, 22, 21, 17.5, 21, 9, 12, 4.5, 3, 9, 3, 17.5), "$O", 1.2, "1.8 1.4") + box(12, 22, 0, 0, 0, 4.5, 4.5, 4.5) + arr(12, 14.5, 19.5, 6, "$R", 1.8, 3.4, true)),
  "f:cf-geo-scatter-pattern": k([[4, 5, 0], [11, 3, 20], [18, 6, 45], [6, 12, 30], [14, 11, 10], [20, 14, 60], [4, 19, 15], [11, 18, 50], [18, 20, 5]].map(([x, y, a]) => `<rect x="${x - 1.6}" y="${y - 1.6}" width="3.2" height="3.2" fill="$B" transform="rotate(${a} ${x} ${y})"/>`).join("")),
  "f:cf-geo-slice": k([20.5, 16.5, 12.5, 8.5].reverse().map((y) => box(12, y + 2, 0, 0, 0, 8, 8, 1.5)).join("")),
  "f:cf-geo-spiral": k(s(Array.from({ length: 60 }, (_, i) => { const t = i * 0.2, r = 0.95 * t; return `${i ? "L" : "M"}${(12 + r * Math.cos(t)).toFixed(2)} ${(12 + r * Math.sin(t)).toFixed(2)}`; }).join(""), "$O", 1.8) + dot(12, 12, 1.8, "$R")),
  "f:cf-geo-stock": k(dash(poly(12, 22.5, 21.5, 17.75, 21.5, 7.75, 12, 3, 2.5, 7.75, 2.5, 17.75) + line(12, 22.5, 12, 12.5, 21.5, 7.75) + line(12, 12.5, 2.5, 7.75), "$O", 1.2, "1.8 1.4") + box(12, 19.5, 0, 0, 0, 5, 5, 5)),
  "f:cf-geo-surface-pattern": k(fo(SHEET, "$A", "$B", 1.5) + [[9, 7], [14, 7.5], [7.5, 11.5], [12.5, 12], [17.2, 11.4], [11, 16]].map(([x, y]) => rect(x - 1.2, y - 1.2, 2.4, 2.4, "$V")).join("")),
  "f:cf-geo-text-on-curve": k(dash("M2 19A13 13 0 0 1 22 19", "$O", 1, "1.6 1.4") + s("M3 15.5L5.5 9.5L8 15M3.9 13.5h3.2", "$B", 1.6) + s("M10 5.5V12M10 8.6C13 7.4 13.6 12 10 12", "$B", 1.6) + s("M20 9.8C17.6 8.6 16 10.5 16.4 12.4S19.5 15 20.6 13.6", "$B", 1.6)),
  "f:cf-geo-text": k(s("M2.5 20L7.5 4.5H9L14 20M5 14.5H11.5", "$B", 2.4) + s("M16.5 4.5V20M16.5 13A3.4 3.4 0 1 1 16.5 18", "$B", 2.2)),
  "f:cf-geo-texture": k(f("M2 9q2-3 4 0t4 0 4 0 4 0 4 0V21H2Z", "$B") + s("M2 9q2-3 4 0t4 0 4 0 4 0 4 0", "$R", 1.6)),
  "f:cf-geo-tube": k(cyl(12, 19, 8, 12) + ell(12, 7, 8, 4, "$T") + ell(12, 7, 4.8, 2.4, "$V") + f("M7.2 7A4.8 2.4 0 0 1 16.8 7Z", "$U")),
  "f:cf-geo-voronoi": k(rect(2, 2, 20, 20, "$B") + s("M2 9L8 8L11 2M8 8L10 14L4 22M10 14L17 13L22 8M17 13L18 22M11 2L15 6L22 4M15 6L17 13", "$W", 1.4)),
  // ================================================================ threads & fasteners, enclosures & hardware
  "f:cf-hw-bearing-pocket": k(box(12, 22, 0, 0, 0, 9, 9, 7, ...G) + ell(12, 10.5, 6, 3, "$V") + ell(12, 11, 5, 2.5, "$B") + ell(12, 11, 2.6, 1.3, "$W")),
  "f:cf-hw-bolt": k(rect(5.5, 1.5, 13, 5.5, "$B", 0.8) + s("M9.8 1.5V7M14.2 1.5V7", "$W", 1) + rect(9, 7, 6, 15, "$A") + s(Array.from({ length: 5 }, (_, i) => `M9 ${9.5 + i * 2.6}L15 ${8.3 + i * 2.6}`).join(""), "$W", 1)),
  "f:cf-hw-cable-gland": k(s("M12 1V9", "$O", 3.6) + f("M6 13A6 5 0 0 1 18 13Z", "$A") + rect(4, 13, 16, 4.5, "$B", 0.8) + s("M9.3 13V17.5M14.7 13V17.5", "$W", 1) + rect(7, 17.5, 10, 5, "$D") + s("M7 19.2H17M7 21H17", "$E", 0.8)),
  "f:cf-hw-din-clip": k(s("M1.5 9H5.5V17H18.5V9H22.5", "$O", 2.2) + f("M4 3H20V6.5H17.5L18.5 9.5H15.5V6.5H8.5V9.5H5.5L6.5 6.5H4Z", "$B") + s("M18 9.5l1.5 3", "$R", 1.8)),
  "f:cf-hw-enclosure": k(at(0, 3, 1, box(12, 19, 0, 0, 0, 8, 8, 5)) + box(12, 10.5, 0, 0, 0, 8, 8, 2, "$T", "$A", "$U") + s(line(4, 14.5, 12, 18.5, 20, 14.5), "$R", 1.4, ' stroke-dasharray="1.6 1.2"')),
  "f:cf-hw-fastener-holes": k(rect(2, 4, 20, 16, "$B", 1.5) + [[6.5, 8.5], [17.5, 8.5], [6.5, 15.5], [17.5, 15.5]].map(([x, y]) => dot(x, y, 2.6, "$A") + dot(x, y, 1.4, "$W")).join("")),
  "f:cf-hw-feet": k(box(12, 18.5, 0, 0, 0, 9, 9, 7) + ell(12, 19.5, 2, 1, "$O") + ell(4.5, 15.5, 1.8, 0.9, "$O") + ell(19.5, 15.5, 1.8, 0.9, "$O")),
  "f:cf-hw-gasket": k(fo(poly(1, 14, 12, 8.5, 23, 14, 12, 19.5), "$C", "$E", 1) + fe(poly(2.5, 12.5, 12, 7.75, 21.5, 12.5, 12, 17.25) + poly(7, 12.5, 12, 10, 17, 12.5, 12, 15), "$R")),
  "f:cf-hw-hinge": k(rect(2, 6, 8.5, 12, "$B") + rect(13.5, 6, 8.5, 12, "$A") + rect(10, 3.5, 4, 17, "$O", 1.8) + dot(6, 12, 1.4, "$W") + dot(18, 12, 1.4, "$W")),
  "f:cf-hw-knob": k(dot(12, 12, 10, "$B") + around(12, 12, 10.6, 16).map(([x, y]) => dot(x, y, 1.3, "$W")).join("") + dot(12, 12, 6.5, "$A") + s("M12 7.5V11", "$R", 2.2)),
  "f:cf-hw-knurl": k(cyl(12, 18.5, 8, 12) + s(Array.from({ length: 6 }, (_, i) => `M${3.5 + i * 3} 8.5l4 11M${7.5 + i * 3} 8.5l-4 11`).join(""), "$W", 0.9) + ell(12, 6.5, 8, 4, "$T")),
  "f:cf-hw-lip-groove": k(f("M2 21V12H8.5V8.5H11.5V12H22V21Z", "$B") + f("M2 3H22V10.5H12.5V7H7.5V10.5H2Z", "$A") + s("M8.5 8.5H11.5", "$R", 1.6)),
  "f:cf-hw-magnet-pocket": k(box(12, 22, 0, 0, 0, 9, 9, 7, ...G) + ell(12, 10.5, 5, 2.5, "$V") + f("M7.5 11A4.5 2.25 0 0 1 12 8.75V13.25A4.5 2.25 0 0 1 7.5 11Z", "$R") + f("M12 8.75A4.5 2.25 0 0 1 16.5 11A4.5 2.25 0 0 1 12 13.25Z", "$L")),
  "f:cf-hw-mount-pattern": k(dash("M5.5 5.5H18.5V18.5H5.5Z", "$O", 1.2, "2 1.6") + [[5.5, 5.5], [18.5, 5.5], [18.5, 18.5], [5.5, 18.5]].map(([x, y]) => ring(x, y, 2.6, "$B", 2.2, "$W")).join("") + s("M10 12H14M12 10V14", "$R", 1.6)),
  "f:cf-hw-nut-pocket": k(box(12, 22, 0, 0, 0, 9, 9, 7, ...G) + f(isoHex(12, 10.5, 5.2), "$V") + f(isoHex(12, 11.3, 3.6), "$B") + ell(12, 11.3, 1.4, 0.7, "$V")),
  "f:cf-hw-nut": k(fe(ngon(12, 12, 10, 6, 0) + circ(12, 12, 4.2), "$B") + ring(12, 12, 8, "$W", 0.8)),
  "f:cf-hw-oring-groove": k(f("M2 7H8A4 4 0 0 0 16 7H22V21H2Z", "$D") + dot(12, 7.5, 3.2, "$R") + s("M2 4H22", "$O", 1.6)),
  "f:cf-hw-oring": k(fe(`M2 12a10 5.5 0 1 0 20 0a10 5.5 0 1 0-20 0Z` + `M7 12a5 2.4 0 1 0 10 0a5 2.4 0 1 0-10 0Z`, "$B") + s("M4.5 10.5A8 3.8 0 0 1 12 7.6", "$A", 1.6)),
  "f:cf-hw-pcb-mounts": k(rect(3, 3, 18, 18, "$N") + rect(9, 9, 6, 6, "$O") + [[6, 6], [18, 6], [18, 18], [6, 18]].map(([x, y]) => ring(x, y, 2.4, "$B", 2.2, "$W")).join("")),
  "f:cf-hw-pipe-thread": k(f(poly(2, 5, 22, 7.5, 22, 16.5, 2, 19), "$B") + s(Array.from({ length: 6 }, (_, i) => `M${4 + i * 3.2} ${5.4 + i * 0.4}l-1.4 ${13.2 - i * 0.8}`).join(""), "$W", 1) + dash("M1 12H23", "$O", 1, "3 1.4 1 1.4")),
  "f:cf-hw-standoff": k(rect(10.5, 1, 3, 4.5, "$D") + rect(6.5, 5.5, 11, 13.5, "$B") + s("M10 5.5V19M14 5.5V19", "$W", 1) + rect(10.5, 19, 3, 4, "$D") + s("M10.5 2.5H13.5M10.5 4H13.5M10.5 20.5H13.5M10.5 22H13.5", "$E", 0.8)),
  "f:cf-hw-thread-cosmetic": k(cyl(12, 19, 6.5, 13) + dash("M5.5 9.5Q12 13 18.5 9.5M5.5 13Q12 16.5 18.5 13M5.5 16.5Q12 20 18.5 16.5", "$K", 1.2, "1.8 1.2") + ell(12, 6, 6.5, 3.25, "$T")),
  "f:cf-hw-thread-internal": k(rect(2, 2, 20, 20, "$D") + rect(8, 2, 8, 20, "$W") + s(line(8, 2, 10, 4, 8, 6, 10, 8, 8, 10, 10, 12, 8, 14, 10, 16, 8, 18, 10, 20, 8, 22) + line(16, 2, 14, 4, 16, 6, 14, 8, 16, 10, 14, 12, 16, 14, 14, 16, 16, 18, 14, 20, 16, 22), "$R", 1.5)),
  "f:cf-hw-thread": k(f(line(8, 1.5, 6, 3.5, 8, 5.5, 6, 7.5, 8, 9.5, 6, 11.5, 8, 13.5, 6, 15.5, 8, 17.5, 6, 19.5, 8, 21.5, 16, 22.5, 18, 20.5, 16, 18.5, 18, 16.5, 16, 14.5, 18, 12.5, 16, 10.5, 18, 8.5, 16, 6.5, 18, 4.5, 16, 2.5) + "Z", "$B") + s(Array.from({ length: 5 }, (_, i) => `M7 ${4.5 + i * 4}L17 ${5.5 + i * 4}`).join(""), "$W", 0.9)),
  "f:cf-hw-vents": k(rect(2, 2, 20, 20, "$B", 1.5) + [5.5, 10, 14.5, 19].map((y) => s(`M6 ${y - 0.5}H18`, "$W", 2.4)).join("")),
  "f:cf-hw-washer": k(fe(circ(12, 12, 10) + circ(12, 12, 4.4), "$B") + ring(12, 12, 7.2, "$A", 1.2)),
};
