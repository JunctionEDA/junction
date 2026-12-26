// Dissolve the selected sub-assembly: its parts become instances of this assembly where they stand, with the
// mates that were inside it, and the mates that were on it now name the part they were on.
import { defineAssemblyTool } from "../core/tool";
import { dissolveSubassembly } from "../model/flexible";

export default defineAssemblyTool({
  id: "dissolve", title: "Dissolve sub-assembly", hint: "Bring the parts of the selected sub-assembly into this assembly, with their mates.", section: "more", order: 40,
  keywords: "dissolve flatten ungroup subassembly sub-assembly restructure explode structure",
  icon: '<rect x="3.5" y="3.5" width="17" height="17" rx="2" stroke-dasharray="3 2"/><rect class="f" x="6.5" y="6.5" width="5" height="5"/><rect x="6.5" y="6.5" width="5" height="5"/><rect x="12.5" y="12.5" width="5" height="5"/>',
  disabled: (a) => (!a.getState().canEdit ? "View-only access" : a.selectedInstances().some((i) => i.source.kind === "assembly") ? null : "Select a sub-assembly first"),
  run: (a) => {
    const doc = a.doc, i = a.selectedInstances().find((x) => x.source.kind === "assembly");
    if (!doc || !i) return;
    const handle = a.sources.handle("assembly", i.source.docId), child = handle && handle.doc ? handle.doc() : null;
    const r = child ? dissolveSubassembly(doc, i.id, child) : null;
    if (!r) { a.host.toast("The sub-assembly is still loading. Try again in a moment.", 3000); return; }
    if (a.commit(r.changes)) {
      a.select(r.items.map((x) => x.id));
      if (r.lost.length) a.host.toast(`${r.lost.length} mate${r.lost.length === 1 ? "" : "s"} named geometry no part inside has and ${r.lost.length === 1 ? "was" : "were"} removed: ${r.lost.join(", ")}.`, 6000);
    }
  },
});
