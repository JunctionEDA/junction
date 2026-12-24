// node tools/wasm-engine/compare/autoroute-compare.cjs <board.kicad_pcb>... — the autorouter in the C++ core
// (pcbnew/analysis/autoroute, analysis kind "autoroute", run by the native engine twin junction_engine) against the web
// editor's TypeScript (router/route.ts, bundled here with esbuild, on server/static/pcb-tools.js).
//
//   model    the board as each router reads it (pads and their copper, conductors, clusters, nets, net classes,
//            outline, keep-outs, stackup), compared first: a difference there explains a difference in the routes
//   route    every track and via the run lays (to the nanometre), the totals and the failed connections
//
//   ONLY=model|route    one of them
//   STRIP=1             route a copy of each board without its tracks, arcs and vias
//   OPTS='{"timeMs":2000}'   route options for both (default: the editor's defaults)
//   JX_ENGINE_BIN        the native twin (default build/pcbnew/junction_engine)
"use strict";
const fs = require("fs"), path = require("path"), os = require("os"), { spawnSync } = require("child_process");
const ROOT = path.join(__dirname, "..", "..", "..");
require(path.join(ROOT, "server", "static", "kicad-canvas.js"));
require(path.join(ROOT, "server", "static", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools;
const BIN = process.env.JX_ENGINE_BIN || path.join(ROOT, "build", "pcbnew", "junction_engine");
const ONLY = process.env.ONLY || "";
const OPTS = process.env.OPTS ? JSON.parse(process.env.OPTS) : {};

const entry = path.join(os.tmpdir(), "jx-route-entry.ts"), out = path.join(os.tmpdir(), "jx-route.cjs");
const W = path.join(ROOT, "server", "web", "domains", "pcb");
fs.writeFileSync(entry, `export * as R from ${JSON.stringify(path.join(W, "router", "route.ts"))};\nexport * as KO from ${JSON.stringify(path.join(W, "canvas", "keepout-layer.ts"))};\nexport * as IMP from ${JSON.stringify(path.join(W, "router", "impedance.ts"))};\n`);
const esb = spawnSync(path.join(ROOT, "server", "node_modules", ".bin", "esbuild"), [entry, "--bundle", "--platform=node", "--format=cjs", "--log-level=error", `--outfile=${out}`], { encoding: "utf8" });
if (esb.status !== 0) throw new Error("esbuild: " + esb.stderr);
const { R, KO, IMP } = require(out);
if (process.env.BUNDLE_ONLY) process.exit(0);

function native(board, requests) {
  const lines = [JSON.stringify({ fn: "load", path: path.resolve(board) }), ...requests.map((r) => JSON.stringify({ fn: "analysis", request: r }))];
  const p = spawnSync(BIN, [], { input: lines.join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 30, env: { ...process.env, LC_ALL: "C.UTF-8" } });
  if (p.status !== 0 && !p.stdout) throw new Error("engine failed: " + (p.stderr || "").slice(-2000));
  const o = p.stdout.trim().split("\n").filter((l) => l.startsWith("{") || /^\d+$/.test(l));
  if (o[0] !== "1") throw new Error("engine could not load " + board + ": " + o[0]);
  return o.slice(1).map((l) => JSON.parse(l));
}

let fails = 0, checks = 0;
const diff = (msg) => { fails++; if (fails < 400) console.log("    DIFF " + msg); };
const TOL = +(process.env.TOL || 1e-9);
/** Deep compare with a number tolerance; the first difference's path, or null. */
function cmp(a, b, at) {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= TOL * Math.max(1, Math.abs(a)) || (isNaN(a) && isNaN(b)) ? null : `${at}: ${a} / ${b}`;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b ? null : `${at}: ${JSON.stringify(a)} / ${JSON.stringify(b)}`;
  if (Array.isArray(a) !== Array.isArray(b)) return `${at}: array / object`;
  if (Array.isArray(a)) { if (a.length !== b.length) return `${at}: ${a.length} items / ${b.length}`; for (let i = 0; i < a.length; i++) { const d = cmp(a[i], b[i], `${at}[${i}]`); if (d) return d; } return null; }
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) { const d = cmp(a[k], b[k], `${at}.${k}`); if (d) return d; }
  return null;
}

// ---------------------------------------------------------------- the model as the web reads it (ModelToJson's twin)
function shapeJson(s) {
  if (!s) return null;
  if (s.t === "circle") return { t: "circle", x: s.x, y: s.y, r: s.r };
  if (s.t === "seg") return { t: "seg", a: s.a.slice(), b: s.b.slice(), r: s.r };
  if (s.t === "path") return { t: "path", pts: s.pts.map((p) => p.slice()), r: s.r };
  if (s.t === "rect") return { t: "rect", x: s.x, y: s.y, w: s.w, h: s.h, rot: s.rot || 0, rr: s.rr || 0 };
  return { t: "poly", pts: s.pts.map((p) => p.slice()), solid: !!s.solid };
}
// a zone's layers as the router reads them (route.ts zoneLayers): an older file's "*.Cu" / "F&B.Cu" or the names
const zoneLayerSet = (names, copper) => { const out = []; const add = (x) => { if (!out.includes(x)) out.push(x); };
  for (const nm of names) { if (nm === "*.Cu") copper.forEach(add); else if (nm === "F&B.Cu") { add(copper[0]); add(copper[copper.length - 1]); } else add(nm); } return out; };
function tsModel(doc, S) {
  const nl = P.netlist(doc); const copper = doc.copper;
  const condIx = new Map(nl.conductors.map((c, i) => [c, i]));
  const items = [];
  for (const it of doc.items.values()) {
    if (it.kind === "footprint") {
      const pads = P.padsOf(it).map((p) => { const d = K.kid(p.node, "drill"); const nums = d ? d.slice(1).filter((v) => typeof v === "number") : [];
        return { x: p.x, y: p.y, rot: p.rot, w: p.w, h: p.h, net: nl.table.key(p.net), number: p.number, type: p.type, shape: p.shape, drill: nums, copper: shapeJson(P.padShape(p)), thermal: ((t) => [t.conn, t.angle, t.gap, t.circle, t.bw])(R.padThermal(K, it, p)) }; });
      items.push({ kind: "footprint", ref: R.refOf(K, it.node), pads });
    } else if (it.kind === "zone") {
      const n = it.node, ko = K.kid(n, "keepout"); const no = (k) => { const c = ko && K.kid(ko, k); return !!c && K.str(c[1]) === "not_allowed"; };
      const l = K.kid(n, "layer"), ls = K.kid(n, "layers"); const layers = zoneLayerSet(l ? [K.str(l[1])] : ls ? ls.slice(1).map(K.str) : [], copper);
      const cp = K.kid(n, "connect_pads"), cc = cp && K.kid(cp, "clearance"), mt = K.kid(n, "min_thickness");
      items.push({ kind: "zone", net: nl.table.key(P.netOf(n)), layers, keepout: !!ko, polys: K.kids(n, "polygon").map((q) => K.ptsOf(q)).filter((q) => q.length >= 3).length,
        noTracks: no("tracks"), noVias: no("vias"), noPour: no("copperpour"), clr: ko ? 0 : cc ? K.num(cc[1], 0) : 0, minW: ko ? 0.25 : mt ? K.num(mt[1], 0.25) : 0.25, teardrop: R.isTeardrop(K, n), thermal: ko ? [0.5, 1, 0.5] : ((t) => [t.gap, t.conn, t.bw])(R.zoneThermal(K, n)) });
    } else if (it.kind === "segment" || it.kind === "arc" || it.kind === "via") items.push({ kind: it.kind });
  }
  const nets = [];
  for (const n of nl.nets.values()) {
    const nc = P.netclassOf(S, n.key);
    nets.push({ key: n.key, clusters: n.clusters.map((cl) => cl.items.map((c) => condIx.get(c))), class: { clearance: nc.clearance, track_width: nc.track_width, via_diameter: nc.via_diameter, via_drill: nc.via_drill, isDefault: nc === S.netclasses.Default } });
  }
  const lt = {}; for (const c of copper) lt[c] = (doc.layers.get(c) || { type: "signal" }).type;
  const st = IMP.stackupOf(K, doc);
  return {
    copper, layerType: lt, outline: P.boardOutline(doc).outline || [], edgeShapes: P.edgeShapes(doc).shapes.map(shapeJson),
    copperText: R.copperTexts(K, doc, copper),
    copperShapes: R.copperShapes(K, P, doc, copper, nl),
    keepouts: KO.keepoutShapes({ items: doc.items, layers: doc.layers, copper }).map((k) => ({ pts: k.pts, layers: Array.from(k.layers) })),
    settings: { clearance: S.clearance, trackWidth: S.trackWidth, viaDiameter: S.viaDiameter, viaDrill: S.viaDrill, edgeClearance: S.edgeClearance, holeClearance: S.holeClearance, minClearance: S.minClearance, minTrackWidth: S.minTrackWidth, minViaDiameter: S.minViaDiameter, minThroughDrill: S.minThroughDrill, minViaAnnular: S.minViaAnnular, minResolvedSpokes: typeof S.minResolvedSpokes === "number" ? S.minResolvedSpokes : 2, minHoleToHole: typeof S.minHoleToHole === "number" ? S.minHoleToHole : 0.25 },
    items,
    conductors: nl.conductors.map((c) => ({ kind: c.kind, net: c.net || "", layers: Array.from(c.layers), shape: shapeJson(c.shape), anchors: c.anchors.map((p) => p.slice()), bbox: c.bbox.slice() })),
    nets, stackup: st.layers.map((l) => ({ name: l.name, copper: l.copper, thickness: l.thickness, er: l.er })),
  };
}

function compareModel(board, doc, S) {
  const [c] = native(board, [{ kind: "autoroute", dump: "model" }]);
  if (c.error) { checks++; diff(`model c++ error ${c.error}`); return; }
  const t = tsModel(doc, S);
  for (const k of Object.keys(t)) {
    if (k === "conductors" || k === "items" || k === "nets") continue;
    checks++; const d = cmp(t[k], c[k], k); if (d) diff(d);
  }
  for (const it of c.items) if (it.kind === "zone") it.layers = zoneLayerSet(it.layers, c.copper);
  for (const k of ["items", "conductors", "nets"]) {
    const a = t[k], b = c[k]; checks++;
    if (a.length !== b.length) { diff(`${k}: ${a.length} / ${b.length}`); }
    let shown = 0;
    for (let i = 0; i < Math.min(a.length, b.length); i++) { checks++; const d = cmp(a[i], b[i], `${k}[${i}]`); if (d) { if (shown++ < 6) { diff(d); if (process.env.VERBOSE) console.log("      ts  " + JSON.stringify(a[i]).slice(0, 3000) + "\n      c++ " + JSON.stringify(b[i]).slice(0, 3000)); } else fails++; } }
    if (shown > 6) console.log(`    ... ${shown} ${k} differ`);
  }
  console.log(`  model: ${t.conductors.length} conductors, ${t.nets.length} nets`);
}

// ---------------------------------------------------------------- the routes
function tsItems(res) {
  return res.items.map((it) => {
    const n = it.node;
    if (it.kind === "via") { const at = K.kid(n, "at"), sz = K.kid(n, "size"), dr = K.kid(n, "drill"); return ["via", +at[1], +at[2], +sz[1], +dr[1], it.netName, it.conn]; }
    const s = K.kid(n, "start"), e = K.kid(n, "end"), w = K.kid(n, "width"), l = K.kid(n, "layer"); return ["segment", +s[1], +s[2], +e[1], +e[2], +w[1], K.str(l[1]), it.netName, it.conn];
  });
}
function cppItems(res) {
  return res.items.map((it) => it.kind === "via" ? ["via", it.x, it.y, it.size, it.drill, it.netName, it.conn] : ["segment", it.x1, it.y1, it.x2, it.y2, it.width, it.layer, it.netName, it.conn]);
}
function compareRoute(board, doc, S) {
  // the clock frozen while TS routes: only the work budget (search steps) stops either run, not the four-times-the-allowance
  // safety stop, which a slow or loaded machine reaches first in TS
  const realNow = Date.now, t0 = realNow(); let ts; Date.now = () => t0;
  try { ts = R.route(K, P, doc, S, JSON.parse(JSON.stringify(OPTS))); } finally { Date.now = realNow; }
  const tms = Date.now() - t0;
  const t1 = Date.now(); const [c] = native(board, [{ kind: "autoroute", options: { precheck: false, earlyStop: false, ...OPTS } }]); const cms = Date.now() - t1;
  if (c.error) { checks++; diff(`route c++ error ${c.error}`); return; }
  console.log(`  route: ts ${ts.routed}/${ts.total} routed, ${ts.items.length} items (${(tms / 1000).toFixed(1)} s) / c++ ${c.routed}/${c.total}, ${c.items.length} items (${(cms / 1000).toFixed(1)} s, incl. load)`);
  checks++; if (ts.total !== c.total || ts.routed !== c.routed) diff(`totals ts ${ts.routed}/${ts.total} / c++ ${c.routed}/${c.total}`);
  const a = tsItems(ts), b = cppItems(c); checks++;
  if (a.length !== b.length) diff(`item count ${a.length} / ${b.length}`);
  // round to the nanometre: KiCad keeps integers
  const nm = (x) => typeof x === "number" ? Math.round(x * 1e6) : x;
  let shown = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    checks++; const x = a[i].map(nm).join(" "), y = b[i].map(nm).join(" ");
    if (x !== y) { if (shown++ < 8) diff(`item ${i}\n      ts  ${a[i].join(" ")}\n      c++ ${b[i].join(" ")}`); else fails++; }
  }
  if (shown > 8) console.log(`    ... ${shown} items differ`);
  if (process.env.ITEMS) { const [lo, hi] = process.env.ITEMS.split("-").map(Number); for (let i = lo; i <= hi; i++) console.log(`    ${i}\n      ts  ${(a[i] || []).join(" ")}\n      c++ ${(b[i] || []).join(" ")}`); }
}

// STRIP=1: a copy of the board without its tracks, arcs and vias (top-level nodes), so a routed board has work to do
function stripped(text) {
  // one pass: the depth before each top-level node, the nodes at depth 1 (inside (kicad_pcb) whose head is a track kind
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
      let ls = k; while (ls > from && (text[ls - 1] === "\t" || text[ls - 1] === " ")) ls--;
      out += text.slice(from, ls); from = e + 1; k = e; continue;
    }
    depth++;
  }
  return out + text.slice(from);
}

for (let board of process.argv.slice(2)) {
  console.log(board);
  const pro = board.replace(/\.kicad_pcb$/, ".kicad_pro");
  if (process.env.STRIP) { const tmp = path.join(os.tmpdir(), "jx-strip-" + path.basename(board)); fs.writeFileSync(tmp, stripped(fs.readFileSync(board, "utf8"))); if (fs.existsSync(pro)) fs.copyFileSync(pro, tmp.replace(/\.kicad_pcb$/, ".kicad_pro")); board = tmp; }
  const doc = K.parseDoc(fs.readFileSync(board, "utf8"), "kicad_pcb"); const S = P.designSettings(fs.existsSync(pro) ? fs.readFileSync(pro, "utf8") : null);
  for (const [name, fn] of [["model", compareModel], ["route", compareRoute]]) {
    if (ONLY && ONLY !== name) continue;
    try { fn(board, doc, S); } catch (e) { checks++; diff(`${board} ${name}: ${e.stack || e.message}`); }
  }
}
console.log(`\n${checks} checks, ${fails} differences`);
process.exit(fails ? 1 : 0);
