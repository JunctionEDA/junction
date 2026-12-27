// sim-signals.test.js — the simulator's signal handling that KiCad's simulator frame does in C++ and the web one
// had not: SIM_SIGNAL (eeschema/sim/sim_signal_utils.cpp, ported in sim/sim-signal.ts) — device voltages V(R1),
// net names quoted for ngspice, the .meas helpers — SIMULATOR_FRAME_UI::calculateMultiRunSteps, and what the
// WebAssembly ngspice reads (.include / .lib nested in libraries) or cannot run (OSDI, d_cosim).  The expectations
// are read off the C++; the simulation cases run the real ngspice build (static/dist/pyodide/ngspice.mjs) and
// compare ngspice's own vectors with each other, nothing computed here stands in for a result.
// Run: node server/static/tests/sim-signals.test.js
"use strict";
const path = require("path"), fs = require("fs"), assert = require("assert");
const { pathToFileURL } = require("url");
const { webPath } = require("./web-path");
require(path.join(__dirname, "..", "kicad-canvas.js")); require(path.join(__dirname, "..", "sch-tools.js"));
const K = globalThis.KiCadCanvas, N = K.pcbNetlist, sch = globalThis.CollabTools.sch;
const esbuild = require("esbuild");
const M = (() => {
  const out = esbuild.buildSync({ stdin: { contents: 'export * as SP from "./sim/spice-netlist"; export * as SL from "./dialogs/sim-model-logic"; export { NGSPICE } from "./dialogs/sim-model-ngspice"; export * as L from "./sim/sim-logic"; export * as G from "./sim/sim-signal"; export * as SPICE from "./plugins/spice"; export * as BL from "./sim/builtin-libs"; export * as W from "./sim/ngspice-wasm";', resolveDir: webPath("domains", "pcb"), loader: "ts" },
    bundle: true, format: "cjs", write: false, platform: "node", logLevel: "silent" });
  const mod = { exports: {} }; new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
})();
const { SP, SL, L, G, W, BL } = M;
SL.setNgspiceData(M.NGSPICE);
let passed = 0, failed = 0; const queue = []; const test = (name, fn) => queue.push([name, fn]);
console.log("Simulator signals (SIM_SIGNAL), multi-run steps and the WebAssembly ngspice's files");

// ---------------------------------------------------------------- SIM_SIGNAL, as sim_signal_utils.cpp reads them
test("QuoteNetNames: whole net names only, any case, quoted names left alone", () => {
  const nets = ["/in", "/out", "Net-(R1-Pad1)", "A", "A-B", "IN"];
  assert.strictEqual(G.quoteNetNames("V(/in)-V(/out)", nets), 'V("/in")-V("/out")');
  assert.strictEqual(G.quoteNetNames("v(/IN)*2", nets), 'v("/IN")*2');
  // "IN" is not quoted inside "SIN(" nor "A" inside net "A-B"
  assert.strictEqual(G.quoteNetNames("SIN(V(A-B))", nets), 'SIN(V("A-B"))');
  assert.strictEqual(G.quoteNetNames('V("/in")', nets), 'V("/in")');
  assert.strictEqual(G.quoteNetNames("V(Net-(R1-Pad1))", nets), 'V("Net-(R1-Pad1)")');
});
test("ExpandDeviceVoltages: V(R1), VDB(R1), VM(R1) ... become the part's terminal voltage, any case, nothing rescanned", () => {
  const d = new Map([["R1", "V(a) - V(b)"], ["D1", "V(x)"]]);
  assert.strictEqual(G.expandDeviceVoltages("V(R1)", d), "(V(a) - V(b))");
  assert.strictEqual(G.expandDeviceVoltages("vdb(r1)+VP(D1)", d), "db(V(a) - V(b))+ph(V(x))");
  assert.strictEqual(G.expandDeviceVoltages("V(R2)+mV(R1)", d), "V(R2)+mV(R1)");
  assert.strictEqual(G.expandDeviceVoltages('"V(R1)"', d), '"V(R1)"');
});
test("DeviceVoltageExpression: model pin order, ground folded, nothing for a shorted or 3-pin part", () => {
  assert.strictEqual(G.deviceVoltageExpression(["1", "2"], ["2", "1"], ["b", "a"]), "V(a) - V(b)");
  assert.strictEqual(G.deviceVoltageExpression(["1", "2"], ["1", "2"], ["a", "0"]), "V(a)");
  assert.strictEqual(G.deviceVoltageExpression(["1", "2"], ["1", "2"], ["GND", "b"]), "-V(b)");
  assert.strictEqual(G.deviceVoltageExpression(["1", "2"], ["1", "2"], ["a", "a"]), "");
  assert.strictEqual(G.deviceVoltageExpression(["1", "2", "3"], ["1", "2", "3"], ["a", "b", "c"]), "");
});
test("rebuildDeviceVoltages: enabled two-pin parts, a net of the same name owns V(ref), ids kept across rebuilds", () => {
  const dv = new G.DeviceVoltages();
  const items = [{ name: "R1", enabled: true, pins: [{ symbolPin: "1" }, { symbolPin: "2" }], pinNumbers: ["1", "2"], pinNetNames: ["/in", "/out"] },
    { name: "R2", enabled: false, pins: [{ symbolPin: "1" }, { symbolPin: "2" }], pinNumbers: ["1", "2"], pinNetNames: ["/out", "0"] },
    { name: "Q1", enabled: true, pins: [{ symbolPin: "1" }, { symbolPin: "2" }, { symbolPin: "3" }], pinNumbers: ["1", "2", "3"], pinNetNames: ["c", "b", "e"] },
    { name: "C1", enabled: true, pins: [{ symbolPin: "1" }, { symbolPin: "2" }], pinNumbers: ["1", "2"], pinNetNames: ["/out", "0"] }];
  dv.rebuild(items, ["/in", "/out", "c1"]);
  assert.deepStrictEqual(dv.names(), ["V(R1)"]);
  dv.rebuild(items, ["/in", "/out"]);
  assert.deepStrictEqual(dv.names(), ["V(C1)", "V(R1)"]);
  assert.strictEqual(dv.idOf("v(r1)"), 0); assert.strictEqual(dv.idOf("V(C1)"), 1);
  assert.deepStrictEqual(dv.lets(["/in", "/out"]), ['let kicad_vdev0 = V("/in") - V("/out")', 'let kicad_vdev1 = V("/out")']);
  assert.strictEqual(dv.expand("VDB(R1)"), "db(V(/in) - V(/out))");
});
test("SplitMeasurement / IsMeasVector / MeasurableSignal / IsDerivedSignalVector", () => {
  assert.deepStrictEqual(G.splitMeasurement("MAX V(out) from=1m to=2m"), { func: "MAX", signal: "V(out)", params: "from=1m to=2m" });
  assert.deepStrictEqual(G.splitMeasurement("  AVG V(a)>=V(b)  "), { func: "AVG", signal: "V(a)>=V(b)", params: "" });
  assert.deepStrictEqual(G.splitMeasurement("MIN x == y"), { func: "MIN", signal: "x == y", params: "" });
  assert.deepStrictEqual(G.splitMeasurement("PP"), { func: "PP", signal: "", params: "" });
  for (const s of ["V(out)", "vdb(out)", "I(R1)", "user0", 'V("a-b")']) assert.ok(G.isMeasVector(s), s);
  for (const s of ["V(a)-V(b)", "db(V(a))", "a+b", ""]) assert.ok(!G.isMeasVector(s), s);
  assert.strictEqual(G.measurableSignal("V(out)", "gain"), "vdb(out)");
  assert.strictEqual(G.measurableSignal("V(a)-V(b)", "gain"), "db(V(a)-V(b))");
  assert.strictEqual(G.measurableSignal("S_1_1", "amplitude"), "mag(S_1_1)");
  assert.strictEqual(G.measurableSignal("V(out)", "phase"), null);
  assert.strictEqual(L.measurementFor("MAX", "S_2_1 (amplitude)"), "MAX mag(S_2_1)");
  assert.ok(G.isDerivedSignalVector("USER3") && G.isDerivedSignalVector("kicad_vdev12") && !G.isDerivedSignalVector("user") && !G.isDerivedSignalVector("userx"));
  assert.ok(G.parensBalanced('V("a(b")') && !G.parensBalanced("V(a))("));
  assert.deepStrictEqual(G.extractSignalRefs("div(V(a,b))+VDB(c)-I(R1)+P(Q1)+V(0)"), ["V(a)", "V(b)", "V(c)", "I(R1)", "P(Q1)"]);
});
test("UpdateMeasurement's commands: an expression or device voltage measured through its vector, power as <dev>:power", () => {
  const dv = new Map([["V(R1)", "kicad_vdev0"]]);
  const sig = (s) => dv.get(s) || s;
  assert.deepStrictEqual(G.measurementCommands("MAX V(out)", "TRAN", 0, sig, ["out"]), { lets: [], meas: "meas TRAN meas_result_0 MAX V(out)", result: "meas_result_0" });
  assert.deepStrictEqual(G.measurementCommands("MAX V(R1) from=1m", "TRAN", 1, sig, []), { lets: [], meas: "meas TRAN meas_result_1 MAX kicad_vdev0 from=1m", result: "meas_result_1" });
  assert.deepStrictEqual(G.measurementCommands("RMS V(/a)-V(/b)", "TRAN", 2, sig, ["/a", "/b"]), { lets: ['let meas_signal_2 = V("/a")-V("/b")'], meas: "meas TRAN meas_result_2 RMS meas_signal_2", result: "meas_result_2" });
  assert.strictEqual(G.measurementCommands("AVG P(R1)", "TRAN", 3, sig, []).meas, "meas TRAN meas_result_3 AVG R1:power");
  assert.strictEqual(G.measurementCommands("WHEN V(out)=1", "TRAN", 4, sig, []).meas, "meas TRAN meas_result_4 WHEN V(out)=1");
});
test("calculateMultiRunSteps: every combination, first tuner slowest, max(2, steps) each, at most 12", () => {
  assert.deepStrictEqual(G.multiRunSteps([{ min: 1, max: 3, steps: 3 }]), [[1], [2], [3]]);
  assert.deepStrictEqual(G.multiRunSteps([{ min: 0, max: 1, steps: 1 }, { min: 10, max: 20, steps: 2 }]), [[0, 10], [0, 20], [1, 10], [1, 20]]);
  assert.strictEqual(G.multiRunSteps([{ min: 0, max: 1, steps: 5 }, { min: 0, max: 1, steps: 5 }]).length, 12);
  assert.deepStrictEqual(G.multiRunSteps([]), []);
});
test("signalsFor: the device voltages after the nets when all voltages are saved (TRAN, DC, AC, FFT), not for OP or NOISE", () => {
  const c = { items: [{ name: "R1", nodes: ["a", "b"] }], nets: ["a", "b"], directives: [] };
  assert.deepStrictEqual(L.signalsFor("TRAN", c, L.OPT_SAVE_V, [], false, ["V(R1)"]), ["V(a)", "V(b)", "V(R1)"]);
  assert.deepStrictEqual(L.signalsFor("AC", c, L.OPT_SAVE_V, [], false, ["V(R1)"]).slice(-2), ["V(R1) (gain)", "V(R1) (phase)"]);
  assert.ok(!L.signalsFor("NOISE", c, L.OPT_SAVE_V, [], false, ["V(R1)"]).includes("V(R1)"));
  assert.ok(!L.signalsFor("TRAN", c, 0, [], false, ["V(R1)"]).includes("V(R1)"));
});
test("user-defined signals: device voltages expanded and net names quoted (applyUserDefinedSignals)", () => {
  const dv = new G.DeviceVoltages();
  dv.rebuild([{ name: "R1", enabled: true, pins: [{ symbolPin: "1" }, { symbolPin: "2" }], pinNumbers: ["1", "2"], pinNetNames: ["/in", "/out"] }], ["/in", "/out"]);
  assert.strictEqual(L.userSignalLet(0, "V(R1)*1k", (e) => dv.expand(e), ["/in", "/out"]), 'let user0 = (v("/in") - v("/out"))*1k');
  assert.strictEqual(L.userSignalLet(1, "P(R1)+V(/out)", (e) => dv.expand(e), ["/in", "/out"]), 'let user1 = r1:power+v("/out")');
});
test("includedFiles / resolveIncluded: .include, .inc, .lib <file> <section>, quoted or not; relative to the including file", () => {
  const t = '.include "models/a.lib"\n.INC b.lib\n.lib \'c.lib\' TT\n.lib TT\n* .include "no.lib"\n.endl\n.include models/a.lib\n';
  assert.deepStrictEqual(W.includedFiles(t), ["models/a.lib", "b.lib", "c.lib"]);
  assert.strictEqual(W.resolveIncluded("/sim.cir", "models/a.lib"), "/models/a.lib");
  assert.strictEqual(W.resolveIncluded("/models/a.lib", "../shared/b.lib"), "/shared/b.lib");
  assert.strictEqual(W.resolveIncluded("/models/a.lib", "./sub/c.lib"), "/models/sub/c.lib");
  assert.strictEqual(W.resolveIncluded("/models/a.lib", "/abs/d.lib"), "/abs/d.lib");
});
test("wasmUnsupported: OSDI, d_cosim and a code model library of one's own are named before the run", () => {
  assert.strictEqual(W.wasmUnsupported("* x\nR1 a 0 1k\n.op\n.end\n").length, 0);
  const said = W.wasmUnsupported(".control\npre_osdi psp103.osdi\n.endc\n.model co d_cosim(simulation=\"x.so\")\n.control\ncodemodel /my/foo.cm\n.endc\n");
  assert.strictEqual(said.length, 3); assert.ok(/OSDI/.test(said[0]) && /d_cosim/.test(said[1]) && /foo\.cm/.test(said[2]), said.join("\n"));
});

// ---------------------------------------------------------------- through ngspice
const ENGINE = path.join(__dirname, "..", "dist", "pyodide", "ngspice.mjs");
const QA = path.join(__dirname, "..", "..", "..", "qa", "data", "eeschema", "spice_netlists");
const helpers = { symbolPins: sch._.symbolPins, isPower: (d, it) => sch._.isPowerSymbol(d, String((K.kid(it.node, "lib_id") || [])[1])) };
function exportFile(file) {
  const dir = path.dirname(file), name = path.basename(file, ".kicad_sch"), files = new Map();
  const get = (f) => {
    if (!files.has(f)) { const p = path.join(dir, f); if (!fs.existsSync(p)) files.set(f, null); else { const text = fs.readFileSync(p, "utf8"); files.set(f, { doc: K.parseDoc(text, "kicad_sch"), uuid: String((K.kid(K.parse(text), "uuid") || [])[1]), file: f }); } }
    return files.get(f);
  };
  const nl = N.buildNetlist(get(path.basename(file)), (f) => get(f), helpers, name);
  const sheets = nl.instances.map((i) => ({ index: i.index, uuidPath: i.uuidPath, doc: get(i.file).doc }));
  const { symbols, texts } = SP.readHierarchy({ sheets, netMap: nl.netMap, symbolPins: helpers.symbolPins, isPower: helpers.isPower, project: name });
  let items = [];
  const out = SP.spiceNetlist({ symbols, texts, options: SP.OPTION_SAVE_ALL_VOLTAGES | SP.OPTION_SAVE_ALL_CURRENTS | SP.OPTION_SIM_COMMAND, report: () => undefined, items: (l) => { items = l; }, library: (p) => {
    const b = BL.builtinLibrary(p); if (b !== null) return SL.parseSpiceLibrary(b);
    const f = path.join(dir, p.replace(/^\$\{KIPRJMOD\}\//, "")); if (!fs.existsSync(f)) return null; return SL.parseSpiceLibrary(fs.readFileSync(f, "utf8")); } });
  return { out, items, dir };
}
let sp = null;
const open = async () => { if (!sp || sp.dead) sp = await M.SPICE.open(pathToFileURL(ENGINE).href); return sp; };
async function runNetlist(net, files, lets, behavior = "ltpsa") {
  const s = await open();
  for (const [p, t] of Object.entries(files || {})) s.write(p, t);
  s.write("/sim.cir", W.forWasmNgspice(net));
  await s.exec(["destroy all", "remcirc"]);
  const r = await s.exec([`set ngbehavior=${behavior}`, "source /sim.cir", "run"]);
  const l = lets && lets.length ? await s.exec(lets) : { out: "", err: [] };
  s.remove("/o.raw"); await s.exec(["set filetype=ascii", "write /o.raw"]);
  const raw = s.read("/o.raw"); const plots = raw ? L.parseRaw(new TextDecoder().decode(raw)) : [];
  return { r, l, plot: plots[plots.length - 1] || null, s };
}
if (fs.existsSync(ENGINE)) {
  test("ngspice: qa rectifier — V(D1) and V(R1) (kicad_vdev) are ngspice's v(a) - v(b), a quoted user signal and a measurement read them", async () => {
    const file = path.join(QA, "rectifier", "rectifier.kicad_sch");
    const { out, items, dir } = exportFile(file);
    const files = {}; for (const p of W.includedFiles(out)) { const f = path.join(dir, p); if (fs.existsSync(f)) files[W.resolveIncluded("/sim.cir", p)] = W.forWasmNgspice(fs.readFileSync(f, "utf8")); }
    const circuit = L.readCircuit(out), dv = new G.DeviceVoltages(); dv.rebuild(items, circuit.nets);
    const nets = G.quotableNets(circuit.nets);
    assert.ok(dv.names().includes("V(D1)") && dv.names().includes("V(R1)"), dv.names().join(" "));
    const user = L.userSignalLet(0, "V(D1)+V(R1)", (e) => dv.expand(e), nets);
    const { r, l, plot, s } = await runNetlist(out.replace(/^\.include "(?!\/)/gm, '.include "/'), files, [...dv.lets(nets), user]);
    assert.ok(plot, r.err.join("\n")); assert.deepStrictEqual(l.err.filter((e) => e.trim()), [], l.err.join("\n"));
    const d1 = items.find((x) => x.name === "D1"), nA = d1.pinNetNames[d1.pinNumbers.indexOf(d1.pins[0].symbolPin)], nK = d1.pinNetNames[d1.pinNumbers.indexOf(d1.pins[1].symbolPin)];
    const vd = L.derivedVector(plot, G.deviceVectorName(dv.idOf("V(D1)"))), va = L.findVector(plot, `V(${nA})`), vk = L.findVector(plot, `V(${nK})`);
    assert.ok(vd && va && vk, plot.vectors.map((v) => v.name).join(" "));
    for (let i = 0; i < vd.re.length; i += 25) assert.ok(Math.abs(vd.re[i] - (va.re[i] - (nK === "0" ? 0 : vk.re[i]))) < 1e-9, `V(D1) at ${i}`);
    // the diode blocks the negative half-wave (the input's -5 V less the capacitor's charge) and conducts the positive
    assert.ok(Math.min(...vd.re) < -5 && Math.max(...vd.re) > 0.3, `V(D1) ${Math.min(...vd.re)} .. ${Math.max(...vd.re)}`);
    const u = L.derivedVector(plot, "user0"), vr = L.derivedVector(plot, G.deviceVectorName(dv.idOf("V(R1)")));
    assert.ok(u && vr, plot.vectors.map((v) => v.name).join(" ") + " " + dv.lets(nets).join("; ") + "; " + user); for (let i = 0; i < u.re.length; i += 25) assert.ok(Math.abs(u.re[i] - (vd.re[i] + vr.re[i])) < 1e-9);
    // a measurement of a device voltage and of an expression with net names ngspice would read as a division
    const c1 = G.measurementCommands("MAX V(D1)", "tran", 0, (x) => (dv.idOf(x) !== null ? G.deviceVectorName(dv.idOf(x)) : x), nets);
    const m1 = await s.exec(["unlet meas_result_0", ...c1.lets, c1.meas]);
    const got1 = Number((/meas_result_0\s*=\s*(\S+)/.exec(m1.out) || [])[1]);
    assert.ok(Math.abs(got1 - Math.max(...vd.re)) < 1e-6 * Math.max(1, Math.abs(got1)), `${m1.out} ${m1.err}`);
    const slash = nets.filter((n) => /[/+-]/.test(n));
    if (slash.length >= 1) {
      const c2 = G.measurementCommands(`MAX V(${slash[0]})*2`, "tran", 1, (x) => x, nets);
      assert.ok(c2.lets.length === 1 && c2.lets[0].includes(`"${slash[0]}"`), c2.lets.join());
      const m2 = await s.exec(["unlet meas_result_1", ...c2.lets, c2.meas]);
      const got2 = Number((/meas_result_1\s*=\s*(\S+)/.exec(m2.out) || [])[1]);
      assert.ok(Math.abs(got2 - 2 * Math.max(...L.findVector(plot, `V(${slash[0]})`).re)) < 1e-6, `${m2.out} ${m2.err}`);
    }
  });
  test("ngspice: a library's own .include and .lib, relative to the library, found where resolveIncluded writes them", async () => {
    const libs = { "/models/top.lib": '.include "sub/r.lib"\n.lib "../shared/sect.lib" TT\n', "/models/sub/r.lib": ".subckt myr a b\nR1 a b 2k\n.ends\n", "/shared/sect.lib": ".lib TT\n.subckt half a b\nR1 a b 1k\n.ends\n.endl TT\n" };
    const net = '* nested\n.include "models/top.lib"\nV1 a 0 1\nX1 a b myr\nX2 b 0 half\n.op\n.end\n';
    // what stageIncludes writes: every file the netlist and its libraries name, where ngspice looks for it
    const want = new Set(); const q = [["/sim.cir", net]];
    while (q.length) { const [f, t] = q.shift(); for (const p of W.includedFiles(t)) { const at = W.resolveIncluded(f, p); if (!want.has(at)) { want.add(at); q.push([at, libs[at] || ""]); } } }
    assert.deepStrictEqual([...want].sort(), ["/models/sub/r.lib", "/models/top.lib", "/shared/sect.lib"]);
    // (in the PSpice and LTspice compatibility modes ngspice 45 reads every .lib as an .include, so a section is
    // not found there, on the desktop too)
    const { r, s } = await runNetlist(net, libs, [], "kicad");
    const p = await s.exec(["print v(b)"]);
    assert.ok(/v\(b\) = 3\.33333\de-01/.test(p.out), p.out + r.err.join("\n"));
  });
  test("ngspice: OSDI is not in this build (what wasmUnsupported says is so)", async () => {
    const s = await open();
    const r = await s.exec(["pre_osdi /x.osdi"]);
    assert.ok(/no such command/i.test(r.out + r.err.join("\n")), r.out + r.err.join("\n"));
  });
} else console.log("  (ngspice runtime not built: the simulation cases are skipped)");

(async () => {
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log("  ok   " + name); }
    catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || e).toString().split("\n").slice(0, 8).join("\n       ")); }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
