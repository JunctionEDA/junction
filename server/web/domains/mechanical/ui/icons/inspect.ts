// inspect.ts — Measure, Section, Render, Comment and the measured-variable refresh.
import { k, s, f, fo, dot, poly, dash, box, badge, at, type CadKIcon } from "./_kit";

/** a ruler laid diagonally, its marks along one edge (KiCad's measurement, filled) */
export const RULER = fo(poly(1.5, 16.5, 16.5, 1.5, 22.5, 7.5, 7.5, 22.5), "$F", "$O", 2) +
  s("M5 13l2.5 2.5M8 10l1.5 1.5M11 7l2.5 2.5M14 4l1.5 1.5", "$O", 1.6);
/** a measurement: a red span between two blue points */
export const MEASURE = RULER + s("M8 20L20 8", "$R", 2) + dot(8, 20, 2.1, "$B") + dot(20, 8, 2.1, "$B");
/** a section: the block cut open, the cut face red */
export const SECTION = dash(poly(12, 21, 16, 19, 16, 12, 8, 8, 4, 10, 4, 17), "$L", 1.2, "1.6 1.3") + box(12, 21, 0, 4, 0, 8, 4, 7, "$T", "$U", "$R") +
  s("M10.5 18.2l3-1.5M10.5 15.2l5.5-2.75M10.5 12.2l5.5-2.75", "$W", 0.9);
/** a rendered sphere with its highlight */
export const SPHERE = dot(12, 12.5, 9, "$U") + dot(10.5, 11, 6.6, "$B") + dot(9.5, 9.5, 3.4, "$A") + dot(8.5, 8.5, 1.4, "$K") + dot(19.5, 3, 2, "$G");
/** a speech bubble (a comment) */
export const BUBBLE = f("M3 3.5H21V16H11.5L6 21V16H3Z", "$B") + s("M7 8H17M7 12H14", "$K", 1.8);

export const ICONS: Record<string, CadKIcon> = {
  "measure": k(MEASURE),
  "section-view": k(SECTION),
  "render-mode": k(SPHERE),
  "comment": k(BUBBLE),
  "cf-geo-measure-sync": k(at(-1, -1, 0.8, RULER) + badge("refresh", "$R", 17.5, 17.5, 5.5)),
};
