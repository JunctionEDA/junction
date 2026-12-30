// Node test for the document tabs' pure parts (web/platform/doctabs/api.ts, elements.ts) and the domain registry's
// document kinds (web/domains/registry.ts): which elements get a tab and in what order, new names, renames.
// The project shell's own model (several PCBs, folders, tab order) is in project-shell.test.js.
// Run: node server/static/tests/doctabs.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./cad-load");
const A = load("platform/doctabs/api.ts");
const R = load("domains/registry.ts");

const docs = [
  { docId: "pro", path: "amp.kicad_pro", docType: "kicad_pro" },
  { docId: "asm", path: "Product.jasm", docType: "assembly" },
  { docId: "p10", path: "Part Studio 10.jpart", docType: "part_studio" },
  { docId: "p2", path: "Part Studio 2.jpart", docType: "part_studio" },
  { docId: "sub", path: "power.kicad_sch", docType: "kicad_sch" },
  { docId: "root", path: "amp.kicad_sch", docType: "kicad_sch" },
  { docId: "pcb", path: "amp.kicad_pcb", docType: "kicad_pcb" },
  { docId: "fp", path: "lib.pretty/R.kicad_mod", docType: "footprint" },
  { docId: "step", path: "case.step", docType: "model3d" },
];

test("tabs: one per element (a PCB with its schematic and board inside it, then part studios and assemblies by name); libraries and models have none", () => {
  const E = load("platform/doctabs/elements.ts");
  const tabs = E.elementsOf(docs, "Amplifier");
  assert.deepEqual(tabs.map((t) => `${t.title}:${t.name}=${t.key}`), ["PCB:amp=pro", "Part Studio:Part Studio 2=p2", "Part Studio:Part Studio 10=p10", "Assembly:Product=asm"]);
  // the PCB's views: its root sheet (the sheets under it), its board
  assert.equal(tabs[0].pcb.schematic.docId, "root");
  assert.deepEqual(tabs[0].pcb.sheets.map((d) => d.docId), ["root", "sub"]);
  assert.deepEqual(tabs[0].pcb.boards.map((d) => d.docId), ["pcb"]);
  // two boards in one KiCad project: the one named like the project first, both views of the one PCB tab
  const two = E.elementsOf([...docs, { docId: "pcb2", path: "panel.kicad_pcb", docType: "kicad_pcb" }], "Amplifier");
  assert.deepEqual(two.filter((t) => t.pcb).map((t) => t.pcb.boards.map((d) => d.path)), [["amp.kicad_pcb", "panel.kicad_pcb"]]);
  // a drawing of a part studio has its own tab; a board's drawing does not (it is in the PCB's Drawing Editor)
  const drawn = E.elementsOf([...docs, { docId: "dw", path: "drawings/Part Studio 2.jmdw", docType: "model_drawing" }, { docId: "bd", path: "drawings/amp.jdrw", docType: "drawing" }], "Amplifier");
  assert.deepEqual(drawn.map((t) => `${t.title}:${t.name}=${t.key}`), ["PCB:amp=pro", "Part Studio:Part Studio 2=p2", "Part Studio:Part Studio 10=p10", "Assembly:Product=asm", "Drawing:Part Studio 2=dw"]);
});

test("the registry says which kinds can be created, which bundle opens them and what a new one holds", () => {
  const part = R.documentKind("part_studio"), asm = R.documentKind("assembly");
  assert.equal(part.ext, ".jpart"); assert.equal(part.bundle, "/static/dist/mechanical.js");
  assert.equal(asm.ext, ".jasm"); assert.equal(asm.bundle, "/static/dist/assembly.js");
  assert.equal(R.documentKind("kicad_pcb").bundle, undefined, "the shell draws KiCad's documents itself");
  assert.equal(R.documentKind("footprint"), undefined);
  assert.deepEqual(R.DOCUMENT_KINDS.filter((k) => k.newName).map((k) => k.docType), ["system", "harness", "part_studio", "assembly", "model_drawing"]);
  // a drawing of a part studio or an assembly: its own kind of document, opened by the assembly bundle and made from
  // the model it shows; the board's drawings (.jdrw) stay inside the PCB's Drawing Editor and get no tab
  const mdw = R.documentKind("model_drawing");
  assert.equal(mdw.ext, ".jmdw"); assert.equal(mdw.title, "Drawing"); assert.equal(mdw.bundle, "/static/dist/assembly.js");
  assert.ok(R.isCadDocType("model_drawing")); assert.deepEqual(mdw.fromDoc.docTypes, ["part_studio", "assembly"]);
  const board = R.documentKind("drawing"); assert.ok(!board || !board.bundle, "a board's drawing is opened by the PCB's Drawing Editor, not in a tab");
  assert.equal(R.domainForFile("drawings/Lid.jmdw").id, "assembly");
  const sys = R.documentKind("system"), har = R.documentKind("harness");
  assert.equal(sys.ext, ".jsys"); assert.equal(har.ext, ".jhar"); assert.equal(sys.bundle, "/static/dist/system.js"); assert.equal(har.bundle, "/static/dist/system.js");
  assert.ok(!R.isCadDocType("system") && !R.isCadDocType("harness"), "systems and harnesses are electronics: offered with CAD off too");
  for (const k of [part, asm, sys, har]) { const doc = JSON.parse(k.newText); assert.equal(typeof doc.junction, "string"); assert.ok(Array.isArray(doc.items)); }
  assert.equal(R.domainForFile("Enclosure.jpart").id, "mechanical");
  assert.equal(R.domainForFile("Product.jasm").id, "assembly");
  assert.deepEqual(R.DOMAINS.filter((d) => d.status !== "planned").map((d) => d.id), ["pcb", "mechanical", "assembly"]);
});

test("a new document takes the first free name, whatever the letter case of the ones there", () => {
  const part = R.documentKind("part_studio");
  assert.equal(A.freeName(part, []), "Part Studio 1.jpart");
  assert.equal(A.freeName(part, [{ path: "part studio 1.JPART" }, { path: "cad/Part Studio 2.jpart" }]), "Part Studio 3.jpart");
});

test("renaming keeps the folder and the extension and refuses names a file cannot have", () => {
  const doc = { docId: "p2", path: "cad/Part Studio 2.jpart" };
  assert.deepEqual(A.renamedPath(doc, "  Enclosure   lid ", docs), { path: "cad/Enclosure lid.jpart" });
  assert.deepEqual(A.renamedPath(doc, "Part Studio 2", docs), { path: "cad/Part Studio 2.jpart" });
  assert.match(A.renamedPath(doc, "", docs).error, /needs a name/);
  assert.match(A.renamedPath(doc, "a/b", docs).error, /cannot contain/);
  assert.match(A.renamedPath(doc, ".hidden", docs).error, /dot/);
  assert.match(A.renamedPath({ path: "Part Studio 2.jpart" }, "part studio 10", docs).error, /already has/);
  assert.equal(A.stemOf("cad/Enclosure lid.jpart"), "Enclosure lid");
});

test("deleting goes to the project's trash: any kind of document or a folder, and a removal is named by what went", () => {
  // the tab bar and the Home tab ask for every kind (any) and do not stop at documents that name what goes (force)
  assert.deepEqual(JSON.parse(A.trashRequest({ paths: ["cad/Lid.jpart"] }).body), { paths: ["cad/Lid.jpart"], any: true, force: true });
  assert.deepEqual(JSON.parse(A.trashRequest({ folder: "Main" }).body), { folder: "Main", any: true, force: true });
  assert.equal(A.trashRequest({ folder: "Main" }).method, "POST");
  const batch = (...paths) => ({ documents: paths.map((path) => ({ path })) });
  assert.equal(A.trashLabel(batch("cad/Lid.jpart")), "cad/Lid.jpart");
  assert.equal(A.trashLabel(batch("Main/Main.kicad_pro", "Main/Main.kicad_pcb", "Main/lib/R.kicad_mod")), "Main (3 files)");
  assert.equal(A.trashLabel(batch("a/b/x.md", "a/b/c/y.md")), "a/b (2 files)");
  assert.equal(A.trashLabel(batch("x.md", "notes/y.md")), "2 files");
  assert.equal(A.trashLabel(batch()), "Nothing");
});

test("board relations: a part studio that shows a board, and an assembly that instances it, are tabs of that board's PCB", () => {
  const BL = load("platform/doctabs/boardlinks.ts");
  const E = load("platform/doctabs/elements.ts");
  const Act = load("platform/doctabs/actions.ts");
  // what a document names: the Board feature's board, a board-link item's board, an assembly's instances
  const studio = Act.partStudioWithBoardText("pcb", "f1");
  assert.deepEqual(BL.usesOf(studio), { boards: ["pcb"], docs: [] });
  assert.equal(JSON.parse(studio).items[0].featureType, "board-reference");
  const linked = '{"junction":"part-studio","version":1,"items":[{"id":"L","type":"board-link","board":"pcb2"},{"id":"studio","type":"studio","units":"mm","rollback":null}]}';
  assert.deepEqual(BL.usesOf(linked).boards, ["pcb2"]);
  const asm = '{"junction":"assembly","version":1,"items":[{"id":"assembly","type":"assembly","units":"mm"},{"id":"i1","type":"instance","source":{"kind":"part","docId":"p2","body":"b"}},{"id":"i2","type":"instance","source":{"kind":"board","docId":"pcb"}}]}';
  assert.deepEqual(BL.usesOf(asm), { boards: ["pcb"], docs: ["p2"] });
  // edits on top of the stored text count (a Board feature added in the browser)
  const empty = '{"junction":"part-studio","version":1,"items":[{"id":"studio","type":"studio","units":"mm","rollback":null}]}';
  assert.deepEqual(BL.usesOf(empty, [{ id: "f", kind: "ADDED", typeName: "feature", item: { id: "f", type: "feature", featureType: "board-reference", params: { board: "pcb" } } }]).boards, ["pcb"]);
  assert.deepEqual(BL.usesOf("not json"), { boards: [], docs: [] });

  const els = E.elementsOf(docs, "Amplifier");
  const uses = new Map([["p2", { boards: ["pcb"], docs: [] }], ["asm", { boards: [], docs: ["p2"] }], ["p10", { boards: [], docs: [] }]]);
  const { owners, groups } = BL.relationsOf(els, uses);
  // Part Studio 2 uses the board itself, the assembly through it; Part Studio 10 uses no board and keeps its own tab
  assert.deepEqual(Array.from(owners.entries()), [["p2", "pro"], ["asm", "pro"]]);
  assert.deepEqual(groups.get("pro").map((e) => e.name), ["Part Studio 2", "Product"]);
  assert.equal(owners.has("p10"), false);
  assert.equal(BL.usesText("asm", els, uses), "uses amp");
  assert.equal(BL.usesText("p10", els, uses), "");
  // a cycle of instances ends
  assert.deepEqual(BL.boardsUsedBy("a", new Map([["a", { boards: [], docs: ["b"] }], ["b", { boards: ["x"], docs: ["a"] }]])), ["x"]);
});

test("the attention mark: a board that changed after the part studio last rebuilt with it", () => {
  const BL = load("platform/doctabs/boardlinks.ts");
  const at = new Map([["pcb", "2026-12-26T10:05:00Z"], ["pcb2", "2026-12-26T09:00:00Z"]]);
  assert.deepEqual(BL.staleBoards("s", ["pcb", "pcb2"], at, { pcb: "2026-12-26T10:00:00Z", pcb2: "2026-12-26T09:00:00Z" }), ["pcb"]);
  // nothing known about a board (this browser never saw the studio rebuild with it): no mark
  assert.deepEqual(BL.staleBoards("s", ["pcb"], at, {}), []);
});

test("cross-probe names: the part a face, an edge or a hole wall of a Board feature is on", () => {
  const P = load("platform/doctabs/cadprobe.ts");
  assert.deepEqual(P.partOfName("f1:part:J1:top"), { feature: "f1", ref: "J1" });
  assert.deepEqual(P.partOfName("f1:hole:J3:2"), { feature: "f1", ref: "J3" });
  assert.deepEqual(P.partOfName("edge(f1:part:R?~1a2b3c4d:x+|f1:part:R?~1a2b3c4d:top)"), { feature: "f1", ref: "R?" });
  assert.equal(P.partOfName("f1:front"), null);
  assert.equal(P.partOfName("55e5:side:l1"), null);
});

test("copy to another project: what a row stands for, which projects it can go to, and what goes in words", () => {
  const T = load("platform/doctabs/transfer.ts"), E = load("platform/doctabs/elements.ts");
  const els = E.elementsOf(docs, "Amplifier");
  assert.deepEqual(T.elementSubject(els[0]), { name: "amp", documents: ["pro"], folders: [] }, "a PCB is named by its project file");
  assert.deepEqual(T.fileSubject(docs[8]), { name: "case.step", documents: ["step"], folders: [] });
  assert.equal(T.fileSubject(docs[4]), null, "a sheet goes only with its PCB");
  assert.equal(T.folderSubject("Empty", docs), null);
  assert.deepEqual(T.folderSubject("lib.pretty", docs), { name: "lib.pretty", documents: [], folders: ["lib.pretty"] });
  const ps = [{ projectId: "a", name: "Here", role: "editor", updatedAt: "9" }, { projectId: "b", name: "Old", role: "editor", updatedAt: "1" }, { projectId: "c", name: "New", role: "owner", updatedAt: "2" }, { projectId: "d", name: "Seen", role: "viewer", updatedAt: "3" }];
  assert.deepEqual(T.targets(ps, "a", "").map((p) => p.projectId), ["c", "b"]);
  assert.deepEqual(T.targets(ps, "a", "OL").map((p) => p.projectId), ["b"]);
  const answer = { to: { project: "b", name: "Old", folder: "" }, warnings: [], documents: [
    { from: "Case.jasm", path: "Case 2.jasm", docType: "assembly", action: "move", docId: "x" },
    { from: "Lid.jpart", path: "Lid.jpart", docType: "part_studio", action: "copy", usedBy: "Case.jasm" },
    { from: "M3.step", path: "M3.step", docType: "model3d", action: "reuse", usedBy: "Lid.jpart" },
    { from: "Main/Main.kicad_pro", path: "Main/Main.kicad_pro", docType: "kicad_pro", action: "move", pcb: "Main", usedBy: "Case.jasm" },
    { from: "Main/Main.kicad_sch", path: "Main/Main.kicad_sch", docType: "kicad_sch", action: "move", pcb: "Main" }] };
  assert.deepEqual(T.planLines(answer, true).map((l) => `${l.name}: ${l.note}`), ["Case: as Case 2", "Lid: used by Case, copied, it is still used here", "M3.step: used by Lid, already there", "Main: PCB, 2 files, used by Case"]);
  assert.equal(T.opensAt(answer), "x");
  assert.equal(T.doneText(answer, "Case", true, "Old"), "Moved Case and 2 files it needs to Old");
});

test("a refused request says the server's own words", () => {
  const e = A.apiError(409, "Conflict", '{"error":"in_use","message":"Nothing was moved."}');
  assert.deepEqual([e.message, e.code, e.status], ["Nothing was moved.", "in_use", 409]);
  assert.equal(A.apiError(502, "Bad Gateway", "<html>").message, "502 Bad Gateway");
  assert.equal(A.apiError(400, "Bad Request", "too big").message, "too big");
});
