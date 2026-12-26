// frames.ts — structural frames: square tube profiles laid along a sketch, their mitred joints drawn as
// separation lines; what a frame tool adds (a cap, a gusset, a cut) in red.
import { k, s, f, fe, dot, poly, line, dash, rect, box, iso, type CadKIcon } from "./_kit";

export const ICONS: Record<string, CadKIcon> = {
  "f:frame": k(fe("M3 3H21V21H3ZM7 7V17H17V7Z", "$B") + s("M3 3L7 7M21 3L17 7M21 21L17 17M3 21L7 17", "$W", 1.2) + s("M5 5H19V19H5Z", "$R", 1.2, ' stroke-dasharray="2 1.6"')),
  "f:frame-cut-list": k(f(poly(2, 3, 14, 3, 11.5, 7, 4.5, 7), "$B") + f(poly(2, 10, 14, 10, 14, 14, 2, 14), "$B") + f(poly(4.5, 17, 11.5, 17, 14, 21, 2, 21), "$B") +
    s("M17 5H22M17 12H22M17 19H22", "$O", 2)),
  "f:frame-end-cap": k(box(13, 20, 0, 0, 0, 10, 5, 5) + f(poly(...iso(13, 20, 0, 1.2, 1.2), ...iso(13, 20, 0, 3.8, 1.2), ...iso(13, 20, 0, 3.8, 3.8), ...iso(13, 20, 0, 1.2, 3.8)), "$V") +
    box(13, 20, -1.6, -0.6, -0.6, 1.6, 6.2, 6.2, "$R", "$R", "$R") + s(line(...iso(13, 20, -1.6, -0.6, 5.6), ...iso(13, 20, -1.6, 5.6, 5.6)) + line(...iso(13, 20, -1.6, -0.6, 5.6), ...iso(13, 20, -1.6, -0.6, -0.6)), "$W", 0.8)),
  "f:frame-gusset": k(f("M3 3H7.5V16.5H21V21H3Z", "$B") + s("M3 21L7.5 16.5", "$W", 1.2) + f(poly(7.5, 6.5, 7.5, 16.5, 17.5, 16.5), "$R") + dot(10.2, 13.8, 1.3, "$W")),
  "f:frame-trim": k(rect(2, 4, 15, 4.5, "$B") + dash("M17 4.5H21.5V8H17", "$L", 1.2, "1.6 1.3") + rect(15.5, 4, 4.5, 17.5, "$A") + s("M15.5 2V10.5", "$R", 2.2)),
};
