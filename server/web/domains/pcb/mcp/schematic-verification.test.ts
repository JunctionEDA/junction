import "./env";
import "../canvas/index";
import "../tools/sch-tools/index";
import { changedSheets, sheetPictures, sheetReport } from "./schematic-verification";
import { closedCell, dividerSpans } from "../ai/layout";
import { formatSchematic } from "../ai/schematic-format";
import { schNets } from "../ai/design";
import { buildProposal } from "../ai/proposals";

declare const require: (m: string) => any;
const assert = require("node:assert/strict"), test = require("node:test");
const w = globalThis as any, k = w.KiCadCanvas;
const entry = { docId: "sheet-a", path: "main.kicad_sch", docType: "kicad_sch" };

const lib = `(lib_symbols
  (symbol "power:+3V3" (power global)
    (symbol "+3V3_0_1" (polyline (pts (xy 0 0) (xy 0 2.54)) (stroke (width 0) (type default))))
    (symbol "+3V3_1_1" (pin power_in line (at 0 0 90) (length 0) (name "") (number "1"))))
  (symbol "Test:IC"
    (symbol "IC_0_1" (rectangle (start -5 -5) (end 5 5) (stroke (width 0) (type default))))
    (symbol "IC_1_1" (pin input line (at -7.62 0 0) (length 2.54) (name "IN") (number "1"))
      (pin output line (at 7.62 0 180) (length 2.54) (name "OUT") (number "2")))))`;
function symbol(ref: string, x: number, y: number, valueY: number) {
  const power = ref.startsWith("#");
  return `(symbol (lib_id "${power ? "power:+3V3" : "Test:IC"}") (at ${x} ${y} 0) (unit 1) (uuid "${ref}")
    (property "Reference" "${ref}" (at ${x} ${y - 7} 0) (effects (font (size 1.27 1.27))) ${power ? "(hide yes)" : ""})
    (property "Value" "${power ? "+3V3" : "IC"}" (at ${x} ${valueY} 0) (effects (font (size 1.27 1.27)))))`;
}
function sheet(contents: string, extraLib = "") {
  const doc = k.parseDoc(`(kicad_sch (version 20250114) (generator "eeschema") (uuid "root") (paper "A4") ${lib.slice(0, -1)} ${extraLib}) ${contents})`, "kicad_sch");
  w.CollabEditor = { kdoc: doc, IU: 1e4, api: { state: { doc: entry, docs: [entry] } } };
  return doc;
}

const wireAt = (id: string, x: number, end: number, y = 50.8) =>
  `(wire (pts (xy ${x} ${y}) (xy ${end} ${y})) (uuid "${id}"))`;
const localAt = (name: string, x: number, angle: number, y = 50.8, size = 1.27) =>
  `(label "${name}" (at ${x} ${y} ${angle}) (effects (font (size ${size} ${size}))) (uuid "${name}"))`;

test("local names must fit over a continuous horizontal wire on either side of a tap", async () => {
  const doc = sheet(wireAt("w1", 55.88, 50.8) + wireAt("w2", 55.88, 63.5) + localAt("COIL_12", 50.8, 0) +
    wireAt("w3", 50.8, 63.5, 63.5) + localAt("SEAL_IN", 63.5, 0, 63.5) +
    wireAt("w4", 50.8, 63.5, 76.2) + localAt("BIG", 50.8, 0, 76.2, 6.35) +
    wireAt("w5", 50.8, 52.07, 88.9) + wireAt("w6", 53.34, 76.2, 88.9) + localAt("GAP", 50.8, 0, 88.9) +
    localAt("UP", 55.88, 90) + localAt("NO_WIRE", 50.8, 0, 101.6) +
    '(hierarchical_label "PORT" (shape input) (at 10 20 0) (uuid "port"))' +
    '(global_label "VDD" (shape input) (at 10 50 0) (uuid "global"))');
  const report = (await sheetReport(doc, {}, true)).formatting;
  assert.equal(report.ready, false);
  assert.deepEqual(report.local_labels.items.map(f => f.name), ["SEAL_IN", "BIG", "GAP", "UP", "NO_WIRE"]);
  assert.equal(report.local_labels.items[0].rotation, 180);
  assert.equal(report.local_labels.items[2].right_mm, 1.27);
  assert.equal(report.local_labels.items[4].rotation, undefined);
  const changes = formatSchematic(doc);
  assert.deepEqual(k.atOf(changes.get("SEAL_IN")), [63.5, 63.5, 180]);
  assert.equal(k.atOf(doc.items.get("SEAL_IN").node)[2], 0);
  assert.equal(changes.has("COIL_12"), false);
  assert.ok(k.ptsOf(changes.get("w5"))[0][0] < 50.8);
  assert.equal(k.ptsOf(changes.get("w5"))[1][0], 52.07);
  assert.equal(changes.has("w6"), false);
});

test("cleanup extends the free labelled tip by whole grid steps and stops at obstructions", async () => {
  const stub = wireAt("w", 50.8, 53.34) + localAt("SEAL_IN", 53.34, 0);
  const doc = sheet(stub);
  const changes = formatSchematic(doc);
  const end = k.ptsOf(changes.get("w"))[1][0];
  assert.ok(end > 53.34 && Math.abs(end / 1.27 - Math.round(end / 1.27)) < 1e-6);
  assert.deepEqual(k.atOf(changes.get("SEAL_IN")), [end, 50.8, 180]);
  for (const [id, node] of changes) k.addItem(doc, node, id);
  assert.equal((await sheetReport(doc, {}, true)).formatting.local_labels.count, 0);
  assert.equal(formatSchematic(doc).size, 0);
  for (const obstruction of [
    '(wire (pts (xy 54.61 48.26) (xy 54.61 53.34)) (uuid "cross"))',
    '(junction (at 53.34 50.8) (uuid "tap"))',
    '(no_connect (at 54.61 50.8) (uuid "nc"))'
  ]) {
    const blocked = sheet(stub + obstruction);
    assert.equal(formatSchematic(blocked).has("w"), false);
    assert.equal((await sheetReport(blocked, {}, true)).formatting.local_labels.count, 1);
  }
});

test("add_label faces inward even when its wire comes later in the proposal", async () => {
  const doc = sheet("");
  const p = await buildProposal({ edits: [
    { op: "add_label", text: "SEAL_IN", x: 63.5, y: 50.8 },
    { op: "add_wire", points: [[50.8, 50.8], [63.5, 50.8]] }
  ] });
  assert.equal(doc.items.size, 0);
  for (const c of p.changes) assert.ok(k.applyChange(doc, c, 1e4));
  const label = doc.items.get(p.changes[0].id);
  assert.deepEqual(k.atOf(label.node), [63.5, 50.8, 180]);
  assert.equal(label.geom[0].h, "right");
  assert.ok(label.geom[0].y < 50.8);
  assert.equal((await sheetReport(doc, {}, true)).formatting.local_labels.count, 0);
});

test("closed section borders accept shared edges, never steps, gaps, or clipped wires", () => {
  type Box = [number, number, number, number];
  const cell: Box = [12, 12, 100, 100], area: Box = [12, 12, 285, 198];
  const spans: Box[] = [[100, 12, 100, 45], [100, 45, 100, 100], [12, 100, 100, 100]];
  assert.ok(closedCell(cell, spans, area));
  assert.ok(!closedCell(cell, spans.slice(1), area));
  assert.ok(!closedCell(cell, [...spans, [40, 70, 100, 70]], area));
  assert.deepEqual(dividerSpans([100, 12, 100, 130], [], spans.slice(0, 2)), [[100, 100, 100, 130]]);
  assert.throws(() => dividerSpans([100, 12, 100, 130], [[90, 30, 110, 30]]), /Resize/);
});

test("cleanup centers the visible circuit as a unit, preserving pins, NCs, fields and nets", async () => {
  const raw = `(rectangle (start 25.4 25.4) (end 101.6 101.6) (stroke (width 0.13) (type dash) (color 159 58 51 1)) (uuid "box"))
    (text "Clock" (at 57.15 30.48 0) (effects (font (size 3 3))) (uuid "title"))
    ${symbol("U1", 50.8, 50.8, 58.42)}
    (wire (pts (xy 43.18 50.8) (xy 38.1 50.8)) (uuid "wire"))
    (label "CLK" (at 38.1 50.8 180) (effects (font (size 1.27 1.27)) (justify left bottom)) (uuid "net"))
    (no_connect (at 58.42 50.8) (uuid "nc"))`;
  const doc = sheet(raw);
  const before = schNets(doc), check: any = await sheetReport(doc, {}, true);
  assert.equal(check.section_checks.ready, false);
  const edits = formatSchematic(doc);
  assert.ok(edits.has("U1") && edits.has("wire") && edits.has("net") && edits.has("nc"));
  for (const [id, node] of edits) k.addItem(doc, node, id);
  assert.deepEqual(schNets(doc), before);
  const [x, y] = k.atOf(doc.items.get("U1").node), [nx, ny] = k.atOf(doc.items.get("nc").node);
  assert.ok(Math.abs(nx - x - 7.62) < 1e-5 && y === ny);
  const after: any = await sheetReport(doc, {}, true);
  assert.deepEqual(after.section_checks.errors, []);
  assert.equal(formatSchematic(doc).size, 0);
  const poly = sheet(raw.replace('(rectangle (start 25.4 25.4) (end 101.6 101.6)',
    '(polyline (pts (xy 25.4 25.4) (xy 101.6 25.4) (xy 101.6 101.6) (xy 25.4 101.6) (xy 25.4 25.4))'));
  for (const [id, node] of formatSchematic(poly)) k.addItem(poly, node, id);
  const reopened = await sheetReport(poly, {}, true);
  assert.deepEqual(reopened.section_checks.errors, []);
  assert.equal(reopened.sections[0].title, "Clock");
  const fixed = sheet(raw.replace('(uuid "U1")', '(locked yes) (uuid "U1")'));
  assert.ok(!formatSchematic(fixed).has("wire"));
});

test("only a supply capacitor section is retitled Decoupling, never a bypass path or mode", async () => {
  const cap = `(symbol "Device:C"
    (symbol "C_0_1" (rectangle (start -1 -0.4) (end 1 0.4) (stroke (width 0) (type default))))
    (symbol "C_1_1" (pin passive line (at 0 3.81 270) (length 3.4) (name "~") (number "1"))
      (pin passive line (at 0 -3.81 90) (length 3.4) (name "~") (number "2"))))`;
  const cell = (rail: string, heading: string) => sheet(`
    (rectangle (start 25.4 25.4) (end 101.6 101.6) (stroke (width 0.13) (type dash) (color 159 58 51 1)) (uuid "box"))
    (text "${heading}" (at 63.5 30.48 0) (effects (font (size 3.5 3.5))) (uuid "title"))
    (symbol (lib_id "Device:C") (at 63.5 63.5 0) (unit 1) (uuid "cap")
      (property "Reference" "C1" (at 67 62 0)) (property "Value" "100nF" (at 67 65 0)))
    (label "${rail}" (at 63.5 59.69 0) (effects (font (size 1.27 1.27))) (uuid "rail"))
    (label "GND" (at 63.5 67.31 0) (effects (font (size 1.27 1.27))) (uuid "gnd"))`, cap);
  for (const name of ["+3V3", "VDD", "5V"]) {
    const doc = cell(name, "Bypass");
    const report = await sheetReport(doc, {}, true);
    assert.ok(report.section_checks.errors.some(e => e.issue.includes("Decoupling")), name);
    const before = schNets(doc);
    for (const [id, node] of formatSchematic(doc)) k.addItem(doc, node, id);
    assert.equal(k.str(doc.items.get("title").node[1]), "Decoupling");
    assert.deepEqual(schNets(doc), before);
    assert.deepEqual((await sheetReport(doc, {}, true)).section_checks.errors, []);
  }
  for (const [net, title] of [["AUDIO_OUT", "Bypass"], ["VDD_EN", "Bypass"], ["VCC_BYPASS_EN", "Bypass"],
                             ["VDD", "Bypass mode"], ["CLK", "Bypass path"], ["VIN", "Input filter"]]) {
    const doc = cell(net, title);
    const heading = formatSchematic(doc).get("title") || doc.items.get("title").node;
    assert.equal(k.str(heading[1]), title);
    assert.ok(!(await sheetReport(doc, {}, true)).section_checks.errors.some(e => e.issue.includes("Decoupling")));
  }
});

test("cleanup removes a wire detour but never straightens across another net", () => {
  const wire = (id: string, a: string, b: string) => `(wire (pts (xy ${a}) (xy ${b})) (uuid "${id}"))`;
  const bend = wire("a", "50 50", "50 60") + wire("b", "50 60", "80 60") + wire("c", "80 60", "80 50");
  const straight = formatSchematic(sheet(bend));
  assert.equal([...straight.values()].filter(v => v === null).length, 2);
  assert.equal(formatSchematic(sheet(bend + wire("cross", "65 45", "65 55"))).size, 0);
});

test("post-edit checks use one final commit per sheet, never staged or rolled-back changes", () => {
  const b = { ...entry, docId: "sheet-b", path: "sub.kicad_sch" };
  const docs = [entry, { ...entry, docId: "board", docType: "kicad_pcb" }, b];
  const record = (docId: string) => ({ docId, undo: { inverse: [{ kind: "REMOVED", id: "item" }] } });
  assert.deepEqual(changedSheets(docs, {}), []);
  assert.deepEqual(changedSheets(docs, { record: { docId: entry.docId, undo: { inverse: [] } } }), []);
  assert.deepEqual(changedSheets(docs, { record: record(entry.docId) }), [entry]);
  assert.deepEqual(changedSheets(docs, { records: [record(entry.docId), record("board"), record(b.docId), record(entry.docId)] }), [entry, b]);
});

test("power label checks use the same 3.81 mm offset as placement without changing the drawing", async () => {
  const doc = sheet(symbol("#PWR01", 50.8, 50.8, 45.72));
  const before = k.serialize(doc.items.get("#PWR01").node);
  const result = await sheetReport(doc, {}, true);
  assert.equal(result.ready, false);
  assert.equal(result.formatting.power_labels.count, 1);
  assert.deepEqual(result.formatting.power_labels.items[0].expected, [50.8, 46.99]);
  assert.equal(k.serialize(doc.items.get("#PWR01").node), before);
  const corrected = await sheetReport(sheet(symbol("#PWR01", 50.8, 50.8, 46.99)), {}, false);
  assert.equal(corrected.formatting.power_labels.count, 0);
  assert.equal(corrected.erc, undefined);
});

test("verification shows real ERC, layout collisions, long wires and separate renderable close-ups", async () => {
  const doc = sheet(symbol("U1", 50.8, 50.8, 58.42) + symbol("U2", 50.8, 50.8, 58.42) +
    symbol("U3", 127, 50.8, 58.42) + symbol("U4", 203.2, 50.8, 58.42) +
    '(wire (pts (xy 25.4 101.6) (xy 63.5 101.6)) (uuid "exact"))' +
    '(wire (pts (xy 25.4 114.3) (xy 76.2 114.3)) (uuid "long"))' +
    '(label "BAD" (at 40 80 90) (effects (font (size 1.27 1.27))) (uuid "vertical"))');
  const r = await sheetReport(doc, { limit: 2 }, true);
  assert.equal(r.ready, false);
  assert.ok(r.erc && r.erc.errors > 0);
  assert.ok(r.erc && r.erc.warnings > 0);
  assert.ok(r.erc?.violations.some(v => v.severity === "warning"));
  assert.ok(r.count > 0 && r.by_kind["symbols overlap"] > 0);
  assert.equal(r.formatting.long_wires.count, 1);
  assert.equal(r.formatting.long_wires.items[0].id, "long");
  assert.equal(r.formatting.off_grid.count, 1);
  assert.equal(r.formatting.vertical_labels.count, 1);
  assert.equal(r.formatting.dense_regions.length, 3);
  assert.equal(r.render_views.length, 4);
  const images = sheetPictures(doc, r.render_views);
  assert.match(images[0], /viewBox="0 0 297(\.\d+)? 210(\.\d+)?"/);
  assert.equal(new Set(images).size, 4);
  assert.ok(images.every(svg => svg.startsWith("<svg") && svg.includes("<path")));
});

test("a simple clean sheet still gets a detail image", async () => {
  const doc = sheet('(text "Clock" (at 60 70 0) (effects (font (size 1.27 1.27))) (uuid "title"))');
  const r = await sheetReport(doc, {}, true);
  assert.equal(r.ready, true);
  assert.equal(r.render_views.length, 2);
});

test("a missing border blocks sign-off even when ERC and overlap checks are clean", async () => {
  const doc = sheet('(text "Clock" (at 60 70 0) (effects (font (size 3.5 3.5) (bold yes) (color 0 0 0 1))) (uuid "title"))');
  const r = await sheetReport(doc, {}, true);
  assert.equal(r.erc?.errors, 0);
  assert.equal(r.count, 0);
  assert.equal(r.section_checks.ready, false);
  assert.equal(r.ready, false);
});

test("section close-ups include the sheet frame when used for the left side", async () => {
  const lines = [[12, 25.4, 76.2, 25.4], [76.2, 25.4, 76.2, 76.2], [76.2, 76.2, 12, 76.2]];
  const doc = sheet(lines.map(([x, y, u, v], i) =>
    `(polyline (pts (xy ${x} ${y}) (xy ${u} ${v})) (stroke (width 0.13) (type dash) (color 159 58 51 1)) (uuid "d${i}"))`).join("") +
    '(text "Clock" (at 44.1 30.48 0) (effects (font (size 3.5 3.5) (bold yes) (color 0 0 0 1))) (uuid "title"))');
  const r = await sheetReport(doc, {}, true);
  assert.equal(r.section_checks.ready, true);
  assert.equal(r.render_views[1].kind, "section");
  const [, zoom] = sheetPictures(doc, r.render_views);
  assert.match(zoom, /<rect x="12" y="12" width="273(\.\d+)?"/);
});

test("recognized divider and heading violations block, unlike long wires and ambiguous sections", async () => {
  const frame = (width: number, rgb: string, height: number) => {
    const lines = [[25.4, 25.4, 76.2, 25.4], [76.2, 25.4, 76.2, 76.2], [76.2, 76.2, 25.4, 76.2], [25.4, 76.2, 25.4, 25.4]];
    const dividers = lines.map(([x, y, u, v], i) =>
      `(polyline (pts (xy ${x} ${y}) (xy ${u} ${v})) (stroke (width ${width}) (type dash) (color ${rgb} 1)) (uuid "d${i}"))`).join("");
    const heading = height ? `(text "Clock" (at 50.8 30.48 0) (effects (font (size ${height} ${height}) (bold yes) (color 0 0 0 1))) (uuid "heading"))` : "";
    return sheetReport(sheet(dividers + heading + symbol("U1", 50.8, 50.8, 58.42) +
      '(wire (pts (xy 25.4 114.3) (xy 76.2 114.3)) (uuid "long"))'), {}, true);
  };
  for (const height of [3, 3.5, 4]) {
    const r = await frame(0.13, "159 58 51", height);
    assert.equal(r.formatting.ready, true);
    assert.equal(r.formatting.section_review.count, 0);
    assert.equal(r.formatting.long_wires.severity, "warning");
    assert.equal(r.formatting.long_wires.count, 1);
  }
  for (const [width, color] of [[0.2, "159 58 51"], [0.13, "0 0 0"]] as const) {
    const r = await frame(width, color, 3.5);
    assert.equal(r.formatting.ready, false);
    assert.equal(r.formatting.divider_style.count, 4);
  }
  const small = await frame(0.13, "159 58 51", 2.9);
  assert.equal(small.formatting.ready, false);
  assert.equal(small.formatting.heading_style.count, 1);
  const missing = await frame(0.13, "159 58 51", 0);
  assert.equal(missing.formatting.ready, true);
  assert.equal(missing.formatting.section_review.count, 1);
});

test("inspection pages cover every section independently of the findings limit", async () => {
  const cells = Array.from({ length: 7 }, (_, i) => {
    const x = 40 + 60 * (i % 4), y = 45 + 65 * Math.floor(i / 4);
    return `(rectangle (start ${x - 25} ${y - 25}) (end ${x + 25} ${y + 25}) (stroke (type dash) (width 0.13) (color 159 58 51 1)) (uuid "frame${i}"))
      (text "Section ${i}" (at ${x} ${y - 19.92} 0) (effects (font (size 3.5 3.5) (bold yes) (color 0 0 0 1))) (uuid "title${i}"))
      ${symbol("U" + i, x, y + 5, y + 12)}`;
  });
  const doc = sheet(cells.join(""));
  const covered: number[] = [];
  for (const page of [1, 2, 3]) {
    const r = await sheetReport(doc, { limit: 1 }, true, page);
    assert.equal(r.verification_pages, 3);
    assert.equal(r.verification_page, page);
    assert.equal(r.render_views[0].kind, "sheet");
    assert.equal(r.render_views.length, page === 3 ? 2 : 4);
    for (const view of r.render_views.slice(1)) {
      assert.equal(view.kind, "section");
      const section = r.sections[view.section! - 1];
      assert.equal(view.title, section.title);
      const [l, t, right, b] = view.area!;
      assert.ok(l < section.box[0] && t < section.box[1] && right > section.box[2] && b > section.box[3]);
      assert.ok(right - l < 60 && b - t < 60);
      covered.push(view.section!);
    }
    assert.equal(sheetPictures(doc, r.render_views).length, r.render_views.length);
  }
  assert.deepEqual(covered, [1, 2, 3, 4, 5, 6, 7]);
  for (const bad of [0, 1.5, 4]) await assert.rejects(sheetReport(doc, {}, true, bad), /verification_page/);
});

test("sideways and inverted supplies fail, upright ground and power flags do not", async () => {
  for (const rotation of [90, 180, 270]) {
    const supply = symbol("#PWR01", 50.8, 50.8, 46.99).replace("50.8 50.8 0", "50.8 50.8 " + rotation);
    const r = await sheetReport(sheet(supply), {}, true);
    assert.equal(r.formatting.power_direction.count, 1);
    assert.equal(r.formatting.ready, false);
  }
  const extra = `(symbol "power:GND" (power global)
      (symbol "GND_0_1" (polyline (pts (xy 0 0) (xy 0 -2.54)) (stroke (width 0) (type default))))
      (symbol "GND_1_1" (pin power_in line (at 0 0 270) (length 0) (name "") (number "1"))))
    (symbol "power:PWR_FLAG" (power global)
      (symbol "PWR_FLAG_1_1" (pin power_out line (at 0 0 90) (length 0) (name "") (number "1"))))`;
  const ground = symbol("#PWR02", 50.8, 50.8, 54.61).replaceAll("+3V3", "GND");
  const flag = symbol("#FLG01", 76.2, 50.8, 42).replaceAll("+3V3", "PWR_FLAG").replace("76.2 50.8 0", "76.2 50.8 90");
  const r = await sheetReport(sheet(ground + flag, extra), {}, true);
  assert.equal(r.formatting.power_direction.count, 0);
  assert.equal(r.formatting.power_labels.count, 0);
  const inverted = await sheetReport(sheet(ground.replace("(unit 1)", "(unit 1) (mirror x)"), extra), {}, true);
  assert.equal(inverted.formatting.power_direction.count, 1);
});

test("correctable passive fields block until placed, and the check itself is read-only", async () => {
  const extra = `(symbol "Device:R"
    (symbol "R_0_1" (rectangle (start -2 -0.8) (end 2 0.8) (stroke (width 0) (type default))))
    (symbol "R_1_1" (pin passive line (at -3.81 0 0) (length 1.81) (name "") (number "1"))
      (pin passive line (at 3.81 0 180) (length 1.81) (name "") (number "2"))))`;
  const doc = sheet(symbol("R1", 50.8, 50.8, 61).replace("Test:IC", "Device:R"), extra);
  const item = doc.items.get("R1"), before = k.serialize(item.node);
  const r = await sheetReport(doc, {}, true);
  assert.equal(r.formatting.passive_fields.count, 2);
  assert.equal(r.formatting.ready, false);
  assert.equal(k.serialize(item.node), before);
  for (const shift of r.formatting.passive_fields.items) {
    const prop = k.kids(item.node, "property").find((p: any) => k.str(p[1]) === shift.field);
    const at = k.kid(prop, "at");
    at[1] = +at[1] + shift.dx;
    at[2] = +at[2] + shift.dy;
    assert.ok(shift.field === "Reference" ? at[1] < 50.8 : at[1] > 50.8);
    assert.ok(at[2] < 50.8);
  }
  const corrected = await sheetReport(sheet(k.serialize(item.node), extra), {}, true);
  assert.equal(corrected.formatting.passive_fields.count, 0);
});

test("oversized sparse bodies and redundant free text appear as review warnings", async () => {
  const extra = `(symbol "Test:Large"
    (symbol "Large_0_1" (rectangle (start -35 -5) (end 35 5) (stroke (width 0) (type default)))))`;
  const doc = sheet(symbol("U1", 101.6, 50.8, 58.42).replace("Test:IC", "Test:Large") +
    '(text "DC-DC" (at 45 95 0) (effects (font (size 1.27 1.27))) (uuid "description"))' +
    '(text "IC" (at 45 105 0) (effects (font (size 1.27 1.27))) (uuid "repeated"))', extra);
  const r = await sheetReport(doc, {}, true);
  assert.equal(r.formatting.oversized_symbols.count, 1);
  assert.equal(r.formatting.redundant_annotations.count, 2);
  assert.equal(r.formatting.oversized_symbols.severity, "warning");
  assert.equal(r.formatting.redundant_annotations.severity, "warning");
});
