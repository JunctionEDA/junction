#!/usr/bin/env node
// The autorouter as a job (pcbnew/analysis/analysis_job.h), on the native engine twin junction_engine:
//   - an option it does not know, or of the wrong type, is refused by name before anything runs
//   - a run tells its log, its progress and (asked) the state after each pass
//   - a stop keeps the best state so far; a cancel answers with nothing to lay down
//   - a pad shut in by a keep-out is named by the precheck before routing, and the passes skip it
//   - the same board and options give the same route twice
//
//   node autoroute-job-test.cjs <board.kicad_pcb> ...      (default: the demos' pic_programmer)
//   JX_ENGINE_BIN  the native twin (default build/pcbnew/junction_engine)
const fs = require("fs"), path = require("path"), os = require("os"), { spawnSync } = require("child_process");
const ROOT = path.resolve(__dirname, "..", "..", "..");
const BIN = process.env.JX_ENGINE_BIN || path.join(ROOT, "build", "pcbnew", "junction_engine");
const boards = process.argv.slice(2).length ? process.argv.slice(2) : [path.join(ROOT, "demos", "pic_programmer", "pic_programmer.kicad_pcb")];

function engine(board, request) {
  const lines = [JSON.stringify({ fn: "load", path: path.resolve(board) }), JSON.stringify({ fn: "analysis", request })];
  const p = spawnSync(BIN, [], { input: lines.join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 30, env: { ...process.env, LC_ALL: "C.UTF-8" } });
  if (p.status !== 0 && !p.stdout) throw new Error("engine failed: " + (p.stderr || "").slice(-2000));
  const o = p.stdout.trim().split("\n").filter((l) => l.startsWith("{") || /^\d+$/.test(l));
  if (o[0] !== "1") throw new Error("engine could not load " + board + ": " + o[0]);
  const all = o.slice(1).map((l) => JSON.parse(l));
  return { events: all.filter((x) => x.event).map((x) => x.event), answer: all.filter((x) => !x.event).pop() };
}

// a copy of the board without its tracks, arcs and vias (top-level nodes), so there is something to route
function stripped(text, extra) {
  let out = "", from = 0, depth = 0, q = false, start = -1;
  for (let k = 0; k < text.length; k++) {
    const ch = text[k];
    if (q) { if (ch === "\\") k++; else if (ch === '"') q = false; continue; }
    if (ch === '"') { q = true; continue; }
    if (ch === "(") { if (depth === 1) start = k; depth++; continue; }
    if (ch === ")") {
      depth--;
      if (depth === 1 && start >= 0) { if (/^\((segment|arc|via)[\s)]/.test(text.slice(start, start + 9))) { out += text.slice(from, start); from = k + 1; } start = -1; }
    }
  }
  out += text.slice(from);
  const end = out.lastIndexOf(")");
  return out.slice(0, end) + (extra || "") + out.slice(end);
}

let fails = 0, checks = 0;
const check = (name, ok, detail) => { checks++; if (!ok) { fails++; console.log("FAIL " + name + (detail ? ": " + String(detail).slice(0, 400) : "")); } else if (process.env.VERBOSE) console.log("ok   " + name); };
const geometry = (a) => JSON.stringify((a.items || []).map((i) => [i.kind, i.x, i.y, i.x1, i.y1, i.x2, i.y2, i.width, i.layer, i.netName]));

for (const board of boards) {
  const name = path.basename(board, ".kicad_pcb"), dir = fs.mkdtempSync(path.join(os.tmpdir(), "jx-job-"));
  const src = fs.readFileSync(board, "utf8"), bare = path.join(dir, name + ".kicad_pcb"); fs.writeFileSync(bare, stripped(src));
  const pro = board.replace(/\.kicad_pcb$/, ".kicad_pro"); if (fs.existsSync(pro)) fs.copyFileSync(pro, bare.replace(/\.kicad_pcb$/, ".kicad_pro"));
  const opts = { timeMs: 4000, passes: 2 };

  // options are checked first
  let r = engine(bare, { kind: "autoroute", options: { ...opts, allow_vias: false } }).answer;
  check(name + ": a misspelt option is refused by name", r.code === "INVALID_PARAM" && r.field === "allow_vias" && /allowVias/.test(r.error) && !r.items, JSON.stringify(r).slice(0, 300));
  r = engine(bare, { kind: "autoroute", options: { ...opts, passes: "three" } }).answer;
  check(name + ": an option of the wrong type is refused", r.code === "INVALID_PARAM" && r.field === "passes", JSON.stringify(r).slice(0, 300));
  r = engine(bare, { kind: "autoroute", options: { ...opts, netOpts: { GND: { max_vias: 1 } } } }).answer;
  check(name + ": a misspelt net option is refused with its path", r.code === "INVALID_PARAM" && r.field === "netOpts.GND.max_vias", JSON.stringify(r).slice(0, 300));
  r = engine(bare, { kind: "autoroute", validate: true, options: opts }).answer;
  check(name + ": good options validate", r.ok === true);

  // a full run as a job
  const full = engine(bare, { kind: "autoroute", job: true, iterations: true, options: opts });
  const A = full.answer, logs = full.events.filter((e) => e.type === "log"), prog = full.events.filter((e) => e.type === "progress"), iters = full.events.filter((e) => e.type === "iteration");
  check(name + ": the run routes", A && Array.isArray(A.items) && A.items.length > 0 && A.routed > 0, JSON.stringify(A).slice(0, 300));
  check(name + ": the log is streamed and returned", logs.length >= 4 && Array.isArray(A.log) && A.log.length >= logs.length && /^grid /.test(A.log[0]) && A.log.some((l) => /^precheck:/.test(l)) && A.log.some((l) => /^pass 1:/.test(l)) && A.log.some((l) => /^self-check:/.test(l)) && /^finished/.test(A.log[A.log.length - 1]), JSON.stringify(A.log));
  check(name + ": progress events carry the pass and counts", prog.length >= 1 && prog.every((e) => e.kind === "autoroute" && e.stage === "pass" && e.total > 0 && e.progress >= 0 && e.progress <= 1));
  check(name + ": each pass is an iteration with its copper", iters.length >= 1 && iters.every((e) => Array.isArray(e.items) && typeof e.best === "boolean") && iters[0].items.length > 0);
  check(name + ": the self-check is reported", A.selfCheck && A.selfCheck.checked >= A.routed - 0 && Array.isArray(A.selfCheck.removed));
  check(name + ": a full run is not marked stopped", A.stopped === undefined || A.stopped === "deadline", A.stopped);

  // the same again, without a listener: the same copper
  const again = engine(bare, { kind: "autoroute", options: opts }).answer;
  check(name + ": the same board and options give the same route", geometry(again) === geometry(A) && again.routed === A.routed, `${again.routed} vs ${A.routed}, ${again.items.length} vs ${A.items.length} items`);

  // stop and keep, cancel
  const n = Math.max(6, Math.floor(full.events.length / 3));
  const st = engine(bare, { kind: "autoroute", job: true, jobStopAfter: { events: n, control: 1 }, options: opts });
  check(name + ": a stop keeps what is routed", st.answer.stopped === "stopped" && Array.isArray(st.answer.items) && st.answer.items.length > 0 && st.answer.routed > 0 && st.answer.routed <= A.routed && /^stopped/.test(st.answer.log[st.answer.log.length - 1]), JSON.stringify({ stopped: st.answer.stopped, routed: st.answer.routed, last: (st.answer.log || []).slice(-1) }));
  check(name + ": a stopped run ends early", st.events.length < full.events.length, `${st.events.length} of ${full.events.length} events`);
  const ca = engine(bare, { kind: "autoroute", job: true, jobStopAfter: { events: n, control: 2 }, options: opts });
  check(name + ": a cancel lays nothing down", ca.answer.cancelled === true && !ca.answer.items, JSON.stringify(ca.answer).slice(0, 200));

  // pours: the engine plans ground and supply pours itself, sized for the current it is given
  const pin = { ...opts, pours: { currents: { VCC: 3 } } };
  r = engine(bare, { kind: "autoroute", options: { ...opts, pours: { currents: { VCC: 3 }, tempRise: 10, spacing: 3 } } }).answer;
  check(name + ": a misspelt pours option is refused by name", r.code === "INVALID_PARAM" && /^pours\.spacing/.test(r.field || ""), JSON.stringify(r).slice(0, 300));
  const pp = engine(bare, { kind: "autoroute", options: pin }).answer, rep = (pp.pours || []).find((q) => q.net === "VCC");
  check(name + ": pours: zones planned, each with a net, a layer and an outline", (pp.zones || []).length > 0 && pp.zones.every((z) => z.netName && z.layer && z.outline && z.outline.length >= 3), JSON.stringify(pp.zones || pp).slice(0, 300));
  check(name + ": pours: VCC's report gives the current and an IPC-2221 width (3 A, 10 K: over 1 mm on 1 oz)", !!rep && rep.current === 3 && rep.source === "given" && rep.width >= 1.0, JSON.stringify(pp.pours).slice(0, 400));
  if (process.env.DUMP) fs.writeFileSync(process.env.DUMP, JSON.stringify(pp));
  // (a stub under 0.1 mm inside a pad may keep the class width)
  const vccTracks = (pp.items || []).filter((i) => i.netName === "VCC" && i.width > 0 && Math.hypot(i.x2 - i.x1, i.y2 - i.y1) > 0.1);
  check(name + ": pours: the supply's own tracks are laid at its width", vccTracks.length > 0 && vccTracks.every((i) => i.width >= rep.width - 1e-6), JSON.stringify(vccTracks.slice(0, 3)));
  check(name + ": pours: the same run twice lays the same copper", geometry(engine(bare, { kind: "autoroute", options: pin }).answer) === geometry(pp));
  check(name + ": pours left off plan no zones", !(engine(bare, { kind: "autoroute", options: opts }).answer.zones || []).length);

  // a pad shut in by a keep-out: named before routing, and skipped by the passes
  const model = engine(bare, { kind: "autoroute", dump: "model" }).answer;
  const first = (A.connections || []).find((c) => c.routed && c.from && c.from.pad);
  if (first) {
    const x = first.from.x, y = first.from.y, h = 2.2;
    const layers = (A.grid.layers || ["F.Cu", "B.Cu"]).map((l) => `"${l}"`).join(" ");
    const keepout = `\n\t(zone (net 0) (net_name "") (layers ${layers}) (uuid "00000000-0000-4000-8000-00000000a001") (name "sealed") (hatch edge 0.5)
\t\t(connect_pads (clearance 0)) (min_thickness 0.25)
\t\t(keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour allowed) (footprints allowed))
\t\t(fill (thermal_gap 0.5) (thermal_bridge_width 0.5))
\t\t(polygon (pts (xy ${x - h} ${y - h}) (xy ${x + h} ${y - h}) (xy ${x + h} ${y + h}) (xy ${x - h} ${y + h}))))\n`;
    const shut = path.join(dir, name + "-shut.kicad_pcb"); fs.writeFileSync(shut, stripped(src, keepout));
    if (fs.existsSync(pro)) fs.copyFileSync(pro, shut.replace(/\.kicad_pcb$/, ".kicad_pro"));
    const s1 = engine(shut, { kind: "autoroute", job: true, options: opts });
    const sealed = s1.answer.sealed || [];
    check(name + ": the precheck names the shut pad " + first.from.pad, sealed.some((q) => q.pad === first.from.pad && q.net === first.net && /no .* track can leave/.test(q.detail)), JSON.stringify(sealed).slice(0, 400));
    const at = s1.events.findIndex((e) => e.type === "log" && /^precheck: /.test(e.line) && e.line.includes(first.from.pad)), p1 = s1.events.findIndex((e) => e.type === "progress");
    check(name + ": it is said before routing starts", at >= 0 && (p1 < 0 || at < p1), `log ${at}, first progress ${p1}`);
    const s0 = engine(shut, { kind: "autoroute", options: { ...opts, precheck: false } }).answer;
    check(name + ": without the precheck nothing is called sealed, and no more is routed", (s0.sealed || []).length === 0 && s0.routed <= s1.answer.routed, `${s0.routed} without, ${s1.answer.routed} with`);
  } else check(name + ": a routed connection with a pad to shut in", false);
  void model;
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`${checks} checks, ${fails} failed`);
process.exit(fails ? 1 : 0);
