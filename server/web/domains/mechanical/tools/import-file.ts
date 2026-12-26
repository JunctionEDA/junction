// import-file.ts — File › Import: a STEP or BREP file becomes an Import feature (features/import-file.ts) at the
// rollback bar, and a mesh file (STL, OBJ, 3MF) an Import mesh feature (features/import-mesh.ts), stored as it is.  The file is stored with the project first (platform/doctabs/api.ts uploadFile, in models/), so
// collaborators and reloads read the same bytes; a BREP file is converted to STEP in the worker on the way, as
// the server stores 3D models as STEP.  A file dropped on the viewport does the same.
import { uploadFile } from "../../../platform/doctabs/api";
import { defineTool } from "../core/tool";
import { addFeature } from "../document/edits";
import importFeature from "../features/import-file";
import importMeshFeature from "../features/import-mesh";
import { MESH_EXTENSIONS } from "../kernel/ops/exchange-meshread";
import type { PartStudio } from "../ui/studio";
import { formatBytes } from "./_dialog";

const ACCEPT = [".step", ".stp", ".brep", ".brp", ...MESH_EXTENSIONS];
const busy = new WeakSet<PartStudio>();

export async function importFile(studio: PartStudio, file: File): Promise<void> {
  const s = studio.getState();
  if (!s.canEdit) { studio.host.toast(studio.host.signedIn ? "You have view-only access to this project." : "Sign in to import.", 3000); return; }
  const lower = file.name.toLowerCase();
  if (!ACCEPT.some((ext) => lower.endsWith(ext))) { studio.host.toast(`Junction imports STEP, BREP, STL, OBJ and 3MF files (${ACCEPT.join(", ")}), not “${file.name}”.`, 5000); return; }
  if (busy.has(studio)) { studio.host.toast("An import is already running.", 3000); return; }
  busy.add(studio);
  try {
    let blob: Blob = file, name = file.name;
    if (/\.(brep|brp)$/.test(lower)) {
      studio.host.toast(`Converting ${file.name} to STEP…`, 60000);
      const r = await studio.kernel.call<{ data: Uint8Array; name: string } & Record<string, never>>("export-convert", { data: new Uint8Array(await file.arrayBuffer()), name: file.name } as never);
      blob = new Blob([r.data as BlobPart], { type: "model/step" }); name = r.name;
    }
    const size = formatBytes(blob.size);
    studio.host.toast(`Uploading ${name} (${size})…`, 600000);
    const stored = await uploadFile(studio.host.project.projectId, "models", name, blob, (f) => studio.host.toast(`Uploading ${name}: ${Math.round(f * 100)}% of ${size}`, 600000));
    const doc = studio.doc;
    if (!doc) throw new Error("The part studio is not open.");
    const stem = name.replace(/\.[^.]+$/, "");
    const mesh = MESH_EXTENSIONS.find((ext) => lower.endsWith(ext));
    const ref = { docId: stored.docId, path: stored.path, name: stored.path.split("/").pop() || name, bytes: blob.size };
    const { changes } = mesh
      ? addFeature(doc, importMeshFeature, { file: { ...ref, format: mesh.slice(1) as "stl" | "obj" | "3mf" } }, stem)
      : addFeature(doc, importFeature, { file: { ...ref, format: "step" } }, stem);
    studio.commit(changes);
    studio.host.toast(`Importing ${name}…`, 2500);
  } catch (e) {
    studio.host.toast(`The import failed: ${(e as Error).message || e}`, 6000);
  } finally { busy.delete(studio); }
}

function pickFile(studio: PartStudio): void {
  const input = document.createElement("input");
  input.type = "file"; input.accept = ACCEPT.join(","); input.hidden = true; input.dataset.cadImport = "";
  input.addEventListener("change", () => { const f = input.files && input.files[0]; input.remove(); if (f) void importFile(studio, f); });
  document.body.append(input);
  input.click();
}

// A file dropped on the viewport of the open part studio imports it.  One listener for the page: it acts only on
// drops inside a part studio's viewport, and finds the studio there.
if (typeof document !== "undefined") {
  const studioAt = (t: EventTarget | null): PartStudio | null => {
    const el = t instanceof Element ? t.closest(".cad-stage") : null;
    const w = window as unknown as { JunctionPartStudio?: PartStudio };
    return el && w.JunctionPartStudio && w.JunctionPartStudio.host.el.contains(el) ? w.JunctionPartStudio : null;
  };
  document.addEventListener("dragover", (ev) => { if (studioAt(ev.target) && ev.dataTransfer && Array.from(ev.dataTransfer.items).some((i) => i.kind === "file")) { ev.preventDefault(); ev.dataTransfer.dropEffect = "copy"; } });
  document.addEventListener("drop", (ev) => {
    const studio = studioAt(ev.target);
    if (!studio || !ev.dataTransfer || !ev.dataTransfer.files.length) return;
    ev.preventDefault();
    for (const f of Array.from(ev.dataTransfer.files)) void importFile(studio, f);
  });
}

export default defineTool({
  id: "import",
  title: "Import",
  hint: "Add a STEP or BREP file, or an STL, OBJ or 3MF mesh, as a feature (or drop the file on the model)",
  icon: '<path d="M12 3v11.5M7.5 10L12 14.5 16.5 10"/><path d="M3.5 15v4a1.5 1.5 0 0 0 1.5 1.5h14a1.5 1.5 0 0 0 1.5-1.5v-4"/>',
  group: "file",
  order: 10,
  disabled: (studio) => (studio.getState().canEdit ? null : "View-only access"),
  run: (studio) => pickFile(studio),
});
