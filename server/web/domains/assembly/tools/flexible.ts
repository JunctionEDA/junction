// Make the selected sub-assembly instances flexible (their own mates are solved with this assembly's, so their
// parts can move here) or rigid again.  The places of the parts inside are kept in this assembly, per instance.
import { defineAssemblyTool } from "../core/tool";
import { isFlexible, setFlexible } from "../model/flexible";

export default defineAssemblyTool({
  id: "flexible", title: "Flexible sub-assembly", hint: "Let the parts inside the selected sub-assembly move by its own mates; again to make it rigid.", section: "connect", order: 40, keep: 20,
  keywords: "flexible rigid subassembly sub-assembly inner mates move mechanism",
  icon: '<rect x="3.5" y="3.5" width="17" height="17" rx="2" stroke-dasharray="3 2"/><circle class="f" cx="9" cy="15" r="2"/><circle cx="9" cy="15" r="2"/><path d="M9 13V7.5M9 15h6.5"/><path d="M13.5 8.5a6.5 6.5 0 0 1 3 4"/>',
  disabled: (a) => (!a.getState().canEdit ? "View-only access" : a.selectedInstances().some((i) => i.source.kind === "assembly") ? null : "Select a sub-assembly first"),
  active: (a) => { const s = a.selectedInstances().filter((i) => i.source.kind === "assembly"); return s.length > 0 && s.every((i) => isFlexible(i)); },
  run: (a) => {
    const doc = a.doc, s = a.selectedInstances().filter((i) => i.source.kind === "assembly");
    if (!doc || !s.length) return;
    const on = !s.every((i) => isFlexible(i));
    a.commit(s.flatMap((i) => setFlexible(doc, i.id, on)));
  },
});
