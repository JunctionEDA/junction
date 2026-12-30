// The Centre arc slot sketch tool: a slot bent about a centre, from a start to an end, then its width.
import { defineTool } from "../core/tool";
import { startDrawTool } from "../sketch/draw";
import { slotArcCenter } from "../sketch/shapes";

export default defineTool({
  id: "sketch-slot-arc-center", title: "Centre arc slot", hint: "Click the centre the slot bends about, its start, its end, then set the width.", group: "sketch", order: 52, keep: 72, menu: "Slot",
  icon: '<path class="f" d="M1.6 11.3A13.6 13.6 0 0 1 22.4 11.3 2.6 2.6 0 0 1 18.4 14.6 8.4 8.4 0 0 0 5.6 14.6 2.6 2.6 0 0 1 1.6 11.3z"/><path d="M1.6 11.3A13.6 13.6 0 0 1 22.4 11.3 2.6 2.6 0 0 1 18.4 14.6 8.4 8.4 0 0 0 5.6 14.6 2.6 2.6 0 0 1 1.6 11.3z"/><path class="d t" d="M3.6 12.9L12 20l8.4-7.1"/><circle class="s" cx="12" cy="20" r="2.1"/><circle class="s" cx="3.6" cy="12.9" r="1.7"/><circle class="s" cx="20.4" cy="12.9" r="1.7"/>',
  active: (studio) => studio.getState().sketch?.tool === "sketch-slot-arc-center",
  run: (studio) => startDrawTool(studio, slotArcCenter()),
});
