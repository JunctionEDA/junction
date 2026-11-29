// rescue-symbols.ts — Tools > Rescue Symbols... (SCH_EDITOR_CONTROL::RescueSymbols, RESCUER::RescueProject and
// DIALOG_RESCUE_EACH, eeschema/project_rescue.cpp and eeschema/dialogs/dialog_rescue_each.cpp): the candidates
// editor/rescue-symbols-logic.ts finds, the "Project Rescue Helper" dialog with its Accept / Symbol Name / Action Taken
// list, the instances of the selected symbol and the cached and library symbols side by side; then the rescue library
// "<schematic>-rescue.kicad_sym" written with the chosen symbols, its project library table row, and every symbol of a
// rescued id relinked to it.
import { E } from "./state";
import { isSch, requestRender } from "./view";
import { grid, h, messageBox, openDialog, type GridApi } from "./pcbdialogs/ui";
import { toast } from "./util";
import { loadSheets, sheetDoc, sheetInstances } from "./panels/hierarchy";
import { loadProject, obj, saveProject, sub, submitDocOp, type Json } from "../dialogs/project";
import { appState } from "../dialogs/editor";
import { toolCtx } from "./tools";
import { rootSchematic } from "./doc";
import { saveTextDocument } from "./projectfile";
import { lookupLibraryItems } from "../library/lib-lookup";
import { boxSettings } from "./sch-item-box";
import { foldedIntoRescue, originalSheet, withSheetUuids } from "./open-cleanup";
import { renderSymbolPreview, clearPreview } from "../library/preview";
import { importSymbolLibraries } from "../symedit/dialogs";
import { parseLibTable, formatLibTable } from "../symedit/model";
import { findLegacyRescues, legacyActionDescription, legacyLibNamesWithRescue, legacyLibPath, legacyLibraryText, relinkChanges, rescueSymbolLinker, type OpenContext, legacyRescuedSymbol, type LegacyCandidate, type LegacyLib } from "./rescue-symbols-logic";
import { actionDescription, findRescues, instanceRows, legacySymbolNode, parseLegacyLibrary, removeDuplicates, rescueLibraryText, rescueSymbols, rescuedSymbol, type LSymbol, type RescueCandidate } from "./rescue-symbols-logic";

const TITLE = "Project Rescue Helper";
const K = (): KiCadCanvasApi => window.KiCadCanvas;
const docs = (): { docId: string; path: string; docType?: string }[] => (appState.docs || []) as { docId: string; path: string; docType?: string }[];
async function docText(path: string): Promise<string | null> {
  const d = docs().find((x) => x.path === path); if (!d) return null;
  const r = await fetch(`/api/docs/${encodeURIComponent(d.docId)}/content?v=${Date.now()}`, { credentials: "same-origin" });
  return r.ok ? r.text() : null;
}
const say = (msg: string, title = TITLE): Promise<void> => new Promise((resolve) => { if (!messageBox(title, msg, [{ label: "OK", fn: () => resolve() }])) resolve(); });

/** The project table's row of a nickname, with its type (LIBRARY_MANAGER::GetRow over the project table). */
async function tableRow(nick: string): Promise<{ uri: string; type: string } | null> {
  const t = await docText("sym-lib-table").catch(() => null); if (!t) return null;
  try { const row = parseLibTable(t).find((r) => r.nickname === nick); return row ? { uri: row.uri, type: row.type } : null; } catch { return null; }
}
const projectPathOf = (uri: string): string | null => (/^\$[{(]KIPRJMOD[})][\/\\]?/.test(uri) ? uri.replace(/^\$[{(]KIPRJMOD[})][\/\\]?/, "").replace(/\\/g, "/") : null);

/** SCH_EDITOR_CONTROL::RescueSymbols */
export async function rescueSymbolsTool(): Promise<void> {
  if (!isSch() || !E.kdoc) return;
  try { await loadSheets(); } catch { /* the sheets as last read */ }
  const rows = sheetInstances();
  // each screen's tree as KiCad has it: shown once (UpdateAllScreenReferences) when it is the root sheet KiCad opens on
  // or the sheet being looked at, never when no one opened it
  const rootId = (rootSchematic() || { docId: "" }).docId;
  const screens: { docId: string; doc: KDoc; displayed: number }[] = [];
  for (const r of rows) { const id = r.node.docId; if (!id || screens.some((s) => s.docId === id)) continue; const doc = originalSheet(id) || sheetDoc(id); if (doc) screens.push({ docId: id, doc, displayed: id === rootId || id === appState.docId ? 1 : 0 }); }
  // (each sheet as read: the open's cleanup applied to the sheet shown is replayed on its tree, open-cleanup.ts)
  // how the project was opened: the root screen's file version and the project's widths (the tree keys' boxes)
  const rootDoc = rootId ? sheetDoc(rootId) : null;
  const pro = await loadProject().catch(() => null);
  const open: OpenContext = { rootVersion: rootDoc ? Number((rootDoc as unknown as { version?: number }).version || 0) : undefined, settings: boxSettings(pro as Record<string, unknown> | null) };
  const symbols = rescueSymbols(screens, open);

  // SCH_SCREENS::HasNoFullyDefinedLibIds: a schematic whose symbols name no library is rescued by LEGACY_RESCUER,
  // which needs the legacy project's .lib list and writes a legacy .lib; a .kicad_sch schematic here is remapped first
  if (symbols.length && symbols.every((s) => s.libId.indexOf(":") < 0)) { await rescueLegacyProject(symbols, rows, screens, open); return; }

  // GetRescueLibraryFileName: the root schematic's name with "-rescue"
  const root = rootSchematic();
  const rootPath = root ? root.path : (appState.project ? appState.project.name + ".kicad_sch" : "schematic.kicad_sch");
  const dir = rootPath.split("/").slice(0, -1);
  const stem = (rootPath.split("/").pop() || "").replace(/\.kicad_sch$/i, "");
  const rescueNick = stem + "-rescue";
  const rescuePath = dir.concat(rescueNick + ".kicad_sym").join("/");

  // LEGACY_SYMBOL_LIBS::LoadAllLibraries: the project's cache library ("<project>-cache.lib" and its .dcm)
  const proj = (docs().find((d) => /\.kicad_pro$/i.test(d.path)) || null);
  const projStem = proj ? proj.path.replace(/\.kicad_pro$/i, "") : dir.concat(stem).join("/");
  let cache: Map<string, LSymbol> | null = null;
  try {
    const lib = await docText(projStem + "-cache.lib");
    if (lib !== null) cache = parseLegacyLibrary(lib, await docText(projStem + "-cache.dcm"));
  } catch (e) { toast(`Symbol library '${projStem}-cache.lib' failed to load.`, 4000); cache = null; }
  const cacheNodes = new Map<string, SNode>();
  const cacheFind = (name: string): SNode | null => {
    if (!cache) return null;
    const s = cache.get(name); if (!s) return null;
    let n = cacheNodes.get(name); if (!n) { n = legacySymbolNode(s); cacheNodes.set(name, n); }
    return n;
  };

  let lookup;
  try { lookup = await lookupLibraryItems({ symbols: new Set(symbols.map((s) => s.libId)), footprints: [] }, docs()); }
  catch (e) { await say(`The symbol libraries could not be read: ${String((e as Error).message || e)}`); return; }
  const libFind = (id: string): { symbol: SNode | null; root: SNode | null } | null => { const l = lookup.symbols.get(id); return l ? { symbol: l.symbol, root: l.root || null } : null; };

  const all = findRescues(symbols, cacheFind, libFind, rescueNick);
  if (!all.length) { await say("This project has nothing to rescue."); return; }
  const cands = removeDuplicates(all);

  const instPath = (rows.find((r) => r.node.docId === appState.docId) || rows[0] || { instPath: "" }).instPath;
  const chosen = await rescueDialog(cands, symbols, instPath);
  if (!chosen.length) { await say("No symbols were rescued."); return; }
  if (E.viewOnly) { toast("View-only access"); return; }

  // RESCUER::DoRescues: PerformAction fails on a candidate found nowhere, and nothing is changed
  const added: SNode[] = [];
  for (const c of chosen) { const n = rescuedSymbol(c); if (!n) return; added.push(n); }

  // OpenRescueLibrary + WriteRescueLibrary: the library's earlier symbols kept, the new ones saved over them
  const row = await tableRow(rescueNick);
  let base = await docText(rescuePath).catch(() => null);
  if (row) {
    const p = projectPathOf(row.uri);
    if (p && p !== rescuePath) {
      const t = await docText(p).catch(() => null);
      if (t !== null) {
        try {
          if (/^legacy$/i.test(row.type)) { const l = parseLegacyLibrary(t, await docText(p.replace(/\.lib$/i, ".dcm"))); added.unshift(...Array.from(l.values()).map((s) => legacySymbolNode(s))); }
          else base = rescueLibraryText(base, Array.from(K().kids(K().parse(t) || [], "symbol")) as SNode[]);
        } catch { /* an unreadable library adds nothing */ }
      }
    }
  }
  const text = rescueLibraryText(base, added);
  const res = await importSymbolLibraries([{ path: rescuePath, text }]);
  if (res.failed.length) { await say(`Failed to save rescue library ${rescuePath}.`, "Error"); return; }
  // a legacy row of that name is pointed at the new library (uri ${KIPRJMOD}/<file>, type KiCad)
  if (row && /^legacy$/i.test(row.type)) {
    const t = docs().find((d) => d.path === "sym-lib-table");
    try {
      const old = t ? await docText("sym-lib-table") : null;
      if (t && old !== null) {
        const rs = parseLibTable(old);
        for (const r of rs) if (r.nickname === rescueNick) { r.uri = "${KIPRJMOD}/" + rescuePath; r.type = "KiCad"; }
        await saveTextDocument(t.docId, formatLibTable(rs, "sym_lib_table"), { id: "table", kind: "MODIFIED", typeName: "LIB_TABLE", properties: [] } as unknown as KChange);
      }
    } catch { await say("Error saving library table.", "File Save Error"); return; }
  }

  // PerformAction's SetLibId on every symbol of a rescued id, then SCH_SCREENS::UpdateSymbolLinks over every screen,
  // twice (WriteRescueLibrary, then rescueProject on demand): every symbol of a valid lib id is linked anew, to its
  // library's symbol (LoadSymbol; the rescued ones to the rescue library just written), else the cache's
  // (legacyLibs->back(): "<lib>_<name>"), else it keeps its copy; each screen's (lib_symbols …) is what the closing
  // Appends file.  KiCad clears the undo list after a rescue.
  const renames = new Map<string, string>(); for (const c of chosen) renames.set(c.requestedId, c.newId);
  const load = rescueSymbolLinker(rescueNick, text, (id) => { const l = lookup.symbols.get(id); return l ? l.symbol : null; }, cache ? cacheFind : null);
  const perDoc = new Map<string, KChange[]>();
  for (const sc of screens) {
    // the change includes the open's cleanup and rescueProject's RecalculateConnections( GLOBAL_CLEANUP )
    const list = withSheetUuids(sc.docId, () => relinkChanges(sc.doc, renames, sc.displayed, load, open)) as unknown as KChange[];
    if (list.length) perDoc.set(sc.docId, list);
  }
  for (const [docId, changes] of perDoc) perDoc.set(docId, foldedIntoRescue(docId, changes));
  for (const [docId, changes] of perDoc) {
    if (docId === appState.docId) { (toolCtx() as unknown as { commit(c: KChange[], label: string): void }).commit(changes, "Rescue Symbols"); continue; }
    try { await submitDocOp(docId, changes); } catch (e) { toast(`Could not update a sheet: ${(e as Error).message}`, 4000); }
  }
  requestRender();
}

/** A project file's text, or null when the project has none at that path. */
const fileExists = (path: string): boolean => docs().some((d) => d.path === path);
/** Writes a text file of the project (a new document when there is none yet). */
async function writeProjectText(path: string, text: string): Promise<boolean> {
  const have = docs().find((d) => d.path === path);
  if (have) return saveTextDocument(have.docId, text, { id: "lib", kind: "MODIFIED", typeName: "LIB_SAVED", properties: [] } as unknown as KChange);
  const proj = appState.project as { projectId: string; docs: { docId: string; path: string; docType: string }[] } | null; if (!proj) return false;
  const r = await fetch(`/api/projects/${proj.projectId}/docs`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, docType: "other" }) });
  if (!r.ok) return false;
  const d = await r.json() as { docId?: string; path?: string }; if (!d.docId) return false;
  const w = await fetch(`/api/docs/${d.docId}/snapshots?seq=0`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream" }, body: text });
  if (!w.ok) return false;
  if (!proj.docs.some((x) => x.docId === d.docId)) proj.docs.push({ docId: d.docId, path: d.path || path, docType: "other" });
  return true;
}

/**
 * SCH_EDITOR_CONTROL::RescueLegacyProject: RESCUER::RescueProject with LEGACY_RESCUER.  The project's legacy libraries
 * (schematic.legacy_lib_list, found in the project folder or its legacy_lib_dir entries) and its cache library are
 * read (LEGACY_SYMBOL_LIBS::LoadAllLibraries); the case and cache candidates are offered; the chosen ones are written
 * to "<schematic>-rescue.lib" (OpenRescueLibrary keeps an earlier rescue's symbols), which goes to the top of the
 * project's library list, and the renamed symbols are linked to their new names.
 */
async function rescueLegacyProject(symbols: ReturnType<typeof rescueSymbols>, rows: ReturnType<typeof sheetInstances>, screens: { docId: string; doc: KDoc; displayed: number }[], open: OpenContext): Promise<void> {
  const root = rootSchematic();
  const rootPath = root ? root.path : (appState.project ? appState.project.name + ".kicad_sch" : "schematic.kicad_sch");
  const dir = rootPath.split("/").slice(0, -1).join("/");
  const stem = (rootPath.split("/").pop() || "").replace(/\.kicad_sch$/i, "");
  const rescueName = stem + "-rescue", rescuePath = (dir ? dir + "/" : "") + rescueName + ".lib";
  const proj = docs().find((d) => /\.kicad_pro$/i.test(d.path)) || null;
  const projDir = proj ? proj.path.split("/").slice(0, -1).join("/") : dir;
  const projStem = proj ? proj.path.replace(/\.kicad_pro$/i, "") : (dir ? dir + "/" : "") + stem;
  const pro = await loadProject().catch(() => ({} as Record<string, Json>));
  const schS = obj((pro as Record<string, Json>).schematic);
  const names: string[] = Array.isArray(schS.legacy_lib_list) ? (schS.legacy_lib_list as unknown[]).map((x) => String(x)) : [];
  const libDirs = String(schS.legacy_lib_dir || "").split(/[:;\r\n]+/).filter(Boolean);
  // LoadAllLibraries: the listed libraries, then the cache ("<project>-cache.lib", else the 2007 "<project>.cache.lib")
  const libs: LegacyLib[] = []; const notFound: string[] = [];
  for (const n of names) {
    const path = legacyLibPath(n, projDir, libDirs, fileExists);
    if (!path) { notFound.push(n + ".lib"); continue; }
    try { const t = await docText(path); if (t !== null) libs.push({ name: n.split("/").pop()!, cache: false, symbols: parseLegacyLibrary(t, await docText(path.replace(/\.lib$/i, ".dcm")).catch(() => null)) }); }
    catch (e) { toast(`Symbol library '${path}' failed to load.`, 4000); }
  }
  const cachePath = [projStem + "-cache.lib", projStem + ".cache.lib"].find(fileExists);
  if (cachePath) {
    try { const t = await docText(cachePath); if (t !== null) libs.push({ name: cachePath.split("/").pop()!.replace(/\.lib$/i, ""), cache: true, symbols: parseLegacyLibrary(t, await docText(cachePath.replace(/\.lib$/i, ".dcm")).catch(() => null)) }); }
    catch (e) { await say(`Error loading symbol library '${cachePath}'.\n${String((e as Error).message || e)}`, "Error"); return; }
  }
  if (notFound.length) await say("The following libraries were not found:\n\n" + notFound.join("\n"), "Not Found");

  const all = findLegacyRescues(symbols, libs);
  if (!all.length) { await say("This project has nothing to rescue."); return; }
  const seen = new Set<string>(); const cands = all.filter((c) => (seen.has(c.requestedId) ? false : (seen.add(c.requestedId), true)));
  const instPath = (rows.find((r) => r.node.docId === appState.docId) || rows[0] || { instPath: "" }).instPath;
  const chosen = await rescueDialog<LegacyCandidate>(cands, symbols, instPath, legacyActionDescription);
  if (!chosen.length) { await say("No symbols were rescued."); return; }
  if (E.viewOnly) { toast("View-only access"); return; }

  // OpenRescueLibrary: an earlier rescue library's symbols (flattened); DoRescues adds the chosen ones over them
  const lib = new Map<string, SNode>();
  const earlier = libs.find((l) => l.name === rescueName);
  if (earlier) for (const s of earlier.symbols.values()) lib.set(s.name, legacySymbolNode(s));
  const added = new Map<LegacyCandidate, SNode>();
  for (const c of chosen) { const n = legacyRescuedSymbol(c); if (!n) continue; lib.set(c.newId, n); added.set(c, n); }
  // WriteRescueLibrary: Save( false ) (no .dcm), then the library list with the rescue library first
  if (!(await writeProjectText(rescuePath, legacyLibraryText(Array.from(lib.values()))).catch(() => false))) { await say(`Failed to create symbol library file '${rescuePath}'.`, "Error"); return; }
  try { await saveProject((p) => { const sc = sub(p, "schematic"); sc.legacy_lib_list = legacyLibNamesWithRescue(names, rescueName); }, "Rescue Symbols"); }
  catch (e) { return; }

  // PerformAction's SetLibId( LIB_ID( "", new name ) ) on every symbol of a renamed name (a cache candidate keeps its
  // name), then SCH_SCREENS::UpdateSymbolLinks over every screen: legacy ids are not linked (no cache fallback in
  // the GUI's call), each symbol keeps its own copy and Append files it under its (lib_name …) or new lib_id
  const renames = new Map<string, string>();
  for (const c of added.keys()) if (c.newId !== c.requestedId) renames.set(c.requestedId, c.newId);
  const perDoc = new Map<string, KChange[]>();
  for (const sc of screens) {
    const list = withSheetUuids(sc.docId, () => relinkChanges(sc.doc, renames, sc.displayed, undefined, open)) as unknown as KChange[];
    if (list.length) perDoc.set(sc.docId, list);
  }
  for (const [docId, changes] of perDoc) perDoc.set(docId, foldedIntoRescue(docId, changes));
  for (const [docId, changes] of perDoc) {
    if (docId === appState.docId) { (toolCtx() as unknown as { commit(c: KChange[], label: string): void }).commit(changes, "Rescue Symbols"); continue; }
    try { await submitDocOp(docId, changes); } catch (e) { toast(`Could not update a sheet: ${(e as Error).message}`, 4000); }
  }
  requestRender();
}

/** DIALOG_RESCUE_EACH (from the menu: no "Never Show Again"): resolves with the accepted candidates, none on Skip Symbol Rescue. */
function rescueDialog<C extends RescueCandidate>(cands: C[], symbols: ReturnType<typeof rescueSymbols>, instPath: string, describe: (c: C) => string = actionDescription): Promise<C[]> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: C[]): void => { if (!done) { done = true; resolve(v); } };
    let list: GridApi | null = null, inst: GridApi | null = null;
    const instTitle = h("div", { class: "pd-lbl", "data-k": "instances-title" }, "Instances of this symbol:");
    const oldCv = h("canvas", { width: 260, height: 200, "data-k": "preview-old", style: "width:100%;height:200px" }) as HTMLCanvasElement;
    const newCv = h("canvas", { width: 260, height: 200, "data-k": "preview-new", style: "width:100%;height:200px" }) as HTMLCanvasElement;
    const show = (row: number): void => {
      const c = cands[row < 0 ? 0 : row];
      // PopulateInstanceList
      const rows = instanceRows(symbols, c.requestedId, instPath);
      if (inst) inst.setRows(rows.map((r) => ({ c0: r[0], c1: r[1] })));
      instTitle.textContent = `Instances of this symbol (${rows.length} items):`;
      // displayItemsInConflict: the cached symbol and the library symbol in the candidate's unit and body style
      const draw = (cv: HTMLCanvasElement, n: SNode | null): void => {
        try { if (n) renderSymbolPreview(cv, c.requestedId, K().serialize(n), c.unit, c.bodyStyle); else clearPreview(cv, "symbol"); } catch { clearPreview(cv, "symbol"); }
      };
      draw(oldCv, c.cache); draw(newCv, c.lib);
    };
    const api = openDialog({ title: TITLE, width: 860, okLabel: "Rescue Symbols", cancelLabel: "Skip Symbol Rescue",
      build(body) {
        body.append(h("p", { style: "margin:0 0 8px;white-space:pre-wrap", "data-k": "prompt" },
          "This schematic was made using older symbol libraries which may break the schematic.  Some symbols may need to be linked to a different symbol name.  Some symbols may need to be \"rescued\" (copied and renamed) into a new library.\n\nThe following changes are recommended to update the project."));
        list = grid([{ key: "accept", label: "Accept", type: "check", width: "70px" }, { key: "name", label: "Symbol Name", type: "ro" }, { key: "action", label: "Action Taken", type: "ro" }],
          cands.map((c) => ({ accept: true, name: c.requestedId, action: describe(c) })), { height: "180px", key: "conflicts", onSelect: (i) => show(i) });
        inst = grid([{ key: "c0", label: "Reference", type: "ro" }, { key: "c1", label: "Value", type: "ro" }], [], { ro: true, height: "120px", key: "instances" });
        body.append(h("div", { class: "pd-lbl" }, "Symbols to update:"), list.el, instTitle, inst.el,
          h("div", { style: "display:flex;gap:10px;margin-top:8px" },
            h("div", { style: "flex:1" }, h("div", { class: "pd-lbl" }, "Cached Symbol:"), oldCv),
            h("div", { style: "flex:1" }, h("div", { class: "pd-lbl" }, "Library Symbol:"), newCv)));
        list.select(0); show(0);
      },
      ok() { const rows = list ? list.rows() : []; finish(cands.filter((_c, i) => rows[i] && rows[i].accept === true)); },
      cancel() { finish([]); },
    });
    if (!api) finish([]);
  });
}
