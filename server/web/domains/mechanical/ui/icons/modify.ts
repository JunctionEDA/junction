// modify.ts — the features that change a solid (Fillet, Chamfer, Draft, Shell, Hole, Rib, …) and combine solids
// (Boolean, Split, Transform, …).  Fillet and Chamfer keep KiCad's own fillet / chamfer drawing (the corner that
// was there in light grey) with the solid filled blue and the new edge in red.
import { k, s, f, dot, ell, poly, line, dash, rect, rectO, arr, box, cyl, iso, badge, BLOCK, type CadKIcon } from "./_kit";

/** the faces of the hollow made in a block's top (the shell's opening, an enclosure's cavity) */
export function hollow(floor = "$T"): string {
  return box(12, 21, 0, 0, 0, 8, 8, 8) + f(poly(12, 11.5, 17, 9, 12, 6.5, 7, 9), "$V") +
    f(poly(7, 9, 12, 6.5, 12, 9.5, 10, 10.5), "$V") + f(poly(17, 9, 12, 6.5, 12, 9.5, 14, 10.5), "$U") + f(poly(10, 10.5, 12, 9.5, 14, 10.5, 12, 11.5), floor);
}

export const ICONS: Record<string, CadKIcon> = {
  "f:fillet": k(f("M4 20V4H10A10 10 0 0 1 20 14V20Z", "$B") + dash("M10 4H20V14", "$L", 1.5) + s("M10 4A10 10 0 0 1 20 14", "$R", 2.4)),
  "f:chamfer": k(f("M4 20V4H12L20 12V20Z", "$B") + dash("M12 4H20V12", "$L", 1.5) + s("M12 4L20 12", "$R", 2.4)),
  "f:variable-fillet": k(f("M4 20V4H9C16 4 20 9 20 20Z", "$B") + dash("M9 4H20V20", "$L", 1.5) + s("M9 4C16 4 20 9 20 20", "$R", 2.4) + dot(9, 4, 1.6, "$R") + dot(20, 19, 3, "$R")),
  "f:face-blend": k(f("M3 3H8V16H21V21H3Z", "$B") + f("M8 8.5V16H15.5A7.5 7.5 0 0 1 8 8.5Z", "$R")),
  "f:draft": k(f(poly(4, 20, 8.5, 4, 20, 4, 20, 20), "$B") + dash("M4 20V2.5", "$O", 1.5, "2 1.6") + s("M4 20L8.5 4", "$R", 2.4) + s("M4 8A12 12 0 0 1 7.3 8.4", "$R", 1.6)),
  "f:shell": k(hollow() + s(line(7, 9, 12, 6.5, 17, 9, 12, 11.5, 7, 9), "$R", 1.2)),
  "f:hole": k(BLOCK() + ell(12, 10, 3.4, 1.7, "$V", "$W", 1) + arr(12, 0.8, 12, 9, "$R", 2, 3.8, true)),
  "f:rib": k(box(12, 22, 0, 7, 2, 9, 2, 9) + box(12, 22, 0, 0, 0, 9, 9, 2) + f(poly(...iso(12, 22, 4.5, 1, 2), ...iso(12, 22, 4.5, 7, 2), ...iso(12, 22, 4.5, 7, 9)), "$R")),
  "f:external-thread": k(cyl(12, 20.5, 6.5, 15, "$C", "$D", "$E") + s([9.5, 14, 18.5].map((y) => `M5.5 ${y - 1.6}Q12 ${y + 3} 18.5 ${y - 3.6}`).join(""), "$R", 2)),
  // ---- combine
  "f:boolean": k(rect(3, 3, 12, 12, "$B") + `<rect x="9" y="9" width="12" height="12" fill="$A" stroke="$W" stroke-width="1.5"/>`),
  "f:boolean:subtract": k(f("M3 3H15V9H9V15H3Z", "$B") + dash("M9 9H21V21H9Z", "$R", 1.6, "2.2 1.6")),
  "f:boolean:intersect": k(dash("M3 3H15V15H3Z", "$O", 1.5, "2.2 1.6") + dash("M9 9H21V21H9Z", "$O", 1.5, "2.2 1.6") + rect(9, 9, 6, 6, "$B") + rectO(9, 9, 6, 6, "$R", 1.5)),
  "f:split": k(f(poly(3, 21, 3, 3, 12.8, 3, 8.8, 21), "$B") + f(poly(11.2, 21, 15.2, 3, 21, 3, 21, 21), "$A") + dash("M14.6 1L9.4 23", "$R", 1.8, "3 1.6")),
  "f:transform": k(dash(poly(8, 22, 13, 19.5, 13, 14.5, 8, 12, 3, 14.5, 3, 19.5), "$L", 1.5) + box(16, 12, 0, 0, 0, 5, 5, 5) + arr(8, 17, 14, 8, "$R", 2, 3.8, true)),
  "f:delete-body": k(BLOCK() + badge("x")),
  "f:composite-part": k(rectO(2, 3, 20, 19, "$O", 1.5, "none", 3) + box(8.5, 19.5, 0, 0, 0, 5, 5, 5) + box(15.5, 16, 0, 0, 0, 4.5, 4.5, 5, "$C", "$D", "$E")),
  "f:wrap": k(cyl(12, 19.5, 7.5, 13) + f("M5.5 9.5Q12 13.6 18.5 9.5V14Q12 18.1 5.5 14Z", "$R") + s("M9 4.5L12 2L15 4.5", "$R", 1.6)),
};
