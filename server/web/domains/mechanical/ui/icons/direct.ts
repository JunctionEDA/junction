// direct.ts — direct editing: the block of a solid with the face it acts on in red.
import { k, s, f, dot, poly, dash, arr, box, type CadKIcon } from "./_kit";

export const ICONS: Record<string, CadKIcon> = {
  "f:delete-face": k(box(12, 21, 0, 0, 0, 8, 8, 7, "$F") + dash(poly(12, 14, 20, 10, 12, 6, 4, 10), "$R", 1.8, "2.4 1.6")),
  "f:move-face": k(dash(poly(15, 19.5, 23, 15.5, 23, 8.5, 15, 12.5), "$L", 1.2, "1.8 1.4") + box(12, 21, 0, 0, 0, 8, 8, 7, "$T", "$U", "$R") + arr(16, 15.5, 22.5, 18.75, "$O", 2, 3.6, true)),
  "f:replace-face": k(box(12, 21, 0, 0, 0, 8, 8, 6, "$F") + f("M4 11C7 8 9 11 12 7L20 11C17 15 15 12 12 15Z", "$R")),
  "f:split-face": k(box(12, 21, 0, 0, 0, 8, 8, 7) + f(poly(8, 8, 12, 6, 20, 10, 16, 12), "$A") + s("M7.5 8.3Q11 11.5 16.5 11.8", "$W", 3.4) + s("M7.5 8.3Q11 11.5 16.5 11.8", "$R", 2)),
  "f:modify-fillet": k(f("M4 20V4H10A10 10 0 0 1 20 14V20Z", "$B") + s("M10 4A10 10 0 0 1 20 14", "$O", 2) + arr(10, 14, 16.3, 7.7, "$R", 2, 3.6, true) + dot(10, 14, 1.8, "$R")),
};
