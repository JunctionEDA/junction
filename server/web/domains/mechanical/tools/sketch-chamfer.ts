// The sketch Chamfer tool: cut a corner where two curves meet with a straight line, held by a distance dimension each way.
import { defineTool } from "../core/tool";
import { runChamfer } from "../sketch/chamfer";

export default defineTool({
  id: "sketch-chamfer", title: "Sketch chamfer", hint: "Click a corner to cut it straight, as far back on both sides. Type the distance to change it.", group: "sketch", order: 101, keep: 60, menu: "Chamfer",
  icon: '<path d="M4 3v10l7 7h10"/><path class="d t" d="M4 13v7h7"/><circle class="s" cx="4" cy="13" r="2"/><circle class="s" cx="11" cy="20" r="2"/>',
  active: (studio) => studio.getState().sketch?.tool === "sketch-chamfer",
  run: (studio) => runChamfer(studio, "sketch-chamfer"),
});
