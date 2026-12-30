// Node test: every feature type of the part studio, added the way an AI assistant adds it over MCP
// (cad_edit_features: web/domains/mechanical/mcp/model.ts planStaged, picks resolved on the model as built) and
// built on the real kernel.  One recipe per type in the registry; a type with no recipe fails the test, so a new
// feature type has to be tried through MCP too.  Driven below the network.
// Run: node server/static/tests/cad-mcp-every-feature.test.js   (ONLY=cf-hw node … runs the types that start so)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load, server } = require("./cad-load");

const M = load("domains/mechanical/mcp/model.ts");
const K = load("domains/mechanical/kernel/index.ts");
const F = load("domains/mechanical/document/format.ts");
const IN = load("domains/mechanical/document/inputs.ts");
const I = load("shared/itemdoc/itemdoc.ts");
const L = require("./sketch-load").load("domains/mechanical/sketch/solver/load.ts");

let kernel;
async function boot() {
  if (kernel) return kernel;
  const init = (await import("replicad-opencascadejs")).default;
  const oc = await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")) });
  kernel = new K.Kernel(oc);
  return kernel;
}
async function build(doc) {
  const k = await boot(), engine = new K.RegenEngine(k, K.FEATURES);
  const input = IN.studioInputs(doc);
  const result = await engine.regenerate(input.features, input.rollback);
  const names = F.partNamesOf ? F.partNamesOf(doc) : {};
  const bodies = engine.state.bodies.map((b) => ({ id: b.id, name: names[b.id] || b.name, createdBy: b.createdBy, mesh: (result.bodies.find((r) => r.id === b.id) || {}).mesh }));
  const features = F.featuresOf(doc);
  return { k, engine, result, bodies, features, failed: result.features.filter((r) => r.status === "error").map((r) => ({ name: (features.find((f) => f.id === r.id) || {}).name, message: r.message || "" })) };
}
let solver;
const staged = async (doc, edits) => M.planStaged(doc, K.FEATURES, edits, { solver: solver || (solver = await L.loadSolver()) }, async (d) => { const b = await build(d); return { bodies: b.bodies, failed: b.failed }; });

// ---------------------------------------------------------------- the model every recipe starts from
const face = (body, pick) => ({ kind: "face", body, pick });
const edge = (body, pick) => ({ kind: "edge", body, pick });
const vertex = (body, at) => ({ kind: "vertex", body, pick: { nearest: at } });
const TOP = face("Plate", "top"), CYL = face("Shaft", { type: "cylinder" });
const TOP_EDGES = edge("Plate", { of_face: "top", all: true });
const FRONT_TOP_EDGE = edge("Plate", { parallel_to: "x", nearest: [0, -30, 10] });
const Z_EDGE = edge("Plate", { parallel_to: "z", nearest: [40, -30, 5] });
const X_EDGE = edge("Plate", { parallel_to: "x", nearest: [0, -30, 0] });
const PATH = [{ kind: "sketch", feature: "Path", entity: "l1" }, { kind: "sketch", feature: "Path", entity: "l2" }];
const BASE = [
  { op: "add", type: "sketch", name: "Plate sketch", ref: "ps", plane: "top", shapes: [{ type: "rectangle", x1: -40, y1: -30, x2: 40, y2: 30 }] },
  { op: "add", type: "extrude", name: "Plate", ref: "plate", params: { profile: "$ps", depth: 10 } },
  { op: "add", type: "sketch", name: "Shaft sketch", ref: "ss", plane: "top", shapes: [{ type: "circle", cx: 120, cy: 0, r: 10 }] },
  { op: "add", type: "extrude", name: "Shaft", ref: "shaft", params: { profile: "$ss", depth: 40 } },
  { op: "set_part", body: "$plate", name: "Plate", material: "aluminium" },
  { op: "set_part", body: "$shaft", name: "Shaft", material: "steel" },
  { op: "add", type: "sketch", name: "Pocket sketch", ref: "pk", plane: TOP, shapes: [{ type: "circle", cx: -30, cy: -20, r: 3 }] },
  { op: "add", type: "extrude", name: "Pocket", params: { profile: "$pk", operation: "remove", depth: 3, flip: true } },
  { op: "add", type: "sketch", name: "Holes", plane: TOP, shapes: [{ type: "point", x: 20, y: 15 }, { type: "point", x: -20, y: 15 }, { type: "point", x: 20, y: -15 }] },
  { op: "add", type: "sketch", name: "Path", plane: "top", shapes: [{ type: "polyline", points: [[0, 80], [40, 80], [70, 110]] }] },
  { op: "add", type: "sketch", name: "Profile", plane: "right", shapes: [{ type: "circle", cx: 80, cy: 0, r: 2 }] },
  { op: "add", type: "plane", name: "Up", params: { method: "offset", ref: { kind: "plane", plane: "top" }, distance: 30 } },
  { op: "add", type: "sketch", name: "Loft base", plane: "top", shapes: [{ type: "rectangle", x1: 190, y1: -10, x2: 210, y2: 10 }] },
  { op: "add", type: "sketch", name: "Loft top", plane: "Up", shapes: [{ type: "circle", cx: 200, cy: 0, r: 6 }] },
  { op: "add", type: "sketch", name: "Sheet line", ref: "sl", plane: "front", shapes: [{ type: "line", x1: 250, y1: 0, x2: 290, y2: 0 }] },
  { op: "add", type: "extrude", name: "Sheet", params: { bodyType: "surface", profile: "$sl", depth: 30 } },
  { op: "add", type: "sketch", name: "Cross line", ref: "cl", plane: "right", shapes: [{ type: "line", x1: -40, y1: -5, x2: 10, y2: 10 }] },
];
const BOARDS = [{ op: "add", type: "sketch", ref: "ba", plane: "top", shapes: [{ type: "rectangle", x1: 300, y1: 100, x2: 340, y2: 103 }] }, { op: "add", type: "extrude", ref: "A", params: { profile: "$ba", depth: 30 } }, { op: "add", type: "sketch", ref: "bb", plane: "top", shapes: [{ type: "rectangle", x1: 300, y1: 100, x2: 303, y2: 140 }] }, { op: "add", type: "extrude", ref: "B", params: { profile: "$bb", depth: 30 } }];
const THICK = () => [{ op: "add", type: "sketch", ref: "tk", plane: "top", shapes: [{ type: "rectangle", x1: 400, y1: 0, x2: 460, y2: 19 }] }, { op: "add", type: "extrude", ref: "thick", params: { profile: "$tk", depth: 80 } }];
const T = "Tested";   // the name every recipe gives the feature it tries
const add = (type, params = {}, more = {}) => ({ op: "add", type, name: T, params, ...more });

/** type → the edits that try it (the one named "Tested" is the one checked; others it needs come first) */
const R = {
  // ------------------------------------------------ everyday
  sketch: () => [{ op: "add", type: "sketch", name: T, plane: TOP, shapes: [{ type: "rectangle", x1: 0, y1: 0, x2: 10, y2: 10 }], define: true }],
  extrude: () => [{ op: "add", type: "sketch", ref: "s", plane: TOP, shapes: [{ type: "circle", cx: 0, cy: 0, r: 5 }] }, add("extrude", { profile: "$s", operation: "add", depth: 5 })],
  revolve: () => [{ op: "add", type: "sketch", ref: "s", plane: "front", shapes: [{ type: "polygon", points: [[-80, 0], [-70, 0], [-70, 20], [-80, 20]] }] }, add("revolve", { profile: "$s", axisType: "y" })],
  sweep: () => [add("sweep", { profile: "Profile", path: PATH })],
  loft: () => [add("loft", { profiles: ["Loft base", "Loft top"] })],
  thicken: () => [add("thicken", { faces: [face("Sheet", "largest")], thickness: 1 })],
  enclose: () => [{ op: "add", type: "plane", ref: "pl", params: { method: "offset", ref: { kind: "plane", plane: "top" }, distance: 5 } }, ...THICK(), add("enclose", { entities: ["top", "bottom", "front", "back", "left", "right"].map((side) => face("$thick", side)) })],
  import: () => null, "import-mesh": () => null, script: () => null,   // need a stored file or a script: through cad_import / cad_script_* (tested live)
  fillet: () => [add("fillet", { edges: [Z_EDGE], radius: 2 })],
  chamfer: () => [add("chamfer", { edges: [Z_EDGE], distance: 1 })],
  "variable-fillet": () => [add("variable-fillet", { edges: [Z_EDGE], radius: 1, radius2: 3 })],
  "face-blend": () => [add("face-blend", { side1: [face("Plate", "front")], side2: [face("Plate", "right")], radius: 2 })],
  hole: () => [add("hole", { points: "Holes", holeType: "cbore", standard: "M3", endType: "through" })],
  shell: () => [add("shell", { faces: [face("Shaft", "top")], thickness: 2 })],
  draft: () => [add("draft", { faces: [face("Plate", "front")], neutral: { kind: "plane", plane: "top" }, angle: 3 })],
  rib: () => [{ op: "add", type: "sketch", ref: "el", plane: "front", shapes: [{ type: "polygon", points: [[500, 0], [560, 0], [560, 5], [505, 5], [505, 40], [500, 40]] }] }, { op: "add", type: "extrude", params: { profile: "$el", depth: 10, second: true, secondDepth: 10 } }, { op: "add", type: "sketch", ref: "s", plane: "front", shapes: [{ type: "line", x1: 505, y1: 30, x2: 540, y2: 5 }] }, add("rib", { profile: [{ kind: "sketch", feature: "$s", entity: "l1" }], thickness: 2, flip: true })],
  "external-thread": () => [add("external-thread", { face: CYL })],
  "linear-pattern": () => [add("linear-pattern", { of: "features", features: ["Pocket"], direction: X_EDGE, spacing: 12, count: 3 })],
  "circular-pattern": () => [add("circular-pattern", { of: "bodies", bodies: ["Shaft"], axis: Z_EDGE, count: 3, angle: 360 })],
  "curve-pattern": () => [add("curve-pattern", { of: "bodies", bodies: ["Shaft"], path: PATH, count: 3 })],
  mirror: () => [add("mirror", { of: "bodies", bodies: ["Shaft"], plane: { kind: "plane", plane: "right" } })],
  boolean: () => [{ op: "add", type: "sketch", ref: "s", plane: "top", shapes: [{ type: "circle", cx: 40, cy: 0, r: 8 }] }, { op: "add", type: "extrude", ref: "b", params: { profile: "$s", depth: 20 } }, add("boolean", { operation: "subtract", targets: ["Plate"], tools: ["$b"] })],
  "composite-part": () => [add("composite-part", { bodies: ["Plate", "Shaft"] })],
  "delete-body": () => [add("delete-body", { bodies: ["Shaft"] })],
  derived: () => null,   // needs a second part studio: tested live
  "assembly-context": () => null,   // made by an assembly's edit_in_context, never added by itself: cad-in-context.test.js
  "split-face": () => [add("split-face", { faces: [TOP], splitWith: "plane", plane: { kind: "plane", plane: "front" } })],
  split: () => [add("split", { splitWith: "plane", plane: { kind: "plane", plane: "front" }, bodies: ["Plate"] })],
  transform: () => [add("transform", { bodies: ["Shaft"], dz: 15, copy: true })],
  wrap: () => [{ op: "add", type: "sketch", ref: "s", plane: "front", shapes: [{ type: "rectangle", x1: 115, y1: 10, x2: 125, y2: 20 }] }, add("wrap", { profile: "$s", face: CYL, result: "emboss", depth: 1 })],
  // ------------------------------------------------ surfaces
  "boundary-surface": () => [{ op: "add", type: "sketch", ref: "a", plane: "front", shapes: [{ type: "arc", through: [[300, 0], [310, 5], [320, 0]] }] }, { op: "add", type: "sketch", ref: "b", plane: "Up", shapes: [{ type: "line", x1: 300, y1: 0, x2: 320, y2: 0 }] }, add("boundary-surface", { u: [{ kind: "sketch", feature: "$a", entity: "a1" }, { kind: "sketch", feature: "$b", entity: "l1" }] })],
  "constrained-surface": () => [{ op: "add", type: "sketch", ref: "a", plane: "top", shapes: [{ type: "point", x: 300, y: 0 }, { type: "point", x: 320, y: 0 }, { type: "point", x: 300, y: 20 }, { type: "point", x: 320, y: 20 }, { type: "point", x: 310, y: 10 }] }, add("constrained-surface", { sketches: ["$a"] })],
  fill: () => [add("fill", { edges: [edge("Sheet", { open: true, all: true })] })],
  "move-boundary": () => [add("move-boundary", { edges: [edge("Sheet", { open: true, nearest: [270, 0, 0] })], distance: 5 })],
  "mutual-trim": () => [{ op: "add", type: "sketch", ref: "xl", plane: "front", shapes: [{ type: "line", x1: 270, y1: -5, x2: 270, y2: 5 }] }, { op: "add", type: "extrude", ref: "x", params: { bodyType: "surface", profile: "$xl", depth: 40, second: true, secondDepth: 40 } }, add("mutual-trim", { surfaces: ["Sheet", "$x"] })],
  "offset-surface": () => [add("offset-surface", { faces: [face("Plate", "top")], distance: 5 })],
  "ruled-surface": () => [add("ruled-surface", { edges: [FRONT_TOP_EDGE], distance: 10 })],
  // ------------------------------------------------ reference geometry
  axis: () => [add("axis", { method: "reference", ref: Z_EDGE })],
  plane: () => [add("plane", { method: "offset", ref: TOP, distance: 5 })],
  point: () => [add("point", { method: "reference", ref: vertex("Plate", [40, 30, 10]) })],
  "mate-connector": () => [add("mate-connector", { origin: vertex("Plate", [40, 30, 10]) })],
  helix: () => [add("helix", { axis: Z_EDGE })],
  "bridging-curve": () => [add("bridging-curve", { start: FRONT_TOP_EDGE, end: edge("Plate", { parallel_to: "x", nearest: [0, 30, 10] }) })],
  "composite-curve": () => [add("composite-curve", { curves: PATH })],
  "edit-curve": () => [add("edit-curve", { curve: [FRONT_TOP_EDGE] })],
  "fit-spline": () => [add("fit-spline", { points: [vertex("Plate", [-40, -30, 10]), vertex("Plate", [40, -30, 10]), vertex("Plate", [40, 30, 10])] })],
  "intersection-curve": () => [add("intersection-curve", { first: [CYL], second: [{ kind: "datum", feature: "Up" }] })],
  "iso-curve": () => [add("iso-curve", { face: [CYL] })],
  isocline: () => [add("isocline", { faces: [CYL], direction: X_EDGE, angle: 0 })],
  "offset-curve": () => [add("offset-curve", { curves: [FRONT_TOP_EDGE], face: [TOP], distance: 2 })],
  "projected-curve": () => [{ op: "add", type: "sketch", ref: "over", plane: "Up", shapes: [{ type: "line", x1: -20, y1: 0, x2: 20, y2: 0 }] }, add("projected-curve", { method: "face", curves: [{ kind: "sketch", feature: "$over", entity: "l1" }], faces: [TOP] })],
  "routing-curve": () => [add("routing-curve", { points: [vertex("Plate", [-40, -30, 10]), vertex("Plate", [40, -30, 10]), vertex("Plate", [40, 30, 10])], radius: 2 })],
  "trim-curve": () => [add("trim-curve", { curve: PATH[1], distance: -5 })],
  // ------------------------------------------------ direct
  "delete-face": () => [add("delete-face", { faces: [face("Plate", { hole: true, all: true })] })],
  "modify-fillet": () => [{ op: "add", type: "fillet", params: { edges: [Z_EDGE], radius: 2 } }, add("modify-fillet", { faces: [face("Plate", { type: "cylinder", all: true, nearest: [40, -30, 5] })], radius: 3 })],
  "move-face": () => [add("move-face", { faces: [face("Plate", "right")], direction: X_EDGE, distance: 5 })],
  "replace-face": () => [add("replace-face", { faces: [face("Plate", "top")], target: { kind: "datum", feature: "Up" } })],
  // ------------------------------------------------ board (needs a board in the project: tested live)
  "board-cutout": () => null, "board-enclosure": () => null, "board-fit": () => null, "board-openings": () => null, "board-reference": () => null, "board-standoffs": () => null,
  // ------------------------------------------------ frames
  frame: () => [add("frame", { path: PATH })],
  "frame-trim": () => [{ op: "add", type: "frame", ref: "f", params: { path: PATH } }, add("frame-trim", { members: ["$f"], tools: ["Plate"] })],
  "frame-gusset": () => [{ op: "add", type: "frame", ref: "f", params: { path: PATH } }, add("frame-gusset", { members: ["$f"] })],
  "frame-end-cap": () => [{ op: "add", type: "frame", ref: "f", params: { path: PATH } }, add("frame-end-cap", { faces: [face("$f", { nearest: [0, 80, 0], type: "plane" })] })],
  "frame-cut-list": () => [{ op: "add", type: "frame", ref: "f", params: { path: PATH } }, add("frame-cut-list", { frames: ["$f"] })],
};
// sheet metal: a sheet metal part from a thickened open profile, then the feature
const SM = (more) => () => [{ op: "add", type: "sketch", ref: "u", plane: "front", shapes: [{ type: "polyline", points: [[-200, 30], [-200, 0], [-160, 0], [-160, 30]] }] }, { op: "add", type: "sm-model", ref: "sm", params: { method: "extrude", lines: [{ kind: "sketch", feature: "$u", entity: "l1" }], depth: 40, thickness: 1.5 } }, ...more()];
Object.assign(R, {
  "sm-model": SM(() => []),   // checked through "sm" below
  "sm-flange": SM(() => [add("sm-flange", { edges: [edge("$sm", { parallel_to: "y", nearest: [-200, 20, 30] })] })]),
  "sm-hem": SM(() => [add("sm-hem", { edges: [edge("$sm", { parallel_to: "y", nearest: [-200, 20, 30] })] })]),
  "sm-tab": SM(() => [{ op: "add", type: "sketch", ref: "t", plane: face("$sm", { normal: "-z", nearest: [-180, 20, 0] }), shapes: [{ type: "rectangle", x1: -180, y1: 10, x2: -140, y2: 30 }] }, add("sm-tab", { profile: "$t" })]),
  "sm-bend": SM(() => [{ op: "add", type: "sketch", ref: "b", plane: face("$sm", { normal: "-z", nearest: [-180, 20, 0] }), shapes: [{ type: "line", x1: -180, y1: -5, x2: -180, y2: 50 }] }, add("sm-bend", { line: [{ kind: "sketch", feature: "$b", entity: "l1" }] })]),
  "sm-jog": SM(() => [{ op: "add", type: "sketch", ref: "b", plane: face("$sm", { normal: "-z", nearest: [-180, 20, 0] }), shapes: [{ type: "line", x1: -180, y1: -5, x2: -180, y2: 50 }] }, add("sm-jog", { line: [{ kind: "sketch", feature: "$b", entity: "l1" }] })]),
  "sm-form": SM(() => [{ op: "add", type: "sketch", ref: "p", plane: face("$sm", { normal: "-z", nearest: [-180, 20, 0] }), shapes: [{ type: "point", x: -180, y: 20 }] }, add("sm-form", { points: [{ kind: "sketch", feature: "$p", entity: "p1" }] })]),
  "sm-corner": SM(() => [add("sm-corner", { corners: [vertex("$sm", [-200, 0, 0])] })]),
  "sm-corner-break": SM(() => [add("sm-corner-break", { corners: [vertex("$sm", [-200, 40, 30])] })]),
  "sm-bend-relief": SM(() => [add("sm-bend-relief", { ends: [vertex("$sm", [-200, 0, 0])] })]),
  "sm-joint": SM(() => [{ op: "add", type: "sm-rip", params: { method: "joint", bends: [face("$sm", { type: "cylinder", nearest: [-200, 20, 0] })] } }, add("sm-joint", { edges: [edge("$sm", { parallel_to: "y", nearest: [-200, 20, 1] })] })]),
  "sm-modify-joint": SM(() => [add("sm-modify-joint", { bends: [face("$sm", { type: "cylinder", nearest: [-200, 20, 0] })] })]),
  "sm-rip": SM(() => [add("sm-rip", { method: "joint", bends: [face("$sm", { type: "cylinder", nearest: [-200, 20, 0] })] })]),
  "sm-finish": SM(() => [add("sm-finish", { models: ["$sm"] })]),
  "sm-table": SM(() => [add("sm-table", { models: ["$sm"] })]),
});
// the ready-made features: defaults stand alone; the ones that work on a part get one
const at = (x, y, z = 10) => ({ at: [vertex("Plate", [x, y, z])] });
const POINTS = { points: "Holes" };
Object.assign(R, {
  "cf-bearing-seat": () => [add("cf-bearing-seat", { plane: TOP, targets: ["Plate"] })],
  "cf-d-cut": () => [add("cf-d-cut", { face: CYL })], "cf-keyway": () => [add("cf-keyway", { face: CYL })], "cf-ring-groove": () => [add("cf-ring-groove", { face: CYL })],
  "cf-fab-box-joint": () => [...BOARDS, add("cf-fab-box-joint", { bodies: ["$A", "$B"] })],
  "cf-fab-dogbone": () => [{ op: "add", type: "sketch", ref: "s", plane: TOP, shapes: [{ type: "rectangle", x1: 0, y1: 0, x2: 20, y2: 15 }] }, { op: "add", type: "extrude", params: { profile: "$s", operation: "remove", depth: 4, flip: true } }, add("cf-fab-dogbone", { faces: [face("Plate", { normal: "+z", nearest: [10, 7, 6] })] })],
  "cf-fab-dovetail": () => [...BOARDS, add("cf-fab-dovetail", { bodies: ["$A", "$B"] })],
  "cf-fab-dowel": () => [{ op: "add", type: "cf-fab-box", params: {} }, add("cf-fab-dowel", { face: face("Left", { normal: "+x" }) })],
  "cf-fab-elephant-foot": () => [add("cf-fab-elephant-foot", { faces: [face("Plate", "bottom")] })],
  "cf-fab-heat-insert": () => [add("cf-fab-heat-insert", POINTS)],
  "cf-fab-honeycomb": () => [add("cf-fab-honeycomb", { face: TOP })],
  "cf-fab-laser-joint": () => [...BOARDS, add("cf-fab-laser-joint", { bodies: ["$A", "$B"] })],
  "cf-fab-kerf": () => [{ op: "add", type: "cf-fab-box", params: {} }, add("cf-fab-kerf", { bodies: ["Front"] })],
  "cf-fab-lattice": () => [add("cf-fab-lattice", { bodies: ["Plate"] })],
  "cf-fab-living-hinge": () => [add("cf-fab-living-hinge", { face: TOP })],
  "cf-fab-mortise-tenon": () => [{ op: "add", type: "cf-fab-box", params: {} }, add("cf-fab-mortise-tenon", { face: face("Left", { normal: "+x" }) })],
  "cf-fab-pocket-hole": () => [...THICK(), add("cf-fab-pocket-hole", { face: face("$thick", "top") })],
  "cf-fab-puzzle": () => [add("cf-fab-puzzle", { face: TOP })],
  "cf-fab-screw-boss": () => [add("cf-fab-screw-boss", POINTS)],
  "cf-fab-snap-annular": () => [add("cf-fab-snap-annular", POINTS)],
  "cf-fab-snap-hook": () => [add("cf-fab-snap-hook", POINTS)],
  "cf-fab-split-pins": () => [add("cf-fab-split-pins", { bodies: ["Plate"], plane: { kind: "plane", plane: "front" }, points: null })],
  "cf-fab-tab-slot": () => [{ op: "add", type: "cf-fab-box", params: {} }, add("cf-fab-tab-slot", { face: face("Left", { normal: "+x" }) })],
  "cf-fab-teardrop": () => [add("cf-fab-teardrop", { ...POINTS, up: "+y" })],
  "cf-fab-tslot": () => [{ op: "add", type: "cf-fab-box", params: {} }, add("cf-fab-tslot", { face: face("Left", { normal: "+x" }) })],
  "cf-geo-airfoil": () => [add("cf-geo-airfoil", {})],
  "cf-geo-attractor-pattern": () => [add("cf-geo-attractor-pattern", { features: ["Pocket"], direction: X_EDGE, direction2: FRONT_TOP_EDGE.pick ? edge("Plate", { parallel_to: "y", nearest: [-40, 0, 10] }) : null, count: 3, count2: 2, attractor: vertex("Plate", [40, 30, 10]) })],
  "cf-geo-auto-fillet": () => [add("cf-geo-auto-fillet", { bodies: ["Plate"] })],
  "cf-geo-cable": () => [add("cf-geo-cable", { points: [vertex("Plate", [-40, -30, 10]), vertex("Shaft", [130, 0, 40])] })],
  "cf-geo-centre-of-mass": () => [add("cf-geo-centre-of-mass", { bodies: ["Plate"] })],
  "cf-geo-convex-hull": () => [add("cf-geo-convex-hull", { bodies: ["Plate"] })],
  "cf-geo-equation-curve": () => [add("cf-geo-equation-curve", {})],
  "cf-geo-fill-pattern": () => [add("cf-geo-fill-pattern", { features: ["Pocket"], face: TOP })],
  "cf-geo-halftone": () => [add("cf-geo-halftone", { face: TOP })],
  "cf-geo-hollow": () => [add("cf-geo-hollow", { bodies: ["Plate"] })],
  "cf-geo-lithophane": () => [add("cf-geo-lithophane", { source: "equation" })],
  "cf-geo-measure": () => [add("cf-geo-measure", { a: vertex("Plate", [-40, -30, 10]), b: vertex("Plate", [40, 30, 10]) })],
  "cf-geo-phyllotaxis-pattern": () => [add("cf-geo-phyllotaxis-pattern", { features: ["Pocket"], axis: Z_EDGE, count: 8 })],
  "cf-geo-point-curve": () => [add("cf-geo-point-curve", {})],
  "cf-geo-qr-code": () => [add("cf-geo-qr-code", { target: TOP })],
  "cf-geo-scale": () => [add("cf-geo-scale", { bodies: ["Shaft"], even: true })],
  "cf-geo-scatter-pattern": () => [add("cf-geo-scatter-pattern", { features: ["Pocket"], face: TOP, count: 5 })],
  "cf-geo-slice": () => [add("cf-geo-slice", { bodies: ["Shaft"] })],
  "cf-geo-spiral": () => [add("cf-geo-spiral", { axis: Z_EDGE })],
  "cf-geo-stock": () => [add("cf-geo-stock", { bodies: ["Plate"] })],
  "cf-geo-surface-pattern": () => [add("cf-geo-surface-pattern", { features: ["Pocket"], face: TOP, countU: 3, countV: 2 })],
  "cf-geo-text-on-curve": () => [add("cf-geo-text-on-curve", { path: PATH })],
  "cf-geo-text": () => [add("cf-geo-text", { target: TOP })],
  "cf-geo-texture": () => [add("cf-geo-texture", { face: TOP })],
  "cf-geo-tube": () => [add("cf-geo-tube", { path: PATH, diameter: 4, wall: 0.5 })],
  "cf-geo-voronoi": () => [add("cf-geo-voronoi", { face: TOP })],
  "cf-hw-gasket": () => [add("cf-hw-gasket", { faces: [TOP] })],
  "cf-hw-knurl": () => [add("cf-hw-knurl", { face: CYL })],
  "cf-hw-lip-groove": () => [...THICK(), { op: "add", type: "shell", params: { faces: [face("$thick", "top")], thickness: 3 } }, add("cf-hw-lip-groove", { face: face("$thick", "top") })],
  "cf-hw-oring-groove": () => [add("cf-hw-oring-groove", { face: TOP, centre: vertex("Plate", [0, 0, 10]) })],
  "cf-hw-pipe-thread": () => [add("cf-hw-pipe-thread", { face: CYL })],
  "cf-hw-thread-cosmetic": () => [add("cf-hw-thread-cosmetic", { face: CYL })],
  "cf-hw-thread": () => [add("cf-hw-thread", { face: CYL })],
  "cf-hw-thread-internal": () => [{ op: "add", type: "hole", params: { points: "Holes", holeType: "simple", diameter: 8, endType: "through" } }, add("cf-hw-thread-internal", { face: face("Plate", { hole: true, nearest: [20, 15, 5] }), size_iso: "M4×0.7" })],
});
for (const t of ["cf-hw-bearing-pocket", "cf-hw-cable-gland", "cf-hw-fastener-holes", "cf-hw-magnet-pocket", "cf-hw-mount-pattern", "cf-hw-nut-pocket", "cf-hw-vents", "cf-hw-feet"]) R[t] = () => [add(t, { ...at(0, 0), plane: TOP, targets: ["Plate"] })];
for (const t of ["cf-hw-bolt", "cf-hw-din-clip", "cf-hw-enclosure", "cf-hw-hinge", "cf-hw-knob", "cf-hw-nut", "cf-hw-oring", "cf-hw-standoff", "cf-hw-washer"]) R[t] = () => [add(t, { ...at(300, 300, 0), plane: { kind: "plane", plane: "top" } })];
R["cf-hw-pcb-mounts"] = () => [add("cf-hw-pcb-mounts", { ...at(0, 0), plane: TOP, targets: ["Plate"] })];
for (const t of K.FEATURES.map((f) => f.type)) if (t.startsWith("cf-") && !R[t]) R[t] = () => [add(t, {})];

// ---------------------------------------------------------------- sketches: every shape, held by define: true
const ALL_SHAPES = [
  { type: "rectangle", x1: 0, y1: 0, x2: 20, y2: 10 }, { type: "circle", cx: 40, cy: 5, r: 5 }, { type: "polygon", points: [[60, 0], [70, 0], [65, 10]] },
  { type: "line", x1: 0, y1: 20, x2: 20, y2: 20 }, { type: "ellipse", cx: 40, cy: 25, rx: 8, ry: 4, angle: 15 }, { type: "regular_polygon", cx: 65, cy: 25, r: 5, sides: 6 },
  { type: "spline", points: [[0, 40], [5, 45], [10, 40], [15, 45]] }, { type: "spline", points: [[30, 40], [40, 48], [50, 40], [40, 36]], closed: true },
  { type: "bezier", points: [[60, 40], [63, 48], [67, 32], [70, 40]] }, { type: "text", x: 0, y: 60, height: 6, text: "Junction", bold: true },
  { type: "center_rectangle", cx: 80, cy: 60, width: 10, height: 6 }, { type: "rounded_rectangle", x1: 90, y1: 0, x2: 110, y2: 12, radius: 3 },
  { type: "slot", x1: 90, y1: 25, x2: 110, y2: 25, width: 6 }, { type: "arc", cx: 100, cy: 45, r: 6, start: 0, end: 180 },
  { type: "slot", x1: 90, y1: 65, x2: 115, y2: 65, width: 6, overall: true }, { type: "slot", x1: 90, y1: 75, x2: 112, y2: 88, width: 5, overall: true },
  { type: "polyline", points: [[120, 0], [130, 5], [120, 10]] }, { type: "polyline", points: [[120, 20], [130, 20], [130, 30], [120, 30]], closed: true },
  { type: "point", x: 125, y: 45 }, { type: "arc", through: [[140, 0], [145, 5], [150, 0]] }, { type: "arc_slot", cx: 145, cy: 30, r: 10, start: 0, end: 90, width: 3 },
  { type: "arc_slot", through: [[140, 70], [150, 76], [160, 70]], width: 4 }, { type: "circle", through: [[120, 60], [130, 64]] }, { type: "circle", through: [[120, 75], [126, 81], [132, 75]] },
  // l1 to l4 are the sides of the rectangle, c1 the circle beside it
  { type: "circle", tangent: ["l1", "l2"], r: 3, near: [15, 4] }, { type: "circle", tangent: ["l1", "l3"], near: [8, 5] }, { type: "circle", tangent: ["l2", "c1"], r: 9, near: [29, 13] }, { type: "circle", tangent: ["l1", "l2", "c1"], near: [28, 8] },
  { type: "conic", x1: 140, y1: 50, ax: 150, ay: 60, x2: 160, y2: 50, rho: 0.5 }, { type: "circle", cx: 40, cy: 60, r: 3, construction: true },
  { type: "svg", content: "<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><path d='M0 0 L10 0 L10 10 Z'/></svg>", unit: "mm", x: 170, y: 0 },
  { type: "dxf", content: "0\nSECTION\n2\nENTITIES\n0\nCIRCLE\n8\n0\n10\n0\n20\n0\n30\n0\n40\n4\n0\nLINE\n8\n0\n10\n-5\n20\n-5\n30\n0\n11\n5\n21\n-5\n31\n0\n0\nENDSEC\n0\nEOF\n", unit: "mm", x: 190, y: 10 },
];
test("define: true holds every shape fully, with no constraint that repeats another", async () => {
  const check = async (shapes, what) => {
    const doc = I.parseItemDoc(F.newPartStudioText(), "part-studio");
    const plan = await staged(doc, [{ op: "add", type: "sketch", name: "S", plane: "top", shapes, define: true }]);
    assert.deepEqual(plan.problems, [], what);
    const r = plan.sketches.S;
    assert.equal(r.fully_defined, true, `${what}: fully defined (${JSON.stringify(r.under_defined)})`);
    assert.equal(r.freedoms, 0, what);
    assert.equal(r.redundant, undefined, `${what}: no redundant constraints (${JSON.stringify(r.redundant)})`);
    assert.equal(r.over_defined, undefined, what);
  };
  for (const s of ALL_SHAPES) await check(s.tangent ? [ALL_SHAPES[0], ALL_SHAPES[1], s] : [s], JSON.stringify(s).slice(0, 90));
  await check(ALL_SHAPES, "all the shapes in one sketch");
});

// a 16 x 16 grayscale PNG, black on the left running to white on the right, built here so the test owns it
function tinyPng() {
  const zlib = require("node:zlib");
  const table = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  const crc = (b) => { let c = 0xffffffff; for (const v of b) c = table[(c ^ v) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (kind, data) => { const k = Buffer.from(kind), len = Buffer.alloc(4), end = Buffer.alloc(4); len.writeUInt32BE(data.length); end.writeUInt32BE(crc(Buffer.concat([k, data]))); return Buffer.concat([len, k, data, end]); };
  const w = 16, h = 16, rows = Buffer.alloc(h * (w + 1));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rows[y * (w + 1) + 1 + x] = Math.min(255, Math.round((255 * x) / (w - 1)));
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}
const PNG = tinyPng();
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} is not ${b}`);
const service = (b, name, args) => K.SERVICES.find((x) => x.name === name).run({ oc: b.k.oc, k: b.k, state: b.engine.state, fail: (m) => new K.FeatureError(m) }, args);
test("a picture placed as an image shape drives the lithophane and the halftone", { timeout: 10 * 60 * 1000 }, async () => {
  const doc = I.parseItemDoc(F.newPartStudioText(), "part-studio");
  const plan = await staged(doc, [
    { op: "add", type: "sketch", name: "Pic", plane: "top", shapes: [{ type: "image", x: 0, y: 0, width: 20, content: PNG }], define: true },
    { op: "add", type: "cf-geo-lithophane", name: "Litho", params: { source: "picture", picture: ["Pic"], samples: 12, min: 1, max: 3 } },
  ]);
  assert.deepEqual(plan.problems, []);
  const r = plan.sketches.Pic;
  assert.equal(r.fully_defined, true, "the image's corners are held");
  assert.match(JSON.stringify(r.shapes), /image: p1 p2 \| i1/);
  I.applyChanges(doc, plan.changes);
  const b = await build(doc);
  assert.deepEqual(b.failed, [], "the lithophane builds from the picture");
  const plate = b.bodies.find((x) => x.createdBy === b.features.find((f) => f.name === "Litho").id);
  assert.ok(plate, "the lithophane made a body");
  // a 20 x 20 plate, 1 mm where white, 3 mm where black, a gradient between: the volume sits between the extremes
  const box = plate.mesh.bbox;
  near(box[3] - box[0], 20, 0.01); near(box[4] - box[1], 20, 0.01);
  assert.ok(box[5] - box[2] > 2.4 && box[5] - box[2] <= 3.01, `thickest about 3 mm (${box[5] - box[2]})`);
  // the thick side is where the picture is dark (the left): the centre of mass leans to -x of the middle
  const parts = await service(b, "mass-properties", { bodies: [plate.id], density: {} });
  assert.ok(parts.parts[0].centre[0] < 9.8, `thick side on the left (centre x ${parts.parts[0].centre[0]})`);

  // the halftone perforates a plate from the same picture
  const doc2 = I.parseItemDoc(F.newPartStudioText(), "part-studio");
  const plan2 = await staged(doc2, [
    { op: "add", type: "sketch", ref: "ps", plane: "top", shapes: [{ type: "rectangle", x1: 0, y1: 0, x2: 30, y2: 30 }] },
    { op: "add", type: "extrude", ref: "plate", params: { profile: "$ps", depth: 3 } },
    { op: "add", type: "sketch", name: "Pic2", plane: { kind: "face", body: "$plate", pick: "top" }, shapes: [{ type: "image", x: 5, y: 5, width: 20, content: "data:image/png;base64," + PNG }] },
    { op: "add", type: "cf-geo-halftone", name: "Dots", params: { face: { kind: "face", body: "$plate", pick: "top" }, source: "picture", picture: ["Pic2"], pitch: 4, min: 0.6, max: 2.4, margin: 2 } },
  ]);
  assert.deepEqual(plan2.problems, []);
  I.applyChanges(doc2, plan2.changes);
  const b2 = await build(doc2);
  assert.deepEqual(b2.failed, [], "the halftone builds from the picture");
  const body2 = b2.bodies[0];
  assert.ok(body2.mesh, "the plate is there");
  // the plate lost material to the holes
  const m2 = await service(b2, "mass-properties", { bodies: [body2.id], density: {} });
  assert.ok(m2.parts[0].volume < 30 * 30 * 3 - 10, `the holes took material (${m2.parts[0].volume})`);

  // a feature listing does not carry the picture's data, only a note with its size
  const tree = M.treeOf(doc, null, { only: b.features.find((f) => f.name === "Pic").id });
  const listed = JSON.stringify(tree);
  assert.ok(!listed.includes(PNG.slice(40, 80)), "the base64 is not in the listing");
  assert.match(listed, /characters: the picture's data is kept but not listed/);

  // what is refused: a picture that is not a PNG
  const bad = await staged(I.parseItemDoc(F.newPartStudioText(), "part-studio"), [{ op: "add", type: "sketch", shapes: [{ type: "image", x: 0, y: 0, width: 10, content: "data:image/jpeg;base64,/9j/4AAQSkZJRg==" }] }]);
  assert.match(bad.problems.join(" "), /must be a PNG/);
});

// ---------------------------------------------------------------- the sweep
async function baseDoc() {
  const doc = I.parseItemDoc(F.newPartStudioText(), "part-studio");
  const plan = await staged(doc, BASE);
  assert.deepEqual(plan.problems, [], "the base model plans");
  I.applyChanges(doc, plan.changes);
  return doc;
}

test("every feature type in the registry has a recipe here", () => {
  const missing = K.FEATURES.map((f) => f.type).filter((t) => !(t in R));
  assert.deepEqual(missing, [], "types with no recipe");
});

test("every feature type builds when added through the MCP planner", { timeout: 30 * 60 * 1000 }, async () => {
  const base = await baseDoc();
  const b0 = await build(base);
  assert.deepEqual(b0.failed, [], "the base model builds");
  const baseText = I.serializeItemDoc ? null : null;
  const only = process.env.ONLY ? process.env.ONLY.split(",") : null;
  const bad = [], skipped = [];
  for (const def of K.FEATURES) {
    const type = def.type;
    if (only && !only.some((o) => type.startsWith(o))) continue;
    const edits = R[type]();
    if (!edits) { skipped.push(type); continue; }
    const doc = await baseDoc();
    let plan;
    try { plan = await staged(doc, edits); } catch (e) { bad.push(`${type}: planning threw ${e && e.stack ? e.stack.split("\n").slice(0, 3).join(" ") : e}`); continue; }
    if (plan.problems.length) { bad.push(`${type}: refused: ${plan.problems.join("; ")}`); continue; }
    I.applyChanges(doc, plan.changes);
    let b;
    try { b = await build(doc); } catch (e) { bad.push(`${type}: build threw ${e && e.message}`); continue; }
    const failed = b.failed;
    const tested = b.features.find((f) => f.name === T) || (type === "sm-model" ? b.features.find((f) => f.featureType === "sm-model") : null);
    if (failed.length) bad.push(`${type}: ${failed.map((f) => `${f.name}: ${f.message}`).join("; ")}`);
    else if (!tested) bad.push(`${type}: no feature named ${T}`);
    else if (process.env.VERBOSE) console.log("ok", type);
    if (process.env.SHOW) console.log(type, JSON.stringify(b.features.filter((f) => f.name === T).map((f) => f.params)), b.bodies.map((x) => x.id + "=" + x.name).join(" "));
  }
  if (skipped.length) console.log(`tried live instead (need a file, a board or a second document): ${skipped.join(" ")}`);
  assert.deepEqual(bad, [], `${bad.length} feature types do not build through MCP:\n${bad.join("\n")}`);
});
