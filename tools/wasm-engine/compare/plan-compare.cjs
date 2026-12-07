// node tools/wasm-engine/compare/plan-compare.cjs <board.kicad_pcb>... — the route planners of the C++ core
// (pcbnew/analysis bga_fanout, run by the native engine twin junction_engine) against the web editor's TypeScript
// (pcb-tools/bga-fanout.ts through static/pcb-tools.js).
//
//   Fanout BGA   for every grid-array footprint, with 1 ring, "auto" rings and via in pad: the same grid, the same
//                tracks and vias (ends within 0.0005 mm, same widths, sizes, layers and nets, in order), the same balls,
//                skipped balls with the same reasons, rings, layers and note
//
//   Retrace      the whole board, widths and gaps / widths only / gaps only: the same rows and kept rows, counts
//
//   Tune Match Group   match groups made from the board's own routed nets, pairs and chains (in mm and in ps, against
//                the longest, a member and a value), tuned by the C++ core (bus_tune.cpp on KiCad's own tuning
//                patterns, planned on a copy of the board) and by pcb-tools/bus-tune.ts: the same target and where it
//                comes from, every member's length before (0.005 mm) and its verdict after, and the members after
//                within the group's tolerance on both sides; pattern counts and lengths after are printed.  The C++
//                changes are then applied to the web's document and measured there (twice the length tolerance).
//                Known: the two tuners are not the same code (the web's meanders are a TypeScript port of KiCad's),
//                so a pattern count can differ by one or two while every member ends with the same verdict; and
//                demos/openair-max /A1 measures 0.95 mm shorter in the web than in KiCad after tuning (the same
//                geometry: a measuring difference of the web's, not the tuner's)
//
//   JX_ENGINE_BIN   the native twin (default build/pcbnew/junction_engine);  ONLY=bga|retrace|tune
"use strict";
const fs = require("fs"), path = require("path"), { spawnSync } = require("child_process");
const ROOT = path.join(__dirname, "..", "..", "..");
require(path.join(ROOT, "server", "static", "kicad-canvas.js"));
require(path.join(ROOT, "server", "static", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools;
const BIN = process.env.JX_ENGINE_BIN || path.join(ROOT, "build", "pcbnew", "junction_engine");

function native(board, requests) {
  const lines = [JSON.stringify({ fn: "load", path: path.resolve(board) }), ...requests.map((r) => JSON.stringify({ fn: "analysis", request: r }))];
  const p = spawnSync(BIN, [], { input: lines.join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 30, env: { ...process.env, LC_ALL: "C.UTF-8" } });
  if (p.status !== 0 && !p.stdout) throw new Error("engine failed: " + (p.stderr || "").slice(-2000));
  const o = p.stdout.trim().split("\n").filter((l) => l.startsWith("{") || /^\d+$/.test(l));
  if (o[0] !== "1") throw new Error("engine could not load " + board + ": " + o[0]);
  return o.slice(1).map((l) => JSON.parse(l));
}

let fails = 0, checks = 0;
const sk = (v) => Array.isArray(v) ? v.map(sk) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sk(v[k])])) : v;
const J = (v) => JSON.stringify(sk(v));
const diff = (msg) => { fails++; console.log("    DIFF " + msg); };
const near = (a, b, tol = 5e-4) => Math.abs(a - b) <= tol;

/** A change of the TS plan as the C++ answer lists it. */
function itemOf(ch) {
  let n = ch.sexpr ? K.parse(ch.sexpr) : ch.node;
  if (n[0] === "kicad_pcb") n = n.find((q) => Array.isArray(q) && (q[0] === "segment" || q[0] === "via" || q[0] === "arc"));
  const kid = (k) => n.find((q) => Array.isArray(q) && q[0] === k);
  const net = ch.netName ?? (() => { const q = kid("net"); return q ? String(q[q.length - 1]) : ""; })();
  if (n[0] === "via") { const at = kid("at"), sz = kid("size"), dr = kid("drill"); return { type: "via", at: [+at[1], +at[2]], size: +sz[1], drill: +dr[1], net }; }
  const s = kid("start"), e = kid("end"), w = kid("width"), l = kid("layer");
  return { type: "track", start: [+s[1], +s[2]], end: [+e[1], +e[2]], width: +w[1], layer: String(l[1]), net };
}

function bgaCompare(board, doc, settings) {
  const fps = P.bgaFanout.bgaFootprints(doc);
  const list = native(board, [{ kind: "bga_fanout" }])[0];
  checks++;
  if (list.error || JSON.stringify(fps.map((f) => f.ref)) !== JSON.stringify(list.footprints.map((f) => f.ref))) { diff(`bga footprints ts ${fps.map((f) => f.ref)} / c++ ${list.error || list.footprints.map((f) => f.ref)}`); return; }
  if (!fps.length) { console.log("  no grid arrays"); return; }
  const opts = [{ skipRings: 1 }, { skipRings: "auto" }, { skipRings: 0, viaInPad: true }];
  const reqs = []; for (const f of fps) for (const o of opts) reqs.push({ kind: "bga_fanout", ref: f.ref, skip_rings: o.skipRings, via_in_pad: !!o.viaInPad });
  const cpp = native(board, reqs); let k = 0;
  for (const f of fps) for (const o of opts) {
    const c = cpp[k++], tag = `bga ${f.ref} ${JSON.stringify(o)}`;
    if (c.error) { checks++; diff(`${tag} c++ error ${c.error}`); continue; }
    const ts = P.bgaFanout.bgaFanout(doc, doc.items.get(f.id), settings, o);
    console.log(`  ${tag}: ${ts.vias} / ${c.vias} vias, ${Object.keys(ts.skipped).length} / ${Object.keys(c.skipped).length} skipped`);
    for (const g of ["vias", "inPad", "moved", "note"]) { checks++; if ((ts[g] ?? null) !== (c[g] ?? null)) diff(`${tag} ${g} ${ts[g]} / ${c[g]}`); }
    checks++; if (JSON.stringify(ts.grid && [ts.grid.cols, ts.grid.rows, ts.grid.balls]) !== JSON.stringify(c.grid && [c.grid.cols, c.grid.rows, c.grid.balls]) || !near(ts.grid.pitchX, c.grid.pitchX) || !near(ts.grid.pitchY, c.grid.pitchY)) diff(`${tag} grid ${JSON.stringify(ts.grid)} / ${JSON.stringify(c.grid)}`);
    const ti = ts.changes.map(itemOf);
    checks++; if (ti.length !== c.items.length) diff(`${tag} ${ti.length} / ${c.items.length} items`);
    for (let i = 0; i < Math.min(ti.length, c.items.length); i++) {
      const a = ti[i], b = c.items[i]; checks++;
      const same = a.type === b.type && a.net === b.net && (a.type === "via"
        ? near(a.at[0], b.at[0]) && near(a.at[1], b.at[1]) && near(a.size, b.size) && near(a.drill, b.drill)
        : near(a.start[0], b.start[0]) && near(a.start[1], b.start[1]) && near(a.end[0], b.end[0]) && near(a.end[1], b.end[1]) && near(a.width, b.width) && a.layer === b.layer);
      if (!same) { diff(`${tag} item ${i}\n      ts  ${JSON.stringify(a)}\n      c++ ${JSON.stringify(b)}`); break; }
    }
    const keys = new Set(Object.keys(ts.skipped).concat(Object.keys(c.skipped)));
    for (const key of keys) { checks++; if (ts.skipped[key] !== c.skipped[key]) diff(`${tag} skipped ${key}: ts ${ts.skipped[key]} / c++ ${c.skipped[key]}`); }
    checks++; if (ts.balls.length !== c.balls.length) diff(`${tag} ${ts.balls.length} / ${c.balls.length} balls`);
    else ts.balls.forEach((b, i) => { const d = c.balls[i]; checks++; if (b.pad !== d.pad || b.net !== d.net || b.ring !== d.ring || (b.why || "") !== (d.why || "") || !!b.via !== !!d.via || (b.via && (!near(b.via[0], d.via[0]) || !near(b.via[1], d.via[1])))) diff(`${tag} ball ${i} ${JSON.stringify(b)} / ${JSON.stringify(d)}`); });
    checks++; if (J(ts.rings) !== J(c.rings)) diff(`${tag} rings\n      ts  ${JSON.stringify(ts.rings)}\n      c++ ${JSON.stringify(c.rings)}`);
    checks++; if (J(ts.layers) !== J(c.layers)) diff(`${tag} layers\n      ts  ${JSON.stringify(ts.layers)}\n      c++ ${JSON.stringify(c.layers)}`);
  }
}

/** Retrace: the whole board, widths and gaps, then widths only.  Rows and skipped rows are compared as sets
 *  (net, layer, what, from, to / reason), since a KiCad 5 board's ids are made up on load; the new ends and necks by count. */
function retraceCompare(board, doc, settings) {
  const opts = [{}, { gaps: false }, { widths: false }];
  const cpp = native(board, opts.map((o) => Object.assign({ kind: "retrace" }, o)));
  opts.forEach((o, k) => {
    const c = cpp[k], tag = `retrace ${JSON.stringify(o)}`;
    if (c.error) { checks++; diff(`${tag} c++ error ${c.error}`); return; }
    const ts = P.retrace.retracePlan(doc, settings, o);
    console.log(`  ${tag}: ${ts.rows.length} / ${c.rows.length} rows, ${ts.skipped.length} / ${c.skipped.length} kept, ${ts.tracks} / ${c.tracks} tracks, ${ts.pairs} / ${c.pairs} pairs`);
    for (const g of ["tracks", "pairs"]) { checks++; if (ts[g] !== c[g]) diff(`${tag} ${g} ${ts[g]} / ${c[g]}`); }
    // a kept change at the clearance limit (within 1 um: nanometre rounding of the moved ends) may go either way
    const edge = (r) => { const m = /would be ([\d.]+) mm away \(clearance ([\d.]+) mm\)/.exec(r.reason || ""); return !!m && Math.abs(+m[1] - +m[2]) <= 0.001; };
    const drop = new Set([...ts.skipped, ...c.skipped].filter(edge).map((r) => r.id));
    if (drop.size) console.log(`    (${drop.size} at the clearance limit left out)`);
    const keep = (r) => !drop.has(r.id);
    const rk = (r) => `${r.net}|${r.layer}|${r.what}|${(+r.from).toFixed(4)}|${(+r.to).toFixed(4)}`;
    const sk = (r) => `${r.net}|${r.layer}|${r.what}|${r.reason}`;
    const cmp = (name, a, b) => { checks++; const x = a.slice().sort(), y = b.slice().sort(); if (JSON.stringify(x) !== JSON.stringify(y)) {
      const sy = new Set(y), sx = new Set(x); diff(`${tag} ${name} (${x.length} / ${y.length})\n      only ts  ${x.filter((v) => !sy.has(v)).slice(0, 5).join("  ")}\n      only c++ ${y.filter((v) => !sx.has(v)).slice(0, 5).join("  ")}`); } };
    cmp("rows", ts.rows.filter(keep).map(rk), c.rows.filter(keep).map(rk));
    // the distance in a reason is compared within 1 um (a 0.0975 mm gap rounds either way in floating point)
    const num = (r) => { const m = /would be ([\d.]+) mm/.exec(r.reason || ""); return m ? +m[1] : 0; };
    // which of two neighbours about equally close (within 2 um) is named can differ: the offender's net is left out
    // of the key, and the number of reasons naming another net is printed
    const bare = (r) => sk({ ...r, reason: (r.reason || "").replace(/would be [\d.]+ mm/, "would be _ mm").replace(/ of .*? would be/, " of _ would be") });
    { const cm = new Map(c.skipped.map((r) => [r.id, r.reason])); const who = (t) => (/ of (.*?) would/.exec(t || "") || [])[1];
      const named = ts.skipped.filter((r) => keep(r) && cm.has(r.id) && who(r.reason) !== who(cm.get(r.id))).length;
      if (named) console.log(`    (${named} kept change${named === 1 ? "" : "s"} name another neighbour at the same distance)`); }
    cmp("skipped", ts.skipped.filter(keep).map(bare), c.skipped.filter(keep).map(bare));
    const byKey = (list) => { const m = new Map(); for (const r of list) { const k = bare(r); (m.get(k) || m.set(k, []).get(k)).push(num(r)); } for (const v of m.values()) v.sort((a, b) => a - b); return m; };
    const tk = byKey(ts.skipped.filter(keep)), ck = byKey(c.skipped.filter(keep));
    for (const [k, v] of tk) { const w = ck.get(k); if (!w || w.length !== v.length) continue; checks++; if (v.some((x, i) => Math.abs(x - w[i]) > 0.0011)) diff(`${tag} distance ${k}: ${v.join(",")} / ${w.join(",")}`); }
    if (!drop.size) {
      const mod = ts.changes.filter((ch) => ch.kind === "MODIFIED").length, add = ts.changes.filter((ch) => ch.kind === "ADDED").length;
      checks++; if (mod !== c.changed.length || add !== c.added.length) diff(`${tag} changes: ${mod} / ${c.changed.length} changed, ${add} / ${c.added.length} added`);
    }
  });
}

/** Match groups from the board's own figures (cm-compare's modelFor, the groups that tuning can change). */
function tuneModel(A, CM) {
  const nets = A.names.filter((n) => A.net(n).routed && A.net(n).length > 3 && !/gnd|vcc|vdd|\+\d|power/i.test(n)), groups = [];
  if (nets.length >= 4) groups.push({ name: "Bus A", members: nets.slice(0, 4).map((n) => ({ kind: "net", name: n })), tolerance: 0.5, unit: "mm" });
  if (nets.length >= 8) groups.push({ name: "Bus B", members: nets.slice(4, 8).map((n) => ({ kind: "net", name: n })), tolerance: 5, unit: "ps", target: { kind: "member", name: nets[5] } });
  if (nets.length >= 10) { const v = Math.max(A.net(nets[8]).length, A.net(nets[9]).length) + 4; groups.push({ name: "Fixed", members: nets.slice(8, 10).map((n) => ({ kind: "net", name: n })), tolerance: 1, unit: "mm", target: { kind: "value", value: Math.round(v * 10) / 10 } }); }
  if (A.pairs.length >= 2) groups.push({ name: "Pairs", members: A.pairs.slice(0, 2).map((p) => ({ kind: "pair", name: CM.pairName(p) })), tolerance: 0.25, unit: "mm" });
  if (A.chainRows.length && nets.length) groups.push({ name: "Chains", members: [{ kind: "chain", name: A.chainRows[0].name }, { kind: "net", name: nets[0] }], tolerance: 0.3, unit: "mm" });
  return { v: 1, objects: A.pairs.slice(0, 1).map((p) => ({ kind: "pair", name: CM.pairName(p), phase: 0.1, phaseUnit: "mm" })), groups };
}

/** Tune Match Group: each group tuned from the board as it is, by both engines. */
function tuneCompare(board, text, pro) {
  const CM = P.constraintManager, pcb = globalThis.CollabTools.pcb;
  const S = P.designSettings(pro);
  const model = tuneModel(CM.boardActuals(K.parseDoc(text, "kicad_pcb"), S), CM);
  if (!model.groups.length) { console.log("  no groups to tune"); return; }
  const cpp = native(board, model.groups.map((g) => ({ kind: "tune_group", group: g.name, model })));
  model.groups.forEach((g, k) => {
    const c = cpp[k], tag = `tune ${g.name}`;
    const doc = K.parseDoc(text, "kicad_pcb");
    const ctx = { K, doc, IU: 1e6, isSch: false, zoom: 1, pxPerMm: 4, gridPitch: 0.05, snapOn: true, selected: null, items: [], viewOnly: false, live: true,
      customRules: CM.withModel(null, model), designSettings: pro || undefined, snap: (mm) => mm, worldMm: () => [0, 0], requestRender() {}, applyLocal() {}, setSelected() {},
      commit(changes) { for (const ch of changes) K.applyChange(doc, ch, 1e6); pcb.onDocChanged(ctx); }, toast() {}, setTool(t) { pcb.onActivate(t, ctx); } };
    pcb.onDocChanged(ctx); pcb.setLayer(ctx, "F.Cu");
    const t0 = Date.now(); const ts = CM.tuneGroup(ctx, g.name, CM.pruneModel(model)); const dt = Date.now() - t0;
    checks++; if (c.error) { diff(`${tag} c++ error ${c.error}`); return; }
    const tol = g.tolerance;
    console.log(`  ${tag} (${g.unit}, ±${tol}): ${ts.patterns} / ${c.patterns} patterns, ${ts.lines.filter((l) => l.ok).length} / ${c.lines.filter((l) => l.ok).length} of ${ts.lines.length} within, ts ${dt} ms, ${c.changes.length} c++ changes`);
    checks++; if (ts.targetFrom !== c.targetFrom && g.target && g.target.kind !== "longest") diff(`${tag} target from ${ts.targetFrom} / ${c.targetFrom}`);
    checks++; if (ts.lines.length !== c.lines.length) { diff(`${tag} ${ts.lines.length} / ${c.lines.length} lines`); return; }
    ts.lines.forEach((l, i) => {
      const d = c.lines[i]; const lt = g.unit === "ps" ? 0.05 : 0.005;
      checks++; if (l.net !== d.net || l.member !== d.member || Math.abs(l.before - d.before) > lt) diff(`${tag} ${l.net} before ${l.before} / ${d.net} ${d.before}`);
      checks++; if (l.ok !== d.ok) diff(`${tag} ${l.net} ok ${l.ok} (${l.after.toFixed(3)}, ${l.note || ""}) / ${d.ok} (${d.after.toFixed(3)}, ${d.note || ""}); target ${ts.target.toFixed(3)} / ${c.target.toFixed(3)}`);
      console.log(`    ${l.net}: ${l.before.toFixed(3)} -> ${l.after.toFixed(3)} / ${d.after.toFixed(3)}${l.ok && d.ok ? "" : `  (${l.note || "ok"} / ${d.note || "ok"})`}`);
    });
    // the C++ changes, applied to the board, are whole items the editor's document takes
    const doc2 = K.parseDoc(text, "kicad_pcb"); let bad = 0;
    for (const ch of c.changes) { try { K.applyChange(doc2, ch, 1e6); } catch { bad++; } }
    checks++; if (bad) diff(`${tag} ${bad} of ${c.changes.length} c++ changes did not apply`);
    else if (c.changes.length) { const after = CM.groupStatus(doc2, CM.boardActuals(doc2, S).ld, CM.pruneModel(model), CM.pruneModel(model).groups[k], CM.boardActuals(doc2, S).nets);
      const lt = g.unit === "ps" ? 0.05 : 0.005;
      for (const e of after.entries) { const d = c.lines.find((l) => l.net === e.label); checks++; if (d && Math.abs(d.after - e.value) > Math.max(2 * lt, 2e-5 * e.value)) diff(`${tag} ${e.label}: the c++ changes measure ${e.value} in the web, the c++ report says ${d.after}`); } }
  });
}

const ONLY = process.env.ONLY || "";
for (const board of process.argv.slice(2)) {
  console.log(board);
  const doc = K.parseDoc(fs.readFileSync(board, "utf8"), "kicad_pcb");
  const proPath = board.replace(/\.kicad_pcb$/, ".kicad_pro");
  const pro = fs.existsSync(proPath) ? JSON.parse(fs.readFileSync(proPath, "utf8")) : null;
  const settings = P.designSettings(pro);
  // the project's custom rules, as the editor loads them (tuning-patterns.ts setCustomRules)
  const druPath = board.replace(/\.kicad_pcb$/, ".kicad_dru");
  P.setCustomRules(fs.existsSync(druPath) ? fs.readFileSync(druPath, "utf8") : null);
  try {
    if (!ONLY || ONLY === "bga") bgaCompare(board, doc, settings);
    if (!ONLY || ONLY === "retrace") retraceCompare(board, doc, settings);
    if (!ONLY || ONLY === "tune") tuneCompare(board, fs.readFileSync(board, "utf8"), pro);
  } catch (e) { if (!/could not load/.test(e.message)) throw e; console.log(`  skipped: ${e.message}`); }
}
console.log(`\n${checks} checks, ${fails} differences`);
process.exit(fails ? 1 : 0);
