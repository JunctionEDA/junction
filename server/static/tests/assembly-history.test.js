// Node test for the assembly's side of the platform's history features: the item-level diff of two versions of an
// assembly (web/domains/assembly/compare/diff.ts) with its text summary, the solids of the Compare picture, the
// project's state at a point of a document's history (mechanical history/state.ts), a board read as it was through
// the stand-in socket (history/frozen-board.ts), an earlier version's geometry (assembly history/past-sources.ts,
// on the real kernel) and the thumbnail the software renderer draws of a small assembly (thumbnail-host.ts).
// Run: node server/static/tests/assembly-history.test.js   (THUMB_OUT=<file.png> keeps the thumbnail)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load, server } = require("./cad-load");

const D = load("domains/assembly/compare/diff.ts");
const I = load("shared/itemdoc/itemdoc.ts");
const F = load("domains/assembly/document/format.ts");
const M = load("domains/assembly/generated/mates.ts");
const S = load("domains/mechanical/history/state.ts");
const Z = load("domains/mechanical/history/frozen-board.ts");
const T = load("domains/assembly/thumbnail.ts");
const TH = load("domains/assembly/thumbnail-host.ts");
const P = load("domains/assembly/history/past-sources.ts");
const K = load("domains/mechanical/kernel/index.ts");

const at = (x, y, z) => [1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, z];
const inst = (id, name, order, transform, o = {}) => ({ id, type: "instance", name, order, source: { kind: "part", docId: "studio-1", body: "box" }, transform, ...o });
const mate = (id, name, order, a, b, o = {}) => ({ id, type: "mate", mateType: "revolute", name, order, a: { instance: a, ref: { kind: "face", body: "box", name: "box:end:ra" } }, b: { instance: b, ref: { kind: "face", body: "box", name: "box:start:ra" } }, params: { offset: 0, limits: false }, values: { angle: 0 }, ...o });
const asm = (items) => I.newItemDoc("assembly", [{ id: "assembly", type: "assembly", units: "mm" }, ...items]);
const base = () => asm([inst("i1", "Box", "F", at(0, 0, 0), { fixed: true }), inst("i2", "Lid", "V", at(0, 0, 40)), inst("i3", "Screw", "k", at(10, 10, 45)), mate("m1", "Hinge", "F", "i1", "i2")]);
const edit = (doc, changes) => { const d = I.parseItemDoc(I.serializeItemDoc(doc)); I.applyChanges(d, changes); return d; };
const modified = (id, ...props) => ({ id, kind: "MODIFIED", props });

test("two assemblies that read the same have no changes", () => {
  const d = D.diffAssemblies(base(), base(), M.MATES);
  assert.deepEqual(d.changes, []);
  assert.equal(D.summaryText(d), "Nothing differs between the two versions.");
});

test("instances added, removed and moved; mates added, removed and changed, with their values", () => {
  const a = base();
  const turned = [0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 40];   // a quarter turn about Z
  const b = edit(a, [
    { id: "i4", kind: "ADDED", item: inst("i4", "Bracket", "r", at(50, 0, 0)) },
    { id: "i3", kind: "REMOVED" },
    modified("i2", { path: ["transform"], value: turned }, { path: ["name"], value: "Cover" }),
    modified("i1", { path: ["transform"], value: at(3, 4, 0) }),
    modified("m1", { path: ["params", "offset"], value: 2.5 }, { path: ["values", "angle"], value: 90 }, { path: ["suppressed"], value: true }),
    { id: "m2", kind: "ADDED", item: mate("m2", "Bracket joint", "V", "i1", "i4", { mateType: "fastened" }) },
  ]);
  const d = D.diffAssemblies(a, b, M.MATES, (id) => (id === "studio-1" ? "parts/Enclosure.jpart" : undefined));
  assert.deepEqual(d.counts, { added: 2, removed: 1, modified: 3 });
  const by = (key) => d.changes.find((c) => c.key === key);
  assert.equal(by("added:i4").kind, "instance"); assert.match(by("added:i4").detail, /a part of Enclosure, at \(50, 0, 0\)/);
  assert.equal(by("removed:i3").label, "Screw");
  const box = by("modified:i1");
  assert.deepEqual(box.moved, { distance: 5, angle: 0 });
  assert.equal(box.detail, "Instance: moved 5 mm");
  assert.deepEqual(box.props, [{ name: "Place", before: "at (0, 0, 0)", after: "at (3, 4, 0): moved 5 mm" }]);
  const lid = by("modified:i2");
  assert.equal(lid.label, "Cover"); assert.ok(Math.abs(lid.moved.angle - 90) < 1e-6); assert.equal(lid.moved.distance, 0);
  assert.deepEqual(lid.props.map((p) => p.name).sort(), ["Name", "Place"]);
  const hinge = by("modified:m1");
  assert.equal(hinge.kind, "mate"); assert.deepEqual(hinge.instances, ["i1", "i2"]);
  const row = (n) => hinge.props.find((p) => p.name === n);
  assert.deepEqual(row("Offset"), { name: "Offset", before: "0 mm", after: "2.5 mm" });
  assert.deepEqual(row("Angle (where it stands)"), { name: "Angle (where it stands)", before: "0°", after: "90°" });
  assert.deepEqual(row("Suppressed"), { name: "Suppressed", before: "no", after: "yes" });
  assert.equal(by("added:m2").detail, "Fastened mate: Box to Bracket");
  // the picture: each instance by its own change, an instance a changed mate is on is marked changed
  const marks = D.instanceMarks(d);
  assert.deepEqual([marks.get("i1"), marks.get("i2"), marks.get("i3"), marks.get("i4")], ["modified", "modified", "removed", "added"]);
  // the text an assistant reads
  const text = D.summaryText(d);
  assert.match(text, /^6 changes: 2 added, 1 removed, 3 modified\./);
  assert.match(text, /modified mate "Hinge": Revolute mate: /);
  assert.match(text, / {2}Offset: 0 mm → 2\.5 mm/);
  assert.match(text, /removed instance "Screw"/);
  assert.match(D.summaryText(d, { limit: 2 }), /… and 4 more\.$/);
  // the other way round the additions are removals
  assert.deepEqual(D.diffAssemblies(b, a, M.MATES).counts, { added: 1, removed: 2, modified: 3 });
});

test("the solver's noise is not a change; a reorder is a change of position; an insertion above is not", () => {
  const a = base();
  const noise = edit(a, [modified("i2", { path: ["transform"], value: at(0, 0, 40 + 1e-9) }), modified("m1", { path: ["values", "angle"], value: 1e-7 })]);
  assert.deepEqual(D.diffAssemblies(a, noise, M.MATES).changes, []);
  const inserted = edit(a, [{ id: "i0", kind: "ADDED", item: inst("i0", "Foot", "5", at(0, 0, -5)) }]);
  assert.deepEqual(D.diffAssemblies(a, inserted, M.MATES).changes.map((c) => c.key), ["added:i0"]);
  const moved = edit(a, [modified("i1", { path: ["order"], value: "z" })]);
  const c = D.diffAssemblies(a, moved, M.MATES).changes;
  assert.equal(c.length, 1); assert.deepEqual(c[0].props, [{ name: "Position in the list", before: "1", after: "3" }]);
});

test("structure: folders, patterns, relations, groups, named positions and the assembly's settings", () => {
  const a = base();
  const b = edit(a, [
    { id: "g1", kind: "ADDED", item: { id: "g1", type: "group", name: "Fasteners", order: "F" } },
    modified("i3", { path: ["group"], value: "g1" }, { path: ["fixed"], value: true }),
    { id: "p1", kind: "ADDED", item: { id: "p1", type: "pattern", patternType: "linear", name: "Screws", order: "F", seeds: ["i3"], count: 4, spacing: 20, frames: {} } },
    { id: "r1", kind: "ADDED", item: { id: "r1", type: "rigid", name: "Group 1", order: "F", instances: ["i1", "i2"], places: {} } },
    modified("assembly", { path: ["units"], value: "in" }),
  ]);
  const d = D.diffAssemblies(a, b, M.MATES);
  const by = (key) => d.changes.find((c) => c.key === key);
  assert.equal(by("added:g1").detail, "Folder"); assert.equal(by("added:g1").kind, "structure");
  assert.deepEqual(by("added:p1").instances, ["i3"]);
  assert.deepEqual(by("added:r1").instances, ["i1", "i2"]);
  assert.deepEqual(by("modified:i3").props.slice().sort((x, y) => x.name.localeCompare(y.name)), [{ name: "Fixed", before: "no", after: "yes" }, { name: "Folder", before: "—", after: "Fasteners" }]);
  assert.deepEqual(by("modified:assembly").props, [{ name: "Units", before: "mm", after: "in" }]);
  const c = edit(b, [modified("p1", { path: ["count"], value: 6 }), modified("r1", { path: ["instances"], value: ["i1", "i2", "i3"] }), { id: "g1", kind: "REMOVED" }]);
  const d2 = D.diffAssemblies(b, c, M.MATES);
  assert.deepEqual(d2.changes.find((x) => x.id === "p1").props, [{ name: "Count", before: "4", after: "6" }]);
  assert.deepEqual(d2.changes.find((x) => x.id === "r1").props, [{ name: "Instances", before: "Box, Lid", after: "Box, Lid, Screw" }]);
  assert.equal(d2.changes.find((x) => x.id === "g1").category, "removed");
});

// ---------------------------------------------------------------- the project as it was

const timeline = () => ({
  projectId: "p", parentId: null, branchName: null, keptDays: 30, signedIn: true,
  docs: [
    { docId: "asm", path: "Top.jasm", docType: "assembly", head: 30, floor: 0 },
    { docId: "part", path: "Box.jpart", docType: "part_studio", head: 50, floor: 0 },
    { docId: "board", path: "pcb/Main.kicad_pcb", docType: "kicad_pcb", head: 12, floor: 3 },
    { docId: "quiet", path: "Lid.jpart", docType: "part_studio", head: 7, floor: 0 },
  ],
  versions: [{ id: "v1", name: "Rev A", description: "", kind: "named", createdAt: "2026-03-01T10:20:00Z", author: null, docs: [{ docId: "asm", path: "Top.jasm", snapSeq: 0, seq: 10 }, { docId: "part", path: "Box.jpart", snapSeq: 0, seq: 20 }, { docId: "board", path: "pcb/Main.kicad_pcb", snapSeq: 0, seq: 5 }, { docId: "quiet", path: "Lid.jpart", snapSeq: 0, seq: 7 }] }],
  runs: [
    { docId: "part", path: "Box.jpart", from: 1, to: 20, count: 20, kind: "edit", author: { id: 1 }, startedAt: "2026-03-01T09:00:00Z", endedAt: "2026-03-01T09:30:00Z" },
    { docId: "board", path: "pcb/Main.kicad_pcb", from: 1, to: 5, count: 5, kind: "edit", author: { id: 1 }, startedAt: "2026-03-01T09:40:00Z", endedAt: "2026-03-01T09:50:00Z" },
    { docId: "asm", path: "Top.jasm", from: 1, to: 10, count: 10, kind: "edit", author: { id: 1 }, startedAt: "2026-03-01T10:00:00Z", endedAt: "2026-03-01T10:10:00Z" },
    { docId: "part", path: "Box.jpart", from: 21, to: 50, count: 30, kind: "edit", author: { id: 1 }, startedAt: "2026-03-01T11:00:00Z", endedAt: "2026-03-01T11:30:00Z" },
    { docId: "board", path: "pcb/Main.kicad_pcb", from: 6, to: 12, count: 7, kind: "edit", author: { id: 1 }, startedAt: "2026-03-01T12:00:00Z", endedAt: "2026-03-01T12:10:00Z" },
    { docId: "asm", path: "Top.jasm", from: 11, to: 30, count: 20, kind: "edit", author: { id: 1 }, startedAt: "2026-03-01T13:00:00Z", endedAt: "2026-03-01T13:10:00Z" },
  ],
});

test("a kept version records every document's point: the board revision it used", () => {
  const s = S.projectStateAt(timeline(), "asm", { seq: 10, versionId: "v1" });
  assert.equal(s.from, "version");
  assert.deepEqual([s.seqOf.get("asm"), s.seqOf.get("part"), s.seqOf.get("board"), s.seqOf.get("quiet")], [10, 20, 5, 7]);
  assert.equal(S.boardsText(timeline(), s, ["board"]), "Main.kicad_pcb at change 5");
});

test("any other point places the other documents by the clock", () => {
  const t = timeline();
  // the assembly at change 10 (10:10): the part before its 11:00 edits, the board before its 12:00 edits
  const s = S.projectStateAt(t, "asm", { seq: 10 });
  assert.equal(s.from, "time"); assert.equal(s.at, "2026-03-01T10:10:00Z");
  assert.deepEqual([s.seqOf.get("asm"), s.seqOf.get("part"), s.seqOf.get("board")], [10, 20, 5]);
  assert.equal(s.seqOf.has("quiet"), false, "a document that did not change since is read as it is now");
  // the part at change 20 (09:30): the board had not been touched yet, so it is as far back as is kept
  const early = S.projectStateAt(t, "part", { seq: 20 });
  assert.equal(early.seqOf.get("board"), 3); assert.equal(early.seqOf.get("asm"), 0);
  // the newest point: everything as it is now
  const now = S.projectStateAt(t, "asm", { seq: 30 });
  assert.deepEqual(Array.from(now.seqOf.keys()), ["asm"]);
  assert.equal(S.boardsText(t, now, ["board"]), "Main.kicad_pcb as it is now");
  assert.equal(S.seqAt(t, "board", "2026-03-01T12:05:00Z"), 5, "inside a run: as it was before that run");
});

test("a frozen board socket answers a join with the board at its change, and nothing after", async () => {
  const asked = [];
  const read = async (docId, seq) => { asked.push([docId, seq]); return { docId, path: "b", docType: "kicad_pcb", seq: seq === "head" ? 9 : seq, head: 9, snapSeq: 2, file: "(kicad_pcb)", ops: [{ seq: 3, changes: ["x"] }, { seq: 4, changes: ["y"] }, { seq: 5, changes: ["z"] }] }; };
  const seams = Z.frozenSocket((id) => (id === "board" ? 4 : undefined), read);
  assert.equal(await seams.fetchTicket(), "");
  const heard = [];
  const sock = new seams.WebSocketImpl("frozen:");
  sock.onmessage = (ev) => heard.push(JSON.parse(ev.data));
  await new Promise((r) => { sock.onopen = r; });
  sock.send(JSON.stringify({ type: "hello" }));
  sock.send(JSON.stringify({ type: "join_doc", docId: "board" }));
  sock.send(JSON.stringify({ type: "join_doc", docId: "other" }));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(asked, [["board", 4], ["other", "head"]]);
  assert.equal(heard[0].type, "hello_ok");
  const snap = heard.find((m) => m.type === "snapshot" && m.docId === "board");
  assert.equal(snap.file, "(kicad_pcb)"); assert.deepEqual(snap.thenOps.map((o) => o.seq), [3, 4]);
  assert.ok(heard.some((m) => m.type === "doc_info" && m.docId === "board"));
  sock.close(); sock.send(JSON.stringify({ type: "join_doc", docId: "board" }));
});

// ---------------------------------------------------------------- geometry: an earlier version, the compare picture, the thumbnail

let kernel;
async function boot() {
  if (kernel) return kernel;
  const init = (await import("replicad-opencascadejs")).default;
  const oc = await init({ wasmBinary: fs.readFileSync(path.join(server, "node_modules", "replicad-opencascadejs", "dist", "replicad_single.wasm")) });
  kernel = new K.Kernel(oc);
  return kernel;
}
const rect = (x0, y0, x1, y1) => ({
  p1: { type: "point", x: x0, y: y0 }, p2: { type: "point", x: x1, y: y0 }, p3: { type: "point", x: x1, y: y1 }, p4: { type: "point", x: x0, y: y1 },
  l1: { type: "line", a: "p1", b: "p2" }, l2: { type: "line", a: "p2", b: "p3" }, l3: { type: "line", a: "p3", b: "p4" }, l4: { type: "line", a: "p4", b: "p1" },
});
const studioText = (depth) => I.serializeItemDoc(I.newItemDoc("part-studio", [
  { id: "studio", type: "studio", units: "mm", rollback: null },
  { id: "s1", type: "feature", featureType: "sketch", name: "Sketch 1", order: "F", params: { plane: { kind: "plane", plane: "top" }, sketch: { version: 1, entities: { ...rect(0, 0, 100, 60), hc: { type: "point", x: 20, y: 20 }, hole: { type: "circle", center: "hc", r: 8 } }, constraints: {} } } },
  { id: "box", type: "feature", featureType: "extrude", name: "Box", order: "V", params: { profile: { sketch: "s1", regions: null }, operation: "new", endType: "blind", depth, flip: false, targets: [] } },
]));
/** a project of one part studio with two points in its history (40 mm tall at change 1, 15 mm at change 2), read through PastEnv */
async function env(seqOf) {
  const k = await boot();
  const read = async (docId, seq) => { assert.equal(docId, "studio-1"); const s = seq === "head" ? 2 : seq; return { file: studioText(s >= 2 ? 15 : 40), seq: s, snapSeq: s, ops: [] }; };
  return {
    signedIn: false, seqOf, read, alive: () => true, assetVersion: "test",
    regenerate: async (features, rollback) => { const engine = new K.RegenEngine(k, K.FEATURES); return engine.regenerate(features, rollback); },
  };
}
const boxBody = (past) => past.instances[0].pieces[0];
const small = () => asm([inst("i1", "Box", "F", at(0, 0, 0), { fixed: true }), inst("i2", "Box 2", "V", at(0, 80, 0)), inst("i3", "Top box", "k", [0, -1, 0, 80, 1, 0, 0, 10, 0, 0, 1, 40])]);

test("an earlier version of an assembly is drawn with its part studio as it was then", async () => {
  const doc = small();
  const body = (await env(() => 1)).regenerate;   // warm the kernel
  assert.ok(body);
  const then = await P.pastAssembly(doc, "asm", await env((id) => (id === "studio-1" ? 1 : undefined)));
  const now = await P.pastAssembly(doc, "asm", await env(() => undefined));
  assert.deepEqual(then.notes, []);
  assert.equal(then.instances.length, 3);
  assert.equal(then.instances[1].pieces[0].mesh, boxBody(then).mesh, "instances of one part share its mesh");
  assert.ok(Math.abs(boxBody(then).mesh.bbox[5] - 40) < 1e-6, "40 mm tall at change 1");
  assert.ok(Math.abs(boxBody(now).mesh.bbox[5] - 15) < 1e-6, "15 mm tall now");
  assert.deepEqual(then.instances[2].transform, [0, -1, 0, 80, 1, 0, 0, 10, 0, 0, 1, 40]);
  // a source this reader does not draw is said, not silently dropped
  const withFile = asm([inst("f1", "Motor", "F", at(0, 0, 0), { source: { kind: "file", docId: "step-1" } })]);
  assert.match((await P.pastAssembly(withFile, "asm", await env(() => undefined))).notes.join(" "), /model file/);
});

test("a thumbnail is drawn for a small assembly", async () => {
  const past = await P.pastAssembly(small(), "asm", await env(() => 1));
  const parts = T.thumbnailParts(past.instances.map((i) => ({ item: i.item, pieces: i.pieces.map((p) => ({ mesh: p.mesh, transform: i.transform })) })));
  assert.equal(parts.length, 3);
  assert.deepEqual(parts.map((p) => p.shade), [0, 0, 0], "one part, one colour");
  assert.equal(T.thumbnailParts([{ item: { id: "x", hidden: true }, pieces: [{ mesh: parts[0].mesh, transform: null }] }]).length, 0, "a hidden instance is not in the picture");
  assert.notEqual(T.thumbnailKey(parts), T.thumbnailKey(parts.slice(0, 2)));
  const png = TH.thumbnailPng(parts);
  assert.deepEqual(Array.from(png.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(new DataView(png.buffer, png.byteOffset).getUint32(16), TH.THUMB_W); assert.equal(new DataView(png.buffer, png.byteOffset).getUint32(20), TH.THUMB_H);
  if (process.env.THUMB_OUT) fs.writeFileSync(process.env.THUMB_OUT, png);
  // the picture is of something: a good share of it is not the background
  const raw = require("node:zlib").inflateSync(Buffer.from(png).subarray(Buffer.from(png).indexOf("IDAT") + 4, png.length - 16));
  let inked = 0; const stride = TH.THUMB_W * 4 + 1;
  for (let y = 0; y < TH.THUMB_H; y += 4) for (let x = 0; x < TH.THUMB_W; x += 4) { const o = y * stride + 1 + x * 4; if (raw[o] < 250 || raw[o + 1] < 250 || raw[o + 2] < 250) inked++; }
  assert.ok(inked > (TH.THUMB_W * TH.THUMB_H) / 16 * 0.1, `only ${inked} sampled pixels are drawn`);
  const svg = TH.thumbnailSvg(parts);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 960 600" width="960" height="600"><image width="960" height="600" href="data:image\/png;base64,/);
  assert.equal(TH.thumbnailSvg([]), null, "nothing to draw: no picture");
});

test("the Compare picture: unchanged instances once, added on the newer side, removed on the older, moved on both", async () => {
  const C = load("domains/assembly/compare/solids.ts");
  const a = small();
  const b = edit(a, [{ id: "i3", kind: "REMOVED" }, modified("i2", { path: ["transform"], value: at(0, 100, 0) }), { id: "i4", kind: "ADDED", item: inst("i4", "New box", "r", at(150, 0, 0)) }]);
  const e = await env(() => undefined), reader = new P.Reader(e);
  const pa = await P.pastAssembly(a, "asm", e, reader), pb = await P.pastAssembly(b, "asm", e, reader);
  assert.equal(boxBody(pa).mesh, boxBody(pb).mesh, "one reader: the part is built once for both sides");
  const solids = C.compareSolids(pa, pb, D.instanceMarks(D.diffAssemblies(a, b, M.MATES)));
  assert.deepEqual(solids.map((s) => s.group).sort(), ["a:modified:i2", "a:removed:i3", "b:added:i4", "b:modified:i2", "b:same:i1"]);
  assert.deepEqual(solids.find((s) => s.group === "b:modified:i2").transform, at(0, 100, 0));
});

test("compare_versions for a .jasm or a .jpart: the tool is in the host's table, and picks the version by name", () => {
  const H = load("domains/assembly/history/mcp.ts");
  assert.equal(typeof H.CAD_VERSION_TOOLS.tools.cad_compare_versions, "function");
  const mine = [{ v: { id: "3", name: null } }, { v: { id: "2", name: "Rev B" } }, { v: { id: "1", name: "Rev A" } }];
  assert.equal(H.pickVersion(mine, undefined, "Top.jasm").v.id, "2", "the newest named one");
  assert.equal(H.pickVersion(mine, "last", "Top.jasm").v.id, "2");
  assert.equal(H.pickVersion(mine, "rev a", "Top.jasm").v.id, "1");
  assert.equal(H.pickVersion(mine, "3", "Top.jasm").v.id, "3");
  assert.equal(H.pickVersion([{ v: { id: "9", name: null } }], undefined, "Top.jasm").v.id, "9", "no named one: the newest");
  assert.throws(() => H.pickVersion(mine, "Rev Z", "Top.jasm"), /There is no checkpoint "Rev Z" of Top\.jasm\. The named ones are: Rev B, Rev A\./);
});
