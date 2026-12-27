// editor/index.ts — the drawing editor of part studios and assemblies, registered with the app shell
// (web/platform/documents/host.ts) for the `model_drawing` document type (web/domains/registry.ts).  It is part of
// the assembly bundle (static/dist/assembly.js imports this file): that bundle already holds what builds part
// studios and assemblies outside their own pages, which is what a drawing's views are projected from.
import { registerDocumentEditor } from "../../../../../platform/documents/host";
import { MODEL_DRAWING_DOC_TYPE } from "../format";
import { ModelDrawingEditor, openModelDrawingEditor } from "./editor";

registerDocumentEditor({
  docTypes: [MODEL_DRAWING_DOC_TYPE],
  open(ctx) {
    const e = openModelDrawingEditor(ctx);
    // a browser test reads the editor's state from here (scripts, the harness)
    (window as unknown as { JunctionDrawing?: ModelDrawingEditor }).JunctionDrawing = e;
    return { close() { e.close(); ctx.el.replaceChildren(); const w = window as unknown as { JunctionDrawing?: ModelDrawingEditor }; if (w.JunctionDrawing === e) delete w.JunctionDrawing; } };
  },
});
