// route-compare.cjs — the interactive router on the wasm engine against a desktop build of the same source.
//
//   node route-compare.cjs gen <board.kicad_pcb> <out-prefix> [scenarios]
//       Makes routing and dragging sessions on the board (seeded, so a run can be repeated), runs them on the
//       wasm engine and writes <out-prefix>.commands.jsonl (what was asked, one JSON command per line, as the
//       native junction_engine reads on stdin) and <out-prefix>.wasm.jsonl (what the wasm engine answered).
//   junction_engine < <out-prefix>.commands.jsonl > <out-prefix>.native.jsonl
//       The desktop build's answers (cmake -DJUNCTION_ENGINE_CLI=ON, target junction_engine).
//   node route-compare.cjs cmp <out-prefix>
//       Compares the two answer files command by command: the router's state, what it shows (every line, via
//       and collision, to the nanometre) and every change it committed.  Exit 1 on a difference.
//
// A session rips up one routed connection (the tracks and vias of a net between two pads go, as REMOVED changes)
// and lays it again with KiCad's router the way a person does: a click on the start, mouse moves along and off
// the old path, clicks, a via where the old route changed layer, a double click on the end; in each router mode.
// Drag sessions take a track segment or a via and pull it sideways through its neighbours.
"use strict";
const fs = require("fs"), path = require("path");
const [, , verb, a1, a2, a3] = process.argv;

// ---------------------------------------------------------------- answers made comparable
/** New items get random ids on each run: an added item is its text without the id. */
const stripIds = (sexpr) => String(sexpr || "").replace(/\(uuid "?[0-9a-f-]+"?\)/g, "(uuid)").replace(/\(tstamp "?[0-9a-f-]+"?\)/g, "(uuid)");
function normal(ans, fresh) {
  if (ans === null || typeof ans !== "object") return ans;
  const out = JSON.parse(JSON.stringify(ans));
  if (Array.isArray(out.changes)) {
    for (const c of out.changes) if (c.kind === "ADDED") fresh.add(c.id);
    out.changes = out.changes.map((c) => [c.kind, c.typeName || "", fresh.has(c.id) ? "" : c.id, stripIds(c.sexpr), c.netName || ""].join("\t")).sort();
  }
  const pv = out.preview;
  if (pv) {
    pv.items = (pv.items || []).map((it) => { const o = Object.assign({}, it); if (o.id && fresh.has(o.id)) delete o.id; return JSON.stringify(o, Object.keys(o).sort()); }).sort();
    pv.hidden = (pv.hidden || []).filter((id) => !fresh.has(id)).sort();
  }
  for (const k of ["startItem", "endItem"]) if (out[k] && fresh.has(out[k])) out[k] = "(new)";
  // the ratsnest's ends name items, and items the router made have new ids on each run
  if (Array.isArray(out.ends)) out.ends = out.ends.map((e) => (fresh.has(e[0]) ? ["(new)", "(new)", e[2]] : e));
  delete out.ms; delete out.fillMs; delete out.teardropMs;
  return out;
}

if (verb === "cmp") {
  const read = (f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (e) { return l; } });
  const cmds = read(a1 + ".commands.jsonl"), W = read(a1 + ".wasm.jsonl"), N = read(a1 + ".native.jsonl");
  const fw = new Set(), fn = new Set(); let same = 0, diff = 0, routes = 0, committed = 0; const firstDiffs = [];
  if (W.length !== N.length) { console.log(`DIFF ${a1}: ${W.length} wasm answers, ${N.length} native`); process.exit(1); }
  for (let i = 0; i < W.length; i++) {
    const c = cmds[i] || {}; if (c.fn === "counts" || c.fn === "version") { same++; continue; }
    const x = JSON.stringify(normal(W[i], fw)), y = JSON.stringify(normal(N[i], fn));
    if (c.fn === "route") { routes++; if (W[i] && W[i].changes) committed++; }
    if (x === y) same++; else { diff++; if (firstDiffs.length < 3) firstDiffs.push({ i, cmd: JSON.stringify(c).slice(0, 300), wasm: x.slice(0, 600), native: y.slice(0, 600) }); }
  }
  console.log(`${diff ? "DIFF" : "IDENTICAL"} ${path.basename(a1)}: ${W.length} commands (${routes} router commands, ${committed} commits), ${same} same, ${diff} different`);
  for (const d of firstDiffs) console.log("  #" + d.i, d.cmd, "\n    wasm  ", d.wasm, "\n    native", d.native);
  process.exit(diff ? 1 : 0);
}
if (verb !== "gen") { console.error("usage: route-compare.cjs gen <board> <out-prefix> [scenarios] | cmp <out-prefix>"); process.exit(2); }

// ---------------------------------------------------------------- sessions
const ENG = require("./engine.cjs");
const board = path.resolve(a1), prefix = a2, WANT = Number(a3) || 12;
let seed = 20261130; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const text = fs.readFileSync(board, "utf8");

/** The board's tracks and vias from its text: id, net, layer(s), ends in nm. */
function copper() {
  const out = []; const re = /\n\t?\((segment|arc|via)\b/g; let m;
  while ((m = re.exec(text))) {
    let d = 0, j = m.index + 1; while (text[j] !== "(") j++;
    const s = j; for (; j < text.length; j++) { const ch = text[j]; if (ch === '"') { j++; while (text[j] !== '"') { if (text[j] === "\\") j++; j++; } } else if (ch === "(") d++; else if (ch === ")" && --d === 0) break; }
    const body = text.slice(s, j + 1); const g = (re2) => { const r = re2.exec(body); return r ? r.slice(1) : null; };
    const id = g(/\((?:uuid|tstamp) "?([0-9a-f-]+)"?\)/); if (!id) continue;
    const net = g(/\(net (?:(\d+)|"((?:[^"\\]|\\.)*)")/); const nm = (v) => Math.round(parseFloat(v) * 1e6);
    const it = { kind: m[1], id: id[0], net: net ? (net[0] !== undefined ? "#" + net[0] : net[1]) : "" };
    if (m[1] === "via") { const at = g(/\(at (-?[\d.]+) (-?[\d.]+)/); if (!at) continue; it.a = it.b = [nm(at[0]), nm(at[1])]; const ls = g(/\(layers "([^"]+)" "([^"]+)"/); it.layers = ls || []; }
    else { const st = g(/\(start (-?[\d.]+) (-?[\d.]+)/), en = g(/\(end (-?[\d.]+) (-?[\d.]+)/); if (!st || !en) continue; it.a = [nm(st[0]), nm(st[1])]; it.b = [nm(en[0]), nm(en[1])]; const l = g(/\(layer "([^"]+)"/); it.layer = l ? l[0] : ""; }
    out.push(it);
  }
  return out;
}

(async () => {
  if (!ENG.available()) { console.error("the wasm engine is not built (JX_ENGINE_DIR)"); process.exit(2); }
  const eng = await ENG.open(); const cmds = [], answers = [];
  const say = (cmd, ans) => { cmds.push(cmd); answers.push(ans); return ans; };
  eng.loadPath(board); say({ fn: "load", path: board }, 1);
  say({ fn: "counts" }, eng.counts());
  const apply = (changes) => say({ fn: "apply", changes }, eng.apply(changes));
  const route = (cmd) => say({ fn: "route", cmd }, eng.route(cmd));
  const ratsnest = () => say({ fn: "ratsnest" }, eng.ratsnest());
  ratsnest();

  const items = copper(); const byNet = new Map();
  for (const it of items) { if (!it.net) continue; if (!byNet.has(it.net)) byNet.set(it.net, []); byNet.get(it.net).push(it); }
  // nets with a handful of tracks: a connection a person would rip up and lay again
  const nets = [...byNet.entries()].filter(([, l]) => l.length >= 2 && l.length <= 40).map(([n]) => n).sort();
  const chosen = []; while (chosen.length < WANT && nets.length) chosen.push(nets.splice(Math.floor(rnd() * nets.length), 1)[0]);
  const editor = (layer) => ({ activeLayer: layer, grid: { size: [100000, 100000], origin: [0, 0], snap: true }, magneticPads: true, magneticTracks: true, useConnectedWidth: true });
  const MODES = [["walkaround", 2], ["shove", 1], ["highlight", 0]];
  let sessions = 0;

  chosen.forEach((net, k) => {
    const mine = byNet.get(net); const [modeName, mode] = MODES[k % MODES.length];
    const before = eng.ratsnest().edges.length;
    apply(mine.map((it) => ({ id: it.id, kind: "REMOVED" })));
    const rn = ratsnest(); if (rn.edges.length <= before) return;
    // the new edges are this net's: route each the way the old copper went
    const code = Object.keys(rn.names).find((c) => rn.names[c] === net || "#" + c === net);
    for (let i = 0; i + 5 < rn.edges.length; i += 6) {
      if (code !== undefined && String(rn.edges[i]) !== String(code)) continue;
      const A = [rn.edges[i + 1], rn.edges[i + 2]], B = [rn.edges[i + 3], rn.edges[i + 4]];
      const layer = (mine.find((it) => it.layer) || {}).layer || "F.Cu";
      const settings = { mode, free_angle_mode: false, shove_vias: true, smart_pads: true, remove_loops: true };
      sessions++;
      let r = route({ op: "start", x: A[0], y: A[1], settings, editor: editor(layer) });
      if (!r.ok || r.state !== "route") continue;
      // way points: corners of the old route in order of distance from A, each nudged off the old line, then B
      const corners = mine.filter((it) => it.kind !== "via").map((it) => it.b).sort((p, q) => Math.hypot(p[0] - A[0], p[1] - A[1]) - Math.hypot(q[0] - A[0], q[1] - A[1])).slice(0, 4);
      const via = mine.find((it) => it.kind === "via"); let viaDone = false;
      for (const c of corners) {
        const p = [c[0] + Math.round((rnd() - 0.5) * 600000), c[1] + Math.round((rnd() - 0.5) * 600000)];
        for (let s = 1; s <= 3; s++) { const cur = r.end || A; r = route({ op: "move", x: Math.round(cur[0] + (p[0] - cur[0]) * s / 3), y: Math.round(cur[1] + (p[1] - cur[1]) * s / 3) }); if (r.state !== "route") break; }
        if (r.state !== "route") break;
        if (via && !viaDone && rnd() < 0.5) { viaDone = true; r = route({ op: "via", type: "through", x: p[0], y: p[1] }); }
        if (rnd() < 0.3) r = route({ op: "posture", x: p[0], y: p[1] });
        r = route({ op: "fix", x: p[0], y: p[1] }); if (r.state !== "route") break;
        if (rnd() < 0.25) { r = route({ op: "undo", x: p[0], y: p[1] }); if (r.state !== "route") break; }
      }
      if (r.state === "route") { r = route({ op: "move", x: B[0], y: B[1] }); }
      if (r.state === "route") r = route({ op: rnd() < 0.5 ? "attemptFinish" : "finish", x: B[0], y: B[1] });
      if (r.state === "route") r = route({ op: "finish", x: B[0], y: B[1] });
      if (r.state !== "idle") route({ op: "cancel" });
    }
    ratsnest();
    // a drag: one of the board's other tracks pulled sideways, then a via
    const others = items.filter((it) => it.net !== net && it.kind === "segment" && Math.hypot(it.b[0] - it.a[0], it.b[1] - it.a[1]) > 1500000);
    if (others.length) {
      const it = others[Math.floor(rnd() * others.length)]; const mid = [Math.round((it.a[0] + it.b[0]) / 2), Math.round((it.a[1] + it.b[1]) / 2)];
      const dx = it.b[0] - it.a[0], dy = it.b[1] - it.a[1], L = Math.hypot(dx, dy), nx = -dy / L, ny = dx / L; const far = 400000 + Math.round(rnd() * 1200000);
      const settings = { mode, free_angle_mode: false, shove_vias: true };
      sessions++;
      let r = route({ op: "drag", ids: [it.id], mode: rnd() < 0.3 ? "free" : "45", x: mid[0], y: mid[1], settings, editor: editor(it.layer) });
      if (r.ok && r.state === "drag") {
        for (let s = 1; s <= 4 && r.state === "drag"; s++) r = route({ op: "move", x: Math.round(mid[0] + nx * far * s / 4), y: Math.round(mid[1] + ny * far * s / 4) });
        if (r.state === "drag") r = route({ op: "fix", x: Math.round(mid[0] + nx * far), y: Math.round(mid[1] + ny * far) });
        if (r.state !== "idle") route({ op: "cancel" });
      }
    }
  });
  ratsnest(); say({ fn: "counts" }, eng.counts());
  fs.writeFileSync(prefix + ".commands.jsonl", cmds.map((c) => JSON.stringify(c)).join("\n") + "\n");
  fs.writeFileSync(prefix + ".wasm.jsonl", answers.map((c) => JSON.stringify(c)).join("\n") + "\n");
  const commits = answers.filter((x) => x && x.changes).length;
  console.log(`${path.basename(board)}: ${sessions} sessions, ${cmds.length} commands, ${commits} routing commits`);
})().catch((e) => { console.error(e); process.exit(1); });
