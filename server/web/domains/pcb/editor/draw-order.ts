// draw-order.ts — Edit > Draw Order (Junction): Bring to Front, Bring Forward, Send Backward, Send to Back for
// the selected board items, Figma's keys (Ctrl+Shift+] / Ctrl+] / Ctrl+[ / Ctrl+Shift+[).  canvas/draw-order.ts
// works out the ranks; they are written to the project file (board.junction_draw_order), which every collaborator
// receives, and the Appearance code hands them to the renderer.
import { E } from "./state";
import { selectionIds } from "./gestures";
import { applyAppearance, publishAppearance, saveProjectEdits } from "./panels/appearance";
import { canWriteProject } from "./projectfile";
import { requestRender, isSch } from "./view";
import { toast } from "./util";
import { comboOf, typingTarget } from "./hotkeys";
import { moveDrawOrder, pruneRanks, ranksFromProject, type DrawOrderMove } from "../canvas/draw-order";

const LABEL: Record<DrawOrderMove, string> = { front: "Bring to Front", forward: "Bring Forward", backward: "Send Backward", back: "Send to Back" };
/** Move the selection in the draw order; false when there is nothing to move. */
export function moveSelectionInDrawOrder(how: DrawOrderMove): boolean {
  const doc = E.kdoc as KDoc | null;
  if (!doc || isSch() || doc.type !== "pcb") { toast("Draw order is for board items"); return false; }
  const ids = selectionIds().filter((id) => { const it = doc.items.get(id); return !!it && it.kind !== "footprint"; });
  if (!ids.length) { toast("Select lines, shapes, text, images or tracks first"); return false; }
  if (!canWriteProject()) { toast(E.viewOnly ? "View-only access" : "Sign in to change the draw order"); return false; }
  let cur: Record<string, number> = {}; try { cur = ranksFromProject(E.proSettings ? JSON.parse(E.proSettings as string) : null); } catch { cur = {}; }
  const next = pruneRanks(moveDrawOrder(doc.items.values() as Iterable<never>, cur, ids, how), (id) => doc.items.has(id));
  if (JSON.stringify(next) === JSON.stringify(cur)) { toast(how === "front" || how === "forward" ? "Already in front" : "Already at the back", 1500); return false; }
  void saveProjectEdits([{ path: ["board", "junction_draw_order"], value: next as never }]).then((ok) => {
    if (!ok) { toast("Could not save the draw order to the project file"); return; }
    applyAppearance(); publishAppearance(); requestRender();
  });
  return true;
}
export const drawOrderHandlers = {
  bringToFront: () => moveSelectionInDrawOrder("front"), bringForward: () => moveSelectionInDrawOrder("forward"),
  sendBackward: () => moveSelectionInDrawOrder("backward"), sendToBack: () => moveSelectionInDrawOrder("back"),
};
export { LABEL as DRAW_ORDER_LABELS };
const KEYS: Record<string, DrawOrderMove> = { "Ctrl+Shift+]": "front", "Ctrl+]": "forward", "Ctrl+[": "backward", "Ctrl+Shift+[": "back", "Ctrl+}": "front", "Ctrl+{": "back" };
if (typeof window !== "undefined") window.addEventListener("keydown", (ev) => {
  if (!E.kdoc || isSch() || typingTarget(ev)) return;
  const how = KEYS[comboOf(ev)]; if (!how) return;
  ev.preventDefault(); ev.stopImmediatePropagation(); moveSelectionInDrawOrder(how);
}, true);
