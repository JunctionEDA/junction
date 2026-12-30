// Node test for the materials of a part studio (document/mass-materials.ts) and set_part's `material`
// (mcp/model.ts): a document written before a starter material existed is offered it without its own entries
// changing, a loose name finds the material that is meant or is refused with the nearest, and a material of a
// person's own never changes one that is there unless it is named by its id.
// Run: node server/static/tests/cad-materials.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./cad-load");

const I = load("shared/itemdoc/itemdoc.ts"), F = load("domains/mechanical/document/format.ts"), MAT = load("domains/mechanical/document/mass-materials.ts");
const S = load("domains/mechanical/simulation/study.ts"), M = load("domains/mechanical/mcp/model.ts"), K = load("domains/mechanical/kernel/index.ts");

const empty = () => I.parseItemDoc(F.newPartStudioText(), "part-studio");
const apply = (doc, changes) => { I.applyChanges(doc, changes); return doc; };
/** a document whose library was written when there were only these */
const OLD = ["steel", "stainless-steel", "aluminium", "brass", "copper", "titanium", "abs", "pla", "nylon", "polycarbonate", "acrylic", "fr4", "rubber", "wood"];
const older = (extra = {}, assign = {}) => apply(empty(), [{ id: "materials", kind: "ADDED", item: { id: "materials", type: "materials", library: { ...Object.fromEntries(OLD.map((id) => [id, I.clone(MAT.STARTER_MATERIALS[id])])), ...extra }, assign } }]);
const item = (doc) => doc.items.get("materials");
const bodies = ["b1", "b2", "b3"].map((id) => ({ id, name: id, createdBy: id, mesh: null }));
const plan = (doc, edits) => M.planEdits(doc, K.FEATURES, edits, { bodies });
const part = (body, material) => ({ op: "set_part", body, material });

test("the starter materials: a density, and what a study needs where the material has it", () => {
  const s = MAT.STARTER_MATERIALS, dens = (id) => s[id].density;
  assert.deepEqual([dens("petg"), dens("soft-iron"), dens("asa"), dens("pom"), dens("peek"), dens("neodymium-magnet"), dens("glass"), dens("lifepo4-cell")], [1.27, 7.87, 1.07, 1.41, 1.3, 7.5, 2.5, 2.1]);
  assert.match(s["lifepo4-cell"].name, /average/, "the cell says it is an average of the whole cell");
  for (const [id, m] of Object.entries(s)) {
    assert.ok(m.density > 0.1 && m.density < 23 && /^#[0-9a-f]{6}$/.test(m.color), id);
    if (id !== "lifepo4-cell") assert.ok(m.youngs > 0 && m.youngs < 400 && m.poisson > 0 && m.poisson < 0.5, id);
    // what bends without a yield point, and a cell, have no strength to compare a stress with
    assert.equal(m.yield === undefined, ["rubber", "tpu", "silicone", "lifepo4-cell"].includes(id), id);
  }
  // nobody's stored document is told another value than before for the materials there always were
  assert.deepEqual(OLD.map(dens), [7.85, 8, 2.7, 8.5, 8.96, 4.43, 1.04, 1.24, 1.14, 1.2, 1.18, 1.85, 1.1, 0.75]);
});

test("a document with a stored library sees the new starter materials, and its own entries stay as they are", () => {
  const own = { petg: { name: "PETG", density: 1.3, color: "#102030" }, "my-tpu": { name: "tpu 95a", density: 1.2, color: "#405060" } };
  const doc = older(own, { b1: "petg", b2: "steel" }), before = I.clone(item(doc));
  const lib = MAT.materialsOf(doc).library;
  assert.deepEqual(lib.petg, own.petg, "a PETG of their own is the PETG there is");
  assert.equal(lib.tpu, undefined, "and a starter whose name they gave to one of their own is not there twice");
  assert.equal(lib["soft-iron"].density, 7.87); assert.equal(lib.asa.name, "ASA");
  assert.deepEqual(item(doc), before, "looking writes nothing");
  assert.deepEqual(MAT.densities(doc), { b1: 1.3, b2: 7.85 });
  // using one writes that one into the document, and nothing else
  apply(doc, MAT.assignMaterial(doc, ["b3"], "soft-iron"));
  assert.deepEqual(item(doc), { ...before, library: { ...before.library, "soft-iron": MAT.STARTER_MATERIALS["soft-iron"] }, assign: { ...before.assign, b3: "soft-iron" } });
  assert.deepEqual(MAT.densities(doc), { b1: 1.3, b2: 7.85, b3: 7.87 });
  assert.deepEqual(MAT.assignMaterial(doc, ["b3"], "unobtainium"), []);
  // a new document still gets the whole library with its first material
  const fresh = apply(empty(), MAT.assignMaterial(empty(), ["b1"], "petg"));
  assert.deepEqual(Object.keys(item(fresh).library), Object.keys(MAT.STARTER_MATERIALS));
});

test("a loose name finds the material that is meant; what could be another one is refused", () => {
  const lib = MAT.materialsOf(null).library;
  for (const [id, m] of Object.entries(lib)) { assert.deepEqual(MAT.findMaterial(lib, id), { id, exact: true }); assert.deepEqual(MAT.findMaterial(lib, m.name.toUpperCase()), { id, exact: true }, m.name); }
  const means = {
    "steel": ["Steel, Mild", "mild steel", "Low-carbon steel", "A36", "S235JR", "cold rolled steel", "Steel sheet"],
    "stainless-steel": ["304 stainless", "Stainless", "stainless steel 316L", "SS304", "1.4301", "18/8 stainless", "Steel, stainless", "AISI 304"],
    "aluminium": ["Aluminum", "Aluminum 6061", "Aluminium 6061-T6", "6061", "6061-T6", "6061-T6 aluminum plate", "Al 6061", "aluminum alloy 6061"],
    "titanium": ["Ti-6Al-4V", "titanium grade 5"], "copper": ["pure copper"], "brass": ["C360 brass"],
    "polycarbonate": ["polycarbonate (PC)", "PC", "Lexan"], "acrylic": ["PMMA", "Plexiglass", "acrylic glass"], "fr4": ["FR4", "fr 4", "G10", "FR-4 laminate"],
    "nylon": ["PA6", "Nylon", "PA 6"], "nylon-cf": ["PA6-CF", "carbon fiber nylon", "Nylon CF", "PA-CF"], "petg": ["PET-G", "petg filament"], "tpu": ["TPU", "TPU 95A"],
    "pom": ["Delrin", "acetal", "POM-C"], "silicone": ["silicone"], "rubber": ["natural rubber"], "glass": ["soda-lime glass"], "wood": ["oak wood"],
    "soft-iron": ["pure iron", "ARMCO iron", "Iron, soft"], "neodymium-magnet": ["NdFeB", "N52 magnet", "neodymium"], "lifepo4-cell": ["LiFePO4", "LFP cell", "LiFePO₄ battery cell", "lithium iron phosphate cell"],
  };
  for (const [id, names] of Object.entries(means)) for (const n of names) assert.equal(MAT.findMaterial(lib, n).id, id, n);
  assert.equal(MAT.findMaterial(lib, "mild steel").exact, false, "one that was read as another is told apart from its own name");
  // other alloys, grades and fillings are other materials: of another density or strength
  const near = { "spring steel": "steel", "4140 steel": "steel", "430 stainless": "stainless-steel", "Aluminium 7075": "aluminium", "titanium grade 2": "titanium", "beryllium copper": "copper", "PA12": "nylon", "Nylon 6/6": "nylon", "PA12-CF": "nylon-cf",
    "PETG-CF": "petg", "PET": null, "TPU 85A": "tpu", "PEEK GF30": "peek", "cast iron": "soft-iron", "iron": "soft-iron", "borosilicate glass": "glass", "magnet": "neodymium-magnet", "alumnium": "aluminium", "polycarbonat": "polycarbonate", "PC/ABS": "polycarbonate", "unobtainium": null, "": null, "plastic": null };
  for (const [n, first] of Object.entries(near)) { const f = MAT.findMaterial(lib, n); assert.equal(f.id, null, n); if (first) assert.ok(f.near.slice(0, 2).includes(first), `${n}: ${f.near}`); else assert.ok(!f.near.includes("steel"), `${n}: ${f.near}`); }
  assert.deepEqual(MAT.findMaterial(lib, "cast iron").near, ["soft-iron"], "and only what is near is named");
  // a person's own come first, and two of one name that differ are not chosen between
  const own = { ...lib, "mild-steel": { name: "Steel, mild", density: 7.87, color: "#111111" }, "foam-a": { name: "Foam", density: 0.1, color: "#111111" }, "foam-b": { name: "Foam", density: 0.2, color: "#111111" } };
  assert.deepEqual(MAT.findMaterial(own, "Mild steel"), { id: "mild-steel", exact: false });
  assert.deepEqual(MAT.findMaterial(own, "steel, MILD"), { id: "mild-steel", exact: true }); assert.equal(MAT.findMaterial(own, "steel").id, "steel");
  assert.deepEqual(MAT.findMaterial(own, "foam"), { id: null, between: ["foam-a", "foam-b"], near: [] });
});

test("set_part with a material of one's own: it is kept in the document and weighs what it says", () => {
  const doc = empty();
  const p = plan(doc, [part("b1", { name: "PETG-CF", density: 1.3, color: "#222222", youngs: 4.5, poisson: 0.36, yield: 60 }), part("b2", "petg-cf"), part("b3", { name: "petg-CF", density: 1.3 })]);
  assert.deepEqual(p.problems, []);
  apply(doc, p.changes);
  assert.deepEqual(item(doc).library["petg-cf"], { name: "PETG-CF", density: 1.3, color: "#222222", youngs: 4.5, poisson: 0.36, yield: 60 });
  assert.deepEqual(MAT.densities(doc), { b1: 1.3, b2: 1.3, b3: 1.3 }, "the same name with the same values is the same material");
  assert.match(p.done[0], /made of "PETG-CF" \(petg-cf, 1\.3 g\/cm3\), new in this document$/); assert.match(p.done[1], /made of PETG-CF \(1\.3 g\/cm3\)$/); assert.match(p.done[2], /which was there already/);
  assert.deepEqual(S.mechanicalOf(doc, "b1"), { name: "PETG-CF", E: 4500, nu: 0.36, density: 1.3, yield: 60 }, "a study takes its stiffness and strength");
  assert.match(plan(doc, [part("b3", { name: "PETG-CF", density: 1.3, color: "#FF0000" })]).done[0], /which was there already and keeps its colour #222222 \(color beside material colours the part\)/);
  assert.match(plan(doc, [part("b3", { name: "PETG" })]).done[0], /made of PETG \(1\.27 g\/cm3\)$/, "a name alone is that material");
  // one with a density only weighs, and says what a simulation would do
  const q = plan(doc, [part("b1", { name: "Mystery", density: "2.5" })]);
  assert.match(q.done[0], /no youngs: a simulation would take steel's stiffness/); assert.equal(S.mechanicalOf(q.after, "b1").assumed, true); assert.equal(MAT.densities(q.after).b1, 2.5);
});

test("a name that is taken never changes the material that has it, starter or not", () => {
  const doc = apply(empty(), plan(empty(), [part("b1", "steel"), part("b2", "steel")]).changes);
  const p = plan(doc, [part("b3", { name: "Steel", density: 7.0 })]);
  assert.deepEqual(p.problems, []);
  apply(doc, p.changes);
  assert.deepEqual(MAT.densities(doc), { b1: 7.85, b2: 7.85, b3: 7 });
  assert.deepEqual(item(doc).library.steel, MAT.STARTER_MATERIALS.steel);
  assert.equal(item(doc).library["steel-2"].name, "Steel (7 g/cm3)");
  assert.match(p.done[0], /made of "Steel \(7 g\/cm3\)" \(steel-2, 7 g\/cm3\), new in this document: "Steel" \(steel\) stays 7\.85 g\/cm3/);
  // asked for again it is that one; the starter's own values are the starter; other values are a third
  const again = plan(doc, [part("b1", { name: "steel", density: 7 }), part("b2", { name: "Steel", density: 7.85 })]);
  assert.deepEqual(MAT.densities(again.after), { b1: 7, b2: 7.85, b3: 7 }); assert.equal(Object.keys(item(again.after).library).length, Object.keys(item(doc).library).length);
  const stiff = plan(doc, [part("b1", { name: "Steel", density: 7.85, youngs: 210 })]);
  assert.equal(item(stiff.after).assign.b1, "steel-3"); assert.equal(item(stiff.after).library["steel-3"].name, "Steel 3"); assert.equal(item(stiff.after).library.steel.youngs, 200);
  // one of the document's own is safe in the same way, and the result says how to change it instead
  const mine = apply(empty(), plan(empty(), [part("b1", { name: "Cell", density: 2.1 }), part("b2", "cell")]).changes);
  const other = plan(mine, [part("b2", { name: "Cell", density: 2.3 })]);
  assert.deepEqual(MAT.densities(other.after), { b1: 2.1, b2: 2.3 }); assert.match(other.done[0], /"Cell" \(cell\) stays 2\.1 g\/cm3, and giving material that id changes it instead/);
});

test("a material of one's own is changed by its id, for every part made of it; a starter never is", () => {
  const doc = apply(empty(), plan(empty(), [part("b1", { name: "Cell", density: 2.1, youngs: 5 }), part("b2", "cell"), part("b3", "steel")]).changes);
  const p = plan(doc, [part("b1", { id: "cell", density: 2.3 })]);
  assert.deepEqual(p.problems, []);
  assert.deepEqual(MAT.densities(p.after), { b1: 2.3, b2: 2.3, b3: 7.85 }); assert.equal(item(p.after).library.cell.youngs, 5, "what is not given stays");
  assert.match(p.done[0], /made of "Cell" \(cell, 2\.3 g\/cm3\), changed from density 2\.1 for 1 other part too/);
  const less = plan(doc, [part("b1", { id: "cell", youngs: null, name: "LFP cell" })]);
  assert.deepEqual(item(less.after).library.cell, { name: "LFP cell", density: 2.1, color: item(doc).library.cell.color });
  assert.match(plan(doc, [part("b1", { id: "cell", name: "Steel" })]).problems[0], /already a material named "Steel"/);
  assert.match(plan(doc, [part("b1", { id: "steel", density: 7 })]).problems[0], /"steel" \(Steel, 7\.85 g\/cm3\) is one of the materials every document has, and is not changed/);
  assert.deepEqual(plan(doc, [part("b1", { id: "steel" })]).problems, [], "naming a starter by id alone is just that material");
  assert.match(plan(doc, [part("b1", { id: "sell", density: 2 })]).problems[0], /no material with the id "sell" to change \(this document's own: cell\)/);
  // an id with a whole new material is where it goes
  const placed = plan(doc, [part("b1", { id: "Pack A", name: "Battery pack", density: 1.9 })]);
  assert.equal(item(placed.after).assign.b1, "pack-a");
  // one stored under a starter's id before that starter existed is the person's own
  const old = older({ petg: { name: "PETG", density: 1.3, color: "#102030" } }, { b1: "petg" });
  assert.equal(MAT.densities(plan(old, [part("b1", { id: "petg", density: 1.31 })]).after).b1, 1.31);
});

test("what cannot be a material is refused, and nothing is applied", () => {
  const doc = empty(), problem = (m) => { const p = plan(doc, [part("b1", m)]); assert.equal(p.problems.length, 1, JSON.stringify(m)); return p.problems[0]; };
  assert.match(problem({ name: "Steel", density: 7850 }), /density is in g\/cm3 \(steel is 7\.85; 1000 kg\/m3 is 1\): 7850 cannot be right/);
  assert.match(problem({ name: "PP", density: 0.91, youngs: 2100 }), /youngs is in GPa/); assert.match(problem({ name: "PP", density: 0.91, poisson: 0.7 }), /at most 0\.5/);
  for (const d of [0, -1, "light", null, NaN]) assert.match(problem({ name: "PP", density: d }), /density is in g\/cm3|required/);
  assert.match(problem({ name: "PP" }), /there is no material "PP"\..*Your own: material: \{ name, density \(g\/cm3\)/s); assert.match(problem({ name: "PP", youngs: 1.5 }), /name and density \(g\/cm3\) are required/); assert.match(problem({ density: 1 }), /name and density/); assert.match(problem({ name: "  ", density: 1 }), /name is a text/);
  assert.match(problem({ name: "PP", density: 0.91, color: "red" }), /color is "#rrggbb"/);
  assert.match(problem("unobtainium"), /^edit 1 \(set_part\): there is no material "unobtainium"\. The materials are: steel \(7\.85 g\/cm3\).*Your own: material: \{ name, density/s);
  assert.match(problem("spring steel"), /there is no material "spring steel"\. Nearest: steel \(7\.85 g\/cm3\)/);
  assert.match(plan(doc, [part("b1", "Steel, Mild")]).done[0], /made of Steel \(7\.85 g\/cm3\), which is what "Steel, Mild" was read as/);
  const none = plan(apply(empty(), plan(empty(), [part("b1", "steel")]).changes), [part("b1", null)]); assert.match(none.done[0], /given no material/); assert.deepEqual(MAT.densities(none.after), {});
});
