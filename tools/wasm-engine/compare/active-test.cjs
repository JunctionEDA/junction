#!/usr/bin/env node
// ActiveRoute and Route Multiple Tracks on real boards: each demo board is stripped of its tracks, then
//   pairs   every pair of footprints that shares three or more connections is handed to active_route by reference;
//   guide   the same with a guide drawn between them;
//   follow  the bus is pulled half way as an open ended group (sketch_route open_end), then to its pads ("auto");
//   all     the whole board's open connections are handed to active_route at once;
//   vias    the same with vias allowed.
// (pcbnew/analysis/active_route.cpp and sketch_route.cpp, through the native twin junction_engine.)  The tracks it
// answers are put on the board and checked with the editor's own DRC: not one new clearance error, no short, no
// right angle, no via unless asked, and every connection it says it made is made.
//
//   node tools/wasm-engine/compare/active-test.cjs demos/pic_programmer/pic_programmer.kicad_pcb ...
//   ONLY=pairs|guide|follow|all|vias   VERBOSE=1   MAX=6 (buses per board)   JX_ENGINE_BIN
"use strict";
const fs = require("fs"), path = require("path"), os = require("os"), { spawnSync } = require("child_process");
const ROOT = path.join(__dirname, "..", "..", "..");
require(path.join(ROOT, "server", "static", "kicad-canvas.js"));
require(path.join(ROOT, "server", "static", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools;
const BIN = process.env.JX_ENGINE_BIN || path.join(ROOT, "build", "pcbnew", "junction_engine");
const ONLY = process.env.ONLY || "", VERBOSE = !!process.env.VERBOSE, MAX = +(process.env.MAX || 6);

function native(board, requests) {
  const lines = [JSON.stringify({ fn: "load", path: path.resolve(board) }), ...requests.map((r) => JSON.stringify({ fn: "analysis", request: r }))];
  const p = spawnSync(BIN, [], { input: lines.join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 30, env: { ...process.env, LC_ALL: "C.UTF-8" } });
  if (p.status !== 0 && !p.stdout) { if (process.env.KEEPIN) fs.writeFileSync(process.env.KEEPIN, lines.join("\n") + "\n"); throw new Error(`engine failed (status ${p.status}, signal ${p.signal}, ${p.error}): ` + (p.stderr || "").slice(-2000)); }
  const o = p.stdout.trim().split("\n").filter((l) => l.startsWith("{") || /^\d+$/.test(l));
  if (o[0] !== "1") throw new Error("engine could not load " + board + ": " + o[0]);
  if (o.length - 1 !== requests.length) throw new Error(`engine answered ${o.length - 1} of ${requests.length} (signal ${p.signal}): ` + (p.stderr || "").slice(-1500));
  return o.slice(1).map((l) => JSON.parse(l));
}
function stripped(text) {
  let out = "", from = 0, depth = 0, q = false;
  for (let k = 0; k < text.length; k++) {
    const ch = text[k];
    if (q) { if (ch === "\\") k++; else if (ch === '"') q = false; continue; }
    if (ch === '"') { q = true; continue; }
    if (ch === ")") { depth--; continue; }
    if (ch !== "(") continue;
    if (depth === 1 && /^\((segment|arc|via)[\s)]/.test(text.slice(k, k + 10))) {
      let d = 0, inq = false, e = k;
      for (; e < text.length; e++) { const c = text[e]; if (inq) { if (c === "\\") e++; else if (c === '"') inq = false; } else if (c === '"') inq = true; else if (c === "(") d++; else if (c === ")" && --d === 0) break; }
      out += text.slice(from, k); from = e + 1; k = e; continue;
    }
    depth++;
  }
  return out + text.slice(from);
}

let fails = 0, checks = 0;
const refOf = (node) => { for (const p of K.kids(node, "property")) if (p[1] === "Reference") return String(p[2]); return ""; };
const fail = (msg) => { fails++; console.log("    FAIL " + msg); };
const BAD = new Set(["clearance", "copper_edge_clearance", "shorting_items", "tracks_crossing", "hole_clearance", "track_self_crossing"]);
// (a track over a pour is the filler's to clear: the stored fill of the stripped board is stale by design)
const bad = (doc, S) => P.drc(doc, S, { unconnected: false }).filter((m) => BAD.has(m.code) && !/zone clearance/.test(m.text || "") && !(m.ids || []).some((i) => { const it = doc.items.get(i); return it && it.kind === "zone"; }));
const netObj = (table, name) => (name ? table.byName.get(name) || { code: 0, name } : null);
function lay(doc, items) {
  const table = P.netTable(doc);
  for (const i of items) K.createItem(doc, i.kind === "via" ? P.viaNode(doc, i.x, i.y, i.size, i.drill, netObj(table, i.netName), i.span && i.span.length ? i.span : null)
    : P.segmentNode(doc, [i.x1, i.y1], [i.x2, i.y2], i.width, i.layer, netObj(table, i.netName)));
}
// no corner of 90 degrees or sharper between two tracks of a net that meet end to end
function sharp(items, pads0) {
  const at = new Map(); let n = 0; const pads = new Set(pads0); const vias = new Set(); for (const i of items) if (i.kind === "via") vias.add(`${i.x.toFixed(4)},${i.y.toFixed(4)}`); for (const i of items) if (i.kind === "via") pads.add(`${i.x.toFixed(4)},${i.y.toFixed(4)}`);
  for (const i of items) { if (i.kind === "via") continue; for (const [x, y, ox, oy] of [[i.x1, i.y1, i.x2, i.y2], [i.x2, i.y2, i.x1, i.y1]]) { const k = `${i.netName}|${i.layer}|${x.toFixed(4)},${y.toFixed(4)}`; (at.get(k) || at.set(k, []).get(k)).push([ox - x, oy - y]); } }
  for (const [key, v] of at) { const xy = key.slice(key.lastIndexOf("|") + 1); if (v.length !== 2 || pads.has(xy) || (pads0.inPad && pads0.inPad(...xy.split(",").map(Number)))) continue; /* the way a track ends inside a pad is no corner */ for (let a = 0; a < v.length; a++) for (let b = a + 1; b < v.length; b++) {
    const la = Math.hypot(v[a][0], v[a][1]), lb = Math.hypot(v[b][0], v[b][1]); if (la < 0.3 || lb < 0.3) continue;
    // (a track that ends on the rim of a via: the short piece to the via's centre lies in the via's own copper)
    const [cx, cy] = xy.split(",").map(Number); if ([[v[a], la], [v[b], lb]].some(([d, l]) => l < 0.7 && vias.has(`${(cx + d[0]).toFixed(4)},${(cy + d[1]).toFixed(4)}`))) continue;   // (the autorouter's last step onto the middle of a pad)
    const cos = (v[a][0] * v[b][0] + v[a][1] * v[b][1]) / (la * lb); if (cos > -1e-3 && cos < 0.999) { n++; if (VERBOSE) console.log("      sharp at " + key); }   // the angle between the two legs is 90 degrees or less
  } }
  return n;
}

function setup(text, pro) {
  const S = P.designSettings(pro); const doc0 = K.parseDoc(text, "kicad_pcb");
  const table = P.netTable(doc0); const poured = new Set();
  for (const it of doc0.items.values()) if (it.kind === "zone") { const k = table.key(P.netOf(it.node)); if (k) poured.add(k); }
  const pairs = new Map(); const padAt = new Set(); const padBox = []; for (const l of P.ratsnest(doc0)) for (const p of [l.a, l.b]) padAt.add(`${p[0].toFixed(4)},${p[1].toFixed(4)}`);
  for (const it of doc0.items.values()) { if (it.kind !== "footprint") continue; for (const p of P.padsOf(it)) padBox.push([p.x, p.y, Math.max(p.w, p.h) / 2 + 0.05]); }
  padAt.inPad = (x, y) => padBox.some((b) => Math.hypot(x - b[0], y - b[1]) <= b[2]);
  for (const l of P.ratsnest(doc0)) {
    if (poured.has(l.net) || !l.ids || l.ids[0] === l.ids[1]) continue;
    const key = l.ids[0] < l.ids[1] ? l.ids[0] + "|" + l.ids[1] : l.ids[1] + "|" + l.ids[0]; const flip = !(l.ids[0] < l.ids[1]);
    const e = pairs.get(key) || pairs.set(key, { ids: key.split("|"), nets: new Set(), a: [], b: [] }).get(key);
    if (e.nets.has(l.net)) continue; e.nets.add(l.net); e.a.push(flip ? l.b : l.a); e.b.push(flip ? l.a : l.b);
  }
  const refs = new Map(); const seen = new Map(); for (const it of doc0.items.values()) if (it.kind === "footprint") { const r = refOf(it.node); refs.set(it.id, r); seen.set(r, (seen.get(r) || 0) + 1); }
  // (a reference two footprints share names neither)
  const buses = Array.from(pairs.values()).filter((e) => e.nets.size >= 3 && e.ids.every((i) => refs.get(i) && seen.get(refs.get(i)) === 1 && !/\*/.test(refs.get(i)))).sort((x, y) => y.nets.size - x.nets.size).slice(0, MAX);
  for (const b of buses) b.refs = b.ids.map((i) => refs.get(i));
  return { S, buses, padAt, open: P.ratsnest(doc0).length };
}
const mid = (ps) => [ps.reduce((s, p) => s + p[0], 0) / ps.length, ps.reduce((s, p) => s + p[1], 0) / ps.length];
const openOf = (doc) => P.ratsnest(doc).length;
/** Lay the answer on a fresh copy and check it; returns how many connections it closed. */
function judge(board, text, env, r, what, o = {}) {
  checks++;
  const doc = K.parseDoc(text, "kicad_pcb"); const before = bad(doc, env.S).length; const open0 = openOf(doc);
  if (r.error && !(r.items && r.items.length)) { if (VERBOSE) console.log(`    ${what}: ${r.error}`); return 0; }
  const per = (d) => { const m = new Map(); for (const l of P.ratsnest(d)) m.set(l.net, (m.get(l.net) || 0) + 1); return m; }; const per0 = per(doc);
  lay(doc, r.items || []); const after = bad(doc, env.S); const closed = open0 - openOf(doc);
  if (VERBOSE && !o.open && closed < r.routed) { const per1 = per(doc); const nets = new Set((r.items || []).map((i) => i.netName)); for (const n of nets) { const key = Array.from(per0.keys()).find((k) => String(k) === n || String(k).endsWith(n)) ; console.log(`      ${n}: open ${per0.get(key)} -> ${per1.get(key) || 0}`); } if (process.env.ITEMS) for (const i of r.items) console.log("        " + (i.kind === "via" ? `via ${i.netName} ${i.x},${i.y}` : `${i.netName} ${i.layer} ${i.x1},${i.y1} -> ${i.x2},${i.y2} w${i.width}`)); }
  if (after.length > before) fail(`${path.basename(board)} ${what}: ${after.length - before} new DRC errors: ` + after.slice(0, 4).map((m) => `${m.code} at ${(+m.x).toFixed(2)},${(+m.y).toFixed(2)} ${m.text || ""}`).join("; "));
  const s = sharp(r.items || [], env.padAt); if (s) fail(`${path.basename(board)} ${what}: ${s} corner(s) of 90 degrees or sharper`);
  if (!o.open && closed < r.routed) fail(`${path.basename(board)} ${what}: says ${r.routed} routed but only ${closed} connections closed`);
  if (!o.vias && (r.items || []).some((i) => i.kind === "via")) fail(`${path.basename(board)} ${what}: placed a via without being allowed to`);
  if (o.layers) { const off = (r.items || []).filter((i) => i.kind !== "via" && !o.layers.includes(i.layer)); if (off.length) fail(`${path.basename(board)} ${what}: ${off.length} tracks on a layer that was not allowed (${off[0].layer})`); }
  return closed;
}

function pairsBoard(board, text, pro) {
  const env = setup(text, pro); if (!env.buses.length) { console.log("  no bus of three or more nets between two footprints"); return; }
  const reqs = env.buses.map((e) => ({ kind: "active_route", refs: e.refs }));
  const infos = native(board, reqs.map((r) => ({ ...r, info: true })));
  const t0 = Date.now(); const res = native(board, reqs); const dt = Date.now() - t0; let routed = 0, total = 0, groups = 0;
  res.forEach((r, k) => {
    const n = (infos[k].connections || []).length; if (n < env.buses[k].nets.size) fail(`${path.basename(board)} ${env.buses[k].refs.join("-")}: info lists ${n} connections, the ratsnest has ${env.buses[k].nets.size}`);
    if (r.total !== n) fail(`${path.basename(board)} ${env.buses[k].refs.join("-")}: routes ${r.total} connections, info listed ${n}`);
    judge(board, text, env, r, `pair ${env.buses[k].refs.join("-")}`); total += r.total || 0; routed += r.routed || 0; groups += (r.groups || []).length;
    if (VERBOSE) console.log(`    ${env.buses[k].refs.join("-")}: ${r.routed}/${r.total} in ${(r.groups || []).map((g) => `${g.routed}/${g.total}@${g.layer}`).join(" ")}; ${(r.failed || []).map((f) => f.net + ": " + f.reason).slice(0, 3).join(" | ")}`);
  });
  console.log(`  pairs: ${env.buses.length} footprint pairs, ${routed}/${total} connections routed in ${groups} groups, ${dt} ms`);
}

function guideBoard(board, text, pro) {
  const env = setup(text, pro); if (!env.buses.length) return;
  const reqs = env.buses.map((e) => { const a = mid(e.a), b = mid(e.b); return { kind: "active_route", refs: e.refs, guide: [a, b], layers: ["F.Cu"] }; });
  if (process.env.REQS) fs.writeFileSync(process.env.REQS, JSON.stringify(reqs.map((r, k) => [env.buses[k].refs.join("-"), r])));
  const res = native(board, reqs); let routed = 0, total = 0;
  res.forEach((r, k) => { judge(board, text, env, r, `guide ${env.buses[k].refs.join("-")}`, { layers: ["F.Cu"] }); total += r.total || 0; routed += r.routed || 0; if ((r.groups || []).length > 1 && !(r.failed || []).length && VERBOSE) console.log(`    guide ${env.buses[k].refs.join("-")}: ${r.groups.length} groups`); });
  console.log(`  guide: ${routed}/${total} connections routed along a guide on F.Cu`);
}

function followBoard(board, text, pro) {
  const env = setup(text, pro); if (!env.buses.length) return;
  const reqs = [];
  for (const e of env.buses) {
    const a = mid(e.a), b = mid(e.b), h = [a[0] + 0.5 * (b[0] - a[0]), a[1] + 0.5 * (b[1] - a[1])]; const from = {}; Array.from(e.nets).forEach((n, i) => { from[n] = [e.a[i]]; });
    reqs.push({ kind: "sketch_route", mode: "auto", nets: Array.from(e.nets), from, path: [h], open_end: true, finish: false });       // the preview while the cursor is half way
    reqs.push({ kind: "sketch_route", mode: "auto", nets: Array.from(e.nets), from, path: [h], open_end: "auto", vias: false });        // finished there: stays open
    reqs.push({ kind: "sketch_route", mode: "auto", nets: Array.from(e.nets), from, path: [h, b], open_end: "auto", vias: false });     // finished at the pads: joins
  }
  if (process.env.REQS) fs.writeFileSync(process.env.REQS, JSON.stringify(reqs));
  const t0 = Date.now(); const res = native(board, reqs); const dt = Date.now() - t0; let lanes = 0, total = 0, joined = 0, stay = 0;
  env.buses.forEach((e, k) => {
    const [pre, open, shut] = res.slice(3 * k, 3 * k + 3); const name = e.refs.join("-");
    judge(board, text, env, pre, `follow ${name} preview`, { open: true }); judge(board, text, env, open, `follow ${name} stop`, { open: true });
    const far = Math.hypot(mid(e.a)[0] - mid(e.b)[0], mid(e.a)[1] - mid(e.b)[1]) / 2;   // (a short bus has its far pads within reach of the half way point)
    if (far > 15 && (open.items || []).length && open.open_end !== true) fail(`${path.basename(board)} follow ${name}: stopped half way but did not stay open`);
    if ((shut.items || []).length && shut.open_end !== false) fail(`${path.basename(board)} follow ${name}: ended at the pads but stayed open`);
    judge(board, text, env, shut, `follow ${name} join`);
    total += e.nets.size; lanes += (pre.members || []).filter((m) => m.lane).length; stay += open.routed || 0; joined += shut.routed || 0;
    if (VERBOSE) console.log(`    ${name}: preview ${(pre.members || []).filter((m) => m.lane).length}/${e.nets.size} lanes, stop ${open.routed}/${open.total}, join ${shut.routed}/${shut.total}`);
  });
  console.log(`  follow: ${lanes}/${total} lanes in the preview, ${stay} laid open ended, ${joined} joined to the pads, ${(dt / reqs.length).toFixed(0)} ms a call`);
}

function allBoard(board, text, pro) {
  const env = setup(text, pro);
  const [info] = native(board, [{ kind: "active_route", info: true }]);
  const t0 = Date.now(); const [r] = native(board, [{ kind: "active_route", time_ms: 60000 }]); const dt = Date.now() - t0;
  if (r.total !== (info.connections || []).length) fail(`${path.basename(board)} all: routes ${r.total}, info listed ${(info.connections || []).length}`);
  const closed = judge(board, text, env, r, "all");
  console.log(`  all: ${r.routed}/${r.total} connections (the ratsnest has ${env.open} with the pours'), ${closed} closed, ${(r.groups || []).length} groups (largest ${Math.max(0, ...(r.groups || []).map((g) => g.total))}), ${r.segments} tracks, ${dt} ms`);
}

function viasBoard(board, text, pro) {
  const env = setup(text, pro);
  const t0 = Date.now(); const [r] = native(board, [{ kind: "active_route", vias: true, time_ms: 60000 }]); const dt = Date.now() - t0;
  const closed = judge(board, text, env, r, "vias", { vias: true });
  console.log(`  vias: ${r.routed}/${r.total} connections with vias allowed, ${closed} closed, ${r.vias} vias, ${dt} ms`);
}

for (let board of process.argv.slice(2)) {
  console.log(board);
  const proFile = board.replace(/\.kicad_pcb$/, ".kicad_pro"); const pro = fs.existsSync(proFile) ? fs.readFileSync(proFile, "utf8") : null;
  const tmp = path.join(os.tmpdir(), "jx-active-" + path.basename(board)); const text = stripped(fs.readFileSync(board, "utf8")); fs.writeFileSync(tmp, text);
  if (pro) fs.copyFileSync(proFile, tmp.replace(/\.kicad_pcb$/, ".kicad_pro"));
  for (const [name, fn] of [["pairs", pairsBoard], ["guide", guideBoard], ["follow", followBoard], ["all", allBoard], ["vias", viasBoard]]) {
    if (ONLY && ONLY !== name) continue;
    try { fn(tmp, text, pro); } catch (e) { checks++; fail(`${board} ${name}: ${e.stack || e.message}`); }
  }
}
console.log(`\n${checks} checks, ${fails} failures`);
process.exit(fails ? 1 : 0);
