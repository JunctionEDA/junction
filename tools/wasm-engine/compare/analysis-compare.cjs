// node tools/wasm-engine/compare/analysis-compare.cjs <board.kicad_pcb>... — the board analyses of the C++ core
// (pcbnew/analysis, run by the native engine twin junction_engine) against the web editor's TypeScript engines
// (server/web/domains/pcb/sim/ir-drop.ts, thermal.ts through static/dist/fab.js) on the same boards.
//
// For each board: the DC voltage drop of every supply net (the default source and loads, 1 A), and a thermal map with
// those rails at 0.5 A each.  The worst load's drop, every load's drop, the copper loss and the peak density, and
// the hottest point and every listed part's temperature, are compared; a difference over the tolerance fails.
//
//   JX_ENGINE_BIN   the native twin (default build/pcbnew/junction_engine)
//   TOL             relative tolerance (default 0.02: the two read pad shapes through different polygon code)
"use strict";
const fs = require("fs"), path = require("path"), { spawnSync } = require("child_process");
const ROOT = path.join(__dirname, "..", "..", "..");
require(path.join(ROOT, "server", "static", "kicad-canvas.js"));
require(process.env.FAB_JS || path.join(ROOT, "server", "static", "dist", "fab.js"));
const K = globalThis.KiCadCanvas, F = globalThis.KiCadFab;
const BIN = process.env.JX_ENGINE_BIN || path.join(ROOT, "build", "pcbnew", "junction_engine");
const TOL = Number(process.env.TOL || 0.02);

function native(board, requests) {
  const lines = [JSON.stringify({ fn: "load", path: path.resolve(board) }), ...requests.map((r) => JSON.stringify({ fn: "analysis", request: r }))];
  const p = spawnSync(BIN, [], { input: lines.join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 30, env: { ...process.env, LC_ALL: "C.UTF-8" } });
  if (p.status !== 0 && !p.stdout) throw new Error("engine failed: " + (p.stderr || "").slice(-2000));
  const out = p.stdout.trim().split("\n").filter((l) => l.startsWith("{") || /^\d+$/.test(l));
  if (out[0] !== "1") throw new Error("engine could not load " + board + ": " + out[0]);
  return out.slice(1).map((l) => JSON.parse(l));
}

let fails = 0, checks = 0;
const rel = (a, b) => (Math.abs(a - b) <= 1e-9 ? 0 : Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b), 1e-9));
function same(what, ts, cpp, tol = TOL, abs = 0) {
  checks++;
  // a NaN (a load not joined to the source) goes over JSON as null
  const none = (v) => v == null || (typeof v === "number" && Number.isNaN(v));
  const ok = (none(ts) && none(cpp)) || (typeof ts === "number" && typeof cpp === "number" && (rel(ts, cpp) <= tol || Math.abs(ts - cpp) <= abs));
  if (!ok) { fails++; console.log(`    DIFF ${what}: ts ${ts}  c++ ${cpp}`); }
  return ok;
}

for (const board of process.argv.slice(2)) {
  console.log(board);
  const text = fs.readFileSync(board, "utf8");
  const ctx = { doc: K.parseDoc(text, "kicad_pcb"), setup: text, projectName: "t" };
  const model = F.boardModel ? null : null; void model;
  const tsNets = F.supplyNets(ctx);
  const [cppNets] = native(board, [{ kind: "supply_nets" }]);
  console.log(`  supply nets  ts ${tsNets.join(" ")}\n               c++ ${(cppNets.nets || []).join(" ")}`);
  checks++; if (JSON.stringify(tsNets) !== JSON.stringify(cppNets.nets)) { fails++; console.log("    DIFF supply nets"); }

  const irReqs = tsNets.map((net) => ({ kind: "ir_drop", net }));
  const rails = {}; for (const n of tsNets.slice(0, 3)) rails[n] = 0.5;
  const thReq = { kind: "thermal", rails };
  const cpp = native(board, [...irReqs, thReq]);

  tsNets.forEach((net, i) => {
    let ts; try { ts = F.irDrop(ctx, { net }); } catch (e) { ts = { error: e.message }; }
    const c = cpp[i];
    if (ts.error || c.error) { checks++; if (!!ts.error !== !!c.error) { fails++; console.log(`    DIFF ${net}: ts ${ts.error || "ok"} / c++ ${c.error || "ok"}`); } else console.log(`  ${net}: both refuse (${ts.error})`); return; }
    console.log(`  ${net}: worst ts ${ts.worst && ts.worst.pad} ${ts.worst && ts.worst.drop_mv} mV / c++ ${c.worst && c.worst.pad} ${c.worst && c.worst.drop_mv} mV; loss ${ts.power_mw} / ${c.power_mw} mW; cell ${ts.cell_mm} / ${c.cell_mm}`);
    same(`${net} cell`, ts.cell_mm, c.cell_mm, 0);
    same(`${net} worst drop`, ts.worst && ts.worst.drop_mv, c.worst && c.worst.drop_mv, TOL, 0.05);
    same(`${net} copper loss`, ts.power_mw, c.power_mw, TOL * 2, 0.05);
    const byPad = new Map(c.loads.map((l) => [l.pad, l]));
    for (const l of ts.loads) { const o = byPad.get(l.pad); if (!o) { checks++; fails++; console.log(`    DIFF ${net} load ${l.pad} missing in c++`); continue; } same(`${net} ${l.pad} drop`, l.drop_mv, o.drop_mv, TOL, 0.05); }
    if (ts.peak_density || c.peak_density) same(`${net} peak density`, ts.peak_density && ts.peak_density.a_mm2, c.peak_density && c.peak_density.a_mm2, 0.15, 0.5);
    checks++; if (ts.ok !== c.ok) { fails++; console.log(`    DIFF ${net} verdict ts ${ts.ok} c++ ${c.ok}`); }
  });

  const tc = cpp[cpp.length - 1];
  let tt; try { tt = F.thermal(ctx, { rails }); } catch (e) { tt = { error: e.message }; }
  if (tt.error || tc.error) { checks++; if (!!tt.error !== !!tc.error) { fails++; console.log(`    DIFF thermal: ts ${tt.error || "ok"} / c++ ${tc.error || "ok"}`); } else console.log(`  thermal: both refuse (${tt.error})`); continue; }
  console.log(`  thermal: max ts ${tt.max.c} C ${tt.max.layer} / c++ ${tc.max.c} C ${tc.max.layer}; heat ${tt.heat.total_w} / ${tc.heat.total_w} W; cell ${tt.cell_mm} / ${tc.cell_mm}`);
  same("thermal cell", tt.cell_mm, tc.cell_mm, 0);
  same("thermal heat", tt.heat.total_w, tc.heat.total_w, TOL * 2, 0.002);
  same("thermal max rise", tt.max.c - tt.ambient_c, tc.max.c - tc.ambient_c, TOL * 2, 0.1);
  const parts = new Map(tc.parts.map((p) => [p.ref, p]));
  for (const p of tt.parts.slice(0, 20)) { const o = parts.get(p.ref); if (!o) continue; same(`thermal ${p.ref} rise`, p.temp_c - tt.ambient_c, o.temp_c - tc.ambient_c, TOL * 3, 0.1); }
}
console.log(`\n${checks - fails}/${checks} checks agree${fails ? `, ${fails} differ` : ""}`);
process.exit(fails ? 1 : 0);
