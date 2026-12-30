// The 2-point circle sketch tool: a circle on two points that are the ends of its diameter.
import { defineTool } from "../core/tool";
import { startDrawTool } from "../sketch/draw";
import { circle2 } from "../sketch/curve-shapes";

export default defineTool({
  id: "sketch-circle-2point", title: "2-point circle", hint: "Click the two ends of a diameter. Type the diameter while drawing.", group: "sketch", order: 31, keep: 98, menu: "Circle",
  icon: '<circle class="f" cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="8.5"/><path class="d t" d="M6 18L18 6"/><circle class="s" cx="6" cy="18" r="2.2"/><circle class="s" cx="18" cy="6" r="2.2"/>',
  active: (studio) => studio.getState().sketch?.tool === "sketch-circle-2point",
  run: (studio) => startDrawTool(studio, circle2),
});
