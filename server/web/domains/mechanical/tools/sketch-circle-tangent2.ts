// The 2-tangent circle sketch tool: a circle that touches two curves of the sketch, as large as the pointer or a typed radius says.
import { defineTool } from "../core/tool";
import { startDrawTool } from "../sketch/draw";
import { tangentCircle } from "../sketch/curve-shapes";

export default defineTool({
  id: "sketch-circle-tangent2", title: "2-tangent circle", hint: "Click two lines, circles or arcs, then set the size: move the pointer or type a radius.", group: "sketch", order: 33, keep: 98, menu: "Circle",
  icon: '<path class="t" d="M21.5 20.5H2.5l10-17.3"/><circle class="f" cx="12.9" cy="14.5" r="6"/><circle cx="12.9" cy="14.5" r="6"/><circle class="s" cx="12.9" cy="20.5" r="1.7"/><circle class="s" cx="7.7" cy="11.5" r="1.7"/>',
  active: (studio) => studio.getState().sketch?.tool === "sketch-circle-tangent2",
  run: (studio) => startDrawTool(studio, tangentCircle(2)),
});
