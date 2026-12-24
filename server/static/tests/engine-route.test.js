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
//   6. the engine's board equals the document after every commit (each changed item reads back the same);
//   7. the ratsnest names each edge's ends (the footprint of a pad), Autoroute Selected routes a footprint's open
//      connection on the engine in one step, the length tuner places a pattern with meanders, and the teardrop
//      rebuild answers.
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
    pcb.setEngineRouterApi({ usable: () => true, route: async (cmd) => eng.route(cmd), ratsnest: async () => eng.ratsnest() });
  }
  const settled = () => pcb.engineRouteSettled();
  // Route Selected waits for the ratsnest between routes: let every promise run out
  const idle = async () => { for (let i = 0; i < 30; i++) { await settled(); await new Promise((r) => setTimeout(r, 0)); } };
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

  await test("a pointer move right after the release does not cancel the ended drag (no \"No route is in progress\")", async () => {
    const it = doc.items.get("00000000-0000-4000-a000-00000000005c");
    for (const moves of [[], [[30, 23]]]) {   // a click on the track, then a drag of it
      assert.equal(P.beginInlineDrag(ctx, [it], [30, 20], false, "select"), true);
      await settled();
      for (const m of moves) { P.dragMove(ctx, m); await settled(); }
      P.finishDrag(ctx, true, false);
      // the editor (gestures.ts buttonLost) cancels a drag by the button that is still going with no button down
      assert.ok(!(P.state.drag && P.state.drag.bySelect), "the ending drag is no drag by the button any more");
      pcb.cancel(); await settled();
      assert.equal(P.state.drag, null);
    }
    assert.deepEqual(log.toasts, [], "no message");
    assert.equal(log.commits.length, 1, "the drag was committed");
  });

  await test("the ratsnest names the items at each end of an edge", async () => {
    const r = eng.ratsnest();
    assert.equal(r.ends.length, (r.edges.length / 6) * 2, "two ends per edge");
    const ids = r.ends.map((e) => e[0]);
    assert.ok(ids.includes("00000000-0000-4000-a000-0000000000f1"), "a pad's end is its footprint");
    assert.ok(r.ends.some((e) => /#0$/.test(e[1])), "a pad's key is <footprint>#<pad index>");
    assert.ok(r.ends.every((e) => e[2].every((l) => /\.Cu$/.test(l))), "the ends' copper layers");
  });

  await test("Autoroute Selected routes the footprint's open connection on the engine", async () => {
    P.setRouterSettings({ mode: 2 });
    P.state.sel.clear(); P.state.sel.add("00000000-0000-4000-a000-0000000000f1");
    P.runAction("routerAutorouteSelected", ctx); await idle();
    assert.equal(P.state.route, null, "nothing left routing");
    assert.equal(P.state.routeQueue, null, "the queue is done");
    assert.equal(log.commits.length, 1, "one commit"); assert.equal(log.commits[0].label, "Routing");
    assert.equal(unconnected(), 0, "the connection is made");
    inStep();
  });

  await test("the length tuner places a pattern with meanders on the engine", async () => {
    const st = P.state.tuneSettings.single;
    const keep = JSON.stringify(st);
    st.target = { min: 59 * IU, opt: 60 * IU, max: 61 * IU }; st.overrideCustomRules = true;
    ctx.setTool("tunesingle"); P.state.modTool = "tunesingle";
    await move([20, 20]);
    assert.equal(P.state.tune.picker, "00000000-0000-4000-a000-00000000005c", "the track under the cursor is picked");
    await click([20, 20]); await move([45, 20]);
    const status = pcb.tuneStatus ? pcb.tuneStatus(ctx) : null;
    if (status) assert.match(status.value, /^Net: /);
    await click([45, 20]);
    Object.assign(st, JSON.parse(keep));
    assert.equal(log.commits.length, 1, "one commit"); assert.equal(log.commits[0].label, "Tune");
    assert.ok(log.commits[0].changes.some((c) => c.kind === "ADDED" && /tuning_pattern|generator/.test(String(c.sexpr || c.typeName || ""))), "a tuning pattern was added");
    assert.ok(segs("C").length > 3, "the track has meanders");
    inStep();
    ctx.setTool("select");
  });

  await test("the teardrop rebuild runs on the engine", async () => {
    const a = eng.route({ op: "teardrops", how: "rebuild" });
    assert.equal(a.ok, true); assert.ok(Array.isArray(a.changes));
  });

  await test("the moving items' ratsnest comes from the engine", async () => {
    const call = (r) => JSON.parse(eng.M.ccall("jx_drag_ratsnest", "string", ["string"], [JSON.stringify(r)]));
    const a = call({ ids: ["00000000-0000-4000-a000-0000000000f1"], dx: 0, dy: 5 * IU });
    assert.equal(a.edges.length % 5, 0);
    assert.ok(a.edges.length >= 5, "a line from the moved pad");
    assert.equal(a.edges[2], 15 * IU, "it starts at the moved pad (y 10 + 5)");
    call({ end: true });
    assert.equal(unconnected(), 1, "the static ratsnest is back");
  });

  await test("shapes on a Keep-Out layer keep tracks out (DRC)", async () => {
    const KB = BOARD.replace('(25 "Edge.Cuts" user)', '(25 "Edge.Cuts" user) (39 "User.1" user "Keep-Out")')
      .replace(/\)\n$/, '  (gr_rect (start 45 18) (end 50 22) (stroke (width 0.1) (type default)) (fill no) (layer "User.1") (uuid "00000000-0000-4000-a000-0000000000k1"))\n)\n'.replace("k1", "d1"));
    eng.load({ "board.kicad_pcb": KB, "board.kicad_pro": null, "board.kicad_dru": null });
    const { report } = eng.drc();
    const hits = (report.violations || []).filter((v) => v.type === "items_not_allowed");
    assert.ok(hits.length >= 1, "a keep-out violation: " + JSON.stringify((report.violations || []).map((v) => v.type)));
    assert.ok(hits.some((v) => (v.items || []).some((i) => i.uuid === "00000000-0000-4000-a000-00000000005c")), "it names the track that crosses the shape");
  });

  await test("tuning a track that already has a pattern replaces the pattern; the engine's DRC reports a track crossing its own net", async () => {
    const head = BOARD.slice(0, BOARD.indexOf("(segment")).replace(/\(footprint[\s\S]*$/, "");
    const mk = (...items) => head.replace(/\s*$/, "") + "\n" + items.join("\n") + "\n)\n";
    const seg = (id, x0, y0, x1, y1, layer = "F.Cu") => `  (segment (start ${x0} ${y0}) (end ${x1} ${y1}) (width 0.2) (layer "${layer}") (net 3) (uuid "00000000-0000-4000-a000-0000000000${id}"))`;
    eng.load({ "board.kicad_pcb": mk(seg("a1", 10, 30, 60, 30)), "board.kicad_pro": null, "board.kicad_dru": null });
    const tune = (at, to, target, replace) => { const mode = "single", meander = { targetLength: { min: (target - 1) * IU, opt: target * IU, max: (target + 1) * IU }, overrideCustomRules: true };
      return [{ op: "tune", step: "cancel", mode }, { op: "tune", step: "hover", mode, threshold: 0.5 * IU, x: at[0] * IU, y: at[1] * IU }, { op: "tune", step: "start", mode, meander, replace, x: at[0] * IU, y: at[1] * IU },
        { op: "tune", step: "move", mode, x: to[0] * IU, y: to[1] * IU }, { op: "tune", step: "fix", mode, x: to[0] * IU, y: to[1] * IU }].map((c) => eng.route(c)); };
    const crossings = () => (eng.drc().report.violations || []).filter((v) => v.type === "track_self_crossing").length;
    const a = tune([20, 30], [45, 30], 70, true); assert.equal(a[3].statusText, "tuned"); assert.ok(a[4].changes.length > 10); assert.equal(a[2].replaced, undefined);
    const n1 = eng.counts().tracks; assert.equal(crossings(), 0);
    // on the pattern again without replace: KiCad's own refusal, and nothing changes
    const b = tune([30, 30], [50, 30], 80, false); assert.equal(b[2].ok, false); assert.match(b[2].error, /inside other tuning patterns/); assert.equal(eng.counts().tracks, n1);
    // with replace the old pattern goes first and the new one is tuned from the plain track: one pattern, the new length, nothing crossing
    const c = tune([30, 30], [50, 30], 80, true); assert.equal(c[2].replaced, true); assert.ok(c[2].changes.length > 10, "the removal comes back as changes");
    assert.equal(c[3].statusText, "tuned"); assert.ok(Math.abs(c[3].length - 80 * IU) < 1 * IU); assert.equal(crossings(), 0);
    // the check itself: a crossing in the middle is one warning; a tee, a corner and another layer are not
    eng.load({ "board.kicad_pcb": mk(seg("b1", 10, 30, 20, 30), seg("b2", 15, 25, 15, 35), seg("b3", 20, 30, 20, 36), seg("b4", 14, 36, 20, 36), seg("b5", 17, 36, 17, 39), seg("b6", 10, 32, 20, 32, "B.Cu")), "board.kicad_pro": null, "board.kicad_dru": null });
    const v = (eng.drc().report.violations || []).filter((x) => x.type === "track_self_crossing");
    assert.equal(v.length, 1); assert.equal(v[0].severity, "warning"); assert.equal(v[0].description, "Track crosses another track of its own net");
    assert.deepEqual(v[0].items.map((i) => i.uuid).sort(), ["00000000-0000-4000-a000-0000000000b1", "00000000-0000-4000-a000-0000000000b2"]);
  });

  await test("a differential pair is tuned with meanders on both lines; a pattern with nothing to add is refused and the session keeps working", async () => {
    let k = 0; const U = () => "00000000-0000-4000-b000-" + String(++k).padStart(12, "0");
    const pad = (x, y, net) => `(footprint "T:P" (layer "F.Cu") (uuid "${U()}") (at ${x} ${y}) (pad "1" smd rect (at 0 0) (size 0.3 0.3) (layers "F.Cu") (net ${net} "${["", "DQS_P", "DQS_N", "A0"][net]}") (uuid "${U()}")))`;
    const seg = (x0, y0, x1, y1, net) => `(segment (start ${x0} ${y0}) (end ${x1} ${y1}) (width 0.2) (layer "F.Cu") (net ${net}) (uuid "${U()}"))`;
    const board = `(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "9.0") (general (thickness 1.6)) (paper "A4")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user)) (setup (pad_to_mask_clearance 0))
  (net 0 "") (net 1 "DQS_P") (net 2 "DQS_N") (net 3 "A0")
  ${pad(10, 40, 1)} ${pad(60, 40, 1)} ${seg(10, 40, 60, 40, 1)} ${pad(10, 40.45, 2)} ${pad(60, 40.45, 2)} ${seg(10, 40.45, 60, 40.45, 2)}
  ${pad(10, 10, 3)} ${pad(60, 10, 3)} ${seg(10, 10, 60, 10, 3)}
  (gr_rect (start 0 0) (end 80 80) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "${U()}")))`;
    const tune = (at, to, target, mode) => { const meander = { targetLength: { min: (target - 0.1) * IU, opt: target * IU, max: (target + 0.1) * IU }, overrideCustomRules: true };
      return [{ op: "tune", step: "cancel", mode }, { op: "tune", step: "hover", mode, threshold: 0.5 * IU, x: at[0] * IU, y: at[1] * IU }, { op: "tune", step: "start", mode, meander, replace: true, x: at[0] * IU, y: at[1] * IU },
        { op: "tune", step: "move", mode, x: to[0] * IU, y: to[1] * IU }, { op: "tune", step: "fix", mode, x: to[0] * IU, y: to[1] * IU }].map((c) => eng.route(c)); };
    // a pair the tuner assembles from the board carries no gap rule: its own gap is what couples it (it read as 0 and nothing was laid)
    eng.load({ "board.kicad_pcb": board, "board.kicad_pro": null, "board.kicad_dru": null });
    const copperIssues = () => (eng.drc().report.violations || []).filter((v) => v.type === "clearance" || v.type === "shorting_items").length;
    const before = copperIssues();   // the test pads themselves sit closer than the clearance; the meanders add nothing to that
    const a = tune([20, 40], [40, 40], 55, "diffpair"); assert.equal(a[3].statusText, "tuned"); assert.ok(a[4].changes.length > 10, "meanders on both lines");
    assert.equal(copperIssues(), before);
    // the track either side of the pattern keeps its width (a new pattern stamped an unset width on it: 73 mm on a real board)
    const widths = a[4].changes.map((c) => /\(segment[\s\S]*?\(width ([\d.]+)\)/.exec(c.sexpr || "")).filter(Boolean).map((m) => +m[1]);
    assert.ok(widths.length > 10 && widths.every((w) => w > 0.1 && w < 0.3), "widths " + [...new Set(widths)].join(", "));
    // already at its length: refused with the reason, and the pattern is freed once (twice trapped the engine and every later command)
    eng.load({ "board.kicad_pcb": board, "board.kicad_pro": null, "board.kicad_dru": null });
    const b = tune([20, 40], [40, 40], 50, "diffpair"); assert.equal(b[4].ok, false); assert.match(b[4].error, /no meanders were needed/);
    const c = tune([20, 10], [40, 10], 60, "single"); assert.equal(c[3].statusText, "tuned"); assert.ok(c[4].changes.length > 10);
    // net and layer keep the pick to the track meant (in a bus stacked over layers the nearest middle can be another net's)
    assert.ok(!eng.route({ op: "tune", step: "hover", mode: "single", net: "DQS_N", threshold: 0.5 * IU, x: 20 * IU, y: 10 * IU }).picked);
    assert.ok(eng.route({ op: "tune", step: "hover", mode: "single", net: "DQS_N", layer: "F.Cu", threshold: 0.5 * IU, x: 20 * IU, y: 40.45 * IU }).picked);
    assert.ok(!eng.route({ op: "tune", step: "hover", mode: "single", net: "DQS_N", layer: "B.Cu", threshold: 0.5 * IU, x: 20 * IU, y: 40.45 * IU }).picked);
    eng.route({ op: "tune", step: "cancel", mode: "single" });
  });

  pcb.setEngineRouterApi(null);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
