// node server/static/tests/engine-route.test.js — the Route tools and the track drag on KiCad's own router.
//
// With the KiCad engine on, pcb-tools sends every event of the Route tool to the wasm engine
// (pcbnew/router/pns_headless_session.cpp: the desktop's PNS router, ROUTER_TOOL's steps as commands) and
// commits what the router commits (tools/pcb-tools/engine-route.ts).  This drives the real tools against the real
// engine on a small board and checks
//   1. a route started on a track end, clicked through corners and double-clicked on a pad lands on the board as
//      tracks of the start's net, in one undo step, and the engine's ratsnest closes;
//   2. Walk around goes round an obstacle and Highlight collisions refuses to fix through it;
//   3. V arms a via and the route carries on on the paired layer;
//   4. Backspace takes the last fixed segment back, Escape drops the route and leaves the board alone;
//   5. a drag moves a track and the document's copy equals the engine's;
//   6. the engine's board equals the document after every commit (each changed item reads back the same).
// Skipped (exit 0) when the engine is not built: static/dist/pyodide/junction-engine.{js,wasm}, or JX_ENGINE_DIR.
"use strict";
const path = require("path"), assert = require("assert/strict");
process.env.JX_ENGINE_DIR = process.env.JX_ENGINE_DIR || path.join(__dirname, "..", "dist", "pyodide");
const ENG = require(path.join(__dirname, "..", "..", "..", "tools", "wasm-engine", "compare", "engine.cjs"));
if (!ENG.available()) { console.log("engine-route: the wasm engine is not built here; skipped"); process.exit(0); }
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, pcb = globalThis.CollabTools.pcb;
const IU = 1e6;

// net A: a stub from (10, 10) to (20, 10) and a pad at (40, 10); net B: a wall along x = 30 from y = 6 to 14;
// net C: a long track along y = 20 to drag
const BOARD = `(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "9.0")
  (general (thickness 1.6))
  (paper "A4")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
  (setup (pad_to_mask_clearance 0))
  (net 0 "") (net 1 "A") (net 2 "B") (net 3 "C")
  (footprint "T:P" (layer "F.Cu") (uuid "00000000-0000-4000-a000-0000000000f1") (at 40 10)
    (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "A") (uuid "00000000-0000-4000-a000-0000000000a1")))
  (footprint "T:P" (layer "F.Cu") (uuid "00000000-0000-4000-a000-0000000000f2") (at 10 10)
    (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "A") (uuid "00000000-0000-4000-a000-0000000000a2")))
  (gr_rect (start 0 0) (end 60 30) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "00000000-0000-4000-a000-0000000000e1"))
  (segment (start 10 10) (end 20 10) (width 0.25) (layer "F.Cu") (net 1) (uuid "00000000-0000-4000-a000-00000000005a"))
  (segment (start 30 6) (end 30 14) (width 0.25) (layer "F.Cu") (net 2) (uuid "00000000-0000-4000-a000-00000000005b"))
  (segment (start 5 20) (end 55 20) (width 0.25) (layer "F.Cu") (net 3) (uuid "00000000-0000-4000-a000-00000000005c"))
)
`;

let passed = 0, failed = 0;
const ev = (extra) => Object.assign({ button: 0, shiftKey: false, ctrlKey: false, clientX: 0, clientY: 0 }, extra || {});

(async () => {
  const eng = await ENG.open();
  let doc, ctx, log;
  function open() {
    eng.load({ "board.kicad_pcb": BOARD, "board.kicad_pro": null, "board.kicad_dru": null });
    doc = K.parseDoc(BOARD, "kicad_pcb"); log = { commits: [], toasts: [], tool: "select" };
    ctx = {
      K, doc, IU, isSch: false, zoom: 1, pxPerMm: 4, gridPitch: 0.25, snapOn: true, selected: null, items: [], viewOnly: false, live: true,
      snap: (mm) => mm.map((v) => Math.round(v / 0.25) * 0.25), worldMm: () => [0, 0], requestRender() {}, applyLocal() {}, setSelected() {},
      commit(changes, label, opts) { log.commits.push({ changes, label, opts }); for (const c of changes) K.applyChange(doc, c, IU); pcb.onDocChanged(ctx); },
      toast(m) { log.toasts.push(m); }, setTool(t) { log.tool = t; pcb.onActivate(t, ctx); },
    };
    pcb.onDocChanged(ctx);
    P.setRouterSettings(Object.assign({}, P.RS_DEFAULTS));
    pcb.setEngineRouterApi({ usable: () => true, route: async (cmd) => eng.route(cmd) });
  }
  const settled = () => pcb.engineRouteSettled();
  const move = async (at) => { pcb.onPointerMove(ev(), at, ctx); await settled(); };
  const click = async (at, extra) => { pcb.onPointerMove(ev(extra), at, ctx); pcb.onPointerDown(ev(extra), at, ctx); await settled(); };
  const key = async (k, extra) => { pcb.onKey(k, ev(extra), ctx); await settled(); };
  const escape = async () => { pcb.cancel(); await settled(); };   // the editor's Escape
  const segs = (net) => [...doc.items.values()].filter((it) => it.kind === "segment" && (K.str((K.kid(it.node, "net") || [])[2] || (K.kid(it.node, "net") || [])[1]) === net || Number((K.kid(it.node, "net") || [])[1]) === { A: 1, B: 2, C: 3 }[net]));
  const vias = () => [...doc.items.values()].filter((it) => it.kind === "via");
  const unconnected = () => eng.ratsnest().unconnected;
  /** every item the commits touched reads back from the engine as the document holds it */
  function inStep() {
    for (const c of log.commits) for (const ch of c.changes) {
      const has = doc.items.has(ch.id), got = eng.item(ch.id);
      if (ch.kind === "REMOVED") { assert.equal(has, false, "removed from the document"); assert.equal(got, "", "removed from the engine"); continue; }
      assert.ok(has, "the document has " + ch.id); assert.ok(got, "the engine has " + ch.id);
    }
    const counts = eng.counts(); const n = (kind) => [...doc.items.values()].filter((it) => it.kind === kind).length;
    assert.equal(counts.tracks, n("segment") + n("arc") + n("via"), "the engine and the document hold the same tracks and vias");
  }
  async function test(name, fn) { pcb.cancel(); await settled(); open(); try { await fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || String(e)).split("\n").slice(0, 6).join("\n       ")); } }

  console.log("the Route tools on KiCad's router");

  await test("a route from a track end through a corner to a pad lands as one undo step and closes the ratsnest", async () => {
    assert.equal(unconnected(), 1, "one connection is open");
    await key("x");
    await click([20, 10]);
    assert.ok(P.state.route && P.state.route.engine, "the engine routes");
    assert.equal(P.state.route.net.name, "A");
    await move([25, 4]); await click([25, 4]);
    assert.ok(P.state.route, "still routing after a corner");
    assert.equal(log.commits.length, 0, "nothing is committed until the route ends");
    await move([40, 10]); await click([40, 10]);
    assert.equal(P.state.route, null, "landing on the net's pad ends the route");
    assert.equal(log.commits.length, 1, "one commit"); assert.equal(log.commits[0].label, "Routing");
    assert.ok(segs("A").length >= 3, "tracks of net A were added");
    assert.equal(unconnected(), 0, "the connection is made");
    inStep();
  });

  await test("Walk around goes round the wall; Highlight collisions does not fix through it", async () => {
    P.setRouterSettings({ mode: 2 });
    await key("x"); await click([20, 10]); await move([40, 10]); await click([40, 10]);
    assert.deepEqual(log.toasts, [], "no message");
    assert.equal(P.state.route, null); assert.equal(unconnected(), 0);
    const ys = segs("A").flatMap((it) => [K.kid(it.node, "start")[2], K.kid(it.node, "end")[2]]);
    assert.ok(Math.min(...ys) < 6 || Math.max(...ys) > 14, "the track passes an end of the wall");
    inStep();
    pcb.cancel(); await settled(); open(); P.setRouterSettings({ mode: 0 });
    await key("x"); await click([20, 10]); await move([40, 10]);
    const a = pcb.engineRouteState();
    assert.ok(a.preview.items.some((it) => it.coll), "the wall is marked as a collision");
    await click([40, 10]);
    assert.equal(log.commits.length, 0, "a head in collision is not fixed");
    await escape();
    assert.equal(P.state.route, null); assert.equal(log.commits.length, 0); assert.equal(segs("A").length, 1);
  });

  await test("V arms a via; the route carries on on the other layer", async () => {
    await key("x"); await click([20, 10]); await move([24, 10]);
    await key("v");
    assert.ok(P.state.route.placingVia, "a via is armed");
    await click([24, 10]);
    assert.ok(P.state.route, "routing goes on after the via"); assert.equal(P.state.route.layer, "B.Cu");
    await move([36, 10]); await key("End");
    assert.equal(P.state.route, null);
    assert.equal(vias().length, 1, "one via"); assert.ok(segs("A").some((it) => K.str(K.kid(it.node, "layer")[1]) === "B.Cu"), "a track on B.Cu");
    assert.equal(P.state.layer, "F.Cu", "the active layer comes back");
    inStep();
  });

  await test("Backspace takes the last segment back; Escape leaves the board alone", async () => {
    await key("x"); await click([20, 10]); await move([24, 6]); await click([24, 6]); await move([28, 4]); await click([28, 4]);
    const before = pcb.engineRouteState().start.slice();
    await key("Backspace");
    const after = pcb.engineRouteState().start;
    assert.notDeepEqual(after, before, "the route carries on from the corner before");
    await escape();
    assert.equal(P.state.route, null); assert.equal(log.commits.length, 0); assert.equal(segs("A").length, 1);
    assert.equal(eng.counts().tracks, 3, "the engine's board is as it was");
  });

  await test("a drag moves the track on the board and in the engine", async () => {
    const it = doc.items.get("00000000-0000-4000-a000-00000000005c");
    assert.equal(P.beginInlineDrag(ctx, [it], [30, 20], false, "tool"), true);
    await settled();
    assert.ok(P.state.drag && P.state.drag.engine, "the engine drags");
    P.dragMove(ctx, [30, 23]); await settled(); P.dragMove(ctx, [30, 24]); await settled();
    P.finishDrag(ctx, true, false); await settled();
    assert.equal(P.state.drag, null);
    assert.equal(log.commits.length, 1);
    const ys = segs("C").flatMap((s) => [K.kid(s.node, "start")[2], K.kid(s.node, "end")[2]]);
    assert.ok(ys.some((y) => Math.abs(y - 24) < 1e-6), "the track is at y = 24");
    inStep();
  });

  pcb.setEngineRouterApi(null);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
