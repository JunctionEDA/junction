// multiboard.test.js — multi-board systems and harnesses (web/domains/pcb/system): the board facts, the system nets
// and checks across boards, mating two boards by their connectors, collisions, the harness checks, cut list, BOM and
// drawings, and the edits the editors and the MCP tools share.  Run: node server/static/tests/multiboard.test.js
"use strict";
const path = require("path"), assert = require("assert/strict");
require(path.join(__dirname, "..", "kicad-canvas.js"));
const K = globalThis.KiCadCanvas;
const { webPath } = require("./web-path");
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
const load = (...rel) => { const b = esbuild.buildSync({ entryPoints: [webPath(...rel)], bundle: true, format: "cjs", write: false, logLevel: "silent", platform: "node" }); const m = { exports: {} }; new Function("module", "exports", "require", b.outputFiles[0].text)(m, m.exports, require); return m.exports; };
const F = load("domains", "pcb", "system", "format.ts");
const B = load("domains", "pcb", "system", "boards.ts");
const C = load("domains", "pcb", "system", "check.ts");
const S = load("domains", "pcb", "system", "space.ts");
const H = load("domains", "pcb", "system", "harness.ts");
const O = load("domains", "pcb", "system", "ops.ts");
const G = load("domains", "pcb", "system", "diagram.ts");
const HD = load("domains", "pcb", "fab", "harness-drawing.ts");
const D = load("shared", "itemdoc", "itemdoc.ts");

let passed = 0, failed = 0; const pending = [];
function test(name, fn) { pending.push(Promise.resolve().then(fn).then(() => { passed++; console.log("  ok  ", name); }, (e) => { failed++; console.error("FAIL", name + ":", (e.stack || String(e)).split("\n").slice(0, 6).join("\n    ")); })); }

// a board with a 2x4 header J1 (pins carry nets), a part, an outline
const pad = (n, x, y, net, side = "F") => `(pad "${n}" thru_hole circle (at ${x} ${y}) (size 1.7 1.7) (drill 1) (layers "*.Cu" "*.Mask")${net ? ` (net "${net}")` : ""} (uuid "p${n}-${x}-${y}-${Math.random()}"))`;
function header(ref, at, nets, side = "F.Cu", lib = "Connector_PinHeader_2.54mm:PinHeader_2x04_P2.54mm_Vertical") {
  let pads = ""; for (let i = 0; i < nets.length; i++) pads += pad(String(i + 1), (i % 2) * 2.54, Math.floor(i / 2) * 2.54, nets[i]);
  return `(footprint "${lib}" (layer "${side}") (uuid "f-${ref}") (at ${at})
  (property "Reference" "${ref}" (at 0 -3) (layer "F.SilkS") (uuid "r-${ref}") (effects (font (size 1 1) (thickness 0.15))))
  (property "Value" "Conn" (at 0 3) (layer "F.Fab") (uuid "v-${ref}") (effects (font (size 1 1) (thickness 0.15))))
  (fp_rect (start -1.3 -1.3) (end 3.84 8.92) (stroke (width 0.05) (type default)) (fill no) (layer "${side === "B.Cu" ? "B" : "F"}.CrtYd") (uuid "cy-${ref}"))
  ${pads})`;
}
const board = (name, w, h, body) => `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6)) (paper "A4") (title_block (title "${name}"))
 (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (31 "F.CrtYd" user "F.Courtyard") (29 "B.CrtYd" user "B.Courtyard") (35 "F.Fab" user) (5 "F.SilkS" user "F.Silkscreen"))
 (gr_rect (start 0 0) (end ${w} ${h}) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "edge-${name}"))
 ${body})`;
const MAIN = board("Main", 60, 40, header("J1", "20 15", ["+3V3", "GND", "SDA", "SCL", "INT", "", "+5V", "GND"]) + header("J2", "50 15", ["+5V", "GND", "TX", "RX"], "F.Cu", "Connector_JST:JST_PH_B4B-PH-K_1x04_P2.00mm_Vertical"));
const SENSOR = board("Sensor", 30, 30, header("J1", "10 10", ["+3V3", "GND", "I2C_SDA", "SCL", "", "IRQ", "+3V3", "GND"], "B.Cu"));
const DISPLAY = board("Display", 40, 25, header("J5", "10 10", ["+5V", "GND", "RX", "TX"], "F.Cu", "Connector_JST:JST_PH_B4B-PH-K_1x04_P2.00mm_Vertical"));
const facts = new Map([["d-main", B.systemBoard(K.parseDoc(MAIN, "kicad_pcb"))], ["d-sensor", B.systemBoard(K.parseDoc(SENSOR, "kicad_pcb"))], ["d-disp", B.systemBoard(K.parseDoc(DISPLAY, "kicad_pcb"))]]);
const docs = [{ docId: "d-main", path: "main/main.kicad_pcb", docType: "kicad_pcb" }, { docId: "d-sensor", path: "sensor/sensor.kicad_pcb", docType: "kicad_pcb" }, { docId: "d-disp", path: "display/display.kicad_pcb", docType: "kicad_pcb" }, { docId: "d-h", path: "Cable.jhar", docType: "harness" }];
const env = { docs, boards: facts };

test("board facts: outline, connectors, pins and their nets", () => {
  const m = facts.get("d-main");
  assert.deepEqual(m.box.map(Math.round), [0, 0, 60, 40]);
  assert.equal(m.thickness, 1.6);
  const j1 = B.partOf(m, "J1"); assert.ok(j1.connector); assert.equal(j1.pins.length, 8);
  assert.equal(j1.pins[2].net, "SDA"); assert.equal(j1.pins[5].net, "");
  assert.ok(Math.abs(j1.pins[1].x - 22.54) < 1e-6 && Math.abs(j1.pins[1].y - 15) < 1e-6, "pin 2 is beside pin 1");
  assert.equal(facts.get("d-sensor").parts[0].side, "back");
});

test("the documents start as their kinds", () => {
  assert.equal(D.parseItemDoc(F.newSystemText("S"), "system").items.get("system").name, "S");
  assert.equal(D.parseItemDoc(F.newHarnessText(), "harness").items.get("harness").allowance, 10);
  assert.equal(F.matePin({ mapping: "reverse" }, "1", 8), "8");
  assert.equal(F.matePin({ mapping: "swap_rows" }, "3", 8), "4");
  assert.equal(F.matePin({ mapping: "custom", pins: [["1", "5"]] }, "1", 8), "5");
});

let sys = D.parseItemDoc(F.newSystemText("Product"), "system");
const commit = (r) => { D.applyChanges(sys, r.changes); return r; };

test("edits: boards placed side by side, a stacking link mated, a harness added", () => {
  commit(O.systemEdits(sys, [{ op: "add_board", board: "main" }, { op: "add_board", board: "sensor/sensor.kicad_pcb", name: "Sensor" }, { op: "add_board", board: "display" }], env));
  const bs = F.boardsOf(sys); assert.equal(bs.length, 3); assert.ok(bs[1].x > bs[0].x, "the second board is beside the first");
  const r = commit(O.systemEdits(sys, [{ op: "connect", a: "main.J1", b: { board: "Sensor", ref: "J1" }, mate: true, gap: 8.5 }], env));
  assert.equal(r.made[0].op, "connect");
  const s = F.boardsOf(sys).find((b) => b.name === "Sensor");
  // the sensor's J1 is on its back, facing down onto main's J1 on its front: not flipped, 8.5 mm above main's front
  assert.equal(s.flip, false); assert.ok(Math.abs(s.z - (1.6 + 8.5)) < 1e-6, `z ${s.z}`);
  const l = F.linksOf(sys)[0];
  const fit = S.linkFit(l, F.boardsOf(sys)[0], facts.get("d-main"), B.partOf(facts.get("d-main"), "J1"), s, facts.get("d-sensor"), B.partOf(facts.get("d-sensor"), "J1"));
  assert.ok(fit.offset < 1e-3 && fit.facing, JSON.stringify(fit));
  assert.throws(() => O.systemEdits(sys, [{ op: "connect", a: "main.J9", b: "nope.J1" }], env), /no board/);
});

test("mating turns a board round for a reversed mapping", () => {
  const t = D.parseItemDoc(F.newSystemText(), "system");
  let r = O.systemEdits(t, [{ op: "add_board", board: "main" }, { op: "add_board", board: "sensor" }, { op: "connect", a: "main.J1", b: "sensor.J1", mapping: "reverse", mate: true }], env);
  D.applyChanges(t, r.changes);
  const [a, b] = F.boardsOf(t); const l = F.linksOf(t)[0];
  const fit = S.linkFit(l, a, facts.get("d-main"), B.partOf(facts.get("d-main"), "J1"), b, facts.get("d-sensor"), B.partOf(facts.get("d-sensor"), "J1"));
  assert.ok(fit.offset < 1e-3, `offset ${fit.offset}`);
  assert.equal(Math.abs(b.rot), 180, `rot ${b.rot}`);
  // a mapping no turn can make (rows swapped on connectors that face each other) stays off, and the check says so
  D.applyChanges(t, O.systemEdits(t, [{ op: "set_link", link: l.name, mapping: "swap_rows" }, { op: "mate", link: l.name }], env).changes);
  const rep = C.analyseSystem(t, { boards: facts, harnesses: new Map() });
  assert.ok(rep.messages.some((m) => m.code === "not_mated"), rep.messages.map((m) => m.code).join(","));
});

let har = D.parseItemDoc(F.newHarnessText("Display cable"), "harness");
test("harness edits: connectors from the boards they plug into, wires for every pin, a cable", () => {
  const r = O.harnessEdits(har, [
    { op: "add_connector", mates: { board: "main", ref: "J2" }, mpn: "PHR-4", manufacturer: "JST", terminal: { mpn: "SPH-002T-P0.5S" } },
    { op: "add_connector", mates: { board: "display", ref: "J5" }, mpn: "PHR-4", manufacturer: "JST", terminal: { mpn: "SPH-002T-P0.5S" } },
    { op: "add_cable", cores: 4, mpn: "UL2464-4C-26", length: 280 },
    { op: "wire_all", from: "X1", to: "X2", gauge: 26, length: 300, color: "BK", cable: "C1" },
    { op: "update", item: "W1", set: { color: "RD" } },
  ], env);
  D.applyChanges(har, r.changes);
  const cs = F.connectorsOf(har); assert.equal(cs.length, 2); assert.equal(cs[0].pins, 4); assert.deepEqual(cs[0].pinNames, ["+5V", "GND", "TX", "RX"]);
  const ws = F.wiresOf(har); assert.equal(ws.length, 4); assert.equal(ws[0].color, "RD"); assert.equal(ws[2].signal, "TX");
  assert.ok(ws.every((w) => w.cable === F.cablesOf(har)[0].id));
});

test("system nets and checks across boards, through the link and the harness", () => {
  commit(O.systemEdits(sys, [{ op: "add_harness", harness: "Cable.jhar" }], env));
  const rep = C.analyseSystem(sys, { boards: facts, harnesses: new Map([["d-h", har]]) });
  const codes = rep.messages.map((m) => m.code);
  const sda = rep.nets.find((n) => n.members.some((m) => m.net === "SDA"));
  assert.ok(sda.members.some((m) => m.net === "I2C_SDA"), "SDA meets I2C_SDA");
  assert.ok(codes.includes("net_mismatch"), "SDA vs I2C_SDA is a mismatch");
  // main J1.7 is +5V, sensor J1.7 is +3V3: two supplies joined
  assert.ok(rep.messages.some((m) => m.code === "power_short" && /\+5V/.test(m.text) && /\+3V3/.test(m.text)), codes.join(","));
  assert.ok(codes.includes("one_sided"), "INT meets an unconnected pin");
  // TX of main meets TX of the display through the straight harness: the display's own TX is on pin 4, so a mismatch
  assert.ok(rep.messages.some((m) => m.code === "harness_signal"), codes.join(","));
  const rx = rep.nets.find((n) => n.members.some((m) => m.net === "RX" && m.boardName === "main"));
  assert.ok(rx.members.some((m) => m.net === "TX" && m.boardName === "display"), "main RX meets display TX through the harness");
  assert.ok(rx.wires.length >= 1);
  assert.ok(!codes.includes("collision"), "mated boards do not collide");
  assert.ok(!codes.includes("not_mated"));
  assert.ok(C.systemNetlistCsv(rep).startsWith("System net,Board,Board net,Boards\n"));
  // a waiver keeps the message but stops it counting
  const k = rep.messages.find((m) => m.code === "net_mismatch").key;
  const before = rep.warnings;
  commit(O.systemEdits(sys, [{ op: "waive", key: k, note: "renamed on purpose" }], env));
  const rep2 = C.analyseSystem(sys, { boards: facts, harnesses: new Map([["d-h", har]]) });
  assert.equal(rep2.warnings, before - 1); assert.ok(rep2.messages.some((m) => m.key === k && m.waived));
});

test("collisions: a board moved into another is found, the mated pair is not", () => {
  const t = D.parseItemDoc(D.serializeItemDoc(sys), "system");
  const s = F.boardsOf(t).find((b) => b.name === "Sensor");
  D.applyChanges(t, O.systemEdits(t, [{ op: "place", board: "Sensor", z: 0.5 }], env).changes);
  const rep = C.analyseSystem(t, { boards: facts, harnesses: new Map([["d-h", har]]) });
  assert.ok(rep.messages.some((m) => m.code === "collision"), rep.messages.map((m) => m.code).join(","));
  assert.ok(rep.messages.some((m) => m.code === "not_mated"));
  void s;
});

test("harness checks, cut list, BOM and CSV", () => {
  const msgs = H.checkHarness(har, { boards: facts });
  assert.ok(!msgs.some((m) => m.severity === "error"), JSON.stringify(msgs));
  assert.ok(msgs.some((m) => m.code === "cable_short") === false, "wires are longer than the cable");
  const t = D.parseItemDoc(D.serializeItemDoc(har), "harness");
  D.applyChanges(t, O.harnessEdits(t, [{ op: "add_wire", from: "X1.1", to: "X2.1" }, { op: "add_cable", name: "C9", cores: 1, wires: ["W1", "W2"] }], env).changes);
  const m2 = H.checkHarness(t).map((m) => m.code);
  for (const c of ["pin_shared", "wire_spec", "cable_cores"]) assert.ok(m2.includes(c), c + " in " + m2.join(","));
  const rows = H.wireTable(har); assert.equal(rows.length, 4); assert.equal(rows[0].from, "X1.1"); assert.equal(rows[0].cut, 310); assert.equal(rows[0].gauge, "26 AWG");
  const bom = H.harnessBom(har);
  const kinds = bom.map((l) => l.kind); assert.deepEqual(kinds, ["connector", "terminal", "cable"]);
  assert.equal(bom[0].qty, 2); assert.equal(bom[1].qty, 8); assert.equal(bom[2].qty, 280);
  assert.ok(H.harnessBomCsv(har).split("\n")[1].startsWith("1,2,pcs,PHR-4"));
  assert.ok(H.wireTableCsv(har).includes("X1.1,X2.1"));
});

test("the wiring diagram: boxes, pin rows, wires square between them, picking", () => {
  const g = G.wiringDiagram(har);
  assert.equal(g.connectors.length, 2); assert.equal(g.wires.length, 4); assert.equal(g.cables.length, 1);
  const w = g.wires[0]; assert.ok(w.pts.length >= 2);
  const c1 = g.connectors[0]; const hit = G.pickDiagram(g, har, [c1.box[0] + 2, c1.rows[2].y]);
  assert.deepEqual(hit, { kind: "pin", id: c1.id, pin: "3" });
  const [p, q] = [w.pts[w.pts.length > 2 ? 1 : 0], w.pts[w.pts.length > 2 ? 2 : 1]];
  assert.equal(G.pickDiagram(g, har, [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2 + 0.01]).kind, "wire");
});

test("the harness drawing: diagram, layout and cut list, BOM sheets", () => {
  const r = HD.renderHarness(har, { projectName: "demo" });
  assert.deepEqual(r.sheets.map((s) => s.id), ["diagram", "layout", "bom"]);
  for (const p of r.pages) assert.ok(p.items.length > 20, p.name);
  assert.equal(r.problems.length, 0);
  const one = HD.renderHarness(har, { sheet: "bom", noFrame: true });
  assert.equal(one.pages[0].items.length, 0); assert.ok(one.pages[2].items.length > 0);
});

Promise.all(pending).then(() => { console.log(`multiboard: ${passed} passed, ${failed} failed`); if (failed) process.exit(1); });
