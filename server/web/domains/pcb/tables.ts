// tables.ts — the static tables that used to live in kicad-ui.js: which KiCad draw actions
// map to which module tool ids, the radio groups, the menus (eeschema/menubar.cpp,
// pcbnew/menubar_pcb_editor.cpp), the labels of our own entries, the pane ↔ action map
// and the selection-filter categories (panel_*selection_filter_base).
import type { Editor } from "../../shared/store";

/** KiCad action id → web tool id (app.js's own tools or a sch-tools / pcb-tools tool). */
export const TOOL_MAP: Record<Editor, Record<string, string>> = {
  sch: { selectSetRect: "select", selectSetLasso: "select", highlightNetTool: "highlight", placeSymbol: "place", placePower: "power", drawWire: "wire", drawBus: "bus", placeBusWireEntry: "busentry",
    placeNoConnect: "noconnect", placeJunction: "junction", placeLabel: "label", placeClassLabel: "classlabel", placeGlobalLabel: "glabel",
    placeHierLabel: "hlabel", drawRuleArea: "rulearea", drawSheet: "sheet", placeSheetPin: "sheetpin", placeSchematicText: "text", drawTextBox: "textbox", drawTable: "table",
    drawRectangle: "rect", drawCircle: "circle", drawEllipse: "ellipse", drawEllipseArc: "ellipse_arc", drawArc: "arc", drawArcCenter: "arc", drawArcStartEndMid: "arc", drawArcStartEndCenter: "arc", drawArcTangent: "arc", drawArcStartDirEnd: "arc", drawBezier: "bezier", drawPolygon: "polygon", drawLines: "lines", placeImage: "image",
    deleteTool: "delete", zoomTool: "zoomtool" },   // ACTIONS::measureTool is PCB_VIEWER_TOOLS' (and gerbview's): eeschema has none
  pcb: { selectSetRect: "select", selectSetLasso: "select", routeSingleTrack: "route", routeDiffPair: "routediff", tuneSingleTrack: "tunesingle", tuneDiffPair: "tunediff", tuneSkew: "tuneskew", drawVia: "via", placeViaStack: "viastack", routerSpreadTracks: "spread", drawZone: "zone", drawCopperThievingZone: "thievingzone", drawViaStitchArea: "viastitch", drawRuleArea: "rulearea", drawLine: "gline", drawArc: "garc", drawArcCenter: "garc", drawArcStartEndMid: "garc", drawArcStartEndCenter: "garc", drawArcTangent: "garc", drawArcStartDirEnd: "garc", drawRectangle: "grect",
    placePoint: "placepoint", placeSubGrid: "subgrid", drawCircle: "gcircle", drawEllipse: "gellipse", drawEllipseArc: "gellipsearc", drawPolygon: "gpoly", drawBezier: "gcurve", placeReferenceImage: "image", placeText: "gtext", placeBarcode: "barcode", drawTextBox: "gtextbox", drawTable: "table",
    drawAlignedDimension: "dimaligned", drawOrthogonalDimension: "dimortho", drawCenterDimension: "dimcenter", drawRadialDimension: "dimradial", drawLeader: "leader",
    deleteTool: "delete", measureTool: "measure", zoomTool: "zoomtool", gridSetOrigin: "gridorigin", drillOrigin: "drillorigin",
    // the footprint editor's PAD_TOOL and anchor (pcb-tools/pad-tool.ts); FPEDIT_ONLY keeps them out of the board editor
    placePad: "pad", placeThtPad: "padtht", placeSmdPad: "padsmd", placeNpthPad: "padnpth", placePasteAperturePad: "padpaste", setAnchor: "anchor",
    // MICROWAVE_TOOL (pcb-tools/microwave.ts); FPEDIT_BLOCKED keeps them out of the footprint editor
    microwaveCreateGap: "mwgap", microwaveCreateStub: "mwstub", microwaveCreateStubArc: "mwstubarc", microwaveCreateFunctionShape: "mwshape", microwaveCreateLine: "mwline" },
};
/** The collab tools app.js keeps at the foot of the draw toolbar. */
export const EXTRA_TOOLS: { id: string; tool: string; name: string; key: string; glyph: string }[] = [
  { id: "collabComment", tool: "comment", name: "Add comment", key: "Alt+C", glyph: "<path d='M4 5h16v11H9l-5 4z'/>" },
  { id: "collabFollow", tool: "follow", name: "Follow a collaborator", key: "", glyph: "<circle cx='12' cy='8' r='4'/><path d='M4 21a8 8 0 0116 0'/>" },
  { id: "pan", tool: "pan", name: "Pan the view", key: "", glyph: "<path d='M8 13V6a1.5 1.5 0 013 0v5M11 11V4a1.5 1.5 0 013 0v7M14 11V6a1.5 1.5 0 013 0v8a5 5 0 01-10 0v-2a1.5 1.5 0 013 0'/>" },
];
export function toolFor(editor: Editor | null, actionId: string): string | null {
  const extra = EXTRA_TOOLS.find((e) => e.id === actionId); if (extra) return extra.tool;
  return editor ? TOOL_MAP[editor][actionId] || null : null;
}

/** Toolbar radio groups whose "on" state app.js owns. */
export const RADIO: Record<string, string[]> = {
  Units: ["millimetersUnits", "inchesUnits", "milsUnits"],
  "Crosshair modes": ["cursorSmallCrosshairs", "cursorFullCrosshairs", "cursor45Crosshairs"],
  "Line modes": ["lineModeFree", "lineMode90", "lineMode45"],
  "Selection modes": ["selectSetRect", "selectSetLasso"],
};

/**
 * A menu entry: "-" a separator, an action id ("save"), an action with KiCad's menu-specific label
 * ("exportNetlist|Netlist..."), a module-only command ("module:clearAnnotation") or a sub-menu [title, entries].
 * A "&" in a title marks its mnemonic, as in the wxWidgets labels these are copied from.
 */
export type MenuEntry = string | [string, MenuEntry[]];
// The menus of eeschema/menubar.cpp, pcbnew/menubar_pcb_editor.cpp (project mode) and menubar_footprint_editor.cpp,
// entry for entry, and nothing more: the commands KiCad offers only from the toolbars, the context menus, the
// hotkeys and the Appearance panel stay there (crosshair, polar coordinates and local origin on the left toolbar and
// Space; ratsnest, net names and pad numbers on the left toolbar and the Appearance panel; the item commands in
// the selection's context menu).
// File's collaboration block, as this fork's KiCad menus have it (eeschema/menubar.cpp:151-161, menubar_pcb_editor.cpp:199-209)
const COLLAB_FILE: MenuEntry[] = ["collabStartSession", "collabJoinSession", "collabCopyLink", "collabComments", "collabProposals", "collabFollow", "collabHistory", "collabCompare", "collabGithub", "collabVendorParts", "collabLeaveSession"];
// EDA_BASE_FRAME::AddStandardHelpMenu
const HELP_MENU: MenuEntry[] = ["junctionDocs", "commandSearch", "-", "help", "gettingStarted", "ledTutorial", "listHotKeys", "getInvolved", "reportBug", "recordBugReport", "contactSupport", "-", "about"];
const LANG_MENU: MenuEntry = ["Set Language", ["languageEnglish"]];
// Tools > External Plugins: the plugins' own actions join it above a separator (plugins/PluginUi.tsx, AddApiPluginMenuItems)
const PLUGINS_MENU: MenuEntry = ["External Plugins", ["pluginsReload", "pluginsShowFolder"]];
/** Module commands a later bundle adds to CollabTools.<m>.actions once it loads (web/domains/pcb/parts adds the vendor parts
 *  entries), so the tool modules themselves do not carry them. */
export const LATE_MODULE_ACTIONS = new Set<string>(["vendorParts", "importPadDelays", "importGerbers", "vendorLibraries", "vendorBom", "manufacturingChecks", "clearanceMatrix", "constraintManager", "tuneMatchGroup", "generateAssemblyDrawing", "drawingEditor", "reliabilityAnalysis", "fanoutBga", "projectReleases", "requirements", "optimizeSwaps", "retraceSelected", "testpointManager", "enclosureFromBoard", "reuseLayout", "layoutCandidates", "queryBatchEdit", "panelize", "bodyClearance", "designRuleSets", "boardInsightHud", "timingVision", "dynamicShapeVoiding", "rigidFlexSetup", "hdiSetup", "drawFlexRegion", "drawBendArea", "drawStiffener", "embeddedSetup", "drawCavity", "placeOnInnerLayer", "returnToSurface", "mcadExchange", "mcadImport", "signalHarnesses", "placeHarnessConnector", "printedElectronics", "databaseLibraries", "projectSecrets", "plmWebhooks", "arInspect", "routePlanner", "mainPathView"]);

export const MENUS: Record<Editor, [string, MenuEntry[]][]> = {
  sch: [
    ["&File", ["save", "saveCurrSheetCopyAs", "revert", "-",
      ["Import", ["importNonKicadSchematic|Non-KiCad Schematic...", "importFPAssignments|Footprint Assignments...", "importGraphics|Graphics..."]],
      ["Export", ["drawSheetOnClipboard|Drawing to Clipboard", "exportNetlist|Netlist...", "exportSymbolsToLibrary|Symbols...", "exportForOlderVersion|For Older KiCad Version..."]],
      "-", ...COLLAB_FILE, "-", "compareSchematicWithFile", "compareSchematicWithHistory|Compare Schematic with History...", "module:projectReleases", "module:plmWebhooks", "module:databaseLibraries", "module:projectSecrets", "-", "schematicSetup", "-", "pageSettings", "print", "plot", "-", "close"]],
    // eeschema/menubar.cpp: the Edit menu ends at Attributes; the item commands live in the context menus and hotkeys
    ["&Edit", ["undo", "redo", "-", "cut", "copy", "copyAsText", "paste", "pasteSpecial", "doDelete", "-",
      "selectAll", "unselectAll", "-",
      "find", "findAndReplace", "-", "deleteTool", "editTextAndGraphics", "changeSymbols", "editPageNumber",
      ["Attributes", ["setExcludeFromSim", "setExcludeFromBOM", "setExcludeFromBoard", "setExcludeFromPosFiles", "setDNP"]],
      // Junction: Align and Distribute in the menubar too (Figma's twelve align and eight distribute modes), so Ctrl/Cmd+K finds them
      ["Align and Distribute", ["module:alignLeft|Align to Left", "module:alignCenterX|Align to Horizontal Center", "module:alignRight|Align to Right", "module:alignTop|Align to Top", "module:alignCenterY|Align to Vertical Center", "module:alignBottom|Align to Bottom",
        "-", "module:alignGroupLeft", "module:alignGroupCenterX", "module:alignGroupRight", "module:alignGroupTop", "module:alignGroupCenterY", "module:alignGroupBottom",
        "-", "module:distributeHCenters", "module:distributeH", "module:distributeVCenters", "module:distributeV", "module:distributeLeft", "module:distributeRight", "module:distributeTop", "module:distributeBottom"]]]],
    ["&View", [["Panels", ["showProperties", "showGitCommitPane", "showSearch", "showHierarchy", "showNetNavigator", "showDesignBlockPanel|Design Blocks", "showRemoteSymbolPanel|Remote Symbols", "-", "showPeers", "showComments"]], "reopenLastPanel",
      "-", "showSymbolBrowser", "-", "zoomInCenter", "zoomOutCenter", "zoomFitScreen", "zoomFitObjects", "zoomFitSelection", "zoomTool", "zoomRedraw",
      "-", "navigateBack", "navigateUp", "navigateForward", "navigatePrevious", "navigateNext",
      "-", "toggleHiddenPins", "toggleHiddenFields", "toggleDirectiveLabels", "toggleERCErrors", "toggleERCWarnings", "toggleERCExclusions", "markSimExclusions", "toggleOPVoltages", "toggleOPCurrents", "togglePinAltIcons", "togglePartMarks|Show Part Lifecycle Warnings", "-", "toggleMinimap"]],
    ["&Place", ["placeSymbol", "placePower", "drawWire", "drawBus", "placeBusWireEntry", "placeNoConnect", "placeJunction", "placeLabel", "placeGlobalLabel", "placeClassLabel", "drawRuleArea", "module:placeHarnessConnector",
      "-", "placeHierLabel", "drawSheet", "placeSheetPin", "syncAllSheetsPins", "importSheet",
      "-", "placeSchematicText", "drawTextBox", "drawTable", "drawRectangle", "drawCircle", "drawEllipse", "drawEllipseArc", "drawArc", "drawBezier", "drawPolygon", "drawLines", "placeImage"]],
    ["&Inspect", ["showBusSyntaxHelp", "-", "runERC", "toggleLiveDrc|Live Duplicate References", "prevMarker", "nextMarker", "excludeMarker", "-", "diffSymbol", "libraryDrift|Library Drift Report...", "-", "showSimulator|Simulate", "classicSimulator", "module:reliabilityAnalysis", "module:requirements"]],
    ["&Tools", ["updatePcbFromSchematic", "showPcbNew", "showProjectManager", "showCalculatorTools", "-", "showSymbolEditor", "updateSymbols", "-", "rescueSymbols", "remapSymbols",
      "-", "editSymbolFields", "editSymbolLibraryLinks", "-", "annotate", "incrementAnnotations", "-", "assignFootprints", "generateBOM", "generateBOMLegacy",
      // the web's vendor parts (LCSC, Mouser, DigiKey, Farnell) and saved part libraries
      "-", "module:vendorParts", "module:vendorLibraries", "module:vendorBom",
      "-", "updateSchematicFromPcb", "-", "createNetChain", "module:signalHarnesses", "-",
      ["Variants", ["addVariant", "removeVariant", "editVariantDescription", "renameVariant", "copyVariant", "-", "compareVariants|Compare Variants...", "channelPopulation|Per-Channel Population..."]], "-", PLUGINS_MENU]],
    ["P&references", ["configurePaths", "showSymbolLibTable", "showDesignBlockLibTable", "openPreferences", "-", LANG_MENU]],
    ["&Help", HELP_MENU],
  ],
  pcb: [
    ["&File", ["appendBoard", "compareBoardWithFile", "compareBoardWithHistory|Compare Board with History...", "module:projectReleases", "module:plmWebhooks", "module:databaseLibraries", "module:projectSecrets", "-", "save", "saveCopy", "revert", "-", "rescueAutosave", "-",
      ["Import", ["importNetlist|Netlist...", "importSpecctraSession|Specctra Session...", "placeImportedGraphics|Graphics...", "openNonKicadBoard", "module:importGerbers|Gerber Files...", "module:mcadImport", "module:importPadDelays|Pad-to-Die Delays..."]],
      ["Export", ["exportSpecctraDSN|Specctra DSN...", "exportForOlderVersion|For Older KiCad Version...", "exportGenCAD|GenCAD...", "exportVRML|VRML...", "exportIDF|IDFv3...", "module:mcadExchange", "exportSTEP|STEP/GLB/BREP/XAO/PLY/STL...", "exportCmpFile|Footprint Association (.cmp) File...", "exportHyperlynx|Hyperlynx...",
        "-", "exportFootprints|Footprints..."]],
      ["Fabrication Outputs", ["generateGerbers", "generateDrillFiles", "generateIPC2581File", "generateODBPPFile", "generatePosFile", "generateReportFile", "generateD356File", "generateBOM", "generateBOMLegacy", "-", "module:generateAssemblyDrawing", "module:drawingEditor", "module:panelize"]],
      // the web's one-click fabrication package, beside KiCad's submenu rather than in it
      "fabPackage",
      "-", ...COLLAB_FILE, "-", "boardSetup", "-", "pageSettings", "print", "plot", "-", "close"]],
    ["&Edit", ["undo", "redo", "-", "cut", "copy", "paste", "pasteSpecial", "doDelete", "-", ["&Select", ["selectAll", "unselectAll"]],
      "-", "find", "findByProperties", "module:queryBatchEdit", "-", "extendGraphic", "trimGraphic", "editTracksAndVias", "editTextAndGraphics", "mirrorInteractive", "editTeardrops", "changeFootprints", "swapLayers", "gridOrigin", "alignHolesToCentres", "module:toggleFootprintShove",
      "-", "zoneFillAll", "zoneUnfillAll", "regenerateAllTuning", "-", "deleteTool", "globalDeletions",
      // Junction: stacking within a layer (editor/draw-order.ts)
      "-", ["Draw &Order", ["bringToFront", "bringForward", "sendBackward", "sendToBack"]],
      // Junction: Align and Distribute in the menubar too (Figma's twelve align and eight distribute modes), so Ctrl/Cmd+K finds them
      "-", ["Align and Distribute", ["module:alignLeft|Align to Left", "module:alignCenterX|Align to Horizontal Center", "module:alignRight|Align to Right", "module:alignTop|Align to Top", "module:alignCenterY|Align to Vertical Center", "module:alignBottom|Align to Bottom",
        "-", "module:alignGroupLeft", "module:alignGroupCenterX", "module:alignGroupRight", "module:alignGroupTop", "module:alignGroupCenterY", "module:alignGroupBottom",
        "-", "module:distributeHCenters", "module:distributeH", "module:distributeVCenters", "module:distributeV", "module:distributeLeft", "module:distributeRight", "module:distributeTop", "module:distributeBottom",
        "-", "module:measureBetween"]]]],
    ["&View", [["Panels", ["showProperties", "showSearch", "showLayersManager", "showNetInspector", "showConstraintsPanel", "showGitCommitPane", "showDesignBlockPanel|Design Blocks", "-", "showPeers", "showComments"]], "reopenLastPanel",
      "-", "showFootprintBrowser", "show3DViewer", ["Mechanical", ["openEnclosure", "newPartStudioWithBoard"]], "-", "zoomInCenter", "zoomOutCenter", "zoomFitScreen", "zoomFitObjects", "zoomFitSelection", "zoomTool", "zoomRedraw", "-",
      ["&Drawing Mode", ["zoneDisplayFilled", "zoneDisplayOutline", "-", "padDisplayMode", "viaDisplayMode", "trackDisplayMode", "-", "graphicsOutlines", "textOutlines"]],
      ["&Contrast Mode", ["highContrastMode", "layerAlphaDec", "layerAlphaInc"]],
      "flipBoard", ["Rotate View", ["rotateViewCCW", "rotateViewCW", "-", "rotateViewAngle", "resetViewRotation"]], "toggleMinimap", "pinRuler", "clearPinnedRulers", "module:boardInsightHud", "module:timingVision", "module:dynamicShapeVoiding", "module:mainPathView"]],
    ["&Place", ["placeFootprint", "module:sketchPlace", "drawVia", "placeViaStack", "makeViaStack", "module:hdiSetup", "module:placeStarNetTie", "module:placeFreePad", "drawZone", "drawCopperThievingZone", "drawRuleArea",
      ["Rigid-Flex", ["module:rigidFlexSetup", "-", "module:drawFlexRegion", "module:drawBendArea", "module:drawStiffener"]],
      ["Embedded Components", ["module:embeddedSetup", "-", "module:drawCavity", "module:placeOnInnerLayer", "module:returnToSurface"]],
      ["Draw Microwave Shapes", ["microwaveCreateLine", "microwaveCreateGap", "microwaveCreateStub", "microwaveCreateStubArc", "microwaveCreateFunctionShape"]],
      "-", "drawLine", "drawArc", "drawRectangle", "drawCircle", "drawEllipse", "drawEllipseArc", "drawPolygon", "drawBezier", "placeReferenceImage", "placeText", "drawTextBox", "drawTable", "placePoint", "placeBarcode", "-",
      ["Draw Dimensions", ["drawOrthogonalDimension", "drawAlignedDimension", "drawCenterDimension", "drawRadialDimension", "drawLeader"]],
      ["Geometric Constraints", ["addConstraintParallel", "addConstraintPerpendicular", "addConstraintEqualLength", "addConstraintCollinear", "addConstraintAngular", "addConstraintTangent",
        "addConstraintHorizontal", "addConstraintVertical", "addConstraintFixedLength", "addConstraintConcentric", "addConstraintEqualRadius", "addConstraintFixedRadius", "addConstraintArcAngle",
        "addConstraintCoincident", "addConstraintPointOnLine", "addConstraintMidpoint", "addConstraintSymmetric", "addConstraintFixedPosition", "-", "removeConstraints"]],
      "-", "placeCharacteristics", "placeStackup", "placeDrillChart", "placeDrillMap", "-", "drillOrigin", "drillResetOrigin", "gridSetOrigin", "gridResetOrigin", "-", "placeSubGrid", "-",
      ["Auto-Place Footprints", ["autoplaceOffboardComponents", "autoplaceSelectedComponents"]]]],
    ["Ro&ute", ["selectLayerPair", "-", "routeSingleTrack", "routeDiffPair", "module:sketchRoute", "module:routeBus", "module:routePlanner", "module:routeMultiple", "module:activeRoute", "module:activeRouteGuide", "module:activeRouteSettings", "routerSpreadTracks", "-", "tuneSingleTrack", "tuneDiffPair", "tuneSkew", "module:tuneMatchGroup", "-", "module:retraceSelected", "module:fanoutBga", "module:assignNetTool", "-", "routerSettingsDialog"]],
    ["&Inspect", ["boardStatistics", "emSimulation", "signalIntegrity", "powerIntegrity", "thermalMap", "thermal3d", "analyzePoint", "module:arInspect", "measureTool", "-", "runDRC", "toggleLiveDrc", "prevMarker", "nextMarker", "excludeMarker", "-", "inspectClearance", "inspectConstraints", "showFootprintAssociations", "diffFootprint", "libraryDrift|Library Drift Report...", "offGridItems", "module:alignToGrid", "-", "module:manufacturingChecks", "module:clearanceMatrix", "module:constraintManager", "module:bodyClearance", "module:designRuleSets", "module:reliabilityAnalysis", "module:requirements"]],
    ["&Tools", ["updatePcbFromSchematic", "showEeschema", "showProjectManager", "showCalculatorTools", "-", "drcRuleEditor", "showDrillGroups", "-", "showFootprintEditor", "updateFootprints", "migrate3DModels", "editFootprintFields",
      "-", "module:vendorParts", "module:vendorLibraries", "module:vendorBom",
      "-", "zonesManager", "module:printedElectronics", "module:testpointManager", "module:enclosureFromBoard", "module:reuseLayout", "module:layoutCandidates", "-", "cleanupTracksAndVias", "removeUnusedPads", "cleanupGraphics", "repairBoard", "-", "collect3DModels", "-", "boardReannotate", "module:optimizeSwaps", "updateSchematicFromPcb",
      ["Multi-Channel", ["generatePlacementRuleAreas", "expandToMatchingTopology", "expandToLargestTopology", "repeatLayout", "updateLinkedLayouts", "unlinkLayout"]],
      // the web's own autorouter and placer are external tools, listed like the API plugins' actions above KiCad's two entries
      "-", ["External Plugins", ["module:autoroute", "module:autoplace", "-", "pluginsReload", "pluginsShowFolder"]]]],
    ["P&references", ["configurePaths", "showFootprintLibTable", "showDesignBlockLibTable", "openPreferences", "-", LANG_MENU]],
    ["&Help", HELP_MENU],
  ],
};
/** The Footprint Editor's menu bar (pcbnew/menubar_footprint_editor.cpp), in its order. */
export const FPEDIT_MENUS: [string, MenuEntry[]][] = [
  ["&File", ["newLibrary", "addLibrary", "newFootprint", "createFootprint", "createFootprintFromDatasheet", "editLibFpInFpEditor", "-", "save", "saveAs", "revert", "-",
    ["Import", ["importFootprint|Footprint...", "importPackedLibrary|Packed Library...", "placeImportedGraphics|Graphics...", "module:importPadDelays|Pad-to-Die Delays..."]],
    ["Export", ["exportFootprint|Footprint...", "exportFootprintAsSVG|Footprint as &SVG...", "exportFootprintAsPNG|View as &PNG...", "-", "exportPackedLibrary|Library as Packed File..."]],
    "-", "compareFpLibraryWithFile", "-", "footprintProperties", "-", "print", "-", "close"]],
  ["&Edit", ["undo", "redo", "-", "cut", "copy", "paste", "doDelete", "duplicate", "-", ["&Select", ["selectAll", "unselectAll"]], "-",
    "editTextAndGraphics", "mirrorInteractive", "showLibFootprintFieldsTable", "padTable", "extendGraphic", "trimGraphic", "enumeratePads", "gridOrigin"]],
  ["&View", [["Panels", ["showProperties", "showLibraryTree", "showLayersManager"]], "-",
    "nextFootprintTab", "prevFootprintTab", "closeFootprintTab", "-", "showFootprintBrowser", "show3DViewer", "-",
    "zoomInCenter", "zoomOutCenter", "zoomFitScreen", "zoomTool", "zoomRedraw", "-",
    ["&Drawing Mode", ["padDisplayMode", "graphicsOutlines", "textOutlines"]],
    ["&Contrast Mode", ["highContrastMode", "layerAlphaDec", "layerAlphaInc"]],
    "flipBoard", ["Rotate View", ["rotateViewCCW", "rotateViewCW", "-", "rotateViewAngle", "resetViewRotation"]]]],
  ["&Place", ["placePad", "drawRuleArea", "-", "drawLine", "drawArc", "drawRectangle", "drawCircle", "drawEllipse", "drawEllipseArc", "drawPolygon", "drawBezier", "placeReferenceImage", "placeText", "drawTextBox", "drawTable", "placePoint", "placeBarcode", "-",
    "drawOrthogonalDimension", "drawAlignedDimension", "drawCenterDimension", "drawRadialDimension", "drawLeader", "-", "setAnchor", "gridSetOrigin", "-", "gridResetOrigin"]],
  ["&Inspect", ["measureTool", "-", "checkFootprint", "showFootprintUsers", "whereUsedFootprint|Where Used and Revisions...", "-", "showDatasheet"]],
  ["&Tools", ["loadFpFromBoard", "saveFpToBoard", "-", "cleanupGraphics", "repairFootprint", "-", PLUGINS_MENU]],
  ["P&references", ["configurePaths", "showFootprintLibTable", "openPreferences", "-", LANG_MENU]],
  ["&Help", HELP_MENU],
];
/** Actions only the Footprint Editor runs: the board editor's hotkeys skip them (Ctrl+N stays New there). */
export const FPEDIT_ONLY = new Set(["newLibrary", "addLibrary", "newFootprint", "createFootprint", "createFootprintFromDatasheet", "editLibFpInFpEditor", "saveAs", "footprintProperties", "importFootprint", "exportFootprint", "importPackedLibrary", "exportPackedLibrary",
  "exportFootprintAsSVG", "exportFootprintAsPNG", "compareFpLibraryWithFile", "showLibFootprintFieldsTable", "padTable", "enumeratePads", "showLibraryTree", "nextFootprintTab", "prevFootprintTab", "closeFootprintTab",
  "placePad", "placeThtPad", "placeSmdPad", "placeNpthPad", "placePasteAperturePad", "setAnchor", "checkFootprint", "showFootprintUsers", "loadFpFromBoard", "saveFpToBoard", "repairFootprint",
  "explodePad", "recombinePad", "pushPadSettings", "copyPadSettings", "applyPadSettings", "defaultPadProperties", "deleteFootprint", "renameFootprint"]);
/** Board-only actions the Footprint Editor does not have (its tools and menus leave them out; their hotkeys do nothing there). */
export const FPEDIT_BLOCKED = new Set(["getAndPlace", "routeSingleTrack", "routeDiffPair", "tuneSingleTrack", "tuneDiffPair", "tuneSkew", "drawVia", "placeViaStack", "makeViaStack", "routerSpreadTracks", "drawZone", "drawCopperThievingZone", "drawViaStitchArea", "drillOrigin", "placeFootprint",
  "runDRC", "zoneFillAll", "zoneUnfillAll", "zoneFill", "zoneUnfill", "showRatsnest", "editFpInFpEditor", "editLibFpInFpEditor_board", "updateFootprint", "changeFootprint", "boardSetup", "selectLayerPair",
  "trackWidthInc", "trackWidthDec", "viaSizeInc", "viaSizeDec", "updatePcbFromSchematic", "showEeschema", "highlightNet", "clearHighlight", "toggleNetHighlight", "toggleLastNetHighlight",
  "microwaveCreateGap", "microwaveCreateStub", "microwaveCreateStubArc", "microwaveCreateFunctionShape", "microwaveCreateLine",
  "placeCharacteristics", "placeStackup", "placeDrillChart", "placeDrillMap", "showDrillGroups"]);

/** The icon KiCad gives a sub-menu (ACTION_MENU::SetIcon in the menubars and the tools' context menus), by its title. */
export const SUBMENU_ICONS: Record<string, string> = { Mechanical: "three_d", Import: "import", Export: "export_file", "Fabrication Outputs": "fabrication", "Set Language": "language", "Drawing Mode": "add_zone", "Rotate View": "rotate_ccw", "Contrast Mode": "contrast_mode",
  "Draw Microwave Shapes": "mw_add_line", "Draw Dimensions": "add_aligned_dimension", "Geometric Constraints": "measurement", "Auto-Place Footprints": "mode_module", "Multi-Channel": "mode_module",
  "External Plugins": "puzzle_piece", "Zone Priority": "swap", Zones: "add_zone", Locking: "locked", "Net Inspection Tools": "show_ratsnest", Grouping: "group", "Symbol Unit": "component_select_unit",
  "Positioning Tools": "special_tools", Routing: "special_tools", "Align/Distribute": "align_items", Align: "align_items", "Create from Selection": "convert", Units: "unit_mm", "Text Justification": "text_align_left" };
/** Entries KiCad adds with ACTION_MENU::CHECK (plus the web's own toggles): they carry a checkmark when on. */
export const MENU_CHECKS = new Set(["module:boardInsightHud", "module:timingVision", "module:dynamicShapeVoiding", "showProperties", "showSearch", "showHierarchy", "showNetNavigator", "showDesignBlockPanel", "showRemoteSymbolPanel", "showLayersManager", "showNetInspector", "showConstraintsPanel",
  "showSelectionFilter", "showHistory", "showGitCommitPane", "showPeers", "showComments", "showAppearance", "ratsnestLineMode",
  "toggleHiddenPins", "toggleHiddenFields", "toggleDirectiveLabels", "toggleERCErrors", "toggleERCWarnings", "toggleERCExclusions", "markSimExclusions", "toggleOPVoltages", "toggleOPCurrents", "togglePinAltIcons", "togglePartMarks",
  "setExcludeFromSim", "setExcludeFromBOM", "setExcludeFromBoard", "setExcludeFromPosFiles", "setDNP", "toggleAnnotateAuto",
  "zoneDisplayFilled", "zoneDisplayOutline", "padDisplayMode", "viaDisplayMode", "trackDisplayMode", "graphicsOutlines", "textOutlines", "highContrastMode", "flipBoard",
  "toggleGrid", "inchesUnits", "milsUnits", "millimetersUnits", "cursorFullCrosshairs", "togglePolarCoords", "showRatsnest", "showNetNames", "showPadNumbers", "showHiddenText", "zoneFillPreview", "languageEnglish", "themeLight", "themeDark", "themeSystem"]);
/**
 * A KiCad menu id whose command the tool module publishes under another name (CollabTools.<editor>.actions): the
 * entry keeps KiCad's id, label, icon and hotkey and runs the module's action.
 */
export const MODULE_ALIAS: Record<Editor, Record<string, string>> = {
  sch: { rotateCCW: "rotateSelection", rotateCW: "rotateSelectionCW", mirrorH: "mirrorSelectionX", mirrorV: "mirrorSelectionY", repeatDrawItem: "repeatLast", autoplaceFields: "autoplace",
    editSymbolFields: "fieldsTable",
    showDatasheet: "showDatasheet" },   // the schematic's Show Datasheet is the module's (the board's and the Footprint Editor's handler is not asked)   // syncAllSheetsPins is the dialog (dialogs/sync-pins.ts), not the module's quick sync of the selected sheet
  pcb: { flip: "flipSelection", rotateCcw: "rotateSelection", rotateCw: "rotateSelectionCw", mirrorH: "mirrorH", mirrorV: "mirrorV", moveExact: "moveExactly", showNetInspector: "netInspector",
    distributeHorizontallyGaps: "distributeH", distributeVerticallyGaps: "distributeV", distributeHorizontallyCenters: "distributeHCenters", distributeVerticallyCenters: "distributeVCenters" },
};
/** PCB_ACTIONS::layerInner1..30 ("Switch to Inner Layer N"): hotkey-only, no menubar entry (LayerIDToAction). */
export const INNER_LAYER_ACTIONS: string[] = Array.from({ length: 30 }, (_, i) => "layerInner" + (i + 1));
/** Module action ids that only repeat another one (the same command under a second name), or that KiCad offers only in a context menu: never listed on their own. */
export const MODULE_DUPLICATES: Record<Editor, string[]> = {
  sch: ["highlightNet",
    // Clear Annotation is the Annotate dialog's button and Annotate Automatically the left toolbar's toggle: KiCad's Tools menu has neither
    "clearAnnotation", "toggleAnnotateAuto",
    // the arc tool's modes: the Arc toolbar group and EE_GRAPHIC_TOOL's context menu while Draw Arcs runs; / and Alt+/ act on the arc in progress
    "drawArcCenter", "drawArcStartEndMid", "drawArcStartEndCenter", "drawArcTangent", "drawArcStartDirEnd", "arcPosture", "cycleArcDrawMode",
    // commands KiCad's menubar does not list: the selection's context menus and their hotkeys carry them
    "duplicate", "repeatLast", "increment", "decrement", "incrementPrimary", "decrementPrimary", "incrementSecondary", "decrementSecondary", "selectConnection", "selectNode", "nextNetItem", "previousNetItem",
    "rotateSelection", "rotateSelectionCW", "mirrorSelectionX", "mirrorSelectionY", "swap", "moveExactly",
    "alignToGrid", "alignTop", "alignBottom", "alignLeft", "alignRight", "alignCenterX", "alignCenterY",
    "editReference", "editValue", "editFootprint", "autoplace", "showDatasheet", "nextUnit", "previousUnit", "placeNextSymbolUnit", "cycleBodyStyle",
    "pointEditorAddCorner", "pointEditorRemoveCorner", "cycleArcEditMode",   // SCH_POINT_EDITOR's context menu entries
    "groupProperties",   // ACTIONS::groupProperties: Properties / E on a group (SCH_EDIT_TOOL::Properties), in no menu
    "toLabel", "toGLabel", "toHLabel", "toDLabel", "toText", "toTextBox", "breakWire", "slice", "unfoldBus", "syncSheetPins", "cleanupSheetPins",
    "lock", "unlock", "toggleLock", "clearHighlight",
    // the ERC dialog's Delete All Markers button (DIALOG_ERC::OnDeleteAllClick); eeschema's Inspect menu has no entry
    "clearMarkers"],
  pcb: ["skip",   // Tab while moving individually: the move's own command
    // the selected tracks' width / via size form: Edit Track & Via Properties is DIALOG_GLOBAL_EDIT_TRACKS_AND_VIAS now
    "changeTrackWidth",
    // context menus only (board_editor_control.cpp ZONE_CONTEXT_MENU, the selection tool's menu, EDIT_TOOL's menu)
    "getAndPlace", "copyWithReference", "drawZoneCutout", "drawSimilarZone",
    // BOARD_EDITOR_CONTROL::AssignNetclass (the selection menu) and ACTIONS::groupProperties (Properties / E on a group: OnEditItemRequest)
    "assignNetClass", "groupProperties",
    // ROUTER_TOOL's context menu (router_tool.cpp:700-708) and the selection tool's (unrouteSegment)
    "routerAttemptFinish", "routerContinueFromEnd", "routerRouteSelected", "routerRouteSelectedFromEnd", "routerAutorouteSelected", "routerOptimizeSelected", "unrouteSegment", "cancelCurrentItem",
    // PCB_CONTROL's hotkey-only cycles (Shift+V, Shift+S) and the two snap modes they flip between
    "layerPairPresetsCycle", "magneticSnapToggle", "magneticSnapActiveLayer", "magneticSnapAllLayers",
    "duplicateIncrement",   // Duplicate and Increment: a hotkey (Ctrl+Shift+D) and the selection menu, in no menu bar
    // EDIT_TOOL::Increment: ACTIONS::increment and its primary / secondary forms, hotkey-only (and Shift+Alt / Ctrl+Alt wheel)
    "increment", "incrementPrimary", "decrementPrimary", "incrementSecondary", "decrementSecondary",
    // PCB_SELECTION_TOOL's context menu only: Enter Group / Leave Group
    "enterGroup", "leaveGroup",
    // the selection tool's Select sub-menu and the Net Chains... sub-menu (PCB_SELECTION_TOOL / BOARD_INSPECTION_TOOL context menus)
    "selectNetChain", "highlightNetChain",
    "highlightNetSelection", "cleanupTracks", "pack", "zoneFill", "zoneUnfill", "pointEditorAddCorner", "pointEditorRemoveCorner", "pointEditorChamferCorner", "pointEditorMoveCorner", "pointEditorMoveMidpoint",
    // the interactive router's own commands: KiCad offers them in the router's context menu and the route tool's toolbar menu only
    "routerHighlightMode", "routerShoveMode", "routerWalkaroundMode", "cycleRouterMode", "routerUndoLastSegment", "routerDiffPairDialog",
    // the length tuner's commands: the drawing tool's context menu while a tuning tool runs (drawing_tool.cpp tuningToolActive), hotkeys 1-4 and Ctrl+L
    "spacingIncrease", "spacingDecrease", "amplIncrease", "amplDecrease", "lengthTunerSettings",
    // Tools > Rebuild All / Selected Generators: pcbnew lists them only with the EnableGenerators advanced setting
    "regenerateAll", "regenerateSelected",
    "ACT_SwitchCornerModeToNext", "ACT_SwitchCornerMode45", "ACT_SwitchCornerModeArc45", "ACT_SwitchCornerMode90", "ACT_SwitchCornerModeArc90",
    "ACT_PlaceThroughVia", "ACT_PlaceBlindVia", "ACT_PlaceMicroVia", "ACT_PlaceViaStack", "ACT_SelLayerAndPlaceThroughVia", "ACT_SelLayerAndPlaceBlindVia", "ACT_SelLayerAndPlaceMicroVia",
    // Spread Tracks' distance commands: the router's context menu while tracks are spread (router_tool.cpp spreadingTracksCond), E ] [
    "ACT_SpreadTracksSetDistance", "ACT_IncreaseSpreadingDistance", "ACT_DecreaseSpreadingDistance",
    "ACT_CustomTrackWidth",   // the router's Q and TRACK_WIDTH_MENU's Use Custom Values... (router_tool.cpp), in no menu bar
    "drag45Degree", "dragFreeAngle",   // D and G: EDIT_TOOL's context menu (edit_tool.cpp:903-906), in no menu bar
    // Line Modes live on the left toolbar's radio group and Shift+Space; Ctrl++ / Ctrl+- (incWidth / decWidth) are the drawing tools' context menu
    "lineModeFree", "lineModeNext", "incWidth", "decWidth",
    // CONSTRAINT_EDIT_TOOL: Automatic Constraints is the left toolbar's toggle; Geometric Constraints... the Constraints context sub-menu (View > Panels holds the pane)
    "toggleAutoConstraints", "manageConstraints", "showConstraints", "hideConstraints",
    // the arc tool's modes: the Arc toolbar group and DRAWING_TOOL's context menu while Draw Arcs runs; / and Alt+/ act on the arc in progress
    "drawArcCenter", "drawArcStartEndMid", "drawArcStartEndCenter", "drawArcTangent", "drawArcStartDirEnd", "arcPosture", "cycleArcDrawMode",
    // the arc editing modes: the Arc toolbar group's own menu, Ctrl+Space and the selection menu of one arc
    "pointEditorArcKeepCenter", "pointEditorArcKeepEndpoint", "pointEditorArcKeepRadius", "cycleArcEditMode",
    // DRAWING_TOOL's menu while a dimension is being drawn
    "changeDimensionArrows",
    // EDIT_TOOL's and the selection tool's context menus and their hotkeys: pcbnew's Edit menu ends at Global Deletions
    "flipSelection", "rotateSelection", "rotateSelectionCw", "mirrorH", "mirrorV", "moveExactly", "distributeH", "distributeV", "distributeHCenters", "distributeVCenters",
    "selectAllOnLayer", "setTrackWidthFromNetclass", "toggleDNP",
    // the aux toolbar's track / via choices and the board's layer hotkeys (PgUp, PgDn, +, -, Alt+Shift+V): no menubar entry in KiCad
    "autoTrackWidth", "editPredefinedSizes", "layerToggle",
    // the left toolbar's Curved Ratsnest toggle and the Appearance panel's net commands; KiCad's Inspect menu has neither
    "ratsnestLineMode", "showRatsnest", "highlightNet", "toggleNetHighlight", "toggleLastNetHighlight", "localRatsnestTool", "hideNetInRatsnest", "showNetInRatsnest", "clearMarkers",
    // the selection's context menu (Select, Positioning Tools, Align/Distribute, Routing, Grouping, Locking, Create from
    // Selection, Zones, Attributes, Text Justification) and the hotkeys
    "duplicate", "copyAsText", "selectNet", "deselectNet", "selectConnection", "selectUnconnected", "grabUnconnected", "selectSameSheet", "filterSelection", "move", "moveWithReference", "moveIndividually", "interactiveOffsetTool", "positionRelative", "alignLeft", "alignRight", "alignTop", "alignBottom", "alignCenterX", "alignCenterY", "swap", "createArray", "trackWidthInc", "trackWidthDec", "viaSizeInc", "viaSizeDec", "layerTop", "layerBottom", "layerNext", "layerPrev", "changeTrackLayerNext", "changeTrackLayerPrev", "breakTrack", "unrouteSelected", "deleteFull", "clearHighlight", "group", "ungroup", "addToGroup", "removeFromGroup", "toggleLock", "lock", "unlock", "toggleExcludeFromBOM", "toggleExcludeFromPosFiles", "toggleExcludeFromSim", "leftJustify", "centerJustify", "rightJustify", "convertToPoly", "convertToLines", "convertToTracks", "convertToArc", "convertToZone", "convertToKeepout", "useAsKeepout", "zonePriorityRaise", "zonePriorityLower", "zonePriorityMoveToTop", "zonePriorityMoveToBottom", "zoneDuplicate", "zoneMerge"],
};
/** What an entry needs before it can run (KiCad's SELECTION_CONDITIONS / the read-only frame): greyed out otherwise. */
export const NEEDS_SELECTION = new Set(["cut", "copy", "copyAsText", "doDelete", "duplicate", "increment", "decrement", "move", "drag", "drag45Degree", "dragFreeAngle", "rotateCCW", "rotateCW", "rotateCcw", "rotateCw",
  "mirrorH", "mirrorV", "mirrorInteractive", "flip", "swap", "packAndMoveFootprints", "properties", "editReference", "editValue", "editFootprint", "autoplaceFields", "showDatasheet", "zoomFitSelection",
  "alignLeft", "alignCenterX", "alignRight", "alignTop", "alignCenterY", "alignBottom", "alignToGrid", "module:moveExactly", "moveExact", "moveWithReference", "moveIndividually", "positionRelative", "interactiveOffsetTool",
  "distributeHorizontallyCenters", "distributeHorizontallyGaps", "distributeVerticallyCenters", "distributeVerticallyGaps", "previousUnit", "nextUnit", "placeNextSymbolUnit", "cycleBodyStyle",
  "toLabel", "toDLabel", "toHLabel", "toGLabel", "toText", "toTextBox", "breakWire", "slice", "unfoldBus", "syncSheetPins", "cleanupSheetPins", "selectConnection", "selectNode", "nextNetItem", "previousNetItem",
  "setExcludeFromSim", "setExcludeFromBOM", "setExcludeFromBoard", "setExcludeFromPosFiles", "setDNP", "selectNet", "deselectNet", "selectSameSheet", "filterSelection", "createArray",
  "changeTrackWidth", "module:setTrackWidthFromNetclass", "changeTrackLayerNext", "changeTrackLayerPrev", "breakTrack", "unrouteSelected", "deleteFull", "group", "ungroup", "addToGroup", "removeFromGroup",
  "toggleLock", "lock", "unlock", "convertToPoly", "convertToZone", "convertToKeepout", "convertToLines", "convertToTracks", "convertToArc", "zoneDuplicate", "zoneMerge", "zonePriorityMoveToTop", "zonePriorityRaise", "zonePriorityLower",
  "zonePriorityMoveToBottom", "toggleExcludeFromBOM", "toggleExcludeFromSim", "toggleExcludeFromPosFiles", "module:toggleDNP", "leftJustify", "centerJustify", "rightJustify", "hideNetInRatsnest", "showNetInRatsnest"]);
/** What the action conditions read, taken when a menu opens or the selection, the undo list or the sheet changes. */
export interface ActionState {
  /** the selection: how many items, and their kinds ("symbol", "group", …) */
  selCount: number; selKinds: string[];
  /** GetScreen()->Items().size() */
  itemCount: number;
  /** SELECTION_CONDITIONS::Idle: no tool has an operation in flight */
  idle: boolean;
  /** SCH_LINE_WIRE_BUS_TOOL::IsDrawingLineWireOrBus */
  drawingWire: boolean;
  undo: number; redo: number;
  /** SCH_SCREENS::HasNoFullyDefinedLibIds: the schematic has symbols and none names its library (a legacy project) */
  legacyLibIds: boolean;
  /** the check conditions that follow the selection (Edit > Attributes), by action id */
  checks: Record<string, boolean>;
  /** the board editor's enable-condition inputs (PCB_EDIT_FRAME::setupUIConditions); absent outside it */
  pcb?: PcbEnableFacts | null;
  /** groupWithDesignBlockLink: one item selected, a group with a design block link */
  linkedGroup?: boolean;
}
/** Edit > Attributes: check items whose mark follows the selection (SCH_EDIT_TOOL::Init attribDNPCond …); KiCad sets
 *  no enable condition on them. */
export const SCH_ATTRIBUTE_CHECKS = new Set(["setDNP", "setExcludeFromSim", "setExcludeFromBOM", "setExcludeFromBoard", "setExcludeFromPosFiles"]);
const SCH_HAS_ELEMENTS = new Set(["cut", "copy", "copyAsText", "doDelete", "duplicate", "selectAll", "unselectAll"]);
const SCH_MORE_THAN_ONE = new Set(["alignLeft", "alignCenterX", "alignRight", "alignTop", "alignCenterY", "alignBottom", "group"]);
/**
 * Why an action cannot run right now, null when it can: the enable conditions SCH_EDIT_FRAME::setupUIConditions gives
 * the schematic editor's actions (eeschema/sch_edit_frame.cpp:927-988), which grey the menu entry and the toolbar
 * button alike.  The board editor keeps the selection rule of NEEDS_SELECTION.
 *   undo: the undo list has an entry, or a wire / bus is being drawn (undoCond)   redo: RedoAvailable
 *   cut, copy, copyAsText, doDelete, duplicate, selectAll, unselectAll: hasElements (the sheet has an item, or a tool
 *     is busy), not the selection          paste, pasteSpecial: Idle
 *   rotateCW / rotateCCW / mirrorH / mirrorV: NotEmpty      align…, group: MoreThan( 1 )      ungroup: HasType( SCH_GROUP_T )
 *   zoomFitSelection and the Attributes check items: no condition
 *   remapSymbols: SCH_SCREENS::HasNoFullyDefinedLibIds
 * The board editor's actions follow PCB_EDIT_FRAME::setupUIConditions (pcbEnableWhy) where KiCad gives them a
 * condition, and the selection rule of NEEDS_SELECTION otherwise.
 */
/** Entries greyed by their enable condition even where the web has no command behind them. */
export const CONDITION_FIRST = new Set(["remapSymbols"]);
export function conditionWhy(editor: string | null, id: string, st: ActionState): string | null {
  if (editor === "pcb" && st.pcb) { const w = id === "redo" ? undefined : pcbEnableWhy(id, st.pcb, st.undo); if (w !== undefined) return w; }
  if (id === "undo") return st.undo > 0 || (editor === "sch" && st.drawingWire) ? null : "Nothing to undo";
  if (id === "redo") return st.redo > 0 ? null : "Nothing to redo";
  // SCH_EDIT_FRAME / PCB_EDIT_FRAME::setupUIConditions: placeLinkedDesignBlock, saveToLinkedDesignBlock ENABLE( groupWithDesignBlockLink )
  if (id === "placeLinkedDesignBlock" || id === "saveToLinkedDesignBlock") return st.linkedGroup ? null : "Select one group linked to a design block";
  if (editor === "sch") {
    if (id === "saveSheetAsDesignBlock") return st.itemCount > 0 || !st.idle ? null : "The sheet is empty";   // hasElements
    if (id === "saveSelectionAsDesignBlock") return st.selCount > 0 ? null : "Nothing selected";             // NotEmpty
    if (SCH_HAS_ELEMENTS.has(id)) return st.itemCount > 0 || !st.idle ? null : "The sheet is empty";
    if (id === "paste" || id === "pasteSpecial") return st.idle ? null : "A tool is busy";
    if (SCH_MORE_THAN_ONE.has(id)) return st.selCount > 1 ? null : "Select two or more items";
    if (id === "ungroup") return st.selKinds.includes("group") ? null : "No group selected";
    if (id === "zoomFitSelection" || SCH_ATTRIBUTE_CHECKS.has(id)) return null;
    // remapSymbolsCondition: "The remapping can only be performed on legacy projects."
    if (id === "remapSymbols") return st.legacyLibIds ? null : "Only a legacy project's symbols can be remapped";
  }
  return NEEDS_SELECTION.has(id) && st.selCount === 0 ? "Nothing selected" : null;
}
/** What the board editor's enable conditions read (PCB_EDIT_FRAME::setupUIConditions), taken as a menu opens or the toolbar draws. */
export interface PcbEnableFacts {
  /** the selection's item kinds ("segment", "via", "footprint", "group", "generator", "zone", "pad" for a picked pad, …) */
  kinds: string[];
  hasLocked: boolean; hasUnlocked: boolean;
  /** a selected BOARD_CONNECTED_ITEM with a net code above 0 (haveNetCond) */
  haveNet: boolean;
  /** PCB_EDITOR_CONDITIONS::HasItems: the board is not empty */
  boardHasItems: boolean;
  /** SELECTION_CONDITIONS::Idle && NoActiveTool: no tool but the selection tool runs and nothing is being edited */
  idleNoTool: boolean;
  /** BOARD_INSPECTION_TOOL::IsNetHighlightSet */
  netHighlightSet: boolean;
  /** LAYER_ZONES visible and m_ZoneOpacity > 0 (enableZoneControlCondition) */
  zonesEnabled: boolean;
  /** a drawing tool is drawing or the router is routing (undoCond) */
  drawingOrRouting: boolean;
}
const TRACK_KINDS = ["segment", "arc", "via"];
// BOARD_CONNECTED_ITEM: tracks, arcs, vias, pads, zones and the graphic shapes (PCB_SHAPE)
const CONNECTED_KINDS = ["segment", "arc", "via", "pad", "zone", "gr_line", "gr_rect", "gr_circle", "gr_arc", "gr_poly", "gr_curve", "gr_ellipse", "gr_ellipse_arc"];
const onlyKinds = (f: PcbEnableFacts, ks: string[]): boolean => f.kinds.length > 0 && f.kinds.every((k) => ks.includes(k));
const hasKinds = (f: PcbEnableFacts, ks: string[]): boolean => f.kinds.some((k) => ks.includes(k));
/**
 * PCB_EDIT_FRAME::setupUIConditions' ENABLE( … ) conditions for the board editor's menus and toolbars: why the entry
 * is greyed out, null when it is enabled, undefined when KiCad gives the action no enable condition here.
 */
export function pcbEnableWhy(id: string, f: PcbEnableFacts, undoCount: number): string | null | undefined {
  const no = (ok: boolean, why: string): string | null => (ok ? null : why);
  switch (id) {
    case "undo": return no(f.drawingOrRouting || undoCount > 0, "Nothing to undo");
    case "cut": case "copy": case "selectAll": case "unselectAll": case "doDelete": case "duplicate": return no(f.boardHasItems, "The board is empty");
    case "paste": case "pasteSpecial": return no(f.idleNoTool, "Finish the current tool first");
    case "rotateCw": case "rotateCcw": case "mirrorH": case "mirrorV": case "mirrorInteractive": return no(f.kinds.length > 0, "Nothing selected");
    case "group": return no(f.kinds.length > 1, "Select more than one item");
    case "ungroup": return no(hasKinds(f, ["group", "generator"]), "No group selected");
    case "lock": return no(f.hasUnlocked, "No unlocked items selected");
    case "unlock": return no(f.hasLocked, "No locked items selected");
    case "zoneDisplayFilled": case "zoneDisplayOutline": case "zoneDisplayFractured": case "zoneDisplayTriangulated": return no(f.zonesEnabled, "Zones are hidden");
    case "toggleNetHighlight": return no(f.netHighlightSet, "No net is highlighted");
    case "showNetInRatsnest": case "hideNetInRatsnest": return no(f.haveNet, "No net in the selection");
    case "selectNet": case "deselectNet": return no(onlyKinds(f, TRACK_KINDS), "Select tracks or vias");
    case "selectUnconnected": return no(onlyKinds(f, ["footprint", "pad"]), "Select footprints or pads");
    case "grabUnconnected": return no(f.kinds.length > 0 && f.kinds.every((k) => k === "footprint" || CONNECTED_KINDS.includes(k)), "Select footprints or connected items");
    case "selectSameSheet": return no(onlyKinds(f, ["footprint"]), "Select footprints");
    case "selectOnSchematic": return no(hasKinds(f, ["pad", "footprint", "group"]), "Select footprints, pads or groups");
    case "showInPartStudio": return no(hasKinds(f, ["pad", "footprint"]), "Select footprints or pads");
    case "zoneDuplicate": case "drawZoneCutout": case "drawSimilarZone": return no(f.kinds.length === 1 && onlyKinds(f, ["zone"]), "Select one zone");
    case "zoneMerge": return no(f.kinds.length > 1 && onlyKinds(f, ["zone"]), "Select more than one zone");
    case "saveSelectionAsDesignBlock": return no(f.kinds.length > 0, "Nothing selected");
    case "saveBoardAsDesignBlock": return no(f.boardHasItems, "The board is empty");   // hasElements
    default: return undefined;
  }
}
/** Entries that never change the document: everything else is greyed out for a view-only visitor, as in a read-only frame. */
export const READ_ONLY_OK = new Set(["openEnclosure", "showInPartStudio", "module:mcadExchange", "compareSchematicWithFile", "compareSchematicWithHistory", "compareBoardWithFile", "compareBoardWithHistory", "saveCurrSheetCopyAs", "saveCopy", "drawSheetOnClipboard", "exportNetlist", "collabCopyLink", "collabComments", "collabProposals", "collabFollow", "collabHistory", "collabLeave", "showProjectManager", "collabLeaveSession", "collabJoinSession", "collabCompare", "collabGithub", "close", "pluginsReload", "pluginsShowFolder", "showGitCommitPane", "archive", "clone",
  "openInKicad", "print", "plot", "home", "copy", "copyAsText", "selectAll", "unselectAll", "selectConnection", "selectNode", "nextNetItem", "previousNetItem", "find", "showDatasheet",
  "selectNet", "deselectNet", "selectSameSheet", "module:selectAllOnLayer", "selectUnconnected", "filterSelection", "runERC", "runDRC", "clearMarkers", "boardStatistics", "emSimulation", "signalIntegrity", "powerIntegrity", "thermalMap", "thermal3d", "analyzePoint", "offGridItems", "clearPinnedRulers", "pinRuler", "toggleMinimap", "rotateViewCCW", "rotateViewCW", "rotateViewAngle", "resetViewRotation", "toggleLiveDrc", "measureTool", "inspectClearance", "inspectConstraints", "showFootprintAssociations", "diffFootprint",
  "highlightNetTool", "highlightNet", "clearHighlight", "toggleNetHighlight", "toggleLastNetHighlight", "localRatsnestTool", "hideNetInRatsnest", "showNetInRatsnest", "showPcbNew", "showEeschema", "theme", "themeLight", "themeDark", "themeSystem", "languageEnglish",
  "layerTop", "layerBottom", "layerNext", "layerPrev", ...INNER_LAYER_ACTIONS, "ratsnestModeCycle", "netColorModeCycle", "showNetInspector", "showBusSyntaxHelp", "findNetInInspector", "showPeers", "showComments"]);
/**
 * Keys a tool module binds to something other than KiCad's default, taken before the module sees them
 * (editor/hotkeys.ts preemptKey): "spec" runs KiCad's action for the key — and swallows the key when the web has
 * none, so the module's other meaning never fires; "key:<k>" hands the module the key it does listen on for that
 * command ("key:Shift+L"); "none" only swallows.
 */
export const KICAD_KEY_WINS: Record<Editor, Record<string, string>> = {
  sch: {
    H: "key:H",                 // Add Hierarchical Label (H was the web's pan tool, the module used Shift+H)
    "Ctrl+L": "key:Shift+L",    // Add Global Label (the module arms it, with its prompt, on Shift+L)
    "Shift+L": "none",          // unbound in KiCad
    D: "spec",                  // Show Datasheet (the module duplicated on D: that is Ctrl+D)
  },
  pcb: {
    T: "spec",                                   // Get and Move Footprint (the module had Add Text here: that is Ctrl+Shift+T)
    "Shift+L": "spec", "Shift+C": "spec",        // the module's draw line / circle: KiCad has them on Ctrl+Shift+L / Ctrl+Shift+C
    "Shift+R": "spec",                           // Rotate Clockwise (the module's draw rectangle has no default hotkey)
    "'": "spec", "\\": "spec", "|": "spec",        // Increase / Decrease Via Size are ' and \ (the module had \ and |)
    "+": "spec", "-": "spec",                    // Switch to Next / Previous Layer (the web zoomed on these)
    "Ctrl+Shift+L": "spec", "Ctrl+Shift+T": "spec",
    PgUp: "spec", PgDn: "spec",                  // Switch to Component (F.Cu) / Copper (B.Cu) layer, through the layer state the chrome shows
  },
};
/** Handled ids that only one editor implements: the other editor's entry and hotkey stay desktop-only. */
export const EDITOR_ONLY: Record<string, Editor> = { selectOnPCB: "sch", selectOnSchematic: "pcb", showSymbolLibTable: "sch", showFootprintLibTable: "pcb", move: "sch", drag: "sch", exportNetlist: "sch", saveCurrSheetCopyAs: "sch", drawSheetOnClipboard: "sch", saveCopy: "pcb",
  navigatePrevious: "sch", navigateNext: "sch", navigateBack: "sch", navigateForward: "sch", navigateUp: "sch", leaveSheet: "sch", toggleHiddenPins: "sch", toggleHiddenFields: "sch", toggleERCErrors: "sch", toggleERCWarnings: "sch", toggleERCExclusions: "sch", prevMarker: "sch", nextMarker: "sch",
  layerNext: "pcb", layerPrev: "pcb", layerTop: "pcb", layerBottom: "pcb", highContrastModeCycle: "pcb", highContrastMode: "pcb", showPcbNew: "sch", showEeschema: "pcb",
  saveSheetAsDesignBlock: "sch", updateDesignBlockFromSheet: "sch", saveBoardAsDesignBlock: "pcb", updateDesignBlockFromBoard: "pcb",
  showSymbolEditor: "sch", editPageNumber: "sch", autoplaceAllSheetPins: "sch", findNetInInspector: "sch", showBusSyntaxHelp: "sch", assignNetclass: "sch", editWithLibEdit: "sch", editLibSymbolWithLibEdit: "sch",
  exportSymbolsToLibrary: "sch", exportSpecctraDSN: "pcb", exportGenCAD: "pcb", exportIDF: "pcb", showDrillGroups: "pcb" };
for (const id of INNER_LAYER_ACTIONS) EDITOR_ONLY[id] = "pcb";
/** The menus that take a module action no entry above places (kept reachable in a trailing "Other Commands" sub-menu). */
export const MODULE_ACTION_MENUS = ["Edit", "Tools", "Inspect"];

/** The project manager's bar (home view): the same entries the old markup carried. */
// The projects home has no menu bar of its own: everything it offered (new project, join, import, Trash,
// log out, the desktop app) is one click away in the sidebar, and a File menu over a list of projects only
// repeated it.  The top bar there carries the product name and the account.
export const HOME_MENUS: [string, MenuEntry[]][] = [];

/** Labels for entries that are ours rather than KiCad TOOL_ACTIONs. */
export const LOCAL_LABELS: Record<string, string> = {
  togglePartMarks: "Show Part Lifecycle Warnings", compareVariants: "Compare Variants...", channelPopulation: "Per-Channel Population...", libraryDrift: "Library Drift Report...", classicSimulator: "Classic Simulator...",
  junctionDocs: "Junction Documentation", recordBugReport: "Record Screen for Bug Report", contactSupport: "Email Support...", commandSearch: "Search Commands and Docs...", help: "KiCad Documentation",
  ledTutorial: "Tutorial: Make an LED Board...", emSimulation: "EM Simulation (openEMS)...", signalIntegrity: "Signal Integrity...", powerIntegrity: "Power Integrity...", thermalMap: "Thermal Map...", thermal3d: "3D Thermal Simulation...", analyzePoint: "Analyze Point", clearPinnedRulers: "Clear Pinned Rulers", toggleMinimap: "Show Minimap", bringToFront: "Bring to Front", bringForward: "Bring Forward", sendBackward: "Send Backward", sendToBack: "Send to Back", toggleLiveDrc: "Live DRC", pinRuler: "Pin Ruler", offGridItems: "Off-Grid Items...", github: "GitHub Sync...", fabPackage: "Fabrication Package...", drillResetOrigin: "Reset Drill Origin", gridResetOrigin: "Reset Grid Origin", openEnclosure: "Open Enclosure", newPartStudioWithBoard: "New Part Studio with This Board", showInPartStudio: "Show in Part Studio",
  collabCopyLink: "Copy Invite Link", collabComments: "Comments...", collabFollow: "Follow Next Peer", collabHistory: "History",
  collabLeave: "Leave Session", close: "Close", archive: "Download Project (.zip)", clone: "Clone to My Account", openInKicad: "Open in Junction...", home: "Back to Projects",
  showSelectionFilter: "Selection Filter", showHistory: "History", showPeers: "Collaborators", showComments: "Comments", showAppearance: "Appearance",
  showNetNames: "Show Net Names", showPadNumbers: "Show Pad Numbers", showHiddenText: "Show Hidden Text", zoneFillPreview: "Zone Fill Preview", flipBoard: "Flip Board View", rotateViewCCW: "Rotate View Counterclockwise", rotateViewCW: "Rotate View Clockwise", rotateViewAngle: "Rotate View by Angle...", resetViewRotation: "Reset View Rotation", clearMarkers: "Clear Markers",
  theme: "Toggle Dark Theme", themeLight: "Light", themeDark: "Dark", themeSystem: "System", downloadDesktop: "Download Desktop App", sourceCode: "Source on GitHub", about: "About Junction",
  languageEnglish: "English", showSearch: "Search", toDLabel: "Change to Directive Label", decrement: "Decrement", netInspector: "Net Inspector",
  // home-view menu entries
  share: "Share…", newProject: "New Project…", joinLink: "Join with Link…", importGithub: "Import from GitHub…", openTrash: "Trash", signOut: "Log Out", checkpoint: "Create checkpoint…", kicad: "Open in Junction…", zoomin: "Zoom in", zoomout: "Zoom out", fit: "Zoom to fit",
  "tab-appearance": "Layers", "tab-props": "Properties", "tab-peers": "Collaborators", "tab-comments": "Comments", "tab-history": "History",
};
// ACTION_MENU::AddClose: "Close" with Ctrl+W (the browser keeps Ctrl+W for its tab, so the key is only shown)
export const LOCAL_KEYS: Record<string, string> = { commandSearch: "Ctrl+K", close: "Ctrl+W", zoomin: "+", zoomout: "−", fit: "Home", undo: "Ctrl+Z", redo: "Ctrl+Shift+Z", selectAll: "Ctrl+A" };
/** External links among the menu entries (rendered as anchors). */
export const LINKS: Record<string, string> = {
  junctionDocs: "/docs",
  downloadDesktop: "https://github.com/JunctionEDA/junction/releases", sourceCode: "https://github.com/JunctionEDA/junction",
  help: "https://docs.kicad.org/", gettingStarted: "/docs/getting-started/first-project",
  getInvolved: "https://github.com/JunctionEDA/junction", donate: "https://go.kicad.org/app-donate", reportBug: "https://github.com/JunctionEDA/junction/issues/new",
};

/** Docked pane ids and the KiCad "show …" action that toggles each. */
export const PANE_ACTION: Record<string, string> = { libtree: "showLibraryTree", props: "showProperties", hier: "showHierarchy", filter: "showSelectionFilter", history: "showGitCommitPane", peers: "showPeers", comments: "showComments", appearance: "showLayersManager", search: "showSearch", netnav: "showNetNavigator", netinsp: "showNetInspector", designblocks: "showDesignBlockPanel", constraints: "showConstraintsPanel", sim: "showSimulator" };
export const PANE_TITLES: Record<string, string> = { libtree: "Libraries", props: "Properties", hier: "Schematic Hierarchy", filter: "Selection Filter", history: "History", peers: "Collaborators", comments: "Comments", chat: "Chat", appearance: "Appearance", search: "Search", netnav: "Net Navigator", netinsp: "Net Inspector", designblocks: "Design Blocks", constraints: "Geometric Constraints", probe: "Point Analysis", sim: "Simulation" };
/**
 * Dock layout per editor, in KiCad's AUI order.  eeschema's left column (Layer 3) stacks Net Navigator (Position 0),
 * Schematic Hierarchy (1), Properties (2) and the Selection Filter (4) (eeschema_settings.cpp:64-125,
 * sch_edit_frame.cpp:305-315); pcbnew's Properties fills its left column alone (pcb_edit_frame.cpp:394-399) and
 * Appearance with the filter sits right.  The Version Control pane (the web's History) docks right on Layer 5 and
 * starts hidden in both (sch_edit_frame.cpp:347-360).  pcbnew docks the Net Inspector at the bottom, added before
 * Search (pcb_edit_frame.cpp:406-420), hidden until shown (m_ShowNetInspector).  Collaborators, Comments and Chat are the web's own (Chat docks right, under History: a conversation reads down the side of the canvas, as in Figma).
 */
export const DOCKS: Record<Editor, { left: string[]; right: string[]; bottom?: string[] }> = {
  sch: { left: ["netnav", "hier", "props", "filter", "peers", "comments", "appearance"], right: ["designblocks", "history", "chat"], bottom: ["sim", "search"] },
  pcb: { left: ["props", "peers", "comments"], right: ["appearance", "filter", "designblocks", "history", "chat"], bottom: ["netinsp", "search", "constraints", "probe"] },
};
/** Panes hidden until the user opens them (per editor). */
export const PANE_DEFAULT_HIDDEN: Record<Editor, string[]> = { sch: ["peers", "comments", "chat", "appearance", "search", "netnav", "history", "designblocks", "sim"], pcb: ["peers", "comments", "chat", "search", "history", "netinsp", "designblocks", "constraints", "probe"] };

export const FILTERS: Record<Editor, [string, string][]> = {
  sch: [["symbols", "Symbols"], ["pins", "Pins"], ["wires", "Wires"], ["labels", "Labels"], ["graphics", "Graphics"], ["images", "Images"], ["text", "Text"], ["other", "Other items"], ["ruleAreas", "Rule Areas"]],
  pcb: [["footprints", "Footprints"], ["text", "Text"], ["tracks", "Tracks"], ["vias", "Vias"], ["pads", "Pads"], ["graphics", "Graphics"], ["zones", "Zones"], ["keepouts", "Rule Areas"], ["dimensions", "Dimensions"], ["gridItems", "Grid Items"], ["points", "Points"], ["other", "Other items"]],
};

/** KiCad's zoom presets (include/zoom_defines.h ZOOM_LIST_EESCHEMA / ZOOM_LIST_PCBNEW): APP_SETTINGS window.zoom_factors */
export const ZOOM_LIST: Record<Editor, number[]> = {
  sch: [0.05, 0.07, 0.1, 0.15, 0.2, 0.3, 0.5, 0.7, 1.0, 1.5, 2.0, 3.0, 4.5, 6.5, 10, 15, 20, 30, 45, 65, 100],
  pcb: [0.13, 0.22, 0.35, 0.6, 1.0, 1.5, 2.2, 3.5, 5.0, 8.0, 13.0, 20.0, 35.0, 50.0, 80.0, 130.0, 220.0, 300.0],
};
