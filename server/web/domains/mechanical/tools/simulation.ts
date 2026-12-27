// Simulation: opens the Simulation panel, where a study (what is held, what pushes, how fine) is set up and run:
// stress and deflection under load, or natural frequencies (simulation/).
import { defineTool } from "../core/tool";
import { showPanel } from "../ui/panels";

export default defineTool({
  id: "simulation", title: "Simulation", hint: "Stress, deflection and safety factor under load, or natural frequencies: hold faces, load faces, run", group: "inspect", order: 40, keep: 40,
  icon: '<path class="f" d="M3 6h3v12H3z"/><path d="M3 6h3v12H3zM6 10h13v4H6z"/><path d="M17.5 3v5.5M15.5 6.5l2 2 2-2"/><path class="d t" d="M6 14.5c5 .5 9 2 13 5"/>',
  disabled: (studio) => (!studio.getState().bodies.some((b) => !b.reference) ? "Nothing to analyse yet" : null),
  run: () => showPanel("simulation"),
});
