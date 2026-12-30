// The Distance and angle chamfer sketch tool: cut a corner a distance back along one side, at an angle to it.
import { defineTool } from "../core/tool";
import { runChamfer } from "../sketch/chamfer";

export default defineTool({
  id: "sketch-chamfer-angle", title: "Distance and angle chamfer", hint: "Click a corner to cut it straight, a distance back along one side and at an angle to it. Type them, Tab between them; X swaps the sides.", group: "sketch", order: 103, keep: 60, menu: "Chamfer",
  icon: '<path d="M4 3v7l11 10h6"/><path class="d t" d="M4 10v10h11"/><path class="t" d="M4 16a6 6 0 0 0 4.4-2"/><circle class="s" cx="4" cy="10" r="2"/>',
  active: (studio) => studio.getState().sketch?.tool === "sketch-chamfer-angle",
  run: (studio) => runChamfer(studio, "sketch-chamfer-angle", "angle"),
});
