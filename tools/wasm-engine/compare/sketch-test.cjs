#!/usr/bin/env node
// Sketch Route / Route Bus / Sketch Placement on real boards: each demo board is stripped of its tracks, then every
// pair of footprints that shares three or more connections gets a line sketched from one to the other and the engine
// (pcbnew/analysis/sketch_route.cpp, through the native twin junction_engine) routes the bus.  The tracks it answers
// are put on the board and checked with the editor's own DRC: not one new clearance error, no short, no right angle.
//
//   node tools/wasm-engine/compare/sketch-test.cjs demos/pic_programmer/pic_programmer.kicad_pcb ...
//   ONLY=route|place   VERBOSE=1   MAX=8 (buses per board)   JX_ENGINE_BIN
"use strict";
const fs = require("fs"), path = require("path"), os = require("os"), { spawnSync } = require("child_process");
const ROOT = path.join(__dirname, "..", "..", "..");
require(path.join(ROOT, "server", "static", "kicad-canvas.js"));
require(path.join(ROOT, "server", "static", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools;
const BIN = process.env.JX_ENGINE_BIN || path.join(ROOT, "build", "pcbnew", "junction_engine");
const ONLY = process.env.ONLY || "", VERBOSE = !!process.env.VERBOSE, MAX = +(process.env.MAX || 8);

function native(board, requests) {
  const lines = [JSON.stringify({ fn: "load", path: path.resolve(board) }), ...requests.map((r) => JSON.stringify({ fn: "analysis", request: r }))];
  const p = spawnSync(BIN, [], { input: lines.join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 30, env: { ...process.env, LC_ALL: "C.UTF-8" } });
  if (p.status !== 0 && !p.stdout) throw new Error("engine failed: " + (p.stderr || "").slice(-2000));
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
  const at = new Map(); let n = 0; const pads = new Set(pads0); for (const i of items) if (i.kind === "via") pads.add(`${i.x.toFixed(4)},${i.y.toFixed(4)}`);
  for (const i of items) { if (i.kind === "via") continue; for (const [x, y, ox, oy] of [[i.x1, i.y1, i.x2, i.y2], [i.x2, i.y2, i.x1, i.y1]]) { const k = `${i.netName}|${i.layer}|${x.toFixed(4)},${y.toFixed(4)}`; (at.get(k) || at.set(k, []).get(k)).push([ox - x, oy - y]); } }
  for (const [key, v] of at) { const xy = key.slice(key.lastIndexOf("|") + 1); if (v.length !== 2 || pads.has(xy) || (pads0.inPad && pads0.inPad(...xy.split(",").map(Number)))) continue; /* the way a track ends inside a pad is no corner */ for (let a = 0; a < v.length; a++) for (let b = a + 1; b < v.length; b++) {
    const la = Math.hypot(v[a][0], v[a][1]), lb = Math.hypot(v[b][0], v[b][1]); if (la < 0.3 || lb < 0.3) continue;   // (the autorouter's last step onto the middle of a pad)
    const cos = (v[a][0] * v[b][0] + v[a][1] * v[b][1]) / (la * lb); if (cos > -1e-3 && cos < 0.999) { n++; if (VERBOSE) console.log("      sharp at " + key); }   // the angle between the two legs is 90 degrees or less
  } }
  return n;
}

function routeBoard(board, text, pro) {
  const S = P.designSettings(pro);
  const doc0 = K.parseDoc(text, "kicad_pcb");
  // buses: footprint pairs with three or more open connections between them (no poured nets)
  const table = P.netTable(doc0); const poured = new Set();
  for (const it of doc0.items.values()) if (it.kind === "zone") { const k = table.key(P.netOf(it.node)); if (k) poured.add(k); }
  const pairs = new Map(); const padAt = new Set(); const padBox = []; for (const l of P.ratsnest(doc0)) for (const p of [l.a, l.b]) padAt.add(`${p[0].toFixed(4)},${p[1].toFixed(4)}`);
  for (const it of doc0.items.values()) { if (it.kind !== "footprint") continue; const at = K.kid(it.node, "at"); const fr = (at[3] || 0) * Math.PI / 180; for (const pd of K.kids(it.node, "pad")) { const pa = K.kid(pd, "at"); const sz = K.kid(pd, "size"); padBox.push([at[1] + pa[1] * Math.cos(fr) + pa[2] * Math.sin(fr), at[2] - pa[1] * Math.sin(fr) + pa[2] * Math.cos(fr), Math.max(sz[1], sz[2]) / 2]); } }
  padAt.inPad = (x, y) => padBox.some((b) => Math.hypot(x - b[0], y - b[1]) <= b[2]);
  for (const l of P.ratsnest(doc0)) {
    if (poured.has(l.net) || !l.ids || l.ids[0] === l.ids[1]) continue;
    const key = l.ids[0] < l.ids[1] ? l.ids[0] + "|" + l.ids[1] : l.ids[1] + "|" + l.ids[0]; const flip = !(l.ids[0] < l.ids[1]);
    const e = pairs.get(key) || pairs.set(key, { nets: new Set(), a: [], b: [] }).get(key);
    if (e.nets.has(l.net)) continue; e.nets.add(l.net); e.a.push(flip ? l.b : l.a); e.b.push(flip ? l.a : l.b);
  }
  const buses = Array.from(pairs.values()).filter((e) => e.nets.size >= 3).sort((x, y) => y.nets.size - x.nets.size).slice(0, MAX);
  const mid = (ps) => [ps.reduce((s, p) => s + p[0], 0) / ps.length, ps.reduce((s, p) => s + p[1], 0) / ps.length];
  if (!buses.length) { console.log("  no bus of three or more nets between two footprints"); return; }
  const reqs = buses.map((e) => ({ kind: "sketch_route", nets: Array.from(e.nets), path: [mid(e.a), mid(e.b)], mode: "auto", finish: !process.env.NOFINISH }));
  const t0 = Date.now(); const res = native(board, reqs); const dt = Date.now() - t0;
  let routed = 0, total = 0, laid = 0;
  res.forEach((r, k) => {
    checks++;
    const doc = K.parseDoc(text, "kicad_pcb"); const before = bad(doc, S).length;
    if (r.error && !(r.items && r.items.length)) { if (VERBOSE) console.log(`    bus ${k} (${reqs[k].nets.length} nets): ${r.error}`); total += reqs[k].nets.length; return; }
    lay(doc, r.items || []); const after = bad(doc, S); const open0 = P.ratsnest(K.parseDoc(text, "kicad_pcb")).filter((l) => reqs[k].nets.includes(l.net)).length, open1 = P.ratsnest(doc).filter((l) => reqs[k].nets.includes(l.net)).length;
    total += r.total; routed += r.routed; laid += (r.members || []).filter((m) => m.lane).length;
    if (VERBOSE) console.log(`    bus ${k}: ${r.routed}/${r.total} routed, ${(r.members || []).filter((m) => m.lane).length} lanes, joins ${(r.members || []).map((m) => m.start[0] + m.end[0]).join(" ")}, ${r.segments} tracks, ${r.vias} vias, open ${open0} -> ${open1}` + (r.failed && r.failed.length ? "; failed " + r.failed.map((f) => f.net + " (" + f.reason + ")").join(", ") : "") + (r.notes && r.notes.length ? "; " + r.notes.join(" ") : ""));
    if (after.length > before) fail(`${path.basename(board)} bus ${k} [${reqs[k].nets.join(" ")}]: ${after.length - before} new DRC errors: ` + after.slice(0, 4).map((m) => `${m.code} at ${(+m.x).toFixed(2)},${(+m.y).toFixed(2)} ${m.text || ""}`).join(" | "));
    const s = sharp(r.items || [], padAt); if (s) fail(`${path.basename(board)} bus ${k}: ${s} corner(s) of 90 degrees or sharper`);
    if (open0 - open1 < r.routed) fail(`${path.basename(board)} bus ${k}: says ${r.routed} routed but only ${open0 - open1} connections closed`);
  });
  console.log(`  route: ${buses.length} buses, ${routed}/${total} nets routed (${laid} as bus lanes), ${dt} ms`);
}

function placeBoard(board, text, pro) {
  const doc = K.parseDoc(text, "kicad_pcb");
  const fps = Array.from(doc.items.values()).filter((it) => it.kind === "footprint"); if (fps.length < 4) return;
  const all = fps.map((f) => refOf(f.node)); const refs = all.filter((r, i) => r && !/\*/.test(r) && all.indexOf(r) === i && all.lastIndexOf(r) === i).slice(0, 12); if (refs.length < 4) return;   // (a reference two footprints share names neither)
  const bb = P.boardBox ? P.boardBox(doc) : null; let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const f of fps) { const at = K.kid(f.node, "at"); x0 = Math.min(x0, at[1]); y0 = Math.min(y0, at[2]); x1 = Math.max(x1, at[1]); y1 = Math.max(y1, at[2]); }
  void bb;
  const line = { kind: "sketch_place", footprints: refs, path: [[x0, y1 + 30], [x1 + 200, y1 + 30]], rotate: "along" };
  const loop = { kind: "sketch_place", footprints: refs, closed: true, path: [[x0, y1 + 60], [x0 + 150, y1 + 60], [x0 + 150, y1 + 210], [x0, y1 + 210], [x0, y1 + 60]] };
  const [a, b] = native(board, [line, loop]);
  for (const [name, r] of [["line", a], ["area", b]]) {
    checks++;
    if (r.error) { fail(`${path.basename(board)} place ${name}: ${r.error}`); continue; }
    if (r.mode !== name) fail(`${path.basename(board)} place ${name}: mode ${r.mode}`);
    const locked = (r.notes || []).filter((n) => /locked/.test(n)).length; const want = refs.length - locked;   // a locked footprint stays where it is
    if (r.placements.length + r.unplaced.length !== want) fail(`${path.basename(board)} place ${name}: ${r.placements.length} placed + ${r.unplaced.length} left of ${want}`);
    if (r.placements.length < want) fail(`${path.basename(board)} place ${name}: only ${r.placements.length} of ${want} placed in free space`);
    // apply and check the courtyards do not overlap
    const d = K.parseDoc(text, "kicad_pcb"); const byRef = new Map(); for (const it of d.items.values()) if (it.kind === "footprint") byRef.set(refOf(it.node), it);
    const moved = new Set();
    for (const p of r.placements) { const it = byRef.get(p.ref); if (!it) { fail("unknown ref " + p.ref); continue; } const at = K.kid(it.node, "at"); const old = at[3] || 0; at[1] = p.x; at[2] = p.y; if (P.rotateFootprintNode) P.rotateFootprintNode(it.node, p.rot - old); else at[3] = p.rot; moved.add(it.id); }
    const over = P.drc(d, P.designSettings(pro), { unconnected: false }).filter((m) => m.code === "courtyards_overlap" && (m.ids || []).some((i) => moved.has(i)) && (m.ids || []).every((i) => moved.has(i)));
    if (over.length) fail(`${path.basename(board)} place ${name}: ${over.length} courtyard overlaps among the placed parts`);
    if (VERBOSE) console.log(`    place ${name}: ${r.placements.length} placed, ${r.unplaced.length} left` + (r.notes && r.notes.length ? "; " + r.notes.join(" ") : ""));
  }
  console.log(`  place: line + area of ${refs.length} footprints`);
}

for (let board of process.argv.slice(2)) {
  console.log(board);
  const proFile = board.replace(/\.kicad_pcb$/, ".kicad_pro"); const pro = fs.existsSync(proFile) ? fs.readFileSync(proFile, "utf8") : null;
  const tmp = path.join(os.tmpdir(), "jx-sketch-" + path.basename(board)); const text = stripped(fs.readFileSync(board, "utf8")); fs.writeFileSync(tmp, text);
  if (pro) fs.copyFileSync(proFile, tmp.replace(/\.kicad_pcb$/, ".kicad_pro"));
  for (const [name, fn] of [["route", routeBoard], ["place", placeBoard]]) {
    if (ONLY && ONLY !== name) continue;
    try { fn(tmp, text, pro); } catch (e) { checks++; fail(`${board} ${name}: ${e.stack || e.message}`); }
  }
}
console.log(`\n${checks} checks, ${fails} failures`);
process.exit(fails ? 1 : 0);
