// viewer3d/project-model.ts — the 3D models kept in the project (docType "model3d"), found by the path a footprint
// names: what models.ts asks for through globalThis.KiCadProjectModel, in the page and in the headless host.

/** Where the project's copy of a model is read from: `stem` is the path a footprint names, without its extension; with
 *  `ext`, the file of exactly that extension (Collect And Embed 3D Models embeds the file named, a .wrl as well as a
 *  .step), else its STEP file.  Null when the project keeps no such file. */
export function projectModelUrl(all: { docId: string; path: string; docType: string }[], stem: string, ext?: string): string | null {
  const extRe = ext ? new RegExp("\\." + ext.replace(/[^A-Za-z0-9]/g, "") + "$", "i") : /\.(step|stp)$/i;
  const docs = all.filter((d) => d.docType === "model3d" && extRe.test(d.path));
  const want = stem.toLowerCase();
  let hit = docs.find((d) => d.path.toLowerCase().replace(extRe, "") === want);
  if (!hit && (want.startsWith("/") || /^[a-z]:\//.test(want))) {
    // an absolute path from someone's machine: the project file whose own path (from its first real folder on) ends it,
    // at least a folder and a file name deep; the longest such match
    let best = 0;
    for (const d of docs) {
      const own = d.path.toLowerCase().replace(extRe, "").replace(/^(?:\.\.\/)+/, "");
      if (own.split("/").length >= 2 && want.endsWith("/" + own) && own.length > best) { best = own.length; hit = d; }
    }
  }
  return hit ? `/api/docs/${hit.docId}/content` : null;
}
