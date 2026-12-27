// The Quadrant sketch tool: a point on a circle or arc, level with its centre or straight above or below it.
import { defineTool } from "../core/tool";
import { NEEDS, runConstraintTool } from "../sketch/constrain";

export default defineTool({
  id: "sketch-quadrant", title: "Quadrant", hint: NEEDS.quadrant, group: "sketch", order: 253, keep: 30,
  icon: '<circle class="f" cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="8"/><path class="d t" d="M12 2v20M2 12h20"/><circle class="s" cx="20" cy="12" r="2"/>',
  active: (studio) => studio.getState().sketch?.tool === "sketch-quadrant",
  run: (studio) => runConstraintTool(studio, "quadrant", "sketch-quadrant"),
});
