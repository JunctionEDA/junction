// node tools/wasm-engine/compare/tools-compare.cjs <board.kicad_pcb>... — the Tools menu's plans in the C++ core
// (pcbnew/analysis/testpoints.cpp, pin_swap.cpp, autoplace.cpp; analysis kinds testpoints, pin_swap, autoplace, run
// by the native engine twin junction_engine) against the web editor's TypeScript (tools/pcb-tools/testpoints.ts,
// pin-swap.ts and router/place.ts, the first two from server/static/pcb-tools.js, place.ts bundled here with esbuild).
//
//   testpoints   three rule sets: every net's status, pad count, test points (and their problems), candidates in
//                order, and Assign Missing's picks and the nets it leaves
//   pin_swap     a copy of the board with Swap Groups fields and units on its larger parts, with and without its
//                tracks: every pad's new net, each group's length before and after (0.002 mm), the field problems
//   autoplace    spacing 0.5 and 0.25: every part's x, y (0.001 mm), rotation, side and group, and the score
//
//   ONLY=tp|swap|place   one of them
//   JX_ENGINE_BIN        the native twin (default build/pcbnew/junction_engine)
"use strict";
const fs = require("fs"), path = require("path"), os = require("os"), { spawnSync } = require("child_process");
const ROOT = path.join(__dirname, "..", "..", "..");
require(path.join(ROOT, "server", "static", "kicad-canvas.js"));
require(path.join(ROOT, "server", "static", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools;
const BIN = process.env.JX_ENGINE_BIN || path.join(ROOT, "build", "pcbnew", "junction_engine");
const ONLY = process.env.ONLY || "";

const entry = path.join(os.tmpdir(), "jx-tools-entry.ts"), out = path.join(os.tmpdir(), "jx-tools.cjs");
const W = path.join(ROOT, "server", "web", "domains", "pcb");
fs.writeFileSync(entry, [
  `export * as place from ${JSON.stringify(path.join(W, "router", "place.ts"))};`].join("\n") + "\n");
const esb = spawnSync(path.join(ROOT, "server", "node_modules", ".bin", "esbuild"), [entry, "--bundle", "--platform=node", "--format=cjs", "--log-level=error", `--outfile=${out}`], { encoding: "utf8" });
if (esb.status !== 0) throw new Error("esbuild: " + esb.stderr);
const T = { ...require(out), tp: P.testpoints, swap: P.pinSwap };   // the pcb-tools modules need the whole bundle (state is built as it loads): rebuild it with npm run build:pcb-tools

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
const near = (a, b, t) => Math.abs(a - b) <= t;
const numless = (s) => s.replace(/-?\d+(\.\d+)?/g, "#");
function textSame(a, b, tol) {
  if (a === b) return true;
  const na = (a.match(/-?\d+(\.\d+)?/g) || []).map(Number), nb = (b.match(/-?\d+(\.\d+)?/g) || []).map(Number);
  return numless(a) === numless(b) && na.length === nb.length && na.every((v, i) => Math.abs(v - nb[i]) <= tol);
}
const ptKey = (p) => `${p.kind}:${p.id}#${p.index}`;

// ---------------------------------------------------------------- testpoints

function compareTestpoints(board, doc) {
  const variants = [{}, { side: "top", componentPads: true }, { side: "both", minSize: 0.5, minPitch: 2.54, edgeClearance: 0.5 }];
  const cpp = native(board, variants.map((r) => ({ kind: "testpoints", rules: r, assign: true })));
  variants.forEach((r, k) => {
    const c = cpp[k]; if (c.error) { checks++; diff(`testpoints c++ error ${c.error}`); return; }
    const ts = T.tp.testpointReport(doc, r), as = T.tp.assignTestpoints(doc, r);
    console.log(`  testpoints ${JSON.stringify(r)}: ${ts.total} nets (${ts.covered}/${ts.missing}/${ts.unreachable}) / c++ ${c.total} (${c.covered}/${c.missing}/${c.unreachable}); assign ${as.picked.length} / ${c.assign.picked.length}`);
    checks++; if (ts.total !== c.total) diff(`net count ${ts.total} / ${c.total}`);
    const byNet = new Map(c.nets.map((n) => [n.net, n]));
    for (const n of ts.nets) {
      const m = byNet.get(n.net); checks++;
      if (!m) { diff(`net ${n.net} only in ts`); continue; }
      byNet.delete(n.net);
      if (n.status !== m.status || n.pads !== m.pads) { diff(`${n.net}: ts ${n.status} ${n.pads} pads / c++ ${m.status} ${m.pads}`); continue; }
      checks++; const a = n.points.map(ptKey).join(" "), b = m.points.map(ptKey).join(" ");
      if (a !== b) diff(`${n.net} points\n      ts  ${a}\n      c++ ${b}`);
      checks++; const ca = n.candidates.map(ptKey).join(" "), cb = m.candidates.map(ptKey).join(" ");
      if (ca !== cb) diff(`${n.net} candidates\n      ts  ${ca}\n      c++ ${cb}`);
      checks++; const pa = n.problems.join(" | "), pb = m.problems.join(" | ");
      if (!textSame(pa, pb, 0.0011)) diff(`${n.net} problems\n      ts  ${pa}\n      c++ ${pb}`);
    }
    for (const net of byNet.keys()) { checks++; diff(`net ${net} only in c++`); }
    checks++; const ord = ts.nets.map((n) => n.net).join(","), ordc = c.nets.map((n) => n.net).join(",");
    if (ord !== ordc) diff(`net order differs`);
    checks++; const pa = as.picked.map((p) => p.net + "=" + ptKey(p.point)).join(" "), pb = c.assign.picked.map((p) => p.net + "=" + ptKey(p.point)).join(" ");
    if (pa !== pb) diff(`assign picks\n      ts  ${pa}\n      c++ ${pb}`);
    checks++; const la = as.left.map((l) => l.net + ": " + l.reason).join(" | "), lb = c.assign.left.map((l) => l.net + ": " + l.reason).join(" | ");
    if (!textSame(la, lb, 0.0011)) diff(`assign left\n      ts  ${la}\n      c++ ${lb}`);
    checks++; const csv = T.tp.testpointCsv(ts);
    if (!textSame(csv, c.csv, 0.0011)) diff(`csv differs`);
  });
}

// ---------------------------------------------------------------- pin swap

/** A copy of the board with Swap Groups on every part of 8 pads or more (its first half of pins, and the rest), and
 *  units (gates of 3 pins) on every part of 12 or more; without tracks and vias when `strip`. */
function swapBoard(board, doc, strip) {
  // the parts' own units go: a footprint with two (units) lists is read differently by the two parsers (KiCad keeps
  // the last, the web the first), and the test wants the ones added here
  let text = fs.readFileSync(board, "utf8").replace(/\n\t\t\(units\n[\s\S]*?\n\t\t\)/g, "");
  const fps = Array.from(doc.items.values()).filter((it) => it.kind === "footprint");
  let at = 0, k = 0; const parts = [], out = [];   // pieces, joined once (re-slicing a big board per part is quadratic)
  for (const fp of fps) {
    const i = text.indexOf("(footprint ", at); if (i < 0) break;
    const nums = K.kids(fp.node, "pad").map((p) => K.str(p[1])).filter((n, j, a) => n && a.indexOf(n) === j);
    const lay = text.indexOf("(layer ", i), end = text.indexOf(")", lay) + 1;
    let add = "";
    if (nums.length >= 8) {
      const half = Math.floor(nums.length / 2), g1 = nums.slice(0, half).join(" "), g2 = nums.slice(half).join(" ");
      add += `\n\t\t(property "Swap Groups" "IO: ${g1}; B: ${g2}; Bad: 1, 1" (at 0 0 0) (layer "F.Fab") (hide yes) (uuid "5a5a5a5a-0000-4000-8000-${String(k++).padStart(12, "0")}") (effects (font (size 1 1) (thickness 0.15))))`;
    }
    if (nums.length >= 12) {
      const u = []; for (let j = 0; j + 3 <= Math.min(nums.length, 12); j += 3) u.push(`(unit (name "${String.fromCharCode(65 + j / 3)}") (pins ${nums.slice(j, j + 3).map((n) => JSON.stringify(n)).join(" ")}))`);
      add += `\n\t\t(units ${u.join(" ")})`;
    }
    out.push(text.slice(at, end), add); at = end; parts.push(nums.length);
  }
  out.push(text.slice(at)); text = out.join("");
  if (strip) text = text.replace(/\n\t\(segment[\s\S]*?\n\t\)/g, "").replace(/\n\t\(via[\s\S]*?\n\t\)/g, "").replace(/\n\t\(arc[\s\S]*?\n\t\)/g, "");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jx-swap-")); const copy = path.join(dir, path.basename(board));
  fs.writeFileSync(copy, text);
  return copy;
}

function compareSwap(board, doc) {
  for (const strip of [false, true]) {
    const copy = swapBoard(board, doc, strip); const d2 = K.parseDoc(fs.readFileSync(copy, "utf8"), "kicad_pcb");
    const reqs = [{}, { gates: false }, { pins: false }];
    const cpp = native(copy, reqs.map((o) => Object.assign({ kind: "pin_swap" }, o)));
    reqs.forEach((o, k) => {
      const c = cpp[k]; if (c.error) { checks++; diff(`pin_swap c++ error ${c.error}`); return; }
      const ts = T.swap.optimizeSwaps(d2, o);
      const tag = `pin_swap ${strip ? "unrouted" : "routed"} ${JSON.stringify(o)}`;
      console.log(`  ${tag}: ${ts.moves.length} / ${c.moves.length} moves, ${ts.before.toFixed(2)} -> ${ts.after.toFixed(2)} / ${c.before.toFixed(2)} -> ${c.after.toFixed(2)}`);
      checks++; if (!near(ts.before, c.before, 0.01) || !near(ts.after, c.after, 0.01)) diff(`${tag} totals`);
      const mv = (m) => `${m.key}:${m.from}>${m.to}`;
      checks++; const a = ts.moves.map(mv).sort().join(" "), b = c.moves.map(mv).sort().join(" ");
      if (a !== b) { const A = new Set(ts.moves.map(mv)), B = new Set(c.moves.map(mv)); diff(`${tag} moves differ (${ts.moves.length} / ${c.moves.length}): ts only ${[...A].filter((x) => !B.has(x)).slice(0, 4).join(" ")}; c++ only ${[...B].filter((x) => !A.has(x)).slice(0, 4).join(" ")}`); }
      checks++; if (ts.summary.length !== c.summary.length) diff(`${tag} summary ${ts.summary.length} / ${c.summary.length}`);
      for (let i = 0; i < Math.min(ts.summary.length, c.summary.length); i++) {
        const x = ts.summary[i], y = c.summary[i]; checks++;
        if (x.ref !== y.ref || x.kind !== y.kind || x.group !== y.group || x.moves !== y.moves || !near(x.before, y.before, 0.002) || !near(x.after, y.after, 0.002) || x.skipped.join() !== y.skipped.join())
          diff(`${tag} summary ${i}: ts ${JSON.stringify(x)} / c++ ${JSON.stringify(y)}`);
      }
      if (k === 0) { checks++; const pa = T.swap.swapGroupProblems(d2).map((p) => p.message).join(" | "), pb = c.problems.map((p) => p.message).join(" | "); if (pa !== pb) diff(`${tag} problems\n      ts  ${pa}\n      c++ ${pb}`); }
    });
  }
}

// ---------------------------------------------------------------- autoplace

function comparePlace(board, doc) {
  const variants = [{ spacing: 0.5 }, { spacing: 0.25 }];
  const cpp = native(board, variants.map((o) => Object.assign({ kind: "autoplace" }, o)));
  variants.forEach((o, k) => {
    const c = cpp[k]; if (c.error) { checks++; diff(`autoplace c++ error ${c.error}`); return; }
    const ts = T.place.place(K, P, doc, null, o);
    const tag = `autoplace ${JSON.stringify(o)}`;
    console.log(`  ${tag}: ${ts.placements.length} / ${c.placements.length} parts, ratsnest ${ts.score.ratsnest} / ${c.score.ratsnest}, clashes ${ts.score.courtyardClashes} / ${c.score.courtyardClashes}, groups ${ts.groups.length} / ${c.groups.length}`);
    checks++; if (ts.placements.length !== c.placements.length) diff(`${tag} part count`);
    const byRef = new Map(c.placements.map((p) => [p.id, p])); let off = 0;
    for (const p of ts.placements) {
      const q = byRef.get(p.id); checks++;
      if (!q) { diff(`${tag} ${p.ref} only in ts`); continue; }
      if (!near(p.x, q.x, 0.001) || !near(p.y, q.y, 0.001) || p.rot !== q.rot || p.side !== q.side || p.group !== q.group) { off++; if (off <= 8) diff(`${tag} ${p.ref}: ts ${p.x},${p.y} ${p.rot} ${p.side} ${p.group} / c++ ${q.x},${q.y} ${q.rot} ${q.side} ${q.group}`); else fails++; }
    }
    if (off > 8) console.log(`    ... ${off} parts differ`);
    checks++; if (!near(ts.score.ratsnest, c.score.ratsnest, 0.01) || ts.score.overlaps !== c.score.overlaps || ts.score.outside !== c.score.outside || !near(ts.fill, c.fill, 0.001)) diff(`${tag} score ts ${JSON.stringify(ts.score)} fill ${ts.fill} / c++ ${JSON.stringify(c.score)} fill ${c.fill}`);
    checks++; if (JSON.stringify(ts.outline) !== JSON.stringify(c.outline)) diff(`${tag} outline ${ts.outline} / ${c.outline}`);
    checks++; if (JSON.stringify(ts.turned || []) !== JSON.stringify(c.turned || [])) diff(`${tag} turned ${ts.turned} / ${c.turned}`);
  });
}

for (const board of process.argv.slice(2)) {
  console.log(board);
  const doc = K.parseDoc(fs.readFileSync(board, "utf8"), "kicad_pcb");
  for (const [name, fn] of [["tp", compareTestpoints], ["swap", compareSwap], ["place", comparePlace]]) {
    if (ONLY && ONLY !== name) continue;
    try { fn(board, doc); } catch (e) { checks++; diff(`${board} ${name}: ${e.stack || e.message}`); }
  }
}
console.log(`\n${checks} checks, ${fails} differences`);
process.exit(fails ? 1 : 0);
