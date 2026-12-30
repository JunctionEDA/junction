// Move board part: a part of a board that is shown in the part studio, moved from here; the board follows
// (boardmove/).  With a part of the board selected it starts with that one, else it asks for one.
import { boardLinkOf } from "../board/link";
import { MOVE_ICON } from "../boardmove/MovePane";
import { moveOf, startMove } from "../boardmove/studio";
import { defineTool } from "../core/tool";

export default defineTool({
  id: "board-move", title: "Move board part", hint: "Move, turn or flip a part of the board from the model: drag it, or line it up with a hole, an edge or a face. The board follows.",
  icon: MOVE_ICON,
  group: "feature", section: "board", order: 19, keep: 60,
  disabled: (studio) => { const s = studio.getState(); return s.past ? "This is an earlier version" : s.sketch ? "Finish the sketch first" : boardLinkOf(studio)?.movable().length ? null : "No board is shown here: add one with Board"; },
  active: (studio) => !!moveOf(studio),
  run: (studio) => { const m = moveOf(studio); if (m) m.close(); else startMove(studio); },
});
