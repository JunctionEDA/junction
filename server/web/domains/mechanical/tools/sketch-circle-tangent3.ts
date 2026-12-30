// The 3-tangent circle sketch tool: the circle that touches three curves of the sketch, each where it was clicked.
import { defineTool } from "../core/tool";
import { startDrawTool } from "../sketch/draw";
import { tangentCircle } from "../sketch/curve-shapes";

export default defineTool({
  id: "sketch-circle-tangent3", title: "3-tangent circle", hint: "Click three lines, circles or arcs: the circle touches all of them, near where you click. X shows the next one that fits.", group: "sketch", order: 34, keep: 98, menu: "Circle",
  icon: '<path class="t" d="M12 2.5l10 18H2z"/><circle class="f" cx="12" cy="14.6" r="5.9"/><circle cx="12" cy="14.6" r="5.9"/><circle class="s" cx="12" cy="20.5" r="1.7"/><circle class="s" cx="17.1" cy="11.8" r="1.7"/><circle class="s" cx="6.9" cy="11.8" r="1.7"/>',
  active: (studio) => studio.getState().sketch?.tool === "sketch-circle-tangent3",
  run: (studio) => startDrawTool(studio, tangentCircle(3)),
});
