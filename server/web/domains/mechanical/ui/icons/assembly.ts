// assembly.ts — the assembly editor: its tools (ids "asm:<tool id>": several share a name with a part studio
// tool), the mates ("m:<type>") and the relations ("r:<type>").  A mate is the part that moves in blue, the part
// it is tied to in grey, and the freedom the mate leaves in red: an arrow for a slide, a curved arrow for a turn.
import { k, s, f, fo, dot, ring, ell, poly, dash, rect, rectO, arr, arr2, arcArrow, box, cyl, gearPath, badge, at, BLOCK, type CadKIcon } from "./_kit";
import { MEASURE, SECTION, SPHERE } from "./inspect";
import { CLOCK, EYE_OFF, KEYBOARD } from "./view";
import { UNDO, REDO } from "./misc";

const G = ["$C", "$D", "$E"] as const;
const triad = (x: number, y: number, sc = 1) => at(x, y, sc, arr(0, 0, 0, -9, "$B", 2, 3.6) + arr(0, 0, 8, 4, "$R", 2, 3.6) + arr(0, 0, -8, 4, "$G", 2, 3.6) + ring(0, 0, 2.2, "$O", 1.5, "$W"));
const corners = (x0: number, y0: number, x1: number, y1: number) =>
  dash(`M${x0} ${y0}H${x1}V${y1}H${x0}Z`, "$O", 1.2, "2 1.6") + rect(x0 - 1.5, y0 - 1.5, 3, 3, "$O") + rect(x1 - 1.5, y0 - 1.5, 3, 3, "$O") + rect(x1 - 1.5, y1 - 1.5, 3, 3, "$O") + rect(x0 - 1.5, y1 - 1.5, 3, 3, "$O");

export const ICONS: Record<string, CadKIcon> = {
  // ---- tools
  "asm:insert": k(at(-1, -1, 0.95, BLOCK()) + badge("plus")),
  "asm:connector": k(triad(12, 14)),
  "asm:fix": k(box(12, 22, 0, 0, 0, 7, 7, 6) + f("M15 2.5L21.5 9L19.5 10L16.5 9.5L13.5 12.5L11.5 10.5L14.5 7.5L14 4.5Z", "$R") + s("M12.5 11.5L9 15", "$R", 2)),
  "asm:group": k(corners(3, 4, 21, 20) + box(9, 17.5, 0, 0, 0, 4, 4, 4) + box(15.5, 16, 0, 0, 0, 3.5, 3.5, 4, ...G)),
  "asm:explode": k(box(12, 23, 0, 0, 0, 7, 7, 3, ...G) + box(12, 15.5, 0, 0, 0, 7, 7, 3) + box(12, 8, 0, 0, 0, 5, 5, 3, ...G) + arr(21, 13, 21, 4.5, "$R", 2, 3.4) + arr(3, 13, 3, 21.5, "$R", 2, 3.4)),
  "asm:animate": k(box(9, 18, 0, 0, 0, 5, 5, 5) + s("M2 12H4M2 15H5M2 9H4", "$L", 1.5) + badge("play", "$R", 17.5, 17.5, 5.5)),
  "asm:bom": k(rect(3, 2, 18, 20, "$F") + rectO(3, 2, 18, 20, "$O", 2) + [6, 10.5, 15].map((y) => rect(5.5, y, 3, 3, "$B") + s(`M10.5 ${y + 1.5}H18.5`, "$O", 2)).join("") + dot(7, 19.5, 1, "$O")),
  "asm:fit": k(s("M2.5 7.5V2.5H7.5M16.5 2.5H21.5V7.5M21.5 16.5V21.5H16.5M7.5 21.5H2.5V16.5", "$O", 2) + box(9.5, 17, 0, 0, 0, 4, 4, 4) + box(16, 15, 0, 0, 0, 3.5, 3.5, 4, ...G)),
  "asm:hide": k(EYE_OFF),
  "asm:history": k(CLOCK + arcArrow(12, 12, 8.5, -40, -175, "$R", 2.4, 4.4)),
  "asm:interference": k(box(10, 20, 0, 0, 0, 7, 7, 6, ...G) + box(15, 16, 0, 0, 0, 6, 6, 6) + fo(poly(10, 9, 13, 7.5, 13, 13.5, 10, 15), "$R", "$W", 1)),
  "asm:mass": k(BLOCK("$C", "$D", "$E") + ring(12, 12.5, 5, "$W", 1.5, "$W") + f("M12 12.5V7.5A5 5 0 0 1 17 12.5Z", "$R") + f("M12 12.5V17.5A5 5 0 0 1 7 12.5Z", "$R") + ring(12, 12.5, 5, "$R", 1.5)),
  "asm:measure": k(MEASURE),
  "asm:pattern-circular": k(dash("M4.5 12A7.5 7.5 0 1 1 19.5 12", "$O", 1, "1.6 1.4") + box(4.5, 16, 0, 0, 0, 3, 3, 3) + box(12, 8.5, 0, 0, 0, 3, 3, 3, ...G) + box(19.5, 16, 0, 0, 0, 3, 3, 3, ...G) + arcArrow(12, 15, 4, 200, 340, "$R", 1.8, 3.2)),
  "asm:pattern-linear": k(box(5, 21, 0, 0, 0, 3.5, 3.5, 4) + box(12, 17.5, 0, 0, 0, 3.5, 3.5, 4, ...G) + box(19, 14, 0, 0, 0, 3.5, 3.5, 4, ...G) + arr(2, 9, 14, 3, "$R", 1.6, 3.2)),
  "asm:position": k(box(10, 21, 0, 0, 0, 6, 6, 6) + f("M15 2H21V12.5L18 10L15 12.5Z", "$R")),
  "asm:redo": k(REDO),
  "asm:render": k(SPHERE),
  "asm:replicate": k(fo(poly(...[1, 15, 12, 9.5, 23, 15, 12, 20.5]), "$C", "$E", 1) + cyl(7, 15.5, 1.8, 7) + dash("M12 18.5V11.5M17 15.5V8.5M12 12.5V5.5", "$L", 1.2, "1.5 1.2") + ell(12, 18.5, 1.8, 0.9, "$V") + ell(17, 15.5, 1.8, 0.9, "$V") + ell(12, 12.5, 1.8, 0.9, "$V") + arr(9, 7, 15, 4, "$R", 1.6, 3)),
  "asm:section": k(SECTION),
  "asm:keyboard-shortcuts": k(KEYBOARD),
  "asm:undo": k(UNDO),
  // ---- mates
  "m:fastened": k(box(12, 22, 0, 0, 0, 9, 9, 3, ...G) + box(12, 19, 0, 0, 0, 7, 7, 4) + rect(11, 2, 2, 17, "$R") + rect(8.5, 1, 7, 2.5, "$R", 0.8)),
  "m:revolute": k(rect(2, 17, 20, 5, "$D") + f("M10 19L19 6.5L22 9L12.5 21.5Z", "$B") + ring(11.5, 19.5, 2.6, "$W", 1.5, "$R") + arcArrow(11.5, 19.5, 9, -110, -20, "$R", 2, 3.6)),
  "m:slider": k(rect(2, 16, 20, 2.5, "$D") + rect(2, 20, 20, 2.5, "$D") + box(12, 17, 0, 0, 0, 5, 5, 5) + arr2(2, 5, 22, 5, "$R", 2, 3.6)),
  "m:planar": k(fo(poly(1.5, 18, 12, 12.5, 22.5, 18, 12, 23.5), "$C", "$E", 1) + box(12, 19.5, 0, 0, 0, 4, 4, 5) + arr2(2, 9, 9.5, 5.25, "$R", 1.8, 3.2) + arr2(14.5, 5.25, 22, 9, "$R", 1.8, 3.2)),
  "m:cylindrical": k(rect(1.5, 10.5, 21, 4, "$D") + ell(22.5, 12.5, 1, 2, "$E") + rect(8, 7.5, 8, 10, "$B") + ell(16, 12.5, 2.2, 5, "$A") + arr2(2, 3.5, 22, 3.5, "$R", 2, 3.4) + arcArrow(12, 20, 5, 200, 340, "$R", 1.6, 3, 2.4)),
  "m:pin-slot": k(rect(2, 6, 20, 14, "$D", 1.5) + `<path d="M7 9.5H17A3.5 3.5 0 0 1 17 16.5H7A3.5 3.5 0 0 1 7 9.5Z" fill="$W"/>` + dot(7.5, 13, 3, "$B") + arr(11, 13, 19.5, 13, "$R", 2, 3.4) + arcArrow(7.5, 13, 5.5, 200, 320, "$R", 1.5, 2.8)),
  "m:ball": k(f("M3 13A9 9 0 0 0 21 13H18A6 6 0 0 1 6 13Z", "$D") + dot(12, 12, 5.5, "$B") + dot(10.3, 10.3, 1.8, "$A") + arcArrow(12, 12, 9.5, 200, 340, "$R", 2, 3.6) + arcArrow(12, 12, 3, 100, 260, "$R", 1.5, 3, 9.5)),
  "m:parallel": k(fo(poly(1.5, 19, 7.5, 15, 22.5, 15, 16.5, 19), "$C", "$E", 1) + fo(poly(1.5, 9, 7.5, 5, 22.5, 5, 16.5, 9), "$A", "$B", 1.2) + s("M9 13.5L11 10.5M13 13.5L15 10.5", "$R", 2)),
  "m:tangent": k(rect(2, 18, 20, 3.5, "$D") + dot(12, 11, 7, "$B") + dot(10, 9, 2.4, "$A") + dot(12, 18, 2.4, "$R") + arr(16, 3, 22, 3, "$R", 1.6, 3)),
  "m:width": k(rect(2, 4, 4, 17, "$D") + rect(18, 4, 4, 17, "$D") + rect(8.5, 9, 7, 9, "$B") + dash("M12 2V22", "$R", 1.5, "3 1.3 1 1.3") + arr(8, 6, 6.5, 6, "$R", 1.5, 2.4) + arr(16, 6, 17.5, 6, "$R", 1.5, 2.4)),
  // ---- relations
  "r:gear": k(f(gearPath(8, 13, 6.6, 5, 10), "$B") + dot(8, 13, 1.8, "$W") + f(gearPath(17.8, 8.6, 4.6, 3.3, 7, 0.2), "$A") + dot(17.8, 8.6, 1.2, "$W") + arcArrow(8, 13, 9, 120, 200, "$R", 1.6, 3) + arcArrow(17.8, 8.6, 6.8, 320, 240, "$R", 1.6, 3)),
  "r:rack": k(f("M2 17H22V22H2Z" + Array.from({ length: 6 }, (_, i) => `M${2.6 + i * 3.4} 17L${3.4 + i * 3.4} 14.6H${4.4 + i * 3.4}L${5.2 + i * 3.4} 17Z`).join(""), "$D") + f(gearPath(12, 8, 6.4, 4.8, 10), "$B") + dot(12, 8, 1.7, "$W") + arr2(3, 2.5, 21, 2.5, "$R", 1.6, 3)),
  "r:screw": k(rect(10, 1.5, 4, 21, "$D") + s(Array.from({ length: 7 }, (_, i) => `M10 ${3 + i * 2.8}L14 ${4.4 + i * 2.8}`).join(""), "$E", 1) + rect(5, 9, 14, 6, "$B", 1) + s("M5 12H19", "$V", 1) + arr2(21.5, 4, 21.5, 20, "$R", 1.6, 3) + arcArrow(12, 18.5, 6, 20, 160, "$R", 1.5, 2.8, 2.5)),
  "r:linear": k(rect(2, 6, 20, 2, "$D") + rect(2, 16, 20, 2, "$D") + rect(4, 3, 6, 4, "$B") + rect(12, 13, 6, 4, "$B") + arr(11, 5, 17, 5, "$R", 1.6, 3) + arr(19, 15, 22.5, 15, "$R", 1.6, 2.6) + dash("M7 9V13M15 13V11", "$O", 1, "1.4 1.2")),
};
