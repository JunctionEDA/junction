// node server/static/tests/enclosure.test.js — Tools > Enclosure from Board.
//
// The plan is the shared C++ core's (pcbnew/analysis/enclosure.cpp, engine analysis kind "enclosure"), run here on
// the wasm engine the way the web editor and the MCP host run it; the solids are its recipe built by the part
// studio's kernel (mechanical/features/board-enclosure.ts), as the web editor's downloads and the MCP host build them.
//   1. a board with four M3 mounting holes, a USB connector over the right edge, a tall capacitor on the front and a
//      part on the back: the plan has a standoff and an M3 screw per hole, the room above from the capacitor, the
//      standoffs from the back part, and one opening, on the right, for the connector;
//   2. leaving the connector's opening out (skip) closes the wall, and the walls follow the options;
//   3. the recipe builds two solids, Base and Lid; the opening takes material out of both; STEP names both parts.
// The engine half is skipped (exit 0) when the engine is not built: static/dist/pyodide/junction-engine.{js,wasm}.
"use strict";
const path = require("node:path"), assert = require("node:assert/strict"), fs = require("node:fs");
process.env.JX_ENGINE_DIR = process.env.JX_ENGINE_DIR || path.join(__dirname, "..", "dist", "pyodide");
const ENG = require(path.join(__dirname, "..", "..", "..", "tools", "wasm-engine", "compare", "engine.cjs"));
const { load, server } = require("./cad-load");

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
let id = 100;
const hole = (ref, x, y) => `
  (footprint "MountingHole:MountingHole_3.2mm_M3" (layer "F.Cu") (uuid "${uuid(id++)}") (at ${x} ${y})
    (property "Reference" "${ref}" (at 0 -4 0) (layer "F.SilkS") (uuid "${uuid(id++)}") (effects (font (size 1 1) (thickness 0.15))))
    (property "Value" "MountingHole" (at 0 4 0) (layer "F.Fab") (uuid "${uuid(id++)}") (effects (font (size 1 1) (thickness 0.15))))
    (attr exclude_from_pos_files exclude_from_bom)
    (fp_circle (center 0 0) (end 3.45 0) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd") (uuid "${uuid(id++)}"))
    (pad "" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2) (layers "*.Cu" "*.Mask") (uuid "${uuid(id++)}")))`;
const part = (ref, lib, layer, x, y, w, h, height) => `
  (footprint "${lib}" (layer "${layer}") (uuid "${uuid(id++)}") (at ${x} ${y})
    (property "Reference" "${ref}" (at 0 -3 0) (layer "${layer[0]}.SilkS") (uuid "${uuid(id++)}") (effects (font (size 1 1) (thickness 0.15))))
    (property "Value" "x" (at 0 3 0) (layer "${layer[0]}.Fab") (uuid "${uuid(id++)}") (effects (font (size 1 1) (thickness 0.15))))
    (property "Height" "${height} mm" (at 0 0 0) (layer "${layer[0]}.Fab") (hide yes) (uuid "${uuid(id++)}") (effects (font (size 1 1) (thickness 0.15))))
    (attr smd)
    (fp_rect (start ${-w / 2} ${-h / 2}) (end ${w / 2} ${h / 2}) (stroke (width 0.05) (type solid)) (fill no) (layer "${layer[0]}.CrtYd") (uuid "${uuid(id++)}"))
    (pad "1" smd rect (at ${-w / 4} 0) (size 0.6 0.6) (layers "${layer}" "${layer[0]}.Mask") (uuid "${uuid(id++)}"))
    (pad "2" smd rect (at ${w / 4} 0) (size 0.6 0.6) (layers "${layer}" "${layer[0]}.Mask") (uuid "${uuid(id++)}")))`;
const BOARD = `(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "9.0")
  (general (thickness 1.6))
  (paper "A4")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user "F.Silkscreen") (7 "B.SilkS" user "B.Silkscreen") (1 "F.Mask" user) (3 "B.Mask" user) (25 "Edge.Cuts" user) (35 "F.Fab" user) (37 "B.Fab" user) (31 "F.CrtYd" user "F.Courtyard") (33 "B.CrtYd" user "B.Courtyard"))
  (setup (pad_to_mask_clearance 0))
  (net 0 "")
  (gr_rect (start 0 0) (end 50 30) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "${uuid(1)}"))
  ${hole("H1", 3.5, 3.5)}${hole("H2", 46.5, 3.5)}${hole("H3", 46.5, 26.5)}${hole("H4", 3.5, 26.5)}
  ${part("J1", "Connector_USB:USB_C_Receptacle_Test", "F.Cu", 48.5, 15, 7.5, 9, 3.2)}
  ${part("C1", "Capacitor_THT:CP_Radial_D6.3mm_Test", "F.Cu", 20, 15, 6.6, 6.6, 8)}
  ${part("U2", "Package_SO:SOIC-8_Test", "B.Cu", 30, 10, 5, 4, 2)}
)
`;

let passed = 0, failed = 0;
async function test(name, fn) { try { await fn(); passed++; console.log("ok   " + name); } catch (e) { failed++; console.log("FAIL " + name + "\n     " + String(e && e.stack || e).split("\n").slice(0, 5).join("\n     ")); } }
const near = (a, b, eps = 1e-3) => assert.ok(Math.abs(a - b) <= eps, `${a} is not ${b}`);

(async () => {
  if (!ENG.available()) { console.log("enclosure: the wasm engine is not built here; skipped"); return; }
  const E = await ENG.open();
  if (!(E.version().analyses || []).includes("enclosure")) { console.log("enclosure: this engine build has no enclosure planner; skipped"); return; }
  E.load({ "board.kicad_pcb": BOARD, "board.kicad_pro": null, "board.kicad_dru": null });
  const plan = (options = {}, recipe = true) => JSON.parse(E.M.ccall("jx_analysis", "string", ["string"], [JSON.stringify({ kind: "enclosure", options, recipe })]));
  const P = plan();

  await test("the plan: standoffs and M3 screws at the holes, heights from the parts, an opening for the connector", () => {
    assert.ok(!P.error, P.error);
    assert.deepEqual(P.holes.map((h) => h.ref), ["H1", "H2", "H3", "H4"]);
    for (const h of P.holes) { assert.equal(h.screw, "M3"); near(h.drill, 3.2); assert.ok(h.standoff >= 7, `standoff ${h.standoff}`); assert.ok(h.post >= h.standoff); assert.ok(h.length > 0); }
    near(P.tallest.top, 8, 0.01); assert.equal(P.tallest.topRef, "C1");
    near(P.tallest.bottom, 2, 0.01); assert.equal(P.tallest.bottomRef, "U2");
    near(P.z.boardTop, 1.6); near(P.z.ceiling, 1.6 + 8 + 2); near(P.z.top, 1.6 + 8 + 2 + 2);
    near(P.standoffHeight, 3); near(P.z.bottom, -5);
    near(P.size[0], 50 + 2 * 2.5, 0.02); near(P.size[1], 30 + 2 * 2.5, 0.02); near(P.size[2], 13.6 + 5, 0.01);
    assert.equal(P.openings.length, 1, JSON.stringify(P.openings));
    const o = P.openings[0];
    assert.equal(o.ref, "J1"); assert.equal(o.side, "right"); assert.equal(o.overhang, true);
    assert.ok(o.width > 8 && o.width <= 10.01, `width ${o.width}`); near(o.y, 15, 0.01); assert.deepEqual(o.bodies, ["Base", "Lid"]);
    assert.equal(P.screws.size, "M3"); assert.equal(P.screws.count, 4);
    assert.deepEqual(P.bodies.map((b) => b.name), ["Base", "Lid"]);
  });

  await test("options: skip closes the wall, and the walls follow wall and gap", () => {
    const S = plan({ skip: ["J1"] });
    assert.equal(S.openings.length, 0);
    assert.ok(!S.bodies.some((b) => b.ops.some((op) => op.role === "opening")));
    const W = plan({ wall: 3, gap: 1, lidScrews: false, screw: "M2.5" }, false);
    near(W.size[0], 50 + 2 * 4, 0.02);
    assert.ok(W.holes.every((h) => h.screw === "M2.5" && h.post === 0));
    assert.equal(W.bodies, undefined);
    const V = plan({ vents: true });
    assert.ok(V.vents > 0, "vent slots");
  });

  await test("the recipe builds Base and Lid; the opening cuts both; STEP names both parts", async () => {
    const K = load("domains/mechanical/kernel/index.ts");
    const X = load("domains/mechanical/kernel/ops/exchange-step.ts");
    const init = (await import("replicad-opencascadejs")).default;
    const oc = await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")) });
    const k = new K.Kernel(oc);
    const build = async (p) => {
      const engine = new K.RegenEngine(k, K.FEATURES);
      const r = await engine.regenerate([{ id: "enc", type: "board-enclosure", name: "Enclosure", suppressed: false, params: { bodies: p.bodies, bottom: p.z.bottom, top: p.z.top, printable: false } }], 1);
      assert.equal(r.features[0].status, "ok", r.features[0].message);
      return engine;
    };
    const open = await build(P), shut = await build(plan({ skip: ["J1"] }));
    const vol = (e, name) => k.volume(e.state.bodies.find((b) => b.name === name).shape);
    assert.deepEqual(open.state.bodies.map((b) => b.name), ["Base", "Lid"]);
    for (const n of ["Base", "Lid"]) assert.ok(vol(open, n) > 1000, `${n} ${vol(open, n)}`);
    for (const n of ["Base", "Lid"]) assert.ok(vol(shut, n) - vol(open, n) > 1, `the opening takes material out of the ${n}`);
    const step = new TextDecoder().decode(X.writeStep(k, open.state.bodies.map((b) => ({ id: b.id, name: b.name, shape: b.shape, color: null })), { schema: "AP214", unit: "mm" }));
    assert.match(step, /ISO-10303-21/); assert.match(step, /'Base'/); assert.match(step, /'Lid'/);
  });
})().then(() => { console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0); }, (e) => { console.error(e); process.exit(1); });
