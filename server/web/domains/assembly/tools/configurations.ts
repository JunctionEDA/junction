// Configurations: the assembly's own variants (panels/configurations.tsx).
import { defineAssemblyTool } from "../core/tool";
import { openConfigurations } from "../panels/configurations";

export default defineAssemblyTool({
  id: "configurations", title: "Configurations", hint: "Variants of this assembly: parts suppressed, parts in another configuration, mates at another offset. Choose which one is shown.", section: "inspect", order: 5, keep: 30,
  keywords: "configuration variant table option size family",
  icon: '<rect x="3" y="4" width="18" height="16" rx="1.5"/><path class="f" d="M3 5.5A1.5 1.5 0 0 1 4.5 4h15A1.5 1.5 0 0 1 21 5.5V9H3z"/><path d="M3 9h18M3 14.5h18M9 9v11"/>',
  active: (a) => a.getState().panels.some((p) => p.id === "configurations"),
  run: (a) => { if (a.getState().panels.some((p) => p.id === "configurations")) a.closePanel("configurations"); else openConfigurations(a); },
});
