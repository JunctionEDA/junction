// Manufacturing check: opens the Manufacturing check panel, where a part is checked for 3D printing (overhangs,
// bridges, thin walls, the best way up), CNC milling (what no setup reaches, sharp inside corners, deep pockets)
// or cutting from sheet (holes, slots and webs too narrow), and coloured by what the check measures.
import { defineTool } from "../core/tool";
import { showPanel } from "../ui/panels";

export default defineTool({
  id: "manufacturing-check", title: "Manufacturing check", hint: "Can it be 3D printed, milled or cut from sheet: overhangs, unreachable surfaces, thin walls, narrow slots, the best way up", group: "inspect", order: 41, keep: 38,
  icon: '<path d="M4 19h16M6 19v-4h4v-6h4v10M14 13h4v6"/><path class="d" d="M15.5 3.5l1.6 1.6 3.4-3.4"/>',
  disabled: (studio) => (!studio.getState().bodies.some((b) => !b.reference) ? "Nothing to check yet" : null),
  run: () => showPanel("manufacturing-check"),
});
