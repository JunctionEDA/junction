// editor — GENERATED SOURCE MODULE (split from the former static/app.js; static/dist/editor.js is the esbuild output of web/domains/pcb/editor/index.ts — edit these modules, not the bundle).
import { newPartStudioWithBoard, openEnclosure, showInPartStudio } from "./cad-links";
import { gitRemoteSync } from "./git-remote";
import { clearPinnedRulers, pinRuler } from "./pinned-rulers";
import { toggleMinimap } from "./minimap";
import { rotateViewBy, rotateViewDialog, setViewRotation } from "./view-rotate";
import { drawOrderHandlers } from "./draw-order";
import { clearLive, toggleLiveDrc } from "./live-drc";
import { leaveSheet } from "./schnets";
import { setGroupCurrent, setToggle, setToggles, state, store } from "./appstore";
import { partMarksOn, setPartMarks } from "./part-marks";
import { commentOnAction, commentOnProject, openThreadAction, openThreadOnDoc } from "./comments";
import { chatAction, openChat, startCursorChat } from "./chat";
import { loadVersions, saveVersionDialog, versionsCommand } from "./versions";
import { showProposals } from "./proposals";
import { confirmBox } from "../dialogs/dom";
import { goToPeer } from "./project-peers";
import { enterSheet, navigateDocs, openDoc, openDocId, rootSchematic, setProjectDocs, selectItemAction, setActiveLayer, setGridPitch, setLayerVisible, switchEditor, updateGridStatus } from "./doc";
import { loadHistory, restoreCheckpoint } from "./history";
import { navigate } from "./home";
import { startLedTutorial } from "./tutorial";
import { chooseTrackWidth, chooseViaSize, chooseViaStack } from "./pcbrouting";
import { reopenLastPane, setCrosshair, setTheme, setUnitsAction, showPane, syncSchModes, toggleTheme } from "./panes";
import { contextMenuAction, openArcEditModeMenu, openGridButtonMenu, openZoneButtonMenu, openRouterModeMenu } from "./contextmenu";
import { cycleFollow, followAction, togglePresenting } from "./peers";
import { setFilter } from "./selection";
import { E } from "./state";
import { addVariant, channelPopulation, compareVariants, copyVariant, editVariantDescription, onVariantSelected, removeVariant, renameVariant } from "./variant-ops";
import { activeModule, deleteAction, orientSelected, redoLast, runModuleAction, selectAll, setTool, toolCtx, undoLast } from "./tools";
import { api, esc, setRadio, showPopover, toast } from "./util";
import { applyView, fitObjects, fitView, isSch, kicadZoom, requestRender, zoomBy, zoomStep } from "./view";
import { show3DViewer } from "./viewer3d-loader";
import { openFabOutputs } from "./fab-outputs";
import { openPlotDialog } from "./pcbdialogs/plot";
import { openGendrill } from "./pcbdialogs/gendrill";
import { openPosFile } from "./pcbdialogs/posfile";
import { openOdbpp } from "./pcbdialogs/odbpp";
import { openIpc2581 } from "./pcbdialogs/ipc2581";
import { openDrcRuleEditor } from "./pcbdialogs/drc-rule-editor";
import { showDrillGroups } from "./pcbdialogs/generated-tables";
import { openPlotSchematic } from "../dialogs/plot-schematic";
import { printDialog } from "./print";
import { importNonKicad } from "./import-nonkicad";
import { openCalculator } from "../calculator";
import { setCad } from "./cad-setting";
import { cycleNetColorMode, cycleRatsnestMode } from "./panels/appearance";
import { keyName } from "../../../shared/keys";
import type { AppAction } from "../../../shared/store";
import type { ActionAnchor, ActionHandler } from "./types";
// ---- actions (the home menu's entries and the collab items of the editor menus) ----
export async function runAction(act: string, el?: ActionAnchor) {
  const id = state.project && state.project.projectId;
  window.dispatchEvent(new CustomEvent("kc:action", { detail: { id: act } }));
  switch (act) {
    case "home": navigate("/"); break;
    // the project manager's File menu: the same things the home sidebar offers
    // from the editor these lead back to the projects page first, where their dialogs live
    case "newProject": if (state.view !== "home") navigate("/"); window.setTimeout(() => window.CollabHome?.newProject(), 0); break;
    case "joinLink": if (state.view !== "home") navigate("/"); window.setTimeout(() => window.CollabHome?.join(), 0); break;
    case "importGithub": location.href = "/github"; break;
    case "openTrash": if (!state.me) { toast("Sign in to see your Trash"); break; } navigate("/trash"); break;
    // Log Out works from anywhere, the editor included: it must not depend on the projects page being
    // on screen.  The server drops the session cookie; then the public home page.
    case "signOut":
      if (!state.me) { toast("You are not signed in"); break; }
      try { await fetch("/auth/logout", { method: "POST", credentials: "same-origin" }); } catch { /* the reload decides */ }
      location.href = "/";
      break;
    case "zoomin": zoomBy(1.25); break;
    case "zoomout": zoomBy(0.8); break;
    case "fit": fitView(); break;
    case "grid": E.gridOn = !E.gridOn; updateGridStatus(); requestRender(); break;
    case "snap": E.snapOn = !E.snapOn; updateGridStatus(); break;
    case "linemode": if (CollabTools.sch && CollabTools.sch.cycleLineMode) { CollabTools.sch.cycleLineMode(toolCtx()); syncSchModes(); } break;
    case "tab-appearance": showPane("appearance", true); break;
    case "tab-props": showPane("props", true); break;
    case "tab-peers": showPane("peers", true); break;
    case "tab-comments": showPane("comments", true); break;
    case "tab-history": showPane("history", true); break;
    case "refreshHistory": loadHistory(); break;
    case "about": showPopover("about", null, el); break;
    case "archive": if (!id) break;
      if (!state.me) { toast("Sign in to download the project"); break; }
      if (store.get().can && !store.get().can!.copy) { toast("The owner does not let viewers download this project", 4000); break; }
      location.href = `/api/projects/${id}/archive`; break;
    case "github": location.href = id ? `/p/${id}/github` : "/github"; break;
    case "gitRemote": void gitRemoteSync(); break;   // any git host over SSH or HTTPS (git-remote.ts)
    case "clone": if (!id) break; if (!state.me) { toast("Sign in to clone"); break; }
      try { const j = await api(`/api/projects/${id}/clone`, { method: "POST" }); toast("Cloned"); navigate(`/p/${j.projectId}/edit`); } catch (e) { toast("Clone failed: " + (e as Error).message, 4000); } break;
    // The share dialog (people, roles, links) is the home's React dialog; anyone in the project can open it
    // to see who has access, and only the owner can change anything.
    case "share": if (!id) break; if (!state.me) { toast("Sign in to share"); break; }
      if (window.CollabHome) window.CollabHome.openShare(id, state.project!.name); break;
    case "checkpoint": if (!id) break; saveVersionDialog(); showPane("history", true); break;   // the Save Version dialog (components/VersionHistory.tsx)
    case "kicad": showPopover("kicad", null, el); break;
  }
}

export function toggleRenderOpt(key: string, id: string) { E.renderOpts[key] = !E.renderOpts[key]; setToggle(id, !!E.renderOpts[key]); store.slice("viewport", { renderOpts: Object.assign({}, E.renderOpts) }); requestRender(); }


/**
 * ACTIONS::revert.  eeschema asks "Revert '<file>' (and all sub-sheets) to last version saved?", pcbnew "Revert '<file>'
 * to last version saved?" (IsOK: "Confirmation", Yes / No), then reloads from disk.  What Save writes here is a version
 * of the project (File > Save), so the newest saved version is restored; the state before stays in History.
 */
async function revertToSaved(): Promise<void> {
  if (E.viewOnly) { toast("View-only access"); return; }
  const sch = isSch();
  const root = sch ? rootSchematic() as { path: string } | null : null, cur = ((state as unknown as { docs?: { docId: string; path: string }[] }).docs || []).find((d) => d.docId === (state as unknown as { docId?: string }).docId);
  const file = (sch ? root && root.path : cur && cur.path) || (cur ? cur.path : "");
  if (!(await confirmBox("Confirmation", sch ? `Revert '${file}' (and all sub-sheets) to last version saved?` : `Revert '${file}' to last version saved?`, "Yes"))) return;
  try { await loadVersions(); } catch (e) { /* the list as last read */ }
  // the versions somebody saved (File > Save), not the automatic ones kept beside them
  const list = (store.get() as unknown as { versions: { list: { id: string; name: string | null; kind: string; createdAt: string }[] } }).versions.list.filter((v) => v.kind === "named");
  const last = list.slice().sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))[0];
  if (!last) { toast("This project has no saved version to revert to. Save one with File > Save.", 5000); return; }
  versionsCommand({ cmd: "restore", versionId: last.id, label: last.name ? `"${last.name}"` : "the last saved version" });
}

// Every chrome action the web editor handles, by KiCad action id (or one of ours).  An id missing here
// that maps to a tool (server/web/domains/pcb/tables.ts TOOL_MAP) activates the tool; anything else is dimmed and
// explained as desktop-only by the chrome itself.  Handlers get the anchor rect of the clicked control.
const ZONE_FILL_WARNING_KEY = "kc.dontshow.zoneFillWarning";
/** PCB_CONTROL::unfilledZoneCheck: people confuse filling zones with the display modes, so showing zone fills with
 *  an unfilled zone on the board says so for five seconds (with a "Don't show again" link). */
function unfilledZoneCheck(): void {
  try { if (localStorage.getItem(ZONE_FILL_WARNING_KEY)) return; } catch { /* no storage: the warning shows */ }
  const doc = E.kdoc as { items: Map<string, { kind: string; node: unknown[] }> } | null; if (!doc || isSch()) return;
  let unfilled = false;
  for (const it of doc.items.values()) {
    if (it.kind !== "zone" || KiCadCanvas.kid(it.node as never, "keepout") || KiCadCanvas.kid(it.node as never, "filled_polygon")) continue;
    unfilled = true; break;
  }
  if (!unfilled) return;
  const m = activeModule(), fill = m && m.actions && m.actions.zoneFillAll;
  toast(`Not all zones are filled. Use Edit > Fill All Zones (${keyName(fill && fill.key ? fill.key : "B")}) if you wish to see all fills.`, 5000,
    { text: "Don't show again", run: () => { try { localStorage.setItem(ZONE_FILL_WARNING_KEY, "1"); } catch { /* not kept */ } toast("", 1); } });
}

export const HANDLERS: Record<string, ActionHandler> = {
  selectSetRect: () => { E.selMode = "rect"; setRadio("Selection modes", "selectSetRect"); store.slice("viewport", { selMode: E.selMode }); setTool("select"); },
  selectSetLasso: () => { E.selMode = "lasso"; setRadio("Selection modes", "selectSetLasso"); store.slice("viewport", { selMode: E.selMode }); setTool("select"); },
  selectAll: () => selectAll(),
  // ours (pinned-rulers.ts): the Measure tool's ruler kept on the canvas; View > Clear Pinned Rulers
  pinRuler: () => { if (pinRuler()) requestRender(); else toast("Measure something first (Inspect > Measure Tool), then pin the ruler", 3000); },
  // ours (minimap.ts): the bird's-eye view in the canvas corner
  // ours (live-drc.ts): check the rules around each edit as it is made
  toggleLiveDrc: () => { const on = toggleLiveDrc(); toast(isSch() ? (on ? "Live duplicate references on: a reference used twice is marked as you edit" : "Live duplicate references off") : on ? "Live DRC on: rule violations are marked as you edit" : "Live DRC off", 2500); },
  // ours (draw-order.ts): stacking within a layer
  ...drawOrderHandlers,
  toggleMinimap: () => { toast(toggleMinimap() ? "Minimap on: click or drag in it to move the view" : "Minimap off", 2000); requestRender(); },
  clearPinnedRulers: () => { const n = clearPinnedRulers(); requestRender(); toast(n ? `${n} pinned ruler${n === 1 ? "" : "s"} removed` : "No rulers are pinned", 2500); },
  save: (a) => runAction("checkpoint", a), refreshHistory: () => loadHistory(),
  // File > Revert (SCH_EDITOR_CONTROL::Revert, BOARD_EDITOR_CONTROL::Revert): back to the last version saved
  revert: () => { void revertToSaved(); },
  // File > Proposed Changes: the assistant's pending proposals on this document (proposals.ts)
  collabProposals: () => { void showProposals(); },
  // Tools > Switch to Project Manager: the project manager is the projects page
  showProjectManager: () => navigate("/"),
  undo: () => undoLast(), redo: () => redoLast(), find: () => undefined, doDelete: () => deleteAction(),
  zoomRedraw: () => requestRender(), zoomInCenter: () => zoomStep(true), zoomOutCenter: () => zoomStep(false), zoomFitScreen: () => fitView(), zoomFitObjects: () => fitObjects(),
  navigateBack: () => navigateDocs(-1), navigateForward: () => navigateDocs(1), navigateUp: () => leaveSheet(),
  rotateCCW: () => orientSelected("ccw"), rotateCW: () => orientSelected("cw"), rotateCcw: () => orientSelected("ccw"), rotateCw: () => orientSelected("cw"),
  mirrorV: () => orientSelected("mv"), mirrorH: () => orientSelected("mh"),
  showPcbNew: () => switchEditor(), showEeschema: () => switchEditor(),
  showCalculatorTools: () => openCalculator(),
  toggleGrid: () => { E.gridOn = !E.gridOn; updateGridStatus(); requestRender(); }, "toggleGrid:menu": (a) => openGridButtonMenu(a), "drawZone:menu": (a) => openZoneButtonMenu(a),
  "routeSingleTrack:menu": (a) => openRouterModeMenu(a), "routeDiffPair:menu": (a) => openRouterModeMenu(a),
  // the Arc group's menu, whichever drawing mode its button shows
  "drawArcCenter:menu": (a) => openArcEditModeMenu(a), "drawArcStartEndMid:menu": (a) => openArcEditModeMenu(a), "drawArcStartEndCenter:menu": (a) => openArcEditModeMenu(a),
  "drawArcTangent:menu": (a) => openArcEditModeMenu(a), "drawArcStartDirEnd:menu": (a) => openArcEditModeMenu(a),
  millimetersUnits: () => setUnitsAction("mm", "millimetersUnits"), inchesUnits: () => setUnitsAction("in", "inchesUnits"), milsUnits: () => setUnitsAction("mil", "milsUnits"),
  cursorSmallCrosshairs: () => setCrosshair("small", "cursorSmallCrosshairs"), cursorFullCrosshairs: () => setCrosshair("full", "cursorFullCrosshairs"), cursor45Crosshairs: () => setCrosshair("45", "cursor45Crosshairs"),
  togglePolarCoords: () => { E.polarCoords = !E.polarCoords; setToggle("togglePolarCoords", E.polarCoords); store.slice("viewport", { polar: E.polarCoords }); },
  toggleHiddenPins: () => toggleRenderOpt("showHiddenPins", "toggleHiddenPins"),
  highContrastMode: () => toggleRenderOpt("highContrast", "highContrastMode"),
  padDisplayMode: () => toggleRenderOpt("outlinePads", "padDisplayMode"), viaDisplayMode: () => toggleRenderOpt("outlineVias", "viaDisplayMode"), trackDisplayMode: () => toggleRenderOpt("outlineTracks", "trackDisplayMode"),
  graphicsOutlines: () => toggleRenderOpt("sketchGraphics", "graphicsOutlines"), textOutlines: () => toggleRenderOpt("sketchText", "textOutlines"),
  zoneDisplayFilled: () => { unfilledZoneCheck(); E.renderOpts.zoneOutline = false; setToggles({ zoneDisplayFilled: true, zoneDisplayOutline: false }); store.slice("viewport", { renderOpts: Object.assign({}, E.renderOpts) }); requestRender(); },
  zoneDisplayOutline: () => { E.renderOpts.zoneOutline = true; setToggles({ zoneDisplayFilled: false, zoneDisplayOutline: true }); store.slice("viewport", { renderOpts: Object.assign({}, E.renderOpts) }); requestRender(); },
  // PCB_CONTROL::ZoneDisplayMode, zoneDisplayToggle ("Toggle Zone Display"): filled <-> outlines, without the unfilled-zones warning
  zoneDisplayToggle: () => { const outline = !E.renderOpts.zoneOutline; E.renderOpts.zoneOutline = outline; setToggles({ zoneDisplayFilled: !outline, zoneDisplayOutline: outline }); store.slice("viewport", { renderOpts: Object.assign({}, E.renderOpts) }); requestRender(); },
  ratsnestModeCycle: () => cycleRatsnestMode(), netColorModeCycle: () => cycleNetColorMode(),
  // on by default (render(): netNames !== false), so the first toggle turns them off
  showNetNames: () => { E.renderOpts.netNames = E.renderOpts.netNames === false; setToggle("showNetNames", E.renderOpts.netNames !== false); store.slice("viewport", { renderOpts: Object.assign({}, E.renderOpts) }); requestRender(); },
  flipBoard: () => toggleRenderOpt("flip", "flipBoard"),
  // ours: View > Rotate View (editor/view-rotate.ts)
  rotateViewCCW: () => rotateViewBy(90), rotateViewCW: () => rotateViewBy(-90), rotateViewAngle: () => { void rotateViewDialog(); }, resetViewRotation: () => setViewRotation(0),
  showHiddenText: () => toggleRenderOpt("showHiddenText", "showHiddenText"),
  zoneFillPreview: () => toggleRenderOpt("zoneFill", "zoneFillPreview"),
  showPadNumbers: () => { E.renderOpts.padNumbers = E.renderOpts.padNumbers === false; setToggle("showPadNumbers", E.renderOpts.padNumbers !== false); store.slice("viewport", { renderOpts: Object.assign({}, E.renderOpts) }); requestRender(); },
  clearMarkers: () => { E.markers = []; clearLive(); E.renderOpts.markers = undefined; const m = activeModule(); if (m && m.actions && m.actions.clearMarkers) { try { m.actions.clearMarkers.run(toolCtx()); } catch (e) { /* module without markers */ } } store.slice("viewport", { renderOpts: Object.assign({}, E.renderOpts) }); requestRender(); },
  plot: () => { if (isSch()) void openPlotSchematic(); else void openPlotDialog(); },
  show3DViewer: () => show3DViewer(),
  // DIALOG_PLOT set to Gerber, DIALOG_GENDRILL, DIALOG_GEN_FOOTPRINT_POSITION; the order-form package is the web's own entry
  generateGerbers: () => { void openPlotDialog({ gerber: true }); }, generateDrillFiles: () => { void openGendrill(); }, generatePosFile: () => { void openPosFile(); }, generateODBPPFile: () => { void openOdbpp(); }, generateIPC2581File: () => { void openIpc2581(); }, drcRuleEditor: () => { void openDrcRuleEditor(toolCtx() as ToolCtx); }, showDrillGroups: () => { showDrillGroups(toolCtx() as ToolCtx); },
  fabPackage: () => openFabOutputs("gerber"),
  // Junction: the part studios round this board (cad-links.ts)
  openEnclosure: () => openEnclosure(), newPartStudioWithBoard: () => newPartStudioWithBoard(), showInPartStudio: () => showInPartStudio(),
  print: () => printDialog(),
  // Preferences > Manage Symbol / Footprint Libraries (DIALOG_EDIT_LIBRARY_TABLES)
  showSymbolLibTable: () => { void import("../dialogs/lib-tables").then((m) => m.manageLibraries("symbol", { readOnly: !!E.viewOnly })); },
  showFootprintLibTable: () => { void import("../dialogs/lib-tables").then((m) => m.manageLibraries("footprint", { readOnly: !!E.viewOnly })); },
  // Preferences > Configure Paths... (DIALOG_CONFIGURE_PATHS)
  configurePaths: () => { void import("../dialogs/configure-paths").then((m) => m.configurePaths()); },
  // Tools > Variants (SCH_EDIT_FRAME::AddVariant … CopyVariant)
  addVariant: () => { if (isSch()) addVariant(); }, removeVariant: () => { if (isSch()) void removeVariant(); }, editVariantDescription: () => { if (isSch()) void editVariantDescription(); },
  renameVariant: () => { if (isSch()) void renameVariant(); }, copyVariant: () => { if (isSch()) void copyVariant(); }, compareVariants: () => { if (isSch()) void compareVariants(); }, channelPopulation: () => { if (isSch()) void channelPopulation(); },
  // Inspect > Library Drift Report (dialogs/library-drift.ts): every symbol / footprint against its library
  libraryDrift: () => { void import("../dialogs/library-drift").then((m) => m.openLibraryDrift((a) => { void runAction(a); })); },
  // the Line Modes radio: the schematic's wire modes, or the board's angle snap (PCB_ACTIONS::lineModeFree / 90 / 45)
  lineModeFree: () => { if (isSch()) CollabTools.sch!.setLineMode(toolCtx(), "free"); else runModuleAction("lineModeFree"); syncSchModes(); },
  lineMode90: () => { if (isSch()) CollabTools.sch!.setLineMode(toolCtx(), "90"); else runModuleAction("lineMode90"); syncSchModes(); },
  lineMode45: () => { if (isSch()) CollabTools.sch!.setLineMode(toolCtx(), "45"); else runModuleAction("lineMode45"); syncSchModes(); },
  showHierarchy: () => showPane("hier"), showProperties: () => showPane("props"), showLayersManager: () => showPane("appearance"), showAppearance: () => showPane("appearance"),
  showSearch: () => showPane("search"), showNetNavigator: () => showPane("netnav"), reopenLastPanel: () => { reopenLastPane(); },
  showSelectionFilter: () => showPane("filter"), showHistory: () => showPane("history"), showGitCommitPane: () => showPane("history"), showPeers: () => showPane("peers"), showComments: () => showPane("comments"),
  collabCopyLink: (a) => runAction("share", a), collabComments: () => showPane("comments", true), collabFollow: () => cycleFollow(), collabHistory: () => showPane("history", true),
  // design review (web/platform/review): KiCad's File > Compare … entries open the Compare window
  compareSchematicWithHistory: () => openCompare(), compareBoardWithHistory: () => openCompare(), collabCompare: () => openCompare(),
  compareSchematicWithFile: () => openCompare({ pickFile: true }), compareBoardWithFile: () => openCompare({ pickFile: true }),
  // File > Import > Non-KiCad Board File... / Non-KiCad Schematic...: EasyEDA files become a new online project
  openNonKicadBoard: () => importNonKicad("board"), importNonKicadSchematic: () => importNonKicad("schematic"),
  // File's collaboration block (this fork's SCH_ACTIONS / PCB_ACTIONS::collab*): Add Collaborators opens the
  // share dialog, Join Shared Project the home's join box, Vendor Parts the parts window (web/domains/pcb/parts)
  collabStartSession: (a) => runAction("share", a), collabJoinSession: () => runAction("joinLink"), collabGithub: (a) => runAction("github", a),
  ledTutorial: () => { void startLedTutorial(); },
  // Help > Search Commands and Docs...: the Ctrl/Cmd+K palette (shared/components/CommandPalette.tsx, opened by MenuBar)
  commandSearch: () => { window.dispatchEvent(new Event("junction:palette")); },
  // View > Show Part Lifecycle Warnings: the badges on symbols whose vendor part is obsolete, NRND or short of stock (part-marks.ts)
  togglePartMarks: () => { const on = !partMarksOn(); setPartMarks(on); setToggle("togglePartMarks", on); },
  collabVendorParts: () => { if (!runModuleAction("vendorParts")) toast("Vendor parts are not loaded yet"); }, collabLeaveSession: () => navigate("/"), close: () => navigate("/"),
  // Tools > External Plugins: Refresh Plugins reloads the installed list, Open Plugin Directory shows it (the plugin manager)
  pluginsReload: () => { const P = (window as unknown as { KcPlugins?: { refresh?: () => Promise<void> } }).KcPlugins; if (P && P.refresh) void P.refresh(); },
  pluginsShowFolder: () => { const P = (window as unknown as { KcPlugins?: { openManager?: (tab?: string) => void } }).KcPlugins; if (P && P.openManager) P.openManager("installed"); else toast("Plugins are not loaded yet"); },
  collabLeave: () => navigate("/"), archive: (a) => runAction("archive", a), github: (a) => runAction("github", a), gitRemote: () => runAction("gitRemote"), clone: (a) => runAction("clone", a), openInKicad: (a) => runAction("kicad", a), home: () => navigate("/"),
  theme: () => toggleTheme(), themeLight: () => setTheme("light"), themeDark: () => setTheme("dark"), themeSystem: () => setTheme("system"), about: (a) => runAction("about", a),
  // the app menu (the "Junction" title in the menu bar): places outside the current editor
  explore: () => navigate("/gallery"), connectAI: () => { location.href = "/connect"; },
  symbolLibrary: () => { if (window.KiCadLibrary) window.KiCadLibrary.openChooser("symbol", { browser: true }); },
  footprintLibrary: () => { if (window.KiCadLibrary) window.KiCadLibrary.openChooser("footprint", { browser: true }); },
  pluginManager: () => { const P = (window as unknown as { KcPlugins?: { openManager?: () => void } }).KcPlugins; if (P && P.openManager) P.openManager(); else toast("Plugins are not loaded yet"); },
  // the application menu's own entries (they were listed there but led nowhere)
  signOut: () => runAction("signOut"), newProject: () => runAction("newProject"), joinLink: () => runAction("joinLink"),
  importGithub: () => runAction("importGithub"), openTrash: () => runAction("openTrash"),
  // the home view's menu entries
  share: (a) => runAction("share", a), checkpoint: (a) => runAction("checkpoint", a), kicad: (a) => runAction("kicad", a),
  zoomin: () => zoomStep(true), zoomout: () => zoomStep(false), fit: () => fitView(), grid: () => runAction("grid"), snap: () => runAction("snap"), linemode: () => runAction("linemode"),
  "tab-appearance": () => showPane("appearance", true), "tab-props": () => showPane("props", true), "tab-peers": () => showPane("peers", true), "tab-comments": () => showPane("comments", true), "tab-history": () => showPane("history", true),
  // the project chat (chat.ts): the menu bar's Chat button toggles its pane; Alt+M speaks at the pointer
  showChat: () => showPane("chat"), "tab-chat": () => openChat(), cursorChat: () => { startCursorChat(); },
};


/** The Compare window lives in the chrome bundle; it listens for this event (web/platform/review/store.ts). */
function openCompare(detail: Record<string, unknown> = {}) { window.dispatchEvent(new CustomEvent("kc-compare", { detail })); }

/** window.CollabApp.dispatch: the chrome's intents (typed as AppAction in server/web/shared/store.ts). */
export function dispatchAction(a: AppAction) {
  if (!a || typeof a !== "object") return;
  try {
    switch (a.type) {
      case "action": {
        if (typeof a.id !== "string") return;
        if (a.id.startsWith("module:")) { runModuleAction(a.id.slice(7)); syncSchModes(); return; }
        const h = HANDLERS[a.id]; if (h) h(a.anchor || null); return;
      }
      case "setTool": setTool(a.tool); return;
      case "setGroupCurrent": setGroupCurrent(a.group, a.id); return;
      case "showPane": showPane(a.pane, a.show); return;
      case "openDoc": openDocId(a.docId); return;
      case "projectDocs": setProjectDocs(a.docs, a.open); return;
      case "enterSheet": enterSheet(a.file); return;
      case "setLayerVisible": setLayerVisible(a.key, a.visible); return;
      case "setActiveLayer": setActiveLayer(a.layer); return;
      case "setTrackWidth": chooseTrackWidth(a.index); return;
      case "setViaSize": chooseViaSize(a.index); return;
      case "setViaStack": chooseViaStack(a.index); return;
      case "setGrid": setGridPitch(a.pitch, a.index); return;
      // EDA_DRAW_FRAME::OnSelectZoom: Zoom Auto is ACTIONS::zoomFitScreen, a preset is ACTIONS::zoomPreset (a KiCad zoom factor)
      case "setZoom": if (a.zoom === "auto") fitView(); else { const cur = kicadZoom(); if (cur > 0 && Number(a.zoom) > 0) zoomBy(Number(a.zoom) / cur); } return;
      case "setVariant": onVariantSelected(a.name); return;
      case "setFilter": setFilter(a.key, a.on); return;
      case "follow": followAction(a.cid, a.cursor); return;
      case "goToPeer": goToPeer(a.docId, a.cid, openDocId); return;
      case "present": togglePresenting(); return;
      case "openThread": if (a.docId) openThreadOnDoc(a.docId, a.id); else openThreadAction(a.id); return;
      case "commentOn": commentOnAction(a); return;
      case "commentOnProject": void commentOnProject(a.body).then(a.done); return;
      case "chat": chatAction(a); return;
      case "compare": openCompare({ a: a.a, b: a.b, docId: a.docId }); return;
      case "selectItem": selectItemAction(a.id); return;
      case "restore": restoreCheckpoint(a.name); return;
      case "versions": versionsCommand(a); return;
      case "popover": store.set({ popover: a.popover || null }); return;
      case "setCad": void setCad(!!a.on); return;
      case "contextMenu": contextMenuAction(a); return;
      case "toastDone": return;
      default: console.warn("unknown chrome action", a);
    }
  } catch (e) { console.warn("chrome action failed", a, e); }
}
