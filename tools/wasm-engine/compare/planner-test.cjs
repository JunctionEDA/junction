// Route Planner (kind route_plan, autoroute/ar_router_planner.cpp) and Main Path View (kind main_paths,
// main_paths.cpp) on the native engine twin, on every demo board (or the boards given): the answers are well formed,
// every open connection in scope is either in order or in blocked, the order puts pairs and critical nets first, a
// probe across the board reports what it crosses, and the main paths' links match their lines.
//   node tools/wasm-engine/compare/planner-test.cjs [board.kicad_pcb ...]     (default: demos/*/*.kicad_pcb)
//   JX_ENGINE_BIN   the native twin (default build/pcbnew/junction_engine)
const fs = require("fs"), path = require("path"), { spawnSync } = require("child_process");
const ROOT = path.join(__dirname, "..", "..", "..");
const BIN = process.env.JX_ENGINE_BIN || path.join(ROOT, "build", "pcbnew", "junction_engine");

function run(lines) {
  const p = spawnSync(BIN, [], { input: lines.map((l) => JSON.stringify(l)).join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 30, env: { ...process.env, LC_ALL: "C.UTF-8" } });
  if (p.status !== 0 && !p.stdout) throw new Error("engine failed: " + (p.stderr || "").slice(-2000));
  return p.stdout.trim().split("\n").filter((l) => l.startsWith("{") || /^\d+$/.test(l));
}
const boards = process.argv.slice(2).length ? process.argv.slice(2)
  : fs.readdirSync(path.join(ROOT, "demos")).flatMap((d) => { const dir = path.join(ROOT, "demos", d); return fs.statSync(dir).isDirectory() ? fs.readdirSync(dir).filter((f) => f.endsWith(".kicad_pcb")).map((f) => path.join(dir, f)) : []; });
let fails = 0;
const fail = (msg) => { fails++; console.log("    FAIL " + msg); };
const tier = (c) => (c.why || []).some((w) => w.startsWith("differential pair")) ? 0 : (c.why || []).some((w) => w.startsWith("critical net")) ? 1 : 2;
for (const board of boards) {
  console.log(path.relative(ROOT, board));
  const reqs = [
    { kind: "route_plan", time_s: 3 },
    { kind: "route_plan", time_s: 1, probes: [{ from: [0, 0], to: [300, 300] }, { from: [10, 10], to: [12, 10], layer: "No.Cu" }] },
    { kind: "main_paths" },
    { kind: "main_paths", mode: "power" },
    { kind: "route_plan", box: [1, 2, 3] },
  ];
  const t0 = Date.now();
  const out = run([{ fn: "load", path: path.resolve(board) }, ...reqs.map((r) => ({ fn: "analysis", request: r }))]);
  if (out[0] !== "1") { fail("could not load"); continue; }
  const [plan, probed, main, power, bad] = out.slice(1).map((l) => JSON.parse(l));
  if (plan.error) { fail("route_plan: " + plan.error); continue; }
  const listed = plan.order.length + plan.blocked.length + (plan.cut || 0);
  if (listed !== plan.in_scope) fail(`route_plan lists ${listed} of ${plan.in_scope} connections`);
  if (plan.routes_alone + plan.blocked_alone + plan.sealed + plan.not_tried !== plan.in_scope) fail("route_plan counts do not add up");
  for (let i = 1; i < plan.order.length; i++) if (tier(plan.order[i]) < tier(plan.order[i - 1])) { fail(`order: ${plan.order[i].net} (tier ${tier(plan.order[i])}) after ${plan.order[i - 1].net}`); break; }
  for (const c of plan.order.concat(plan.blocked)) {
    if (!Array.isArray(c.from_at) || !Array.isArray(c.to_at) || !(c.difficulty >= 0 && c.difficulty <= 100)) { fail("malformed connection " + JSON.stringify(c).slice(0, 200)); break; }
    for (const q of c.corridor || []) if (!plan.layers.includes(q[2])) { fail(`corridor layer ${q[2]} is not a routable layer`); break; }
  }
  for (const c of plan.blocked) if (c.alone !== "blocked" && c.alone !== "sealed") fail(`${c.net} in blocked but alone is ${c.alone}`);
  console.log(`  plan: ${plan.in_scope} open, ${plan.routes_alone} alone, ${plan.blocked_alone} blocked, ${plan.sealed} sealed, ${plan.not_tried} not tried, overflow ${plan.overflow_mm} mm, ${plan.hot.length} hot, ${plan.ms} ms`);
  if (plan.order[0]) console.log(`    first: ${plan.order[0].net} ${plan.order[0].from} -> ${plan.order[0].to} (${(plan.order[0].why || []).join("; ")})`);
  if (plan.blocked[0]) console.log(`    blocked: ${plan.blocked[0].net} ${plan.blocked[0].from} -> ${plan.blocked[0].to}: ${JSON.stringify((plan.blocked[0].straight_line || {}).blocked_by || plan.blocked[0].detail).slice(0, 200)}`);
  if (probed.error) fail("probe: " + probed.error);
  else {
    const [diag, nolayer] = probed.probes;
    if (!diag || !Array.isArray(diag.clear_on)) fail("probe answer malformed");
    else console.log(`  probe across: clear on [${diag.clear_on}], blocked on ${(diag.blocked || []).map((b) => `${b.layer} (${b.blocked_by.length})`).join(", ") || "none"}, via sites ${(diag.via_sites || []).length}`);
    if (!nolayer || !nolayer.error) fail("a probe on a missing layer should say so");
  }
  if (!bad.error) fail("a three-number box should be refused");
  for (const [name, m] of [["main", main], ["power", power]]) {
    if (m.error) { fail(`main_paths ${name}: ${m.error}`); continue; }
    const per = new Map();
    for (const l of m.lines) { const a = l.from.split(".")[0], b = l.to.split(".")[0]; if (a === b) fail("a line inside one device"); const k = a < b ? a + "|" + b : b + "|" + a; per.set(k, (per.get(k) || 0) + 1); }
    if (!m.lines_cut) for (const L of m.links) if (per.get(L.a + "|" + L.b) !== L.count) { fail(`link ${L.a}-${L.b} counts ${L.count}, lines ${per.get(L.a + "|" + L.b)}`); break; }
    for (let i = 1; i < m.links.length; i++) if (m.links[i].count > m.links[i - 1].count) { fail("links not busiest first"); break; }
    console.log(`  ${name} paths: ${m.devices.length} devices, ${m.folded} folded, ${m.links.length} pairs${m.links[0] ? `, busiest ${m.links[0].a}-${m.links[0].b} x${m.links[0].count}` : ""}${m.rails ? `, ${m.rails.length} rails` : ""}`);
  }
  console.log(`  ${Date.now() - t0} ms`);
}
console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
