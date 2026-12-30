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
  // real heights (from the 3D models) take the place of the estimate; a Height field still wins
  const real = X.idxItems(load(), { heights: new Map([["fp-C1", 0.55], ["fp-U1", 9]]) }), at = (n) => { const i = real.find((x) => x.name === n); return [i.height, i.heightGuess]; };
  assert.deepEqual([at("C1"), at("U1")], [[0.55, undefined], [1.75, undefined]]);
});

test("round corners, round cutouts and slots are found again as arcs and circles; a polygon stays one", () => {
  // the board's corners drawn as arcs (R 3), a cutout drawn as two half circles, a slot, and a hexagon
  const arc = (a, m, b, id) => `(gr_arc (start ${a}) (mid ${m}) (end ${b}) (stroke (width 0.05) (type default)) (layer "Edge.Cuts") (uuid "${id}"))`, line = (a, b, id) => `(gr_line (start ${a}) (end ${b}) (stroke (width 0.05) (type default)) (layer "Edge.Cuts") (uuid "${id}"))`;
  const k = 3 * Math.SQRT1_2, hex = Array.from({ length: 6 }, (_, i) => `(xy ${(40 + 3 * Math.cos(i * Math.PI / 3)).toFixed(6)} ${(20 + 3 * Math.sin(i * Math.PI / 3)).toFixed(6)})`).join(" ");
  const doc = K.parseDoc(`(kicad_pcb (version 20260728) (generator "pcbnew") (general (thickness 1.6)) (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user)) (net 0 "")
   ${line("3 0", "47 0", "l1")} ${arc("47 0", `${47 + k} ${3 - k}`, "50 3", "a1")} ${line("50 3", "50 27", "l2")} ${arc("50 27", `${47 + k} ${27 + k}`, "47 30", "a2")}
   ${line("47 30", "3 30", "l3")} ${arc("3 30", `${3 - k} ${27 + k}`, "0 27", "a3")} ${line("0 27", "0 3", "l4")} ${arc("0 3", `${3 - k} ${3 - k}`, "3 0", "a4")}
   ${arc("12 10", "10 12", "8 10", "c1")} ${arc("8 10", "10 8", "12 10", "c2")}
   ${line("20 9", "26 9", "s1")} ${arc("26 9", "27 10", "26 11", "s2")} ${line("26 11", "20 11", "s3")} ${arc("20 11", "19 10", "20 9", "s4")}
   (gr_poly (pts ${hex}) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "hex")))`, "kicad_pcb");
  const items = X.idxItems(doc), kinds = (it) => X.segments(it.poly).map((s) => s.k).sort().join(" ");
  const cut = byKind(items, "cutout"); assert.equal(cut.length, 3);
  const board = items.find((i) => i.kind === "board"); assert.equal(kinds(board), "arc arc arc arc line line line line");
  for (const s of X.segments(board.poly)) if (s.k === "arc") { const c = K.arcFrom3(s.a, s.m, s.b); assert.ok(Math.abs(c.r - 3) < 1e-3, `radius ${c.r}`); }
  assert.deepEqual(X.segments(cut[0].poly), [{ k: "circle", c: [10, 10], r: 2 }]);
  assert.equal(kinds(cut[1]), "arc arc line line"); assert.equal(kinds(cut[2]), "line line line line line line");
  const len = (s) => s.k === "line" ? Math.hypot(s.a[0] - s.b[0], s.a[1] - s.b[1]) : 0;
  assert.ok(Math.abs(X.segments(board.poly).reduce((a, s) => a + len(s), 0) - 2 * (44 + 24)) < 1e-6, "the straight sides keep their length");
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

test("the review of an add-in's proposal stays for its next pull, beside the one for the Onshape link", () => {
  const doc = load(); const b = X.baselineExport(doc, X.exchangeState(null), { date: DATE }); const u1 = b.items.find((i) => i.name === "U1");
  const xml = X.writeIdx({ kind: "changes", items: [], system: "FreeCAD", changes: [{ item: { ...u1, x: 15 }, was: u1 }] });
  const at = DATE.toISOString(), onshape = { file: "x", date: at, from: "Onshape", decided: [] };
  const held = { ...X.holdProposal(b.state, X.readIdx(xml), xml, { by: "ada", date: DATE }), answer: onshape };
  const ps = X.proposalsFor(doc, X.readIdx(xml));
  const after = X.exchangeState(JSON.stringify({ junction: { mcad_exchange: X.afterProposal(doc, held, ps.map((p) => ({ p, accepted: false, comment: "too close to the edge" }))) } }));
  assert.deepEqual(after.reviewed.decided.map((d) => [d.key, d.name, d.accepted, d.comment]), [[u1.key, "U1", false, "too close to the edge"]]);
  assert.deepEqual([after.reviewed.from, after.reviewed.date, after.answer], ["FreeCAD", at, onshape]);
  const other = X.afterProposal(doc, { ...after, inbox: { ...held.inbox, from: "Onshape" } }, ps.map((p) => ({ p, accepted: true })));
  assert.equal(other.reviewed.from, "FreeCAD", "the Onshape link's answer leaves the add-in's alone"); assert.equal(other.answer.decided.length, 1);
});

// ---------------------------------------------------------------- odd boards
const LAYERS = `(layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (31 "F.CrtYd" user) (29 "B.CrtYd" user) (35 "F.Fab" user))`;
const board = (body, t = 1.6) => K.parseDoc(`(kicad_pcb (version 20260728) (generator "pcbnew") (general (thickness ${t})) ${LAYERS} (net 0 "") ${body})`, "kicad_pcb");
const rect = (x0, y0, x1, y1, id) => `(gr_rect (start ${x0} ${y0}) (end ${x1} ${y1}) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "${id}"))`;
const pad = (num, type, at, drill, id) => `(pad "${num}" ${type} circle (at ${at}) (size 3 3) (drill ${drill}) (layers "*.Cu" "*.Mask") (uuid "${id}"))`;
const foot = (ref, at, body, side = "F.Cu") => `(footprint "Lib:Part" (layer "${side}") (uuid "fp-${ref}") (at ${at}) (property "Reference" "${ref}" (at 0 0) (layer "F.SilkS") (uuid "r-${ref}") (effects (font (size 1 1)))) ${body})`;
const same = (a, b) => { const d = X.diffItems(a, b); return [d.added.length, d.removed.length, d.changed.map((c) => `${c.now.name}: ${c.what.join()}`)]; };
const trip = (items) => X.readIdx(X.writeIdx({ kind: "baseline", items, date: DATE })).items;
const polyArea = (P) => Math.abs(P.reduce((a, p, i) => { const q = P[(i + 1) % P.length]; return a + p[0] * q[1] - q[0] * p[1]; }, 0) / 2);

test("two pads of one number are two holes, in the file and against a baseline made before that was so", () => {
  const doc = board(rect(0, 0, 40, 30, "e") + foot("J1", "20 15 90", pad("SH", "np_thru_hole", "-5 0", "2.2", "p1") + pad("SH", "np_thru_hole", "5 0", "2.2", "p2") + pad("SH", "thru_hole", "0 3", "2.4", "p3")));
  const items = X.idxItems(doc), h = byKind(items, "hole");
  assert.deepEqual(h.map((i) => i.key), ["fp-J1#SH", "fp-J1#SH~2", "fp-J1#SH~3"]); assert.equal(new Set(h.map((i) => `${i.x},${i.y}`)).size, 3);
  assert.deepEqual(same(items, trip(items)), [0, 0, []]);
  const old = items.map((i) => ({ ...i, key: i.key.replace(/~\d$/, "") }));   // as a baseline of before has them
  assert.deepEqual(same(old, items), [0, 0, []]); assert.equal(X.mergeBaseline(old, [], []).length, items.length);
});

test("slots go out as cutouts of their shape; holes through the board's edge or in a cutout, and small plated ones, do not", () => {
  const doc = board(rect(0, 0, 40, 30, "e") + rect(30, 20, 36, 26, "c") + foot("J1", "20 15 30", pad("1", "np_thru_hole", "0 0 30", "oval 2 5", "p1") + pad("2", "thru_hole", "8 0 30", "oval 1 3", "p2") + pad("3", "thru_hole", "-8 0 30", "oval 2.2 4", "p3"))
    + foot("E1", "0 15", pad("1", "thru_hole", "0 0", "2.4", "p4")) + foot("E2", "33 23", pad("1", "np_thru_hole", "0 0", "2.4", "p5")) + foot("H1", "4 4", pad("", "np_thru_hole", "0 0", "3.2", "p6")));
  const items = X.idxItems(doc); assert.deepEqual(byKind(items, "hole").map((i) => i.name), ["H1"]);
  const cut = byKind(items, "cutout"); assert.deepEqual(cut.map((i) => [i.key, i.name, i.owner]), [["CUTOUT_1", "Cutout 1", undefined], ["fp-J1#1~slot", "J1-1 slot", "fp-J1"], ["fp-J1#3~slot", "J1-3 slot", "fp-J1"]]);
  assert.ok(Math.abs(polyArea(cut[1].poly) - (Math.PI + 2 * 3)) < 0.02, "2 x 5 mm, round ends"); assert.deepEqual(X.segments(cut[1].poly).map((s) => s.k).sort(), ["arc", "arc", "line", "line"]);
  // it lies along the pad: 30 degrees from the board's Y axis (the pad is 2 wide, 5 high)
  const line = X.segments(cut[1].poly).find((s) => s.k === "line"), t = Math.atan2(line.b[1] - line.a[1], line.b[0] - line.a[0]) * 180 / Math.PI; assert.ok(Math.abs(((t % 180) + 180) % 180 - 60) < 0.01, `turned ${t}`);
  assert.deepEqual(same(items, trip(items)), [0, 0, []]);
  const moved = { ...cut[1], poly: cut[1].poly.map((p) => [p[0] + 1, p[1]]) };
  const ps = X.proposalsFor(doc, X.readIdx(X.writeIdx({ kind: "changes", items: [], changes: [{ item: moved, was: cut[1] }] })));
  assert.deepEqual(ps.map((p) => [p.applicable, p.why]), [[false, "This slot is a pad of J1: move or change the part instead."]]);
});

test("a piece of board inside a cutout is no cutout; a cutout of an L-shaped board, and one shaped like a C, are", () => {
  const poly = (pts, id) => `(gr_poly (pts ${pts.map((p) => `(xy ${p[0]} ${p[1]})`).join(" ")}) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "${id}"))`;
  const doc = board(poly([[0, 0], [60, 0], [60, 10], [10, 10], [10, 50], [0, 50]], "e") + rect(2, 20, 8, 40, "c1") + rect(4, 25, 6, 35, "island") + poly([[20, 2], [50, 2], [50, 8], [20, 8], [20, 7], [49, 7], [49, 3], [20, 3]], "c2") + rect(70, 0, 80, 10, "beside"));
  const items = X.idxItems(doc); assert.deepEqual(byKind(items, "cutout").map((i) => i.poly.length), [4, 8]);
  assert.deepEqual(X.boardNotes(doc), ["One more outline lies beside the board; only the largest one goes out."]);
  assert.deepEqual(X.boardNotes(board("")), ["The board has no outline on Edge.Cuts yet, so only the parts, holes and keep-outs go out."]);
  assert.match(X.boardNotes(board(`(gr_line (start 0 0) (end 5 0) (stroke (width 0.05) (type default)) (layer "Edge.Cuts") (uuid "l"))`))[0], /not closed/);
  assert.deepEqual(X.boardNotes(load()), []);
});

test("round keep-outs, polygons with round sides and courtyards with arcs keep their shape", () => {
  const ko = (pts, id) => `(zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (uuid "${id}") (name "${id}") (hatch edge 0.5) (keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints allowed)) (polygon (pts ${pts})))`;
  const k = 2 * Math.SQRT1_2, arc = (a, m, b) => `(arc (start ${a}) (mid ${m}) (end ${b}))`;
  const roundRect = [arc("2 0", `${2 - k} ${2 - k}`, "0 2"), arc("0 28", `${2 - k} ${28 + k}`, "2 30"), arc("38 30", `${38 + k} ${28 + k}`, "40 28"), arc("40 2", `${38 + k} ${2 - k}`, "38 0")].join(" ");
  const doc = board(`(gr_poly (pts ${roundRect}) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "e"))` + ko(arc("8 10", "12 10", "8 10"), "round") + ko("(xy 20 10) (xy 20 10) (xy 20.0001 10)", "nothing")
    + foot("J1", "30 15", `(fp_line (start -2 -1) (end 2 -1) (stroke (width 0.05) (type solid)) (layer "F.CrtYd") (uuid "k1")) (fp_arc (start 2 -1) (mid 3 0) (end 2 1) (stroke (width 0.05) (type solid)) (layer "F.CrtYd") (uuid "k2")) (fp_line (start 2 1) (end -2 1) (stroke (width 0.05) (type solid)) (layer "F.CrtYd") (uuid "k3")) (fp_arc (start -2 1) (mid -3 0) (end -2 -1) (stroke (width 0.05) (type solid)) (layer "F.CrtYd") (uuid "k4")) ${pad("1", "smd", "0 0", "0", "p")}`));
  const items = X.idxItems(doc), kinds = (i) => X.segments(i.poly).map((s) => s.k).sort().join(" ");
  assert.equal(kinds(items.find((i) => i.kind === "board")), "arc arc arc arc line line line line");
  assert.deepEqual(byKind(items, "keepout").map((i) => [i.name, X.segments(i.poly)]), [["round", [{ k: "circle", c: [10, 10], r: 2 }]]]);
  const j1 = items.find((i) => i.name === "J1"); assert.equal(kinds(j1), "arc arc line line"); assert.ok(Math.abs(polyArea(j1.poly) - (8 + Math.PI)) < 0.02);
  assert.deepEqual(same(items, trip(items)), [0, 0, []]);
});

test("an outline given as very many points keeps its shape", () => {
  const n = 4000, pts = Array.from({ length: n }, (_, i) => `(xy ${(50 + 20 * Math.cos(2 * Math.PI * i / n)).toFixed(6)} ${(50 + 20 * Math.sin(2 * Math.PI * i / n)).toFixed(6)})`).join(" ");
  const b = X.idxItems(board(`(gr_poly (pts ${pts}) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "e"))`))[0];
  assert.ok(b.poly.length <= 1000, `${b.poly.length} points`); assert.ok(Math.abs(polyArea(b.poly) - Math.PI * 400) < 0.1); assert.deepEqual(X.segments(b.poly), [{ k: "circle", c: [50, 50], r: 20 }]);
});

test("a part at 30 degrees comes back at 30 degrees, from files of before too; big boards, other scripts and names travel well", () => {
  const items = X.idxItems(board(rect(0, 0, 40, 30, "e") + foot("R\u00e9sistance <\u96fb\u963b> &", "10.12345 12.5 30", pad("1", "smd", "0 0", "0", "p")) + foot("U2", "20 12.5 -112.25", pad("1", "smd", "0 0", "0", "p"), "B.Cu")));
  const xml = X.writeIdx({ kind: "baseline", items, date: DATE }), back = X.readIdx(xml).items; wellFormed(xml);
  assert.deepEqual(byKind(back, "component").map((i) => [i.name, i.rot, i.side]), [["R\u00e9sistance <\u96fb\u963b> &", 30, "top"], ["U2", -112.25, "bottom"]]);
  const old = xml.replace(/<pdm:(xx|xy|yx|yy)>([^<]*)</g, (m, k, v) => `<pdm:${k}>${String(Math.round(Number(v) * 1e4) / 1e4)}<`);
  assert.deepEqual(byKind(X.readIdx(old).items, "component").map((i) => i.rot), [30, -112.25]);
  const many = Array.from({ length: 1000 }, (_, i) => foot(`U${i}`, `${5 + i % 40 * 4} ${5 + Math.floor(i / 40) * 4} ${i % 7 * 15}`, pad("1", "smd", "0 0", "0", `q${i}`))).join("");
  const big = X.idxItems(board(rect(0, 0, 170, 110, "e") + many)), t = Date.now(); assert.deepEqual(same(big, trip(big)), [0, 0, []]); assert.ok(Date.now() - t < 5000, "1,000 parts in seconds");
});

test("cutouts keep their keys when another one is added or one moves, and a change lands on the cutout it means", () => {
  const cuts = (list) => board(rect(0, 0, 60, 30, "e") + list.map((c, i) => rect(c[0], 10, c[0] + c[1], 14, `c${i}`)).join(""));
  const was = X.idxItems(cuts([[20, 4], [40, 5]])), more = X.idxItems(cuts([[20, 4], [40, 5], [5, 3]]));
  const d = X.diffItems(was, more); assert.deepEqual([d.added.map((i) => [i.key, i.poly[0][0]]), d.changed, d.removed], [[["CUTOUT_3", 5]], [], []]);
  const m = X.diffItems(was, X.idxItems(cuts([[50, 4], [40, 5]]))); assert.deepEqual([m.added.length, m.removed.length, m.changed.map((c) => c.now.key)], [0, 0, ["CUTOUT_1"]], "it moved past the other one");
  // the CAD side reshapes the cutout it knows as number 1, which is the second from the left on the board by now
  const doc = cuts([[20, 4], [40, 5], [5, 3]]), one = was.find((i) => i.key === "CUTOUT_1"), next = { ...one, poly: [[20, 10], [26, 10], [26, 14], [20, 14]] };
  const ps = X.proposalsFor(doc, X.readIdx(X.writeIdx({ kind: "changes", items: [], changes: [{ item: next, was: one }] })), was); apply(doc, X.applyProposals(doc, ps).changes);
  assert.deepEqual(byKind(X.idxItems(doc), "cutout").map((i) => [Math.min(...i.poly.map((p) => p[0])), Math.max(...i.poly.map((p) => p[0]))]), [[5, 8], [20, 26], [40, 45]]);
});

test("an outline taken from the CAD tool is drawn with true arcs; one cut into other chords is the same outline", () => {
  const doc = board(rect(0, 0, 40, 30, "e")), was = X.idxItems(doc).find((i) => i.kind === "board"), r = 5, P = [];
  for (const [cx, cy, a] of [[35, 5, -90], [35, 25, 0], [5, 25, 90], [5, 5, 180]]) for (let i = 0; i <= 12; i++) P.push([cx + r * Math.cos((a + i * 7.5) * Math.PI / 180), cy + r * Math.sin((a + i * 7.5) * Math.PI / 180)]);
  const ps = X.proposalsFor(doc, X.readIdx(X.writeIdx({ kind: "changes", items: [], changes: [{ item: { ...was, poly: P }, was }] }))), res = X.applyProposals(doc, ps); assert.deepEqual(res.skipped, []); apply(doc, res.changes);
  const drawn = Array.from(doc.items.values()).map((i) => i.kind).sort(); assert.deepEqual(drawn, ["gr_arc", "gr_arc", "gr_arc", "gr_arc", "gr_line", "gr_line", "gr_line", "gr_line"]);
  const now = X.idxItems(doc)[0]; assert.ok(now.poly.length > 300, "the board's own fine chords"); assert.ok(!X.samePoly(now.poly, P) && X.sameShape(now.poly, P)); assert.deepEqual(X.itemDiff(now, { ...was, poly: P }), []);
  assert.ok(!X.sameShape(now.poly, was.poly)); assert.deepEqual(X.proposalsFor(doc, X.readIdx(X.writeIdx({ kind: "changes", items: [], changes: [{ item: { ...was, poly: P }, was }] }))), []);
});

test("a change that was taken already is not made twice, and a thickness alone does not touch the outline", () => {
  const doc = load(), base = X.idxItems(doc), by = (n) => base.find((i) => i.name === n || i.kind === n), was = by("board"), h1 = by("H1");
  const xml = X.writeIdx({ kind: "changes", items: [], changes: [{ item: { ...h1, x: 6 }, was: h1 }, { item: { ...was, poly: [[0, 0], [55, 0], [55, 30], [0, 30]] }, was }, { item: { key: "MCAD_HOLE_1", kind: "hole", name: "boss", x: 46, y: 4, d: 3.2, plated: false } }] });
  const one = X.proposalsFor(doc, X.readIdx(xml)), two = X.proposalsFor(doc, X.readIdx(xml));   // two people have it open
  apply(doc, X.applyProposals(doc, one).changes); const n = doc.items.size; apply(doc, X.applyProposals(doc, two).changes); assert.equal(doc.items.size, n);
  const now = X.idxItems(doc); assert.equal(now.find((i) => i.name === "H1").x, 6); assert.equal(byKind(now, "hole").length, 2); assert.ok(X.samePoly(now[0].poly, [[0, 0], [55, 0], [55, 30], [0, 30]]));
  const cur = now[0], r = X.applyProposals(doc, X.proposalsFor(doc, X.readIdx(X.writeIdx({ kind: "changes", items: [], changes: [{ item: { ...cur, thickness: 1.2 }, was: cur }] }))));
  assert.equal(r.changes.length, 0); assert.match(r.skipped[0].why, /^Board thickness 1.2 mm: set it in Board Setup > Physical Stackup\.$/);
});

test("an edge drawn in a footprint is not taken from the CAD side", () => {
  const doc = board(foot("J1", "0 0", `(fp_line (start 0 0) (end 40 0) (stroke (width 0.05) (type solid)) (layer "Edge.Cuts") (uuid "f1"))`) + ["40 0|40 30", "40 30|0 30", "0 30|0 0"].map((l, i) => `(gr_line (start ${l.split("|")[0]}) (end ${l.split("|")[1]}) (stroke (width 0.05) (type default)) (layer "Edge.Cuts") (uuid "l${i}"))`).join(""));
  const was = X.idxItems(doc).find((i) => i.kind === "board"); assert.equal(was.poly.length, 4);
  const ps = X.proposalsFor(doc, X.readIdx(X.writeIdx({ kind: "changes", items: [], changes: [{ item: { ...was, poly: [[0, 0], [45, 0], [45, 30], [0, 30]] }, was }] })));
  assert.deepEqual(ps.map((p) => [p.applicable, p.why]), [[false, "This edge is drawn in the footprint of J1: change it there."]]);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
