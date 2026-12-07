// node tools/wasm-engine/compare/analysis-compare.cjs <board.kicad_pcb>... — the board analyses of the C++ core
// (pcbnew/analysis, run by the native engine twin junction_engine) against the web editor's TypeScript engines
// (server/web/domains/pcb/sim/ir-drop.ts, thermal.ts through static/dist/fab.js) on the same boards.
//
// ONLY=si / wave / ac / em runs one part (em: the EM model and the feed line solve, sim/em-model.ts + em-line.ts): the checks, the waveform / eye / DDR answers (integrity-run.ts checkSignalIntegrity),
// or the PDN AC impedance (pdn-ac.ts).
//
// For each board: the signal integrity checks (sim/si-check.ts) three ways (the fast nets, every signal net, and
// 10 Gb/s with a 0.3 mm stub limit so the backdrill planner runs), then the DC voltage drop of every supply net (the default source and loads, 1 A), and a thermal map with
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

// signal integrity (sim/si-check.ts): every net row, every finding, every via and every planned backdrill
function siCompare(board, ctx) {
  const reqs = [{ kind: "si_check" }, { kind: "si_check", scope: "all" }, { kind: "si_check", rate_gbps: 10, max_stub_mm: 0.3 }];
  const cpp = native(board, reqs);
  reqs.forEach((req, k) => {
    const o = Object.assign({}, req); delete o.kind;
    let ts; try { ts = F.siCheck(ctx, o); } catch (e) { ts = { error: e.message }; }
    const c = cpp[k]; const tag = `si ${JSON.stringify(o)}`;
    if (ts.error || c.error) { checks++; if (ts.error !== c.error) { fails++; console.log(`    DIFF ${tag}: ts ${ts.error || "ok"} / c++ ${c.error || "ok"}`); } else console.log(`  ${tag}: both refuse (${ts.error})`); return; }
    console.log(`  ${tag}: ${ts.nets.length} / ${c.nets.length} nets, ${ts.findings.length} / ${c.findings.length} findings, ${ts.vias.length} / ${c.vias.length} vias, ${ts.backdrill.length} / ${c.backdrill.length} backdrills`);
    checks++; if (ts.ok !== c.ok) { fails++; console.log(`    DIFF ${tag} verdict ts ${ts.ok} c++ ${c.ok}`); }
    checks++; if (JSON.stringify(ts.nets.map((n) => n.net)) !== JSON.stringify(c.nets.map((n) => n.net))) { fails++; console.log(`    DIFF ${tag} nets\n      ts  ${ts.nets.map((n) => n.net).join(" ")}\n      c++ ${c.nets.map((n) => n.net).join(" ")}`); }
    const cn = new Map(c.nets.map((n) => [n.net, n]));
    for (const n of ts.nets) {
      const o2 = cn.get(n.net); if (!o2) continue;
      for (const f of ["length_mm", "solid_pct", "gap_mm", "edge_mm", "far_mm", "splits", "vias", "worst_stub_mm", "max_stub_mm", "antenna_mm", "rate_gbps"]) same(`${tag} ${n.net} ${f}`, n[f], o2[f], TOL, 0.15);
      checks++; if ((n.interface || "") !== (o2.interface || "") || n.kind !== o2.kind) { fails++; console.log(`    DIFF ${tag} ${n.net} kind ${n.kind}/${n.interface} vs ${o2.kind}/${o2.interface}`); }
      const keys = new Set(Object.keys(n.reference).concat(Object.keys(o2.reference)));
      for (const r of keys) same(`${tag} ${n.net} over ${r}`, n.reference[r] || 0, o2.reference[r] || 0, TOL, 0.25);
    }
    // findings: the same rule, level, net and place (within a step), in any order
    const key = (f) => `${f.rule}|${f.level}|${f.net}`;
    const pool = c.findings.slice();
    for (const f of ts.findings) {
      checks++;
      const i = pool.findIndex((g) => key(g) === key(f) && (!f.at || (g.at && Math.hypot(g.at[0] - f.at[0], g.at[1] - f.at[1]) <= 0.25)) && (f.length_mm == null || (g.length_mm != null && Math.abs(g.length_mm - f.length_mm) <= Math.max(0.25, f.length_mm * TOL))));
      if (i < 0) { fails++; console.log(`    DIFF ${tag} finding only in ts: ${key(f)} ${JSON.stringify(f.at)} ${f.length_mm ?? ""} ${f.text.slice(0, 120)}`); continue; }
      const g = pool.splice(i, 1)[0];
      if (g.text !== f.text) { const a = f.text.replace(/\d+(\.\d+)?/g, "#"), b = g.text.replace(/\d+(\.\d+)?/g, "#"); if (a !== b) { checks++; fails++; console.log(`    DIFF ${tag} text\n      ts  ${f.text}\n      c++ ${g.text}`); } }
    }
    for (const g of pool) { checks++; fails++; console.log(`    DIFF ${tag} finding only in c++: ${key(g)} ${JSON.stringify(g.at)} ${g.length_mm ?? ""} ${g.text.slice(0, 120)}`); }
    // vias and backdrills, matched by place
    const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= 0.02;
    for (const v of ts.vias) {
      const o2 = c.vias.find((x) => x.net === v.net && near(x.at, v.at)); checks++;
      if (!o2) { fails++; console.log(`    DIFF ${tag} via ${v.net} ${v.at} missing in c++`); continue; }
      if (JSON.stringify(v.joined) !== JSON.stringify(o2.joined) || v.ok !== o2.ok) { fails++; console.log(`    DIFF ${tag} via ${v.net} ${v.at} joined ${v.joined} / ${o2.joined} ok ${v.ok} / ${o2.ok}`); }
      same(`${tag} via ${v.at} top stub`, v.stub_top_mm, o2.stub_top_mm, TOL, 0.002); same(`${tag} via ${v.at} bottom stub`, v.stub_bottom_mm, o2.stub_bottom_mm, TOL, 0.002);
    }
    checks++; if (ts.vias.length !== c.vias.length) { fails++; console.log(`    DIFF ${tag} via count`); }
    for (const b of ts.backdrill) {
      const o2 = c.backdrill.find((x) => x.net === b.net && near(x.at, b.at) && x.start === b.start); checks++;
      if (!o2) { fails++; console.log(`    DIFF ${tag} backdrill ${b.net} ${b.at} missing in c++`); continue; }
      if (o2.end !== b.end || o2.key !== b.key || o2.must_not_cut !== b.must_not_cut || !!o2.warning !== !!b.warning) { fails++; console.log(`    DIFF ${tag} backdrill ${b.net} ${b.at}: ${JSON.stringify(b)} / ${JSON.stringify(o2)}`); }
      same(`${tag} backdrill ${b.at} depth`, b.depth_mm, o2.depth_mm, TOL, 0.002); same(`${tag} backdrill ${b.at} size`, b.size, o2.size, 0, 0.0005);
    }
    checks++; if (ts.backdrill.length !== c.backdrill.length) { fails++; console.log(`    DIFF ${tag} backdrill count`); }
    // notes past the stackup's own wording
    const tn = ts.notes.filter((t) => !/^The board has no physical stackup/.test(t)), cn2 = c.notes.filter((t) => !/^The board has no physical stackup/.test(t));
    checks++; if (JSON.stringify(tn.map((t) => t.replace(/\d+(\.\d+)?/g, "#"))) !== JSON.stringify(cn2.map((t) => t.replace(/\d+(\.\d+)?/g, "#")))) { fails++; console.log(`    DIFF ${tag} notes\n      ts  ${tn.join(" | ")}\n      c++ ${cn2.join(" | ")}`); }
  });
}

// waveform, eye and DDR timing (sim/si-wave.ts, si-channel.ts, si-ddr.ts through integrity-run.ts checkSignalIntegrity):
// every field of the answer, numbers within the tolerance, text with its numbers masked
function deepSame(tag, ts, c, depth = 0) {
  const absFor = (k) => (/_mv$|^mv$/.test(k) ? 3 : /_ps$/.test(k) ? 1.5 : /_ns$/.test(k) ? 0.002 : /_db$|^db$/.test(k) ? 0.05 : 0.012);
  if (typeof ts === "number" || typeof c === "number") return same(tag, ts, c, TOL, absFor(tag.split(" ").pop()));
  if (typeof ts === "string" && typeof c === "string") {
    checks++; if (ts === c) return true;
    const mask = (x) => x.replace(/-?\d+(\.\d+)?(e[-+]?\d+)?/g, "#");
    if (mask(ts) === mask(c)) return true;
    fails++; console.log(`    DIFF ${tag}\n      ts  ${ts}\n      c++ ${c}`); return false;
  }
  if (Array.isArray(ts) && Array.isArray(c)) {
    checks++; if (ts.length !== c.length) { fails++; console.log(`    DIFF ${tag} length ts ${ts.length} c++ ${c.length}${ts.length < 8 ? `\n      ts  ${JSON.stringify(ts).slice(0, 400)}\n      c++ ${JSON.stringify(c).slice(0, 400)}` : ""}`); return false; }
    let ok = true; ts.forEach((x, i) => { if (!deepSame(`${tag}[${i}]`, x, c[i], depth + 1)) ok = false; }); return ok;
  }
  if (ts && c && typeof ts === "object" && typeof c === "object") {
    let ok = true;
    for (const k of new Set(Object.keys(ts).concat(Object.keys(c)))) {
      if (k === "plot") continue;
      if (!(k in c) || !(k in ts)) { if (ts[k] == null && c[k] == null) continue; checks++; fails++; ok = false; console.log(`    DIFF ${tag}.${k} only in ${k in ts ? "ts" : "c++"}: ${JSON.stringify(ts[k] ?? c[k]).slice(0, 200)}`); continue; }
      if (!deepSame(`${tag} ${k}`, ts[k], c[k], depth + 1)) ok = false;
    }
    return ok;
  }
  checks++; if ((ts ?? null) === (c ?? null)) return true;
  fails++; console.log(`    DIFF ${tag}: ts ${JSON.stringify(ts)} c++ ${JSON.stringify(c)}`); return false;
}

function waveCompare(board, ctx) {
  let si; try { si = F.siCheck(ctx, {}); } catch { si = { nets: [] }; }
  const fast = si.nets.map((n) => n.net);
  const reqs = [];
  for (const net of fast.slice(0, 6)) reqs.push({ kind: "si_waveform", mode: "waveform", net });
  for (const n of si.nets.filter((x) => x.interface).slice(0, 3)) reqs.push({ kind: "si_channel", mode: "channel", net: n.net });
  if (reqs.length) reqs.push({ kind: "si_channel", mode: "channel", net: reqs[0].net, rate_gbps: 2, ffe: "auto", ctle_db: "auto", dfe_taps: 2 });
  reqs.push({ kind: "ddr_timing", mode: "ddr" });
  const cpp = native(board, reqs);
  reqs.forEach((req, k) => {
    const o = Object.assign({ plot: false }, req); delete o.kind;
    let ts; try { ts = F.checkSignalIntegrity(ctx, o).result; } catch (e) { ts = { error: e.message }; }
    const c = cpp[k]; const tag = `${req.mode} ${req.net || ""}${req.rate_gbps ? " eq" : ""}`;
    if (ts.error || c.error) { checks++; if (ts.error !== c.error) { fails++; console.log(`    DIFF ${tag}: ts ${ts.error || "ok"} / c++ ${c.error || "ok"}`); } else console.log(`  ${tag}: both refuse (${ts.error.slice(0, 90)})`); return; }
    const before = fails;
    deepSame(tag, ts, c);
    console.log(`  ${tag}: ${fails === before ? "same" : `${fails - before} differences`} (${(ts.summary || [])[0] || ""})`.slice(0, 220));
  });
}

// AC impedance of the PDN (sim/pdn-ac.ts through integrity-run.ts simulatePower mode "ac"): the answer the MCP gives,
// and the |Z| curve itself
function pdnCompare(board, ctx) {
  const nets = F.supplyNets(ctx).slice(0, 6);
  const reqs = nets.map((net) => ({ kind: "pdn_ac", mode: "ac", net }));
  if (nets.length) reqs.push({ kind: "pdn_ac", mode: "ac", net: nets[0], target_ohm: 0.01, f_max: 2e8, add: [{ value: "10u", package: "0603", count: 2 }], tag: "tight" });
  if (nets.length) reqs.push({ kind: "pdn_ac", mode: "ac", net: nets[0], waves: true, tag: "curve" });
  const cpp = native(board, reqs.map((r) => { const o = Object.assign({}, r); delete o.tag; delete o.mode; return o; }));
  reqs.forEach((req, k) => {
    const c = cpp[k]; const tag = `ac ${req.net}${req.tag ? " " + req.tag : ""}`;
    let ts;
    if (req.tag === "curve") { try { ts = F.pdnAc(ctx, { net: req.net }); } catch (e) { ts = { error: e.message }; } }
    else {
      // integrity-run.ts simulatePower mode "ac": pdnBrief of pdnAc with the tool's arguments
      const o = { net: req.net, target_ohm: req.target_ohm, f_max: req.f_max, add: req.add, suggest: true };
      try { ts = JSON.parse(JSON.stringify(F.pdnBrief(F.pdnAc(ctx, o)))); } catch (e) { ts = { error: e.message }; }
    }
    if (ts.error || c.error) { checks++; if (ts.error !== c.error) { fails++; console.log(`    DIFF ${tag}: ts ${ts.error || "ok"} / c++ ${c.error || "ok"}`); } else console.log(`  ${tag}: both refuse (${ts.error.slice(0, 90)})`); return; }
    const before = fails;
    if (req.tag === "curve") { deepSame(`${tag} z`, ts.z, c.z); deepSame(`${tag} z_after`, ts.z_after, c.z_after); }
    else deepSame(tag, ts, c);
    console.log(`  ${tag}: ${fails === before ? "same" : `${fails - before} differences`} (${ts.ok !== undefined ? (ts.ok ? "under" : "over") + " " + ts.target_ohm + " ohm" : ""}${ts.capacitors ? ", " + ts.capacitors.length + " caps" : ""})`);
  });
}

// the EM model and the feed's line solve (sim/em-model.ts, em-line.ts through fab.js emPlan): what is simulated, the
// ports, the parts, the feed's cascade and the answer.  The copper outlines come from different polygon code (KiCad's
// own shapes against the web's plotter), so only the copper layers are compared, not the outline points.
function emCompare(board, ctx) {
  const reqs = [{ kind: "em", tag: "auto" }];
  // every live net that leads to a chip antenna, a coax connector or a printed antenna, as a feed of its own
  let first; try { first = F.emPlan(ctx, { model_only: true }); } catch { first = null; }
  if (first && first.simulated) for (const n of first.simulated.chain_nets.slice(0, 3)) reqs.push({ kind: "em", net: n, mode: "line", tag: `net ${n}` });
  if (first && first.simulated && first.simulated.mode === "antenna") reqs.push({ kind: "em", mode: "line", tag: "antenna as a feed" });
  // boards without a radio: the fast nets as feeds from their chip to their far end (the walker on real routing)
  let si; try { si = F.siCheck(ctx, {}); } catch { si = { nets: [] }; }
  for (const n of si.nets.slice(0, 4)) reqs.push({ kind: "em", net: n.net, mode: "line", tag: `feed ${n.net}` });
  reqs.push({ kind: "em", band_ghz: [5.15, 5.85], margin_mm: 4, tag: "5 GHz, margin 4" });
  const cpp = native(board, reqs.map((r) => { const o = Object.assign({}, r); delete o.tag; return o; }));
  reqs.forEach((req, k) => {
    const c = cpp[k]; const tag = `em ${req.tag}`;
    const o = Object.assign({}, req); delete o.kind; delete o.tag;
    let ts; try { ts = JSON.parse(JSON.stringify(F.emPlan(ctx, o))); } catch (e) { ts = { error: e.message }; }
    if (ts.error || c.error) { checks++; if (ts.error !== c.error) { fails++; console.log(`    DIFF ${tag}: ts ${ts.error || "ok"} / c++ ${c.error || "ok"}`); } else console.log(`  ${tag}: both refuse (${ts.error.slice(0, 90)})`); return; }
    const before = fails;
    const sim = (x) => { const y = Object.assign({}, x); delete y.points; return y; };
    for (const x of [ts, c]) if (x.answer && x.answer.simulated) x.answer.simulated = sim(x.answer.simulated);
    deepSame(`${tag} simulated`, sim(ts.simulated), sim(c.simulated));
    deepSame(`${tag} notes`, ts.notes, c.notes);
    const mt = ts.model, mc = c.model;
    for (const f of ["title", "mode", "quality", "fmin", "fmax", "band", "z0", "farfield", "points", "region", "air", "end_db", "layers", "dielectrics", "ports", "lumped", "vias"]) deepSame(`${tag} model.${f}`, mt[f], mc[f]);
    deepSame(`${tag} model.copper layers`, mt.copper.map((x) => x.layer), mc.copper.map((x) => x.layer));
    // mesh hints: the web's arc polylines straddle the arc (up to 2.5 um out) where KiCad's sit inside it, so a gap
    // probe in 0.01 mm steps can land one step apart: boxes agree within one step (cell = gap / 1.6)
    deepSame(`${tag} model.fine`, mt.fine.length, mc.fine.length);
    if (mt.fine.length === mc.fine.length) mt.fine.forEach((b, i) => { checks++; const d = mc.fine[i]; const near = b.length === d.length && b.every((v, j) => Math.abs(v - d[j]) <= (j < 4 ? 0.0105 + 1e-9 : 0.0105 / 1.6 + 1e-9)); if (!near) { fails++; console.log(`    DIFF ${tag} model.fine[${i}]: ts ${b.map((v) => +v.toFixed(3))}  c++ ${d.map((v) => +v.toFixed(3))}`); } });
    deepSame(`${tag} circuit`, ts.circuit, c.circuit);
    if (ts.answer || c.answer) {
      const a = (x) => { if (!x) return x; const y = JSON.parse(JSON.stringify(x)); if (y.res) { delete y.res.info; delete y.res.sparams; } return y; };
      deepSame(`${tag} answer`, a(ts.answer), a(c.answer));
    }
    console.log(`  ${tag}: ${fails === before ? "same" : `${fails - before} differences`} (${mt.title}, ${mt.mode}${ts.answer ? ", S11 " + ts.answer.summary.worst_in_band_db + " dB" : ""})`);
  });
}

const ONLY = process.env.ONLY || "";   // "em": the EM model and line solve only; "si": the signal integrity checks only; "wave": waveform, eye and DDR only; "ac": AC impedance only
for (const board of process.argv.slice(2)) {
  console.log(board);
  const text = fs.readFileSync(board, "utf8");
  const ctx = { doc: K.parseDoc(text, "kicad_pcb"), setup: text, projectName: "t" };
  try {
    if (ONLY === "ac") { pdnCompare(board, ctx); continue; }
    if (ONLY === "em") { emCompare(board, ctx); continue; }
    if (ONLY !== "wave") siCompare(board, ctx); if (!ONLY || ONLY === "wave") waveCompare(board, ctx); if (!ONLY) pdnCompare(board, ctx);
  } catch (e) { if (!/could not load/.test(e.message)) throw e; console.log(`  skipped: ${e.message}`); continue; }
  if (ONLY === "wave") continue;
  if (ONLY === "si") continue;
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
