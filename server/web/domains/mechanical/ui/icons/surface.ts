// surface.ts — the surfacing features.  A surface is a curved sheet in the accent blue edged in the primary blue;
// what the feature makes or acts on is red.
import { k, s, f, fo, dot, poly, line, dash, arr, at, type CadKIcon } from "./_kit";

export const SHEET = "M8 4C11 2 15 8 21 7L16 19C12 20 8 14 3 15Z";
export const sheet = (fill = "$A", edge = "$B", w = 1.5) => fo(SHEET, fill, edge, w);

export const ICONS: Record<string, CadKIcon> = {
  "f:boundary-surface": k(f(SHEET, "$A") + s(SHEET, "$R", 2)),
  "f:constrained-surface": k(sheet() + dot(9, 8.4, 1.8, "$R") + dot(14.2, 8.6, 1.8, "$R") + dot(7.4, 13.2, 1.8, "$R") + dot(12.8, 14, 1.8, "$R") + dot(17.4, 11.6, 1.8, "$R")),
  "f:fill": k(f("M4 12C4 5 12 3 17 6C22 9 21 17 15 19C9 21 4 18 4 12Z", "$A") + s("M4 12C4 5 12 3 17 6C22 9 21 17 15 19C9 21 4 18 4 12Z", "$O", 2, ' stroke-dasharray="3.5 1.6"') + dot(12, 12, 2, "$R")),
  "f:move-boundary": k(at(-2, 0, 1, sheet()) + dash("M19 7L22.5 8L17.5 19.5L14 19", "$L", 1.5, "2 1.5") + arr(16.5, 13, 22.5, 15, "$R", 2, 3.6, true)),
  "f:mutual-trim": k(fo(poly(2, 10, 12, 5, 22, 10, 12, 15), "$A", "$B", 1.5) + fo(poly(5, 3, 12, 6.5, 12, 21, 5, 17.5), "$C", "$E", 1) + dash(poly(12, 6.5, 19, 3, 19, 17.5, 12, 21), "$L", 1.2, "2 1.5") + s("M5 6.5L12 10", "$R", 2.4)),
  "f:offset-surface": k(at(0, 4, 1, fo(SHEET, "$F", "$L", 1.5)) + at(0, -2, 1, sheet()) + arr(11, 13, 11, 20.5, "$R", 1.8, 3.2, true)),
  "f:ruled-surface": k(f("M3 6C8 3 14 9 21 5L21 18L3 20Z", "$A") + s(line(6, 5, 6, 19.7) + line(10, 5.4, 10, 19.3) + line(14, 6.3, 14, 18.8) + line(18, 6, 18, 18.4), "$B", 1) + s("M3 6C8 3 14 9 21 5", "$O") + s("M3 20L21 18", "$R", 2.2)),
};
