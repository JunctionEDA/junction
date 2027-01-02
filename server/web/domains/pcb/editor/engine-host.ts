// editor/engine-host — gives the wasm engine bridge (../engine/bridge.ts) what it needs from the running editor.
import { E } from "./state";
import { loadProjectFile, settlePendingOps } from "./projectfile";
import { state } from "./appstore";
import { projectPathOf, topLevelSchematics } from "./doc";
import { historyPoint } from "./history-point";
import { api } from "./util";
import { installEngine } from "../engine/bridge";
import { commitChanges } from "./tools";
import { skipTeardrops } from "./pcbdialogs/board-commit";
import { fontsForPlot } from "./fonts";
import { textFaces } from "../fonts-used";
import { fetchFootprints, libCache } from "./pcbdialogs/update-pcb";

/** A served script's URL with the page's own cache-busting query (the one editor.js was fetched with). */
function assetUrl(path: string): string {
  const own = typeof document !== "undefined" ? document.querySelector<HTMLScriptElement>('script[src*="/static/dist/editor.js"]') : null;
  const query = own ? (own.getAttribute("src") || "").split("?")[1] : "";
  return new URL(path + (query ? "?" + query : ""), location.href).href;
}

let installed = false;
export function installEngineHost(): void {
  if (installed || typeof window === "undefined") return; installed = true;
  installEngine({
    doc: () => (E.kdoc && E.kdoc.type === "pcb" ? E.kdoc : null),
    serializeItem: (id: string) => { const doc = E.kdoc, it = doc ? doc.items.get(id) : null; return doc && it ? KiCadCanvas.serializeItem(doc, it) : null; },
    projectFiles: async () => {
      let pro = typeof E.proSettings === "string" ? E.proSettings : null;
      if (pro === null) { try { pro = await loadProjectFile(); } catch (e) { pro = null; } }
      return { pro, dru: typeof E.druText === "string" && E.druText ? E.druText : null };
    },
    fonts: async () => {
      const doc = E.kdoc, out: Record<string, ArrayBuffer> = {}; if (!doc) return out;
      await fontsForPlot(doc);   // fetches the files the canvas has not drawn with yet
      for (const [face, bold, italic] of textFaces(doc)) {
        const held = KiCadCanvas.fontData(face, bold, italic); if (!held || !held.data) continue;
        out[`${face}__${held.bold ? "b" : ""}${held.italic ? "i" : ""}.ttf`] = held.data;
      }
      return out;
    },
    base: new URL("/static/pyodide/", location.href).href,   // served beside the other runtimes (server src/pcm.rs)
    workerUrl: assetUrl("/static/dist/engine-worker.js"),
    schWorkerUrl: assetUrl("/static/dist/sch-engine-worker.js"),
    // the teardrops KiCad's commit rebuilt for the person's edit: they join that edit's undo step and go to the
    // collaborators with it (SKIP_TEARDROPS: the commit does not rebuild them again)
    teardrops: (changes) => {
      const doc = E.kdoc; if (!doc || doc.type !== "pcb" || !changes.length) return;
      const take = (changes as KChange[]).filter((c) => c.kind !== "REMOVED" || doc.items.has(c.id));
      if (take.length) commitChanges(skipTeardrops(take), "Teardrops", { amend: true });
    },
    // library footprints for the schematic jobs' pin maps, from the project's libraries or the library service
    footprintFiles: async (ids: string[]) => {
      await fetchFootprints(ids);
      const out: Record<string, string> = {};
      for (const id of ids) {
        const node = libCache.get(id), i = id.indexOf(":");
        if (node && node !== "missing" && i > 0) out[`${id.slice(0, i)}.pretty/${id.slice(i + 1)}.kicad_mod`] = KiCadCanvas.serialize(node) + "\n";
      }
      return out;
    },
    // the schematic as the server holds it once this editor's own edits have arrived: every sheet of the project
    schProject: async () => {
      const project = state.project, sheet = topLevelSchematics()[0]?.doc;
      if (!project || !sheet || historyPoint()) return null;
      // engine-files holds every PCB. Use this board's full path, even if its
      // root has the same basename as the project-wide default.
      const root = projectPathOf(sheet.docId);
      if (!root) return null;
      await settlePendingOps();
      try {
        const r = await (api(`/api/projects/${project.projectId}/engine-files?v=${Date.now()}`) as Promise<{ root?: string | null; files?: Record<string, string> }>);
        if (historyPoint() || topLevelSchematics()[0]?.doc?.docId !== sheet.docId || projectPathOf(sheet.docId) !== root) return null;
        return r?.files && root in r.files ? { root, files: r.files } : null;
      } catch (e) { return null; }
    },
  });
}
