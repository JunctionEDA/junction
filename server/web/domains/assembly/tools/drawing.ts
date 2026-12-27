// Create drawing: a drawing document of this assembly — front, top, right and isometric views, the overall
// dimensions, a parts list and its balloons — stored beside it under drawings/ and opened in
// its own tab (the drawing editor, pcb/drawing/mech/editor).  The drawing follows the assembly.
import { defineAssemblyTool } from "../core/tool";
import { createModelDrawing, openWhenListed } from "../../pcb/drawing/mech/create";
import type { AssemblyEditor } from "../ui/assembly";

async function create(a: AssemblyEditor): Promise<void> {
  const host = a.host, b = a.scene.box();
  const box = b.isEmpty() ? null : [b.min.x, b.min.y, b.min.z, b.max.x, b.max.y, b.max.z] as [number, number, number, number, number, number];
  const instances = a.getState().instances.map((i) => ({ id: i.id, name: String(i.name || i.id) }));
  try {
    const made = await createModelDrawing({ projectId: host.project.projectId, docs: host.docs, model: host.doc, kind: "assembly", size: { box, instances } });
    if (!host.docs.some((d) => d.docId === made.docId)) host.docs.push(made);
    host.toast(`Drawing created: ${made.path}. Opening it…`, 4000);
    // the drawing opens in its own tab, once the shell has heard of it
    const mark = host.el.firstElementChild;
    openWhenListed((id) => host.openDoc(id), made.docId, () => !!mark && mark.isConnected);
  } catch (e) { host.toast("The drawing could not be created: " + (e instanceof Error ? e.message : String(e)), 5000); }
}

export default defineAssemblyTool({
  id: "create-drawing", title: "Create drawing", hint: "A drawing of this assembly: front, top, right and isometric views with a parts list and balloons, on a sheet with a title block.", section: "inspect", order: 60, keep: 30,
  keywords: "drawing sheet views projection bom balloons pdf dxf title block",
  icon: '<rect x="3.5" y="4.5" width="17" height="15" rx="1"/><path d="M6.5 8h5v4h-5zM14 8h3.5v4H14zM6.5 14.5h5M13 16.5h5v-2h-5z"/>',
  disabled: (a) => (a.getState().canEdit ? null : "You can view this project but not add to it."),
  run: (a) => { void create(a); },
});
