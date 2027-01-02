// sch-tools — schematic editing tools for the web editor: wires and buses with
// KiCad's 90° routing and automatic junctions, bus entries, no-connects, labels,
// text, symbol and power-symbol placement, directive labels, graphic shapes
// (rectangle, circle, arc, lines, polygon, bezier, text box, table, rule area,
// image), hierarchical sheets (their file is created on the server first) and
// sheet pins, net highlighting, rotate / mirror / duplicate, the connected drag
// of one item or a multi-selection, KiCad's interactive delete tool and delete
// of the non-symbol items app.js does not select itself.
//
// Registers on window.CollabTools.sch; app.js drives the hooks documented at its
// "editing tools" seam.  Edits are whole-item changes built from a *cloned* node,
// so commit() can still serialise the untouched original as the undo step.  The
// DOM is only touched once a stage is handed over, so the logic runs under node.
//
// Built by 'npm run build:sch-tools' into static/sch-tools.js, a classic script (IIFE) that registers
// window.CollabTools.sch; the modules follow the sections of the original file.
import * as smartGuides from "../smart-guides";
import * as smartDrag from "./smart-drag";
import { boxLineFlags, lineEndAt, lineEndDangling, putSelEnd, selEndKeys, selectThreshold } from "./line-ends";
import type { NetHighlighter, Pt, SchCtx } from "./types";
import { root } from "../root";
import { actions, runAction } from "./actions";
import { isLockedItem, isLockedNode, modifyLock, setLockedNode } from "./lock";
import { bodyStyleMenu, carriedProperties, chooseBodyStyle, chooseSymbolUnit, libBodyStyles, placeSymbolUnit, symbolMenuConditions, symbolUnitMenu, annotate, annotateChanges, annotateMessages, clearAnnotation, clearAnnotationChanges, cycleBodyStyle, incrementAnnotationChanges, editFieldPrompt, libUnits, placeNextUnit, showDatasheet, splitRef, stepUnit, toggleSymbolFlag, symbolShownText, unplacedUnits, annotateHierarchy, clearAnnotationHierarchy, replaceDuplicateIds, checkAnnotation, compareRef, deserializeTracker, inferredSelection, instanceOn, newSymbolMinRef, refOn, serializeTracker, setInstanceOn, sheetOf, sheetReferences, subReference, unitOn, recomposeChanges, suffixCtx, suffixCtxOf, suffixSheetOf, baseRefOn, baseRefFromUser, setUserRef, composedRefLabel, newSymbolSuffixes, shareNewSymbolBase, writeSharedRefs } from "./annotate";
import { nextRefSuffix } from "../../canvas/ref-suffix";
import { areaCandidates, candInPoly, crossProbeZoomRatio, polyArea, bodyAndPinsBox, candBox, candHit, candInBox, candOfKey, clickCandidates, collectHits, fieldKey, guessCandidates, narrowCands, pinKey, selectableItem, shapeFilled, sheetBody } from "./guess";
import { autoplaceNode, autoplaceSelection, bodyBox, expectedPowerValue, fieldExtent, globalPowerPin, symbolPins, autoplaceLabelNode } from "./autoplace";
import { dropCarry, placeCarry, placeText, singleClickPlace, startCarry, placeLabel } from "./carry";
import { assignPastedRef, clipboardText, copyAsText, copySelection, cutSelection, duplicateSelection, parseClipboard, pasteChanges, pasteText, placeImported, setReference, annotatePastedUnique, annotationSettings, pasteSelection, pasteSpecial, pastedSheetRecursion, pastedSheetSync, schItemAsText } from "./clipboard";
import { addMissingInstance, dropInstances, instanceEntries, moveInstanceChanges, pastedSheetInstanceChanges, putInstance } from "./sheet-instances";
import { CLIP, clipRead, clipWrite, cursorOf, selectedItems, setSelectionIds } from "./commands";
import { junctionAt, needsJunction, pinsAt } from "./connect";
import { convertNode, convertSelection, validNetname } from "./convert";
import { autostartKind, danglingEnds, danglingLabelIds, dragJunctions, drawOverlay } from "./dangling";
import { type PromptFn, cursorNow, cursorPos, autostartAt, isPowerSymbol, onDownCapture, onKeyCapture, onUpCapture, pickSymbol, placeClassLabel, powerSymbols, setPromptImpl } from "./dom";
import { beginDrag, cancelDrag, cleanupAt, connPoints, cycleLineMode, endDrag, foldChanges, makeAnchor, modeText, moveDrag, orthoLineDrag, ridersOf, setDragMode, setMouseDragMode, setLineMode, junctionMerges } from "./drag";
import { libraryTests, libraryWants, hasDuplicatePins, effectivePad } from "./erc-library";
import { hierarchyTests, isGroundName, letterSubReference, normalizeSimilar, stackedPinNotationValid, checkAnnotate, duplicateRefMarkers } from "./erc-tests";
import { cleanupSheetPins, ercCheck, ercNets, itemRef, pinItemRef, runERC, subsheetDoc, syncSheetPins, autoPlaceSheetPinsNode, pinErrorAt, pinErrorSeverity, stackedPins, strNumCmp, type ErcOpts, netTests, withKiids } from "./erc";
import { fieldsTableChanges, fieldsTableRows, openFieldsTable } from "./fields-table";
import { highlightClick, netItems, pickNet, setHighlight, terminalsOf } from "./highlight";
import { geomDist, hitNonSymbol, pickAny, pickNonSymbol, textRect } from "./hit";
import { busyMessage, hotkeyTool, onActivate, onDocChanged, onKey, onPointerDown, onPointerMove, onPointerUp, primeTool, undoRedo, vetoTool, wireKey } from "./hooks";
import { IMAGE_ACCEPT, type ImagePickerFn, openImagePicker, setImagePickerImpl } from "./images";
import { analyzePoint, cancelWire, editTxn, explicitJunctionAllowed, explicitJunctionNeeded, finishWire, previewJunctions, txnCleanUp, txnTrimWire } from "./junction";
import { expandConnectionGraphically, expandConnectionWithGraph, selectConnection, selectNode, stepNetItem } from "./netwalk";
import { SHEET_FILE_OFF, SHEET_NAME_OFF, arcNode, base64ToBytes, bezierNode, busEntryNode, bytesToBase64, circleNode, classLabelNode, imageData, imageNode, imageSize, junctionNode, labelNode, lineNode, noConnectNode, polygonNode, polylineNode, rectangleNode, ruleAreaNode, sheetNode, sheetCorner, sheetPinNode, ellipseFromBox, ellipseArcAngles, ellipseNode, symbolNode, tableNode, drawTableNode, drawTableSize, textBoxNode, autoplaceSheetFields, placeFlagFields, labelShapeFollowers, hierLabelShapeChanges, sheetPinShapeChanges } from "./nodes";
import { MX, MY, RCCW, anchorOf, cloneNode, mirrorNode, mul, orientOf, orientSymbol, rotateNode, shiftNode, tFrom } from "./orient";
import { ghostSegs } from "./overlay";
import { collisionInit, collisionMarkers } from "./collision";
import { EDIT_BORDER_PX, applyPointEdit, editFollowers, editHandles, editPointColors, editPoints, ellipseAngleAt, imageBoundingSize, imageOriginOffset, polygonEdgeDrag, rectRadiusFor, pointEditEnd, pointEditMove, pointEditStart, textBoxMinSize, addCorner, arcEditPoints, canAddCorner, canRemoveCorner, cycleArcEditMode, findEditPoint, nextArcEditMode, removeCorner } from "./point-edit";
import { incrementLabelNode, incrementSelection, incrementStringPart, incrementText, rememberPlaced, repeatLast } from "./repeat";
import { deleteAt, deleteChanges, deleteSelected, duplicateSelected, orientSelected } from "./selection-edits";
import { build45Leader, cancelDraw, drawClick, drawPreviewNode, finishDraw, ruleAreaLeader, ruleAreaOutline } from "./shapes";
import { currentDoc, emptySheetDoc, ensureSheetDoc, nextPage, placeSheet, placeSheetPin, relPath, sheetEdgeAt, sheetInstance, sheetPathHere, sheetPinClick, sheetPinPoint, beginSheetPinMove, movedPinNode } from "./sheets";
import { snapAnchors, snapConn, snapRanges, bestDragOrigin, resolveSnap, schConstruction } from "./snap";
import { DELETE_CURSOR, S, TOOLS, K } from "./state";
import { alignEdgeChanges, alignEdges, alignToGrid, alignToGridChanges, breakAgain, breakWire, breakWireChanges, endBreak, halfGrid, moveExactChanges, moveExactly, rotationCentre, selectionCentre, swapChanges, swapNodes, swapSelection, transformChanges, transformNode, transformSelected, itemPosition, setImageFlipImpl, sheetAutoplaceFields } from "./transforms";
import { harnessConnectorNodes, harnessEditError, harnessLabel, harnessList, harnessNets, harnessUses } from "./harness";
import { busForUnfolding, busLabelsOf, busMembers, printBusForUI, unfoldAction, unfoldBus, unfoldEntries, unfoldMembers } from "./unfold";
import { ghost, itemSexpr, modChange, ruleAreaId, typeNameFor, addNode } from "./util";
import { schArcDrawMode } from "./arcs";
import { PIN_HELPERS, labelShapeForPin, pinAltFunction, pinAlternates, pinAt, pinBox, pinHelper, pinOf, pinProperties, setAltPinFunction, singleNetLabelForPin, swapPinLabels, swapPins, swapUnitLabels, sameSymbolMultiUnitSelection } from "./pins";
import { autoRotateChanges, autoRotateNode, autoRotateOf, labelOrientationForPoint, sameTextAutoplaceChanges, setAutoRotate, setOverlappingItems, setSpinOfNode, spinOfNode } from "./autorotate";
import { itemDescription, msgPanelInfo } from "./msgpanel";
import { cancelMemberPick, pickNewMember } from "./pick-member";
import { computeBreakPoint, isTerminalPoint, mergeOverlap, simplify, simplifyWireList, sourceLine, startWire, switchPosture, undoSegment, wireClick, wireFollow, wirePoints } from "./wire";

root.CollabTools = root.CollabTools || {};
// built first, then registered: the module carries more than SchToolModule declares (the hooks app.js
// probes for, the commands, and the internals under _ for tests)
const sch = {
  id: "sch", tools: TOOLS.map((t) => ({ id: t.id, label: t.label, key: t.key, icon: t.icon, cursor: t.cursor })),
  onActivate, onPointerDown, onPointerMove, onPointerUp, onKey, drawOverlay, onDocChanged, ghostSegs, vetoTool,
  // ACTIONS::undo / redo with an operation in flight; a tool started by its hotkey (primed at the cursor)
  undoRedo, hotkeyTool(id: string, ctx: SchCtx, at?: Pt | null) { return hotkeyTool(ctx, id, at); }, primeTool,
  // SCH_POINT_EDITOR's corner conditions for the context menu
  canAddCorner, canRemoveCorner,
  // SCH_ACTIONS::properties on the item being placed; SYMBOL_UNIT_MENU and BODY_STYLE_MENU (sch_edit_tool.cpp)
  carriedProperties,
  symbolMenus: { conditions: symbolMenuConditions, units: symbolUnitMenu, bodyStyles: bodyStyleMenu, selectUnit: chooseSymbolUnit, placeUnit: placeSymbolUnit, selectBodyStyle: chooseBodyStyle },
  // for tests and the props panel
  state: S, select(id: string | null) { if (!id || S.sel !== id) S.selEnds = null; S.sel = id || null; }, selEndKeys, putSelEnd, boxLineFlags, setPrompt(fn: PromptFn) { setPromptImpl(fn); }, setNetHighlighter(h: NetHighlighter | null) { S.netHL = h || null; }, setImagePicker(fn: ImagePickerFn) { setImagePickerImpl(fn); },
  // connected drag engine, shared with app.js's select tool (symbols and sheets; an array drags a multi-selection)
  beginDrag, moveDrag, endDrag, cancelDrag, setDragMode, setMouseDragMode, setLineMode, cycleLineMode, modeText,
  // REMOVED changes (plus junction cleanup) for one item or a multi-selection; the net of an item on this sheet
  deleteChanges, netItems,
  // SCH_*::GetMsgPanelInfo of one selected item (the message panel); the KICURSOR the running tool switched to
  msgPanelInfo, itemDescription, cursorNow, cursorPos,
  // ACTIONS::pickNewGroupMember (SCH_GROUP_TOOL::PickNewMember's picker, dialogs/groups.ts) and its cancel handler
  pickNewMember, cancelMemberPick,
  // UpdateMsgPanel / SetMsgPanel( item ) while a tool runs: the item on the cursor or the one being point-edited
  // is the message panel's subject, refreshed as it changes (key)
  msgPanelSubject(): { item: KItem; key: string } | null {
    const c = S.carry; if (c && c.item) return { item: c.item, key: "carry|" + K.serialize(c.node) };
    const pe = S.pedit; if (pe) return { item: pe.item, key: "pedit|" + K.serialize(pe.item.node) };
    // EE_GRAPHIC_TOOL / SCH_DRAWING_TOOLS: SetMsgPanel( item ) for the shape, sheet, table or rule area being drawn
    const ctx = S.ctx, dn = ctx && S.draw ? drawPreviewNode(ctx) : null;
    if (ctx && dn) { const it = ghost(ctx.doc, dn); if (it) return { item: it, key: "draw|" + K.serialize(dn).replace(/\(uuid "[^"]*"\)/g, "") }; }
    return null;
  },
  // KiCad's non-tool commands: { id: { id, label, key, run(ctx, opts) -> handled } }; app.js binds menus and keys to them
  actions, runAction, markers() { return S.markers; },
  // clipboard text in the desktop's format and its parser, ERC and annotation as pure functions over a doc
  // SCH_LABEL_BASE::SetLabelShape: what follows a hierarchical label's or a sheet pin's new shape
  labelShapeFollowers, hierLabelShapeChanges, sheetPinShapeChanges,
  clipboardText, parseClipboard, placeImported, ercCheck, incrementAnnotationChanges, ercHierarchy: (docs: { doc: KDoc; key: string; path?: string | null; page?: number; parent?: number | null; sheetId?: string | null; root?: boolean }[], opts?: ErcOpts | null) => {
    // the tests over every sheet at once: ERC_TESTER's hierarchy-wide tests, then the ones on whole nets
    const infos = docs.map((d) => ercNets(d.doc));
    // each instance's sheet symbols from the top down (the parent's sheet item named by sheetId), for the reference suffixes
    const chain = (i: number): (SNode | null)[] => { const out: (SNode | null)[] = []; for (let k = i, n = 0; k >= 0 && n < 64; n++) { const d = docs[k], p = d.parent; if (p === null || p === undefined || !d.sheetId) break; const it = docs[p].doc.items.get(d.sheetId); out.unshift(it ? it.node : null); k = p; } return out; };
    const per = hierarchyTests(docs.map((d, i) => ({ doc: d.doc, key: d.key, path: d.path, page: d.page, nets: infos[i].nets, sheets: chain(i), suffixMode: !!(opts && opts.suffixMode) })), itemRef, pinItemRef);
    const nets = netTests(docs.map((d, i) => ({ doc: d.doc, key: d.key, info: infos[i], parent: d.parent, sheetId: d.sheetId, root: d.root })), opts);
    // the library tests (TestLibSymbolIssues, TestPinMap, TestFootprintLinkIssues) when the run brought the libraries
    const libs = opts && opts.libraries ? libraryTests(docs.map((d) => ({ doc: d.doc })), opts.libraries, itemRef, pinItemRef) : null;
    return per.map((l, i) => withKiids(l.concat(nets[i], libs ? libs[i] : [])));
  },
  // SCH_EDIT_FRAME::CheckAnnotate( handler, ANNOTATE_ALL ) over the hierarchy's sheets: the number of annotation errors
  checkAnnotate, duplicateRefMarkers, annotateChanges, annotateHierarchy, recomposeChanges, nextRefSuffix, suffixCtx, suffixCtxOf, suffixSheetOf, baseRefOn, baseRefFromUser, setUserRef, composedRefLabel, newSymbolSuffixes, shareNewSymbolBase, writeSharedRefs, clearAnnotationHierarchy, replaceDuplicateIds, checkAnnotation, sheetReferences, inferredSelection, serializeTracker, deserializeTracker, annotateMessages, clearAnnotationChanges, fieldsTableRows, fieldsTableChanges, busMembers,
  libraryWants,
  _: { setFollow(on: boolean) { S.forceFollow = !!on; }, smartGuides, smartDrag, addNode, hasDuplicatePins, effectivePad, instanceEntries, putInstance, dropInstances, addMissingInstance, moveInstanceChanges, pastedSheetInstanceChanges, pastedSheetSync, junctionMerges, sheetAutoplaceFields, annotatePastedUnique, annotationSettings, pastedSheetRecursion, schItemAsText, itemPosition, setImageFlipImpl, pasteSpecial, pasteSelection, isGroundName, stackedPinNotationValid, normalizeSimilar, letterSubReference, pinErrorAt, pinErrorSeverity, stackedPins, strNumCmp, isLockedNode, isLockedItem, setLockedNode, modifyLock, lineEndAt, lineEndDangling, selectThreshold, danglingLabelIds, dragJunctions, schArcDrawMode, pinAt, pinBox, pinAltFunction, pinOf, pinProperties, pinHelper, PIN_HELPERS, swapPinLabels, swapPins, swapUnitLabels, sameSymbolMultiUnitSelection, singleNetLabelForPin, labelShapeForPin, pinAlternates, setAltPinFunction, labelOrientationForPoint, setOverlappingItems, autoRotateNode, autoRotateChanges, autoRotateOf, setAutoRotate, sameTextAutoplaceChanges, setSpinOfNode, spinOfNode, textBoxMinSize, globalPowerPin, breakAgain, sourceLine, danglingEnds, endBreak, onKeyCapture, onUpCapture, onDownCapture, selectedItems, setSelectionIds, cursorOf, pasteChanges, pasteText, cutSelection, copySelection, duplicateSelection, copyAsText, incrementText, incrementLabelNode, repeatLast, rememberPlaced,
    convertNode, convertSelection, validNetname, symbolPins, bodyBox, expectedPowerValue, fieldExtent, autoplaceNode, autoplaceSelection, splitRef, setReference, assignPastedRef, annotate, clearAnnotation, compareRef, newSymbolMinRef, subReference, sheetOf, setInstanceOn, instanceOn, refOn, unitOn,
    ercNets, runERC, subsheetDoc, syncSheetPins, cleanupSheetPins, autoPlaceSheetPinsNode, transformNode, transformChanges, transformSelected, selectionCentre, halfGrid, swapNodes, swapChanges, swapSelection,
    alignToGridChanges, alignToGrid, alignEdgeChanges, alignEdges, moveExactChanges, moveExactly, rotationCentre, breakWireChanges, breakWire, openFieldsTable, unfoldMembers, unfoldEntries, busForUnfolding, printBusForUI, busLabelsOf, unfoldBus, unfoldAction, harnessConnectorNodes, harnessEditError, harnessLabel, harnessList, harnessNets, harnessUses,
    areaCandidates, candInPoly, crossProbeZoomRatio, polyArea, clickCandidates, collectHits, guessCandidates, narrowCands, candOfKey, candInBox, candBox, candHit, pinKey, fieldKey, sheetBody, bodyAndPinsBox, selectableItem, shapeFilled,
    selectConnection, selectNode, stepNetItem, expandConnectionWithGraph, expandConnectionGraphically, incrementSelection, incrementStringPart, snapAnchors, snapRanges, resolveSnap, bestDragOrigin, schConstruction, editFieldPrompt, toggleSymbolFlag, stepUnit, cycleBodyStyle, placeNextUnit, libUnits, libBodyStyles, showDatasheet, CLIP, clipWrite, clipRead,
    lineNode, junctionNode, noConnectNode, busEntryNode, labelNode, symbolNode, orientSymbol, rotateNode, mirrorNode, cloneNode, shiftNode,
    tFrom, orientOf, mul, RCCW, MX, MY, needsJunction, junctionAt, pinsAt, snapConn, simplify, simplifyWireList, computeBreakPoint, collisionInit, collisionMarkers, editPoints, addCorner, removeCorner, arcEditPoints, cycleArcEditMode, findEditPoint, nextArcEditMode, editHandles, editPointColors, EDIT_BORDER_PX, polygonEdgeDrag, ellipseAngleAt, imageBoundingSize, imageOriginOffset, rectRadiusFor, applyPointEdit, editFollowers, pointEditStart, pointEditMove, pointEditEnd, wireFollow, wireClick, wirePoints, undoSegment, switchPosture, wireKey, isTerminalPoint, mergeOverlap,
    analyzePoint, autostartKind, autostartAt, explicitJunctionNeeded, explicitJunctionAllowed, previewJunctions, editTxn, txnCleanUp, txnTrimWire, singleClickPlace, busyMessage, vetoTool, startWire, cancelWire, hitNonSymbol, textRect, pickNonSymbol,
    beginDrag, moveDrag, endDrag, placeText, orthoLineDrag, connPoints, makeAnchor, ridersOf, cleanupAt, foldChanges, startCarry, placeCarry, dropCarry, finishWire, deleteSelected, duplicateSelected, orientSelected, modChange,
    // graphic shapes, directive labels, power symbols and the delete tool
    rectangleNode, circleNode, arcNode, polylineNode, textBoxNode, classLabelNode, placeFlagFields, placeClassLabel, isPowerSymbol, powerSymbols, pickSymbol,
    drawClick, finishDraw, cancelDraw, drawPreviewNode, deleteChanges, deleteAt, pickAny, geomDist, anchorOf, DELETE_CURSOR,
    // sheets, sheet pins, tables, curves, polygons, rule areas, images and net highlighting
    build45Leader, ruleAreaLeader, ruleAreaOutline, placeLabel, autoplaceLabelNode, unplacedUnits, symbolShownText, IMAGE_ACCEPT,
    sheetNode, sheetCorner, sheetPinNode, ellipseFromBox, ellipseArcAngles, ellipseNode, tableNode, drawTableNode, drawTableSize, bezierNode, polygonNode, ruleAreaNode, imageNode, imageData, imageSize, bytesToBase64, base64ToBytes,
    placeSheet, ensureSheetDoc, sheetInstance, sheetPathHere, nextPage, emptySheetDoc, relPath, currentDoc, sheetEdgeAt, sheetPinPoint, sheetPinClick, placeSheetPin, beginSheetPinMove, movedPinNode,
    openImagePicker, netItems, terminalsOf, pickNet, highlightClick, setHighlight, typeNameFor, ruleAreaId, itemSexpr, SHEET_NAME_OFF, SHEET_FILE_OFF, autoplaceSheetFields },
};
root.CollabTools.sch = sch;
