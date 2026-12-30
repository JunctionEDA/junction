// The 3-point arc slot sketch tool: the start and the end of a bent slot, a point its middle passes through, then its width.
import { defineTool } from "../core/tool";
import { startDrawTool } from "../sketch/draw";
import { slotArc3 } from "../sketch/shapes";

export default defineTool({
  id: "sketch-slot-arc-3point", title: "3-point arc slot", hint: "Click the start and the end of the slot, a point it bends through, then set the width.", group: "sketch", order: 53, keep: 72, menu: "Slot",
  icon: '<path class="f" d="M2 14.6A10.4 10.4 0 0 1 22 14.6 2.9 2.9 0 0 1 16.4 16.2 4.6 4.6 0 0 0 7.6 16.2 2.9 2.9 0 0 1 2 14.6z"/><path d="M2 14.6A10.4 10.4 0 0 1 22 14.6 2.9 2.9 0 0 1 16.4 16.2 4.6 4.6 0 0 0 7.6 16.2 2.9 2.9 0 0 1 2 14.6z"/><circle class="s" cx="4.8" cy="15.4" r="1.7"/><circle class="s" cx="19.2" cy="15.4" r="1.7"/><circle class="s" cx="12" cy="9.9" r="1.7"/>',
  active: (studio) => studio.getState().sketch?.tool === "sketch-slot-arc-3point",
  run: (studio) => startDrawTool(studio, slotArc3),
});
