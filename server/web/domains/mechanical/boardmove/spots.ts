// spots.ts — the points of a part it can be placed by: the middle of its outline, its anchor (what the board
// editor's own numbers are for), and each of its pads and holes.  The dialog lists them, the assistant names one.
import { localPads, type BoardItem, type Pt } from "../../pcb/exports/board-geometry";
import { boardToolsReady, partMiddle } from "../../pcb/exports/board-move";

export interface SpotChoice { value: string; label: string; /** in the footprint's frame as it stands on the board */ at: Pt }

export function spotsOf(item: BoardItem): SpotChoice[] {
  const out: SpotChoice[] = [{ value: "middle", label: "Its middle", at: boardToolsReady() ? partMiddle(item) : [0, 0] }, { value: "anchor", label: "Its anchor", at: [0, 0] }];
  const seen = new Map<string, number>();
  localPads(item.node).forEach((p, n) => {
    const name = p.num ? `Pad ${p.num}` : p.drill ? "Hole" : "Pad", k = (seen.get(name) || 0) + 1;
    seen.set(name, k);
    out.push({ value: `pad:${n}`, label: k > 1 ? `${name} (${k})` : name, at: [p.x, p.y] });
  });
  return out;
}

/** The point a word names: "middle", "anchor", "pad 3", "3", "pad 3 (2)", "hole"; null when the part has no such point. */
export function spotNamed(item: BoardItem, word: string): SpotChoice | null {
  const w = word.trim().toLowerCase(), all = spotsOf(item);
  return all.find((s) => s.value === w || s.label.toLowerCase() === w) || all.find((s) => s.value.startsWith("pad:") && s.label.toLowerCase() === `pad ${w}`) || null;
}
