// The Overall slot sketch tool: the two far ends of a slot, then its width; the dimension it gets is its length over the round ends.
import { defineTool } from "../core/tool";
import { startDrawTool } from "../sketch/draw";
import { slotOverall } from "../sketch/shapes";

export default defineTool({
  id: "sketch-slot-overall", title: "Overall slot", hint: "Click the two far ends of the slot, then set the width. Its length is measured over the round ends.", group: "sketch", order: 51, keep: 72, menu: "Slot",
  icon: '<rect class="f" x="2.5" y="7" width="19" height="10" rx="5"/><rect x="2.5" y="7" width="19" height="10" rx="5"/><path class="d t" d="M2.5 12h19"/><circle class="s" cx="2.5" cy="12" r="2"/><circle class="s" cx="21.5" cy="12" r="2"/>',
  active: (studio) => studio.getState().sketch?.tool === "sketch-slot-overall",
  run: (studio) => startDrawTool(studio, slotOverall),
});
