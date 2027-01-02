import "../mcp/env";
import "../canvas/index";
import "../tools/sch-tools/index";
import { schNets } from "./design";
import { buildProposal, staleReason } from "./proposals";
import { optimizeSymbol } from "./optimize-symbol";

declare const require: (m: string) => any;
const assert = require("node:assert/strict"), test = require("node:test");
const w = globalThis as any, k = w.KiCadCanvas, s = w.CollabTools.sch._;
const entry = { docId: "sheet-a", path: "main.kicad_sch", docType: "kicad_sch" };

function instance(ref: string, x: number) {
  return `(symbol (lib_id "Test:IC") (at ${x} 50.8 0) (unit 1) (uuid "${ref}")
    (property "Reference" "${ref}" (at ${x} 34.29 0) (effects (font (size 1.27 1.27))))
    (property "Value" "IC" (at ${x} 36.83 0) (effects (font (size 1.27 1.27))))
    (property "Footprint" "Library:Package" (at ${x} 50.8 0) (hide yes))
    (property "MPN" "Part-01" (at ${x} 50.8 0) (hide yes))
    (pin "1" (uuid "${ref}-pin-1") (alternate "ALT"))
    (pin "2" (uuid "${ref}-pin-2")))`;
}
const header = '(kicad_sch (version 20250114) (generator "eeschema") (uuid "root") (paper "A4")';
const example = `${header}
  (lib_symbols (symbol "Test:IC" (pin_names (offset 1.016))
    (symbol "IC_0_1" (rectangle (start -7.62 12.7) (end 7.62 -12.7)
      (stroke (width 0.254) (type default)) (fill (type background))))
    (symbol "IC_1_1" (pin input line (at -10.16 1.27 0) (length 2.54) (name "IN") (number "1") (alternate "ALT" output line))
      (pin output line (at 10.16 -1.27 180) (length 2.54) (name "OUT") (number "2")))))
  ${instance("U1", 50.8)} ${instance("U2", 101.6)}
  (wire (pts (xy 40.64 49.53) (xy 30.48 49.53)) (uuid "wire"))
  (label "DATA" (at 30.48 49.53 0) (uuid "net"))
  (no_connect (at 60.96 52.07) (uuid "nc")))`;
function sheet(source = example) {
  const doc = k.parseDoc(source, "kicad_sch");
  w.CollabEditor = { kdoc: doc, IU: 1e4, api: { state: { doc: entry, docs: [entry] } } };
  return doc;
}
function drawing(doc: any) {
  const libraries = [...doc.lib.values()].map(n => k.serialize(n)).join(" ");
  const items = [...doc.items.values()].map(it => k.serialize(it.node)).sort().join(" ");
  return `${header} (lib_symbols ${libraries}) ${items})`;
}
const connections = (doc: any) => schNets(doc).map(n => ({ ...n, ids: [...n.ids].sort() }));
const proposal = () => buildProposal({ edits: [{ op: "optimize_symbol", ref: "U1" }] });
test("an IC body trim makes a private cache entry and preserves pins, alternates, fields, NC and nets through reload and undo", async () => {
  const doc = sheet(), before = drawing(doc), base = k.serialize(doc.lib.get("Test:IC"));
  const it = doc.items.get("U1"), undo = k.serializeItem(doc, it);
  const pins = s.symbolPins(doc, it), nets = connections(doc);
  const p = await proposal();
  assert.equal(p.changes.length, 1);
  assert.equal(staleReason(p), null);
  assert.deepEqual(p.connectivity, []);
  assert.equal(drawing(doc), before, "preview left the source untouched");
  const c = p.changes[0];
  assert.equal(c.id, it.id);
  assert.equal(c.typeName, "SCH_SYMBOL");
  assert.ok(k.applyChange(doc, c, 1e4));
  for (const d of [doc, sheet(drawing(doc))]) {
    assert.equal(d.lib.size, 2);
    assert.equal(k.serialize(d.lib.get("Test:IC")), base);
    const updated = d.items.get("U1"), alias = k.kid(updated.node, "lib_name");
    const local = d.lib.get(alias[1]), rect = k.kid(k.kids(local, "symbol")[0], "rectangle");
    assert.equal(k.num(k.kid(rect, "start")[2]), 12.7, "top edge stays close to Reference and Value");
    assert.ok(k.num(k.kid(rect, "end")[2]) > -12.7);
    assert.equal(k.num(k.kid(rect, "start")[1]), -7.62);
    const units = k.kids(local, "symbol");
    assert.deepEqual(units.map((u: SNode) => u[1]), [alias[1] + "_0_1", alias[1] + "_1_1"]);
    assert.deepEqual(k.kids(units[1], "pin"), k.kids(k.kids(d.lib.get("Test:IC"), "symbol")[1], "pin"));
    const expected = k.cloneNode(updated.node);
    expected.splice(expected.indexOf(k.kid(expected, "lib_name")), 1);
    assert.equal(k.serialize(expected), k.serialize(it.node));
    assert.deepEqual(s.symbolPins(d, updated), pins);
    assert.deepEqual(connections(d), nets);
    assert.equal(optimizeSymbol(d, updated), null);
    assert.ok(k.applyChange(d, { ...c, sexpr: undo }, 1e4));
    assert.equal(drawing(d), before);
  }
});

test("vertical pins stay fixed when the sides of an oversized IC are trimmed by id", async () => {
  const doc = sheet(example.replace("-10.16 1.27 0", "1.27 15.24 270").replace("10.16 -1.27 180", "-1.27 -15.24 90")
    .replace("(xy 40.64 49.53) (xy 30.48 49.53)", "(xy 52.07 35.56) (xy 66.04 35.56)")
    .replace("(at 30.48 49.53 0)", "(at 66.04 35.56 0)").replace("60.96 52.07", "49.53 66.04")
    .replace("50.8 34.29 0", "41.91 34.29 0").replace("50.8 36.83 0", "41.91 36.83 0"));
  const pins = s.symbolPins(doc, doc.items.get("U1")), nets = connections(doc);
  const p = await buildProposal({ edits: [{ op: "optimize_symbol", id: "U1" }] });
  assert.match(p.lines[0].text, /width/);
  assert.ok(k.applyChange(doc, p.changes[0], 1e4));
  assert.deepEqual(s.symbolPins(doc, doc.items.get("U1")), pins);
  assert.deepEqual(connections(doc), nets);
  assert.equal(optimizeSymbol(doc, doc.items.get("U1")), null);
});

test("changing the cache name or embedded drawing invalidates a pending trim", async () => {
  const doc = sheet(), p = await proposal();
  doc.lib.set("IC_1", doc.lib.get("Test:IC"));
  assert.ok(staleReason(p));
  doc.lib.delete("IC_1");
  k.kid(k.kids(doc.lib.get("Test:IC"), "symbol")[1], "pin")[1] = "passive";
  assert.ok(staleReason(p));
});

test("a lost alternate function during serialization blocks the proposal", () => {
  const doc = sheet(), before = drawing(doc), serialize = k.serializeItem;
  try {
    k.serializeItem = (...args: any[]) => serialize(...args).replace('(alternate "ALT" output line)', "");
    assert.throws(() => optimizeSymbol(doc, doc.items.get("U1")), /changed during verification/);
  } finally { k.serializeItem = serialize; }
  assert.equal(drawing(doc), before);
});

test("no unsafe edits on unsupported symbols or occupied space", async () => {
  for (const input of [
    example.replace("IC_1_1", "IC_2_1"), example.replace("(unit 1)", "(unit 1) (mirror x)"),
    example.replace("(unit 1)", "(unit 1) (locked yes)"), example.replace("input line", "input line (hide yes)"),
    example.replace("10.16 -1.27 180", "-10.16 1.27 0"), example.replace("(rectangle", "(circle (center 0 0) (radius 1)) (rectangle"),
    example.replace("(xy 40.64 49.53)", "(xy 50.8 49.53)"), example.replace("10.16 -1.27 180", "0 -15.24 90"),
  ]) {
    const doc = sheet(input), before = drawing(doc);
    assert.equal(optimizeSymbol(doc, doc.items.get("U1")), null);
    assert.equal(drawing(doc), before);
  }
  sheet();
  await assert.rejects(buildProposal({ edits: [{ op: "optimize_symbol", ref: "U1" }, { op: "optimize_symbol", ref: "U2" }] }), /alone/);
});
