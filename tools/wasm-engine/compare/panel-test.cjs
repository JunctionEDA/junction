// Panelize (pcbnew/analysis/panelize.cpp, kind panelize) and the board extras (board_areas, align_centres) on the
// native engine twin: every demo board alone, mixed with another demo, with each separation, yin-yang and
// dimensions; the panel text is loaded back and run through the DRC, so a panel that KiCad cannot read or that
// shorts copies together fails.
//   node tools/wasm-engine/compare/panel-test.cjs [board.kicad_pcb ...]     (default: demos/*/*.kicad_pcb)
//   JX_ENGINE_BIN   the native twin (default build/pcbnew/junction_engine)
const fs = require("fs"), os = require("os"), path = require("path"), { spawnSync } = require("child_process");
const ROOT = path.join(__dirname, "..", "..", "..");
const BIN = process.env.JX_ENGINE_BIN || path.join(ROOT, "build", "pcbnew", "junction_engine");

function run(lines) {
  const p = spawnSync(BIN, [], { input: lines.map((l) => JSON.stringify(l)).join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 30, env: { ...process.env, LC_ALL: "C.UTF-8" } });
  if (p.status !== 0 && !p.stdout) throw new Error("engine failed: " + (p.stderr || "").slice(-2000));
  return p.stdout.trim().split("\n").filter((l) => l.startsWith("{") || /^\d+$/.test(l));
}
const boards = process.argv.slice(2).length ? process.argv.slice(2)
  : fs.readdirSync(path.join(ROOT, "demos")).flatMap((d) => { const dir = path.join(ROOT, "demos", d); return fs.statSync(dir).isDirectory() ? fs.readdirSync(dir).filter((f) => f.endsWith(".kicad_pcb")).map((f) => path.join(dir, f)) : []; });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "panel-test-"));
let fails = 0, runs = 0;
const fail = (msg) => { fails++; console.log("    FAIL " + msg); };
const small = boards.filter((b) => fs.statSync(b).size < 2e6);
for (const board of boards) {
  const other = small.find((b) => b !== board) || board;
  const otherText = fs.readFileSync(other, "utf8");
  const reqs = [
    { kind: "board_areas" },
    { kind: "panelize", nx: 2, ny: 2, separation: "mousebites", preview: true },
    { kind: "panelize", nx: 3, ny: 1, separation: "vscore", yinyang: true, dimensions: true },
    { kind: "panelize", separation: "tabs", arrange: "column", dimensions: true, boards: [{ nx: 2, ny: 1, yinyang: true }, { text: otherText, name: path.basename(other), nx: 1, ny: 2 }] },
  ];
  const out = run([{ fn: "load", path: path.resolve(board) }, ...reqs.map((r) => ({ fn: "analysis", request: r }))]);
  console.log(path.relative(ROOT, board));
  if (out[0] !== "1") { fail("could not load"); continue; }
  const ans = out.slice(1).map((l) => JSON.parse(l));
  const areas = ans[0];
  if (areas.error) fail("board_areas: " + areas.error);
  else {
    console.log(`  areas: board ${areas.board_area} mm², copper F ${areas.front_copper_area} B ${areas.back_copper_area}, exposed F ${areas.front_exposed_copper_area} B ${areas.back_exposed_copper_area}`);
    if (areas.front_exposed_copper_area > areas.front_copper_area + 1e-6 || areas.back_exposed_copper_area > areas.back_copper_area + 1e-6) fail("exposed copper larger than the copper");
  }
  ans.slice(1).forEach((p, i) => {
    runs++;
    const tag = `panel ${i + 1} (${reqs[i + 1].separation}${reqs[i + 1].boards ? ", mixed" : ""})`;
    if (p.error) { console.log(`  ${tag}: refused: ${p.error}`); return; }
    const errs = (p.checks || []).filter((c) => c.severity === "error"), warns = (p.checks || []).filter((c) => c.severity !== "error");
    console.log(`  ${tag}: ${p.width}×${p.height} mm, ${p.boards} copies, ${p.tabs} tabs, ${p.holes} holes; checks ${errs.length} errors ${warns.length} warnings [${Array.from(new Set((p.checks || []).map((c) => c.code))).join(", ")}]`);
    if (!(p.width > 0 && p.height > 0)) fail(`${tag}: no size`);
    if (typeof p.text !== "string" || !p.text.startsWith("(kicad_pcb")) { fail(`${tag}: no board text`); return; }
    if (i === 0 && !(p.preview && p.preview.lines && p.preview.lines.length)) fail(`${tag}: empty preview`);
    // the panel back through KiCad's reader, and its DRC: copies must not short each other
    const file = path.join(tmp, `p${i}.kicad_pcb`); fs.writeFileSync(file, p.text);
    const back = run([{ fn: "load", path: file }, { fn: "drc", path: file + ".json" }]);
    if (back[0] !== "1") { fail(`${tag}: KiCad cannot read the panel`); return; }
    try {
      const rep = JSON.parse(fs.readFileSync(file + ".json", "utf8"));
      const shorts = (rep.violations || []).filter((v) => v.type === "shorting_items");
      const all = (rep.violations || []).length, unc = (rep.unconnected_items || []).length;
      console.log(`    panel DRC: ${all} violations (${shorts.length} shorts), ${unc} unconnected`);
      const offBoard = (p.checks || []).some((c) => c.code === "part_off_board");
      if (!offBoard && shorts.some((v) => (v.items || []).some((it) => /Board_\d+-/.test(it.description || "")) && new Set((v.items || []).map((it) => ((it.description || "").match(/Board_(\d+)-/) || [])[1]).filter(Boolean)).size > 1)) fail(`${tag}: copies short each other`);
      else if (offBoard && shorts.length) console.log("    (the shorts are the parts the part_off_board check names)");
    } catch (e) { fail(`${tag}: no DRC report (${e.message})`); }
  });
}
console.log(`\n${runs} panels on ${boards.length} boards, ${fails} failures`);
process.exit(fails ? 1 : 0);
