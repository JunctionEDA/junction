// misc.ts — editing (undo, redo, delete) and the chrome's small glyphs: accept / cancel (KiCad's checked_ok and
// cancel), search, the feature list's and parts list's marks, the timeline's transport.
import { k, s, f, fo, dot, ring, poly, rect, arcArrow, badge, box, BLOCK, PLANE, type CadKIcon } from "./_kit";
import { EYE, EYE_OFF, LENS, CLOCK, cubeView } from "./view";
import { SHEET } from "./surface";

export const UNDO = arcArrow(12.5, 13, 7.5, 60, -195, "$O", 2.4, 6.4);
export const REDO = arcArrow(11.5, 13, 7.5, 120, 375, "$O", 2.4, 6.4);
/** KiCad's trash, drawn */
export const TRASH = f("M8.5 2.5H15.5V4.5H21V7H3V4.5H8.5Z", "$O") + f("M4.5 8.5H19.5L18 21.5H6Z", "$O") + s("M9 11.5V18.5M12 11.5V18.5M15 11.5V18.5", "$W", 1.6);
/** KiCad's folder, drawn */
const FOLDER = f("M2 4.5H9.5L11.5 6.5H22V20H2Z", "$O");

export const ICONS: Record<string, CadKIcon> = {
  "undo": k(UNDO),
  "redo": k(REDO),
  "delete": k(TRASH),
  "ui:accept": k(dot(12, 12, 10, "$B") + s("M6.5 12.5L10.5 16.5L17.5 8", "$K", 2.6)),
  "ui:cancel": k(`<rect x="2" y="2" width="20" height="20" rx="3" fill="$R"/>` + s("M7 7L17 17M17 7L7 17", "$K", 2.6)),
  "ui:search": k(LENS),
  "ui:again": k(arcArrow(12, 12, 8, 120, 400, "$R", 2.4, 5)),
  "ui:next": k(s("M3 12H17", "$O", 2.4) + f(poly(21.5, 12, 14, 5.5, 14, 18.5), "$O")),
  "ui:eye": k(EYE),
  "ui:eye-off": k(EYE_OFF),
  "ui:folder": k(FOLDER),
  "ui:folder-add": k(FOLDER + badge("plus", "$R", 17.5, 17.5, 5)),
  "ui:filter": k(fo("M2.5 3.5H21.5L14 12.5V19L10 21V12.5Z", "$O", "$O", 1.5)),
  "ui:pause": k(rect(6, 4, 4, 16, "$O") + rect(14, 4, 4, 16, "$O")),
  "ui:rollback": k(CLOCK + s("M1.5 22.5H22.5", "$R", 2.4)),
  "ui:error": k(badge("bang", "$R", 12, 12, 9.5)),
  "ui:condition": k(fo(poly(12, 2, 22, 12, 12, 22, 2, 12), "$F", "$O", 2) + s("M9.5 9.5C9.5 6.5 14.5 6.5 14.5 9.5C14.5 11.5 12 11.5 12 14", "$B", 2) + dot(12, 17, 1.3, "$B")),
  "ui:up": k(s("M12 21V6", "$O", 2.4) + f(poly(12, 2, 19, 10, 5, 10), "$O")),
  "ui:down": k(s("M12 3V18", "$O", 2.4) + f(poly(12, 22, 19, 14, 5, 14), "$O")),
  "ui:plane": k(PLANE()),
  "ui:origin": k(s("M12 2V8M12 16V22M2 12H8M16 12H22", "$O", 2) + ring(12, 12, 3.4, "$O", 2, "$W") + dot(12, 12, 1.5, "$R")),
  "ui:part": k(BLOCK()),
  "ui:surface": k(fo(SHEET, "$A", "$B", 1.5)),
  "ui:curve": k(s("M3 19C6 4 11 4 12 12S18 20 21 5", "$O", 2) + dot(3, 19, 2.1, "$B") + dot(21, 5, 2.1, "$B")),
  "ui:composite": k(box(8.5, 20, 0, 0, 0, 5, 5, 5) + box(15.5, 16.5, 0, 0, 0, 4.5, 4.5, 5, "$C", "$D", "$E") + s("M2 9V4H7M17 4H22V9", "$O", 1.5)),
  "ui:view-cube": k(cubeView("front", "top")),
  "ui:to-start": k(rect(4, 5, 2.6, 14, "$O") + f(poly(20, 5, 20, 19, 8, 12), "$O")),
  "ui:to-end": k(rect(17.4, 5, 2.6, 14, "$O") + f(poly(4, 5, 4, 19, 16, 12), "$O")),
  "ui:back": k(f(poly(17, 5, 17, 19, 6, 12), "$O")),
  "ui:forward": k(f(poly(7, 5, 7, 19, 18, 12), "$O")),
};
