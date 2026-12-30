// The Slot-from-curve sketch tool: a slot of a typed width round a line or an arc, which becomes its centre line.
import { defineTool } from "../core/tool";
import { runSlotAround } from "../sketch/modify";

export default defineTool({
  id: "sketch-slot-curve", title: "Slot from curve", hint: "Click a line or an arc to make a slot round it. Type a width and press Enter to change it.", group: "sketch", order: 54, keep: 72, menu: "Slot",
  icon: '<path class="f" d="M3.5 17A12.5 12.5 0 0 1 16 4.5a2.5 2.5 0 0 1 1.6 4.8A7.6 7.6 0 0 0 8.3 18.6 2.5 2.5 0 0 1 3.5 17z"/><path d="M3.5 17A12.5 12.5 0 0 1 16 4.5a2.5 2.5 0 0 1 1.6 4.8A7.6 7.6 0 0 0 8.3 18.6 2.5 2.5 0 0 1 3.5 17z"/><path class="d t" d="M6 17.6A10 10 0 0 1 16.7 7"/>',
  active: (studio) => studio.getState().sketch?.tool === "sketch-slot-curve",
  run: (studio) => runSlotAround(studio, "sketch-slot-curve"),
});
