// Node test for what a click means while a dialog field listens (web/domains/mechanical/ui/fields.ts): clicks add,
// a click on something held takes it out, single fields are replaced and hand on to the next empty one, a
// selection made beforehand fills the first fields that take it, Tab goes round, Esc steps back.  Also how the
// tool search finds a tool, by its name or by another word for it (ui/search.ts).
// Run: node server/static/tests/cad-fields.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./cad-load");
const F = load("domains/mechanical/ui/fields.ts");

const edge = (name, body = "b1") => ({ kind: "edge", body, name });
const face = (name, body = "b1") => ({ kind: "face", body, name });
const vertex = (name, body = "b1") => ({ kind: "vertex", body, name });
const top = { kind: "plane", plane: "top" };
const datumPlane = { kind: "datum", featureId: "pl1", datum: "plane" };
const datumAxis = { kind: "datum", featureId: "ax1", datum: "axis" };
const region = (id) => ({ kind: "sketch", featureId: "sk1", entity: null, region: id });
const curve = (id) => ({ kind: "sketch", featureId: "sk1", entity: id, region: null });

const EDGES = { key: "edges", label: "Edges or faces", kind: "refs", of: ["edge", "face"] };
const RADIUS = { key: "radius", label: "Radius", kind: "number", unit: "mm" };
const PLANE = { key: "plane", label: "Sketch plane", kind: "plane" };
const PROFILE = { key: "profile", label: "Sketch", kind: "profile" };
const AXIS = { key: "axis", label: "Axis", kind: "refs", of: ["edge"], single: true, datums: ["axis"], sketch: true };
const MIRROR = { key: "plane", label: "Mirror plane", kind: "refs", of: ["face"], single: true, planes: true, datums: ["plane"] };
const BODIES = { key: "bodies", label: "Parts", kind: "bodies" };
const SEED = { key: "seed", label: "Faces", kind: "refs", of: ["face"] };

test("a many-valued field: a click adds, a click on what it holds takes it out", () => {
  let v;
  v = F.valueAfterPick(EDGES, v, edge("e1"));
  assert.deepEqual(v, [{ kind: "edge", body: "b1", name: "e1" }]);
  v = F.valueAfterPick(EDGES, v, edge("e2"));
  v = F.valueAfterPick(EDGES, v, face("f1"));
  assert.deepEqual(v.map((r) => r.name), ["e1", "e2", "f1"], "in the order clicked");
  v = F.valueAfterPick(EDGES, v, edge("e1"));
  assert.deepEqual(v.map((r) => r.name), ["e2", "f1"], "the first click's edge is out, the others stay");
  // the same name on another body is another thing
  v = F.valueAfterPick(EDGES, v, edge("e2", "b2"));
  assert.equal(v.length, 3);
});

test("a click the field cannot use changes nothing (undefined), so the selection is never dropped", () => {
  const held = [{ kind: "edge", body: "b1", name: "e1" }];
  assert.equal(F.valueAfterPick(EDGES, held, vertex("v1")), undefined);
  assert.equal(F.valueAfterPick(EDGES, held, top), undefined);
  assert.equal(F.valueAfterPick(PROFILE, null, edge("e1")), undefined);
  assert.equal(F.valueAfterPick(PLANE, top, edge("e1")), undefined);
  assert.equal(F.valueAfterPick(PLANE, top, datumAxis), undefined);
  assert.equal(F.valueAfterPick(RADIUS, 1, edge("e1")), undefined);
});

test("a box adds only: what the field already holds is not taken out by it", () => {
  const held = [{ kind: "edge", body: "b1", name: "e1" }];
  assert.equal(F.valueAfterPick(EDGES, held, edge("e1"), { addOnly: true }), undefined);
  assert.equal(F.valueAfterPick(EDGES, held, edge("e2"), { addOnly: true }).length, 2);
});

test("a field that holds one thing is replaced by the click", () => {
  assert.deepEqual(F.valueAfterPick(PLANE, { kind: "plane", plane: "top" }, { kind: "plane", plane: "front" }), { kind: "plane", plane: "front" });
  assert.deepEqual(F.valueAfterPick(PLANE, undefined, datumPlane), { kind: "datum", feature: "pl1" });
  assert.deepEqual(F.valueAfterPick(PLANE, undefined, face("f1")), { kind: "face", ref: { kind: "face", body: "b1", name: "f1" } });
  assert.deepEqual(F.valueAfterPick(AXIS, edge("e1"), datumAxis), { kind: "datum", feature: "ax1" });
  assert.deepEqual(F.valueAfterPick(AXIS, null, curve("l1")), { kind: "sketch", feature: "sk1", entity: "l1" });
  assert.deepEqual(F.valueAfterPick(MIRROR, null, top), { kind: "plane", plane: "top" });
  assert.ok(F.holdsOne(PLANE) && F.holdsOne(AXIS) && !F.holdsOne(EDGES) && !F.holdsOne(PROFILE));
});

test("a profile: the first click takes the sketch, clicks in its regions choose among them", () => {
  let v = F.valueAfterPick(PROFILE, null, region("r1"));
  assert.deepEqual(v, { sketch: "sk1", regions: null }, "all of it");
  v = F.valueAfterPick(PROFILE, v, region("r1"));
  assert.deepEqual(v.regions, ["r1"], "from all, a click leaves just that region");
  v = F.valueAfterPick(PROFILE, v, region("r2"));
  assert.deepEqual(v.regions, ["r1", "r2"]);
  v = F.valueAfterPick(PROFILE, v, region("r1"));
  assert.deepEqual(v.regions, ["r2"]);
  v = F.valueAfterPick(PROFILE, v, region("r2"));
  assert.equal(v.regions, null, "none left is all again");
});

test("bodies: a click on any face of a part adds the part; again takes it out", () => {
  let v = F.valueAfterPick(BODIES, [], face("f1", "b1"));
  v = F.valueAfterPick(BODIES, v, face("f9", "b2"));
  assert.deepEqual(v, ["b1", "b2"]);
  assert.deepEqual(F.valueAfterPick(BODIES, v, face("f2", "b1")), ["b2"]);
});

test("the filter a field sets, and how the status line says it", () => {
  assert.deepEqual(F.pickKindsFor(EDGES), ["edge", "face"]);
  assert.deepEqual(F.pickKindsFor(PLANE), ["plane", "face", "datum"]);
  assert.deepEqual(F.pickKindsFor(PROFILE), ["sketch"]);
  assert.deepEqual(F.pickKindsFor(MIRROR), ["face", "plane", "datum"]);
  assert.equal(F.pickKindsFor(RADIUS), null);
  assert.equal(F.pickKindsFor(undefined), null);
  assert.equal(F.describeKinds(["edge", "face"]), "edges and faces");
  assert.equal(F.describeKinds(["plane", "face", "datum"]), "planes, faces and reference geometry");
  assert.equal(F.describeKinds(["edge"]), "edges");
  assert.equal(F.describeKinds(null), "anything");
});

test("after a single field is filled, the next empty field that takes picks listens", () => {
  const schema = [PROFILE, AXIS, RADIUS, SEED];
  assert.equal(F.nextEmptyField(schema, {}, null), "profile");
  assert.equal(F.nextEmptyField(schema, { profile: { sketch: "sk1", regions: null } }, "profile"), "axis");
  assert.equal(F.nextEmptyField(schema, { profile: { sketch: "sk1", regions: null }, axis: { kind: "datum", feature: "ax1" } }, "axis"), "seed");
  assert.equal(F.nextEmptyField(schema, { profile: { sketch: "sk1", regions: null }, axis: { kind: "datum", feature: "ax1" }, seed: [face("f1")] }, "axis"), null, "all filled: nothing listens");
  // it goes round: an empty field before the one just filled is found too
  assert.equal(F.nextEmptyField(schema, { axis: { kind: "datum", feature: "ax1" }, seed: [face("f1")] }, "axis"), "profile");
  // a field the dialog does not show is not offered
  const hidden = [{ ...PROFILE, visible: () => false }, AXIS];
  assert.equal(F.nextEmptyField(hidden, {}, null), "axis");
});

test("Tab goes round the fields that take geometry", () => {
  const schema = [PROFILE, RADIUS, AXIS, SEED];
  assert.equal(F.neighbourField(schema, {}, null), "profile");
  assert.equal(F.neighbourField(schema, {}, "profile"), "axis");
  assert.equal(F.neighbourField(schema, {}, "seed"), "profile");
  assert.equal(F.neighbourField(schema, {}, "profile", true), "seed");
  assert.equal(F.neighbourField([RADIUS], {}, null), null);
});

test("what was selected before the tool was started fills the first fields that take it, each pick once", () => {
  // a fillet: every edge and face selected goes into its one field
  assert.deepEqual(F.fillFromSelection([EDGES, RADIUS], {}, [edge("e1"), vertex("v1"), edge("e2")]).edges.map((r) => r.name), ["e1", "e2"]);
  // a revolve: the sketch region is the profile, the edge is the axis
  const rev = F.fillFromSelection([PROFILE, AXIS], {}, [edge("e1"), region("r1")]);
  assert.deepEqual(rev.profile, { sketch: "sk1", regions: null });
  assert.deepEqual(rev.axis, { kind: "edge", body: "b1", name: "e1" });
  // a face is used by the first field that takes faces, and not again by the second
  const two = F.fillFromSelection([MIRROR, SEED], {}, [face("f1"), face("f2")]);
  assert.deepEqual(two.plane.name, "f1");
  assert.deepEqual(two.seed.map((r) => r.name), ["f2"]);
  // a plane for a sketch
  assert.deepEqual(F.fillFromSelection([PLANE], {}, [top]).plane, { kind: "plane", plane: "top" });
  assert.deepEqual(F.fillFromSelection([PLANE], {}, []), {}, "nothing selected, nothing filled");
});

test("what a field holds, item by item, with what to keep highlighted", () => {
  const names = { feature: (id) => ({ sk1: "Sketch 1", pl1: "Plane 1" })[id], body: (id) => ({ b1: "Part 1" })[id], faces: () => ["f1", "f2"] };
  const items = F.heldItems(EDGES, [edge("e1"), face("f1"), edge("e2")], names);
  assert.deepEqual(items.map((i) => i.label), ["Edge 1 of Part 1", "Face 1 of Part 1", "Edge 2 of Part 1"]);
  assert.deepEqual(items[0].pick, { kind: "edge", body: "b1", name: "e1" });
  assert.equal(F.heldItems(MIRROR, { kind: "plane", plane: "top" }, names)[0].label, "Top plane");
  assert.equal(F.heldItems(MIRROR, { kind: "datum", feature: "pl1" }, names)[0].label, "Plane 1");
  assert.equal(F.heldItems(PLANE, { kind: "face", ref: face("f1") }, names)[0].label, "Face of Part 1");
  assert.equal(F.heldItems(BODIES, ["b1", "gone"], names).map((i) => i.label).join(), "Part 1,Missing part");
  const held = F.heldPicks([EDGES, MIRROR, BODIES], { edges: [edge("e1")], plane: { kind: "plane", plane: "top" }, bodies: ["b1"] }, "edges", names);
  assert.deepEqual(held.active, [{ kind: "edge", body: "b1", name: "e1" }], "the listening field's picks");
  assert.deepEqual(held.other.map((p) => p.kind), ["plane", "face", "face"], "the others': the plane, and the chosen part's faces");
});

test("Esc puts the listening field down first, then cancels the dialog", () => {
  assert.equal(F.escapeStep({ field: "edges" }), "field");
  assert.equal(F.escapeStep({ field: null }), "dialog");
  assert.equal(F.escapeStep(null), null);
});

test("empty fields", () => {
  assert.ok(F.isEmpty(EDGES, []) && F.isEmpty(EDGES, undefined) && !F.isEmpty(EDGES, [edge("e1")]));
  assert.ok(F.isEmpty(PROFILE, null) && !F.isEmpty(PROFILE, { sketch: "sk1", regions: null }));
  assert.ok(F.takesPicks(EDGES) && F.takesPicks(PLANE) && F.takesPicks(PROFILE) && F.takesPicks(BODIES) && !F.takesPicks(RADIUS));
});

// ---------------------------------------------------------------- the tool search (ui/search.ts)
const Q = load("domains/mechanical/ui/search.ts");

test("the tool search: a name's start, a word of it, another word for it, its initials", () => {
  assert.equal(Q.matchScore("Extrude", ""), 0, "nothing typed finds everything");
  assert.equal(Q.matchScore("Extrude", "ext"), 0);
  assert.equal(Q.matchScore("Centre rectangle", "rect"), 2, "the start of its second word");
  assert.equal(Q.matchScore("Extrude: remove", "rem"), 2, "a preset's choice is a word of its name");
  assert.equal(Q.matchScore("Fillet", "round", "round blend radius edge"), 0, "another word for it, whole, is as good as its name");
  assert.equal(Q.matchScore("Opening", "cut", "pcb cutout connector hole"), 7, "the start of another word for it");
  assert.equal(Q.matchScore("Centre rectangle", "cr"), 50, "the first letters of its words");
  assert.equal(Q.matchScore("Circular pattern", "cut"), -1, "letters scattered through a name find nothing");
  assert.equal(Q.matchScore("Fillet", "cut", "round blend radius edge"), -1);
});

test("the tool search: best first, in the list's own order among equals, with the word that found it", () => {
  const all = [
    { title: "Extrude", keywords: Q.KEYWORDS["f:extrude"] }, { title: "Extrude: add", keywords: Q.RESULT_WORDS.add }, { title: "Extrude: remove", keywords: Q.RESULT_WORDS.remove },
    { title: "Fillet", keywords: Q.KEYWORDS["f:fillet"] }, { title: "Chamfer", keywords: Q.KEYWORDS["f:chamfer"] }, { title: "Shell", keywords: Q.KEYWORDS["f:shell"] }, { title: "Hole", keywords: Q.KEYWORDS["f:hole"] },
    { title: "Boolean", keywords: Q.KEYWORDS["f:boolean"] }, { title: "Circular pattern", keywords: Q.KEYWORDS["f:circular-pattern"] }, { title: "Display", keywords: Q.KEYWORDS["appearance-view-mode"] },
    { title: "Keyboard shortcuts" },
  ];
  const first = (q) => Q.searchCommands(all, q)[0]?.entry.title;
  assert.deepEqual(Q.searchCommands(all, "cut").map((x) => x.entry.title), ["Extrude: remove", "Boolean"]);
  assert.equal(Q.searchCommands(all, "cut")[0].by, "cut", "it says which word found it");
  assert.equal(Q.searchCommands(all, "ext")[0].by, null, "a name needs no explaining");
  assert.equal(first("pocket"), "Extrude: remove");
  assert.equal(first("boss"), "Extrude");
  assert.equal(first("round"), "Fillet");
  assert.equal(first("bevel"), "Chamfer");
  assert.equal(first("hollow"), "Shell");
  assert.equal(first("drill"), "Hole");
  assert.equal(first("wireframe"), "Display");
  assert.equal(first("zzz"), undefined);
  assert.equal(first("ortcu"), "Keyboard shortcuts", "letters in the middle of a name find it when nothing better does");
  assert.ok(!Q.searchCommands(all, "cut").some((x) => x.entry.title === "Keyboard shortcuts"), "… and not when something better does");
  // a result that cuts is what "cut" means: it comes before a tool that only has the word in its name
  const cuts = [{ title: "Extrude", keywords: Q.KEYWORDS["f:extrude"] }, { title: "Extrude: remove", keywords: Q.RESULT_WORDS.remove, meaning: Q.RESULT_WORDS.remove }, { title: "Cut list" }];
  assert.deepEqual(Q.searchCommands(cuts, "cut").map((x) => [x.entry.title, x.by]), [["Extrude: remove", "cut"], ["Cut list", null]]);
  assert.equal(Q.searchCommands(cuts, "cut l")[0].entry.title, "Cut list");
  assert.equal(Q.searchCommands(all, "").length, all.length, "nothing typed lists everything, in order");
  // every tool and feature that has other words has them under the id the registries give it
  for (const id of Object.keys(Q.KEYWORDS)) assert.ok(/^(f:)?[a-z0-9-]+$/.test(id) && Q.KEYWORDS[id].trim().length > 0, id);
});

// ---------------------------------------------------------------- the Properties pane's layout, steps and errors
const EXTRUDE = [
  { key: "profile", label: "Sketch or faces", kind: "profile", faces: true },
  { key: "endType", label: "End", kind: "enum", options: [{ value: "blind", label: "Depth" }, { value: "upToFace", label: "Up to face" }] },
  { key: "depth", label: "Depth", kind: "number", unit: "mm", visible: (p) => p.endType !== "upToFace" },
  { key: "face", label: "Up to", kind: "refs", of: ["face"], single: true, visible: (p) => p.endType === "upToFace" },
  { key: "flip", label: "Opposite direction", kind: "boolean" },
  { key: "second", label: "Second direction", kind: "boolean" },
  { key: "secondDepth", label: "Second depth", kind: "number", unit: "mm", visible: (p) => !!p.second },
  { key: "draft", label: "Draft", kind: "boolean" },
  { key: "draftAngle", label: "Draft angle", kind: "number", unit: "deg", visible: (p) => !!p.draft },
  { key: "thin", label: "Thin wall", kind: "boolean" },
  { key: "thickness", label: "Wall", kind: "number", unit: "mm", visible: (p) => !!p.thin },
];

test("panel layout: geometry in Selection, the rest in Parameters, options that open fields in boxes of their own", () => {
  const defaults = { endType: "blind", depth: 10, flip: false, second: false, draft: false, thin: false };
  const { groups, changed } = F.fieldGroups(EXTRUDE, { ...defaults }, defaults);
  assert.deepEqual(groups.map((g) => g.id), ["selection", "parameters", "option:second", "option:draft", "option:thin"]);
  assert.deepEqual(groups[0].fields.map((f) => f.key), ["profile"]);
  assert.deepEqual(groups[1].fields.map((f) => f.key), ["endType", "depth", "flip"], "a plain on/off stays among the parameters");
  assert.deepEqual(groups[3].fields, [], "an option that is off shows none of its fields");
  assert.ok(groups.slice(2).every((g) => g.advanced), "several options go behind More options");
  assert.deepEqual(changed, []);
  const on = F.fieldGroups(EXTRUDE, { ...defaults, draft: true, endType: "upToFace" }, defaults);
  assert.deepEqual(on.groups[1].fields.map((f) => f.key), ["endType", "face", "flip"], "Up to stays beside End");
  assert.deepEqual(on.groups.find((g) => g.id === "option:draft").fields.map((f) => f.key), ["draftAngle"]);
  assert.deepEqual(on.changed, ["draft"], "an option set behind More options is counted for its badge");
});

test("panel layout: one option, or few fields, is not hidden", () => {
  const schema = [EDGES, RADIUS, { key: "var", label: "Variable", kind: "boolean" }, { key: "r2", label: "End radius", kind: "number", visible: (p) => !!p.var }];
  const { groups } = F.fieldGroups(schema, {}, {});
  assert.deepEqual(groups.map((g) => [g.id, g.advanced]), [["selection", false], ["parameters", false], ["option:var", false]]);
  const plain = F.fieldGroups([RADIUS], {}, {});
  assert.deepEqual(plain.groups.map((g) => [g.id, g.title]), [["parameters", ""]], "a form of numbers alone has no box title");
});

test("number steps: Shift is fine, Ctrl is coarse; scrubbing keeps tidy digits and changes pace midway without a jump", () => {
  assert.equal(F.stepScale({}), 1);
  assert.equal(F.stepScale({ shiftKey: true }), 0.1);
  assert.equal(F.stepScale({ ctrlKey: true }), 10);
  assert.equal(F.stepScale({ metaKey: true }), 10);
  assert.equal(F.scrubbed(10, 3 * F.SCRUB_PX, 1), 13);
  assert.equal(F.scrubbed(0.2, F.SCRUB_PX, 1, { shiftKey: true }), 0.3, "no 0.30000000000000004");
  assert.equal(F.scrubbed(10, -2 * F.SCRUB_PX, 0.5, { ctrlKey: true }), 0);
  const s = F.scrubber(5, 1);
  assert.equal(s(F.SCRUB_PX - 1), 5, "less than a step's drag moves nothing");
  assert.equal(s(1), 6, "but it is kept, not lost");
  assert.equal(s(2 * F.SCRUB_PX, { shiftKey: true }), 6.2, "Shift from here on: from 6, not from 5");
  assert.equal(s(-F.SCRUB_PX, { ctrlKey: true }), -3.8);
  assert.equal(F.decimals(12.345), 3);
  assert.equal(F.decimals(3), 0);
});

test("a failed feature: plain words first, the kernel's text behind Details, and whether picking again fixes it", () => {
  const a = F.explainFailure("The fillet could not be built (BRep_API: command not done). Try a smaller radius.");
  assert.equal(a.says, "The fillet could not be built. Try a smaller radius.");
  assert.equal(a.details, "BRep_API: command not done");
  assert.equal(a.lost, false);
  const b = F.explainFailure("A edge this feature refers to no longer exists. Edit the feature and pick it again.");
  assert.equal(b.lost, true);
  assert.equal(b.details, null);
  const c = F.explainFailure("Standard_ConstructionError: gp_Dir() - input vector has zero norm");
  assert.match(c.says, /could not build this feature/);
  assert.equal(c.details, "Standard_ConstructionError: gp_Dir() - input vector has zero norm");
  assert.equal(F.explainFailure("The sketch this feature uses is missing, suppressed or failed.").upstream, true);
  assert.equal(F.explainFailure("Pick a sketch to extrude (the regions you want).").says, "Pick a sketch to extrude (the regions you want).", "brackets of plain words stay");
  assert.equal(F.explainFailure("").says, "This feature could not be built.");
});

test("the tool search: each command says where it is in the menus", () => {
  const S = Q.MENU_SEP;
  assert.equal(Q.menuPath("f:extrude", { kind: "feature", section: "solid" }), `Insert${S}Create`);
  assert.equal(Q.menuPath("f:fillet:x", { kind: "feature", section: "modify" }), `Insert${S}Modify`);
  assert.equal(Q.menuPath("f:plane", { kind: "feature" , section: "reference" }), `Insert${S}Reference geometry`);
  assert.equal(Q.menuPath("sketch-line", { kind: "tool", group: "sketch", order: 10 }), `Sketch${S}Draw`);
  assert.equal(Q.menuPath("sketch-coincident", { kind: "tool", group: "sketch", order: 210 }), `Sketch${S}Constrain`);
  assert.equal(Q.menuPath("measure", { kind: "tool", group: "inspect" }), "Inspect");
  assert.equal(Q.menuPath("view:fit", { kind: "view" }), "View");
  Q.setMenuPath("measure", `Inspect${S}Measure`);
  assert.equal(Q.menuPath("measure", { kind: "tool", group: "inspect" }), `Inspect${S}Measure`, "the menu bar's own path wins");
});

test("the tool search finds the sheet metal joggle and bend table by other words for them", () => {
  const all = [{ title: "Jog", keywords: Q.KEYWORDS["f:sm-jog"] }, { title: "Sheet metal table", keywords: Q.KEYWORDS["f:sm-table"] }, { title: "Fillet", keywords: Q.KEYWORDS["f:fillet"] }];
  const first = (q) => Q.searchCommands(all, q)[0]?.entry.title;
  assert.equal(first("joggle"), "Jog");
  assert.equal(first("z-bend"), "Jog");
  assert.equal(first("k-factor"), "Sheet metal table");
  assert.equal(first("rip"), "Sheet metal table");
  assert.equal(first("override"), "Sheet metal table");
});
