// sketch.ts — the sketch tools: draw, modify, constrain, dimension.  Like KiCad's add_line / add_arc /
// add_circle: the geometry in the grey outline 2 px wide, the points a person clicks as blue dots, a centre as a
// red dot, construction and what was there before in light grey; a constraint is its sign in red between the two
// things it ties.
import { k, s, sq, dash, f, fo, dot, ring, ell, rectO, poly, line, arr, ngon, okBadge, box, cyl, type CadKIcon } from "./_kit";

const pt = (x: number, y: number) => dot(x, y, 2.1, "$B");
const ctr = (x: number, y: number) => dot(x, y, 1.9, "$R");
/** a red constraint sign drawn with a separation edge under it */
const mark = (d: string, w = 2) => s(d, "$W", w + 2) + s(d, "$R", w);

export const ICONS: Record<string, CadKIcon> = {
  // ---- draw
  "sketch-select": k(f("M6 2.5V19l4.2-4.1 3 6.6 2.8-1.3-3-6.4H19z", "$O")),
  "sketch-line": k(s("M4.5 19.5L19.5 4.5") + pt(4.5, 19.5) + pt(19.5, 4.5)),
  "sketch-arc-3point": k(s("M3 18A10 10 0 0 1 21 18") + pt(3, 18) + pt(12, 10.6) + pt(21, 18)),
  "sketch-arc-center": k(dash("M5 19V6M5 19H18", "$L", 1.5) + s("M5 6A13 13 0 0 1 18 19") + pt(5, 6) + pt(18, 19) + ctr(5, 19)),
  "sketch-arc-tangent": k(s("M2 19H9", "$L") + s("M9 19A9 9 0 0 0 18 10") + pt(18, 10) + dot(9, 19, 2.4, "$R")),
  "sketch-circle": k(ring(12, 12, 8.5) + dash("M12 12L18 6", "$L", 1.5) + ctr(12, 12) + pt(18, 6)),
  "sketch-circle-3point": k(ring(12, 12, 8.5) + pt(3.5, 12) + pt(16.5, 4.8) + pt(16.5, 19.2)),
  "sketch-ellipse": k(ell(12, 12, 9.5, 5.5, "none", "$O", 2, -30) + dash("M12 12L20.2 7.2", "$L", 1.5) + ctr(12, 12) + pt(20.2, 7.2)),
  "sketch-partial-ellipse": k(dash("M3.8 16.8A9.5 5.5 -30 0 1 20.2 7.2", "$L", 1.5) + s("M20.2 7.2A9.5 5.5 -30 0 1 3.8 16.8") + ctr(12, 12) + pt(20.2, 7.2) + pt(3.8, 16.8)),
  "sketch-conic": k(dash("M3 20L12 4L21 20", "$L", 1.5) + s("M3 20Q12 4 21 20") + pt(3, 20) + pt(21, 20) + dot(12, 4, 2, "$R")),
  "sketch-rectangle": k(sq("M4 6.5H20V17.5H4Z") + pt(4, 17.5) + pt(20, 6.5)),
  "sketch-center-rectangle": k(sq("M4 6.5H20V17.5H4Z") + dash("M12 12L20 6.5", "$L", 1.5) + ctr(12, 12) + pt(20, 6.5)),
  "sketch-aligned-rectangle": k(s(poly(3, 14, 13, 4, 21, 12, 11, 22), "$O", 2) + pt(3, 14) + pt(13, 4) + pt(21, 12)),
  "sketch-polygon": k(dash("M12 3a9 9 0 1 1 0 18a9 9 0 1 1 0-18", "$L", 1.5) + s(ngon(12, 12, 9, 6)) + ctr(12, 12) + pt(12, 3)),
  "sketch-polygon-circumscribed": k(dash("M12 4.5a7.5 7.5 0 1 1 0 15a7.5 7.5 0 1 1 0-15", "$L", 1.5) + s(ngon(12, 12, 8.66, 6, -60)) + ctr(12, 12) + pt(12, 4.5)),
  "sketch-slot": k(s("M7 7.5H17A4.5 4.5 0 0 1 17 16.5H7A4.5 4.5 0 0 1 7 7.5Z") + dash("M7 12H17", "$L", 1.5) + ctr(7, 12) + ctr(17, 12)),
  "sketch-spline": k(s("M3 18C6 4 11 4 12 12S18 20 21 6") + pt(3, 18) + pt(12, 12) + pt(21, 6)),
  "sketch-control-spline": k(dash("M3 19L7 4L17 20L21 5", "$L", 1.5) + s("M3 19C6 8 9 9 12 12S18 15 21 5") + f("M5.5 2.5h3v3h-3zM15.5 18.5h3v3h-3z", "$B") + pt(3, 19) + pt(21, 5)),
  "sketch-bezier": k(s("M5 19L5 9M19 5L19 15", "$L", 1.5) + s("M5 19C5 9 19 15 19 5") + pt(5, 19) + pt(19, 5) + dot(5, 9, 1.8, "$R") + dot(19, 15, 1.8, "$R")),
  "sketch-point": k(s("M12 3.5V8M12 16V20.5M3.5 12H8M16 12H20.5", "$O", 1.5) + dot(12, 12, 3.2, "$B")),
  "sketch-text": k(s("M4.5 20L10 4h1.5L17 20M7 14.5h7.5") + s("M18 9v11", "$B", 2)),
  "sketch-image": k(rectO(3, 4, 18, 16, "$O", 2, "$F") + f("M4 19l5.5-7 3.5 4 2.5-3 4.5 6z", "$B") + dot(16.5, 8.5, 2, "$G")),
  "sketch-construction": k(dash("M3.5 20.5L20.5 3.5", "$O", 2, "3 2.4") + pt(3.5, 20.5) + pt(20.5, 3.5)),
  // ---- from the model
  "sketch-use": k(box(12, 22, 0, 0, 0, 8, 8, 7, "$C", "$D", "$E") + s(line(12, 15, 20, 11), "$R", 2.5) + s(line(4, 11, 12, 15), "$R", 2.5) + dot(12, 15, 1.6, "$R")),
  "sketch-intersection": k(cyl(12, 19, 6, 13, "$C", "$D", "$E") + s("M1.5 13H5M19 13H22.5", "$O", 1.5) + ell(12, 13, 6, 3, "none", "$R", 2.4)),
  "sketch-pierce": k(fo(poly(2, 16, 9, 11, 22, 11, 15, 16), "$F", "$L", 1.5) + s("M12 2.5C10 7 14 10 12 13.5", "$O") + dash("M12 13.5C11 16 12 18 12 21.5", "$O", 1.5) + dot(12, 13.5, 2.6, "$R")),
  // ---- modify
  "sketch-fillet": k(s("M4 20V4H20", "$L") + s("M4 20V14A10 10 0 0 1 14 4H20") + s("M4 14A10 10 0 0 1 14 4", "$R", 2.4)),
  "sketch-offset": k(sq("M7.5 10.5H16.5V16.5H7.5Z", "$L") + s("M7.5 4.5H16.5A6 6 0 0 1 22.5 10.5V16.5M7.5 4.5A6 6 0 0 0 1.5 10.5V16.5") + arr(12, 10, 12, 5.8, "$R", 1.5, 3)),
  "sketch-trim": k(s("M3 12H21") + s("M12 3V12") + dash("M12 13.5V21.5", "$R", 2, "2.5 2") + mark("M15.5 16.5l4 4M19.5 16.5l-4 4", 1.6)),
  "sketch-extend": k(s("M20 3V21") + s("M3 12H11") + dash("M12 12H19", "$R", 2, "2.5 1.8") + pt(3, 12) + dot(20, 12, 2.1, "$R")),
  "sketch-split": k(s("M3 16L10.2 9.8") + s("M13.8 6.8L21 1") + pt(3, 16) + dot(12, 8.3, 2.6, "$R") + mark("M8.5 4.8l7 7", 1.5)),
  "sketch-mirror": k(s(poly(3, 19, 9.5, 19, 9.5, 6)) + s(poly(21, 19, 14.5, 19, 14.5, 6), "$B") + dash("M12 2V22", "$R", 1.5, "3 1.5 1 1.5")),
  "sketch-linear-pattern": k(sq("M3 13h5v5H3z") + sq("M10.5 13h5v5h-5z", "$L") + sq("M18 13h4v5h-4z", "$L") + arr(3, 8, 21, 8, "$R", 1.5, 3.4)),
  "sketch-circular-pattern": k(ring(12, 4.5, 2.3) + ring(19.1, 9.7, 2.3, "$L") + ring(16.4, 18.1, 2.3, "$L") + ring(7.6, 18.1, 2.3, "$L") + ring(4.9, 9.7, 2.3, "$L") + ctr(12, 12)),
  "sketch-transform": k(dash("M3 13h8v8H3z", "$L", 1.5) + sq("M12 4h8v8h-8z") + arr(8, 16, 14.2, 9.8, "$R", 1.6, 3.4, true)),
  "sketch-finish": k(fo(poly(1.5, 15, 6.5, 5, 21.5, 5, 16.5, 15), "$F", "$O", 1.5) + s(poly(7, 12, 9.5, 7.5, 15.5, 7.5, 13, 12), "$B", 1.8) + okBadge(17.5, 17.5, 5.5)),
  // ---- constrain
  "sketch-coincident": k(s("M3 20L12 12") + s("M12 12L21 16") + s("M12 12L14 3", "$L") + ring(12, 12, 3.2, "$W", 1.5, "$R")),
  "sketch-collinear": k(s("M3 18L9 13") + s("M15 8L21 3") + dash("M1.5 19.3L22.5 1.7", "$R", 1.5, "1.6 1.6") + pt(3, 18) + pt(9, 13) + pt(15, 8) + pt(21, 3)),
  "sketch-concentric": k(ring(12, 12, 9) + ring(12, 12, 4.5) + dot(12, 12, 2.2, "$R")),
  "sketch-curvature": k(s("M2 20C6 20 10 18 12 13", "$O") + s("M12 13C14 8 18 5 22 5", "$B") + mark("M12 13l-4.2-2M10.8 16.3l-2.8-2.4M13.4 9.8l-3.3-2.4", 1.3) + dot(12, 13, 1.8, "$R")),
  "sketch-equal": k(s("M3 7.5H12") + s("M3 16.5H12") + mark("M15 10H21M15 14H21")),
  "sketch-fix": k(s("M4 13.5L20 6") + dot(12, 9.8, 2.1, "$B") + f("M12 11.5l4 5h-8z", "$R") + s("M6.5 19.5h11M8 19.5l-1.5 2M11 19.5l-1.5 2M14 19.5l-1.5 2M17 19.5l-1.5 2", "$R", 1.3)),
  "sketch-horizontal": k(s("M3 16H21") + pt(3, 16) + pt(21, 16) + mark("M8 4.5v7M16 4.5v7M8 8h8", 1.8)),
  "sketch-vertical": k(s("M6 3V21") + pt(6, 3) + pt(6, 21) + mark("M11 6.5l4.5 11 4.5-11", 1.8)),
  "sketch-midpoint": k(s("M3 18L21 6") + pt(3, 18) + pt(21, 6) + ring(12, 12, 3, "$W", 1.5, "$R") + mark("M7.2 21l2-3M14.8 9l2-3", 1.4)),
  "sketch-normal": k(s("M2 18C6 10 18 10 22 18") + mark("M12 12V2.5") + mark("M12 9H14.6V11.7", 1.4) + dot(12, 12, 1.9, "$B")),
  "sketch-parallel": k(s("M3 13L13 3") + s("M11 21L21 11") + mark("M10 15l3-3M13 18l3-3", 1.8)),
  "sketch-perpendicular": k(s("M4 20H20") + s("M8 20V4") + mark("M8 15H13V20", 1.8) + pt(20, 20) + pt(8, 4)),
  "sketch-symmetric": k(dash("M12 2V22", "$R", 1.5, "3 1.5 1 1.5") + s("M4 8L9 16") + s("M20 8L15 16") + pt(4, 8) + pt(20, 8) + mark("M6 19.5h3M15 19.5h3", 1.6)),
  "sketch-tangent": k(ring(10, 13, 7) + s("M2.5 6H21.5") + dot(10, 6, 2.6, "$R")),
  // ---- dimension (KiCad's add_aligned_dimension: arrows between two blue points)
  "sketch-dimension": k(s("M4 20L4 12M20 20L20 12", "$L", 1.5) + arr(12, 8, 4.6, 8, "$O", 1.5, 3.4) + arr(12, 8, 19.4, 8, "$O", 1.5, 3.4) + pt(4, 20) + pt(20, 20) + s("M10 3.5h4", "$R", 2)),
  // ---- the sketch feature: a plane with a sketch on it, being drawn
  "f:sketch": k(fo(poly(1.5, 21, 6.5, 11, 21.5, 11, 16.5, 21), "$F", "$O", 1.5) + s(poly(6.5, 18, 8.5, 14, 14.5, 14, 12.5, 18), "$B", 2) +
    `<path d="M14.5 13.5L21 4.5l2 1.5-6.5 9z" fill="$R"/><path d="M14.5 13.5l-.7 3 2.7-1.5z" fill="$O"/>`),
};
