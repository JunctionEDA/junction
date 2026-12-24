// node server/static/tests/constraint-manager.test.js — the Constraint Manager (pcb-tools/constraint-manager.ts): its
// model kept in the rules file's block, the KiCad custom rules made from it (parsed back by the DRC's own parser),
// which match groups KiCad's skew rule can check and which Junction checks, the measured figures (nets, pairs, a net
// chain through a series resistor), the DRC markers, and the match group tuner (pcb-tools/bus-tune.ts): a bus with a
// chain and a pair brought within its tolerance in one undo step, the pair kept coupled and phase tuned.
// `npm run build` (or build:canvas + build:pcb-tools) must have produced static/kicad-canvas.js and static/pcb-tools.js.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools, pcb = globalThis.CollabTools.pcb;
const CM = P.constraintManager;
const IU = 1e6;

// A bus DQ0..DQ3 (straight runs 4 mm apart), a pair CLK_P / CLK_N (0.2 mm tracks, 0.2 mm gap) and the chain A: J1 pad
// to R1 (net A_1), R1 to U1 (net A_2), the chain's terminal pads on J1 and U1.
const seg = (x1, y1, x2, y2, net, id) => `(segment (start ${x1} ${y1}) (end ${x2} ${y2}) (width 0.2) (layer "F.Cu") (net "${net}") (uuid "${id}"))`;
const pad = (n, x, net, id) => `(pad "${n}" smd rect (at ${x} 0) (size 0.5 0.5) (layers "F.Cu") (net "${net}") (uuid "${id}"))`;
const BOARD = `(kicad_pcb (version 20260624) (generator "pcbnew")
  (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
  (setup (pad_to_mask_clearance 0))
  (net 0 "") (net 1 "DQ0") (net 2 "DQ1") (net 3 "DQ2") (net 4 "DQ3") (net 5 "CLK_P") (net 6 "CLK_N") (net 7 "A_1") (net 8 "A_2") (net 9 "GND")
  ${seg(10, 10, 40, 10, "DQ0", "d0")}
  ${seg(10, 14, 36, 14, "DQ1", "d1")}
  ${seg(10, 18, 32, 18, "DQ2", "d2")}
  ${seg(10, 22, 39, 22, "DQ3", "d3")}
  ${seg(10, 30, 40, 30, "CLK_P", "cp")}
  ${seg(10, 30.4, 38.5, 30.4, "CLK_N", "cn")}
  (footprint "J" (layer "F.Cu") (uuid "fJ1") (at 10 50) (property "Reference" "J1" (at 0 0) (layer "F.SilkS") (uuid "rJ1")) ${pad("1", 0, "A_1", "pJ1")})
  (footprint "R_0402" (layer "F.Cu") (uuid "fR1") (at 30 50) (property "Reference" "R1" (at 0 0) (layer "F.SilkS") (uuid "rR1")) ${pad("1", -0.5, "A_1", "pR1a")} ${pad("2", 0.5, "A_2", "pR1b")})
  (footprint "U" (layer "F.Cu") (uuid "fU1") (at 52 50) (property "Reference" "U1" (at 0 0) (layer "F.SilkS") (uuid "rU1")) ${pad("1", 0, "A_2", "pU1")})
  ${seg(10, 50, 29.5, 50, "A_1", "a1")}
  ${seg(30.5, 50, 52, 50, "A_2", "a2")}
  (net_chains (net_chain (name "A") (members (net "A_1") (net "A_2")) (terminal_pad "pJ1") (terminal_pad "pU1")))
)`;
function fakeCtx(rules, pro) {
  const doc = K.parseDoc(BOARD, "kicad_pcb");
  const log = { commits: [], toasts: [] };
  const ctx = {
    K, doc, IU, isSch: false, zoom: 1, pxPerMm: 4, gridPitch: 0.05, snapOn: true, selected: null, items: [], viewOnly: false, live: true, customRules: rules || null, designSettings: pro || undefined,
    snap: (mm) => mm, worldMm: () => [0, 0], requestRender() {}, applyLocal() {}, setSelected() {},
    commit(changes, label, opts) { log.commits.push({ changes, label, opts: opts || {} }); for (const c of changes) K.applyChange(doc, c, IU); pcb.onDocChanged(ctx); },
    toast(m) { log.toasts.push(m); }, setTool(t) { log.tool = t; pcb.onActivate(t, ctx); },
  };
  pcb.onDocChanged(ctx); pcb.setLayer(ctx, "F.Cu");
  return { ctx, log, doc };
}
const S = () => P.designSettings(null);
const BUS = { v: 1, objects: [
  { kind: "net", name: "DQ0", width: { min: 0.15, opt: 0.2 }, clearance: 0.25, viaDiameter: 0.5, viaDrill: 0.25, viaCount: 2 },
  { kind: "pair", name: "CLK_|CLK_P|CLK_N", gap: { min: 0.18, opt: 0.2, max: 0.25 }, uncoupled: 3, phase: 0.1 },
  { kind: "chain", name: "A", length: { min: 40, max: 60 }, stub: 1 },
  { kind: "class", name: "Default", length: { max: 200 } },
  { kind: "net", name: "DQ3" },   // nothing set: dropped
], groups: [{ name: "BUS", members: [{ kind: "net", name: "DQ0" }, { kind: "net", name: "DQ1" }, { kind: "net", name: "DQ2" }, { kind: "net", name: "DQ3" }, { kind: "pair", name: "CLK_|CLK_P|CLK_N" }, { kind: "chain", name: "A" }], tolerance: 0.5, unit: "mm" }] };

test("the model round-trips through the rules file's block, after the person's own rules", () => {
  const own = "(version 1)\n(rule \"mine\" (constraint clearance (min 0.3mm)) (condition \"A.NetName == 'GND'\"))\n";
  const text = CM.withModel(own, BUS);
  assert.ok(text.startsWith(own.trim()), "the person's rules stay first");
  assert.ok(text.indexOf(CM.CM_BEGIN) > text.indexOf("mine"));
  const back = CM.readModel(text);
  assert.equal(back.objects.length, 4, "the empty DQ3 object is dropped");
  assert.deepEqual(back.groups[0].members.length, 6);
  // writing it again replaces the block, an empty model takes it out
  const again = CM.withModel(text, back); assert.equal(again.split(CM.CM_BEGIN).length, 2); assert.equal(again, CM.withModel(again, back));
  const gone = CM.withModel(text, CM.emptyModel()); assert.ok(!gone.includes(CM.CM_BEGIN)); assert.match(gone, /rule "mine"/);
});

test("the rules are KiCad custom rules the DRC's parser reads without an error", () => {
  const text = CM.withModel(null, BUS); const d = P.parseDru(text);
  assert.deepEqual(d.errors, []); assert.ok(!d.messages.some((m) => m.severity === "error"), JSON.stringify(d.messages));
  const by = Object.fromEntries(d.rules.map((r) => [r.name, r]));
  const net = by["CM net DQ0"]; assert.ok(net, Object.keys(by).join(", "));
  const tw = net.constraints.find((c) => c.type === "track_width"); assert.equal(tw.min, 0.15); assert.equal(tw.opt, 0.2);
  assert.equal(net.constraints.find((c) => c.type === "clearance").min, 0.25);
  assert.equal(net.constraints.find((c) => c.type === "via_count").max, 2);
  const vias = by["CM net DQ0 vias"]; assert.equal(vias.constraints.find((c) => c.type === "via_diameter").min, 0.5); assert.equal(vias.constraints.find((c) => c.type === "hole_size").min, 0.25);
  assert.match(text, /\(condition "A\.Type == 'Via' && \(A\.NetName == 'DQ0'\)"\)/);
  const pr = by["CM pair CLK"]; assert.ok(pr);
  assert.equal(pr.constraints.find((c) => c.type === "diff_pair_gap").max, 0.25); assert.equal(pr.constraints.find((c) => c.type === "diff_pair_uncoupled").max, 3);
  const ch = by["CM chain A"]; assert.equal(ch.constraints.find((c) => c.type === "net_chain_length").min, 40); assert.equal(ch.constraints.find((c) => c.type === "stub_length").max, 1);
  assert.match(text, /A\.inNetChain\('A'\)/);
  assert.equal(by["CM class Default"].constraints.find((c) => c.type === "length").max, 200);
  // order: class, chain, pair, net, so the more particular object's rule wins (the DRC takes the last match)
  const order = d.rules.map((r) => r.name); assert.ok(order.indexOf("CM class Default") < order.indexOf("CM chain A") && order.indexOf("CM chain A") < order.indexOf("CM pair CLK") && order.indexOf("CM pair CLK") < order.indexOf("CM net DQ0"));
  // the group has a chain in it: no skew rule (Junction checks it), and the pair's phase cannot be a skew rule either
  assert.ok(!by["CM group BUS"]); assert.ok(!by["CM pair CLK phase"]); assert.match(text, /# match group "BUS": checked by Junction/);
});

test("a group of nets and pairs against the longest is KiCad's skew rule; a delay window is in ps", () => {
  const m = { v: 1, objects: [{ kind: "pair", name: "CLK_|CLK_P|CLK_N", phase: 2, phaseUnit: "ps" }, { kind: "net", name: "DQ1", length: { min: 100, max: 180 }, lengthUnit: "ps" }],
    groups: [{ name: "DQ", members: [{ kind: "net", name: "DQ0" }, { kind: "net", name: "DQ1" }], tolerance: 0.5, unit: "mm" }] };
  assert.equal(CM.groupIsNative(m, m.groups[0]), true);
  const d = P.parseDru(CM.withModel(null, m)); assert.deepEqual(d.errors, []);
  const by = Object.fromEntries(d.rules.map((r) => [r.name, r]));
  const sk = by["CM group DQ"].constraints.find((c) => c.type === "skew"); assert.equal(sk.max, 0.5); assert.ok(!sk.timeDomain);
  const ph = by["CM pair CLK phase"].constraints.find((c) => c.type === "skew"); assert.equal(ph.max, 2); assert.ok(ph.timeDomain); assert.deepEqual(ph.options, ["within_diff_pairs"]);
  const len = by["CM net DQ1"].constraints.find((c) => c.type === "length"); assert.ok(len.timeDomain); assert.equal(len.min, 100);
  // a named target, a value, or two groups sharing a net: Junction's check
  assert.equal(CM.groupIsNative(m, Object.assign({}, m.groups[0], { target: { kind: "member", name: "DQ0" } })), false);
  const two = { v: 1, objects: [], groups: [m.groups[0], { name: "X", members: [{ kind: "net", name: "DQ1" }], tolerance: 1, unit: "mm" }] };
  assert.equal(CM.groupIsNative(two, two.groups[0]), false);
});

test("the figures: nets, the pair's phase, and the chain's trunk through the series resistor", () => {
  const { doc } = fakeCtx();
  const a = CM.boardActuals(doc, S());
  assert.ok(Math.abs(a.net("DQ0").length - 30) < 1e-6); assert.ok(Math.abs(a.net("DQ2").length - 22) < 1e-6);
  const clk = a.pairs.find((p) => p.base === "CLK_"); assert.ok(clk); assert.equal(clk.P, "CLK_P"); assert.ok(Math.abs(clk.actual.phase - 1.5) < 1e-6);
  const ch = a.chainRows.find((c) => c.name === "A"); assert.ok(ch); assert.equal(ch.actual.status, "OK"); assert.deepEqual(ch.actual.nets, ["A_1", "A_2"]);
  assert.ok(Math.abs(ch.actual.length - 42) < 0.05, `trunk ${ch.actual.length}`);   // 19.5 + 1 (R1, pad to pad) + 21.5
});

test("DRC: the Junction-checked group reports each member out of the window once, the native one through KiCad's rule", () => {
  const { doc } = fakeCtx();
  const text = CM.withModel(null, BUS);
  const marks = P.customRuleMarkers(doc, S(), text).filter((m) => m.code === "skew_out_of_range");
  // the target is the chain (42 mm): every DQ and both CLK lines are short; the pair's phase (1.5 mm against 0.1) too
  const named = marks.map((m) => m.text);
  assert.equal(marks.length, 7, named.join("\n"));
  assert.equal(named.filter((t) => /rule 'CM group BUS'/.test(t)).length, 6);
  assert.match(named.find((t) => /CM pair CLK phase/.test(t)), /actual -1\.5000 mm; target net length 30\.0000 mm \(from CLK_P\); actual 28\.5000 mm/); assert.ok(named.some((t) => /target net length 42\.\d+ mm \(from A\)/.test(t)), named[0]);
  // a native group: the matched-length provider reports it and the manager adds nothing
  const nat = { v: 1, objects: [], groups: [{ name: "DQ", members: ["DQ0", "DQ1", "DQ2", "DQ3"].map((n) => ({ kind: "net", name: n })), tolerance: 0.5, unit: "mm" }] };
  const t2 = CM.withModel(null, nat);
  assert.equal(CM.cmMarkers(doc, S(), CM.readModel(t2)).length, 0);
  const m2 = P.customRuleMarkers(doc, S(), t2).filter((m) => m.code === "skew_out_of_range");
  assert.equal(m2.length, 3); assert.ok(m2.every((m) => /CM group DQ/.test(m.text)));
});

test("Tune Match Group brings the bus, the pair and the chain within the tolerance in one undo step", () => {
  const text = CM.withModel(null, BUS);
  const { ctx, log, doc } = fakeCtx(text);
  const rep = CM.tuneGroup(ctx, "BUS");
  assert.ok(rep.patterns >= 4, `patterns ${rep.patterns}`);
  assert.ok(rep.ok, JSON.stringify(rep.lines, null, 1));
  assert.ok(log.commits.length >= 2); assert.ok(!log.commits[0].opts.amend); assert.ok(log.commits.slice(1).every((c) => c.opts.amend), "the later patterns amend the first commit");
  assert.ok(log.commits.every((c) => c.label === "Tune Match Group"));
  const gens = [...doc.items.values()].filter((it) => it.kind === "generated");
  assert.ok(gens.length === rep.patterns);
  // the DRC agrees: no skew markers left, and the pair's phase within its 0.1 mm
  assert.equal(P.customRuleMarkers(doc, S(), text).filter((m) => m.code === "skew_out_of_range").length, 0);
  const a = CM.boardActuals(doc, S());
  const clk = a.pairs.find((p) => p.base === "CLK_"); assert.ok(clk.actual.phase <= 0.1 + 1e-6, `phase ${clk.actual.phase}`);
  for (const n of ["DQ0", "DQ1", "DQ2", "DQ3"]) assert.ok(Math.abs(a.net(n).length - rep.target) <= 0.5 + 1e-6, `${n} ${a.net(n).length} vs ${rep.target}`);
  // the meanders keep their clearances (the tuner's own collision check, the DRC's verdict)
  const clr = P.drc(doc, S(), { rules: text }).filter((m) => /clearance|short|crossing/.test(m.code)); assert.deepEqual(clr.map((m) => m.text), []);
  // the pair was tuned as a pair: a diff pair pattern on it
  assert.ok(gens.some((g) => /tuning_mode "diff_pair"/.test(K.serialize ? K.serialize(g.node) : JSON.stringify(g.node))));
});

test("a member longer than a fixed target is reported, not shortened", () => {
  const m = { v: 1, objects: [], groups: [{ name: "G", members: [{ kind: "net", name: "DQ0" }, { kind: "net", name: "DQ2" }], tolerance: 0.3, unit: "mm", target: { kind: "value", value: 26 } }] };
  const { ctx } = fakeCtx(CM.withModel(null, m));
  const rep = CM.tuneGroup(ctx, "G");
  const dq0 = rep.lines.find((l) => l.net === "DQ0"), dq2 = rep.lines.find((l) => l.net === "DQ2");
  assert.equal(dq0.ok, false); assert.match(dq0.note, /longer than the target/);
  assert.equal(dq2.ok, true, JSON.stringify(dq2)); assert.ok(Math.abs(dq2.after - 26) <= 0.3);
});

test("a net chain is tuned on one of its nets, the series resistor left as it is, and the chain's own rule agrees", () => {
  const m = { v: 1, objects: [{ kind: "chain", name: "A", length: { min: 45.5, max: 46.5 } }], groups: [{ name: "G", members: [{ kind: "chain", name: "A" }], tolerance: 0.4, unit: "mm", target: { kind: "value", value: 46 } }] };
  const text = CM.withModel(null, m);
  const { ctx, doc } = fakeCtx(text);
  assert.equal(P.customRuleMarkers(doc, S(), text).filter((x) => x.code === "length_out_of_range").length, 1, "42 mm is under the chain's 45.5");
  const rep = CM.tuneGroup(ctx, "G");
  assert.ok(rep.ok, JSON.stringify(rep.lines)); assert.ok(Math.abs(rep.lines[0].after - 46) <= 0.4);
  const gens = [...doc.items.values()].filter((it) => it.kind === "generated"); assert.equal(gens.length, 1);
  // the meanders are on A_2 (the longer run), R1's pads are untouched
  const names = [...doc.items.values()].filter((it) => it.kind === "segment").map((it) => P.netOf(it.node).name);
  assert.ok(names.filter((n) => n === "A_2").length > 3 && names.filter((n) => n === "A_1").length === 1);
  assert.equal(P.customRuleMarkers(doc, S(), text).filter((x) => x.code === "length_out_of_range" || x.code === "skew_out_of_range").length, 0);
});

test("a group in ps is measured and tuned through the net class's tuning profile", () => {
  const pro = { net_settings: { classes: [{ name: "Default", clearance: 0.2, track_width: 0.2, tuning_profile: "Stripline" }] },
    tuning_profiles: { tuning_profiles_impedance_geometric: [{ profile_name: "Stripline", enable_time_domain_tuning: true, layer_entries: [{ signal_layer: "F.Cu", width: 200000, delay: 6000000 }] }] } };
  const m = { v: 1, objects: [], groups: [{ name: "T", members: ["DQ0", "DQ1", "DQ2"].map((n) => ({ kind: "net", name: n })), tolerance: 3, unit: "ps" }] };
  const text = CM.withModel(null, m);
  const { ctx, doc } = fakeCtx(text, pro); const s = P.designSettings(pro);
  const a = CM.boardActuals(doc, s); assert.ok(Math.abs(a.net("DQ0").delay - 180) < 0.01, `delay ${a.net("DQ0").delay}`);   // 30 mm at 6 ps/mm
  assert.equal(P.customRuleMarkers(doc, s, text).filter((x) => x.code === "skew_out_of_range").length, 2);   // native: KiCad's time domain skew
  const rep = CM.tuneGroup(ctx, "T");
  assert.ok(rep.ok, JSON.stringify(rep.lines)); assert.equal(rep.unit, "ps");
  for (const l of rep.lines) assert.ok(Math.abs(l.after - 180) <= 3, `${l.net} ${l.after}`);
  assert.equal(P.customRuleMarkers(doc, s, text).filter((x) => x.code === "skew_out_of_range").length, 0);
});
