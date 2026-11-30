// embedded.test.js — embedded components and cavities (fab/cavities.ts, pcb-tools/embedded.ts): the cavity names and
// rule areas, the depths from the stackup, a footprint moved onto an inner layer and back, the checks in the DRC, and
// the model the outputs read.
// Run: node server/static/tests/embedded.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, E = P.embedded;
const IU = 1e6;
let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || String(e)).split("\n").slice(0, 14).join("\n       ")); } }
// four layers: 35 µm copper, 0.2 mm prepreg, 1.065 mm core, 0.2 mm prepreg
const HEAD = `(kicad_pcb (version 20260728) (generator "pcbnew") (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user) (1 "F.Mask" user) (3 "F.Paste" user) (31 "F.CrtYd" user) (35 "F.Fab" user) (25 "Edge.Cuts" user))
  (setup (stackup (layer "F.Cu" (type "copper") (thickness 0.035)) (layer "dielectric 1" (type "prepreg") (thickness 0.2)) (layer "In1.Cu" (type "copper") (thickness 0.035))
    (layer "dielectric 2" (type "core") (thickness 1.06)) (layer "In2.Cu" (type "copper") (thickness 0.035)) (layer "dielectric 3" (type "prepreg") (thickness 0.2)) (layer "B.Cu" (type "copper") (thickness 0.035))))`;
const board = (body) => K.parseDoc(`${HEAD}\n${body}\n)`, "kicad_pcb");
const EDGE = `(gr_rect (start 0 0) (end 40 30) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "edge"))`;
const R0402 = (ref, x, y, side = "F", height = "0.15") => `(footprint "Resistor_SMD:R_0402_1005Metric" (layer "${side}.Cu") (uuid "${ref}-u") (at ${x} ${y})
  (property "Reference" "${ref}" (at 0 -1.2 0) (layer "${side}.SilkS") (uuid "${ref}-r") (effects (font (size 1 1) (thickness 0.15))))
  (property "Height" "${height}" (at 0 0 0) (layer "${side}.Fab") (hide yes) (uuid "${ref}-h") (effects (font (size 1 1) (thickness 0.15))))
  (property "Value" "10k" (at 0 1.2 0) (layer "${side}.Fab") (uuid "${ref}-v") (effects (font (size 1 1) (thickness 0.15))))
  (attr smd)
  (fp_line (start -0.9 -0.5) (end 0.9 -0.5) (stroke (width 0.05) (type solid)) (layer "${side}.CrtYd") (uuid "${ref}-c1"))
  (fp_line (start 0.9 -0.5) (end 0.9 0.5) (stroke (width 0.05) (type solid)) (layer "${side}.CrtYd") (uuid "${ref}-c2"))
  (fp_line (start 0.9 0.5) (end -0.9 0.5) (stroke (width 0.05) (type solid)) (layer "${side}.CrtYd") (uuid "${ref}-c3"))
  (fp_line (start -0.9 0.5) (end -0.9 -0.5) (stroke (width 0.05) (type solid)) (layer "${side}.CrtYd") (uuid "${ref}-c4"))
  (fp_line (start -0.15 -0.35) (end 0.15 -0.35) (stroke (width 0.12) (type solid)) (layer "${side}.SilkS") (uuid "${ref}-s1"))
  (pad "1" smd roundrect (at -0.48 0) (size 0.56 0.62) (layers "${side}.Cu" "${side}.Paste" "${side}.Mask") (roundrect_rratio 0.25) (net 1 "A") (uuid "${ref}-p1"))
  (pad "2" smd roundrect (at 0.48 0) (size 0.56 0.62) (layers "${side}.Cu" "${side}.Paste" "${side}.Mask") (roundrect_rratio 0.25) (net 2 "B") (uuid "${ref}-p2")))`;
const add = (doc, node) => { const c = P.addedChange(doc, node); K.applyChange(doc, c, IU); return c.id; };
const apply = (doc, c) => K.applyChange(doc, c, IU);
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const codes = (ms) => ms.map((m) => m.code).sort();
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;
const fpId = (doc, ref) => [...doc.items.values()].find((it) => it.kind === "footprint" && it.ref === ref).id;

test("cavity names: floor, ceiling, open or closed", () => {
  assert.deepEqual(E.parseCavityName("Cavity: In1.Cu to F.Cu, open"), { floor: "In1.Cu", ceiling: "F.Cu", open: true });
  assert.deepEqual(E.parseCavityName("cavity: In2.Cu → In1.Cu closed"), { floor: "In2.Cu", ceiling: "In1.Cu", open: false });
  assert.deepEqual(E.parseCavityName("Cavity: In2.Cu to B.Cu"), { floor: "In2.Cu", ceiling: "B.Cu", open: true }, "to an outer layer: open unless it says closed");
  assert.equal(E.cavityName({ floor: "In1.Cu", ceiling: "F.Cu", open: false }), "Cavity: In1.Cu to F.Cu, closed");
  assert.equal(E.parseCavityName("Flex: Flex 2L"), null);
});

test("which layers a cavity removes, and what cannot be built", () => {
  const cu = ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"];
  assert.deepEqual(E.removedLayers(cu, { floor: "In2.Cu", ceiling: "F.Cu", open: true }), ["F.Cu", "In1.Cu"]);
  assert.deepEqual(E.removedLayers(cu, { floor: "In2.Cu", ceiling: "F.Cu", open: false }), ["In1.Cu"]);
  assert.deepEqual(E.removedLayers(cu, { floor: "In1.Cu", ceiling: "F.Cu", open: false }), []);
  assert.equal(E.cavitySide(cu, { floor: "In2.Cu", ceiling: "B.Cu", open: true }), "bottom");
  assert.match(E.cavityProblem(cu, { floor: "F.Cu", ceiling: "In1.Cu", open: false }), /outer layer/);
  assert.match(E.cavityProblem(cu, { floor: "In2.Cu", ceiling: "In1.Cu", open: true }), /surface/);
  assert.match(E.cavityProblem(cu, { floor: "In3.Cu", ceiling: "F.Cu", open: true }), /no In3.Cu/);
  // the rule area: removed copper forbidden; one closed dielectric: vias only, on the ceiling
  assert.deepEqual(E.cavityAreaRules(cu, { floor: "In2.Cu", ceiling: "F.Cu", open: true }), { layers: ["F.Cu", "In1.Cu"], keepout: { tracks: "not_allowed", vias: "not_allowed", pads: "not_allowed", copperpour: "not_allowed", footprints: "allowed" } });
  assert.deepEqual(E.cavityAreaRules(cu, { floor: "In1.Cu", ceiling: "F.Cu", open: false }), { layers: ["F.Cu"], keepout: { tracks: "allowed", vias: "not_allowed", pads: "allowed", copperpour: "allowed", footprints: "allowed" } });
});

test("depths come from the physical stackup", () => {
  const doc = board(EDGE), g = E.stackGeometry(doc);
  assert.ok(near(g.thickness, 4 * 0.035 + 0.2 + 1.06 + 0.2));
  const open1 = E.cavityDepth(g, { floor: "In1.Cu", ceiling: "F.Cu", open: true });
  assert.ok(near(open1.height, 0.035 + 0.2) && near(open1.mill, 0.235) && open1.side === "top", JSON.stringify(open1));
  assert.deepEqual(open1.dielectrics, [1]);
  const closed = E.cavityDepth(g, { floor: "In1.Cu", ceiling: "F.Cu", open: false });
  assert.ok(near(closed.height, 0.2) && closed.mill === null);
  const bottom = E.cavityDepth(g, { floor: "In1.Cu", ceiling: "B.Cu", open: true });
  assert.equal(bottom.side, "bottom"); assert.ok(near(bottom.height, 1.06 + 0.035 + 0.2 + 0.035)); assert.deepEqual(bottom.dielectrics, [2, 3]);
});

test("a part placed on an inner layer and back: pads, silkscreen and properties", () => {
  const doc = board(EDGE + R0402("R1", 10, 10));
  const id = fpId(doc, "R1"), before = K.serialize(doc.items.get(id).node);
  apply(doc, E.embedChange(doc, id, "In1.Cu"));
  const n = doc.items.get(id).node;
  assert.deepEqual(K.kids(n, "pad").map((p) => K.kid(p, "layers").slice(1)), [["In1.Cu"], ["In1.Cu"]]);
  assert.equal(E.embeddedLayerOf(n), "In1.Cu");
  assert.ok(!K.serialize(n).includes('"F.SilkS"'), "no silkscreen left on the surface");
  assert.equal(K.str(K.kid(n, "layer")[1]), "F.Cu", "the footprint keeps its side: it faces up");
  // the pads are on In1.Cu for routing and connectivity
  const pads = P.padsOf(doc.items.get(id)); assert.ok(pads.every((p) => P.padOnLayer ? P.padOnLayer(p, "In1.Cu") : p.layers.includes("In1.Cu")));
  // to another inner layer keeps what it was
  apply(doc, E.embedChange(doc, id, "In2.Cu"));
  assert.deepEqual(K.kids(doc.items.get(id).node, "pad").map((p) => K.kid(p, "layers").slice(1)), [["In2.Cu"], ["In2.Cu"]]);
  apply(doc, E.unembedChange(doc, id));
  assert.equal(K.serialize(doc.items.get(id).node), before, "back on the surface exactly as it was");
  assert.throws(() => E.embedChange(doc, id, "B.Cu"), /not an inner copper layer/);
});

test("a cavity around a part, and a clean embedded board has no markers", () => {
  const doc = board(EDGE + R0402("R1", 10, 10) + `
  (segment (start 10.48 10) (end 20 10) (width 0.2) (layer "In1.Cu") (net 2) (uuid "t1"))`);
  const id = fpId(doc, "R1");
  apply(doc, E.embedChange(doc, id, "In1.Cu"));
  const pts = E.cavityAround(doc, id, 0.3);
  assert.deepEqual(pts.map((p) => p.map((v) => Math.round(v * 100) / 100)), [[8.8, 9.2], [11.2, 9.2], [11.2, 10.8], [8.8, 10.8]]);
  const cav = E.addCavityChange(doc, pts, { floor: "In1.Cu", ceiling: "F.Cu", open: true }); apply(doc, cav);
  const node = doc.items.get(cav.id).node;
  assert.equal(K.str(K.kid(node, "name")[1]), "Cavity: In1.Cu to F.Cu, open");
  assert.deepEqual(K.kid(node, "layer").slice(1), ["F.Cu"]);
  // the R1 courtyard check does not see the embedded part against a surface part above a closed cavity
  assert.deepEqual(codes(E.embeddedMarkers(doc, null, {})), []);
  const m = E.embeddedModel(doc, {});
  assert.equal(m.cavities.length, 1); assert.deepEqual(m.cavities[0].parts, ["R1"]); assert.equal(m.parts[0].cavity, cav.id);
  assert.ok(near(m.cavities[0].depth.mill, 0.235));
  const notes = E.embeddedNotes(m).join("\n");
  assert.match(notes, /CAV1 "Cavity: In1.Cu to F.Cu, open": floor In1.Cu, ceiling F.Cu, open to the top side, depth-controlled route 0.235 mm/);
  assert.match(notes, /R1: embedded on In1.Cu, facing up/);
  // the whole DRC: no courtyard overlap between R1 (embedded) and R2 (on the surface over it)
  const doc2 = board(EDGE + R0402("R1", 10, 10) + R0402("R2", 10, 10.3));
  const id2 = fpId(doc2, "R1"); apply(doc2, E.embedChange(doc2, id2, "In2.Cu"));
  apply(doc2, E.addCavityChange(doc2, E.cavityAround(doc2, id2, 0.3), { floor: "In2.Cu", ceiling: "In1.Cu", open: false }));
  const all = P.runDrc ? P.runDrc(doc2, null) : P.drc(doc2, null);
  assert.ok(!all.some((x) => x.code === "courtyards_overlap"), codes(all).join(","));
});

test("the checks find what KiCad cannot", () => {
  const doc = board(EDGE + R0402("R1", 10, 10) + R0402("R2", 30, 10) + R0402("R3", 30, 22) + `
  (via (at 12 10) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 0) (uuid "v1"))
  (via (at 11.5 12.7) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 0) (uuid "v2"))
  (via (at 11 11) (size 0.4) (drill 0.2) (layers "In2.Cu" "B.Cu") (net 0) (uuid "v3"))
  (segment (start 5 11.5) (end 15 11.5) (width 0.2) (layer "F.Cu") (net 0) (uuid "t1"))
  (segment (start 5 12.2) (end 15 12.2) (width 0.2) (layer "F.Cu") (net 0) (uuid "t2"))`);
  for (const r of ["R1", "R2", "R3"]) apply(doc, E.embedChange(doc, fpId(doc, r), "In1.Cu"));
  // R1: in an open cavity (14 x 6), with a through via inside, a track inside and one too close
  apply(doc, E.addCavityChange(doc, rect(5, 7, 13, 12), { floor: "In1.Cu", ceiling: "F.Cu", open: true }));
  // R2 sits in no cavity; R3's cavity opens downward (it faces up) and is too tight
  apply(doc, E.addCavityChange(doc, rect(29.2, 21.6, 30.85, 22.4), { floor: "In1.Cu", ceiling: "B.Cu", open: false }));
  // an empty one, overlapping the first at the same depth
  apply(doc, E.addCavityChange(doc, rect(12, 8, 16, 9), { floor: "In1.Cu", ceiling: "F.Cu", open: false }));
  const ms = E.embeddedMarkers(doc, null, {}), c = codes(ms);
  for (const want of ["cavity_via", "cavity_copper", "cavity_copper_clearance", "embedded_no_cavity", "embedded_facing", "cavity_overlap", "cavity_empty"]) assert.ok(c.includes(want), `${want} in ${c.join(", ")}`);
  assert.ok(!ms.some((m) => m.code === "cavity_via" && m.ids.includes(fpId(doc, "R1"))));
  // a via below the floor (In2.Cu to B.Cu) does not cross a top cavity
  const v3 = [...doc.items.values()].find((it) => it.kind === "via" && K.atOf(it.node)[0] === 11 && K.atOf(it.node)[1] === 11);
  assert.ok(!ms.some((m) => m.ids.includes(v3.id)), "a via under the floor is fine");
  // the height: a 2 mm part in a 0.2 mm closed cavity
  const doc3 = board(EDGE + R0402("C1", 10, 10, "F", "2 mm"));
  const id3 = fpId(doc3, "C1"); apply(doc3, E.embedChange(doc3, id3, "In1.Cu"));
  apply(doc3, E.addCavityChange(doc3, E.cavityAround(doc3, id3, 0.4), { floor: "In1.Cu", ceiling: "F.Cu", open: false }));
  assert.deepEqual(codes(E.embeddedMarkers(doc3, null, {})), ["embedded_height"]);
  // the same part in an open cavity stands out of it
  const doc4 = board(EDGE + R0402("C1", 10, 10, "F", "2 mm"));
  const id4 = fpId(doc4, "C1"); apply(doc4, E.embedChange(doc4, id4, "In1.Cu"));
  apply(doc4, E.addCavityChange(doc4, E.cavityAround(doc4, id4, 0.4), { floor: "In1.Cu", ceiling: "F.Cu", open: true }));
  assert.deepEqual(codes(E.embeddedMarkers(doc4, null, {})), ["embedded_protrudes"]);
  // the project's settings and severities
  assert.deepEqual(E.embeddedSettings({ junction: { embedded: { wall_clearance: 0.5 } } }).wallClearance, 0.5);
  const ignored = E.embeddedMarkers(doc4, { severities: { embedded_protrudes: "ignore" } }, {});
  assert.deepEqual(ignored, []);
});

test("the full DRC reports the cavity checks with the project's settings", () => {
  const doc = board(EDGE + R0402("R1", 10, 10));
  apply(doc, E.embedChange(doc, fpId(doc, "R1"), "In1.Cu"));
  const ds = P.designSettings({ board: { design_settings: { rules: {} } }, junction: { embedded: { wall_clearance: 5 } } });
  const ms = (P.runDrc || P.drc)(doc, ds);
  assert.ok(ms.some((m) => m.code === "embedded_no_cavity"), codes(ms).join(","));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
