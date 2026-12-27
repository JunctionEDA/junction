// sheetmetal.ts — sheet metal: a thin plate with a flange bent up at its back, drawn as isometric slabs; the
// part a tool makes or acts on in red.  The flat pattern is the part unfolded, its bend lines dashed.
import { k, s, f, fe, dot, ell, poly, line, dash, box, iso, at, rect, rectO, badge, okBadge, type CadKIcon } from "./_kit";

const O = [12, 20] as const;
const P = (a: number, b: number, z: number) => iso(O[0], O[1], a, b, z);
const plate = (t = "$T", l = "$U", r = "$V") => box(O[0], O[1], 0, 0, 0, 10, 10, 1.5, t, l, r);
const flange = (t = "$T", l = "$U", r = "$V", h = 8) => box(O[0], O[1], 0, 8.5, 1.5, 10, 1.5, h, t, l, r);
const sideFlange = (t = "$T", l = "$U", r = "$V") => box(O[0], O[1], 8.5, 0, 1.5, 1.5, 8.5, 8, t, l, r);
const model = () => plate() + flange();
const R3 = ["$R", "$R", "$R"] as const;

export const ICONS: Record<string, CadKIcon> = {
  "f:sm-model": k(model()),
  "f:sm-flange": k(plate() + flange(...R3) + s(line(...P(0, 8.5, 9.5), ...P(10, 8.5, 9.5)) + line(...P(0, 8.5, 1.5), ...P(0, 8.5, 9.5)), "$W", 0.8)),
  "f:sm-bend": k(model() + s(line(...P(0, 8.3, 1.6), ...P(10, 8.3, 1.6)), "$R", 2.6)),
  "f:sm-hem": k(plate() + s(line(...P(-0.3, 0, 0.2), ...P(10, 0, 0.2)) + `M${P(-0.3, 0, 0.2).join(" ")}`, "$R", 2.8) + f(poly(...P(-0.5, -1, -0.6), ...P(-0.5, 1.6, -0.6), ...P(-0.5, 1.6, 1.8), ...P(-0.5, -1, 1.8)), "$R")),
  "f:sm-tab": k(plate() + flange() + box(O[0], O[1], 3, -5, 0, 4, 5, 1.5, ...R3)),
  "f:sm-corner": k(plate() + flange() + sideFlange() + s(line(...P(8.5, 8.5, 2), ...P(8.5, 8.5, 9.5)), "$R", 2.4)),
  "f:sm-corner-break": k(plate() + f(`M${P(0, 0, 1.5).join(" ")}L${P(4, 0, 1.5).join(" ")}Q${P(0, 0, 1.5).join(" ")} ${P(0, 4, 1.5).join(" ")}Z`, "$F") + s(`M${P(4, 0, 1.5).join(" ")}Q${P(0, 0, 1.5).join(" ")} ${P(0, 4, 1.5).join(" ")}`, "$R", 2.2)),
  "f:sm-bend-relief": k(model() + f(poly(...P(7.5, 7.5, 1.6), ...P(10, 7.5, 1.6), ...P(10, 10, 1.6), ...P(7.5, 10, 1.6)), "$W") + s(poly(...P(7.5, 7.5, 1.6), ...P(10, 7.5, 1.6), ...P(10, 10, 4), ...P(7.5, 10, 4)), "$R", 1.6)),
  "f:sm-joint": k(plate() + box(O[0], O[1], 0, 9.3, 1.5, 10, 1.5, 8) + s(line(...P(0, 9, 1.6), ...P(10, 9, 1.6)), "$R", 2) + dash(line(...P(0, 9, 4), ...P(10, 9, 4)), "$R", 1, "1.5 1.2")),
  "f:sm-modify-joint": k(plate() + box(O[0], O[1], 0, 9.3, 1.5, 10, 1.5, 8) + s(line(...P(0, 9, 1.6), ...P(10, 9, 1.6)), "$R", 2) + badge("edit", "$R", 18.5, 18.5, 4.2)),
  "f:sm-rip": k(plate() + flange() + sideFlange() + s(line(...P(8.6, 8.6, 1.5), ...P(9.3, 9.3, 3.5), ...P(8.6, 8.6, 5.5), ...P(9.3, 9.3, 7.5), ...P(8.6, 8.6, 9.5)), "$R", 1.8)),
  "f:sm-form": k(plate() + ell(...P(5, 5, 1.5), 4.4, 2.2, "$V") + ell(P(5, 5, 1.5)[0], P(5, 5, 1.5)[1] - 1.2, 3.2, 1.6, "$R")),
  "f:sm-finish": k(model() + okBadge(18, 18, 5)),
  "f:sm-jog": k(box(O[0], O[1], 0, 5.5, 4.5, 10, 5, 1.5) + box(O[0], O[1], 0, 4, 0, 10, 1.5, 6, ...R3) + box(O[0], O[1], 0, -1, 0, 10, 5, 1.5)),
  "f:sm-table": k(at(-1.5, 8, 0.62, model()) + rect(11, 2, 11.5, 3.5, "$B") + rectO(11, 2, 11.5, 11, "$O", 1.2, "none") + s("M11 9H22.5M16.75 5.5V13", "$O", 1) + rect(16.75, 9, 5.75, 4, "$R") + rectO(11, 2, 11.5, 11, "$O", 1.2, "none")),
  "sm-flat-view": k(fe("M8 3H16V8H21V16H16V21H8V16H3V8H8Z", "$B") + s("M8 8H16M8 16H16M8 8V16M16 8V16", "$W", 1.2, ' stroke-dasharray="1.8 1.4"') + dot(12, 12, 1.5, "$W")),
};
