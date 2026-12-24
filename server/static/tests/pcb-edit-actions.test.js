// pcb-edit-actions.test.js — KiCad parity of the board edit actions round 2 added (pcb-tools.js): EDIT_TOOL::FilletTracks,
// DOGBONE_CORNER_ROUTINE (ComputeDogbone), EDIT_TOOL::HealShapes, SwapPadNets / SwapGateNets with the gate swap menu
// state, PAD_TOOL's Copy / Paste / Push Pad Properties over a board's footprint pads, BOARD_EDITOR_CONTROL::AssignNetclass,
// the Local Ratsnest picker, the grid / drill origins in the board's (setup), Group Properties and group locks, and
// Append Board.
// Run: node server/static/tests/pcb-edit-actions.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, pcb = globalThis.CollabTools.pcb;
const IU = 1e6, S = P.state;

let passed = 0, failed = 0;
function test(name, fn) {
  S.move = null; S.enteredGroup = null; S.padSel = null; S.padAlso = null; S.sel.clear();
  pcb.setForm(() => true);
  try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || String(e)).split("\n").slice(0, 14).join("\n       ")); }
}
const HEAD = `(kicad_pcb (version 20260728) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user) (25 "Edge.Cuts" user))`;
const board = (body) => K.parseDoc(`${HEAD}\n${body}\n)`, "kicad_pcb");
function fakeCtx(doc, extra) {
  const log = { commits: [], toasts: [], selection: null };
  const ctx = Object.assign({
    K, doc, IU, isSch: false, zoom: 1, pxPerMm: 10, gridPitch: 0.25, snapOn: true, selected: null, items: [], viewOnly: false, live: true, selection: new Set(), cursor: [0, 0], activeLayer: "F.Cu",
    snap: (mm) => mm.map((v) => Math.round(v / 0.25) * 0.25), worldMm: () => [0, 0], requestRender() {}, applyLocal() {}, setSelected() {},
    setSelection(l) { log.selection = Array.from(l); ctx.selection = new Set(log.selection); }, setHighlight() {},
    commit(changes, label, opts) { log.commits.push({ changes, label, opts }); for (const c of changes) K.applyChange(doc, c, IU); pcb.onDocChanged(ctx); },
    toast(m) { log.toasts.push(m); }, setTool(t) { pcb.onActivate(t, ctx); },
  }, extra || {});
  pcb.onDocChanged(ctx);
  return { ctx, log };
}
const apply = (ctx, r) => { if (r.changes.length) ctx.commit(r.changes, r.label); };
const pt = (n, k) => { const c = K.kid(n, k); return [K.num(c[1]), K.num(c[2])]; };
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

// ---------------------------------------------------------------- Fillet Tracks
const SEG = (id, a, b, extra = "") => `(segment (start ${a[0]} ${a[1]}) (end ${b[0]} ${b[1]}) (width 0.25) (layer "F.Cu") (net "N1") ${extra} (uuid "${id}"))`;
test("Fillet Tracks: two segments meeting at a right angle get a tangent PCB_ARC and are cut back to its ends", () => {
  const doc = board(`${SEG("t1", [0, 0], [10, 0])}\n${SEG("t2", [10, 0], [10, 10], "(locked yes)")}`);
  const { ctx } = fakeCtx(doc);
  assert.equal(P.filletTracksCheck(["t1"]), "At least two straight track segments must be selected.");
  const r = P.filletTracks(doc, ["t1", "t2"], 2);
  assert.equal(r.label, "Fillet Tracks"); assert.equal(r.message, null);
  apply(ctx, r);
  const arcs = Array.from(doc.items.values()).filter((it) => it.kind === "arc");
  assert.equal(arcs.length, 1);
  const a = arcs[0].node;
  assert.deepEqual(pt(a, "start"), [8, 0]); assert.deepEqual(pt(a, "end"), [10, 2]);
  const m = pt(a, "mid"); assert.ok(near(m[0], 8 + 2 * Math.SQRT1_2, 1e-6) && near(m[1], 2 - 2 * Math.SQRT1_2, 1e-6), "mid on the 2 mm circle about (8, 2)");
  // the arc takes track 1's width, layer and net; track 2's lock is its own
  assert.equal(K.num(K.kid(a, "width")[1]), 0.25); assert.equal(K.str(K.kid(a, "layer")[1]), "F.Cu"); assert.equal(K.str(K.kid(a, "net")[1]), "N1");
  assert.deepEqual(pt(doc.items.get("t1").node, "end"), [8, 0]); assert.deepEqual(pt(doc.items.get("t2").node, "start"), [10, 2]);
  assert.deepEqual(r.select.slice(0, 2), ["t1", "t2"]); assert.equal(r.select.length, 3);
});
test("Fillet Tracks: a third item at the corner, collinear tracks and a radius too big report KiCad's messages", () => {
  const doc = board(`${SEG("t1", [0, 0], [10, 0])}\n${SEG("t2", [10, 0], [10, 10])}\n${SEG("t3", [10, 0], [20, 0])}`);
  const r = P.filletTracks(doc, ["t1", "t2", "t3"], 1);
  assert.equal(r.changes.length, 0); assert.equal(r.message, "Unable to fillet the selected track segments.");
  const doc2 = board(`${SEG("t1", [0, 0], [10, 0])}\n${SEG("t2", [10, 0], [20, 0])}`);
  assert.equal(P.filletTracks(doc2, ["t1", "t2"], 1).message, "Unable to fillet the selected track segments.");
  const doc3 = board(`${SEG("t1", [0, 0], [10, 0])}\n${SEG("t2", [10, 0], [10, 1])}`);
  const r3 = P.filletTracks(doc3, ["t1", "t2"], 5);
  assert.equal(r3.message, "Unable to fillet the selected track segments."); assert.equal(r3.changes.length, 0);
  // two corners, one of them too tight: some could not be filleted
  const doc4 = board(`${SEG("t1", [0, 0], [10, 0])}\n${SEG("t2", [10, 0], [10, 10])}\n${SEG("t3", [10, 10], [10.5, 10])}`);
  const r4 = P.filletTracks(doc4, ["t1", "t2", "t3"], 2);
  assert.equal(r4.message, "Some of the track segments could not be filleted."); assert.equal(r4.select.length, 4);
});

// ---------------------------------------------------------------- Dogbone Corners
const LINE = (id, a, b) => `(gr_line (start ${a[0]} ${a[1]}) (end ${b[0]} ${b[1]}) (stroke (width 0.1) (type default)) (layer "Edge.Cuts") (uuid "${id}"))`;
test("Dogbone Corners: ComputeDogbone puts the arc's centre on the bisector at the radius, through the corner", () => {
  const r = P.computeDogbone([0, 0], [10e6, 0], [10e6, 0], [10e6, 10e6], 1e6, true);
  // bisector from (10, 0) into the corner's inside: (-1, 1)/sqrt2; circle of 1 mm about it
  assert.deepEqual(r.arc.mid, [10e6, 0]);
  const c = [10e6 - 707107, 707107];
  for (const p of [r.arc.start, r.arc.end]) assert.ok(Math.abs(Math.hypot(p[0] - c[0], p[1] - c[1]) - 1e6) < 10, "on the cutter circle");
  assert.equal(r.arc.start[1], 0); assert.equal(r.arc.end[0], 10e6);
  assert.equal(r.smallMouth, false);
  assert.deepEqual(r.segA, [[0, 0], r.arc.start]); assert.deepEqual(r.segB, [[10e6, 10e6], r.arc.end]);
  assert.equal(P.computeDogbone([0, 0], [10e6, 0], [10e6, 0], [20e6, 0], 1e6, true), null, "parallel lines");
});
test("Dogbone Corners: the routine replaces the corner, an acute corner gets slots and the narrow-mouth message", () => {
  const doc = board(`${LINE("l1", [0, 0], [10, 0])}\n${LINE("l2", [10, 0], [10, 10])}`);
  const { ctx } = fakeCtx(doc);
  const r = P.shapeModify.modifyLines(doc, ["l1", "l2"], "dogboneCorners", 1, { radius: 1, addSlots: true });
  assert.equal(r.label, "Dogbone Corners"); assert.equal(r.message, null);
  apply(ctx, r);
  const arcs = Array.from(doc.items.values()).filter((it) => it.kind === "gr_arc");
  assert.equal(arcs.length, 1); assert.deepEqual(pt(arcs[0].node, "mid"), [10, 0]);
  assert.equal(K.str(K.kid(arcs[0].node, "layer")[1]), "Edge.Cuts");
  // an acute corner (about 26.6 degrees): the arc mouth is narrower than the cutter
  const doc2 = board(`${LINE("l1", [0, 0], [10, 0])}\n${LINE("l2", [10, 0], [0, 5])}`);
  const r2 = P.shapeModify.modifyLines(doc2, ["l1", "l2"], "dogboneCorners", 1, { radius: 1, addSlots: true });
  assert.equal(r2.message, "Some of the dogbone corners are too narrow to fit a cutter of the specified radius. Slots were added.");
  assert.equal(r2.changes.filter((c) => c.kind === "ADDED").length, 3, "the arc and two slot segments");
  const r3 = P.shapeModify.modifyLines(board(`${LINE("l1", [0, 0], [10, 0])}\n${LINE("l2", [10, 0], [0, 5])}`), ["l1", "l2"], "dogboneCorners", 1, { radius: 1, addSlots: false });
  assert.equal(r3.message, "Some of the dogbone corners are too narrow to fit a cutter of the specified radius. Consider enabling the 'Add Slots' option.");
  const r4 = P.shapeModify.modifyLines(board(`${LINE("l1", [0, 0], [10, 0])}\n${LINE("l2", [10, 0], [20, 0])}`), ["l1", "l2"], "dogboneCorners", 1, { radius: 1, addSlots: true });
  assert.equal(r4.message, "Unable to add dogbone corners to the selected lines.");
});

// ---------------------------------------------------------------- Heal Shapes
test("Heal Shapes: ConnectBoardShapes closes the gaps within the tolerance between the selected lines", () => {
  const doc = board(`${LINE("l1", [0, 0], [10, 0])}\n${LINE("l2", [10.5, 0.2], [10.5, 10])}\n${LINE("l3", [30, 30], [40, 30])}`);
  const { ctx } = fakeCtx(doc);
  const r = P.shapeModify.healShapes(doc, ["l1", "l2", "l3"], 3);
  assert.equal(r.label, "Heal Shapes"); apply(ctx, r);
  assert.deepEqual(pt(doc.items.get("l1").node, "end"), pt(doc.items.get("l2").node, "start"), "the corner meets");
  assert.deepEqual(pt(doc.items.get("l1").node, "end"), [10.5, 0]);
  assert.deepEqual(pt(doc.items.get("l3").node, "start"), [30, 30], "too far away: untouched");
  assert.equal(P.shapeModify.healShapes(doc, ["l1", "l2"], 3).changes.length, 0, "nothing left to heal");
});

// ---------------------------------------------------------------- Swap Pad Nets / Swap Gate Nets
const PAD = (num, x, net) => `(pad "${num}" smd rect (at ${x} 0) (size 1 1) (layers "F.Cu") ${net ? `(net "${net}")` : ""} (uuid "p${num}-${x}"))`;
const UFP = (id, ref, x, y, pads, units = "") => `(footprint "Lib:U" (layer "F.Cu") (uuid "${id}") (at ${x} ${y})
    (property "Reference" "${ref}" (at 0 -2 0) (layer "F.SilkS") (uuid "${id}-r") (effects (font (size 1 1) (thickness 0.15))))
    ${units} ${pads})`;
test("Swap Pad Nets: the nets turn in selection order and the copper on each pad's old net follows", () => {
  const doc = board(`${UFP("u1", "U1", 0, 0, PAD("1", 0, "A") + PAD("2", 5, "B") + PAD("3", 10, "C"))}
  (segment (start 0 0) (end 0 10) (width 0.25) (layer "F.Cu") (net "A") (uuid "ta"))
  (segment (start 5 0) (end 5 10) (width 0.25) (layer "F.Cu") (net "B") (uuid "tb"))`);
  const { ctx } = fakeCtx(doc);
  const plan = P.swapNets.swapPadNetsPlan(doc, ["u1#0", "u1#1"]);
  assert.equal(plan.label, "Swap Pad Nets"); assert.equal(plan.unselectedPads.length, 0);
  const r = P.swapNets.applyNetSwap(doc, plan, true, false); ctx.commit(r.changes, r.label);
  const pads = K.kids(doc.items.get("u1").node, "pad");
  assert.deepEqual(pads.map((p) => K.str(K.kid(p, "net")[1])), ["B", "A", "C"]);
  assert.equal(K.str(K.kid(doc.items.get("ta").node, "net")[1]), "B"); assert.equal(K.str(K.kid(doc.items.get("tb").node, "net")[1]), "A");
  assert.equal(P.swapNets.swapPadNetsPlan(doc, ["u1#0"]), null, "one pad");
});
test("Swap Pad Nets: an unselected pad on the copper is reported, locked copper stops it, conflicts are refused", () => {
  const doc = board(`${UFP("u1", "U1", 0, 0, PAD("1", 0, "A") + PAD("2", 5, "B"))}
  ${UFP("u2", "U2", 0, 10, PAD("1", 0, "A"))}
  (segment (start 0 0) (end 0 10) (width 0.25) (layer "F.Cu") (net "A") (locked yes) (uuid "ta"))`);
  const plan = P.swapNets.swapPadNetsPlan(doc, ["u1#0", "u1#1"]);
  assert.deepEqual(plan.unselectedPads.map((p) => `${p.ref}:${p.number}`), ["U2:1"]);
  assert.deepEqual(P.swapNets.applyNetSwap(doc, plan, true, false), { error: "Cannot swap nets of locked pads or connected copper unless Override Locks is enabled." });
  const r = P.swapNets.applyNetSwap(doc, plan, false, true);
  const u2 = r.changes.find((c) => c.id === "u2"); assert.equal(u2, undefined, "Ignore Unselected Pads leaves U2 alone");
  const r2 = P.swapNets.applyNetSwap(doc, plan, true, true);
  assert.ok(r2.changes.some((c) => c.id === "u2"), "Swap All Connected Pads changes U2 too");
  // the two pads joined by copper: their shared copper would get both nets
  const doc2 = board(`${UFP("u1", "U1", 0, 0, PAD("1", 0, "A") + PAD("2", 5, "A") + PAD("3", 10, "B"))}
  (segment (start 0 0) (end 5 0) (width 0.25) (layer "F.Cu") (net "A") (uuid "ta"))`);
  assert.deepEqual(P.swapNets.swapPadNetsPlan(doc2, ["u1#0", "u1#2", "u1#1"]), { error: "Cannot swap nets: connected items would receive conflicting nets." });
});
test("Swap Gate Nets: the units' pins hand their nets on; one unit asks for a target by name (Swap with %s)", () => {
  const units = `(units (unit (name "A") (pins "1" "2")) (unit (name "B") (pins "3" "4")) (unit (name "C") (pins "5")))`;
  const doc = board(UFP("u1", "U1", 0, 0, PAD("1", 0, "A1") + PAD("2", 2, "A2") + PAD("3", 4, "B1") + PAD("4", 6, "B2") + PAD("5", 8, "C1"), units));
  const { ctx } = fakeCtx(doc);
  assert.deepEqual(P.swapNets.gateSwapState(doc, ["u1#0"]), { multiple: false, targets: ["B"] });
  assert.deepEqual(P.swapNets.gateSwapState(doc, ["u1#0", "u1#2"]), { multiple: true, targets: [] });
  assert.deepEqual(P.swapNets.gateSwapState(doc, ["u1#0", "u1#4"]), { multiple: false, targets: [] }, "unequal pin counts");
  assert.deepEqual(P.swapNets.swapGateNetsPlan(doc, ["u1#0"]), { error: "Gate swapping must be performed on pads within one multi-gate footprint." });
  assert.deepEqual(P.swapNets.swapGateNetsPlan(doc, ["u1#0", "u1#4"]), { error: "Gate swapping must be performed on gates with equal pin counts." });
  const plan = P.swapNets.swapGateNetsPlan(doc, ["u1#0"], "B");
  const r = P.swapNets.applyNetSwap(doc, plan, true, false); ctx.commit(r.changes, r.label);
  assert.equal(r.label, "Swap Gate Nets");
  assert.deepEqual(K.kids(doc.items.get("u1").node, "pad").map((p) => K.str(K.kid(p, "net")[1])), ["B1", "B2", "A1", "A2", "C1"]);
  const same = board(UFP("u1", "U1", 0, 0, PAD("1", 0, "X") + PAD("2", 2, "Y") + PAD("3", 4, "X") + PAD("4", 6, "Y"), units));
  assert.deepEqual(P.swapNets.swapGateNetsPlan(same, ["u1#0", "u1#2"]), { error: "Gate swapping has no effect: all selected gates have identical nets." });
});

// ---------------------------------------------------------------- Copy / Paste / Push Pad Properties on a board
const RFP = (id, x, rot, padRot, size, libid = "Lib:R") => `(footprint "${libid}" (layer "F.Cu") (uuid "${id}") (at ${x} 0 ${rot})
    (property "Reference" "${id}" (at 0 -2 0) (layer "F.SilkS") (uuid "${id}-r") (effects (font (size 1 1) (thickness 0.15))))
    (pad "1" smd rect (at ${x - 1} 0 ${padRot}) (size ${size} ${size}) (layers "F.Cu") (net "N${id}") (uuid "${id}-p1"))
    (pad "2" smd rect (at ${x + 1} 0 ${padRot}) (size 1 1) (layers "F.Cu") (uuid "${id}-p2")))`;
test("Pad properties on a board: copy one footprint pad, paste it onto others with the orientation relative to each footprint", () => {
  const doc = board(`${RFP("f1", 0, 90, 135, 2)}\n${RFP("f2", 10, 0, 0, 1)}`);
  const { ctx } = fakeCtx(doc);
  assert.equal(P.fpPads.copyBoardPadSettings(doc, [], ["f1#0", "f1#1"]), false, "two pads");
  assert.equal(P.fpPads.copyBoardPadSettings(doc, ["f2"], ["f1#0"]), false, "a pad and a footprint");
  assert.equal(P.fpPads.copyBoardPadSettings(doc, [], ["f1#0"]), true);
  const ch = P.fpPads.pasteBoardPadChanges(doc, ["f2#0", "f2#1"]); ctx.commit(ch, "Paste Pad Properties");
  const pads = K.kids(doc.items.get("f2").node, "pad");
  for (const p of pads) { assert.deepEqual(K.kid(p, "size").slice(1), [2, 2]); assert.equal(K.atOf(p)[2], 45, "135 - 90 + 0"); }
  assert.equal(K.str(K.kid(pads[0], "net")[1]), "Nf2", "the net stays"); assert.equal(K.str(pads[0][1]), "1"); assert.equal(K.atOf(pads[1])[0], 11, "the position stays");
});
test("Push Pad Properties on a board: the pad's footprint, or every footprint of its FPID, relative orientation filter", () => {
  const doc = board(`${RFP("f1", 0, 0, 0, 2)}\n${RFP("f2", 10, 90, 90, 1)}\n${RFP("f3", 20, 0, 0, 1, "Lib:C")}`);
  const filters = { shape: false, size: false, layers: false, orient: true, type: false };
  const one = P.fpPads.pushBoardPadChanges(doc, "f1#0", filters, false);
  assert.deepEqual(one.map((c) => c.id), ["f1"], "Change Pads on Current Footprint");
  const all = P.fpPads.pushBoardPadChanges(doc, "f1#0", filters, true);
  assert.deepEqual(all.map((c) => c.id), ["f1", "f2"], "identical footprints only (FPID), f2's pads at the same relative angle");
  const { ctx } = fakeCtx(doc); ctx.commit(all, "Push Pad Settings");
  const f2 = K.kids(doc.items.get("f2").node, "pad");
  assert.deepEqual(K.kid(f2[1], "size").slice(1), [2, 2]); assert.equal(K.atOf(f2[1])[2], 90, "0 - 0 + 90");
});

// ---------------------------------------------------------------- Assign Netclass
test("Assign Netclass: the selection's labelled nets, their copper selected, the preview selects a pattern's nets", () => {
  const doc = board(`(segment (start 0 0) (end 10 0) (width 0.25) (layer "F.Cu") (net "SDA") (uuid "t1"))
  (segment (start 0 2) (end 10 2) (width 0.25) (layer "F.Cu") (net "SDA") (uuid "t2"))
  (segment (start 0 4) (end 10 4) (width 0.25) (layer "F.Cu") (net "SCL") (uuid "t3"))
  (segment (start 0 6) (end 10 6) (width 0.25) (layer "F.Cu") (net "Net-(R1-Pad1)") (uuid "t4"))`);
  let req = null; pcb.setRoutingDialogs({ assignNetclass: (r) => { req = r; } });
  const { ctx, log } = fakeCtx(doc);
  ctx.selection = new Set(["t4"]); pcb.runAction("assignNetClass", ctx);
  assert.deepEqual(log.toasts, ["Selection contains no items with labeled nets."]); assert.equal(req, null);
  ctx.selection = new Set(["t1"]); pcb.runAction("assignNetClass", ctx);
  assert.deepEqual(req.names, ["SDA"]); assert.deepEqual(log.selection.sort(), ["t1", "t2"]);
  assert.ok(req.candidates.includes("SCL") && req.candidates.includes("Net-(R1-Pad1)"));
  req.preview(["SDA", "SCL"]); assert.deepEqual(log.selection.sort(), ["t1", "t2", "t3"]);
});

// ---------------------------------------------------------------- Local Ratsnest
test("Local Ratsnest: the picker toggles a pad, a footprint from its first pad, resets on empty space and on cancel", () => {
  const doc = board(`${UFP("r1", "R1", 0, 0, PAD("1", 0, "A") + PAD("2", 2, "B"))}
  ${UFP("r2", "R2", 0, 20, PAD("1", 0, "A") + PAD("2", 2, "B"))}`);
  const { ctx, log } = fakeCtx(doc), L = P.localRatsnestPicker;
  const shown = () => P.ratsnest(doc).filter((l) => L.edgeShown(l.keys)).map((l) => l.net).sort();
  S.showRatsnest = true; L.reset();
  pcb.runAction("localRatsnestTool", ctx); assert.equal(S.modTool, "localratsnest");
  assert.deepEqual(shown(), ["A", "B"]);
  // global on: either end hides the edge
  pcb.onPointerDown({ button: 0, clientX: 0, clientY: 0 }, [0, 0], ctx);
  assert.equal(S.padSel, "r1#0"); assert.deepEqual(shown(), ["B"]);
  pcb.onPointerDown({ button: 0, clientX: 0, clientY: 0 }, [0, 0], ctx); assert.deepEqual(shown(), ["A", "B"], "a second click turns it back");
  // a footprint: all its pads take the opposite of the first pad's flag
  pcb.onPointerDown({ button: 0, clientX: 0, clientY: 0 }, [0, 0], ctx);
  pcb.onPointerDown({ button: 0, clientX: 0, clientY: 0 }, [1, -1.5], ctx);
  assert.deepEqual(log.selection, ["r1"]); assert.deepEqual(shown(), ["A", "B"], "first pad was off: all on");
  pcb.onPointerDown({ button: 0, clientX: 0, clientY: 0 }, [1, -1.5], ctx); assert.deepEqual(shown(), []);
  pcb.onPointerDown({ button: 0, clientX: 0, clientY: 0 }, [50, 50], ctx); assert.deepEqual(shown(), ["A", "B"], "empty space resets");
  // global off: either end shows the edge; leaving with Esc (the select tool) resets
  S.showRatsnest = false; assert.deepEqual(shown(), []);
  pcb.onPointerDown({ button: 0, clientX: 0, clientY: 0 }, [2, 20], ctx); assert.deepEqual(shown(), ["B"]);
  ctx.setTool("select"); assert.deepEqual(shown(), []);
  S.showRatsnest = true; L.reset();
});

// ---------------------------------------------------------------- Grid / drill origins in the board's (setup)
test("Grid and drill origins: DoSetGridOrigin / DoSetDrillOrigin write the board's (setup) as an undoable BOARD_SETUP change", () => {
  const doc = K.parseDoc(`${HEAD}\n  (setup (pad_to_mask_clearance 0) (allow_soldermask_bridges_in_footprints no) (pcbplotparams (layerselection 0x1)))\n)`, "kicad_pcb");
  const { ctx, log } = fakeCtx(doc), BS = K.boardSetup, R = K.pcbSizes.state;
  pcb.onActivate("drillorigin", ctx); pcb.onPointerDown({ button: 0, clientX: 0, clientY: 0 }, [10, 20], ctx);
  const c = log.commits[0]; assert.equal(c.label, "Drill/Place File Origin"); assert.equal(c.changes[0].typeName, "BOARD_SETUP"); assert.equal(c.opts, undefined);
  const setup = c.changes[0].properties.find((p) => p.name === "setup").after.v;
  assert.match(setup, /\(aux_axis_origin 10 20\) \(pcbplotparams/); assert.match(c.changes[0].was.setup, /^\(setup \(pad_to_mask_clearance 0\)/); assert.doesNotMatch(c.changes[0].was.setup, /aux_axis_origin/);
  BS.applyBoardSetup(doc, c.changes[0]); assert.deepEqual(doc.auxOrigin, [10, 20]); assert.deepEqual(R.auxOrigin, [10, 20]);
  assert.equal(log.toasts.length, 0, "no toast");
  pcb.runAction("gridResetOrigin", ctx); assert.equal(log.commits[1].label, "Reset Grid Origin");
  pcb.onActivate("gridorigin", ctx); pcb.onPointerDown({ button: 0, clientX: 0, clientY: 0 }, [5, 5], ctx);
  const g = log.commits[2].changes[0]; BS.applyBoardSetup(doc, g); assert.deepEqual(doc.gridOrigin, [5, 5]);
  assert.match(g.properties[0].after.v, /\(aux_axis_origin 10 20\) \(grid_origin 5 5\) \(pcbplotparams/);
  pcb.runAction("drillResetOrigin", ctx); const z = log.commits[3].changes[0]; BS.applyBoardSetup(doc, z);
  assert.deepEqual(doc.auxOrigin, [0, 0]); assert.doesNotMatch(z.properties[0].after.v, /aux_axis_origin/, "0, 0 is not written");
  // the Grid Origin dialog: no undo step
  pcb.setForm((spec) => { spec.apply({ x: 1, y: 2 }); return true; }); pcb.runAction("gridOrigin", ctx);
  assert.deepEqual(log.commits[4].opts, { noUndo: true }); assert.deepEqual(R.gridOrigin, [1, 2]);
  R.setGridOrigin([0, 0]); R.setAuxOrigin([0, 0]); pcb.onActivate("select", ctx);
});

// ---------------------------------------------------------------- group locks
test("Group lock: Lock on a group locks the group alone; its members read it (BOARD_ITEM::IsLocked)", () => {
  const doc = board(`(segment (start 0 0) (end 10 0) (width 0.25) (layer "F.Cu") (net "N") (uuid "g1"))
  (segment (start 0 2) (end 10 2) (width 0.25) (layer "F.Cu") (net "N") (uuid "g2"))
  (group "" (uuid "grp") (members "g1" "g2"))`);
  const { ctx, log } = fakeCtx(doc);
  ctx.selection = new Set(["grp", "g1", "g2"]); pcb.runAction("toggleLock", ctx);
  assert.equal(log.commits[0].label, "Lock"); assert.deepEqual(log.commits[0].changes.map((c) => c.id), ["grp"]);
  assert.ok(P.isLocked(doc.items.get("grp").node)); assert.ok(!P.isLocked(doc.items.get("g1").node), "not written on the member");
  assert.ok(P.itemLocked(doc, "g1"), "the member is locked through its group");
  assert.deepEqual(P.unlockedIds(ctx, ["g1"], true), [], "a member of a locked group is refused");
  pcb.runAction("toggleLock", ctx); assert.equal(log.commits[1].label, "Unlock"); assert.ok(!P.itemLocked(doc, "g1"));
});

// ---------------------------------------------------------------- live ratsnest in its LAYER_RATSNEST slot
test("Live ratsnest: ratsnestPaint lists the shown edges by colour (stable while nothing changes); the document pass draws it under Edge.Cuts, over copper", () => {
  const doc = board(`${UFP("r1", "R1", 0, 0, PAD("1", 0, "A") + PAD("2", 2, "B"))}
  ${UFP("r2", "R2", 0, 20, PAD("1", 0, "A") + PAD("2", 2, "B"))}
  (gr_line (start -5 -5) (end 30 -5) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts") (uuid "e1"))
  (segment (start 0 40) (end 10 40) (width 0.25) (layer "F.Cu") (net "A") (uuid "cu1"))`);
  const { ctx } = fakeCtx(doc); S.showRatsnest = true; P.localRatsnestPicker.reset();
  const p1 = pcb.ratsnestPaint(ctx), p2 = pcb.ratsnestPaint(ctx);
  assert.ok(p1 && p1.batches.length >= 1); assert.equal(p1, p2, "the same object while nothing changed");
  const count = (p) => p.batches.reduce((n, b) => n + b.lines.length, 0);
  assert.equal(count(p1), 3, "A: two pads and the track, B: two pads"); assert.equal(p1.thickness, 0.5);
  S.hiddenNets.add("A"); const p3 = pcb.ratsnestPaint(ctx); assert.notEqual(p3, p1); assert.equal(count(p3), 1); S.hiddenNets.delete("A");
  S.showRatsnest = false; P.localRatsnestPicker.reset(); assert.equal(pcb.ratsnestPaint(ctx), null); S.showRatsnest = true; P.localRatsnestPicker.reset();
  // the render: copper first, then the ratsnest, then Edge.Cuts (GAL_LAYER_ORDER)
  const ops = []; let stroke = "";
  const c2d = { canvas: { width: 400, height: 400 }, font: "", lineWidth: 1, globalAlpha: 1, measureText: (t) => ({ width: t.length * 0.7 }) };
  for (const n of ["setTransform", "fillRect", "strokeRect", "beginPath", "moveTo", "lineTo", "closePath", "arc", "rect", "fill", "save", "restore", "translate", "rotate", "scale", "fillText", "strokeText", "setLineDash", "drawImage", "bezierCurveTo", "clearRect", "clip", "ellipse", "quadraticCurveTo", "arcTo"]) c2d[n] = () => {};
  Object.defineProperty(c2d, "strokeStyle", { set: (v) => { stroke = v; }, get: () => stroke });
  c2d.stroke = () => ops.push(stroke);
  const live = { batches: [{ color: "#123456", lines: [{ a: [0, 0], b: [0, 20] }] }], curved: false, thickness: 0.5 };
  K.render(doc, c2d, { ppm: 10, zoom: 1, panX: 0, panY: 0, x0: -10, y0: -10, dpr: 1 }, { liveRatsnest: live, frame: false, grid: 0 });
  const iR = ops.indexOf("#123456"); assert.ok(iR >= 0, "the live ratsnest is drawn by the document pass");
  const cuCol = K.pcbColor ? K.pcbColor("F.Cu") : null, edgeCol = K.pcbColor ? K.pcbColor("Edge.Cuts") : null;
  if (cuCol && edgeCol) { assert.ok(ops.indexOf(cuCol) < iR, "copper below the ratsnest"); assert.ok(ops.lastIndexOf(edgeCol) > iR, "Edge.Cuts above it"); }
});

// ---------------------------------------------------------------- Group Properties
test("Group Properties: name, library link, lock and members; the pick climbs to the footprint / group; KiCad's refusals", () => {
  const doc = board(`(segment (start 0 0) (end 10 0) (width 0.25) (layer "F.Cu") (net "N") (uuid "g1"))
  (segment (start 0 2) (end 10 2) (width 0.25) (layer "F.Cu") (net "N") (uuid "g2"))
  (segment (start 0 4) (end 10 4) (width 0.25) (layer "F.Cu") (net "N") (uuid "g3"))
  ${UFP("r1", "R1", 0, 20, PAD("1", 0, "A"))}
  (group "inner" (uuid "gi") (members "g3"))
  (group "G" (uuid "grp") (members "g1" "g2"))
  (group "outer" (uuid "go") (members "grp"))`);
  const { ctx, log } = fakeCtx(doc);
  assert.deepEqual(P.groupProps(doc, "grp"), { name: "G", libLink: "", locked: false, members: ["g1", "g2"] });
  assert.deepEqual(P.groupAddMember(doc, "grp", ["g1", "g2", "r1"], "r1#0"), null, "already listed");
  // a member of a group inside another group picks the outermost one (the selection's promotion), which holds this one
  assert.deepEqual(P.groupAddMember(doc, "grp", ["g1", "g2"], "g1"), { error: "Cannot add this group because it already contains the current group." });
  assert.deepEqual(P.groupAddMember(doc, "go", ["grp"], "go"), { error: "A group cannot contain itself." });
  assert.deepEqual(P.groupAddMember(doc, "grp", ["g1", "g2"], "r1#0"), { id: "r1" }, "a pad picks its footprint");
  assert.deepEqual(P.groupAddMember(doc, "grp", ["g1", "g2"], "g3"), { id: "gi" }, "a grouped item picks its group");
  const ch = P.groupPropsChanges(doc, "grp", { name: "Power", libLink: "Lib:Blo<ck", locked: true, members: ["g2", "r1", "gi"] });
  ctx.commit(ch, "Edit Group Properties");
  const g = doc.items.get("grp").node;
  assert.equal(K.str(g[1]), "Power"); assert.ok(P.isLocked(g)); assert.equal(K.str(K.kid(g, "lib_id")[1]), "Lib:Blo_ck", "LIB_ID::Parse( text, true ) fixes the name");
  assert.deepEqual(P.groupMembers(g).sort(), ["gi", "g2", "r1"].sort());
  assert.ok(!doc.items.has("gi") || !P.groupMembers(doc.items.get("gi").node).includes("gi"));
  assert.ok(!P.isLocked(doc.items.get("g2").node), "the lock stays on the group");
  // an empty library link drops (lib_id)
  ctx.commit(P.groupPropsChanges(doc, "grp", { name: "Power", libLink: "", locked: false, members: ["g2"] }), "Edit Group Properties");
  assert.equal(K.kid(doc.items.get("grp").node, "lib_id"), null);
  // Properties on one selected group opens the dialog, on anything else it does not
  let opened = null; pcb.setRoutingDialogs({ groupProperties: (_c, id) => { opened = id; } });
  ctx.selection = new Set(["grp", "g2"]); assert.equal(pcb.groupProperties(ctx), true); assert.equal(opened, "grp");
  opened = null; ctx.selection = new Set(["g1"]); assert.equal(pcb.groupProperties(ctx), false); assert.equal(opened, null);
  void log;
});

// ---------------------------------------------------------------- Append Board
test("Append Board: the copper count grows to the appended board's, its layers are enabled, the items ride the cursor as one Append Board", () => {
  const BS = K.boardSetup;
  const ours = BS.boardHeader(`${HEAD}\n  (setup (pad_to_mask_clearance 0))\n)`);
  const other = `(kicad_pcb (version 20260728) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (17 "Dwgs.User" user) (39 "User.1" user "Notes"))
  (setup (pad_to_mask_clearance 0))
  (net 0 "") (net 1 "X")
  (segment (start 5 5) (end 15 5) (width 0.25) (layer "In1.Cu") (net 1) (uuid "s1"))
  (gr_line (start 2 9) (end 8 9) (stroke (width 0.1) (type solid)) (layer "User.1") (uuid "l1"))
)`;
  const r = BS.appendBoardLayers({ layers: ours.layers, setup: ours.setup }, other);
  assert.equal(r.from, 2); assert.equal(r.to, 4);
  const layers = r.change.properties.find((p) => p.name === "layers").after.v;
  assert.match(layers, /"In1\.Cu" signal\) \(6 "In2\.Cu" signal\)/); assert.match(layers, /"Dwgs\.User"/); assert.match(layers, /\(39 "User\.1" user "Notes"\)/); assert.match(layers, /"F\.SilkS"/, "our own layers stay");
  assert.ok(r.change.properties.find((p) => p.name === "setup"), "the setup (its stackup) follows the new copper stack");
  assert.equal(BS.appendBoardLayers({ layers: BS.boardHeader(other).layers, setup: null }, `(kicad_pcb (version 20260728) (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user)))`), null, "a smaller board changes nothing");
  // the items: placed on the cursor by the top-left item, the references kept, grouped by the file name with no library link
  const doc = board(""); const { ctx, log } = fakeCtx(doc, { cursor: [100, 100] });
  BS.applyBoardSetup(doc, r.change);
  assert.equal(P.placeBoardText(ctx, other, { label: "Append Board", group: { name: "other", libId: "" } }), true);
  if (S.move && S.move.placing) pcb.onPointerDown({ button: 0, clientX: 0, clientY: 0 }, [100, 100], ctx);
  const c = log.commits[log.commits.length - 1]; assert.equal(c.label, "Append Board");
  const grp = [...doc.items.values()].find((it) => it.kind === "group");
  assert.ok(grp, "placed as a group"); assert.equal(K.str(grp.node[1]), "other"); assert.equal(K.kid(grp.node, "lib_id"), null);
  const seg = [...doc.items.values()].find((it) => it.kind === "segment"); assert.equal(K.str(K.kid(seg.node, "layer")[1]), "In1.Cu", "kept on the grown copper stack");
  S.move = null;
});

test("Append Board: the appended board's text variables join this board's, a key both have keeps this board's value", () => {
  const BS = K.boardSetup;
  const other = `(kicad_pcb (version 20260728) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal))
  (setup (pad_to_mask_clearance 0))
  (property "REV" "B") (property "VENDOR" "Acme \\"X\\"") (property "Alpha" "a") (property "REV" "C")
  (gr_line (start 2 9) (end 8 9) (stroke (width 0.1) (type solid)) (layer "F.Cu") (uuid "l1"))
)`;
  // PCB_IO_KICAD_SEXPR_PARSER: std::map::insert keeps the first of a repeated key
  assert.deepEqual(BS.boardFileProperties(other), { REV: "B", VENDOR: 'Acme "X"', Alpha: "a" });
  const doc = board(`(property "REV" "A") (property "PROJ" "p")`);
  assert.deepEqual(doc.boardProperties, { REV: "A", PROJ: "p" });
  const ch = BS.appendBoardProperties(doc.boardProperties, other);
  assert.equal(ch.typeName, "BOARD_SETUP"); assert.equal(ch.properties[0].name, "board_properties");
  // formatProperties: the map's key order (code points: upper case before lower case), Quotew's escapes
  assert.equal(ch.properties[0].after.v, '(property "Alpha" "a")\n(property "PROJ" "p")\n(property "REV" "A")\n(property "VENDOR" "Acme \\"X\\"")');
  assert.equal(BS.applyBoardSetup(doc, ch), true);
  assert.deepEqual(doc.boardProperties, { Alpha: "a", PROJ: "p", REV: "A", VENDOR: 'Acme "X"' });
  assert.equal(BS.appendBoardProperties(doc.boardProperties, other), null, "nothing new: no change");
  assert.equal(BS.appendBoardProperties(null, other).properties[0].after.v.split("\n").length, 3, "a board with none takes the appended ones");
  // the board's text variables resolve through them (BOARD::ResolveTextVar falls back to m_properties)
  assert.equal(K.boardResolve(doc, "VENDOR", 0), 'Acme "X"'); assert.equal(K.boardResolve(doc, "REV", 0), "A");
});

test("BOARD::SynchronizeProperties: a load keeps the file's own text variables; a sync (Board Setup OK, a save with the .kicad_pro) makes them the project's", () => {
  const BS = K.boardSetup;
  // PCB_IO_KICAD_SEXPR_PARSER sets the file's properties and nothing on the load path synchronizes them
  const doc = board(`(property "REV" "A") (property "ONLY_BOARD" "b")`);
  doc.projectVars = { REV: "P", PROJ: "p" };
  assert.deepEqual(doc.boardProperties, { REV: "A", ONLY_BOARD: "b" }, "loaded as the file has them");
  // BOARD::ResolveTextVar: the project's variables before the board's cached ones
  assert.equal(K.boardResolve(doc, "REV", 0), "P"); assert.equal(K.boardResolve(doc, "ONLY_BOARD", 0), "b");
  // Append Board merges the appended board's in (this board's value wins)...
  const app = BS.appendBoardProperties(doc.boardProperties, `(kicad_pcb (version 20260728) (layers (0 "F.Cu" signal)) (setup) (property "FROM_APPENDED" "x") (property "REV" "Z"))`);
  BS.applyBoardSetup(doc, app);
  assert.deepEqual(doc.boardProperties, { FROM_APPENDED: "x", ONLY_BOARD: "b", REV: "A" });
  // ...and SynchronizeProperties replaces the whole map with GetTextVars(): what is only the board's is dropped
  const sync = BS.synchronizeProperties(doc.boardProperties, doc.projectVars);
  assert.equal(sync.typeName, "BOARD_SETUP"); assert.equal(sync.properties[0].name, "board_properties");
  assert.equal(sync.properties[0].after.v, '(property "PROJ" "p")\n(property "REV" "P")');
  BS.applyBoardSetup(doc, sync);
  assert.deepEqual(doc.boardProperties, { PROJ: "p", REV: "P" });
  assert.equal(K.boardResolve(doc, "FROM_APPENDED", 0), null, "gone after the sync, as in KiCad");
  assert.equal(BS.synchronizeProperties(doc.boardProperties, { REV: "P", PROJ: "p" }), null, "already the project's: no change");
  // a project with no variables (an unsaved PROJECT, or text_variables {}) leaves the board none
  const empty = BS.synchronizeProperties(doc.boardProperties, {});
  assert.equal(empty.properties[0].after.v, ""); BS.applyBoardSetup(doc, empty); assert.deepEqual(doc.boardProperties, {});
  assert.equal(BS.synchronizeProperties({}, null), null);
});

// ---------------------------------------------------------------- dropped reference image
test("Dropping a .png places a reference image: it rides the cursor in the image tool, a click places it; a bad file is refused", () => {
  const doc = board(""); const { ctx, log } = fakeCtx(doc);
  // a 1x1 PNG
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  let shown = null; pcb.setForm((spec) => { shown = spec; return true; });
  assert.equal(pcb.placeDroppedImage(ctx, { base64: "AAAA", name: "bad.png" }), false);
  assert.ok(shown && JSON.stringify(shown).includes("Could not load image from 'bad.png'."));
  assert.equal(pcb.placeDroppedImage(ctx, { base64: png, name: "logo.png" }), true);
  assert.equal(S.modTool, "image"); assert.ok(S.image);
  pcb.onPointerDown({ button: 0, clientX: 0, clientY: 0 }, [3, 4], ctx);
  assert.equal(log.commits[0].label, "Place Image"); assert.ok([...doc.items.values()].some((it) => it.kind === "image"));
  pcb.onActivate("select", ctx);
});

// ---------------------------------------------------------------- Table Properties: the selected cell, Locked in a footprint
test("Table Properties: the selected cell's editor gets the focus (columns reversed on a back layer); Locked is hidden in the Footprint Editor", () => {
  // a small DOM: just what the dialog builds with
  let focused = null;
  class El {
    constructor(tag) { this.tagName = String(tag).toUpperCase(); this.children = []; this.style = { cssText: "" }; this.attrs = {}; this.parentElement = null; this.value = ""; this.dataset = {}; this.classList = { add() {}, remove() {}, contains: () => false, toggle() {} }; }
    append(...cs) { for (const c of cs) { const n = typeof c === "string" ? new El("#text") : c; if (typeof c === "string") n.textContent = c; n.parentElement = this; this.children.push(n); } }
    appendChild(c) { this.append(c); return c; }
    replaceChildren(...cs) { this.children = []; this.append(...cs); }
    setAttribute(k, v) { this.attrs[k] = String(v); } getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    addEventListener() {} removeEventListener() {} remove() {} focus() { focused = this; } blur() {} select() {}
    closest() { return null; }
    all() { const out = []; const walk = (e) => { for (const c of e.children) { out.push(c); walk(c); } }; walk(this); return out; }
    querySelectorAll(q) { const m = /^\[data-k="(.+)"\]$/.exec(q); return this.all().filter((e) => (m ? e.attrs["data-k"] === m[1] : false)); }
    querySelector(q) { return this.querySelectorAll(q)[0] || null; }
  }
  // the module is loaded before the DOM stand-in is put up (its import-time code looks for a real document)
  const loadTable = (() => { globalThis.window = globalThis.window || globalThis;
    const { webPath } = require("./web-path"); const esbuild = require("esbuild");
    const out = esbuild.buildSync({ entryPoints: [webPath("editor", "pcbdialogs", "table.ts")], bundle: true, format: "cjs", write: false, platform: "node", logLevel: "silent" });
    const mod = { exports: {} }; new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
    return () => mod.exports; })();
  const saved = { document: globalThis.document, KDialogs: globalThis.KDialogs, setTimeout: globalThis.setTimeout, window: globalThis.window };
  globalThis.window = globalThis.window || globalThis;
  globalThis.document = { createElement: (t) => new El(t), createTextNode: (t) => { const e = new El("#text"); e.textContent = t; return e; }, head: new El("head"), body: new El("body"), activeElement: null };
  globalThis.setTimeout = (fn) => { fn(); return 0; };
  let body = null;
  globalThis.KDialogs = { open(spec) { const dlg = new El("div"); body = new El("div"); dlg.append(body); spec.build(body, { body, close() {}, dlg, foot: new El("div"), finish() {}, refocus() {} }); return { body, dlg }; }, close() {}, isOpen: () => false };
  try {
    const T = loadTable();
    const mk = (layer, fp) => { const d = K.parseDoc(`(kicad_pcb (version 20250000) (generator "pcbnew") (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (37 "F.SilkS" user) (36 "B.SilkS" user)) ${K.serialize(P.tableNode([0, 0], [30, 6], layer, 0))})`, "pcb"); if (fp) d.fpEditor = true; return d; };
    const ctxOf = (doc) => ({ doc, viewOnly: false, commit() {}, toast() {}, requestRender() {} });
    const cellOf = (d) => [...d.items.values()].find((i) => i.kind === "table");
    let doc = mk("F.SilkS"); T.tableDialog(ctxOf(doc), cellOf(doc), undefined, 1);
    assert.equal(focused && focused.attrs["data-k"], "cell-0-1", "the selected cell (row 0, column 1)");
    assert.notEqual(body.querySelector('[data-k="locked"]').parentElement.style.display, "none", "Locked shows on a board table");
    doc = mk("B.SilkS"); T.tableDialog(ctxOf(doc), cellOf(doc), undefined, 1);
    assert.equal(focused.attrs["data-k"], "cell-0-0", "a back-layer table reads mirrored: column 1 is shown first");
    doc = mk("F.SilkS"); T.tableDialog(ctxOf(doc), cellOf(doc));
    assert.equal(focused.attrs["data-k"], "cell-0-0", "no selected cell: the first");
    doc = mk("F.SilkS", true); T.tableDialog(ctxOf(doc), cellOf(doc));
    assert.equal(body.querySelector('[data-k="locked"]').parentElement.style.display, "none", "no Locked in the Footprint Editor");
  } finally {
    for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete globalThis[k]; else globalThis[k] = saved[k]; }
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
