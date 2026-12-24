// mcad-idx.test.js — incremental board exchange with MCAD tools in IDX (pcb-tools/mcad-idx.ts): the board's
// mechanical view, the baseline and change files and reading them back, an MCAD proposal taken onto the board,
// the answers both ways, and a plain IDX 3 style file from another tool.
// Run: node server/static/tests/mcad-idx.test.js
"use strict";
const path = require("path"), assert = require("assert/strict"), fs = require("fs"), os = require("os"), cp = require("child_process");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, X = P.mcadIdx;
const IU = 1e6;
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || String(e)).split("\n").slice(0, 14).join("\n       ")); } }

const fp = (ref, lib, at, side, extra) => `(footprint "${lib}" (layer "${side}") (uuid "fp-${ref}") (at ${at})
  (property "Reference" "${ref}" (at 0 -1.5) (layer "${side[0]}.SilkS") (uuid "r-${ref}") (effects (font (size 1 1) (thickness 0.15))))
  ${extra})`;
const BOARD = `(kicad_pcb (version 20260728) (generator "pcbnew") (general (thickness 1.6))
 (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (31 "F.CrtYd" user) (29 "B.CrtYd" user) (5 "F.SilkS" user) (7 "B.SilkS" user))
 (net 0 "")
 (gr_rect (start 0 0) (end 50 30) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "edge"))
 (gr_circle (center 40 20) (end 42 20) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "cut"))
 ${fp("U1", "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm", "10 10 90", "F.Cu", `(property "Height" "1.75" (at 0 0) (layer "F.Fab") (hide yes) (uuid "h-U1") (effects (font (size 1 1))))
  (fp_rect (start -3.7 -2.7) (end 3.7 2.7) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd") (uuid "cy-U1"))
  (pad "1" smd roundrect (at -2.475 -1.905 90) (size 0.6 1.95) (layers "F.Cu" "F.Mask" "F.Paste") (uuid "p-U1-1"))`)}
 ${fp("C1", "Capacitor_SMD:C_0402_1005Metric", "20 10", "B.Cu", `(fp_rect (start -0.91 -0.46) (end 0.91 0.46) (stroke (width 0.05) (type solid)) (fill no) (layer "B.CrtYd") (uuid "cy-C1"))
  (pad "1" smd roundrect (at -0.48 0) (size 0.56 0.62) (layers "B.Cu" "B.Mask" "B.Paste") (uuid "p-C1-1"))`)}
 ${fp("H1", "MountingHole:MountingHole_3.2mm_M3", "4 4", "F.Cu", `(pad "" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2) (layers "*.Cu" "*.Mask") (uuid "p-H1"))`)}
 (zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (uuid "ko") (name "Antenna") (hatch edge 0.5) (connect_pads (clearance 0)) (min_thickness 0.25)
  (keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints not_allowed)) (fill (thermal_gap 0.5) (thermal_bridge_width 0.5))
  (polygon (pts (xy 30 0) (xy 50 0) (xy 50 8) (xy 30 8))))
)`;
const load = () => K.parseDoc(BOARD, "kicad_pcb");
const apply = (doc, changes) => { for (const c of changes) assert.ok(K.applyChange(doc, c, IU) !== false || c.kind === "REMOVED", "change applied"); K.computeBBox && K.computeBBox(doc); };
const byKind = (items, k) => items.filter((i) => i.kind === k);
const DATE = new Date(Date.UTC(2026, 10, 29, 12, 0, 0));
function wellFormed(xml) {
  try { cp.execFileSync("xmllint", ["--version"], { stdio: "ignore" }); } catch { return; }
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "idx-")), "x.idx"); fs.writeFileSync(f, xml);
  const r = cp.spawnSync("xmllint", ["--noout", f], { encoding: "utf8" }); assert.equal(r.status, 0, r.stderr);
}

test("the board's mechanical view: outline with thickness, cutout, parts with side and height, holes, keep-outs", () => {
  const items = X.idxItems(load());
  const board = items.find((i) => i.kind === "board");
  assert.equal(board.thickness, 1.6); assert.equal(board.poly.length, 4);
  assert.equal(byKind(items, "cutout").length, 1);
  const u1 = items.find((i) => i.name === "U1"), c1 = items.find((i) => i.name === "C1");
  assert.deepEqual([u1.x, u1.y, u1.rot, u1.side, u1.height, u1.heightGuess], [10, 10, 90, "top", 1.75, undefined]);
  assert.equal(u1.poly.length, 4, "the courtyard, in the part's own frame");
  assert.ok(u1.poly.every((p) => Math.abs(Math.abs(p[0]) - 3.7) < 1e-6 && Math.abs(Math.abs(p[1]) - 2.7) < 1e-6));
  assert.equal(c1.side, "bottom"); assert.ok(c1.heightGuess, "no Height field: estimated, and said so");
  assert.ok(!items.some((i) => i.kind === "component" && i.name === "H1"), "a mounting hole is a hole, not a part");
  const h = byKind(items, "hole"); assert.equal(h.length, 1); assert.deepEqual([h[0].x, h[0].y, h[0].d, h[0].plated], [4, 4, 3.2, false]);
  const ko = byKind(items, "keepout"); assert.equal(ko.length, 1); assert.equal(ko[0].keepout, "component"); assert.equal(ko[0].name, "Antenna");
});

test("a baseline file reads back as the same board, in any tool's frame (Y up, parts placed by transformation)", () => {
  const doc = load(), state = X.exchangeState(null);
  const b = X.baselineExport(doc, state, { date: DATE });
  assert.equal(b.file, "ECAD Baseline.idx"); wellFormed(b.xml);
  assert.match(b.xml, /<foundation:EDMDDataSet xmlns:foundation="http:\/\/www\.prostep\.org\/EDMD\/Foundation"/);
  assert.match(b.xml, /EDMDProcessInstructionSendInformation/); assert.match(b.xml, /geometryType="BOARD_OUTLINE"/); assert.match(b.xml, /geometryType="HOLE_NON_PLATED"/); assert.match(b.xml, /geometryType="KEEPOUT_AREA_COMPONENT"/);
  assert.match(b.xml, /<pdm:AssembleToName>BOTTOM<\/pdm:AssembleToName>/);
  const back = X.readIdx(b.xml);
  assert.equal(back.kind, "baseline"); assert.deepEqual(back.warnings, []);
  const d = X.diffItems(b.items, back.items);
  assert.deepEqual([d.added.length, d.removed.length, d.changed.map((c) => c.what)], [0, 0, []], JSON.stringify(d.changed));
  assert.equal(b.state.baseline.items.length, b.items.length);
});

test("after the baseline only what changed goes out, and the answer settles the baseline", () => {
  const doc = load(); let state = X.baselineExport(doc, X.exchangeState(null), { date: DATE }).state;
  assert.equal(X.changesExport(doc, state), null, "nothing changed yet");
  const u1 = doc.items.get("fp-U1"); const n = K.cloneNode(u1.node); P.setFootprintAt ? P.setFootprintAt(n, 14, 12, 90) : K.setAt(n, 14, 12, 90);
  apply(doc, [P.replacedChange ? P.replacedChange(u1, n) : { ...P.addedChange(doc, n), kind: "MODIFIED", id: u1.id }]);
  const ch = X.changesExport(doc, state, { date: DATE });
  assert.equal(ch.file, "ECAD Changes 1.idx"); wellFormed(ch.xml);
  assert.equal(ch.diff.changed.length, 1); assert.match(ch.diff.changed[0].what[0], /moved from \(10, 10\) to \(14, 12\) mm/);
  const f = X.readIdx(ch.xml);
  assert.equal(f.kind, "changes"); assert.equal(f.changes.length, 1);
  assert.equal(f.changes[0].kind, "changed"); assert.equal(f.changes[0].item.name, "U1"); assert.equal(f.changes[0].was.x, 10);
  state = ch.state; assert.equal(state.pending.items.length, 1);
  // the MCAD side rejects it: the baseline keeps the old place, so the move goes out again next time
  const no = X.writeIdx({ kind: "response", items: [], changes: [{ id: f.changes[0].id, refs: f.changes[0].refs, accepted: false, comment: "Clashes with the boss" }] });
  const r1 = X.takeResponse(state, X.readIdx(no.replace("</foundation:Body>", ch.xml.split("<foundation:Body xsi:type=\"foundation:EDMDDataSetBody\">")[1].split("</foundation:Body>")[0] + "</foundation:Body>")));
  assert.deepEqual(r1.rejected, [{ name: "U1", comment: "Clashes with the boss" }]);
  assert.equal(r1.state.pending, null); assert.equal(r1.state.baseline.items.find((i) => i.name === "U1").x, 10);
  // accepted: it joins the baseline
  const r2 = X.takeResponse(state, X.readIdx(X.writeIdx({ kind: "response", items: [], changes: [] })));
  assert.equal(r2.state.baseline.items.find((i) => i.name === "U1").x, 14);
  assert.equal(X.changesExport(doc, r2.state), null);
});

test("an MCAD proposal: a part moved and turned, a new hole, a new outline; taken onto the board with one commit", () => {
  const doc = load(); const base = X.baselineExport(doc, X.exchangeState(null), { date: DATE });
  const u1 = base.items.find((i) => i.name === "U1"), board = base.items.find((i) => i.kind === "board"), c1 = base.items.find((i) => i.name === "C1");
  const moved = { ...u1, x: 12, y: 14, rot: 0 }, flipped = { ...c1, side: "top", x: 22 };
  const outline = { ...board, poly: [[0, 0], [55, 0], [55, 30], [0, 30]] };
  const hole = { key: "MCAD_HOLE_7", kind: "hole", name: "M3 boss", x: 46, y: 4, d: 3.2, plated: false };
  const xml = X.writeIdx({ kind: "changes", items: [], system: "SolidWorks CircuitWorks", changes: [{ item: moved, was: u1 }, { item: flipped, was: c1 }, { item: outline, was: board }, { item: hole }, { deleted: base.items.find((i) => i.kind === "keepout") }] });
  wellFormed(xml);
  const f = X.readIdx(xml); assert.equal(f.system, "SolidWorks CircuitWorks");
  const ps = X.proposalsFor(doc, f);
  const texts = ps.map((p) => p.text);
  assert.equal(ps.length, 5, texts.join(" | "));
  assert.ok(texts.some((t) => /^Component U1 moved from \(10, 10\) to \(12, 14\) mm, turned from 90° to 0°/.test(t)), texts.join(" | "));
  assert.ok(texts.some((t) => /^Component C1 .*to the top side/.test(t)));
  assert.ok(texts.some((t) => /^Board outline changed/.test(t)));
  assert.ok(texts.some((t) => /^New hole M3 boss \(3\.2 mm at 46, 4\)/.test(t)));
  assert.ok(texts.some((t) => /^Remove keep-out Antenna/.test(t)));
  const r = X.applyProposals(doc, ps); assert.deepEqual(r.skipped.map((s) => s.why), []);
  apply(doc, r.changes);
  const now = X.idxItems(doc);
  const u = now.find((i) => i.name === "U1"); assert.deepEqual([u.x, u.y, u.rot], [12, 14, 0]);
  const c = now.find((i) => i.name === "C1"); assert.deepEqual([c.side, c.x], ["top", 22]);
  assert.ok(X.samePoly(now.find((i) => i.kind === "board").poly, outline.poly), "the outline is the proposed one");
  assert.equal(byKind(now, "cutout").length, 1, "the cutout stays");
  assert.ok(byKind(now, "hole").some((h) => h.x === 46 && h.y === 4 && h.d === 3.2), "the new hole is an NPTH footprint");
  assert.equal(byKind(now, "keepout").length, 0);
  // the answer names their changes by their ids, and the baseline now holds the agreed board
  const decided = ps.map((p) => ({ p, accepted: true }));
  const resp = X.responseExport(f, decided, 1, { date: DATE }); wellFormed(resp.xml);
  assert.equal(resp.file, "ECAD Response 1.idx"); assert.equal((resp.xml.match(/<computational:Accepted>true<\/computational:Accepted>/g) || []).length, 5);
  for (const p of ps) assert.ok(resp.xml.includes(`id="${p.id}"`));
  const st = X.afterProposal(doc, base.state, decided);
  assert.equal(X.changesExport(doc, st), null, "both sides agree: nothing to send");
});

test("what this side cannot take is said so: a part added or removed belongs to the schematic, a part's pad hole moves with the part", () => {
  const doc = load(); const base = X.idxItems(doc);
  const xml = X.writeIdx({ kind: "changes", items: [], changes: [{ item: { key: "MCAD_9", kind: "component", name: "BAT1", x: 5, y: 25, rot: 0, side: "top", height: 5, poly: [[-2, -2], [2, -2], [2, 2], [-2, 2]] } }, { deleted: base.find((i) => i.name === "U1") }] });
  const ps = X.proposalsFor(doc, X.readIdx(xml));
  assert.deepEqual(ps.map((p) => p.applicable), [false, false]);
  assert.match(ps[0].why, /schematic/);
  const r = X.applyProposals(doc, ps); assert.equal(r.changes.length, 0); assert.equal(r.skipped.length, 2);
});

test("a plain IDX 3 style file in inches (no namespaces, geometryType on the item, arcs) reads as board items", () => {
  const xml = `<?xml version="1.0"?>
<EDMDDataSet><Header><CreatorSystem>Creo</CreatorSystem><GlobalUnitLength>UNIT_INCH</GlobalUnitLength></Header><Body>
 <CartesianPoint id="p1"><X>0</X><Y>0</Y></CartesianPoint><CartesianPoint id="p2"><X>2</X><Y>0</Y></CartesianPoint>
 <CartesianPoint id="p3"><X>2</X><Y>-1</Y></CartesianPoint><CartesianPoint id="p4"><X>0</X><Y>-1</Y></CartesianPoint>
 <PolyLine id="pl"><Point>p1</Point><Point>p2</Point><Point>p3</Point><Point>p4</Point><Point>p1</Point></PolyLine>
 <CurveSet2d id="cs"><LowerBound><Value>0</Value></LowerBound><UpperBound><Value>0.062</Value></UpperBound><DetailedGeometricModelElement>pl</DetailedGeometricModelElement></CurveSet2d>
 <ShapeElement id="se"><ShapeElementType>FeatureShapeElement</ShapeElementType><Inverted>false</Inverted><DefiningShape>cs</DefiningShape></ShapeElement>
 <CartesianPoint id="c"><X>1.8</X><Y>-0.2</Y></CartesianPoint><CircleCenter id="cc"><CenterPoint>c</CenterPoint><Diameter><Value>0.125</Value></Diameter></CircleCenter>
 <CurveSet2d id="cs2"><LowerBound><Value>0</Value></LowerBound><UpperBound><Value>0.062</Value></UpperBound><DetailedGeometricModelElement>cc</DetailedGeometricModelElement></CurveSet2d>
 <ShapeElement id="se2"><Inverted>true</Inverted><DefiningShape>cs2</DefiningShape></ShapeElement>
 <Item id="i1" geometryType="BOARD_OUTLINE"><Name>PCB</Name><Identifier><Number>BOARD</Number></Identifier><Shape>se</Shape></Item>
 <Item id="i2" geometryType="HOLE_NON_PLATED"><Name>H9</Name><Identifier><Number>H9</Number></Identifier><Shape>se2</Shape></Item>
 <Item id="i3" geometryType="OTHER_OUTLINE"><Name>Label</Name><Shape>se</Shape></Item>
</Body><ProcessInstruction type="SendInformation"/></EDMDDataSet>`;
  const f = X.readIdx(xml);
  assert.equal(f.system, "Creo"); assert.equal(f.kind, "baseline");
  const b = f.items.find((i) => i.kind === "board"); assert.ok(Math.abs(b.thickness - 1.5748) < 1e-3);
  assert.ok(X.samePoly(b.poly, [[0, 0], [50.8, 0], [50.8, 25.4], [0, 25.4]]), JSON.stringify(b.poly));
  const h = f.items.find((i) => i.kind === "hole"); assert.ok(Math.abs(h.x - 45.72) < 1e-3 && Math.abs(h.y - 5.08) < 1e-3 && Math.abs(h.d - 3.175) < 1e-3 && h.plated === false, JSON.stringify(h));
  assert.equal(f.warnings.length, 1, "OTHER_OUTLINE is left out, and said so");
  assert.throws(() => X.readIdx("<foo/>"), /not an IDX/);
});

test("the exchange state lives in the project file", () => {
  const doc = load(); const b = X.baselineExport(doc, X.exchangeState(null), { date: DATE });
  const pro = JSON.stringify({ junction: { mcad_exchange: b.state } });
  const s = X.exchangeState(pro); assert.equal(s.baseline.items.length, b.items.length); assert.equal(s.sequence, 0);
  assert.deepEqual(X.exchangeState("not json"), X.EMPTY_STATE);
});

test("an add-in's proposal waits in the project (inbox) until it is answered; the agreed baseline reads back", () => {
  const doc = load(); const b = X.baselineExport(doc, X.exchangeState(null), { date: DATE });
  assert.equal(X.agreedBaseline(X.exchangeState(null)), null);
  const ag = X.agreedBaseline(b.state); const back = X.readIdx(ag.xml);
  assert.deepEqual(X.diffItems(b.items, back.items).changed, []); assert.equal(ag.file, "ECAD Agreed Baseline.idx");
  const u1 = b.items.find((i) => i.name === "U1");
  const xml = X.writeIdx({ kind: "changes", items: [], system: "Fusion 360", changes: [{ item: { ...u1, x: 15 }, was: u1 }] });
  const held = X.holdProposal(b.state, X.readIdx(xml), xml, { by: "ada", date: DATE });
  assert.deepEqual([held.inbox.from, held.inbox.by, held.inbox.changes], ["Fusion 360", "ada", 1]);
  const kept = X.exchangeState(JSON.stringify({ junction: { mcad_exchange: held } })); assert.equal(kept.inbox.idx, xml, "the inbox lives in the project file");
  const ps = X.proposalsFor(doc, X.readIdx(kept.inbox.idx)); const r = X.applyProposals(doc, ps); apply(doc, r.changes);
  const after = X.afterProposal(doc, kept, ps.map((p) => ({ p, accepted: true })));
  assert.equal(after.inbox, null, "answered: the inbox is cleared"); assert.equal(after.baseline.items.find((i) => i.name === "U1").x, 15);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
