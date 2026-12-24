// node tools/wasm-engine/compare/body-compare.cjs <board.kicad_pcb>... — 3D body clearance of the C++ core
// (pcbnew/analysis/body_clearance.cpp, analysis kind "body_clearance", run by the native engine twin junction_engine)
// against the web editor's TypeScript (mech/body3d.ts with viewer3d/bodies.ts and parts.ts, bundled here with
// esbuild; the bend areas from pcb-tools/rigid-flex.ts).
//
//   bodies        every part: reference, height, where the height came from (field, model, estimate), box count
//   flat          every clash at clearances 0.25 and 1 mm: the same pair, kind, side, gap (within 0.002 mm) and text
//   folded        the same on a copy of the board with a bend area across its middle (180° and 90°), and the warnings
//
//   JX_ENGINE_BIN   the native twin (default build/pcbnew/junction_engine)
"use strict";
const fs = require("fs"), path = require("path"), os = require("os"), { spawnSync } = require("child_process");
const ROOT = path.join(__dirname, "..", "..", "..");
require(path.join(ROOT, "server", "static", "kicad-canvas.js"));
require(path.join(ROOT, "server", "static", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools;
const BIN = process.env.JX_ENGINE_BIN || path.join(ROOT, "build", "pcbnew", "junction_engine");

const entry = path.join(os.tmpdir(), "jx-body-entry.ts"), out = path.join(os.tmpdir(), "jx-body.cjs");
const W = path.join(ROOT, "server", "web", "domains", "pcb");
fs.writeFileSync(entry, `export * as body from ${JSON.stringify(path.join(W, "mech", "body3d.ts"))};\n`);
const esb = spawnSync(path.join(ROOT, "server", "node_modules", ".bin", "esbuild"), [entry, "--bundle", "--platform=node", "--format=cjs", "--log-level=error", `--outfile=${out}`], { encoding: "utf8" });
if (esb.status !== 0) throw new Error("esbuild: " + esb.stderr);
const T = require(out).body;

function native(board, requests) {
  const lines = [JSON.stringify({ fn: "load", path: path.resolve(board) }), ...requests.map((r) => JSON.stringify({ fn: "analysis", request: r }))];
  const p = spawnSync(BIN, [], { input: lines.join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 30, env: { ...process.env, LC_ALL: "C.UTF-8" } });
  if (p.status !== 0 && !p.stdout) throw new Error("engine failed: " + (p.stderr || "").slice(-2000));
  const o = p.stdout.trim().split("\n").filter((l) => l.startsWith("{") || /^\d+$/.test(l));
  if (o[0] !== "1") throw new Error("engine could not load " + board + ": " + o[0]);
  return o.slice(1).map((l) => JSON.parse(l));
}

let fails = 0, checks = 0;
const diff = (msg) => { fails++; console.log("    DIFF " + msg); };
const numless = (s) => s.replace(/-?\d+(\.\d+)?/g, "#");
function textSame(tag, a, b, tol) {
  checks++; if (a === b) return;
  const na = (a.match(/-?\d+(\.\d+)?/g) || []).map(Number), nb = (b.match(/-?\d+(\.\d+)?/g) || []).map(Number);
  if (numless(a) === numless(b) && na.length === nb.length && na.every((v, i) => Math.abs(v - nb[i]) <= tol)) return;
  diff(`${tag} text\n      ts  ${a}\n      c++ ${b}`);
}

function tsChecks(doc, clearance, fold) {
  const thick = T.boardThickness(doc); const parts = T.bodyParts(doc, thick);
  let folded = null; const warnings = [];
  if (fold) {
    const m = P.rigidFlex.rigidFlexModel(doc, null);
    if (m && m.bends.length) { const fm = T.foldModel(doc, m.bends, thick); warnings.push(...fm.warnings); folded = T.foldedClashes(fm, parts, clearance); }
  }
  return { parts, flat: T.bodyClearance(parts, clearance), folded, warnings };
}

function clashCompare(tag, ts, c, clearance) {
  console.log(`  ${tag}: ${ts.length} / ${c.length} clashes`);
  const pool = c.slice();
  for (const x of ts) {
    checks++;
    const i = pool.findIndex((y) => y.a === x.a && y.b === x.b && y.kind === x.kind && y.side === x.side && Math.abs(y.gap - x.gap) <= 0.002);
    // a pair whose gap sits on the clearance (float noise decides it in either engine)
    if (i < 0 && Math.abs(x.gap - clearance) < 0.002) { console.log(`    (at the clearance, ts only: ${x.text.slice(0, 80)})`); continue; }
    if (i < 0) { diff(`${tag} only in ts: ${x.text}`); continue; }
    const y = pool.splice(i, 1)[0];
    textSame(`${tag} ${x.a}/${x.b}`, x.text, y.text, 0.002);
  }
  for (const y of pool) { checks++; diff(`${tag} only in c++: ${y.text}`); }
}

function compare(board, doc, label) {
  const reqs = [{ clearance: 0.25 }, { clearance: 1 }];
  const cpp = native(board, reqs.map((o) => Object.assign({ kind: "body_clearance", fold: true }, o)));
  reqs.forEach((o, k) => {
    const c = cpp[k]; if (c.error) { checks++; diff(`${label} c++ error ${c.error}`); return; }
    const ts = tsChecks(doc, o.clearance, true);
    if (k === 0) {
      console.log(`  ${label} bodies: ${ts.parts.length} / ${c.parts} (${ts.parts.filter((p) => p.source === "model").length} modelled, ${ts.parts.filter((p) => p.source === "estimate").length} estimated)`);
      checks++; if (ts.parts.length !== c.parts) diff(`${label} part count ${ts.parts.length} / ${c.parts}`);
      for (let i = 0; i < Math.min(ts.parts.length, c.bodies.length); i++) {
        const a = ts.parts[i], b = c.bodies[i]; checks++;
        if (a.ref !== b.ref || a.source !== b.source || Math.abs(a.height - b.height) > 0.002 || a.boxes.length !== b.boxes)
          diff(`${label} body ${i}: ts ${a.ref} ${a.source} ${a.height} ${a.boxes.length} / c++ ${b.ref} ${b.source} ${b.height} ${b.boxes}`);
      }
    }
    clashCompare(`${label} flat ${o.clearance}`, ts.flat, c.flat, o.clearance);
    checks++; if ((ts.folded === null) !== (c.folded === null)) { diff(`${label} folded: ts ${ts.folded ? "yes" : "no"} / c++ ${c.folded ? "yes" : "no"}`); return; }
    if (ts.folded) {
      clashCompare(`${label} folded ${o.clearance}`, ts.folded, c.folded, o.clearance);
      checks++; if (JSON.stringify(ts.warnings) !== JSON.stringify(c.warnings)) diff(`${label} warnings\n      ts  ${JSON.stringify(ts.warnings)}\n      c++ ${JSON.stringify(c.warnings)}`);
    }
  });
}

/** A copy of the board with a bend area across the middle of its outline, the short way. */
function withBend(board, doc, angle, inner) {
  const b = doc.bbox || [0, 0, 100, 80];
  // the outline's own box from Edge.Cuts
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const it of doc.items.values()) for (const g of it.geom) if (g.layer === "Edge.Cuts") for (const [x, y] of g.t === "line" ? [[g.x1, g.y1], [g.x2, g.y2]] : g.t === "poly" ? g.pts : g.t === "circle" || g.t === "arc" ? [[g.x - g.r, g.y - g.r], [g.x + g.r, g.y + g.r]] : []) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  if (!(x1 > x0)) [x0, y0, x1, y1] = b;
  const wide = x1 - x0 >= y1 - y0, m = 2;
  const pts = wide ? [[(x0 + x1) / 2 - m, y0 - 1], [(x0 + x1) / 2 + m, y0 - 1], [(x0 + x1) / 2 + m, y1 + 1], [(x0 + x1) / 2 - m, y1 + 1]]
    : [[x0 - 1, (y0 + y1) / 2 - m], [x1 + 1, (y0 + y1) / 2 - m], [x1 + 1, (y0 + y1) / 2 + m], [x0 - 1, (y0 + y1) / 2 + m]];
  const zone = `\n  (zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (uuid "0b0b0b0b-1111-4222-8333-${String(angle).padStart(3, "0")}${inner === "top" ? "0" : "1"}44445555")`
    + ` (name "Bend: R 1 mm, ${angle}°, inner ${inner}") (hatch edge 0.5) (connect_pads (clearance 0)) (min_thickness 0.25)`
    + ` (keepout (tracks allowed) (vias not_allowed) (pads not_allowed) (copperpour allowed) (footprints not_allowed))`
    + ` (fill (thermal_gap 0.5) (thermal_bridge_width 0.5)) (polygon (pts ${pts.map((p) => `(xy ${p[0].toFixed(4)} ${p[1].toFixed(4)})`).join(" ")})))\n`;
  const text = fs.readFileSync(board, "utf8"); const cut = text.lastIndexOf(")");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jx-bend-")); const copy = path.join(dir, path.basename(board));
  fs.writeFileSync(copy, text.slice(0, cut) + zone + text.slice(cut));
  return copy;
}

for (const board of process.argv.slice(2)) {
  console.log(board);
  const doc = K.parseDoc(fs.readFileSync(board, "utf8"), "kicad_pcb");
  try {
    compare(board, doc, "flat board");
    for (const [angle, inner] of [[180, "top"], [90, "bottom"]]) {
      const copy = withBend(board, doc, angle, inner);
      const doc2 = K.parseDoc(fs.readFileSync(copy, "utf8"), "kicad_pcb");
      compare(copy, doc2, `bend ${angle}° ${inner}`);
    }
  } catch (e) { checks++; diff(`${board}: ${e.message}`); }
}
console.log(`\n${checks} checks, ${fails} differences`);
process.exit(fails ? 1 : 0);
