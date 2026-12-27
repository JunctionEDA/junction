// view.ts — the view: display modes, projection, the standard views (KiCad's axis3d_* cube: an outline cube, its
// hidden edges dashed, the face looked at filled), zoom, turning, isolate, the panels' toggles.
import { k, s, f, fo, dot, ring, poly, line, dash, rect, arr, arcArrow, box, iso, badge, at, BLOCK, type CadKIcon } from "./_kit";
import { SECTION, BUBBLE } from "./inspect";
import { board } from "./board";
import { plane } from "./reference";

// ---- the outline cube of the standard views: edge 10, front-bottom corner at (12,22.5)
const C = (a: number, b: number, z: number) => iso(12, 22.5, a, b, z);
const FACES: { [face: string]: number[] } = {
  front: [...C(0, 0, 0), ...C(0, 10, 0), ...C(0, 10, 10), ...C(0, 0, 10)],
  right: [...C(0, 0, 0), ...C(10, 0, 0), ...C(10, 0, 10), ...C(0, 0, 10)],
  top: [...C(0, 0, 10), ...C(10, 0, 10), ...C(10, 10, 10), ...C(0, 10, 10)],
  back: [...C(10, 0, 0), ...C(10, 10, 0), ...C(10, 10, 10), ...C(10, 0, 10)],
  left: [...C(0, 10, 0), ...C(10, 10, 0), ...C(10, 10, 10), ...C(0, 10, 10)],
  bottom: [...C(0, 0, 0), ...C(10, 0, 0), ...C(10, 10, 0), ...C(0, 10, 0)],
};
const CUBE_EDGES = s(poly(...C(0, 0, 0), ...C(10, 0, 0), ...C(10, 0, 10), ...C(10, 10, 10), ...C(0, 10, 10), ...C(0, 10, 0)) + line(...C(0, 0, 0), ...C(0, 0, 10)) +
  line(...C(10, 0, 10), ...C(0, 0, 10), ...C(0, 10, 10)), "$O", 1.5);
const CUBE_HIDDEN = dash(line(...C(10, 10, 0), ...C(0, 10, 0)) + line(...C(10, 10, 0), ...C(10, 0, 0)) + line(...C(10, 10, 0), ...C(10, 10, 10)), "$O", 1, "2 1.6");
export function cubeView(...faces: string[]): string {
  return faces.map((n) => fo(poly(...FACES[n]), "$A", "$B", 1.2)).join("") + CUBE_HIDDEN + CUBE_EDGES;
}
/** the plain block's edges, for the display modes */
const B = (a: number, b: number, z: number) => iso(12, 21, a, b, z);
const BLOCK_EDGES = line(...B(0, 0, 0), ...B(0, 0, 7)) + line(...B(0, 8, 7), ...B(0, 0, 7), ...B(8, 0, 7)) + poly(...B(0, 0, 0), ...B(8, 0, 0), ...B(8, 0, 7), ...B(8, 8, 7), ...B(0, 8, 7), ...B(0, 8, 0));
const BLOCK_HIDDEN = line(...B(8, 8, 0), ...B(0, 8, 0)) + line(...B(8, 8, 0), ...B(8, 0, 0)) + line(...B(8, 8, 0), ...B(8, 8, 7));

/** KiCad's eye (visibility): an eye on a dark disc */
export const EYE = dot(12, 12, 10, "$O") + f("M3.5 12C6 7.8 9 6.5 12 6.5S18 7.8 20.5 12C18 16.2 15 17.5 12 17.5S6 16.2 3.5 12Z", "$W") + dot(12, 12, 3.3, "$O") + dot(12, 12, 1.5, "$W");
export const EYE_OFF = dot(12, 12, 10, "$L") + f("M3.5 12C6 7.8 9 6.5 12 6.5S18 7.8 20.5 12C18 16.2 15 17.5 12 17.5S6 16.2 3.5 12Z", "$F") + dot(12, 12, 3.3, "$L") + s("M5.5 18.5L18.5 5.5", "$W", 4) + s("M5.5 18.5L18.5 5.5", "$R", 2);
/** a keyboard */
export const KEYBOARD = fo("M2 6.5H22V18.5H2Z", "$O", "$O", 1) +
  [4, 7.5, 11, 14.5, 18].map((x) => rect(x, 8.5, 2.3, 2.3, "$W")).join("") + [5.6, 9.1, 12.6, 16.1].map((x) => rect(x, 11.7, 2.3, 2.3, "$W")).join("") + rect(7, 15, 10, 2, "$W");
/** a magnifier */
export const LENS = ring(10, 10, 6.5, "$O", 2.4) + s("M15 15L21 21", "$O", 3.6);
/** a clock */
export const CLOCK = ring(12, 12, 8.5, "$O", 2.4) + s("M12 7V12L15.5 14", "$O", 2.2);
/** sliders: parameters */
export const SLIDERS = s("M3 6H21M3 12H21M3 18H21", "$O", 2) + ring(8, 6, 2.4, "$W", 1.5, "$B") + ring(16, 12, 2.4, "$W", 1.5, "$R") + ring(11, 18, 2.4, "$W", 1.5, "$B");
/** four zoom corners */
const CORNERS = s("M2.5 7.5V2.5H7.5M16.5 2.5H21.5V7.5M21.5 16.5V21.5H16.5M7.5 21.5H2.5V16.5", "$O", 2);
const miniBlock = (t = "$T", l = "$U", r = "$V") => box(12, 17.5, 0, 0, 0, 5, 5, 5, t, l, r);
/** a small cube with a turning arrow about it */
const turn = (a0: number, a1: number, ry = 4) => miniBlock() + arcArrow(12, 12, 9.5, a0, a1, "$R", 2, 3.8, ry);

export const ICONS: Record<string, CadKIcon> = {
  // ---- the tools of the view group
  "appearance-hide": k(EYE_OFF),
  "appearance-isolate": k(dash(poly(5, 15, 8.5, 13.25, 8.5, 9.25, 5, 7.5, 1.5, 9.25, 1.5, 13.25), "$L", 1.2, "1.6 1.3") + dash(poly(19, 15, 22.5, 13.25, 22.5, 9.25, 19, 7.5, 15.5, 9.25, 15.5, 13.25), "$L", 1.2, "1.6 1.3") + box(12, 20, 0, 0, 0, 5.5, 5.5, 6)),
  "appearance-projection": k(f(poly(3, 9, 13, 9, 13, 21, 3, 21), "$B") + s("M3 9L10 3.5H20.5L13 9M13 21L20.5 13V3.5", "$O", 1.5) + dash("M10 3.5V13H20.5M10 13L3 21", "$O", 1, "1.6 1.4") + s(poly(3, 9, 13, 9, 13, 21, 3, 21), "$O", 1.5)),
  "appearance-view-mode": k(box(12, 21, 0, 0, 0, 8, 8, 7, "$T", "$U", "none") + s(line(...B(0, 0, 0), ...B(8, 0, 0), ...B(8, 0, 7), ...B(0, 0, 7)) + line(...B(8, 0, 7), ...B(8, 8, 7)), "$O", 1.5) + dash(line(...B(8, 8, 0), ...B(8, 0, 0)) + line(...B(8, 8, 0), ...B(8, 8, 7)), "$O", 1, "1.6 1.3")),
  "toggle-planes": k(fo(poly(1.5, 19, 7.5, 13, 22.5, 13, 16.5, 19), "$A", "$B", 1.2) + fo(poly(6, 2, 14, 5, 14, 16, 6, 13), "$A", "$B", 1.2) + fo(poly(14, 5, 20, 2, 20, 13, 14, 16), "$A", "$B", 1.2)),
  "timeline": k(s("M2 12H22", "$O", 2) + [3, 7.5, 12].map((x) => rect(x, 9, 3, 6, "$B")).join("") + rect(16.5, 9, 3, 6, "$L") + s("M15 3V21", "$R", 2) + f(poly(12.5, 2.5, 17.5, 2.5, 15, 5.5), "$R")),
  "keyboard-shortcuts": k(at(0, -2, 1, KEYBOARD) + badge("edit", "$R", 18, 18.5, 4.5)),
  // ---- display modes
  "view:shaded": k(BLOCK()),
  "view:shaded-edges": k(BLOCK() + s(BLOCK_EDGES, "$O", 1.2)),
  "view:wireframe": k(s(BLOCK_EDGES + BLOCK_HIDDEN, "$O", 1.5)),
  "view:hidden-lines": k(box(12, 21, 0, 0, 0, 8, 8, 7, "$F", "$F", "$F") + dash(BLOCK_HIDDEN, "$L", 1.2, "1.6 1.3") + s(BLOCK_EDGES, "$O", 1.5)),
  "view:transparency": k(box(12, 21, 0, 0, 0, 8, 8, 7, "$F", "$F", "$F") + box(12, 18, 0, 0, 0, 4, 4, 4, "$T", "$U", "$V") + dash(BLOCK_HIDDEN, "$B", 1.2, "1.6 1.3") + s(BLOCK_EDGES, "$B", 1.5)),
  "view:section": k(SECTION + s(poly(...B(-1.5, 4, -1), ...B(9.5, 4, -1), ...B(9.5, 4, 9), ...B(-1.5, 4, 9)), "$R", 1.2)),
  "view:planes": k(fo(poly(1.5, 19, 7.5, 13, 22.5, 13, 16.5, 19), "$A", "$B", 1.2) + fo(poly(6, 2, 14, 5, 14, 16, 6, 13), "$A", "$B", 1.2) + fo(poly(14, 5, 20, 2, 20, 13, 14, 16), "$A", "$B", 1.2) + dot(14, 16, 1.8, "$R")),
  "view:board": k(board(0, 18) + at(13, 1, 0.45, EYE)),
  "view:perspective": k(f(poly(3, 9, 13, 9, 13, 21, 3, 21), "$B") + s("M3 9L10 3.5H20.5L13 9M13 21L20.5 13V3.5", "$O", 1.5) + dash("M10 3.5V13H20.5M10 13L3 21", "$O", 1, "1.6 1.4") + s(poly(3, 9, 13, 9, 13, 21, 3, 21), "$O", 1.5)),
  "view:orthographic": k(box(12, 22.5, 0, 0, 0, 10, 10, 10, "$C", "$D", "$E") + CUBE_HIDDEN + CUBE_EDGES),
  // ---- standard views
  "view:front": k(cubeView("front")),
  "view:back": k(cubeView("back")),
  "view:left": k(cubeView("left")),
  "view:right": k(cubeView("right")),
  "view:top": k(cubeView("top")),
  "view:bottom": k(cubeView("bottom")),
  "view:iso": k(box(12, 22.5, 0, 0, 0, 10, 10, 10) + CUBE_EDGES),
  "view:normal": k(plane() + arr(12, 1, 12, 11.5, "$R", 2, 4, true) + dot(12, 12.5, 1.4, "$R")),
  "view:named-views": k(miniBlock() + f("M15.5 1.5H21.5V11L18.5 8.5L15.5 11Z", "$R") + CORNERS),
  // ---- zoom and turn
  "view:fit": k(CORNERS + miniBlock()),
  "view:zoom-selection": k(LENS + box(10, 13, 0, 0, 0, 3, 3, 3, "$R", "$R", "$R")),
  "view:turn-left": k(turn(-10, -170, 4)),
  "view:turn-right": k(turn(190, 350, 4)),
  "view:turn-up": k(miniBlock() + arcArrow(12, 12, 4, 100, 260, "$R", 2, 3.8, 9.5)),
  "view:turn-down": k(miniBlock() + arcArrow(12, 12, 4, 280, 80 + 360, "$R", 2, 3.8, 9.5)),
  "view:roll-left": k(miniBlock() + arcArrow(12, 12, 9.5, 60, -200, "$R", 2, 3.8)),
  "view:roll-right": k(miniBlock() + arcArrow(12, 12, 9.5, 120, 380, "$R", 2, 3.8)),
  // ---- the rest of the view menu and the side panels
  "view:isolate": k(dash(poly(5, 15, 8.5, 13.25, 8.5, 9.25, 5, 7.5, 1.5, 9.25, 1.5, 13.25), "$L", 1.2, "1.6 1.3") + dash(poly(19, 15, 22.5, 13.25, 22.5, 9.25, 19, 7.5, 15.5, 9.25, 15.5, 13.25), "$L", 1.2, "1.6 1.3") + box(12, 20, 0, 0, 0, 5.5, 5.5, 6) + dot(12, 3, 1.8, "$R")),
  "view:exploded": k(box(12, 23, 0, 0, 0, 7, 7, 3) + box(12, 15.5, 0, 0, 0, 7, 7, 3, "$C", "$D", "$E") + box(12, 8, 0, 0, 0, 5, 5, 3) + arr(20, 14, 20, 8, "$R", 1.6, 3) + arr(4, 14, 4, 20, "$R", 1.6, 3)),
  "view:follow": k(dot(9, 7, 3.6, "$B") + f("M2 21C2 15 5 12.5 9 12.5S16 15 16 21Z", "$B") + s("M18 7L22 12L18 17", "$R", 2.4)),
  "view:comments": k(BUBBLE),
  "view:versions": k(s("M7 3V21", "$O", 2.4) + s("M7 14C7 10 17 11 17 6", "$R", 2) + ring(7, 4, 2.3, "$W", 1.5, "$B") + ring(7, 20, 2.3, "$W", 1.5, "$B") + ring(17, 5, 2.3, "$W", 1.5, "$R") + ring(7, 12, 2.3, "$W", 1.5, "$B")),
  "view:parameters": k(SLIDERS),
  "view:keymap": k(KEYBOARD),
  "view:shortcuts": k(at(0, -2, 1, KEYBOARD) + badge("bang", "$B", 18, 18.5, 4.5)),
  "view:tool-search": k(LENS + s("M7 8H13M7 10.5H13M7 13H11", "$B", 1.4)),
};
