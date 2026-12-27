// pattern.ts — Linear, Circular and Curve pattern and Mirror, as KiCad's array: the original in blue, the copies
// in grey; Mirror as KiCad's mirror_h, the original grey and the mirror image blue about a red axis.
import { k, s, f, dot, rect, poly, dash, box, arcArrow, type CadKIcon } from "./_kit";

const G = ["$C", "$D", "$E"] as const;

export const ICONS: Record<string, CadKIcon> = {
  "f:linear-pattern": k(box(19, 15, 0, 0, 0, 4.5, 4.5, 4.5, ...G) + box(12, 18.5, 0, 0, 0, 4.5, 4.5, 4.5, ...G) + box(5, 22, 0, 0, 0, 4.5, 4.5, 4.5) + dash("M2 9.5L13 4", "$R", 1.5, "2 1.4") + f(poly(13.8, 3.6, 10.4, 3.4, 11.6, 5.9), "$R")),
  "f:circular-pattern": k(
    rect(9.75, 1.5, 4.5, 4.5, "$B") + [60, 120, 180, 240, 300].map((a) => { const r = (a - 90) * Math.PI / 180, x = 12 + 8.25 * Math.cos(r), y = 12 + 8.25 * Math.sin(r); return rect(x - 2.25, y - 2.25, 4.5, 4.5, "$E"); }).join("") +
    arcArrow(12, 12, 4.2, -60, 200, "$R", 1.6, 3) + dot(12, 12, 1.4, "$O")),
  "f:curve-pattern": k(dash("M3 21C3 9 21 15 21 3", "$O", 1.2, "1.8 1.6") + rect(1, 17, 5, 5, "$B") + rect(5.5, 10.8, 4.5, 4.5, "$E") + rect(13.5, 9, 4.5, 4.5, "$E") + rect(18.5, 1.5, 4.5, 4.5, "$E")),
  "f:mirror": k(f(poly(2.5, 20, 2.5, 5, 7, 5, 7, 15.5, 10.5, 15.5, 10.5, 20), "$M") + f(poly(21.5, 20, 21.5, 5, 17, 5, 17, 15.5, 13.5, 15.5, 13.5, 20), "$B") +
    s("M12 1.5V22.5", "$R", 1.6, ' stroke-dasharray="3.5 1.5 1 1.5"')),
};
