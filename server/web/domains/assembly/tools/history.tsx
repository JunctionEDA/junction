// History: the project's versions and branches beside the assembly (web/platform/history/HistoryDrawer.tsx):
// save a version, look at an earlier one, compare it with the current one, restore it, start a branch, merge.
// The drawer, the earlier version on screen and Compare are history/index.tsx; this is the toolbar's button.
import { defineAssemblyTool } from "../core/tool";
import { historyOpen, toggleHistory } from "../history/index";

export default defineAssemblyTool({
  id: "history", title: "History", hint: "The project's versions and branches: save one, look at an earlier one, compare, restore, start a branch.", section: "file", order: 10, keep: 45,
  keywords: "versions branches compare restore",
  icon: '<path d="M3.5 12a8.5 8.5 0 1 0 2.8-6.3"/><path d="M3.5 3.5V8h4.5"/><path d="M12 7.5V12l3.2 2"/>',
  active: (assembly) => historyOpen(assembly),
  run: (assembly) => toggleHistory(assembly),
});
