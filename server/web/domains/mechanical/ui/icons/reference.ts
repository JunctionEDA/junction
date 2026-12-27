// reference.ts — reference geometry (Plane, Axis, Point, Helix, Mate connector) and the 3D curves.  A plane is a
// quad in the accent blue edged in the primary blue (KiCad's axis3d faces); what a reference tool adds is red.
import { k, s, f, fo, dot, ring, poly, line, dash, arr, rect, type CadKIcon } from "./_kit";
import { sheet } from "./surface";

const PLANE_D = poly(1.5, 17, 7.5, 8, 22.5, 8, 16.5, 17);
export const plane = (fill = "$A", edge = "$B", w = 1.5) => fo(PLANE_D, fill, edge, w);
const ghost = () => fo(poly(1.5, 19, 7.5, 12, 22.5, 12, 16.5, 19), "$F", "$L", 1.5);
const pt = (x: number, y: number) => dot(x, y, 2.1, "$B");

/** a coil about a vertical axis: back halves thin grey, front halves outline grey */
function coil(cx: number, y0: number, turns: number, pitch: number, rx: number, ry: number, front = "$O"): string {
  let back = "", fr = "";
  for (let i = 0; i < turns; i++) {
    const y = y0 + i * pitch;
    back += `M${cx - rx} ${y + pitch / 2}C${cx - rx} ${y - ry * 1.3} ${cx + rx} ${y - ry * 1.3} ${cx + rx} ${y}`;
    fr += `M${cx + rx} ${y}C${cx + rx} ${y + ry * 1.3 + pitch / 2} ${cx - rx} ${y + ry * 1.3 + pitch / 2} ${cx - rx} ${y + pitch / 2 + 0.01}`;
  }
  return s(back, "$L", 1.5) + s(fr, front, 2);
}
export { coil };

export const ICONS: Record<string, CadKIcon> = {
  "f:plane": k(plane()),
  "f:axis": k(ghost() + s("M12 22.5V6", "$R", 2, ' stroke-dasharray="5 1.5 1.2 1.5"') + f(poly(12, 1, 15, 6.5, 9, 6.5), "$R")),
  "f:point": k(ghost() + s("M12 6.5V9M12 19V21.5M4.5 15.5H7M17 15.5H19.5", "$O", 1.5) + ring(12, 15.5, 3.2, "$W", 1.5, "$R")),
  "f:helix": k(dash("M12 1.5V22.5", "$O", 1, "3 1.5 1 1.5") + coil(12, 4.5, 4, 4, 7, 1.6) + dot(5, 20.5, 1.9, "$R")),
  "f:mate-connector": k(arr(12, 14, 12, 2, "$B", 2, 4) + arr(12, 14, 22, 19, "$R", 2, 4) + arr(12, 14, 2, 19, "$G", 2, 4) + ring(12, 14, 2.6, "$O", 1.5, "$W")),
  // ---- curves
  "f:composite-curve": k(s("M3 20L7.5 10.5A5 5 0 0 1 16.5 10.5L21 20", "$R", 2.2) + ring(7.5, 10.5, 2.2, "$W", 1.2, "$B") + ring(16.5, 10.5, 2.2, "$W", 1.2, "$B") + pt(3, 20) + pt(21, 20)),
  "f:bridging-curve": k(s("M2 21C5 21 7 19 8 16") + s("M16 8C17 5 19 3 22 3") + s("M8 16C9.5 10 14.5 14 16 8", "$R", 2.2, ' stroke-dasharray="2.6 1.6"') + pt(8, 16) + pt(16, 8)),
  "f:fit-spline": k(s("M2.5 19C5 5 10 6 12 12S18 21 21.5 5", "$R", 2) + pt(2.5, 19) + pt(7.6, 8.2) + pt(12, 12) + pt(16.6, 16.2) + pt(21.5, 5)),
  "f:intersection-curve": k(plane() + fo(poly(7, 2, 17, 7, 17, 13, 7, 13), "$C", "$E", 1) + s("M5.5 12.5L18.5 12.5", "$R", 2.4)),
  "f:isocline": k(f("M2 20A10 10 0 0 1 22 20Z", "$A") + s("M2 20H22", "$B", 1.5) + s("M4.4 14Q12 18.5 19.6 14", "$R", 2.2) + dot(19.5, 3.5, 2.4, "$G") + arr(19.5, 3.5, 13.5, 9.5, "$O", 1.5, 3)),
  "f:projected-curve": k(fo(poly(1.5, 20, 6.5, 13, 22.5, 13, 17.5, 20), "$A", "$B", 1.5) + s("M4 6C8 1.5 12 9 20 4") + dash("M4 6V16.5M20 4V16.5", "$L", 1.2, "1.6 1.4") + s("M4 16.5C8 14 12 19 20 16.5", "$R", 2.2)),
  "f:routing-curve": k(s(line(3, 20, 3, 13, 12, 13, 12, 5, 21, 5), "$R", 2.2) + dot(3, 13, 1.8, "$O") + dot(12, 13, 1.8, "$O") + dot(12, 5, 1.8, "$O") + pt(3, 20) + pt(21, 5)),
  "f:offset-curve": k(s("M2.5 20C7 11 11 19 15 13S19.5 6 21.5 8.5") + s("M2.5 14C7 5 11 13 15 7S19.5 0.5 21.5 3", "$R", 2.2) + arr(9, 15.3, 9, 10.2, "$O", 1.4, 2.8)),
  "f:iso-curve": k(sheet() + s("M10.5 3.3C9.5 7 9.5 12 7.5 15.2M15.5 6.3C14.5 10 14 14 12 18", "$B", 1) + s("M5.5 9.5C9.5 7.5 13.5 13.5 18.5 13", "$R", 2.4)),
  "f:edit-curve": k(dash(line(3, 20, 6, 5, 16, 6, 21, 19), "$M", 1.2, "1.8 1.4") + s("M3 20C5 11 8 7.5 11 7.8S18 12 21 19") + rect(1.5, 18.5, 3, 3, "$B") + rect(4.5, 3.5, 3, 3, "$B") + rect(19.5, 17.5, 3, 3, "$B") + ring(16, 6, 2.6, "$W", 1.2, "$R")),
  "f:trim-curve": k(s("M3 19C6 7 11 6 13.5 10") + dash("M13.5 10C16 14 19 17 21.5 13", "$R", 2.2, "2.5 1.8") + ring(13.5, 10, 2.6, "$W", 1.2, "$B") + s("M17.5 18.5l4 4M21.5 18.5l-4 4", "$R", 1.6)),
};
