// mcad-heights.test.js — part heights from the parts' 3D models, for the exchange with mechanical CAD
// (pcb-tools/mcad-heights.ts, mcp/model-boxes.ts and what mcad-idx.ts does with them): a model's scale, turn and offset,
// both sides of the board, hidden models, the Height field, the time limit, and STEP files made here and read by
// OpenCascade as the headless host reads them.
// Run: node server/static/tests/mcad-heights.test.js
"use strict";
const path = require("node:path"), fs = require("node:fs"), os = require("node:os"), test = require("node:test"), assert = require("node:assert/strict");
const { webPath } = require("./web-path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, X = globalThis.PcbTools.mcadIdx;
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const bundle = (...file) => { const b = esbuild.buildSync({ entryPoints: [webPath(...file)], bundle: true, format: "cjs", platform: "node", target: "node20", write: false, logLevel: "error" }); return () => { const m = { exports: {} }; new Function("exports", "module", "require", b.outputFiles[0].text)(m.exports, m, require); return m.exports; }; };
const H = bundle("domains", "pcb", "tools", "pcb-tools", "mcad-heights.ts")(), M = bundle("domains", "pcb", "viewer3d", "models.ts")(), host = bundle("domains", "pcb", "mcp", "model-boxes.ts");

// ---------------------------------------------------------------- a board, and STEP files to stand on it

const model = (file, o = {}) => `(model "${file}"${o.hide ? " (hide yes)" : ""} (offset (xyz ${(o.offset || [0, 0, 0]).join(" ")})) (scale (xyz ${(o.scale || [1, 1, 1]).join(" ")})) (rotate (xyz ${(o.rotate || [0, 0, 0]).join(" ")})))`;
const kicad = (name) => "${KICAD10_3DMODEL_DIR}/Test.3dshapes/" + name + ".step";
const part = (ref, o = {}) => `(footprint "${o.lib || "Test:" + ref}" (layer "${o.back ? "B.Cu" : "F.Cu"}") (uuid "${ref}") (at 10 10 ${o.rot || 0})
  (property "Reference" "${ref}" (at 0 0) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))${o.height ? ` (property "Height" "${o.height}" (at 0 0) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))` : ""}
  ${o.extra || ""} (pad "1" smd rect (at 0 0) (size 1 1) (layers "${o.back ? "B.Cu" : "F.Cu"}")) ${(o.models || []).join(" ")})`;
const board = (...parts) => K.parseDoc(`(kicad_pcb (version 20260728) (generator "pcbnew") (general (thickness 1.6)) (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (5 "F.SilkS" user) (35 "F.Fab" user)) (net 0 "")
  (gr_rect (start 0 0) (end 50 30) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "edge"))\n${parts.join("\n")})`, "kicad_pcb");

/** A solid with flat faces as a STEP file (mm): its corners, and each face as corner numbers, anticlockwise from outside. */
function stepOf(P, faces) {
  const L = ["APPLICATION_CONTEXT('automotive design')", "APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,#1)", "PRODUCT_CONTEXT('',#1,'mechanical')", "PRODUCT('part','part','',(#3))", "PRODUCT_DEFINITION_FORMATION('','',#4)",
    "PRODUCT_DEFINITION_CONTEXT('part definition',#1,'design')", "PRODUCT_DEFINITION('design','',#5,#6)", "PRODUCT_DEFINITION_SHAPE('','',#7)", "(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.))", "(NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.))", "(NAMED_UNIT(*) SI_UNIT($,.STERADIAN.) SOLID_ANGLE_UNIT())",
    "UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-07),#9,'distance_accuracy_value','')", "(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#12)) GLOBAL_UNIT_ASSIGNED_CONTEXT((#9,#10,#11)) REPRESENTATION_CONTEXT('',''))"];
  const add = (s) => { L.push(s); return "#" + L.length; }, n = (v) => (Number.isInteger(v) ? v + "." : v.toFixed(9)), xyz = (v) => `(${v.map(n).join(",")})`;
  const sub = (a, b) => a.map((v, i) => v - b[i]), unit = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l); }, cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const pt = (p) => add(`CARTESIAN_POINT('',${xyz(p)})`), dir = (v) => add(`DIRECTION('',${xyz(unit(v))})`), corners = P.map((p) => add(`VERTEX_POINT('',${pt(p)})`)), edges = new Map();
  const edge = (a, b) => { const k = [a, b].sort((x, y) => x - y).join(); if (!edges.has(k)) edges.set(k, { a, id: add(`EDGE_CURVE('',${corners[a]},${corners[b]},${add(`LINE('',${pt(P[a])},${add(`VECTOR('',${dir(sub(P[b], P[a]))},1.)`)})`)},.T.)`) }); const e = edges.get(k); return add(`ORIENTED_EDGE('',*,*,${e.id},${e.a === a ? ".T." : ".F."})`); };
  const shown = faces.map((f) => { const loop = add(`EDGE_LOOP('',(${f.map((a, i) => edge(a, f[(i + 1) % f.length])).join(",")}))`), u = sub(P[f[1]], P[f[0]]), at = add(`AXIS2_PLACEMENT_3D('',${pt(P[f[0]])},${dir(cross(u, sub(P[f[2]], P[f[1]])))},${dir(u)})`); return add(`ADVANCED_FACE('',(${add(`FACE_OUTER_BOUND('',${loop},.T.)`)}),${add(`PLANE('',${at})`)},.T.)`); });
  const solid = add(`MANIFOLD_SOLID_BREP('part',${add(`CLOSED_SHELL('',(${shown.join(",")}))`)})`), origin = add(`AXIS2_PLACEMENT_3D('',${pt([0, 0, 0])},${dir([0, 0, 1])},${dir([1, 0, 0])})`);
  add(`SHAPE_DEFINITION_REPRESENTATION(#8,${add(`ADVANCED_BREP_SHAPE_REPRESENTATION('',(${origin},${solid}),#13)`)})`);
  return `ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION((''),'2;1');\nFILE_NAME('part','2026-12-30T00:00:00',(''),(''),'','','');\nFILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));\nENDSEC;\nDATA;\n${L.map((s, i) => `#${i + 1}=${s};`).join("\n")}\nENDSEC;\nEND-ISO-10303-21;\n`;
}
/** A block from corner to corner; with `top` its upper face is that much shorter along X (a wedge's back), so a turned one is lower than its box. */
const block = (a, b, top = b[0]) => stepOf([[a[0], a[1], a[2]], [b[0], a[1], a[2]], [b[0], b[1], a[2]], [a[0], b[1], a[2]], [a[0], a[1], b[2]], [top, a[1], b[2]], [top, b[1], b[2]], [a[0], b[1], b[2]]],
  [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]]);

// ---------------------------------------------------------------- where a height comes from

test("a height someone gave the part: the Height field with its unit, else the footprint's own height", () => {
  const h = (o) => H.statedHeight([...board(part("U1", o)).items.values()].find((i) => i.kind === "footprint"));
  for (const [text, mm] of [["1.75", 1.75], ["5,2 mm", 5.2], ["11.6", 11.6], ["2.5mm", 2.5], ["0.2 in", 5.08], ["100 mil", 2.54], ["1.2cm", 12], [".8", 0.8], ["3.2 max", 3.2]]) assert.ok(Math.abs(h({ height: text }) - mm) < 1e-9, `${text}: ${h({ height: text })}`);
  for (const text of ["tall", "0", "-3", "~"]) assert.equal(h({ height: text }), null, text);
  assert.equal(h({}), null);
  assert.equal(h({ extra: "(height 4.25)" }), 4.25);
  assert.equal(h({ extra: "(height 4.25)", height: "3" }), 3, "the field first");
});

test("scale, turn and offset give the height the 3D view draws, for any turn and on either side", () => {
  let seed = 7; const rnd = (a, b) => { seed = (seed * 16807) % 2147483647; return a + (b - a) * (seed / 2147483647); };
  for (let k = 0; k < 200; k++) {
    const pos = Float32Array.from({ length: 90 }, () => rnd(-4, 4)), straight = k % 2 === 0;
    const turn = () => (straight ? 90 * Math.round(rnd(-4, 4)) : rnd(-360, 360));
    const ref = { url: "x", source: "kicad", name: "x", offset: [rnd(-2, 2), rnd(-2, 2), rnd(-2, 2)], scale: [rnd(0.2, 3), rnd(0.2, 3), k % 5 ? rnd(0.2, 3) : -1], rotate: [turn(), turn(), turn()] };
    const back = k % 3 === 0; let top = -Infinity;
    M.placeMesh({ pos, nrm: new Float32Array(90), col: new Float32Array(90), idx: new Uint32Array(0) }, ref, { x: 5, y: 6, z: 0, rot: rnd(0, 360), back }, (x, y, z) => { top = Math.max(top, back ? -z : z); });
    const box = H.boxOfPoints(pos, H.upOf(ref));
    assert.ok(Math.abs(H.modelTop(ref, box) - top) < 1e-5, `${k}: ${H.modelTop(ref, box)} ${top}`);
    assert.equal(H.oddTurn(H.upOf(ref)), !straight);
    if (straight) assert.ok(Math.abs(H.modelTop(ref, { min: box.min, max: box.max }) - top) < 1e-5, "a straight turn needs the box alone");
    else assert.ok(H.modelTop(ref, { min: box.min, max: box.max }) >= top - 1e-6, "the box of a turned model is never lower than the model");
  }
});

test("the highest shown model counts, hidden ones and models that cannot be had do not", async () => {
  const doc = board(
    part("A", { models: [model(kicad("low")), model(kicad("high"), { offset: [0, 0, 0.5] }), model(kicad("tower"), { hide: true })] }),
    part("B", { back: true, rot: 30, models: [model(kicad("high"))] }), part("C", { models: [model(kicad("none"))] }), part("D", { models: [model(kicad("none")), model(kicad("low"))] }),
    part("E", { height: "9", models: [model(kicad("low"))] }), part("F", { models: [model(kicad("tower"), { hide: true })] }), part("G", { models: [model(kicad("high"), { scale: [1, 1, 0.5], offset: [0, 0, -0.123] })] }),
    part("X", { models: ['(model (type extruded) (uuid "e") (hide no) (overall_height 6.5) (body_pcb_gap 0.5) (layer auto) (material plastic) (color unspecified) (offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))'] }),
    part("Y", { models: ['(model (type extruded) (uuid "e2") (hide yes) (overall_height 6.5) (body_pcb_gap 0.5) (layer auto) (material plastic) (color unspecified) (offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))'] }),
    part("H1", { lib: "MountingHole:MountingHole_3.2mm" }), part("TP1", { lib: "TestPoint:TestPoint_Pad_D1.0mm" }), part("Z", { models: [model(kicad("below"))] }), part("N", { lib: "Test:low" }));
  const asked = []; const tall = { low: 1, high: 2.346, tower: 30, below: -1 };
  const heights = await H.realHeights(doc, async (ref) => { const name = ref.name.split("/")[1]; asked.push(name); if (!(name in tall)) throw new Error("no such model"); return { min: [-1, -1, -2], max: [1, 1, tall[name]] }; });
  assert.deepEqual(Object.fromEntries(heights), { A: 2.85, B: 2.35, D: 1, G: 1.05, X: 6.5, N: 1 });
  assert.deepEqual(asked.sort(), ["below", "high", "high", "low", "none"], "each model once per scale and turn; not for a part with a Height field, a mounting hole or a bare pad");
});

test("models that are slow do not hold up the exchange: what is known at the limit, the rest as estimates", async () => {
  const doc = board(part("A", { models: [model(kicad("quick"))] }), part("B", { models: [model(kicad("slow"))] }), part("C", { models: [model(kicad("quick")), model(kicad("slow"))] }));
  let late; const t0 = Date.now(), heights = await H.realHeights(doc, (ref) => (/slow/.test(ref.name) ? new Promise((ok) => { late = () => ok({ min: [0, 0, 0], max: [1, 1, 9] }); }) : Promise.resolve({ min: [0, 0, 0], max: [1, 1, 2] })), { limitMs: 60 });
  assert.ok(Date.now() - t0 < 1000); assert.deepEqual(Object.fromEntries(heights), { A: 2 }, "a part with one of two models still missing is not known");
  late(); await new Promise((ok) => setTimeout(ok, 5)); assert.equal(heights.size, 1, "a model that comes later does not change the answer");
  const items = X.idxItems(doc, { heights }).filter((i) => i.kind === "component");
  assert.deepEqual(items.map((i) => [i.name, i.height, !!i.heightGuess, i.heightFrom]), [["A", 2, false, "model"], ["B", 1.5, true, undefined], ["C", 1.5, true, undefined]]);
});

test("which replacement models are of the same package", () => {
  assert.ok(H.samePackage("", "L/A", "")); assert.ok(H.samePackage("same", "L/A", "Other/A"));
  assert.ok(H.samePackage("base", "Package_SO/SOIC-8-1EP_3.9x4.9mm_ThermalVias", "Package_SO/SOIC-8-1EP_3.9x4.9mm"));
  assert.ok(!H.samePackage("base", "LED_THT/LED_D5.0mm_Horizontal_Own", "LED_THT/LED_D5.0mm"), "upright is not lying");
  for (const how of ["variant", "similar", "generated"]) assert.ok(!H.samePackage(how, "L/A_B_C", "L/A_B_D"), how);
});

// ---------------------------------------------------------------- the headless host: STEP files, read and kept

test("the host reads STEP files with OpenCascade, once each, and keeps the box", { timeout: 60000 }, async () => {
  process.env.KC_PYODIDE_DIR = path.join(__dirname, "..", "..", "node_modules", "occt-import-js", "dist");
  process.env.TMPDIR = fs.mkdtempSync(path.join(os.tmpdir(), "heights-"));
  const lib = { block: block([-2, -1.5, 0], [2, 1.5, 1.2]), pins: block([-2, -1, -3], [2, 1, 8.54]), wedge: block([0, -1, 0], [4, 1, 3], 0.001), broken: "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n" };
  let own = block([0, 0, 0], [1, 1, 4]); const calls = [], real = globalThis.fetch;
  globalThis.KiCadProjectModel = (stem) => (stem === "models/own" ? "/api/docs/own-1/content" : null);
  globalThis.fetch = async (url) => {
    calls.push(url); const send = (text, headers = {}) => new Response(text, { headers });
    if (url === "/api/docs/own-1/content") return send(own);
    if (url.startsWith("blob:")) return real(url);
    if (url.startsWith("/api/parts/model.step")) return /placed=1/.test(url) ? send(lib.block, { "x-model-offset": "0,0,0.7", "x-model-rotate": "90,0,0" }) : send(lib.block);
    const q = new URL(url, "http://x").searchParams, name = q.get("name"); assert.equal(q.get("generate"), "0", "no model is drawn for this");
    if (name === "gone") return new Response("", { status: 404 }); if (name === "error") return new Response("", { status: 502 });
    if (name === "other_make") return send(lib.pins, { "x-model-match": "similar", "x-model-replacement": "Test/other" });
    if (name === "block_HandSolder") return send(lib.block, { "x-model-match": "base", "x-model-replacement": "Test/block" });
    return send(lib[name]);
  };
  try {
    const doc = board(part("R1", { models: [model(kicad("block"))] }), part("R2", { back: true, models: [model(kicad("block"), { rotate: [90, 0, 0] })] }), part("J1", { models: [model(kicad("pins"), { offset: [0, 0, 0.1] })] }),
      part("W1", { models: [model(kicad("wedge"), { rotate: [0, 45, 0] })] }), part("W2", { models: [model(kicad("wedge"), { rotate: [0, -45, 0] })] }), part("Q1", { models: [model(kicad("other_make"))] }), part("Q2", { models: [model(kicad("gone"))] }), part("Q3", { models: [model(kicad("error"))] }), part("Q4", { models: [model(kicad("broken"))] }),
      part("P1", { models: [model("${KIPRJMOD}/models/own.step")] }), part("S1", { models: [model(kicad("block_HandSolder"))] }), part("L1", { extra: '(property "LCSC" "C1234" (at 0 0) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))))', models: [model("${EASYEDA2KICAD}/easyeda2kicad.3dshapes/x.wrl")] }));
    const B = host(), heights = Object.fromEntries(await B.boardHeights(doc, 30000));
    // the wedge (4 mm long, 3 mm high at its thick end, nothing at the other) turned by 45 degrees about Y stands 4/sqrt2
    // or 3/sqrt2 high; the corner of its box would be at 7/sqrt2
    const s = Math.SQRT1_2, r2 = (v) => Math.round(v * 100) / 100;
    assert.deepEqual(heights, { R1: 1.2, R2: 1.5, J1: 8.64, W1: heights.W1, W2: heights.W2, P1: 4, S1: 1.2, L1: 2.2 });
    assert.deepEqual([heights.W1, heights.W2].sort(), [r2(3 * s), r2(4 * s)]);
    assert.equal(calls.filter((u) => /name=block&/.test(u)).length, 1, "two turns of one model: fetched once");
    // the next call: only what can change or failed is asked for again, and nothing is read again
    process.env.KC_PYODIDE_DIR = "/nowhere"; calls.length = 0; own = block([0, 0, 0], [1, 1, 4]);
    assert.deepEqual(Object.fromEntries(await B.boardHeights(doc, 30000)), heights);
    assert.deepEqual(calls.map((u) => (/name=(\w+)/.exec(u) || [, u])[1]).sort(), ["/api/docs/own-1/content", "error"]);
    // another person's host on this server: the boxes are there already (OpenCascade is out of reach here)
    calls.length = 0; assert.deepEqual(Object.fromEntries(await host().boardHeights(doc, 30000)), heights);
    // the project's model is replaced by another: its height follows
    process.env.KC_PYODIDE_DIR = path.join(__dirname, "..", "..", "node_modules", "occt-import-js", "dist"); own = block([0, 0, 0], [1, 1, 5.5]);
    assert.equal((await B.boardHeights(doc, 30000)).get("P1"), 5.5);
    assert.equal(B.modelsLate(), 0);
    // a time limit that is over at once: the answer says that models are still being read, the next one has them
    own = block([0, 0, 0], [1, 1, 6.5]); assert.equal((await B.boardHeights(doc, 0)).get("P1"), undefined); assert.ok(B.modelsLate() > 0);
    assert.equal((await B.boardHeights(doc, 30000)).get("P1"), 6.5); assert.equal(B.modelsLate(), 0);
  } finally { globalThis.fetch = real; delete globalThis.KiCadProjectModel; fs.rmSync(process.env.TMPDIR, { recursive: true, force: true }); delete process.env.TMPDIR; }
});

// ---------------------------------------------------------------- the exchange: an estimate becomes a real height

const SOIC = "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm", soic = (o = {}) => board(part("U1", { lib: SOIC, ...o }));
const u1 = (list) => list.find((i) => i.name === "U1"), real = new Map([["U1", 1.75]]), none = new Map();
const baselineOf = (doc, heights) => X.baselineExport(doc, X.exchangeState(null), { heights }).state;
const saved = (state) => X.exchangeState(JSON.stringify({ junction: { mcad_exchange: state } }));   // as the project file keeps it
const moved = (it, more = {}) => X.readIdx(X.writeIdx({ kind: "changes", items: [], changes: [{ item: { ...it, x: it.x + 5, ...more }, was: it }] }));
const heightField = (r) => /"?Height"?/.test(JSON.stringify(r.changes));

test("a baseline sent with estimates: the real height is not a change, the baseline simply takes it", () => {
  const doc = soic(), state = saved(baselineOf(doc, none)); assert.equal(u1(state.baseline.items).height, 1.8); assert.ok(u1(state.baseline.items).heightGuess);
  assert.equal(X.changesExport(doc, state, { heights: real }), null, "nothing to propose");
  const got = X.agreedBaseline(state, { now: X.idxItems(doc, { heights: real }) }), it = u1(X.readIdx(got.xml).items);
  assert.equal(it.height, 1.75); assert.equal(it.heightGuess, undefined, "an add-in that pulls gets the real height, unmarked");
  assert.equal(u1(X.readIdx(X.agreedBaseline(state).xml).items).height, 1.8, "without the board, as it was agreed");
  // something else changes: that alone is listed, and the baseline that is saved with it has the real height
  const doc2 = soic(); doc2.items.get("U1").node.find((c) => c[0] === "at")[1] = 12; const r = X.changesExport(doc2, state, { heights: real });
  assert.deepEqual(r.diff.changed.map((c) => c.what), [["moved from (10, 10) to (12, 10) mm"]]);
  assert.equal(u1(X.readIdx(r.xml).items).height, 1.75); assert.equal(u1(saved(r.state).baseline.items).height, 1.75); assert.equal(u1(saved(r.state).baseline.items).heightWas, 1.8);
});

test("nothing stands on bare pads: a test point, a solder jumper, a logo", () => {
  const doc = board(part("TP1", { lib: "TestPoint:TestPoint_Pad_D1.0mm" }), part("JP1", { lib: "Jumper:SolderJumper-2_P1.3mm_Open" }), part("LOGO1", { lib: "Own:Logo", extra: "(attr board_only exclude_from_pos_files exclude_from_bom)" }), part("M1", { lib: "Own:Module", extra: "(attr exclude_from_pos_files exclude_from_bom)", models: [model(kicad("gone"))] }));
  assert.deepEqual(X.idxItems(doc).filter((i) => i.kind === "component").map((i) => [i.name, i.height, i.heightGuess]), [["TP1", 0, true], ["JP1", 0, true], ["LOGO1", 0, true], ["M1", 1.5, true]]);
});

test("a height someone types, or another model, is a change as before", () => {
  const state = saved(baselineOf(soic(), none));
  assert.deepEqual(X.changesExport(soic({ height: "2.6" }), state, { heights: none }).diff.changed.map((c) => c.what), [["height 1.8 → 2.6 mm"]]);
  const agreed = saved(baselineOf(soic(), real));
  assert.deepEqual(X.changesExport(soic(), agreed, { heights: new Map([["U1", 2.35]]) }).diff.changed.map((c) => c.what), [["height 1.75 → 2.35 mm"]]);
});

test("a day the models cannot be read: the agreed heights stay", () => {
  const doc = soic(), state = saved(baselineOf(doc, real));
  assert.equal(X.changesExport(doc, state, { heights: none }), null);
  const doc2 = soic(); doc2.items.get("U1").node.find((c) => c[0] === "at")[1] = 12;
  const sent = u1(X.readIdx(X.changesExport(doc2, state, { heights: none }).xml).items); assert.equal(sent.height, 1.75); assert.equal(sent.heightGuess, undefined);
  assert.equal(u1(X.baselineExport(doc, state, { heights: none }).items).height, 1.75, "a new baseline too");
});

test("an MCAD proposal that only repeats a height does not propose it, and writes no Height field", () => {
  const doc = soic(), first = saved(baselineOf(doc, none)), sent = u1(X.readIdx(X.agreedBaseline(first).xml).items);
  const flat = moved(sent); Object.assign(flat.changes[0].item, { height: undefined, heightGuess: undefined });   // a file that gives the part no body
  const cases = [["the estimate, marked", moved(sent), first.baseline.items, real], ["the estimate, its mark lost", moved({ ...sent, heightGuess: undefined }), first.baseline.items, real],
    ["the estimate, after the baseline took the real height", moved({ ...sent, heightGuess: undefined }), X.takeHeights(first.baseline.items, X.idxItems(doc, { heights: real })), real],
    ["the real height, on a day the models cannot be read", moved(u1(X.idxItems(doc, { heights: real }))), saved(baselineOf(doc, real)).baseline.items, none],
    ["no height at all", flat, first.baseline.items, real]];
  for (const [what, f, base, heights] of cases) {
    const ps = X.proposalsFor(doc, f, base, { heights }); assert.equal(ps.length, 1, what); assert.equal(ps[0].text, "Component U1 moved from (10, 10) to (15, 10) mm", what);
    assert.ok(!heightField(X.applyProposals(doc, ps)), what);
  }
  const p = X.proposalsFor(doc, moved(sent, { height: 2.2, heightGuess: undefined }), first.baseline.items, { heights: real });
  assert.match(p[0].text, /height 1\.75 → 2\.2 mm/); assert.ok(heightField(X.applyProposals(doc, p)), "a height the MCAD side sets is taken");
  const full = { ...X.readIdx(X.agreedBaseline(first).xml) }; assert.deepEqual(X.proposalsFor(doc, full, first.baseline.items, { heights: real }), [], "the whole board sent back: nothing new");
});

test("after a proposal is taken, the baseline has the board's real heights", () => {
  const doc = soic(), state = saved(baselineOf(doc, none)), ps = X.proposalsFor(doc, moved(u1(state.baseline.items)), state.baseline.items, { heights: real });
  const r = X.applyProposals(doc, ps); for (const c of r.changes) K.applyChange(doc, c, 1e6);
  const next = saved(X.afterProposal(doc, state, ps.map((p) => ({ p, accepted: true })), { heights: real })), it = u1(next.baseline.items);
  assert.deepEqual([it.x, it.height, it.heightGuess], [15, 1.75, undefined]);
  assert.equal(X.changesExport(doc, next, { heights: real }), null, "both sides agree");
});
