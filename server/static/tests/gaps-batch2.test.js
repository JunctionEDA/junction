// gaps-batch2.test.js — the second batch of Altium / Cadence gap features: Retrace (pcb-tools/retrace.ts), the
// Testpoint Manager (testpoints.ts), BOM checks and alternates (parts), Monte Carlo, smoke and .meas (sim),
// query selection and batch edit (query.ts), panelization (panelize.ts), 3D body clearance and the folded flex view
// (body3d.ts), and the AC power delivery network (sim/pdn-ac.ts).
// Run: node server/static/tests/gaps-batch2.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools;
const IU = 1e6;
const { webPath } = require("./web-path");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const load = (...rel) => { const b = esbuild.buildSync({ entryPoints: [webPath(...rel)], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" }); const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require); return m.exports; };

let passed = 0, failed = 0;
function test(name, fn) { try { fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || String(e)).split("\n").slice(0, 14).join("\n       ")); } }
const HEAD = `(kicad_pcb (version 20260728) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user) (25 "Edge.Cuts" user))`;
const board = (body) => K.parseDoc(`${HEAD}\n${body}\n)`, "kicad_pcb");
let uid = 0; const U = () => `u${++uid}-0000`;
const SEG = (net, x0, y0, x1, y1, w = 0.2, layer = "F.Cu") => `(segment (start ${x0} ${y0}) (end ${x1} ${y1}) (width ${w}) (layer "${layer}") (net "${net}") (uuid "${U()}"))`;
const PAD = (num, x, y, net, o = {}) => `(pad "${num}" ${o.type || "smd"} ${o.shape || "rect"} (at ${x} ${y}) (size ${o.size || 0.6} ${o.size || 0.6}) ${o.drill ? `(drill ${o.drill})` : ""} (layers ${o.layers || '"F.Cu"'}) ${net ? `(net "${net}")` : ""} ${o.prop ? `(property ${o.prop})` : ""} (uuid "${U()}"))`;
const FP = (ref, x, y, pads, extra = "", layer = "F.Cu") => `(footprint "Lib:${ref}" (layer "${layer}") (uuid "${U()}") (at ${x} ${y})
    (property "Reference" "${ref}" (at 0 -2 0) (layer "F.SilkS") (uuid "${U()}") (effects (font (size 1 1) (thickness 0.15))))
    ${extra} ${pads})`;
const commit = (doc, changes) => { for (const c of changes) K.applyChange(doc, c, IU); };
const PRO = (classes) => JSON.stringify({ net_settings: { classes: [{ name: "Default", clearance: 0.2, track_width: 0.2, via_diameter: 0.6, via_drill: 0.3, diff_pair_width: 0.2, diff_pair_gap: 0.25 }, ...(classes || [])], netclass_assignments: {}, netclass_patterns: [{ netclass: "Power", pattern: "VBUS" }, { netclass: "USB", pattern: "USB_D*" }] } });
const segs = (doc) => Array.from(doc.items.values()).filter((i) => i.kind === "segment");
const w = (it) => K.num(K.kid(it.node, "width")[1]);
const ends = (it) => [K.kid(it.node, "start").slice(1).map(Number), K.kid(it.node, "end").slice(1).map(Number)];

// ---------------------------------------------------------------- Retrace
test("retrace: widths follow the net class, a widening that breaks clearance is left out", () => {
  const doc = board([SEG("VBUS", 0, 0, 10, 0, 0.2), SEG("SIG", 0, 0.5, 10, 0.5, 0.2), SEG("FAR", 0, 5, 10, 5, 0.2)].join("\n"));
  const s = P.designSettings(PRO([{ name: "Power", clearance: 0.2, track_width: 0.5, via_diameter: 0.6, via_drill: 0.3 }]));
  const plan = P.retrace.retracePlan(doc, s, {});
  // VBUS wants 0.5: its edge would be 0.5-0.25-0.1 = 0.15 from SIG, under the 0.2 clearance
  assert.equal(plan.rows.length, 0); assert.equal(plan.skipped.length, 1); assert.match(plan.skipped[0].reason, /SIG/);
  const doc2 = board([SEG("VBUS", 0, 0, 10, 0, 0.2), SEG("FAR", 0, 5, 10, 5, 0.3)].join("\n"));
  const p2 = P.retrace.retracePlan(doc2, s, {});
  assert.deepEqual(p2.rows.map((r) => [r.net, r.to]).sort(), [["FAR", 0.2], ["VBUS", 0.5]]);
  commit(doc2, p2.changes);
  assert.deepEqual(segs(doc2).map(w).sort(), [0.2, 0.5]);
  const only = P.retrace.retracePlan(board(SEG("VBUS", 0, 0, 10, 0, 0.2) + SEG("FAR", 0, 5, 10, 5, 0.3)), s, { nets: ["FAR"] });
  assert.deepEqual(only.rows.map((r) => r.net), ["FAR"]);
});

test("retrace: a pair's coupled run moves to the rule's gap, its joints follow, a pad end gets a neck", () => {
  // USB_D+ / USB_D- coupled at 0.6 mm centre to centre (gap 0.4) on F.Cu; rule gap 0.15 with 0.2 width -> pitch 0.35
  const doc = board([
    FP("J1", -3, 0.3, PAD("1", 0, -0.3, "USB_D+") + PAD("2", 0, 0.3, "USB_D-")),
    SEG("USB_D+", -3, 0, 0, 0), SEG("USB_D+", 0, 0, 10, 0), SEG("USB_D+", 10, 0, 12, -2),
    SEG("USB_D-", -3, 0.6, 0, 0.6), SEG("USB_D-", 0, 0.6, 10, 0.6), SEG("USB_D-", 10, 0.6, 12, 2.6),
  ].join("\n"));
  const s = P.designSettings(JSON.stringify({ net_settings: { classes: [{ name: "Default", clearance: 0.1, track_width: 0.2, via_diameter: 0.6, via_drill: 0.3 }, { name: "USB", clearance: 0.1, track_width: 0.2, diff_pair_width: 0.2, diff_pair_gap: 0.15, via_diameter: 0.6, via_drill: 0.3 }], netclass_patterns: [{ netclass: "USB", pattern: "USB_D*" }] } }));
  const plan = P.retrace.retracePlan(doc, s, { nets: ["USB_D+"] });
  assert.ok(plan.rows.some((r) => r.what === "gap"), JSON.stringify(plan));
  commit(doc, plan.changes);
  const run = (net, y0) => segs(doc).find((g) => K.str(K.kid(g.node, "net")[1]) === net && Math.abs(ends(g)[0][0] - 0) < 0.2 && Math.abs(ends(g)[1][0] - 10) < 0.3);
  const a = run("USB_D+"), b = run("USB_D-");
  const pitch = Math.abs(ends(b)[0][1] - ends(a)[0][1]); assert.ok(Math.abs(pitch - 0.35) < 1e-3, "pitch " + pitch);
  // the centre line stays: 0.3
  assert.ok(Math.abs((ends(a)[0][1] + ends(b)[0][1]) / 2 - 0.3) < 1e-3);
  // every end of the moved run is still joined by another segment of its net (connectivity kept)
  for (const g of [a, b]) for (const e of ends(g)) {
    const net = K.str(K.kid(g.node, "net")[1]);
    assert.ok(segs(doc).some((h) => h !== g && K.str(K.kid(h.node, "net")[1]) === net && ends(h).some((q) => Math.hypot(q[0] - e[0], q[1] - e[1]) < 1e-4)), `end ${e} of ${net} is joined`);
  }
});

// ---------------------------------------------------------------- Testpoint Manager
const EDGE = `(gr_rect (start 0 0) (end 40 30) (stroke (width 0.05) (type solid)) (fill no) (layer "Edge.Cuts") (uuid "${U()}"))`;
const YARD = (x0, y0, x1, y1) => `(fp_rect (start ${x0} ${y0}) (end ${x1} ${y1}) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd") (uuid "${U()}"))`;
const VIA = (net, x, y, size = 0.8, tent = "") => `(via (at ${x} ${y}) (size ${size}) (drill 0.4) (layers "F.Cu" "B.Cu") ${tent} (net "${net}") (uuid "${U()}"))`;
const THT = '"*.Cu" "*.Mask"';
const tpBoard = () => board([EDGE,
  FP("R1", 10, 10, PAD("1", -0.5, 0, "A") + PAD("2", 0.5, 0, "B"), YARD(-1, -0.6, 1, 0.6)),
  FP("J1", 20, 15, PAD("1", 0, 0, "A", { type: "thru_hole", shape: "circle", size: 1.7, drill: 1, layers: THT }) + PAD("2", 2.54, 0, "C", { type: "thru_hole", shape: "circle", size: 1.7, drill: 1, layers: THT }), YARD(-1.2, -1.2, 3.8, 1.2)),
  FP("U1", 30, 10, PAD("1", 0, 0, "B") + PAD("2", 1, 0, "C") + PAD("3", 2, 0, "D"), YARD(-0.5, -0.5, 2.5, 0.5)),
  FP("TP1", 5, 25, PAD("1", 0, 0, "D", { shape: "circle", size: 1.5, layers: '"B.Cu" "B.Mask"' }), "", "B.Cu"),
  VIA("B", 15, 20), VIA("B", 15.5, 20),
].join("\n"));
test("testpoints: the report sees test pads, through-hole pads and vias under the rules", () => {
  const doc = tpBoard(); const T = P.testpoints;
  const rep = T.testpointReport(doc, { side: "bottom" });
  const by = Object.fromEntries(rep.nets.map((n) => [n.net, n]));
  assert.equal(by.D.status, "covered", "TP1 is a test point footprint on the bottom");
  assert.equal(T.testpointReport(doc, { side: "top" }).nets.find((n) => n.net === "D").status !== "covered", true, "a bottom test pad is no use to a top probe");
  assert.equal(by.A.status, "missing"); assert.equal(by.A.candidates[0].kind, "tht"); assert.equal(by.A.candidates[0].ref, "J1");
  assert.equal(by.B.candidates[0].kind, "via", "B's SMD pads are a part's own; its vias come first");
  // top-only SMD pads cannot be reached from the bottom even when part pads are allowed
  const top = T.testpointReport(doc, { side: "bottom", componentPads: true }); const bt = top.nets.find((n) => n.net === "B");
  assert.ok(bt.candidates.every((c) => c.kind !== "smd"));
  assert.ok(T.testpointReport(doc, { side: "top", componentPads: true, minSize: 0.5 }).nets.find((n) => n.net === "B").candidates.some((c) => c.kind === "smd"));
});
test("testpoints: assignment keeps the pitch, writes the pad property and opens a via's mask, and clears again", () => {
  const doc = tpBoard(); const T = P.testpoints;
  const r = T.assignTestpoints(doc, { side: "bottom", minPitch: 1.27 });
  const nets = Object.fromEntries(r.picked.map((p) => [p.net, p.point]));
  assert.equal(nets.A.ref, "J1"); assert.equal(nets.C.ref, "J1"); assert.equal(nets.B.kind, "via");
  commit(doc, r.changes);
  const j1 = Array.from(doc.items.values()).find((i) => i.kind === "footprint" && /J1/.test(K.serialize(i.node)));
  assert.equal(K.kids(j1.node, "pad").filter((p) => /pad_prop_testpoint/.test(K.serialize(p))).length, 2);
  const after = T.testpointReport(doc, { side: "bottom" });
  assert.equal(after.missing, 0, JSON.stringify(after.nets.filter((n) => n.status !== "covered")));
  assert.match(T.testpointCsv(after), /^Net,Kind,Reference/);
  const vias = Array.from(doc.items.values()).filter((i) => i.kind === "via");
  assert.equal(vias.filter((v) => /\(back no\)/.test(K.serialize(v.node))).length, 1, "one via of B opened, the other is too close");
  const c = T.clearTestpoints(doc, { vias: true }); assert.equal(c.count, 3); commit(doc, c.changes);
  assert.equal(T.testpointReport(doc, { side: "bottom" }).covered, 1);
});

// ---------------------------------------------------------------- BOM checks and part choices
const BC = load("domains", "pcb", "parts", "bom-checks.ts");
const line = (o) => Object.assign({ key: o.key || Math.random().toString(36), refs: ["R1"], ids: ["i1"], value: "10k", footprint: "Resistor_SMD:R_0402_1005Metric", vendor: null, vendorId: "", mpn: "", manufacturer: "", part: null, err: "", loading: false, elsewhere: [] }, o);
const part = (o) => Object.assign({ vendor: "lcsc", vendor_name: "LCSC", vendor_id: "C1", mpn: "X", manufacturer: "", description: "", package: "0402", category: "", datasheet: "", image: "", url: "", stock: 100000, prices: [{ qty: 1, price: 0.01, currency: "USD" }], attributes: {}, assembly: "", lifecycle: "" }, o);
test("BOM checks: part choices field, obsolete with an approved alternate, stock, package, duplicates and consolidation", () => {
  assert.deepEqual(BC.parseChoices("LCSC:C25804; Mouser = 603-RC0402FR-0710KL\nMPN:ERJ-2RKF1002X; RC0402"), [{ vendor: "lcsc", id: "C25804", mpn: "" }, { vendor: "mouser", id: "603-RC0402FR-0710KL", mpn: "" }, { vendor: null, id: "", mpn: "ERJ-2RKF1002X" }, { vendor: null, id: "", mpn: "RC0402" }]);
  const lines = [
    line({ key: "a", refs: ["R1", "R2"], vendor: "lcsc", vendorId: "C1", part: part({ lifecycle: "Obsolete" }), choices: "Mouser:603-ABC" }),
    line({ key: "b", refs: ["R3"], vendor: "lcsc", vendorId: "C2", part: part({ vendor_id: "C2", stock: 1 }) }),
    line({ key: "c", refs: ["C1"], value: "100n", footprint: "Capacitor_SMD:C_0603_1608Metric", vendor: "lcsc", vendorId: "C3", part: part({ vendor_id: "C3", package: "0402" }) }),
    line({ key: "d", refs: ["U1"], value: "", footprint: "Package_SO:SOIC-8" }),
    line({ key: "e", refs: ["R9"], value: "4k7", vendor: "lcsc", vendorId: "C1", part: part() }),
  ];
  const codes = BC.bomChecks(lines, 2).map((c) => c.code).sort();
  assert.deepEqual(codes, ["duplicate_part", "inconsistent_part", "missing_value", "no_part_choice", "obsolete", "out_of_stock", "package_mismatch"].sort(), JSON.stringify(BC.bomChecks(lines, 2)));
  const ob = BC.bomChecks(lines, 2).find((c) => c.code === "obsolete"); assert.equal(BC.choiceText(ob.alternate), "Mouser:603-ABC");
  assert.equal(BC.bomChecks(lines, 2)[0].severity, "error", "errors first");
});
test("BOM alternates: same package, healthy and cheapest first; switching keeps the old part as a choice", () => {
  const l = line({ refs: ["R1", "R2", "R3"], vendor: "lcsc", vendorId: "C1", choices: "MPN:OLD1" });
  assert.equal(BC.alternateQuery(l), "10k 0402");
  const hits = [part({ vendor_id: "C1" }), part({ vendor_id: "C5", package: "0603" }), part({ vendor_id: "C6", lifecycle: "Obsolete", prices: [{ qty: 1, price: 0.001, currency: "USD" }] }), part({ vendor_id: "C7", prices: [{ qty: 1, price: 0.02, currency: "USD" }] }), part({ vendor_id: "C8", prices: [{ qty: 1, price: 0.005, currency: "USD" }] })];
  assert.deepEqual(BC.rankAlternates(l, hits).map((p) => p.vendor_id), ["C8", "C7", "C6"]);
  const f = BC.switchFields(l, { LCSC: "C8", MPN: "Y" }, { vendor: "lcsc", id: "C8", mpn: "Y" });
  assert.equal(f["Part Choices"], "LCSC:C1; MPN:OLD1"); assert.equal(f.LCSC, "C8");
});

// ---------------------------------------------------------------- Monte Carlo, smoke, .meas
{
  const A = load("domains", "pcb", "sim", "sim-analysis.ts");
  test("sim: .meas results, numbers and tolerances parse", () => {
    const m = A.parseMeas("Doing analysis at TEMP = 27\nvmax                =  3.30012e+00 at=  1.50000e-03\ntrise = 2.1e-06 targ= 3.0e-06\nfall = failed\n");
    assert.deepEqual(m.map((x) => x.name), ["vmax", "trise", "fall"]);
    assert.equal(m[0].value, 3.30012); assert.equal(m[0].at, 1.5e-3); assert.equal(m[2].failed, true);
    assert.equal(A.parseSpiceNumber("4.7k"), 4700); assert.ok(Math.abs(A.parseSpiceNumber("10u") - 1e-5) < 1e-18); assert.equal(A.parseSpiceNumber("1meg"), 1e6);
    assert.equal(A.parseTolerance("1%"), 0.01); assert.equal(A.parseTolerance("±5 %"), 0.05); assert.equal(A.parseTolerance("x"), null);
    assert.deepEqual(A.measNames("R1 a b 1k\n.meas tran VMAX max v(out)\n"), ["vmax"]);
  });
  test("sim: Monte Carlo draws stay inside the tolerance, run 0 is nominal, values rewrite the netlist", () => {
    const els = [{ name: "R1", ref: "R1", kind: "R", value: 1000 }, { name: "C1", ref: "C1", kind: "C", value: 1e-6, fields: { Tolerance: "20%" } }];
    const runs = A.monteCarloValues(els, 200, { seed: 7 });
    assert.equal(runs.length, 200); assert.equal(runs[0].get("R1"), 1000); assert.equal(runs[0].get("C1"), 1e-6);
    for (const r of runs) { assert.ok(Math.abs(r.get("R1") / 1000 - 1) <= 0.01 + 1e-12); assert.ok(Math.abs(r.get("C1") / 1e-6 - 1) <= 0.2 + 1e-12); }
    assert.ok(runs.some((r) => Math.abs(r.get("C1") / 1e-6 - 1) > 0.1), "the C1 field's 20 % is used, not the 10 % default");
    const again = A.monteCarloValues(els, 200, { seed: 7 }); assert.equal(again[5].get("R1"), runs[5].get("R1"));
    const net = A.withValues("* t\nR1 in out 1k\nC1 out 0 1u\n.end\n", new Map([["R1", 1010]]));
    assert.match(net, /^R1 in out 1\.01k/m); assert.match(net, /^C1 out 0 1u/m);
    const st = A.statsOf([1, 2, 3, null], 2, [1.5, null]);
    assert.equal(st.n, 3); assert.equal(st.mean, 2); assert.equal(st.failed, 1); assert.equal(st.yield, 0.5, "a failed run counts against the yield");
  });
  test("sim: smoke flags a resistor over its package power and a capacitor over its voltage", () => {
    const net = "* t\nV1 in 0 12\nR1 in out 100\nC1 out 0 1u\nR2 out 0 100k\n.end\n";
    const vectors = new Map([["v(in)", [12]], ["v(out)", [10]]]);
    const items = [{ name: "R1", ref: "R1", fields: { Footprint: "Resistor_SMD:R_0603_1608Metric" } }, { name: "C1", ref: "C1", fields: { Value: "1u 6.3V" } }, { name: "R2", ref: "R2", fields: {} }];
    const r = A.smokeCheck(net, items, vectors, null, 0.8);
    assert.equal(A.ratingOf("R1", "R", items[0].fields).power, 0.1);
    assert.deepEqual(r.over.map((o) => `${o.ref}:${o.quantity}`).sort(), ["C1:voltage"]);
    assert.ok(r.rows.find((o) => o.ref === "R1").use < 1, "4 V across 100 ohm is 0.04 W, under 0.08 W");
    assert.deepEqual(r.unrated, ["R2"]); assert.equal(r.checked, 2);
  });
}

// ---------------------------------------------------------------- Query and batch edit
test("query: a rule expression picks vias, pads as REF.PAD, tracks by width; syntax errors are reported", () => {
  const doc = board([SEG("GND", 0, 0, 10, 0, 0.2), SEG("VBUS", 0, 1, 10, 1, 0.5),
    `(via (at 5 5) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "GND") (uuid "${U()}"))`,
    FP("R1", 3, 3, PAD("1", -1, 0, "VBUS") + PAD("2", 1, 0, "GND"), `(property "Value" "10k" (at 0 0 0) (layer "F.Fab") (uuid "${U()}") (effects (font (size 1 1) (thickness 0.15))))`)].join("\n"));
  const s = P.designSettings(null);
  assert.deepEqual(P.query.queryItems(doc, s, "A.Type == 'Via'").rows.map((r) => r.kind), ["via"]);
  assert.deepEqual(P.query.queryItems(doc, s, "A.NetName == 'GND'").rows.map((r) => r.kind + (r.pad ? r.ref + "." + r.pad : "")).sort(), ["padR1.2", "segment", "via"]);
  assert.deepEqual(P.query.queryItems(doc, s, "A.Type == 'Track' && A.Width < 0.3mm").rows.map((r) => r.net), ["GND"]);
  assert.deepEqual(P.query.queryItems(doc, s, "pads").rows.length, 2, "a bare word is a type");
  assert.equal(P.query.queryItems(doc, s, "A.Value == '10k'").rows[0].ref, "R1");
  assert.ok(P.query.queryItems(doc, s, "A.Type ==").errors.length);
  assert.ok(P.query.queryItems(doc, s, "A.Net == B.Net").errors.length, "B is refused");
});
test("query: batch edit sets each kind's own properties in one commit and skips what a kind lacks", () => {
  const doc = board([SEG("GND", 0, 0, 10, 0, 0.2), `(via (at 5 5) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "GND") (uuid "${U()}"))`,
    FP("R1", 3, 3, PAD("1", -1, 0, "VBUS") + PAD("2", 1, 0, "GND"), `(property "Value" "10k" (at 0 0 0) (layer "F.Fab") (uuid "${U()}") (effects (font (size 1 1) (thickness 0.15)))) (attr smd)`)].join("\n"));
  const s = P.designSettings(null);
  const q = P.query.queryItems(doc, s, "A.NetName == 'GND'");
  const r = P.query.batchEdit(doc, { ids: q.ids, pads: q.rows.filter((x) => x.pad).map((x) => ({ id: x.id, pad: x.pad })) }, { width: 0.4, via_diameter: 0.8, value: "22k", dnp: true, pad_property: "testpoint", locked: true });
  assert.equal(r.edited.length, 3); commit(doc, r.changes);
  const after = (kind) => Array.from(doc.items.values()).find((i) => i.kind === kind).node;
  assert.equal(K.num(K.kid(after("segment"), "width")[1]), 0.4);
  assert.equal(K.num(K.kid(after("via"), "size")[1]), 0.8);
  const fp = after("footprint"); assert.ok(K.kid(fp, "attr").includes("dnp"));
  assert.equal(K.str(K.kids(fp, "property").find((p) => K.str(p[1]) === "Value")[2]), "22k");
  const pads = K.kids(fp, "pad"); assert.equal(K.kid(pads[0], "property"), null, "only the matched pad"); assert.equal(K.str(K.kid(pads[1], "property")[1]), "pad_prop_testpoint");
  assert.throws(() => P.query.batchEdit(doc, { ids: q.ids }, { via_drill: 0.9, via_diameter: 0.8 }), /smaller/);
  assert.throws(() => P.query.batchEdit(doc, { ids: q.ids }, { net: "NOPE" }), /no net/);
  const t = P.query.batchEdit(doc, { ids: P.query.queryItems(doc, s, "A.Type == 'Track'").ids }, { value: "x" });
  assert.equal(t.changes.length, 0); assert.match(t.skipped[0].why, /has none/);
  assert.match(P.query.queryCsv(q.rows), /^kind,ref,pad,net/);
});

// ---------------------------------------------------------------- Panelize
{
  const odd = (text) => { const v = P.panelize.panelPreview(text); const deg = new Map(); for (const [a, b, c, d, l] of v.lines) if (l === "Edge.Cuts") for (const k of [a.toFixed(3) + "," + b.toFixed(3), c.toFixed(3) + "," + d.toFixed(3)]) deg.set(k, (deg.get(k) || 0) + 1); return [...deg].filter(([, n]) => n % 2).length; };
  const RECT = `(gr_rect (start 100 100) (end 120 110) (stroke (width 0.05) (type solid)) (fill no) (layer "Edge.Cuts") (uuid "${U()}"))`;
  const BODY = [RECT, SEG("GND", 105, 105, 115, 105), FP("R1", 110, 103, PAD("1", -1, 0, "GND")), `(group "g" (uuid "grp-1") (members "${"sx-1"}"))`, `(segment (start 101 101) (end 102 101) (width 0.2) (layer "F.Cu") (net "GND") (uuid "sx-1"))`].join("\n");
  test("panelize: tabs, mouse bites and V-scores give closed outlines, renamed nets and fresh uuids", () => {
    const doc = board(BODY); const text = `${HEAD}\n${BODY}\n)`;
    for (const rails of ["tb", "lr", "all", "none"]) for (const separation of ["tabs", "mousebites", "vscore"]) {
      const r = P.panelize.panelize(doc, text, { nx: 3, ny: 2, separation, rails });
      assert.equal(odd(r.text), 0, `${separation} ${rails}: every outline line meets another at both ends`);
      if (separation !== "vscore") assert.ok(r.tabs > 0, `${separation} ${rails} has tabs`); else assert.ok(r.vscores >= 3);
      if (separation === "mousebites") assert.ok(r.holes > 0);
    }
    const r = P.panelize.panelize(doc, text, { nx: 3, ny: 2 });
    assert.deepEqual([r.width, r.height], [64, 36], "3 x 20 + 2 x 2 channels; 2 x 10 + 3 channels + 2 x 5 rails");
    assert.equal(r.tabs, 4 + 3 + 3 + 3);
    const pd = K.parseDoc(r.text, "kicad_pcb");
    const nets = new Set(); for (const it of pd.items.values()) { const n = K.kid(it.node, "net"); if (n) nets.add(n[1]); }
    assert.deepEqual([...nets].sort(), [1, 2, 3, 4, 5, 6].map((n) => `Board_${n}-GND`));
    const uu = [...pd.items.values()].map((i) => i.id); assert.equal(new Set(uu).size, uu.length, "no uuid twice");
    const groups = [...pd.items.values()].filter((i) => i.kind === "group");
    assert.equal(groups.length, 6); for (const g of groups) { const m = K.str(K.kid(g.node, "members")[1]); assert.ok(pd.items.has(m), "a group's member is its own copy's track"); }
    const fps = [...pd.items.values()].filter((i) => i.kind === "footprint").map((i) => K.str(i.node[1]));
    assert.equal(fps.filter((f) => /Fiducial/.test(f)).length, 3); assert.equal(fps.filter((f) => /ToolingHole/.test(f)).length, 4);
    assert.throws(() => P.panelize.panelize(doc, text, { nx: 1, ny: 1 }), /2 to 400/);
  });
  test("panelize: a rounded outline takes tabs on its straight sides and refuses them on the arcs", () => {
    const L = (x0, y0, x1, y1) => `(gr_line (start ${x0} ${y0}) (end ${x1} ${y1}) (stroke (width 0.05) (type solid)) (layer "Edge.Cuts") (uuid "${U()}"))`;
    const A = (sx, sy, mx, my, ex, ey) => `(gr_arc (start ${sx} ${sy}) (mid ${mx} ${my}) (end ${ex} ${ey}) (stroke (width 0.05) (type solid)) (layer "Edge.Cuts") (uuid "${U()}"))`;
    const m = 0.29289;
    const body = [L(1, 0, 39, 0), A(39, 0, 40 - m, m, 40, 1), L(40, 1, 40, 19), A(40, 19, 40 - m, 20 - m, 39, 20), L(39, 20, 1, 20), A(1, 20, m, 20 - m, 0, 19), L(0, 19, 0, 1), A(0, 1, m, m, 1, 0)].join("\n");
    const doc = board(body); const r = P.panelize.panelize(doc, `${HEAD}\n${body}\n)`, { nx: 2, ny: 2 });
    assert.equal(odd(r.text), 0); assert.ok(r.tabs >= 8); assert.deepEqual(r.board_size, [40, 20]);
    const v = P.panelize.panelize(doc, null, { nx: 2, ny: 1, separation: "vscore" }); assert.match(v.warnings.join(" "), /arcs/);
  });
}

// ---------------------------------------------------------------- 3D body clearance and the folded flex view
{
  const B3 = load("domains", "pcb", "mech", "body3d.ts");
  const BODY = (ref, x, y, w, h, height) => `(footprint "Lib:X" (layer "F.Cu") (uuid "${U()}") (at ${x} ${y}) (property "Reference" "${ref}" (at 0 0 0) (layer "F.SilkS") (uuid "${U()}") (effects (font (size 1 1) (thickness 0.15))))
    (property "Height" "${height}" (at 0 0 0) (layer "F.Fab") (hide yes) (uuid "${U()}") (effects (font (size 1 1)))) (attr smd)
    (fp_rect (start ${-w / 2} ${-h / 2}) (end ${w / 2} ${h / 2}) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd") (uuid "${U()}"))
    (pad "1" smd rect (at -0.5 0) (size 0.5 0.5) (layers "F.Cu")) (pad "2" smd rect (at 0.5 0) (size 0.5 0.5) (layers "F.Cu")))`;
  const EDGE = `(gr_rect (start 0 0) (end 40 10) (stroke (width 0.05) (type solid)) (fill no) (layer "Edge.Cuts") (uuid "${U()}"))`;
  test("body3d: bodies by their Height field, a gap under the clearance and a collision", () => {
    const doc = board([EDGE, BODY("U1", 5, 5, 4, 4, 3), BODY("U2", 8.7, 5, 4, 4, 2), BODY("U3", 30, 5, 4, 4, 5), BODY("U4", 32.5, 5, 4, 4, 1)].join("\n"));
    const parts = B3.bodyParts(doc);
    assert.deepEqual(parts.map((p) => [p.ref, p.height, p.source]), [["U1", 3, "field"], ["U2", 2, "field"], ["U3", 5, "field"], ["U4", 1, "field"]]);
    const c = B3.bodyClearance(parts, 0.25);
    // courtyards shrink by 0.25 a side: U1/U2 bodies 3.5 wide, centres 3.7 apart -> 0.2 mm; U3/U4 centres 2.5 apart -> 1 mm into each other
    assert.deepEqual(c.map((x) => [x.a, x.b, x.kind, x.gap]), [["U3", "U4", "collision", -1], ["U1", "U2", "clearance", 0.2]]);
    assert.equal(B3.bodyClearance(parts, 0.1).length, 1);
  });
  test("body3d: a 180 degree bend folds the far half over; its tall part hits the board", () => {
    const doc = board([EDGE, BODY("U1", 5, 5, 4, 4, 0.5), BODY("U3", 30, 5, 4, 4, 5)].join("\n"));
    const bend = { id: "b", name: "Bend", poly: [[19, 0], [21, 0], [21, 10], [19, 10]], spec: { radius: 0.64, angle: 180, inner: "top" }, line: { a: [20, 0], b: [20, 10] } };
    const fm = B3.foldModel(doc, [bend]);
    assert.equal(fm.regions.length, 2); assert.deepEqual(fm.warnings, []);
    const R = 2 / Math.PI; const p = B3.foldPoint(fm, 30, 5, 0);
    assert.ok(Math.abs(p[0] - 10) < 1e-6 && Math.abs(p[1] - 5) < 1e-6 && Math.abs(p[2] - 2 * R) < 1e-6, JSON.stringify(p));
    const mid = B3.foldPoint(fm, 20, 5, 0); assert.ok(Math.abs(mid[0] - (19 + R)) < 0.05 && Math.abs(mid[2] - R) < 0.05, "the middle of the bend is a quarter round");
    assert.deepEqual(B3.foldPoint(fm, 5, 5, 0), [5, 5, 0], "the anchor piece stays");
    const parts = B3.bodyParts(doc); const f = B3.foldedClashes(fm, parts, 0.25);
    assert.ok(f.some((c) => c.a === "U3" && c.b === "board" && c.kind === "collision"), JSON.stringify(f.map((c) => c.text)));
    const flat = { ...bend, spec: { ...bend.spec, angle: 0 } }; const f0 = B3.foldModel(doc, [flat]);
    assert.deepEqual(B3.foldPoint(f0, 30, 5, 1), [30, 5, 1]); assert.equal(B3.foldedClashes(f0, parts).length, 0, "unfolded: nothing meets");
    assert.match(B3.foldedSvg(fm, parts, { clashes: f }), /^<svg[^>]+viewBox/);
  });
}

// ---------------------------------------------------------------- AC PDN impedance
{
  const PDN = load("domains", "pcb", "sim", "pdn-ac.ts");
  const FM = load("domains", "pcb", "fab", "model.ts");
  const CAP = (ref, x, y, value, size, pkg) => FP(ref, x, y, PAD("1", -0.5, 0, "3V3") + PAD("2", 0.5, 0, "GND"), `(property "Value" "${value}" (at 0 0 0) (layer "F.Fab") (uuid "${U()}") (effects (font (size 1 1) (thickness 0.15))))`).replace('"Lib:' + ref + '"', `"Capacitor_SMD:C_${pkg}"`);
  const VIA = (x, y, net) => `(via (at ${x} ${y}) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "${net}") (uuid "${U()}"))`;
  const pdnBoard = () => board([`(gr_rect (start 0 0) (end 30 20) (stroke (width 0.05) (type solid)) (fill no) (layer "Edge.Cuts") (uuid "${U()}"))`,
    FP("U1", 15, 10, PAD("1", -1, 0, "3V3") + PAD("2", 1, 0, "GND")), CAP("C1", 12, 10, "100n", 0.5, "0402_1005Metric"), CAP("C2", 20, 10, "10u", 0.8, "0805_2012Metric"),
    VIA(11.5, 11, "3V3"), VIA(12.5, 11, "GND"), VIA(19.5, 11, "3V3"), VIA(20.5, 11, "GND")].join("\n"));
  test("pdn: capacitance values, ESL by package, via and spreading inductance", () => {
    assert.ok(Math.abs(PDN.parseCap("100n") - 1e-7) < 1e-18); assert.ok(Math.abs(PDN.parseCap("4.7uF") - 4.7e-6) < 1e-15); assert.ok(Math.abs(PDN.parseCap("4u7") - 4.7e-6) < 1e-15);
    assert.ok(Math.abs(PDN.parseCap("10 µF 16V") - 1e-5) < 1e-15); assert.equal(PDN.parseCap("10k"), null); assert.equal(PDN.parseCap("10"), null);
    assert.deepEqual(PDN.packageOf("Capacitor_SMD:C_0402_1005Metric"), { name: "0402", esl: 0.45 });
    assert.ok(Math.abs(PDN.viaNh(1.6, 0.3) - 0.2 * 1.6 * (Math.log(4 * 1.6 / 0.3) + 1)) < 1e-12);
    // mu0 h / 2 pi ln(s^2 / (ra rb)): 0.2 mm planes, ports 10 mm apart, 0.15 and 0.25 mm radius -> about 0.32 nH
    assert.ok(Math.abs(PDN.spreadH(0.2e-3, 10e-3, 0.15e-3, 0.25e-3) * 1e9 - 0.04 * Math.log(100 / 0.0375)) < 1e-9);
  });
  test("pdn: the sweep finds the decaps, sits on the regulator at low frequency and meets a loose target", () => {
    const m = FM.boardModel(pdnBoard(), null);
    const r = PDN.pdnAc(m, { net: "3V3", target_ohm: 1, f_max: 3e7, suggest: false });
    assert.deepEqual(r.caps.map((c) => c.ref).sort(), ["C1", "C2"]); assert.deepEqual(r.load, ["U1"]); assert.equal(r.ok, true);
    assert.equal(r.target_ohm, 1); assert.equal(PDN.pdnAc(m, { net: "3V3", suggest: false }).target_ohm, 0.165, "3.3 V x 5 % / 1 A");
    const z10k = r.z[r.freqs.findIndex((f) => f >= 1e4 - 1)]; const w = 2 * Math.PI * 1e4; assert.ok(Math.abs(z10k - Math.hypot(0.005, w * 30e-9)) / z10k < 0.05, `${z10k}`);
    const c1 = r.caps.find((c) => c.ref === "C1"); const L = (c1.esl_nh + c1.mount_nh + c1.spread_nh) * 1e-9;
    assert.ok(Math.abs(c1.srf_hz - 1 / (2 * Math.PI * Math.sqrt(L * 1e-7))) / c1.srf_hz < 0.01); assert.equal(c1.package, "0402"); assert.ok(c1.mount_nh > 0.5, "the run to its via and the via");
    assert.match(PDN.pdnPlotSvg(r), /<path d="M/);
  });
  test("pdn: a tight target is missed, the suggested caps meet it, and add tries caps before placing them", () => {
    const m = FM.boardModel(pdnBoard(), null);
    const r = PDN.pdnAc(m, { net: "3V3", target_ohm: 0.03, f_max: 3e7 });
    assert.equal(r.ok, false); assert.ok(r.over.length > 0); assert.ok(r.suggestions.length > 0); assert.equal(r.ok_after, true, JSON.stringify(r.suggestions));
    const n = r.suggestions.reduce((a, x) => a + x.count, 0);
    const tried = PDN.pdnAc(m, { net: "3V3", target_ohm: 0.03, f_max: 3e7, suggest: false, add: r.suggestions.map((x) => ({ value: x.value, package: x.package, count: x.count })) });
    assert.equal(tried.ok, true, `adding the ${n} suggested caps meets the target`);
    assert.throws(() => PDN.pdnAc(m, { net: "NOPE" }), /No pad/);
  });
}

if (require.main === module) process.on("exit", () => { console.log(`\n${passed} passed, ${failed} failed`); if (failed) process.exitCode = 1; });
