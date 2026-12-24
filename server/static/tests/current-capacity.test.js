// node server/static/tests/current-capacity.test.js — the current-carrying capacity check (pcb-tools/constraint-manager.ts
// currentMarkers): a current on a net class, net, pair or chain holds every track and via of its copper to IPC-2221 at
// the stackup's copper thickness; the most specific object wins; the model keeps the current in the rules file.
// `npm run build` (or build:canvas + build:pcb-tools) must have produced static/kicad-canvas.js and static/pcb-tools.js.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const K = globalThis.KiCadCanvas, P = globalThis.PcbTools;
const CM = P.constraintManager;

const seg = (x1, y1, x2, y2, w, layer, net, id) => `(segment (start ${x1} ${y1}) (end ${x2} ${y2}) (width ${w}) (layer "${layer}") (net "${net}") (uuid "${id}"))`;
const board = (stack) => `(kicad_pcb (version 20260624) (generator "pcbnew")
  (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
  (setup ${stack || ""} (pad_to_mask_clearance 0))
  (net 0 "") (net 1 "VIN") (net 2 "VOUT") (net 3 "SIG")
  ${seg(0, 0, 10, 0, 0.25, "F.Cu", "VIN", "t1")}
  ${seg(10, 0, 20, 0, 1.0, "F.Cu", "VIN", "t2")}
  ${seg(0, 5, 10, 5, 1.0, "In1.Cu", "VIN", "t3")}
  ${seg(0, 10, 10, 10, 0.25, "F.Cu", "VOUT", "t4")}
  ${seg(0, 15, 10, 15, 0.2, "F.Cu", "SIG", "t5")}
  (via (at 20 0) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "VIN") (uuid "v1"))
)`;
const doc = (stack) => K.parseDoc(board(stack), "kicad_pcb");
const S = () => P.designSettings(null);
const model = (objects) => CM.pruneModel({ v: 1, objects, groups: [] });

test("IPC-2221: 1 A on outer 35 µm copper wants about 0.3 mm at 10 K; inner layers need more than twice that", () => {
  const w = CM.ipc2221Width(1, 10, 0.035, false); assert.ok(w > 0.25 && w < 0.33, String(w));
  assert.ok(CM.ipc2221Width(1, 10, 0.035, true) > 2.4 * w);
  assert.ok(Math.abs(CM.ipc2221Amps(w * 0.035, 10, false) - 1) < 1e-9);
});

test("a net class current flags each track too narrow (track_width, with the width it needs) and each via too small", () => {
  const d = doc(); const m = CM.currentMarkers(d, S(), model([{ kind: "class", name: "Default", current: 2 }]));
  const tracks = m.filter((x) => x.code === "track_width"), vias = m.filter((x) => x.code === "generic_warning");
  // 0.25 mm outer tracks (t1, t4, t5 at 0.2) and the 1 mm inner track (t3); the 1 mm outer track carries 2 A
  assert.deepEqual(tracks.map((x) => x.ids[0]).sort(), ["t1", "t3", "t4", "t5"]);
  const t1 = tracks.find((x) => x.ids[0] === "t1");
  assert.match(t1.text, /rule 'CM net class Default current 2 A', 10 K rise, 35 µm copper: min width 0\.\d+ mm; actual 0\.25 mm, carries 0\.\d+ A/);
  assert.equal(t1.layer, "F.Cu"); assert.equal(t1.severity, "error");
  assert.equal(vias.length, 1); assert.match(vias[0].text, /a 0\.3 mm via carries [\d.]+ A; \d+ vias side by side carry it/); assert.equal(vias[0].severity, "warning");
});

test("the most specific object wins: a net's own current over its class's; a larger rise allows more", () => {
  const d = doc();
  const m = CM.currentMarkers(d, S(), model([{ kind: "class", name: "Default", current: 2 }, { kind: "net", name: "SIG", current: 0.1 }, { kind: "net", name: "VOUT", current: 0.5, tempRise: 30 }]));
  const ids = m.filter((x) => x.code === "track_width").map((x) => x.ids[0]).sort();
  assert.deepEqual(ids, ["t1", "t3"]);
  assert.equal(CM.currentFor(d, S(), model([{ kind: "class", name: "Default", current: 2 }, { kind: "net", name: "SIG", current: 0.1 }]), "SIG").current, 0.1);
});

test("the stackup's copper thickness counts: 70 µm outer copper carries the 2 A on 0.5 mm", () => {
  const stack = `(stackup (layer "F.Cu" (type "copper") (thickness 0.07)) (layer "dielectric 1" (type "core") (thickness 0.5)) (layer "In1.Cu" (type "copper") (thickness 0.035)) (layer "dielectric 2" (type "prepreg") (thickness 0.5)) (layer "In2.Cu" (type "copper") (thickness 0.035)) (layer "dielectric 3" (type "core") (thickness 0.5)) (layer "B.Cu" (type "copper") (thickness 0.07)))`;
  const thin = CM.currentMarkers(doc(), S(), model([{ kind: "net", name: "VIN", current: 1.2 }])).filter((x) => x.code === "track_width").map((x) => x.ids[0]);
  const thick = CM.currentMarkers(doc(stack), S(), model([{ kind: "net", name: "VIN", current: 1.2 }])).filter((x) => x.code === "track_width").map((x) => x.ids[0]);
  assert.ok(thin.includes("t1")); assert.ok(!thick.includes("t1"), thick.join(","));
  assert.match(CM.currentMarkers(doc(stack), S(), model([{ kind: "net", name: "VIN", current: 5 }])).find((x) => x.ids[0] === "t1").text, /70 µm copper/);
});

test("the current is kept in the rules file's block, reaches the DRC through the custom rules, and a zero current is dropped", () => {
  const text = CM.withModel(null, { v: 1, objects: [{ kind: "class", name: "Default", current: 2, tempRise: 20 }, { kind: "net", name: "SIG", current: 0 }], groups: [] });
  const back = CM.readModel(text); assert.deepEqual(back.objects, [{ kind: "class", name: "Default", current: 2, tempRise: 20 }]);
  assert.ok(!/current/.test(text.split("\n").filter((l) => !l.startsWith("#")).join("\n")), "no KiCad rule is written for it");
  const marks = P.customRuleMarkers(doc(), S(), text); assert.ok(marks.some((x) => x.code === "track_width" && /CM net class Default current 2 A', 20 K rise/.test(x.text)));
  assert.equal(CM.currentMarkers(doc(), S(), model([])).length, 0);
});
