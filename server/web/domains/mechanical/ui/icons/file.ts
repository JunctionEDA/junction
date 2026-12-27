// file.ts — import, export, history, backup, the custom-feature scripts, parameters and variables.  Import and
// export are KiCad's import3d / export_step: the thing with a red disc and a white arrow.
import { k, s, f, fo, dot, poly, line, rect, rectO, box, badge, arr, at, BLOCK, GREY, type CadKIcon } from "./_kit";
import { CLOCK, SLIDERS } from "./view";
import { arcArrow } from "./_kit";

/** a page with its corner folded (KiCad's new_generic) */
export const PAGE = fo("M4 1.5H14L20 7.5V22.5H4Z", "$F", "$O", 2) + fo("M14 1.5V7.5H20", "none", "$O", 1.5);
/** a page of code: braces */
export const CODE_PAGE = PAGE + s("M10 10.5C8.5 10.5 9 13.5 7.5 14C9 14.5 8.5 17.5 10 17.5M14 10.5C15.5 10.5 15 13.5 16.5 14C15 14.5 15.5 17.5 14 17.5", "$B", 1.8);
/** a low-poly mesh: a faceted blob of triangles, its facets in the three solid shades, white edges between */
export function mesh(): string {
  const c = [10.5, 10.5], v = [[10.5, 1.5], [18.5, 5.5], [19, 13.5], [12, 19.5], [3.5, 16], [2.5, 7]];
  const shade = ["$T", "$T", "$V", "$V", "$U", "$U"];
  let g = "";
  for (let i = 0; i < 6; i++) { const a = v[i], b = v[(i + 1) % 6]; g += f(poly(c[0], c[1], a[0], a[1], b[0], b[1]), shade[i]); }
  const m = v.map((p) => [(p[0] + c[0]) / 2, (p[1] + c[1]) / 2]);
  let e = "";
  for (let i = 0; i < 6; i++) { const j = (i + 1) % 6; e += line(c[0], c[1], v[i][0], v[i][1]) + line(m[i][0], m[i][1], m[j][0], m[j][1]); }
  return g + s(e, "$W", 1);
}

/** KiCad's floppy (save), drawn */
export const FLOPPY = f("M2.5 2.5H18L21.5 6V21.5H2.5Z", "$O") + rect(6, 2.5, 10, 6, "$W") + rect(12.5, 3.5, 2, 4, "$O") + rect(5.5, 12.5, 13, 9, "$W");

export const ICONS: Record<string, CadKIcon> = {
  "export": k(at(-1, -1, 0.95, BLOCK()) + badge("up")),
  "export-all": k(box(7, 12, 0, 0, 0, 4, 4, 4) + box(15, 9, 0, 0, 0, 4, 4, 4) + box(8, 22, 0, 0, 0, 4, 4, 4) + badge("up")),
  "import": k(PAGE + box(12, 18, 0, 0, 0, 4, 4, 4) + badge("down")),
  "f:import-mesh": k(mesh() + badge("down")),
  "f:derived": k(rectO(1.5, 1.5, 11, 10, "$L", 1.5, "$F", 1.5) + box(7, 10.5, 0, 0, 0, 4, 4, 4, ...GREY) + box(16.5, 22, 0, 0, 0, 5.5, 5.5, 5.5) +
    s("M13.5 5.5C17.5 5.5 18.5 7.5 18.5 10", "$R", 2) + f(poly(15.5, 9.5, 21.5, 9.5, 18.5, 13.5), "$R")),
  "f:import": k(BLOCK() + arr(12, 0.5, 12, 9.5, "$R", 2.2, 4, true)),
  "history": k(CLOCK + arcArrow(12, 12, 8.5, -40, -175, "$R", 2.4, 4.4)),
  "project-backup": k(fo("M2.5 7H21.5V21.5H2.5Z", "$P", "$O", 2) + f("M1.5 3H22.5V7H1.5Z", "$O") + rect(9, 10, 6, 2.2, "$O", 1) + badge("up", "$R", 17.5, 17.5, 5)),
  "save-copy": k(FLOPPY + badge("plus")),
  "script-new": k(CODE_PAGE + badge("plus")),
  "script-library": k(rect(3, 4, 4, 15, "$B") + rect(8, 6, 4, 13, "$A") + f(poly(13, 7.6, 16.6, 6.2, 21.4, 18.3, 17.8, 19.7), "$G") + s("M1.5 20.5H22.5", "$O", 2) + s("M4 7H6M9 9H11", "$W", 1.2)),
  "f:script": k(CODE_PAGE + dot(18.5, 19, 3.2, "$R") + dot(18.5, 19, 1.2, "$W")),
  "parameters": k(SLIDERS),
  "variable": k(s("M3 8L10 16M10 8L3 16", "$R", 2.4) + s("M13.5 10H21M13.5 14H21", "$O", 2.2)),
};
