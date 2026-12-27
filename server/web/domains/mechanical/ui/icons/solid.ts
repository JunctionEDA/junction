// solid.ts — the features that make a solid from a sketch: Extrude, Revolve, Sweep, Loft, Thicken, Enclose, and
// Press/Pull.  The solid is an isometric blue block (light top, mid left, dark right face); the red arrow is the
// motion that makes it; a "remove" result is the same picture with KiCad's red minus disc.
import { k, s, f, fo, dot, ell, poly, line, dash, arr, arr2, arcArrow, box, badge, type CadKIcon } from "./_kit";

const extrude = box(12, 22, 0, 0, 0, 8, 8, 5) + arr(12, 13, 12, 1.5, "$R", 2, 4.2, true);
const revolve =
  f("M9.5 2H15V6H21V15.5H9.5Z", "$B") +
  s("M8 1V23", "$O", 1.5, ' stroke-dasharray="4 1.5 1 1.5"') +
  arcArrow(8, 19, 6.5, 150, 440, "$R", 2.2, 4.4, 2.8);
const sweepPath = "M4.5 19.5C4.5 11 13 15 18.5 6";
const sweep =
  dash(sweepPath, "$O", 1, "1.6 1.6") + s(sweepPath, "$V", 6.5) + s("M5.4 16.5C6.5 12.2 12.5 14.2 16.8 7.4", "$T", 2) +
  ell(18.5, 6, 3.6, 2, "$T", "$V", 1, -35) + ell(4.5, 19.5, 3.5, 1.8, "none", "$R", 2);
const loft =
  f(poly(2, 16, 12, 21, 12, 8.4, 8, 6), "$U") + f(poly(12, 21, 22, 16, 16, 6, 12, 8.4), "$V") +
  ell(12, 6, 4, 2, "$T", "$R", 2) + s(line(2, 16, 12, 21, 22, 16), "$O", 1.5) + dash(line(2, 16, 12, 11, 22, 16), "$O", 1, "1.5 1.5");

export const ICONS: Record<string, CadKIcon> = {
  "f:extrude": k(extrude),
  "f:extrude:remove": k(box(12, 22, 0, 0, 0, 8, 8, 5, "$C", "$D", "$E") + fo(poly(12, 15.5, 16, 13.5, 12, 11.5, 8, 13.5), "$V", "$R", 1.2) + arr(12, 1.5, 12, 11.5, "$R", 2, 4, true) + badge("minus", "$R", 19, 19.5, 4)),
  "f:revolve": k(revolve),
  "f:revolve:remove": k(revolve + badge("minus", "$R", 19, 19, 4.2)),
  "f:sweep": k(sweep),
  "f:sweep:remove": k(sweep + badge("minus", "$R", 19, 19, 4.2)),
  "f:loft": k(loft),
  "f:loft:remove": k(loft + badge("minus", "$R", 19.5, 19.5, 4)),
  "f:thicken": k(
    f("M3 9C8 4 14 12 21 7V12C14 17 8 9 3 14Z", "$U") + f("M3 9C8 4 14 12 21 7L19 5.5C13 10 8 2.5 1.5 7.5Z", "$T") +
    arr(12, 6.5, 12, 1.2, "$R", 1.8, 3.4, true) + arr(12, 14, 12, 21.5, "$R", 1.8, 3.4, true)),
  "f:enclose": k(f("M3 6C9 2 15 10 21 6V18C15 14 9 22 3 18Z", "$A") + s("M3 6C9 2 15 10 21 6") + s("M3 18C9 22 15 14 21 18") + dash("M3 6V18M21 6V18", "$O", 1.5, "2 1.6") + dot(12, 12, 2.2, "$R")),
  "press-pull": k(box(12, 22, 0, 0, 0, 8, 8, 6, "$R", "$U", "$V") + arr2(21, 2, 21, 13, "$R", 2, 3.4, true)),
};
