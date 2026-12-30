// pcbdialogs — the board editor's dialogs that are more than one item's properties: Board Setup,
// Update PCB from Schematic, Edit Footprint Fields, the DRC dialog, Board Statistics, Net Inspector and
// Clearance Resolution.  Each is a module action on CollabTools.pcb, so the menus (web/actions/tables.ts)
// and hotkeys find it the way they find every other board command.
import { openManufacturingChecks } from "./fab-capabilities";
import { openClearanceMatrix } from "./clearance-matrix";
import { openConstraintManager } from "./constraint-manager";
import { installTransformDialogs } from "./transform-dialogs";
import { openBoardSetup } from "./board-setup";
import "./find";   // Edit > Find (DIALOG_FIND): registers E.hooks.boardFind / boardFindNext
import { openExportVrml } from "./vrml";
import { openFindByProperties } from "./find-by-props";
import { exportCmpFile, exportHyperlynx, generateAssemblyDrawing, generateBomLegacy, generateD356, generateFootprintReport } from "./fab-reports";
import { openFootprintFields } from "./fp-fields";
import { clearDrcMarkers, drcReport, excludeMarker, nextMarker, openBoardStatistics, openClearance, openConstraints, openDiffFootprint, openFootprintAssociations, openDrc, prevMarker } from "./inspect";
import { showPane } from "../panes";
import { carriedFootprintDialog, fpFieldDialog, newShapeDialog, newTextDialog, newZoneDialog, openZoneManager, pcbItemDialog } from "./item-props";
import { tracksOnly, trackViaDialog } from "./track-via";
import { newTextBoxDialog } from "./textbox";
import { newDimensionDialog } from "./dimension";
import { convertSettingsDialog } from "./convert";
import { newBarcodeDialog } from "./barcode";
import { newTableDialog } from "./table";
import { createArrayDialog } from "./array";
import { padPropertiesDialog } from "./pad-props";
import { openExchangeFootprints } from "./exchange";
import { openGlobalDeletions } from "./global-delete";
import { openTextAndGraphics } from "./text-graphics";
import { openUnusedPads } from "./unused-pads";
import { openCleanupGraphics } from "./cleanup-graphics";
import { openEditTeardrops } from "./teardrops";
import { openGlobalEditTracks } from "./global-tracks";
import { openFilterSelection } from "./filter-selection";
import { booleanPolygons, chamferLines, dogboneCorners, extendLines, filletLines, filletTracks, healShapes, outsetItems, simplifyPolygons } from "./shape-modify";
import { swapGateNets, swapPadNets } from "./swap-nets";
import { openPinSwaps } from "./pin-swaps";
import { openRetrace } from "./retrace";
import { openTestpointManager } from "./testpoints";
import { openEnclosure } from "./enclosure";
import { openLayoutReuse } from "./layout-reuse";
import { openOffGrid } from "./off-grid";
import { openRoutePlanner } from "./route-planner";
import { openMainPaths } from "./main-paths";
import { noteLiveDrc } from "../live-drc";
import { assertionUi, noteAssertions } from "./assertions";
import { openLayoutCandidates } from "./layout-candidates";
import { openRuleSets } from "./rule-sets";
import { openHarnesses, placeHarnessConnector } from "./harnesses";
import { openPrinted } from "./printed";
import { toggleArInspect } from "./ar-inspect";
import { openDatabaseLibraries, openProjectSecrets, openWebhooks } from "./dblib";
import { openReliability } from "./reliability";
import { openReleases, openRequirements } from "./lifecycle";
import { openBgaFanout } from "./bga-fanout";
import { importPadDelays } from "./pad-delays";
import { importGerbers } from "./gerber-import";
import { installBoardInsightHud, toggleBoardInsightHud } from "../hud";
import { installTimingVision, toggleShapeVoiding, toggleTimingVision } from "../timing-vision";
import { openQueryEdit } from "./query-edit";
import { openPanelize } from "./panelize";
import { openBodyClearance } from "./body-clearance";
import { importIdx, openMcadExchange } from "./mcad-exchange";
import { installMcadNotice } from "./onshape-link";
import { drawFlexArea, openRigidFlexSetup } from "./rigid-flex";
import { openHdiSetup } from "./hdi";
import { drawCavity, openEmbeddedSetup, placeOnInnerLayer, returnToSurface } from "./embedded";
import { openAssignNetclassDialog } from "../../dialogs/assign-netclass";
import { repairBoard } from "./repair";
import { groupPropertiesDialog } from "./group-props";
import { appendBoardFromFile } from "./append-board";
import { collectAndEmbed3DModels, embeddedCountMessage } from "./embed-models";
import { E } from "../state";
import { sendOp } from "../net";
import { applyChanges } from "../doc";
import { toast } from "../util";
import { openReannotate } from "./reannotate";
import { openUpdatePcb, projectNetlist, updatePcbFromSchematicEditor } from "./update-pcb";
import { openImportNetlist } from "./import-netlist";
import { importSpecctraSession } from "./specctra-session";
import { migrate3DModels } from "./migrate-3d-models";
import { noteCommit, runZoneFill, zoneFillAll, zoneFillSelected } from "./zonefill";
import { commitObservers, toolCtx, undoObservers } from "../tools";
import { installBoardCommitHooks } from "./board-commit";
import { clearStitchViaExclusions, excludeStitchVia, newViaStitchDialog } from "./via-stitch";
import { openVertexEditor } from "./vertex-editor";
import { openEmSimulation } from "./em-sim";
import { openPowerIntegrity, openSignalIntegrity, openThermalMap } from "./integrity";
import { openThermal3d } from "./thermal3d";
import { openPointAnalysis } from "./point-probe";
import { applyDesignBlockLayout, expandSelection, generatePlacementRuleAreas, installMultichannel, repeatLayout, unlinkLayout, updateLinkedLayouts } from "./multichannel";

type Run = (ctx: ToolCtx) => void | boolean;
function action(id: string, label: string, key: string, run: Run): void {
  const pcb = CollabTools.pcb as ToolModule | undefined; if (!pcb) return;
  pcb.actions = { ...(pcb.actions || {}) };          // the module's own table is frozen: ours is a copy with these added
  pcb.actions[id] = { label, key: key || null, run: (ctx) => { run(ctx); } };
}

/** Wire the dialogs into the board tools.  Runs once they are loaded (pcbtools-loader.ts announces it): at start-up they are not. */
let installed = false;
export function installPcbDialogs(): void {
  if (installed || typeof CollabTools === "undefined" || !CollabTools.pcb) return;
  installed = true;
  if (typeof KDialogs !== "undefined" && KDialogs) { const kd = KDialogs as KDialogsApi & { pcbItemDialog?: typeof pcbItemDialog; pcbFieldDialog?: typeof fpFieldDialog }; kd.pcbItemDialog = pcbItemDialog; kd.pcbFieldDialog = fpFieldDialog; }   // KDialogs.openItem / openField ask them first
  if (typeof KDialogs !== "undefined" && KDialogs) KDialogs.pcbSelectionDialog = (ctx, items) => tracksOnly(items) && trackViaDialog(ctx, items);
  (CollabTools.pcb as ToolModule & { padProperties?: unknown }).padProperties = padPropertiesDialog;
  installTransformDialogs();
  // BOARD_EDITOR_CONTROL::AssignNetclass's DIALOG_ASSIGN_NETCLASS, its preview selecting the matched nets' copper
  const rd = (CollabTools.pcb as ToolModule & { setRoutingDialogs?(d: Record<string, unknown>): void }).setRoutingDialogs;
  if (rd) rd({ assignNetclass: (req: { names: string[]; candidates: string[]; preview(nets: string[]): void }) => openAssignNetclassDialog(req.names, req.candidates, req.preview, () => { /* the selection stays */ }),
    groupProperties: (ctx: ToolCtx, id: string) => groupPropertiesDialog(ctx, id) });   // GROUP_TOOL::GroupProperties (DIALOG_GROUP_PROPERTIES)   // Move Item, Position Relative, Swap Layers, Cleanup Tracks and Vias   // DIALOG_PAD_PROPERTIES in place of the module's short form
  Object.assign(CollabTools.pcb as object, { drcReport, projectNetlist });   // the DRC dialog's run and the project's netlist as data (plugins' kicad-cli)
  const nd = (CollabTools.pcb as ToolModule & { setNewItemDialogs?(d: Record<string, unknown>): void }).setNewItemDialogs;
  // CONVERT_TOOL's Conversion Settings dialog
  const cd = (CollabTools.pcb as ToolModule & { setConvertDialogs?(d: { settings?: typeof convertSettingsDialog }): void }).setConvertDialogs;
  if (cd) cd({ settings: convertSettingsDialog });
  if (nd) nd({ barcode: newBarcodeDialog, gr_text: newTextDialog, gr_text_box: newTextBoxDialog, table: newTableDialog, zone: newZoneDialog, viaStitch: newViaStitchDialog, shape: newShapeDialog, dimension: newDimensionDialog, footprint: carriedFootprintDialog });   // footprint: a microwave footprint being placed (E)   // Add Text, Draw Text Box and Draw Zone / Rule Area open their properties dialog first
  action("excludeStitchVia", "Exclude From Stitching", "", excludeStitchVia);   // VIA_STITCH_TOOL::ExcludeStitchVia
  action("clearStitchViaExclusions", "Clear Via Stitching Exclusions", "", clearStitchViaExclusions);
  action("createArray", "Create Array...", "", (ctx) => { createArrayDialog(ctx); });   // PCB_ACTIONS::createArray (ARRAY_TOOL)
  action("boardSetup", "Board Setup...", "", (ctx) => { void openBoardSetup(ctx); });
  action("clearanceMatrix", "Clearance Matrix...", "", (ctx) => { void openClearanceMatrix(ctx); });
  action("constraintManager", "Constraint Manager...", "", (ctx) => { void openConstraintManager(ctx); });   // every rule in one spreadsheet, match groups (constraint-manager.ts)
  action("tuneMatchGroup", "Tune Match Group...", "", (ctx) => { void openConstraintManager(ctx, "groups"); });   // the Constraint Manager's Match Groups page, Tune Group   // net class to net class clearances as custom rules (clearance-matrix.ts)
  action("manufacturingChecks", "Manufacturing Checks...", "", (ctx) => { void openManufacturingChecks(ctx); });   // fab DFM rules and assembly checks (fab-capabilities.ts)
  action("zonesManager", "Zone Manager...", "", (ctx) => { openZoneManager(ctx); });   // GLOBAL_EDIT_TOOL::ZonesManager (Tools > Zone Manager...)
  action("zoneManager", "Zone Manager...", "", (ctx) => { openZoneManager(ctx); });
  action("cleanupGraphics", "Cleanup Graphics...", "", openCleanupGraphics);   // GLOBAL_EDIT_TOOL::CleanupGraphics
  action("editTracksAndVias", "Edit Track & Via Properties...", "", openGlobalEditTracks);   // GLOBAL_EDIT_TOOL::EditTracksAndVias
  action("exportVRML", "VRML...", "", (ctx) => { void openExportVrml(ctx); });   // BOARD_EDITOR_CONTROL::ExportVRML
  action("exportCmpFile", "Footprint Association (.cmp) File...", "", (ctx) => { void exportCmpFile(ctx); });
  action("generateD356File", "IPC-D-356 Netlist File...", "", (ctx) => { void generateD356(ctx); });
  action("generateAssemblyDrawing", "Assembly Drawing (PDF)...", "", (ctx) => { void generateAssemblyDrawing(ctx); });
  action("drawingEditor", "Fabrication Drawings...", "", () => { void import("../../drawing/frame").then((m) => m.openDrawingEditor()); });
  action("generateReportFile", "Footprint Report...", "", (ctx) => { void generateFootprintReport(ctx); });
  action("generateBOMLegacy", "Bill of Materials (legacy)...", "", (ctx) => { void generateBomLegacy(ctx); });
  action("exportHyperlynx", "Hyperlynx...", "", (ctx) => { void exportHyperlynx(ctx); });
  action("filterSelection", "Filter Selected Items...", "", openFilterSelection);   // PCB_SELECTION_TOOL::filterSelection
  // EDIT_TOOL's Shape Modification sub-menu
  action("findByProperties", "Find by Properties...", "", openFindByProperties);   // PCB_EDIT_FRAME::ShowFindByPropertiesDialog
  action("outsetItems", "Outset Items...", "", outsetItems);   // CONVERT_TOOL::OutsetItems
  action("filletLines", "Fillet Lines...", "", filletLines);
  action("chamferLines", "Chamfer Lines...", "", chamferLines);
  action("extendLines", "Extend Lines to Meet", "", extendLines);
  action("dogboneCorners", "Dogbone Corners...", "", dogboneCorners);   // EDIT_TOOL::ModifyLines (DOGBONE_CORNER_ROUTINE)
  action("healShapes", "Heal Shapes", "", healShapes);   // EDIT_TOOL::HealShapes
  action("filletTracks", "Fillet Tracks", "", filletTracks);   // EDIT_TOOL::FilletTracks
  action("swapPadNets", "Swap Pad Nets", "", swapPadNets);   // EDIT_TOOL::SwapPadNets
  action("swapGateNets", "Swap Gate Nets", "", (ctx) => swapGateNets(ctx));   // EDIT_TOOL::SwapGateNets
  action("rigidFlexSetup", "Rigid-Flex Setup...", "", (ctx) => { void openRigidFlexSetup(ctx); });   // flex stackups and the areas that use them (rigid-flex.ts)
  action("hdiSetup", "HDI Setup...", "", (ctx) => { void openHdiSetup(ctx); });   // build-up layers, sequential lamination, microvia limits, via-in-pad (hdi.ts)
  action("drawFlexRegion", "Draw Flex Region", "", (ctx) => { void drawFlexArea(ctx, "flex"); });
  action("drawBendArea", "Draw Bend Area", "", (ctx) => { void drawFlexArea(ctx, "bend"); });
  action("drawStiffener", "Draw Stiffener", "", (ctx) => { void drawFlexArea(ctx, "stiffener"); });
  action("embeddedSetup", "Embedded Components Setup...", "", (ctx) => { void openEmbeddedSetup(ctx); });   // cavities, embedded parts and their checks (embedded.ts)
  action("drawCavity", "Draw Cavity", "", drawCavity);
  action("placeOnInnerLayer", "Place on Inner Layer...", "", placeOnInnerLayer);
  action("returnToSurface", "Return to Surface", "", returnToSurface);
  action("retraceSelected", "Retrace...", "", openRetrace);   // fit routed copper to the current width and pair gap rules (retrace.ts)
  action("boardInsightHud", "Board Insight HUD", "", () => { toggleBoardInsightHud(); });   // what is under the cursor, beside it (hud.ts)
  installBoardInsightHud();
  action("timingVision", "Timing Vision", "", () => { toggleTimingVision(); });   // nets coloured by length / delay margin (timing-vision.ts)
  action("dynamicShapeVoiding", "Dynamic Shape Voiding", "", () => { toggleShapeVoiding(); });   // refill zones after every edit
  installTimingVision();
  action("designRuleSets", "Design Rule Sets...", "", (ctx) => { void openRuleSets(ctx); });
  action("fanoutBga", "Fanout BGA...", "", openBgaFanout);
  action("routePlanner", "Route Planner...", "", openRoutePlanner);   // the open connections planned before routing: order, corridors, blockers, congestion (route-planner.ts)
  action("mainPathView", "Main Path View...", "", openMainPaths);   // device-to-device connections, small parts folded away, or the supply rails (main-paths.ts)
  action("importPadDelays", "Pad-to-Die Delays...", "", (ctx) => { void importPadDelays(ctx); });
  action("importGerbers", "Gerber Files...", "", (ctx) => { void importGerbers(ctx); });   // Gerber + drill (+ IPC-D-356) into a new board of the project (gerber-import.ts)   // a package delay table onto a footprint's pads (pad-delays.ts)
  action("printedElectronics", "Printed Electronics...", "", openPrinted);   // crossings of inks on different layers need dielectric (printed.ts)   // dogbone fanout of a grid-array footprint (bga-fanout.ts)
  action("arInspect", "AR Inspect", "", (ctx) => { void toggleArInspect(ctx); });   // the board over the live camera (ar-inspect.ts)
  action("databaseLibraries", "Database Libraries...", "", openDatabaseLibraries);   // .kicad_dbl parts served by the server (dblib.ts)
  action("projectSecrets", "Project Secrets...", "", openProjectSecrets);
  action("plmWebhooks", "PLM Webhooks...", "", openWebhooks);
  action("projectReleases", "Releases...", "", () => { openReleases(); });   // the project's releases, each a kept version with its checks (lifecycle.ts)
  action("requirements", "Requirements...", "", (ctx) => { openRequirements(ctx); });   // requirements linked to parts, nets and rules (lifecycle.ts)
  action("reliabilityAnalysis", "Reliability Analysis...", "", openReliability);   // parts-count FIT and MTBF (reliability.ts)   // custom rules grouped into sets, checked one set at a time (rule-sets.ts)
  action("queryBatchEdit", "Query and Batch Edit...", "", openQueryEdit);   // select by a rule expression, edit every match at once (query-edit.ts)
  action("panelize", "Panelize (Board Array)...", "", openPanelize);   // nx by ny copies with rails, tabs, mouse bites or V-scores (panelize.ts)
  action("bodyClearance", "3D Body Clearance...", "", openBodyClearance);   // part bodies in 3D, flat and folded at the bends (body-clearance.ts)
  action("testpointManager", "Testpoint Manager...", "", openTestpointManager);   // test point per net for a fixture or flying probe (testpoints.ts)
  action("enclosureFromBoard", "Enclosure from Board...", "", openEnclosure);   // a base and lid fitted to the board, STEP / STL (enclosure.ts)
  action("layoutCandidates", "Layout Candidates...", "", openLayoutCandidates);   // Auto Place several ways, compared side by side, kept as branches (layout-candidates.ts)
  action("reuseLayout", "Reuse Past Layout...", "", openLayoutReuse);   // place a chip's cluster the way it sat on another board (layout-reuse.ts)
  action("optimizeSwaps", "Optimize Pin and Gate Swaps...", "", openPinSwaps);   // swap groups and gates over the whole board (pin-swaps.ts)
  action("mcadExchange", "MCAD Exchange (IDX)...", "", (ctx) => { void openMcadExchange(ctx); });   // incremental ECAD/MCAD exchange (mcad-exchange.ts)
  action("mcadImport", "IDX from MCAD...", "", (ctx) => { void importIdx(ctx); });
  installMcadNotice((o) => { void openMcadExchange(toolCtx({}) as ToolCtx, o); });   // changes from Onshape, Fusion 360 or FreeCAD that wait for review (onshape-link.ts)
  action("simplifyPolygons", "Simplify Polygons", "", simplifyPolygons);
  action("mergePolygons", "Merge Polygons", "", booleanPolygons("mergePolygons"));
  action("subtractPolygons", "Subtract Polygons", "", booleanPolygons("subtractPolygons"));
  action("intersectPolygons", "Intersect Polygons", "", booleanPolygons("intersectPolygons"));
  action("editTeardrops", "Edit Teardrops...", "", openEditTeardrops);   // GLOBAL_EDIT_TOOL::EditTeardrops
  action("repairBoard", "Repair Board", "", repairBoard);   // BOARD_EDITOR_CONTROL::RepairBoard
  action("collect3DModels", "Collect And Embed 3D Models", "", (ctx) => { void embed3DModels(ctx); });   // PCB_CONTROL::CollectAndEmbed3DModels
  action("boardReannotate", "Geographical Reannotate...", "", openReannotate);   // BOARD_REANNOTATE_TOOL::ShowReannotateDialog
  action("removeUnusedPads", "Remove Unused Pads...", "", openUnusedPads);   // GLOBAL_EDIT_TOOL::RemoveUnusedPads
  action("updatePcbFromSchematic", "Update PCB from Schematic...", "F8", (ctx) => { void openUpdatePcb(ctx); });
  // MULTICHANNEL_TOOL (Tools > Multi-Channel and the selection menu's Multi-Channel sub-menu) and PCB_CONTROL::ApplyDesignBlockLayout
  action("generatePlacementRuleAreas", "Generate Placement Rule Areas...", "", generatePlacementRuleAreas);
  action("repeatLayout", "Repeat Layout...", "", (ctx) => { void repeatLayout(ctx); });
  action("updateLinkedLayouts", "Update Linked Layouts", "", (ctx) => { void updateLinkedLayouts(ctx); });
  action("unlinkLayout", "Unlink Layout", "", unlinkLayout);
  action("expandToMatchingTopology", "Expand Selection by One Step", "", (ctx) => expandSelection(ctx, false));
  action("expandToLargestTopology", "Expand Selection to Largest Matching Topology", "", (ctx) => expandSelection(ctx, true));
  action("applyDesignBlockLayout", "Apply Design Block Layout", "", (ctx) => { void applyDesignBlockLayout(ctx); });
  installMultichannel();
  action("appendBoard", "Append Board...", "", (ctx) => { void appendBoardFromFile(ctx); });   // PCB_CONTROL::AppendBoardFromFile
  action("importNetlist", "Netlist...", "", (ctx) => { openImportNetlist(ctx); });
  action("importSpecctraSession", "Specctra Session...", "", (ctx) => { void importSpecctraSession(ctx); });
  action("migrate3DModels", "Migrate 3D Models...", "", (ctx) => { void migrate3DModels(ctx); });
  // GLOBAL_EDIT_TOOL::ExchangeFootprints (DIALOG_EXCHANGE_FOOTPRINTS)
  action("updateFootprint", "Update Footprint...", "", (ctx) => { openExchangeFootprints(ctx, "updateFootprint"); });
  action("updateFootprints", "Update Footprints from Library...", "", (ctx) => { openExchangeFootprints(ctx, "updateFootprints"); });
  action("changeFootprint", "Change Footprint...", "", (ctx) => { openExchangeFootprints(ctx, "changeFootprint"); });
  action("changeFootprints", "Change Footprints...", "", (ctx) => { openExchangeFootprints(ctx, "changeFootprints"); });
  action("editTextAndGraphics", "Edit Text & Graphics Properties...", "", openTextAndGraphics);   // GLOBAL_EDIT_TOOL::EditTextAndGraphics
  action("globalDeletions", "Global Deletions...", "", openGlobalDeletions);   // GLOBAL_EDIT_TOOL::GlobalDeletions
  action("editFootprintFields", "Bulk Edit Footprint Fields...", "", openFootprintFields);
  action("runDRC", "Design Rules Checker", "", openDrc);
  action("clearMarkers", "Clear DRC Markers", "", clearDrcMarkers);
  action("prevMarker", "Previous Marker", "", prevMarker);
  action("nextMarker", "Next Marker", "", nextMarker);
  action("excludeMarker", "Exclude Marker", "", () => excludeMarker());
  // View > Panels > Net Inspector: the docked panel (PCB_EDIT_FRAME's m_netInspectorPanel), a check item
  action("netInspector", "Net Inspector", "", () => showPane("netinsp"));
  action("showNetInspector", "Net Inspector", "", () => showPane("netinsp"));
  // View > Panels > Geometric Constraints: PCB_EDIT_FRAME's docked PANEL_CONSTRAINTS (the footprint editor keeps the dialog)
  action("showConstraintsPanel", "Geometric Constraints", "", () => showPane("constraints"));
  // EDIT_TOOL::EditVertices: the Edit Vertices pane for the one selected zone or polygon
  action("editVertices", "Edit Corners...", "", () => { openVertexEditor(); });
  action("boardStatistics", "Board Statistics", "", openBoardStatistics);
  action("emSimulation", "EM Simulation (openEMS)...", "", openEmSimulation);   // ours: the antenna and RF feed through openEMS on the server
  action("signalIntegrity", "Signal Integrity...", "", openSignalIntegrity);   // ours: reference plane, return vias, via stubs and backdrill (sim/si-check.ts)
  action("powerIntegrity", "Power Integrity...", "", openPowerIntegrity);   // ours: DC voltage drop and current density (sim/ir-drop.ts), AC PDN impedance (sim/pdn-ac.ts)
  action("thermalMap", "Thermal Map...", "", openThermalMap);
  action("thermal3d", "3D Thermal Simulation...", "", openThermal3d);
  action("analyzePoint", "Analyze Point", "", openPointAnalysis);   // ours: the docked Point Analysis pane, probe mode on (point-probe.ts; right-click > Analyze Point probes where the menu opened)
  action("offGridItems", "Off-Grid Items...", "", openOffGrid);   // ours: footprints, vias and track ends off the grid, and the fix (pcb-tools/off-grid.ts)   // ours: the board's temperature from the parts' power and the rails' copper, coupled with the DC drop (sim/thermal.ts)
  action("inspectClearance", "Clearance Resolution", "", openClearance);
  action("inspectConstraints", "Constraints Resolution", "", openConstraints);
  action("showFootprintAssociations", "Show Footprint Associations", "", openFootprintAssociations);
  action("diffFootprint", "Compare Footprint with Library", "", openDiffFootprint);
  // ZONE_FILLER_TOOL: the browser's own filler (web/domains/pcb/fab/zonefill.ts)
  action("zoneFillAll", "Fill All Zones", "B", zoneFillAll);
  action("zoneFill", "Draft Fill Selected Zone(s)", "", zoneFillSelected);
  (window as unknown as { PcbZoneFill: unknown }).PcbZoneFill = { fillAll: zoneFillAll, fillSelected: zoneFillSelected, run: runZoneFill };
  installBoardCommitHooks();
  commitObservers.push((phase, changes, label) => noteCommit(phase, changes as KChange[], label, () => toolCtx({}) as ToolCtx));
  commitObservers.push((phase, changes) => noteLiveDrc(phase, changes as KChange[]));   // ours: Live DRC (../live-drc.ts)
  commitObservers.push((phase) => noteAssertions(phase));   // ours: design assertions measured after each edit (assertions.ts)
  undoObservers.push(() => noteAssertions("after"));        // an undo or a redo is an edit too
  assertionUi.open = () => openRequirements(toolCtx({}) as ToolCtx);
}
/** The schematic editor's Tools > Update PCB from Schematic… (F8) opens the board and runs the same dialog there. */
function installSchActions(): void {
  if (typeof CollabTools === "undefined") return;
  const sch = CollabTools.sch as (ToolModule & { actions?: Record<string, unknown> }) | undefined;
  if (sch && sch.actions) (sch.actions as Record<string, unknown>).projectReleases = { id: "projectReleases", label: "Releases...", key: null, run: () => { openReleases(); return true; } };
  if (sch && sch.actions) (sch.actions as Record<string, unknown>).requirements = { id: "requirements", label: "Requirements...", key: null, run: (ctx: ToolCtx) => { openRequirements(ctx); return true; } };
  if (sch && sch.actions) (sch.actions as Record<string, unknown>).signalHarnesses = { id: "signalHarnesses", label: "Signal Harnesses...", key: null, run: (ctx: ToolCtx) => { openHarnesses(ctx); return true; } };   // harness definitions on bus aliases (harnesses.ts)
  if (sch && sch.actions) (sch.actions as Record<string, unknown>).placeHarnessConnector = { id: "placeHarnessConnector", label: "Harness Connector", key: null, run: (ctx: ToolCtx) => { placeHarnessConnector(ctx); return true; } };
  for (const [k, label, fn] of [["databaseLibraries", "Database Libraries...", openDatabaseLibraries], ["projectSecrets", "Project Secrets...", openProjectSecrets], ["plmWebhooks", "PLM Webhooks...", openWebhooks]] as [string, string, (c: ToolCtx) => void][])
    if (sch && sch.actions) (sch.actions as Record<string, unknown>)[k] = { id: k, label, key: null, run: (ctx: ToolCtx) => { fn(ctx); return true; } };
  if (sch && sch.actions) (sch.actions as Record<string, unknown>).reliabilityAnalysis = { id: "reliabilityAnalysis", label: "Reliability Analysis...", key: null, run: (ctx: ToolCtx) => { openReliability(ctx); return true; } };
  if (sch && sch.actions) (sch.actions as Record<string, unknown>).updatePcbFromSchematic = { id: "updatePcbFromSchematic", label: "Update PCB from Schematic...", key: "F8", run: (ctx: ToolCtx) => { void updatePcbFromSchematicEditor(ctx); return true; } };
}
installPcbDialogs();
window.addEventListener("kc-pcb-tools", installPcbDialogs);
installSchActions();

/**
 * PCB_CONTROL::CollectAndEmbed3DModels (embed-models.ts): the board's new files first (BOARD::GetEmbeddedFiles()->AddFile,
 * outside the commit), then the footprints' model paths as one "Embed 3D Models" step, and the info bar's count for 5 s.
 */
async function embed3DModels(ctx: ToolCtx): Promise<void> {
  const doc = E.kdoc as (KDoc & { embeddedFiles?: SNode | null }) | null;
  if (!doc || doc.type !== "pcb" || (doc as { fpEditor?: boolean }).fpEditor) return;
  if (E.viewOnly) { ctx.toast("This board is read-only"); return; }
  const projectModel = (globalThis as { KiCadProjectModel?: (stem: string, ext?: string) => string | null }).KiCadProjectModel || null;
  const r = await collectAndEmbed3DModels(doc.items.values() as Iterable<{ id: string; kind: string; node: SNode }>, doc.embeddedFiles, async (url) => {
    const res = await fetch(url, { credentials: "same-origin" }); return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
  }, projectModel);
  if (E.kdoc !== doc || r.count <= 0) return;
  const PT = (window as unknown as { PcbTools: { replacedChange(item: unknown, node: SNode): KChange } }).PcbTools;
  if (r.files.length) { const change = (KiCadCanvas as unknown as { boardSetup: { embeddedFilesChange(files: string[]): KChange } }).boardSetup.embeddedFilesChange(r.files); sendOp([change], false); applyChanges([change]); }
  const changes: KChange[] = [];
  for (const f of r.footprints) { const it = doc.items.get(f.id); if (it) changes.push(PT.replacedChange(it, f.node as SNode)); }
  if (changes.length) { ctx.commit(changes, "Embed 3D Models"); ctx.requestRender(); }
  toast(embeddedCountMessage(r.count), 5000);
}
