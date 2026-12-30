# Assemblies

Status: **in progress, usable**. An assembly (`.jasm`) places parts of the project's part studios, and other
assemblies, as instances; mates tie them together; a solver keeps the mates while parts are dragged and while
the part studios change. A board of the project is placed like a part and follows the board editor.

**Read [../mechanical/CONTRACT.md](../mechanical/CONTRACT.md)** first: the item document format, how a change
is committed and synced, geometry names. This file covers what the assembly adds.

## Layout

```
document/format.ts     the .jasm format: instances, mates                                   (shared)
document/edits.ts      every edit as item changes; folders, explicit connectors, named positions
document/extras.ts     relations, rigid groups, instance patterns, saved exploded views, the order of the list
document/motion.ts     motion studies: tracks of keys through time ("Motion studies" below)
core/mate.ts           the mate contract        core/tool.ts   the toolbar contract         (shared)
core/transform.ts      3 × 4 placement matrices                                             (shared)
core/track.ts          the motion track contract: what one kind of track is, and the frame a moment is written into
mates/                 ONE FILE PER MATE TYPE   (_residuals.ts: what they are made of)
tracks/                ONE FILE PER MOTION TRACK KIND
tools/                 ONE FILE PER TOOLBAR TOOL
solver/                math.ts (poses), frames.ts (connector frames), linear.ts, solver.ts, types.ts
connectors/infer.ts    implicit mate connectors from a part's tessellation
model/problem.ts       document + geometry → the solver's input → what to tell a person about each mate
model/motion.ts        playing a motion study: a moment's frame, and where the mates put the parts in it
model/relations.ts     ONE ENTRY PER RELATION (gear, rack and pinion, screw, linear)
model/flexible.ts      flexible sub-assemblies opened into the parent's problem; Dissolve; Move to new sub-assembly
model/snap.ts          snap on insert and click-to-place, as numbers        model/mirror.ts   assembly mirror
model/triad.ts         the manipulator's arithmetic: typed moves, plane handles, Move to origin, Align
connectors/studio.ts   the mate connectors made in a part studio, offered on the part's instances
document/display.ts    one person's view (hide, isolate, transparent), display states, named views, exploded views in
                       steps, named positions as mate values
services/partslist.ts  structured and flattened parts list, part properties (kept in the part studio), balloons
services/inertia.ts    volume, area, centre, inertia tensor, principal axes from the tessellation
mcp/more.ts            the assistant's edits for all of the above
mcp/onshape-enclosure.ts  the enclosure somebody modelled in Onshape around a linked board, brought into the project (below)
model/replicate.ts     Replicate: the holes of a part that are like the one a mate is in, which mates of an
                       instance can be replicated, and the copies with their mates (the editor and the assistant share it)
sources/               where an instance's geometry comes from: part.ts, subassembly.ts, board.ts,
                       manager.ts (the open source documents), kernels.ts (worker pool), cache.ts (IndexedDB)
services/, panels/     interference and the bill of materials: the logic (pure), and their panels
suppliers/             models from suppliers: model.ts (a search row, what an instance keeps of it), api.ts (the
                       server's search, server/src/models3d), place.ts (fetch, keep in the project, add an instance)
viewport/scene.ts      instances drawn from shared geometry, picking, connector glyphs     triad.ts  the manipulator
viewport/boards.ts     board instances as they look (the mechanical domain's BoardDisplay)
viewport/render.ts     Render: the path-traced picture, a turntable, a film of the explode or of a mate (preview.ts: the
                       Insert dialog's previews); tools/render.ts and panels/render.tsx are its tool and panel
ui/assembly.ts         AssemblyEditor: the object every tool and panel is handed
ui/commands.ts         every tool, mate and relation as one list: the toolbar's sections, the tool search, the keys
ui/Toolbar.tsx         the one-row toolbar, drawn as the part studio's is       ui/keys.ts   a person's own keys
ui/Overlays.tsx        the tool search, the right-click menu and its marking ring, the sheets of keys
ui/Bars.tsx            the exploded view's and the section's strips, the rail of panel buttons at the right edge
ui/forms.ts            the forms tools ask: a relation, a pattern
ui/*.tsx               the frame, the instance tree, the mate features, the mate and Insert dialogs; the view cube is
                       the part studio's (ViewCubeControl from mechanical/api-ui.ts)
panels/                bill of materials, mass properties, measure, animate
generated/             written by scripts/gen-cad-registry.mjs; not committed
```

Tests: `static/tests/assembly-solver.test.js` (the solver and every mate, in node),
`assembly-relations.test.js` (relations, Width, Planar's limits, patterns, exploded views, the list's order, what a
delete takes with it, mass and measure and what the mass panel measures again for, Replicate), `scripts/cad-assembly-chrome-ui.mjs` (the toolbar, the tool search,
the tree and every new tool, driven in Chromium as a person would),
`assembly-model.test.js` (connectors from the real kernel, edits, an assembly following a rebuilt part, and the
assistant's edits on real geometry: Parallel, a ball-mated part turned, Width, relations, groups, patterns, Replicate,
positions, folders, Replace, exploded views, conflicts and limits as they are worded, a circular sub-assembly),
`assembly-motion.test.js` (motion studies: the item, the track kinds, the player),
`assembly-doc.test.js` (the format), `cad-analysis.test.js` (interference, also inside sub-assemblies, and the bill of
materials with what is inside them),
`scripts/cad-suppliers-ui.mjs` (the Suppliers tab and the server's providers, against stand-ins),
`models3d.test.js` (the standard parts, built by the kernel; a standard screw in its nut does not clash), `scripts/cad-assembly-ui.mjs` (the real app in Chromium, two people), `scripts/cad-analysis-ui.mjs` (the
panels) and `scripts/cad-e2e.mjs` (a board fastened in a tray, a hinged lid, a clash found).

## The chrome

Laid out as the part studio is, from the same pieces (`mechanical/api-ui.ts`): one row of icon buttons in sections
(undo redo │ Insert │ the ten mates │ Mate connector, Group, Fix │ Relations ▾ │ Pattern ▾ │ Exploded view, Named
position, Animate, Render │ Bill of materials, Interference, Section view, Measure, Mass properties │ History │ More ▾), each
with a tooltip of its name, key and one line; buttons that do not fit go under More; **Search tools…** at the right
end (S at the pointer, Ctrl+K, Alt+C) finds every tool, mate and relation by name or by another word for it ("joint",
"hinge", "ground", "BOM", "clash"). A tool file says where it goes: `section`, `order`, `keep`, `menu`, `keywords`,
`key` (`core/tool.ts`); a mate has `hint` and `keywords`. A right click in the model opens the menu for the instance
under the pointer with the marking ring of eight tools above it; **?** lists the keys and **Change keys…** rebinds
them (the part studio's `KeymapSheet`; the assembly's keys are its own, `junction.asm.keymap`). Left: **Instances (n)**
with a filter, the assembly, folders, patterns and sub-assemblies that open, and each instance's state (fixed, held,
"n free", in red with the reason when its source failed or a mate on it cannot hold); rows drag to another place or
into a folder; **Mate features (n)** below: mates, relations, groups, patterns, connectors; then named positions and
exploded views. Right edge: a rail of buttons for the panels.

## What a person can do

- **Relations** (Relations ▾): Gear, Rack and pinion, Screw, Linear, between the values of two mates (Screw also on
  one Cylindrical mate). The solver holds them; they count in the freedoms; one that cannot hold is the conflict.
- **Width** mate (two faces on each part: the tab is centred between the walls). **Planar** has limits on its three
  values. Every mate that has a place for one has an **Offset** (X, Y, Z, a turn); **Pick** in the mate dialog
  chooses whether clicks take faces, edges, points.
- **Group**: the selected instances keep their places and move as one. **Fix** as before.
- **Linear and circular instance patterns** whose copies follow their seeds (along X, Y, Z or a clicked edge, face
  or hole); **Replicate** (a part mated in a hole goes in every hole like it, each copy with its mate).
- **Exploded views** kept under names (an even spread, and the manipulator pulls one part further); **Animate** (a
  slider and Play for any mate's value); **Section view** (a cut across X, Y or Z, uncapped); **Measure** (between
  two connectors: distance, deltas, angle, between planes or axes; one round thing: its diameter); **Mass
  properties** (parts only: mass, volume, centre). A **double click** on a part opens its part studio.

- **Insert** parts of any part studio of the project (one, several, the whole studio), other assemblies, and
  the project's boards.  A part studio is read and built without opening its tab, with its variables applied
  and the boards of its Board features supplied (mechanical `studioInputs`), so a studio that shows a board
  offers the board's bodies too.
- **Insert from suppliers** (the Insert dialog's Suppliers tab, `ui/SupplierSearch.tsx`): type a supplier's
  part number or a standard size ("M5x20 socket head", "608 bearing", an LCSC number, a McMaster-Carr number),
  and click a result. The model becomes a part studio of the project (a STEP file in `models/` imported as one
  body, or a part studio the server drew from a standard's dimensions) and an instance of it, which carries
  `supplier: { provider, id, name, partNumber, title, description?, url?, generated? }`. The
  instance list links to the supplier's page and the bill of materials names the part by supplier and part
  number. The server's README lists the providers and the settings each needs.
  A **McMaster-Carr number** only ever places McMaster's own model. On a server without McMaster's API its row
  cannot be clicked: it links to McMaster's page and takes the STEP file the person downloads there ("3-D STEP"),
  dropped on the row or the tab or chosen with "Choose file…". The file is checked to be a STEP file, kept in
  `models/` and placed as that part (`suppliers/place.ts`, `placeModel(…, file)`); the next search for the number
  in that project offers it as "In this project". Nothing is drawn in such a part's place.
- **Instance tree**: rename, hide, suppress, fix, group, copy in a row, replace, delete; each row says how many
  freedoms its mates leave it.
- **Drag** an instance in the viewport, or use the manipulator on the selected one (arrows slide, arcs turn, in
  round steps; Alt for free). Every step goes through the solver, so mates hold and limits stop the motion.
- **Mates**: Fastened, Revolute, Slider, Planar, Cylindrical, Pin slot, Ball, Parallel, Tangent, Width. Pick a mate,
  then click a connector on each of two instances: connectors are inferred under the pointer (face centres,
  hole and shaft axes, circle centres, edge midpoints, corners). Offset, rotation, flip, a quarter turn, limits.
  A mate's value can be typed or animated in its dialog. Nothing is stored until Done.
- **Explicit mate connectors** (Connector tool): a connector kept on a part with its own offset, turn and flip.
- **Named positions** (going to one moves the parts in the document, so it needs edit access), **exploded views**
  (a way of looking, kept under names: see above), undo and redo.
- **Interference** (exact overlap volumes between parts, boards and the parts inside sub-assemblies, drawn on the
  model, the clashing instances marked; clearance between two) and the **bill of materials** (parts with quantities
  and part numbers, under each sub-assembly the parts inside it, and under each board its electronic parts; CSV), as
  docked panels.
- **Move board part** (`tools/move-board-part.ts`, the dialog of
  [`../mechanical/boardmove/`](../mechanical/boardmove/README.md)): a part of a board that stands in the assembly is
  dragged, turned, flipped or lined up with another instance's hole, edge, face or corner, and the board changes.
- Two people can edit one assembly at once; an assembly open in one window follows a part studio or a board
  edited in another, live.

## For an AI assistant (`mcp/`)

The assembly's tools on the MCP endpoint are `cad_create_assembly`, `cad_get_assembly`, `cad_edit_assembly`,
`cad_search_models` and `cad_get_bom` (`mcp/tools.json`, `mcp/host.ts`); the mechanical domain's looking,
measuring, checking and exporting tools take an assembly too, through the scene `mcp/host.ts` registers (the
instances where the mates put them). They run headless in the server's tool host: `mcp/model.ts` plans a list of
edits into item changes with `document/edits.ts`, solves after each with `model/problem.ts` and the solver, and
writes the solved placements and mate values, as the editor's gestures do. Connectors are picked by description
on the instance where it stands (`{ instance, face: "top" }`, `{ instance, face: { hole: true, diameter: 3 } }`)
and stored as the names the editor stores (`{ instance, faces: [a, b] }` is the middle of two faces, which Width
needs). The mate types come from `generated/mates.ts` (the same files as the page's list, without the toolbar's).
Every feature of the editor is an edit and is read back: relations (`relation`), rigid groups (`group`), instance
patterns (`pattern`), Replicate (`replicate`, by the same code as the editor's, `model/replicate.ts`), named
positions (`position`), folders (`folder`), Replace (`replace`) and saved exploded views (`explode`); `rename`,
`suppress` and `delete` take any of them. `solveAssembly` hands the solver the relations, patterns and groups of the
document, as the editor does. A conflict names the mates it is with; a drive outside a mate's limits names the
limits. See "The MCP tools" in the mechanical CONTRACT.md for the rules, and `scripts/cad-mcp-e2e.mjs` for a
mechanism built with them. Flexible sub-assemblies, connectors, snap, mirror, display states, views, part properties and the rest of
"Structure, reuse and display" are edits too (`mcp/more.ts`). Not there yet: a saved exploded view in
`cad_render_view` (its `explode` is a number); model-file instances are listed but not built. A board instance is
built from the board, and a part of it is moved with `cad_move_board_part`.

## Structure, reuse and display

- **Flexible sub-assemblies** (`model/flexible.ts`). An instance of another assembly with `flexible: true` is solved
  with its parent: `buildProblem(…, extras)` with `extras.flexible` (a `FlexProvider`: the sub-assembly's document
  and the geometry of its instances, `flexChildOf`) opens it, so its parts are bodies (`<instance>/<id>`), its mates,
  relations, groups and patterns are the parent's, and what is fixed inside is welded to the instance's own
  placement. Where its parts stand is kept IN THE PARENT, per instance (`inner`, `innerValues`; `setInner` writes
  them from a solve); the sub-assembly's document is never written. A parent mate whose `ref.body` is
  `<id inside>/<piece>` is on that part. `flexibleLocal` gives a piece's place for drawing and analysis. Nested
  flexible sub-assemblies open the same way. In the editor (`ui/assembly.ts`) every opened part is a body of the solve:
  `innerWorld` says where a piece stands from the solve in progress, `scene.setPieceTransforms` draws it there (a drag
  included), `pickBody` makes a press on an inner part drag that part, and `settled` stores `inner` with the
  placements. `placed()` gives the pieces where they are drawn. `dissolveSubassembly` and `moveToSubassembly` restructure, keeping
  placements and re-pointing mates. Toolbar: **Flexible sub-assembly**, **Dissolve sub-assembly**.
- **Part-studio mate connectors** (`connectors/studio.ts`). A Mate connector feature whose origin is on a body is
  offered on every instance of that body (its owner); a mate end stores `ref: { kind: "connector", body, name:
  <feature id> }`; the frame is worked out from the feature's parameters and the tessellation (no kernel), through
  `Geometry.connector`. A part source's snapshot carries them (`snapshot.connectors`). An assembly's own connector
  may carry `between`, `primary`, `secondary` (origin between two entities; realign the axes).
- **Snap and click-to-place** (`model/snap.ts`): `findSnap`, `snapMate`, `snapPlacement`, `snapFrame`, `clickPlacement`.
- **Mirror** (`model/mirror.ts`): a copy placed by M · T · S, exact for a part that is its own mirror image about a
  plane of its own (`symmetryPlanes`), reported otherwise. No derived mirrored body is made. Toolbar: **Mirror**.
- **Patterns**: a linear pattern's second direction (`count2`, `spacing2`, `frames[seed].d2`), and `patternType:
  "feature"` (the places of a part studio's pattern feature, `featurePatternPlaces`, `featurePatternFrames`).
- **Parts list** (`services/partslist.ts`): `flattenedBom`, `structuredBom`, `balloons`, `rowOfInstance`,
  `partsListCsv`; a part's part number, description, vendor, revision, state and "exclude from BOM" are the part
  studio's (`partPropertiesOf`, `setPartProperties`, stored in its `parts` item's fields), so every assembly sees them.
  The panel has Structured / Flattened, a Rev column, and a click on a line selects its instances.
- **Display** (`document/display.ts`): `ViewState` (hidden, transparent, isolated) is one person's and is kept out of
  the document (`loadView` / `saveView`); `visibility` says how each instance is drawn. `display` items are named
  display states a person applies; `view` items are named views (camera, section). The document keeps `suppressed`.
- **Exploded views in steps** (`explodeSteps`, `explodedPlacements(…, upTo)`, `explodeLines`, `setExplodeSteps`) and
  **named positions as mate values** (`positionValues`, `setPositionValues`, `blendValues`, `sweepValues`).
- **The manipulator's arithmetic** (`model/triad.ts`): `triadOf`, `moveAlong`, `moveInPlane`, `turnAbout`,
  `moveToOrigin`, `alignAxis`, `rayOnPlane`, `dragInPlane`, `parseTyped`.
- **Limits wider than a turn**: a mate whose angle limits pass ±180° or span a turn counts its angle through whole
  turns from its stored value (`multiTurn`, `unwrapped`; a drag in progress passes `extras.windings`).
- **Mass properties** (`services/inertia.ts`): `massProperties` (volume, area, mass, centre, inertia tensor about the
  centre, principal moments and axes; boards' envelopes and sub-assemblies weigh too), `centreOfMassFrame`.
- **Versions**: `source.version` was never applied; the assistant's next edit removes the field and says so.
- **Configurations** (`panels/configurations.tsx`, on the part studio's tables): the assembly's own inputs, whose columns
  suppress an instance, choose its source's configuration or set a mate's number (`document/format.ts`
  `configuredDocument`). The one in view is a person's (`AssemblyEditor.setConfiguration`, kept in this browser):
  `viewed(doc)` is what is solved and drawn, `doc` what is stored. **Configuration…** in an instance's menu
  (`ui/forms.ts` `askInstanceConfiguration`) stores a choice on that instance. The assistant's edits solve the default
  configuration; its reads, checks, exports and pictures take `configuration`.
- **Edit in context** (`document/context.ts`, `editInContext`; the feature is `../mechanical/features/assembly-context.ts`):
  the other parts' placements in the edited part's space, handed to its part studio
  (`../mechanical/document/in-context.ts`). Each item has its part studio's place in history (`seq`): where following a
  part live would lead back to the one being built, it is read as it was then, so two parts can be shaped round each
  other. A second copy of the same part (`self`) comes from the features above. Boards and model files are not shown.

Tests: `static/tests/assembly-structure.test.js` (all of the above, on real geometry, with numbers).

## For tools and panels (interference, bill of materials, …)

A tool is a file under `tools/` (`defineAssemblyTool`, `core/tool.ts`); its `run(assembly)` gets the
`AssemblyEditor`. There is no panel registry: a tool opens a panel with `assembly.showPanel(...)`.
`tools/interference.ts` and `tools/bom.ts` are the examples: `services/interference-sources.ts` is all they
need of the editor (no session, no worker of their own).

```ts
assembly.placed(): PlacedInstance[]
  // every instance that is not suppressed, as it stands on screen (solved; not exploded):
  //   item       the InstanceItem (id, name, source, fixed, hidden, group)
  //   transform  12 numbers, rows of a 3 × 4 matrix: the instance in assembly space
  //   status     "ready" | "loading" | "error"   (wait for "ready": subscribe and look again)
  //   pieces     [{ id, name, mesh: BodyMesh, transform }]   transform: the PIECE in assembly space
  // A part instance has one piece (the body); a sub-assembly instance has one per part inside it, its id
  // `<instance inside>/<piece>`: `handle.doc()` and `handle.child(kind, docId)` of the sub-assembly's handle lead
  // to the part studio that holds it (services/interference-sources.ts does, for the check and the table).
  // `mesh` is the mechanical domain's BodyMesh (positions, normals, indices, named faces/edges/vertices,
  // bbox in the mesh's own space).  The same mesh object is shared by every instance of the same part:
  // key work on it (a BVH, a volume) by the object, e.g. in a WeakMap.

assembly.getState()                 // instances, mates, groups, selection, instanceInfo[id].dof, mateInfo[id], dof, …
assembly.subscribe(fn)              // called after every change of state (document, sources, selection)
assembly.transformOf(instanceId)    // one solved placement

assembly.sources.handle(kind, docId)   // the open source document of an instance (kind = item.source.kind):
  .snapshot()                          //   { status, pieces, version }
  .kernel?.()                          //   the KernelClient whose worker holds that source's B-rep, or null
  .ensureKernel?.()                    //   the same, built first when no worker holds it: what an analysis tool awaits
  .doc?.()                             //   a part studio's ItemDoc (its materials, its names)
  .features?.()                        //   { features, rollback }: the source as worker input
  .board?.()                           //   a board source: its reader, and its changes as they arrive
// B-rep.  Each part studio has its own worker (one model per worker), so `kernel().call("mass-properties",
// { body: piece.id })` answers about ONE studio's bodies (piece.id is the body id for a part instance).
// A worker exists only while that studio was built in this session: after a reload the meshes come from the
// cache and kernel() is null until the studio changes; `await ensureKernel()` builds it in the pool when you
// need the B-rep.  A question that needs bodies of two sources in one kernel (exact interference) reads each
// source's bodies as BRep text ("body-brep") and sends them to one of those workers; mesh-level work needs none
// of this.

assembly.scene.setMarked(instanceIds)  // tint instances as a problem (clear with [])
assembly.select(ids)                   // select instances, mates, …
assembly.showPanel({ id, title, side: "right" | "left" | "bottom", render: (assembly) => <ReactNode> })   // "bottom": under the viewport, for a table
assembly.closePanel(id)
assembly.ask({ title, fields: [{ key, label, kind: "number" | "text", value, unit? }], accept(values) })
assembly.commit(changes)               // item changes (document/edits.ts builds them); undoable, shared
assembly.host                          // DocumentHostContext: project, docs, toast(), openDoc()
```

In a panel, read state with `useAssembly(assembly, (s) => s.instances)` (`ui/parts.tsx`).
`window.JunctionAssembly` is the open editor, for tests and the console.

## The document (more)

`document/extras.ts` adds, all optional and kept by a reader that does not know them: `relation` items
(`relationType`, `a` / `b`: `{ mate, key }`, `params`), `rigid` items (`instances`, `places` relative to the first),
`pattern` items (`patternType`, `seeds`, `count`, `spacing` or `angle`, `frames`: the direction or axis in each
seed's own space) whose copies are ordinary instances carrying `pattern`, `seed`, `index`, and `explode` items
(`offsets` by instance). A mate end may carry `ref2` (Width). `buildProblem(…, extras)` takes them: pattern copies
and rigid groups become welds the solver makes for itself (never mates a person sees), relations become
`SolverRelation`s. A relation ties the CHANGE of two values from where the bodies stand when a solve begins, so
angles may go round any number of times; a value typed far away is reached in steps (`solveProblem`).

## Motion studies

A `motion` item (`document/motion.ts`) is a study kept under a name: `duration` in seconds, `repeat` ("loop", "back"
or absent) and `tracks`, a map by id. A track is `{ kind, order, keys, …what it moves }`; `keys` is a map by id of
`{ t, value, ease? }`, `ease` saying how the value gets there from the key before (steady when absent). Maps, so two
people who add keys to one track both keep theirs. What a track moves is named by keys every kind shares (`mate` +
`key`, `explode`, `instances`), so a delete, Dissolve and Move to sub-assembly follow the ids without knowing the
kinds (`followInMotions`). A study moves nothing in the document.

One KIND of track is one file under `tracks/` with a default export (`core/track.ts` `TrackDefinition`): what it can
offer to move, how a value reads and is typed, `blend` between two values, and `at`, which writes the value into the
FRAME, what the assembly is to look like at that moment: mate values held, an exploded view and how far it is
apart, instances displaced and faded for show, the camera. The timeline, the player, the film and the assistant's
edits know only this contract.

`model/motion.ts` plays one: `frameAt` is the tracks at a moment, `MotionRun` the parts. Where the parts are depends
on how they got there (a gear twice round, a linkage that closes two ways), so a run goes through the study from its
start in steps of at most 10° or a tenth of the assembly's size, and a moment is solved from the step before it: the
same however it is reached, in the editor and in the assistant's host. A value the other mates stop goes as far as it
can, says what is in its way (`stopped`), stays there while the others go on, and moves again when it may.

## The document

`document/format.ts` has the instance and mate items. `document/edits.ts` adds, all optional and all ignored by
a reader that does not know them:

- `group` items and an instance's `group` key (a folder in the list);
- `connector` items (an explicit mate connector owned by an instance: `ref`, `flip`, `offset`, `rotation`) and a
  mate end's `connector` key naming one;
- `position` items (`transforms` by instance id).

A mate's `params` may carry, whatever its type: `offset` (mm along the connector's axis; also `offsetX/Y/Z`),
`rotation` (degrees about it), `reorient` (quarter turns of the second connector), `limits` with
`<value>Min` / `<value>Max` (`angle`, `distance`). `solver/frames.ts` applies them; a mate file does not.

**The document stores solved placements.** After a drag, a mate or a change of a part upstream, an editor
writes the instances' new transforms (the last case without an undo step). A viewer's window solves for itself
and shows the same thing.

## Mates and the solver

A mate file gives `solve: { residuals(a, b, params, reach, out), values?, rigid?, check? }`
(`solver/types.ts`). `mates/revolute.ts` is the example: eight lines of residuals from `_residuals.ts`.
The solver (`solver/solver.ts`, the header says how): welds Fastened parts into rigid groups, splits what is
left into independent components, and solves each by Levenberg–Marquardt on a skyline matrix ordered along
the mates. It reports each mate's residual and values, the freedoms each instance has left (the null space),
and, when the mates cannot all hold, which ones conflict (the later ones: they are added in order) and which of
the mates before it each one is against (`MateReport.against`: the fewest that explain it; `model/problem.ts`
puts their names in the message). Two fixed instances, and a mate that cannot hold even alone, say that instead.
A new mate (`seed`) first puts its second instance where that one mate wants it: turned only, where it stands,
when that is all the mate asks (Parallel), carried onto the other connector otherwise.

Measured in node on a loaded machine (`assembly-solver.test.js` prints them): a drag step of 100 separately
hinged lids about 2 ms; of one chain of 300 hinges about 40 ms; a full solve with freedoms of 100 hinges 6 ms.
The solver runs on the page's thread; it has not needed a worker.

## Sources

`source: { kind, docId, … }` on an instance; a kind is a `SourceProvider` (`sources/types.ts`) listed in
`sources/manager.ts`. A provider opens a source document and offers **pieces**: a mesh with stable names, an id
(what a mate's `ref.body` names) and a place.

- `part`: a body of a part studio. The handle joins the studio's session, so every edit arrives; it builds in
  a pooled worker (`kernels.ts`, three kept), or not at all when the cache has this content (`cache.ts`).
- `assembly`: another assembly, rigid. Its own stored placements are used; piece ids are
  `<its instance id>/<piece id>`. An assembly that contains itself is refused.
- `board`: a board of the project. The handle reads the board live (the mechanical domain's `BoardFeed`) and
  builds it in a pooled worker by the same code as a Board feature in a part studio: pieces `board:board` (the
  laminate) and `board:parts` (the parts' envelopes), with the names of
  [`../mechanical/board/README.md`](../mechanical/board/README.md) and `board` as the feature id:
  `board:front`, `board:back`, `board:edge:<uuid>`, `board:hole:H1`, `board:part:J1:top`. They do not change
  when the board is edited. The pieces are **ghosts** (`SourcePiece.ghost`): `viewport/boards.ts` draws the board
  as it looks at the instance's placement, a moved footprint at a time, and the solids are there for the
  pointer, the connectors and the interference check. The geometry is in the sheet's own coordinates (x right,
  y up, z from the back face), so Insert places a new board with its middle at the assembly's origin.
- A part studio that holds a Board feature is built with its board, so "Board 1" and "Board 1 parts" are
  offered among its parts, already where the studio puts them.

## The enclosure from Onshape (`mcp/onshape-enclosure.ts`)

A board can be linked to a Part Studio in Onshape (`server/src/onshape.rs`). What somebody models around
it there comes back with one click: `bringEnclosure(req, project, link, tab?, type?)`, called by `mcad_exchange
{action: "onshape", do: "enclosure"}` and, through the server, by the Onshape link's window.

- **The first time** it makes `models/Enclosure (Onshape).step`, the part studio `Enclosure/Enclosure (Onshape).jpart`
  (Board, Import, Board fit) and, when no assembly of the project has this board yet, `Enclosure/<board> with
  enclosure.jasm` with both. With several boards in the project each has its own, named after it.
- **After that** the part studio is brought up to date: a new STEP file under the same Import feature. Its `names`
  keep the bodies and faces that are still there under the names they had (`mechanical/kernel/ops/exchange-match.ts`), so
  features, mates and derived parts built on them go on working. What does not is in `lost`, a sentence each. New parts
  are added to the assembly this made; other assemblies are only looked at. Four older files are kept.
- **Where it stands.** Everything is in the frame the link uses: x right, y up, the board's underside at z = 0, the
  link's `origin` (a point of the board's sheet) at 0, 0. The server says where the board is in the exported tab (12
  numbers) and which bodies are the board's own; `mechanical/mcp/import-version.ts placedFile` moves the file back by
  the first and leaves out the second. A file that needs neither is stored as Onshape wrote it. Files in metres,
  millimetres or inches come out the same.
- **How it is found again**: an item `onshape-enclosure` in the part studio names the link, the board, the Import feature
  and the tab, so the documents can be renamed and moved. Nothing without that item is ever changed.
- Undo: the first time, the new documents go to the trash; after that the edits are taken back.

Tests: `static/tests/cad-exchange-match.test.js` (what keeps its name), `static/tests/cad-import-version.test.js` (units,
several parts, an assembly, the board left out) and `scripts/onshape-enclosure-e2e.mjs` (a real server, the real kernel
and a stand-in for Onshape; it draws pictures).

## Limits

- **STEP files** (`kind: "file"`) have no provider (import the file into a part studio and instance that).
- **Supplier models** show an outline (drawn parts) or the supplier's photo before they are placed, not a 3D
  preview: the model is fetched on the click. A drawn part has no thread. Without McMaster's API a McMaster-Carr
  model is not fetched: the person downloads the STEP file from McMaster's page and drops it on the row. A
  supplier's STEP file comes in as one body, in the supplier's own frame.
- **A board** inserted before it has been read lands with the sheet's origin, not its middle, at the origin.
  Its part envelopes come from the footprints (courtyards), refined by the 3D models as they load.
- **Interference** checks the parts inside a sub-assembly against everything else, not against each other (it is
  one rigid instance); clearance is between two parts or boards.
- **The bill of materials** lists what is inside a sub-assembly under its row; it is not sortable and has no
  columns to choose. Standard hardware has its designation as part number; other parts have none to give.
- **Connectors come from the tessellation**, not the B-rep: planes, cylinders, circles, lines and points are
  recognised; a cone, a sphere or a spline face gives its middle and average normal. Tangent works for a plane
  with a cylinder and for two cylinders only.
- **Angles are in (−180°, 180°]** unless a mate's limits are wider than a turn. A relation keeps no phase of its own:
  it holds from where the parts were put, so mesh the teeth, then add it.
- **Copy in a row** makes plain instances; a pattern's copies follow their seed as one rigid thing with it. A
  pattern has one direction (no second direction, no skipped instances); a copy cannot seed another pattern.
- **Mirror** places a copy; a part with a hand (no mirror plane of its own) is placed the same hand and reported: no
  mirrored body is derived. The copies do not follow their originals.
- **Replicate** matches round edges and cylindrical faces of the same size on the same part, by one mate: when
  the instance has several that could be replicated the person chooses (Replicate in that mate's menu; `mate` for
  the assistant). The copies are plain instances with plain mates.
- **A saved exploded view** made in the editor is one offset per instance; steps and lines are in the document and
  the assistant's edits, not on screen yet.
- **Section view** is not capped; it cuts the parts and the boards (their materials carry the plane), not what is
  drawn over them: the manipulator, the marks and the clash volumes stay whole. **Mass properties** does not weigh
  boards or sub-assemblies and gives no inertia;
  **Measure** is between connectors, not the least distance between two faces (Interference has clearance).
- **Mate limits**: Ball has none (no cone angle); Parallel and Tangent take no offset.
- **The tree** has no Origin row and no drag of an instance into another assembly; a sub-assembly opens to show its
  parts' names only.
- **Flexible sub-assemblies in the editor**: the solver, the document and the assistant have them; the editor does
  not pass the provider or draw the inner places yet (see "Structure, reuse and display"). Interference and the
  bill of materials read a flexible instance's parts where its own document has them. Move to new sub-assembly is
  the assistant's only (it makes a document).
- **Freedoms are not counted** for a single connected group of more than 80 moving instances (it still solves).
- **Replace** keeps the mates' names; a mate whose geometry the new part lacks says so and must be re-picked.
- **Versions**: every instance follows its source live; a stored `source.version` is removed by the next edit.
- **Presence** (who is dragging what) is not drawn. Two people dragging the same instance: the last drop wins.
- **Each part studio in use costs a worker** while it is being built or was built this session (three kept);
  a project with dozens of studios edited at once has not been profiled.
- The solver's result for under-held assemblies is "the nearest placement": after a part changes upstream, mate
  values are kept where possible (a lid open 45° stays at 45°), but a free part is otherwise left where it was.
