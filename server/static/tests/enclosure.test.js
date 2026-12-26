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

  // ---- the part studio's enclosure follows the board (mechanical/board/enclosure-follow.ts, board/feed.ts) ----
  require(path.join(__dirname, "..", "kicad-canvas.js"));
  const C = globalThis.KiCadCanvas;
  const A = load("domains/mechanical/api.ts");
  const K = load("domains/mechanical/kernel/index.ts");
  const init = (await import("replicad-opencascadejs")).default;
  const oc = await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")) });
  const k = new K.Kernel(oc);
  // the planner the follower asks: this process's engine, as the MCP host installs it (pcb/mcp/enclosure-studio.ts)
  let planned = 0;
  const enginePlanner = async (board, options) => {
    planned++;
    E.load({ "board.kicad_pcb": board.text, "board.kicad_pro": null, "board.kicad_dru": null });
    return JSON.parse(E.M.ccall("jx_analysis", "string", ["string"], [JSON.stringify({ kind: "enclosure", options, recipe: true })]));
  };
  // a collaboration server of one board, as far as BoardSource talks to it: hello, join, then the ops we push
  const far = C.parseDoc(BOARD, "pcb");
  let seq = 5; const sockets = new Set();
  class FakeSocket {
    constructor() { this.readyState = 1; sockets.add(this); setTimeout(() => this.onopen && this.onopen(), 0); }
    send(text) {
      const m = JSON.parse(text), say = (o) => setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify(o) }), 0);
      if (m.type === "hello") say({ type: "hello_ok", clientId: "t" });
      if (m.type === "join_doc") { say({ type: "doc_info", docId: m.docId }); say({ type: "snapshot", docId: m.docId, file: BOARD, seq: 5, thenOps: [] }); }
    }
    close() { sockets.delete(this); }
  }
  const push = (changes) => { seq++; for (const s of sockets) s.onmessage({ data: JSON.stringify({ type: "op", docId: "board-doc", seq, changes }) }); };
  const idOf = (ref) => Array.from(far.items.values()).find((it) => it.kind === "footprint" && JSON.stringify(it.node).includes(`"Reference","${ref}"`) || (it.ref === ref)).id;
  const moveOnBoard = (ref, x, y) => { const item = far.items.get(idOf(ref)); C.moveItem(far, item, x, y, 1e6); push([C.replaceChange(far, item)]); };
  const inputsOf = (items) => items.filter((it) => it.type === "feature").sort((a, b) => (a.order < b.order ? -1 : 1)).map((it) => ({ id: it.id, type: it.featureType, name: it.name, suppressed: false, params: it.params }));
  const until = async (fn, what, ms = 20000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error("timed out waiting for " + what); await new Promise((r) => setTimeout(r, 20)); } };
  const reportOf = (r, id) => r.features.find((f) => f.id === id);
  const opOf = (input, role, ref) => input.find((f) => f.id === "enclosure").params.bodies.flatMap((b) => b.ops).find((op) => op.role === role && op.ref === ref);

  await test("a part studio made for a board follows it: a moved mounting hole, a moved connector and a grown outline replan the case; a silkscreen text does not", async () => {
    A.setEnclosurePlanner(enginePlanner);
    let changed = 0;
    const feed = new A.BoardFeed({ signedIn: false, changed: () => { changed++; }, socket: { socketUrl: "ws://test/ws", WebSocketImpl: FakeSocket } });
    const engine = new K.RegenEngine(k, K.FEATURES);
    // the stored recipe is an old one (no openings, thick walls): what a part studio holds before its board is read
    const stale = plan({ wall: 4, skip: ["J1"] });
    const items = A.enclosureStudioItems({ ...stale, options: P.options }, "board-doc", null);
    assert.deepEqual(items.map((it) => it.featureType), ["board-reference", "board-enclosure", "board-fit"]);
    const stored = inputsOf(items);
    try {
      feed.filter(stored);                       // opens the board
      await feed.settled();                      // waits for the board and for the plan
      let input = feed.filter(stored);
      assert.equal(input[1].params.$follow.state, "following");
      assert.equal(input[1].params.$follow.seq, 5, "the board change the plan was made for");
      assert.equal(JSON.stringify(input[1].params.bodies), JSON.stringify(P.bodies), "the fresh plan, not the stored recipe");
      let r = await engine.regenerate(input, input.length);
      assert.deepEqual(r.features.map((f) => f.status), ["ok", "ok", "ok"], JSON.stringify(r.features));
      assert.match(reportOf(r, "enclosure").info, /Follows the board \(planned for its change 5\)/);
      assert.match(reportOf(r, "fit").info, /The board fits: \d+ parts clear/);
      const volume = (name) => k.volume(engine.state.bodies.find((b) => b.name === name).shape);
      const base0 = volume("Base");

      // a mounting hole is moved in the board editor: its standoff goes with it
      let was = changed, asked = planned;
      moveOnBoard("H1", 8, 8);
      await until(() => changed > was, "the plan after the hole moved");
      input = feed.filter(stored);
      const post = opOf(input, "standoff", "H1");
      near(post.shape.x, 8); near(post.shape.y, 8);
      assert.equal(input[1].params.$follow.seq, 6);
      r = await engine.regenerate(input, input.length);
      assert.deepEqual(r.features.map((f) => f.status), ["ok", "ok", "ok"], JSON.stringify(r.features));

      // the connector is moved along the edge: the opening follows
      was = changed;
      moveOnBoard("J1", 48.5, 20);
      await until(() => changed > was, "the plan after the connector moved");
      input = feed.filter(stored);
      const opening = input[1].params.bodies.flatMap((b) => b.ops).find((op) => op.role === "opening" && op.ref === "J1");
      const ys = opening.shape.pts.map((q) => q[1]);
      near((Math.min(...ys) + Math.max(...ys)) / 2, 20, 0.01);

      // the outline grows by 10 mm: so does the case
      was = changed;
      const edge = Array.from(far.items.values()).find((it) => JSON.stringify(it.node).includes("Edge.Cuts") && it.kind !== "footprint");
      const grown = C.parseDoc(BOARD.replace("(end 50 30)", "(end 60 30)"), "pcb").items.get(edge.id);
      far.items.set(edge.id, grown); push([C.replaceChange(far, grown)]);
      await until(() => changed > was, "the plan after the outline grew");
      input = feed.filter(stored);
      r = await engine.regenerate(input, input.length);
      assert.deepEqual(r.features.slice(0, 2).map((f) => f.status), ["ok", "ok"], JSON.stringify(r.features));
      // the connector now stands beside the lid's post over H3, and the fit check says so, live
      assert.match(reportOf(r, "fit").message, /The board does not fit .*J1 runs into Lid/);
      assert.ok(volume("Base") > base0 + 10 * 2, `the base grew: ${volume("Base")} from ${base0}`);

      // an edit that changes nothing a case is made of (a text on the silkscreen) asks the engine for nothing
      asked = planned; was = changed;
      const text = C.parseDoc(BOARD.replace(/\)\s*$/, `(gr_text "hello" (at 10 10) (layer "F.SilkS") (uuid "${uuid(9001)}") (effects (font (size 1 1) (thickness 0.15))))\n)`), "pcb").items.get(uuid(9001));
      assert.ok(text, "the test's text item");
      push([{ id: text.id, kind: "ADDED", sexpr: C.serializeItem(far, text) }]);
      await new Promise((res) => setTimeout(res, 500));
      assert.equal(planned, asked, "no plan for a silkscreen text");
      assert.equal(changed, was);
    } finally { feed.close(); engine.dispose(); }
  });

  await test("the feature's own options are the plan's: a thicker wall is planned for, and the plan says which board change it fits", async () => {
    const F = load("domains/mechanical/board/enclosure-follow.ts");
    F.setEnclosurePlanner(enginePlanner);
    const got = [];
    const follower = new F.EnclosureFollower({ board: () => ({ text: () => BOARD, seq: 41, path: "main.kicad_pcb" }), changed: (id) => got.push(id) });
    const feature = (params) => [{ id: "enc", type: "board-enclosure", name: "Enclosure", suppressed: false, params: { ...A.enclosureParams(P, "board-doc", null), ...params } }];
    let out = follower.filter(feature({}));
    assert.equal(out[0].params.$follow.state, "planning");
    await until(() => got.length === 1, "the first plan");
    out = follower.filter(feature({}));
    assert.equal(out[0].params.$follow.state, "following");
    const good = follower.planOf("enc");
    assert.equal(good.builtFor.board, "board-doc"); assert.equal(good.builtFor.seq, 41); assert.equal(good.builtFor.path, "main.kicad_pcb");
    assert.match(good.builtFor.fingerprint, /^[0-9a-f]{8}$/);
    // the person makes the wall 3 mm in the feature's dialog: the case is planned again with it
    follower.filter(feature({ wall: 3, gap: 1 }));
    await until(() => got.length === 2, "the plan with the new wall");
    out = follower.filter(feature({ wall: 3, gap: 1 }));
    const shell = out[0].params.bodies[0].ops.find((op) => op.role === "shell");
    const xs = shell.shape.pts.map((q) => q[0]);
    near(Math.max(...xs) - Math.min(...xs), 50 + 2 * 4, 0.02);
    // Follow the board off: the feature is left as stored
    out = follower.filter(feature({ follow: false, bodies: [] }));
    assert.equal(out[0].params.$follow, undefined);
    follower.close();
  });

  await test("where the engine cannot run the last plan is built and the feature says it is not following, and why", async () => {
    const F = load("domains/mechanical/board/enclosure-follow.ts");
    const stored = [{ id: "enc", type: "board-enclosure", name: "Enclosure", suppressed: false, params: A.enclosureParams(P, "board-doc", { board: "board-doc", seq: 12, fingerprint: "00000000" }) }];
    const build = async (input) => { const engine = new K.RegenEngine(k, K.FEATURES); try { return (await engine.regenerate(input, 1)).features[0]; } finally { engine.dispose(); } };
    // no engine in this process
    F.setEnclosurePlanner(null);
    let follower = new F.EnclosureFollower({ board: () => ({ text: () => BOARD, seq: 1 }), changed: () => {} });
    let rep = await build(follower.filter(stored));
    assert.notEqual(rep.status, "error", rep.message);
    assert.match(rep.message, /Not following the board: the board engine is not available here\. The case is as it was planned for the board's change 12\./);
    // the board cannot be read
    F.setEnclosurePlanner(enginePlanner);
    follower = new F.EnclosureFollower({ board: () => null, why: () => "no access to this board", changed: () => {} });
    rep = await build(follower.filter(stored));
    assert.match(rep.message, /Not following the board: no access to this board\./);
    // the planner refuses the board (no outline)
    let told = 0;
    follower = new F.EnclosureFollower({ board: () => ({ text: () => BOARD.replace(/\(gr_rect \(start 0 0\) \(end 50 30\)[^\n]*\n/, "\n"), seq: 2 }), changed: () => { told++; } });
    follower.filter(stored);
    await until(() => told === 1, "the planner's refusal");
    rep = await build(follower.filter(stored));
    assert.notEqual(rep.status, "error", rep.message);
    assert.match(rep.message, /Not following the board: /);
    // built without any follower (an old page, a plain kernel call): the stored recipe, and it says so
    rep = await build(stored);
    assert.match(rep.message, /Not following the board/);
    // a plain copy without a board says nothing, as before
    rep = await build([{ ...stored[0], params: { bodies: P.bodies, bottom: P.z.bottom, top: P.z.top, printable: false } }]);
    assert.equal(rep.status, "ok"); assert.equal(rep.message, undefined);
  });

  await test("Board fit: a part moved into the wall, and one too close to it, are reported; the note clears when they are moved back", async () => {
    const R = load("domains/mechanical/board/model.ts"), G = load("domains/pcb/exports/board-geometry.ts");
    const reader = new R.BoardReader(G.parseBoard(BOARD));
    const snapshot = () => reader.snapshot({ origin: [0, 0], minHole: 1.5, minHeight: 0.5 });
    const move = (ref, x, y) => { const item = Array.from(reader.doc.items.values()).find((it) => it.id === idOf(ref)); C.moveItem(reader.doc, item, x, y, 1e6); reader.update([item.id]); };
    // the case stays as planned (Follow the board off), so the board can be moved against it
    const items = A.enclosureStudioItems(P, "board-doc", null);
    const input = (fit = {}) => inputsOf(items).map((f) => (f.type === "board-reference" ? { ...f, params: { ...f.params, $board: snapshot() } }
      : f.type === "board-enclosure" ? { ...f, params: { ...f.params, follow: false } } : { ...f, params: { ...f.params, ...fit } }));
    const engine = new K.RegenEngine(k, K.FEATURES);
    try {
      let r = await engine.regenerate(input(), 3);
      assert.equal(reportOf(r, "fit").status, "ok", JSON.stringify(reportOf(r, "fit")));
      assert.match(reportOf(r, "fit").info, /The board fits/);
      assert.deepEqual(engine.state.extras["board-fit"].fit.findings, []);
      // the tall capacitor is dragged to the left edge: its body stands in the wall
      move("C1", 1, 15);
      r = await engine.regenerate(input(), 3);
      assert.notEqual(reportOf(r, "fit").status, "error");
      assert.match(reportOf(r, "fit").message, /The board does not fit .*C1 runs into (Base|Lid)/);
      const found = engine.state.extras["board-fit"].fit.findings;
      assert.ok(found.some((x) => x.part === "C1" && x.kind === "collides" && x.overlap > 1), JSON.stringify(found));
      // just inside the wall: no clash, but closer than the clearance asked for
      move("C1", 3.3, 15);
      r = await engine.regenerate(input({ clearance: 1 }), 3);
      assert.match(reportOf(r, "fit").message, /C1 is 0\.\d+ mm from (Base|Lid)/);
      // and back in the middle
      move("C1", 20, 15);
      r = await engine.regenerate(input(), 3);
      assert.match(reportOf(r, "fit").info, /The board fits/);
      assert.equal(reportOf(r, "fit").message, undefined);
    } finally { engine.dispose(); }
  });

  await test("the board editor's part studio holds the board, the following enclosure with the dialog's numbers, and the fit check", () => {
    const text = load("domains/pcb/mcp/enclosure-studio.ts");
    assert.equal(typeof text.installEnclosurePlanner, "function");
    E.load({ "board.kicad_pcb": BOARD, "board.kicad_pro": null, "board.kicad_dru": null });
    const items = A.enclosureStudioItems(plan({ wall: 3, vents: true, skip: ["J1"] }), "board-doc", { board: "board-doc", seq: 9, fingerprint: "abcdef01" });
    const enc = items.find((it) => it.featureType === "board-enclosure").params;
    assert.equal(enc.board, "board-doc"); assert.equal(enc.follow, true); assert.equal(enc.wall, 3); assert.equal(enc.vents, true); assert.equal(enc.skip, "J1");
    assert.deepEqual(enc.builtFor, { board: "board-doc", seq: 9, fingerprint: "abcdef01" });
    assert.deepEqual(A.enclosureOptions(enc).skip, ["J1"]);
    const board = items.find((it) => it.featureType === "board-reference").params;
    assert.deepEqual(board.origin, [0, 0], "the board lies where the case's recipe has it");
    // without a board (a download, an old caller) it is the plain copy
    assert.deepEqual(A.enclosureStudioItems(P, null, null).map((it) => it.featureType), ["board-enclosure"]);
  });
})().then(() => { console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0); }, (e) => { console.error(e); process.exit(1); });
