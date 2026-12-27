// board.ts — the circuit board in the model: KiCad's own PCB greens and gold pads, an isometric slab; the
// opening, the posts and the case around it in KiCad's red and blue.
import { k, s, f, fo, poly, at, box, cyl, iso, flat, rect, rectO, arr2, fe, type CadKIcon } from "./_kit";
import { hollow } from "./modify";

const P = (a: number, b: number, z: number, oy = 20) => iso(12, oy, a, b, z);
/** the board: a green slab with gold pads and a chip */
export function board(z = 0, oy = 20, w = 10): string {
  const pad = (a: number, b: number) => f(poly(...flat(12, oy, a, b, 1.4, 1.4, z + 1.6)), "$G");
  return box(12, oy, 0, 0, z, w, w, 1.6, "$N", "$Q", "$Q") + pad(1, 1) + pad(1, w - 2.4) + pad(w - 2.4, 1) + pad(w - 2.4, w - 2.4) +
    box(12, oy, w / 2 - 2, w / 2 - 2, z + 1.6, 4, 4, 1.4, "$O", "$M", "$M");
}

export const ICONS: Record<string, CadKIcon> = {
  "f:board-reference": k(board()),
  "f:board-cutout": k(box(12, 20, 0, 0, 0, 10, 10, 1.6, "$N", "$Q", "$Q") + fo(poly(...flat(12, 20, 3, 3, 4.5, 4.5, 1.6)), "$W", "$R", 1.8) + f(poly(...P(3, 3, 1.6), ...P(7.5, 3, 1.6), ...P(7.5, 3, 0.4), ...P(3, 3, 0.4)), "$Q")),
  "f:board-standoffs": k(cyl(...P(8.5, 8.5, 0, 21), 1.5, 7) + cyl(...P(1.5, 8.5, 0, 21), 1.5, 7) + cyl(...P(8.5, 1.5, 0, 21), 1.5, 7) + cyl(...P(1.5, 1.5, 0, 21), 1.5, 7) + box(12, 21, 0, 0, 7, 10, 10, 1.6, "$N", "$Q", "$Q")),
  "f:board-enclosure": k(at(0, 3, 1, hollow()) + board(0, 10.5, 7) + s("M3 5.5V11M21 5.5V11", "$R", 1.4, ' stroke-dasharray="1.6 1.2"')),
  "f:board-fit": k(board(0, 16.5) + arr2(13, 21.5, 22.5, 16.75, "$R", 1.8, 3.4) + arr2(11, 21.5, 1.5, 16.75, "$R", 1.8, 3.4)),
  "f:board-openings": k(fe("M2 3H22V21H2ZM6.5 7.5V16.5H17.5V7.5Z", "$B") + rect(6.5, 13.5, 11, 3, "$N") + rect(8.5, 9.5, 7, 4, "$D") + rect(10, 11, 4, 1.2, "$O") + rectO(6.5, 7.5, 11, 9, "$R", 1.6)),
};
