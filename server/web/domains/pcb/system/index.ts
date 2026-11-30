// system/index.ts — the page bundle of multi-board systems and harnesses (static/dist/system.js): the System Editor
// and the Harness Editor.  Loaded by the app shell the first time a system or harness tab is opened
// (web/platform/documents/host.ts, web/domains/registry.ts).
import { registerDocumentEditor } from "../../../platform/documents/host";
import { openHarnessEditor, openSystemEditor } from "./editor";

registerDocumentEditor({
  docTypes: ["system", "harness"],
  open(ctx) {
    const e = ctx.doc.docType === "harness" ? openHarnessEditor(ctx) : openSystemEditor(ctx);
    return { close() { e.close(); ctx.el.replaceChildren(); } };
  },
});
