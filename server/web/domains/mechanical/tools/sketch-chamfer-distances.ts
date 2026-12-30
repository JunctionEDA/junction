// The Two-distance chamfer sketch tool: cut a corner with a distance of its own along each side.
import { defineTool } from "../core/tool";
import { runChamfer } from "../sketch/chamfer";

export default defineTool({
  id: "sketch-chamfer-distances", title: "Two-distance chamfer", hint: "Click a corner to cut it straight, with a distance of its own along each side. Type them, Tab between them; X swaps the sides.", group: "sketch", order: 102, keep: 60, menu: "Chamfer",
  icon: '<path d="M4 3v11l12 6h5"/><path class="d t" d="M4 14v6h12"/><circle class="s" cx="4" cy="14" r="2"/><circle class="s" cx="16" cy="20" r="2"/>',
  active: (studio) => studio.getState().sketch?.tool === "sketch-chamfer-distances",
  run: (studio) => runChamfer(studio, "sketch-chamfer-distances", "distances"),
});
