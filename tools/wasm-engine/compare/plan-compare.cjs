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
//   JX_ENGINE_BIN   the native twin (default build/pcbnew/junction_engine);  ONLY=bga|retrace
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
  } catch (e) { if (!/could not load/.test(e.message)) throw e; console.log(`  skipped: ${e.message}`); }
}
console.log(`\n${checks} checks, ${fails} differences`);
process.exit(fails ? 1 : 0);
