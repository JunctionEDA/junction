// reference.ts — what an AI assistant reads before it models: a short guide to working in Junction, and one page
// per subject it can ask for when it needs it (sketches, references and picks, variables and materials).  The
// cad_reference tool and the MCP resources (junction://cad/guide, …) both answer from here, so there is one text.
//
// Another domain adds its own pages with `addReference` (the assembly domain's are mates and assemblies).
import { CONSTRAINT_TYPES, SKETCH_SHAPES_PAGE, SKETCH_TOOLS_PAGE } from "./sketch";
import { PICK_HELP } from "./select";
import { STARTER_MATERIALS } from "../document/mass-materials";

const GUIDE = `# Modelling in Junction over MCP

Junction holds mechanical designs beside electronics. A **part studio** (a .jpart document) is a list of features
built in order by a modelling kernel into solid bodies: sketch, extrude, fillet, hole, and about 170 more. An
**assembly** (a .jasm document) places bodies of part studios as instances and ties them with mates.
Lengths are millimetres, angles degrees, Z is up. The tools run on the server: nothing has to be open in a
browser, and people who do have the document open see every change as it is made.

## The loop
1. list_projects, get_project: find the project and its documents. cad_create_part_studio / cad_create_assembly add one.
2. cad_describe: a few lines on what is there (cheap). cad_get_features for the tree; { feature } for one in full.
3. cad_feature_types: the everyday types; { query } to search ("gear", "thread"); { type } for one type's
   parameters and an example. Read a type's parameters before the first time you use it.
4. cad_edit_features: several edits in one call, applied together. dry_run: true rebuilds without changing
   anything; atomic: true refuses the whole call if a feature would newly fail. Each call returns a change_id
   that undo_changes takes.
5. Check: every edit returns each feature's status and the bodies it made or changed (the others are counted;
   report: "full" lists all, "brief" only what is not ok). cad_measure for distances and angles, cad_check for
   interference, clearance, thin walls and validity, cad_render_view to look (views: [...] puts several in one
   picture; highlight shows where a face is; section cuts it open, the cut hatched; show draws sketches and
   reference geometry). cad_reference topic "reading" says how to read planes, axes, curves and tables back.
6. cad_export for STEP, STL, 3MF, DXF; cad_import brings a STEP file in (also an earlier export).

## A part in one call
\`\`\`json
{ "edits": [
  { "op": "add", "type": "sketch", "ref": "s", "plane": "top", "shapes": [{ "type": "rectangle", "x1": 0, "y1": 0, "x2": 60, "y2": 40 }] },
  { "op": "add", "type": "extrude", "ref": "box", "params": { "profile": "$s", "depth": 20 } },
  { "op": "add", "type": "shell", "params": { "faces": [{ "kind": "face", "body": "$box", "pick": "top" }], "thickness": 2 } },
  { "op": "add", "type": "fillet", "params": { "edges": [{ "kind": "edge", "body": "$box", "pick": { "parallel_to": "z", "all": true } }], "radius": 3 } }
] }
\`\`\`
"ref" names a new feature inside the call; "$ref" uses it. A pick ("the top face", "every vertical edge") is
resolved against the model as it stands at that edit and stored as a stable name.

## Rules that save time
- A feature can only use what is above it in the tree. New features go at the rollback bar (the end, usually).
- A sketch is 2D in its plane: top is XY, front is XZ (x right, y up = model Z), right is YZ. On a face, x and y
  are the face's own and y is mirrored on a face that looks down or back (cad_reference topic "sketch").
- An extrude goes along the sketch plane's normal (top: +Z); flip: true turns it. operation is new (a new part),
  add, remove or intersect.
- Holes, slots and pockets: sketch on the face, extrude with operation "remove" and flip: true (into the solid),
  or use the hole feature with sketch points.
- When a feature fails, its message says why and the result adds a hint. Fix the feature (op "set"); do not
  pile new features on a broken tree.
- One part studio may hold several bodies; give each a name and a material with { op: "set_part" }. Mass needs a material.
- For an assembly: one part per body, the first instance fixed, then one mate per joint (cad_reference topic "mates").
- A circuit board of the project can stand in a model, and its parts be moved from there (cad_reference topic "boards").
- Ask for little: cad_describe before cad_get_features, compact: true and fields where offered, one feature at a time.
- Use a body's id or a name you gave it (set_part), not "Part 3": the kernel's default names count the bodies
  there are when a feature runs, so they renumber when a feature above gains or loses a body. Ids do not change.
- A model that takes long to rebuild: a call stops before its time limit, keeps what it built and says so.
  Call again (or read with cad_get_features) and it goes on from there. An edit that was applied says so and
  gives its change_id even when the rebuild is not finished.
`;

const SKETCH = `# Sketches

In cad_edit_features a sketch is added or changed with these keys beside op/type:

- plane: "top" | "front" | "right", a face ({ kind: "face", body, name } or a pick), or a plane feature's name.
- shapes: the geometry, replacing what the sketch held. Coordinates are millimetres in the plane.
  { type: "rectangle", x1, y1, x2, y2 }, { type: "circle", cx, cy, r }, { type: "polygon", points: [[x, y], ...] } (closed),
  { type: "polyline", points, closed? }, { type: "line", x1, y1, x2, y2 }, { type: "slot", x1, y1, x2, y2, width } (its end
  centres), { type: "arc", cx, cy, r, start, end } (degrees, counter-clockwise), { type: "point", x, y } (a hole position).
  Every other shape (circles through points or tangent to curves, slots by their far ends or along an arc, rounded and
  centre rectangles, regular polygons, ellipses, splines, conics, text, DXF and SVG text, pictures): topic "sketch-shapes".
  Any shape takes construction: true (drawn, encloses nothing).
- define: true adds the constraints and dimensions that hold the shapes as drawn (sides square to the axes, sizes
  and positions as dimensions, the rest pinned), so the sketch is fully defined.
- tools: [{ tool, ... }]: project model edges (they follow the model), fillet, chamfer, offset, mirror, patterns,
  transform, trim: cad_reference topic "sketch-tools".
- constraints: [{ type, refs, value?, axis? }] by hand. Types: ${CONSTRAINT_TYPES.join(", ")}.
  refs are entity ids, or { entity, at: "start" | "end" | "center" } for a point of a curve; "$origin" is the
  sketch origin. A distance takes one line (its length), two points (axis: "x" | "y"), or a point and a line;
  radius and diameter a circle or an arc; angle two lines (degrees). value may be an expression with variables
  ("width / 2"). The sketch is solved; constraints that cannot all hold are refused and named.
- entities: { id: entity | null } changes single points and curves (op "set"). An edit that contradicts a
  dimension is refused, naming it: give the dimension its new value in the same edit, constraints:
  [{ id: "d1", value: 12 }], or redraw with shapes.
- A dimension whose value is an expression follows its variables: set_variable solves every sketch that uses
  one again, and is refused when one of them cannot be solved.

The refs of each constraint: coincident: two points, or a point and a curve; horizontal, vertical: a line, or
two points; parallel, perpendicular, collinear: two lines; equal: two lines, or two circles or arcs; tangent: a
line and a circle or arc, or two of those; concentric: two circles or arcs; midpoint: a point and a line;
symmetric: [point, point, line] in that order (the two points mirrored in the line); fix: a point.
Numbers in shapes are plain; a size that follows a variable is a dimension:
{ type: "distance", refs: ["l1"], value: "width" }.

## Where a sketch lies
- top, front, right: the origin is the model origin (top x +X y +Y, front x +X y +Z, right x +Y y +Z).
- A plane feature: its own origin and axes; cad_get_features { feature } gives them.
- A face: the origin is the point of the face's plane nearest the model origin, NOT the middle of the face. The
  normal points out of the solid, x is the surface's own first direction, and y = normal x x. On a box the
  top has the model's x and y; on a face that looks down y is mirrored (drawn at y = 100 is model y = -100);
  one that looks back has x along -X, one that looks left x along -Y.
- Never guess: every edit's result reports each sketch it added or set under sketches.<name>.axes ({ origin, x,
  y, normal }, world coordinates; dry_run too); cad_get_features { feature: <the sketch> } returns the same
  under placement, with every curve's ends.
- To orient a NEW sketch, give x_axis and/or flip_y on the plane (or beside it in the edit):
  plane: { kind: "face", body: "$b", pick: "bottom", x_axis: "+X", flip_y: true }. x_axis ("+X"..."-Z"): the
  world direction +x follows, projected into the plane (one along the normal is refused); y = normal x x.
  flip_y then turns the frame half a turn about x: +y runs the other way and the normal (an extrude's default
  direction) reverses with it.

Entity ids run in sequence per kind (p1, p2 … points, l1 … lines, c1 … circles, a1 … arcs), in the order
the shapes are given; the edit's result lists each shape's ids under sketches.<name>.shapes. A rectangle is
p1..p4 (corners, counter-clockwise from x1,y1 when x2 > x1 and y2 > y1) and l1..l4 (l1 is p1 to p2).

A closed loop of lines and arcs that share end points, or a circle, is a region. A loop inside another is a hole,
so a rectangle with a circle in it extrudes to a plate with a hole. The result says how many regions a sketch
has (that plate is one): with 0 an extrude of it fails. A hole needs a point or a circle
that is not construction. The faces an extrude makes are named after the sketch curves, so redrawing a sketch
(shapes) renames them; changing sizes with entities or dimensions does not.
`;

const REFERENCES = `# References: naming faces, edges and vertices

A feature refers to geometry as { kind: "face" | "edge" | "vertex", body, name }. Names are stable across rebuilds
(they come from the feature and the sketch curve that made the face) and are opaque: do not parse or guess them.
Two ways to get one:

1. cad_find_geometry { kind, body?, pick? } lists matches with what each is (flat face and its normal, hole and
   its diameter, edge length, where it is) and the ref to use.
2. Write a pick in place of the name, anywhere a reference goes: { kind, body, pick }. It is resolved when the
   edit is applied, against the model as built up to that edit, and the name it finds is what is stored.

body is a body's id, its part name, the name of the feature that made it, or "$ref" of an add in the same call
(a body's id is the id of the feature that made it). It may be left out when there is one body.

${PICK_HELP}.

Examples: the top face { kind: "face", body: "$box", pick: "top" }; every edge round it
{ kind: "edge", body: "$box", pick: { of_face: "top", all: true } }; the four vertical edges
{ kind: "edge", body: "$box", pick: { parallel_to: "z", type: "line", all: true } }; the 5 mm hole nearest a point
{ kind: "face", body: "$box", pick: { hole: true, diameter: 5, nearest: [10, 10, 0] } }.
In an assembly a mate's connector is picked the same way on an instance, in assembly space as placed.

Besides faces, edges and vertices a parameter may take (its description says which): a default plane
{ kind: "plane", plane: "top" | "front" | "right" }, reference geometry { kind: "datum", feature } and a sketch
curve or point { kind: "sketch", feature, entity }. feature is the feature's id, its exact name or "$ref"; it is
stored as the id, and a name that is not there is refused with the ones there are.

The open edges of a surface (a sheet) are picked like any edge; { open: true } keeps only them. A seam (where
a cylinder's wall closes on itself) is not an edge of the part and is found by its name only.

A reference is lost ("no longer exists") when the face it named is removed or its sketch curve redrawn; the
feature then reports an error. Set the reference again with a pick.
`;

const VARIABLES = `# Variables, expressions, parts and materials

- { op: "set_variable", name: "wall", value: 2 } adds or changes a variable (value: a number, or an expression
  such as "40 mm + 2 * wall"; rename: "newName" renames it everywhere). { op: "delete_variable", name }.
- Any number parameter may be given as a string: an expression kept with the feature and evaluated again whenever
  a variable changes ("width / 2", "#wall * 3"). Units mm cm m in ft deg rad; + - * / ^ ( ); pi; sin cos tan asin
  acos atan atan2 (degrees) sqrt abs min max floor ceil round.
- cad_get_features lists the variables with their values.
- { op: "set_part", body, name?, material?, color?, description? } names a body as a part, says what it is made
  of and colours it. body is a body id, part name or the feature that made it. color is "#rrggbb".
- material is an id or a name (typical values, density in g/cm3): ${Object.keys(STARTER_MATERIALS).map((k) => `${k} ${STARTER_MATERIALS[k].density}`).join(", ")}.
  tpu is 95 Shore A, nylon-cf is dry PA6-CF along the print, lifepo4-cell is the average of a whole prismatic
  cell with its can (a cylindrical one is nearer 2.4). Other names are read when they can mean only one of them
  ("mild steel", "6061", "304 stainless"), and the result says which; anything else is refused with the nearest.
- Your own: material: { name, density (g/cm3), color?, youngs? (GPa), poisson?, yield? (MPa) }, kept in the document
  for its other parts too. It never changes a material that is there: a name taken by other values gets an id and
  a name of its own, "steel-2", and the result says so. To change one of your own for every part made of it, give
  its id: material: { id: "steel-2", density: 7.1 }. Without youngs a simulation takes steel's stiffness, and says so.
  With a material cad_get_bodies and cad_describe give the mass.
`;

const REUSE = `# Reuse: project variables, derived parts, configurations

Project variables are defined once for the project and usable in every part studio of it.
- { op: "set_variable", name: "wall", value: "2.4 mm", project: true } (cad_edit_features, on any part studio of
  the project) adds or changes one; rename works as for a variable; { op: "delete_variable", name, project: true }.
  Every part studio that uses it follows. A variable of a part studio with the same name hides the project's
  there (cad_get_features marks it hides_project_variable). cad_get_features lists them as project_variables.
  The change_id of the call does not take a project variable back: set it again.

Derived: geometry of another part studio of the project, following it as it changes.
- { op: "add", type: "derived", params: { source: "Base.jpart", parts: "", sketches: "", references: "" } }.
  source is a part studio's path or name. parts: names separated by commas (a part's name, its body id, or the
  feature that made it); "" is every part, "none" no part. surfaces: true takes surfaces too. sketches and
  references (planes, mate connectors, axes, points, curves): names of the source's features, or "all".
  x y z (mm) and rx ry rz (degrees, about X then Y then Z) place what is brought in. configuration:
  { <input id>: <value> } takes another configuration of the source. at: n pins it to the source as it was
  after n edits (0: live).
- A derived body's id is "<derived feature id>:<body id in the source>" and its faces are named
  "<derived feature id>:d(<name in the source>)", so picks and references survive edits of the source. The first
  sketch brought in is the Derived feature's own: profile: "$ref" of the Derived feature extrudes it.
- A part studio cannot derive from itself, directly or through others: the feature fails and names the circle.
- Pinned: params at: "current" keeps the feature at the source as it is now (stored as a point of the source's
  history, a number); at: 0 follows the source again (update to latest).

Configurations: one part studio, several variants.
- { op: "configure", input: "Size", options: ["Small", "Large"] } adds a list input (kind: "list"); kind:
  "checkbox" a checkbox; kind: "number" with min, max, unit ("mm", "deg", "") a number. default: an option's
  name, true/false, or a number. rename, remove_option: "name", delete: true change it.
- A list's or checkbox's table says what each option sets: set: { "Large": { "Extrude 1.depth": 12,
  "Rib.suppressed": false, "#ribHeight": "30 mm", "Sketch 1.<dimension id>": 70 }, "Small": { … } }. A target is
  "<feature>.<parameter>" (a number, an expression string, or any value the parameter takes),
  "<feature>.suppressed" (true: not built), "<sketch>.<dimension id>" (cad_get_features { feature } lists a
  sketch's constraints) or "#<variable>". A cell set to null is emptied: the part studio's own value shows
  through. A checkbox's options are "true" and "false".
- Every input is also a variable in expressions: a number's value, a checkbox 1 or 0, a list the place of the
  chosen option (1 first). Its name is the input's (cad_get_features gives it as variable).
- configuration on cad_get_bodies, cad_render_view and cad_export builds that one: "Size=Large, Ribs=false"
  (an option's name alone, "Large", also does). Left out: the default (each input's default). An export's file name says the configuration. Nothing is stored by choosing one.
- In an assembly an instance uses a configuration of its part: { op: "insert", part, configuration: "Size=Large" },
  or { op: "replace", instance, part, configuration: "Size=Small" } to change it (name the part again). cad_get_bom lists each configuration
  in a row of its own.
- cad_get_features lists a part studio's configurations (inputs, defaults, what they drive, the rows).
`;

const READING = `# Reading the model back

- cad_describe: every body's size and place in a line; cheap. cad_get_bodies: volume, area, mass, exact box.
- cad_find_geometry: faces, edges and vertices with what and where each is. cad_measure: exact distances, angles.
- cad_get_features { feature } gives one feature in full, with what it made:
  - geometry, for reference geometry: a plane's origin, normal and x, y axes; an axis's origin and direction;
    a point's place; a curve's (helix, spline, bridging, projected, intersection, equation curve) length, start
    and end with the direction there, its box and points along it. A helix starts where points_along starts.
    A Measure to variable feature gives measured: { variable, value, unit }; an edit also writes that value
    into the variable, so features below can use it.
  - placement, for a sketch: its origin and axes in model space and each curve's ends and length.
  - bodies: the bodies the feature made, with their boxes.
  - cut_list, for a frame cut list: each member's profile, length, end angles and count.
  - sheet_metal, for a sheet metal model: thickness, bend radius, K factor and each flat piece's size, area
    and bend table (angle, radius, direction, allowance).
  - info: what the feature says about its result ("Cable 95.2 mm").
- cad_render_view show: ["sketches", "reference"] draws sketches (blue) and planes, axes, points and curves
  (magenta) over the model. A cosmetic thread is a reference curve too: the body is unchanged, the curve says where it is.
- Units are millimetres and degrees, in the part studio's space.
`;

const BOARDS = `# Circuit boards in a model

A board of the project stands in a part studio as a Board feature and in an assembly as an instance. It is read
live: an edit of the board is in the model at the next call. The other way round, cad_move_board_part moves a part
of the board from the model, and the board follows.

## Putting a board in
- Part studio: { op: "add", type: "board-reference", name: "Main board", params: { board: "main.kicad_pcb", plane: "top", z: 6 } }.
  Its back lies on the plane, lifted by z; x, y and angle place it there, flip puts its parts side down.
- Assembly: { op: "insert", board: "main.kicad_pcb", at: [0, 0, 6] } (at: where the middle of its back goes).
- Its faces keep their names while the board is edited, so features and mates can use them: "<f>:front", "<f>:back",
  "<f>:hole:H1" (a mounting hole), "<f>:edge:<id>", and the box round each part that is tall enough,
  "<f>:part:J1:top", ":base", ":x+", ":x-", ":y+", ":y-". <f> is the Board feature's id; in an assembly it is "board".

## Moving a part of it: cad_move_board_part
Its numbers are the board editor's: millimetres on the sheet, x to the right, y DOWN, angles in degrees
counter-clockwise seen from the front. middle_in_model says the same place in the model.
- Where is it? { document, part: "J1" }
- A connector in line with the hole in the wall it plugs in through, square to it, as far from the wall as it is now:
  { document, part: "J1", to: { kind: "face", body: "Wall", pick: { hole: true, diameter: 9 } }, square: true }
  distance: 4 puts it 4 mm from the middle of the hole's axis instead.
- An LED right under its light hole in the lid: { document, part: "D1", to: { kind: "face", body: "Lid", pick: { hole: true, diameter: 3 } } }
- Pad 1 on a sketch point: { document, part: "J1", by: "pad 1", to: { kind: "sketch", feature: "Layout", entity: "p1" } }
- A place on the board: { document, part: "J1", x: 131.5, y: 90, angle: 90 }. The other side: { document, part: "J1", side: "back" }.

What to line up with says a place, and some of it a direction: a hole, a pin or a round edge its axis; a flat face
the line square to it through its middle; a straight edge the line square to it through its middle; a corner, a
point or a hole that goes through the board's plane only the place. With a direction along the board the part goes
in line with it and keeps its distance (mode "line"); otherwise, or with mode "on", it goes right there. What is
put there is the middle of the part's outline, unless by says another point.

- A locked part is refused: somebody fixed it. Ask before anyway: true.
- Its tracks are not dragged along. The answer says how many ends on its pads have to be routed again: do that with
  the board tools (apply_changes), and check with run_checks.
- warnings name the parts it overlaps and pads that are off the board. dry_run: true says them before.
- undo_changes puts it back, unless somebody has changed the part since.
`;

const PAGES = new Map<string, { title: string; text: () => string }>([
  ["guide", { title: "How to model in Junction", text: () => GUIDE }],
  ["sketch", { title: "Sketch shapes, entities and constraints", text: () => SKETCH }],
  ["sketch-shapes", { title: "Every sketch shape and what it takes", text: () => SKETCH_SHAPES_PAGE }],
  ["sketch-tools", { title: "Sketch tools: project, pattern, fillet, offset, more dimensions", text: () => SKETCH_TOOLS_PAGE }],
  ["references", { title: "Naming and picking faces, edges and vertices", text: () => REFERENCES }],
  ["variables", { title: "Variables, expressions, parts and materials", text: () => VARIABLES }],
  ["reuse", { title: "Project variables, derived parts and configurations", text: () => REUSE }],
  ["reading", { title: "Reading planes, axes, curves, sketches and tables back", text: () => READING }],
  ["boards", { title: "Circuit boards in a model, and moving a part of one", text: () => BOARDS }],
]);

/** Add a page (another domain's subject).  The same topic again replaces it. */
export function addReference(topic: string, title: string, text: () => string): void { PAGES.set(topic, { title, text }); }

export const referenceTopics = (): { topic: string; title: string }[] => Array.from(PAGES.entries()).map(([topic, p]) => ({ topic, title: p.title }));

/** A page's text, or null for a topic nobody wrote. */
export function reference(topic: string): string | null {
  const p = PAGES.get(topic.trim().toLowerCase());
  return p ? p.text() : null;
}
