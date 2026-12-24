// board-textvars.test.js — BOARD::SynchronizeProperties at the places KiCad runs it, driven through the editor's own
// hooks with a fake host and a real board document:
//   - Board Setup's OK (board-setup-save.ts saveBoardSetup: the project file, then RefreshProjectSettings' sync),
//   - File > Save / "Save version…" (board-textvars.ts saveProjectWithBoards: PCB_EDIT_FRAME::SavePcbFile's sync
//     before the write, for the open board and, through their documents, the project's other boards),
//   - Schematic Setup's OK (CommonSettingsChanged( TEXTVARS_CHANGED ): synchronizeProjectBoards over the project),
// and the side session the other boards' changes travel by (a fake server socket).
// Run: node server/static/tests/board-textvars.test.js
"use strict";
const assert = require("assert/strict");
const path = require("path"), fs = require("fs");
const { webPath } = require("./web-path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
globalThis.window = globalThis;
const esbuild = require(path.join(__dirname, "..", "..", "node_modules", "esbuild"));
function load(...p) {
  const out = esbuild.buildSync({ entryPoints: [webPath(...p)], bundle: true, format: "cjs", target: "es2020", write: false, platform: "node", logLevel: "silent" });
  const m = { exports: {} }; new Function("module", "exports", "require", out.outputFiles[0].text)(m, m.exports, require); return m.exports;
}
const src = (...p) => fs.readFileSync(webPath(...p), "utf8");
const K = globalThis.KiCadCanvas;
const T = load("editor", "board-textvars.ts"), S = load("editor", "pcbdialogs", "board-setup-save.ts"), C = load("mcp", "compact.ts");

let passed = 0, failed = 0; const queue = [];
const test = (name, fn) => queue.push([name, fn]);

const HEAD = `(kicad_pcb (version 20260728) (generator "pcbnew")\n  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))\n  (setup)`;
const BOARD = (props) => `${HEAD}\n  ${props}\n)\n`;
const PRO = (vars) => JSON.stringify({ meta: { filename: "p.kicad_pro", version: 3 }, text_variables: vars }, null, 2) + "\n";

/** editor/doc.ts mutateDoc: a BOARD_SETUP change is the board's own sections (canvas/board-setup.ts applyBoardSetup). */
const applyLikeEditor = (doc, c) => (c.typeName === "BOARD_SETUP" ? K.boardSetup.applyBoardSetup(doc, c) : K.applyChange(doc, c, 1e6));
/** The open board of a fake editor: the change is applied as sendOp + applyChanges would. */
function editorBoard(fileText, proText, extra = {}) {
  const doc = K.parseDoc(fileText, "kicad_pcb"), sent = [];
  const b = Object.assign({ doc, footprintEditor: false, inProject: true, editor: true, projectFile: proText !== null, proText,
    send(changes) { sent.push(changes); for (const c of changes) applyLikeEditor(doc, c); } }, extra);
  return { doc, b, sent };
}

test("Board Setup OK: the text variables page's edit is saved to the .kicad_pro, then the board takes exactly the project's variables (no undo step)", async () => {
  const pro0 = PRO({ REV: "A" });
  const { doc, b, sent } = editorBoard(BOARD(`(property "ONLY_BOARD" "b") (property "REV" "A")`), pro0);
  const log = { saved: [], toasts: [] };
  const host = {
    async saveProjectFile(text, changed) { log.saved.push([text, changed.map((e) => e.path.join("."))]); return true; },
    adoptProjectFile(text) { b.proText = text; },   // projectfile.ts adoptProjectFile: E.proSettings
    boardSetupChange: (sec) => K.boardSetup.boardSetupChange(sec), send: (c) => b.send(c), boardPath: "p.kicad_pcb",
    async saveTextDocument() { return true; }, setDruText() {}, openBoard: () => b,
    toast(t) { log.toasts.push(t); }, requestRender() {},
  };
  await S.saveBoardSetup(host, pro0, [{ path: ["text_variables"], value: { REV: "B", NEW: "n" } }], {}, null, null);
  assert.deepEqual(log.saved.map((s) => s[1]), [["text_variables"]]);
  assert.deepEqual(JSON.parse(log.saved[0][0]).text_variables, { REV: "B", NEW: "n" });
  assert.equal(sent.length, 1, "one BOARD_SETUP change, sent and applied");
  assert.equal(sent[0][0].typeName, "BOARD_SETUP"); assert.equal(sent[0][0].properties[0].name, "board_properties");
  assert.deepEqual(doc.boardProperties, { NEW: "n", REV: "B" }, "what only the board had is gone, as SetProperties( GetTextVars() ) leaves it");
  assert.deepEqual(log.toasts, ["Board Setup: project settings saved"]);
  // an OK that changes nothing sends nothing more
  await S.saveBoardSetup(host, b.proText, [], {}, null, null);
  assert.equal(sent.length, 1);
  // the real dialog runs this sequence with the editor's functions
  const bs = src("editor", "pcbdialogs", "board-setup.ts");
  assert.ok(/return saveBoardSetup\(\{/.test(bs) && /openBoard, toast:/.test(bs) && !/synchronizeBoardProperties/.test(bs));
});

test("Board Setup OK in a project without a .kicad_pro: an unsaved PROJECT has no variables, so the board keeps none", async () => {
  const { doc, b } = editorBoard(BOARD(`(property "REV" "A")`), null);
  await S.saveBoardSetup({ saveProjectFile: async () => true, adoptProjectFile() {}, boardSetupChange: () => null, send: (c) => b.send(c), boardPath: null, saveTextDocument: async () => true, setDruText() {}, openBoard: () => b, toast() {}, requestRender() {} }, null, [], {}, null, null);
  assert.deepEqual(doc.boardProperties, {});
});

/** A fake server behind WebSocket: documents with a stored file and ops; ops are acknowledged and kept. */
function fakeServer(docs) {
  const log = [];
  class FakeSocket {
    constructor() { this.joined = null; setTimeout(() => this.onopen && this.onopen(), 0); }
    send(text) {
      const m = JSON.parse(text);
      const reply = (msg) => setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify(msg) }), 0);
      if (m.type === "hello") reply({ type: "hello_ok" });
      else if (m.type === "join_doc") { this.joined = m.docId; const d = docs[m.docId]; reply({ type: "doc_info", docId: m.docId }); reply({ type: "snapshot", docId: m.docId, seq: 1, file: d.file, thenOps: d.ops.map((changes, i) => ({ seq: 2 + i, changes })) }); }
      else if (m.type === "op") { const d = docs[m.docId]; d.ops.push(m.changes); log.push([m.docId, m.changes]); reply({ type: "ack", clientOpId: m.clientOpId, seq: 1 + d.ops.length }); }
    }
    close() {}
  }
  return { FakeSocket, log };
}
function withServer(docs, fn) {
  const was = { WebSocket: globalThis.WebSocket, fetch: globalThis.fetch, location: globalThis.location };
  const srv = fakeServer(docs);
  globalThis.WebSocket = srv.FakeSocket; globalThis.location = { protocol: "http:", host: "test" };
  globalThis.fetch = async (url, init) => {
    const ok = (body, text) => ({ ok: true, status: 200, json: async () => body, text: async () => (text === undefined ? JSON.stringify(body) : text) });
    if (url === "/api/ws-ticket") return ok({ token: "t" });
    const m = /^\/api\/docs\/([^/]+)\/content$/.exec(url); if (m && docs[m[1]]) return ok(null, docs[m[1]].file);
    if (url.startsWith("/api/projects/P/versions")) { srv.log.push(["version", JSON.parse(init.body)]); return ok({ id: "v1" }); }
    if (url === "/api/projects/P") return ok({ docs: Object.keys(docs).map((id) => ({ docId: id, path: docs[id].path, docType: docs[id].docType })) });
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
  return Promise.resolve(fn(srv)).finally(() => { globalThis.WebSocket = was.WebSocket; globalThis.fetch = was.fetch; globalThis.location = was.location; });
}

test("File > Save (Save version…): the open board is synchronized in place, the project's other boards through their documents, then the version is kept", async () => {
  const docs = {
    pro: { path: "p.kicad_pro", docType: "kicad_pro", file: PRO({ REV: "C" }), ops: [] },
    open: { path: "p.kicad_pcb", docType: "kicad_pcb", file: BOARD(`(property "REV" "A")`), ops: [] },
    other: { path: "panel.kicad_pcb", docType: "kicad_pcb", file: BOARD(`(property "REV" "A")`), ops: [[K.boardSetup.boardPropertiesChange({ REV: "A", APPENDED: "x" })]] },
    same: { path: "same.kicad_pcb", docType: "kicad_pcb", file: BOARD(`(property "REV" "C")`), ops: [] },
    sch: { path: "p.kicad_sch", docType: "kicad_sch", file: "(kicad_sch)", ops: [] },
  };
  await withServer(docs, async (srv) => {
    const { doc, b, sent } = editorBoard(docs.open.file, docs.pro.file);
    const list = Object.keys(docs).map((id) => ({ docId: id, path: docs[id].path, docType: docs[id].docType }));
    let settled = 0;
    const r = await T.saveProjectWithBoards({ openBoard: b, openDocId: "open", docs: list, settle: async () => { settled++; },
      write: async () => { srv.log.push(["write"]); return "saved"; } });
    assert.equal(r, "saved");
    assert.deepEqual(doc.boardProperties, { REV: "C" }); assert.equal(sent.length, 1); assert.equal(settled, 1, "the save waits for the open board's change");
    // the other board: its current properties are the stored file's with the later Append Board edit; it becomes the project's
    assert.deepEqual(srv.log.map((l) => l[0]), ["other", "write"], "the open board is not sent twice, the one already in step not at all, the write comes last");
    assert.equal(srv.log[0][1][0].properties[0].after.v, '(property "REV" "C")');
    assert.deepEqual(T.boardPropertiesNow(docs.other.file, docs.other.ops.map((changes) => ({ changes }))), { REV: "C" });
    // the stored file folds the ops in (mcp/compact.ts): exactly the project's variable
    const f = C.foldOps(K, "kicad_pcb", docs.other.file, docs.other.ops.map((changes) => ({ changes })));
    assert.ok(f.ok, f.reason); assert.ok(/\(property "REV" "C"\)/.test(f.text) && !/APPENDED/.test(f.text) && !/"REV" "A"/.test(f.text), f.text);
  });
  // the editor's Save command and the History drawers run it
  assert.ok(/saveProjectWithBoards\(\{ openBoard: openBoard\(\)/.test(src("editor", "versions.ts")));
  assert.ok(/if \(host\.beforeSave\) await host\.beforeSave\(\); const r = await api\.saveVersion/.test(src("platform", "history", "HistoryDrawer.tsx")));
  for (const f of [["domains", "mechanical", "history", "index.tsx"], ["domains", "assembly", "tools", "history.tsx"]]) assert.ok(/beforeSave: async \(\) => synchronizeProjectBoards\(await projectDocRefs\(/.test(src(...f)), f.join("/"));
});

test("History drawer (part studio): Save version… with no board open synchronizes every board of the project first", async () => {
  const docs = {
    pro: { path: "p.kicad_pro", docType: "kicad_pro", file: PRO({ A: "1" }), ops: [] },
    pcb: { path: "p.kicad_pcb", docType: "kicad_pcb", file: BOARD(`(property "B" "2")`), ops: [] },
  };
  await withServer(docs, async (srv) => {
    const changed = await T.synchronizeProjectBoards(await T.projectDocRefs("P"));
    assert.deepEqual(changed, ["pcb"]);
    assert.equal(srv.log[0][1][0].properties[0].after.v, '(property "A" "1")');
    // once in step, nothing more is sent
    assert.deepEqual(await T.synchronizeProjectBoards(await T.projectDocRefs("P")), []);
  });
  // a project without a .kicad_pro is a null project: no change
  await withServer({ pcb: { path: "p.kicad_pcb", docType: "kicad_pcb", file: BOARD(`(property "B" "2")`), ops: [] } }, async (srv) => {
    assert.deepEqual(await T.synchronizeProjectBoards(await T.projectDocRefs("P")), []); assert.equal(srv.log.length, 0);
  });
});

test("Schematic Setup OK: CommonSettingsChanged( TEXTVARS_CHANGED ) re-syncs the project's boards through the change path", async () => {
  const docs = {
    pro: { path: "p.kicad_pro", docType: "kicad_pro", file: PRO({ OLD: "o" }), ops: [] },
    pcb: { path: "p.kicad_pcb", docType: "kicad_pcb", file: BOARD(`(property "OLD" "o")`), ops: [] },
  };
  await withServer(docs, async (srv) => {
    // the dialog saved the new variables; the board, open elsewhere or not at all, follows
    const changed = await T.synchronizeProjectBoards(Object.keys(docs).map((id) => ({ docId: id, path: docs[id].path, docType: docs[id].docType })), { proText: PRO({ NEW: "n", OLD: "p" }) });
    assert.deepEqual(changed, ["pcb"]);
    // an editor that has the board open applies the broadcast op as any other (doc.ts mutateDoc -> applyChange)
    const open = K.parseDoc(docs.pcb.file, "kicad_pcb");
    for (const c of srv.log[0][1]) applyLikeEditor(open, c);
    assert.deepEqual(open.boardProperties, { NEW: "n", OLD: "p" });
  });
  assert.ok(/void synchronizeProjectBoards\(docs, \{ proText:/.test(src("dialogs", "schematic-setup.ts")));
});

test("synchronizeOpenBoard: not for a footprint, a viewer, a board outside a project, or before the project file is read", () => {
  const pro = PRO({ X: "1" });
  for (const extra of [{ footprintEditor: true }, { editor: false }, { inProject: false }, { proText: null }]) {
    const { doc, b, sent } = editorBoard(BOARD(`(property "Y" "2")`), pro, extra);
    assert.equal(T.synchronizeOpenBoard(b), false); assert.equal(sent.length, 0); assert.deepEqual(doc.boardProperties, { Y: "2" });
  }
  const { b } = editorBoard(BOARD(`(property "Y" "2")`), null);
  assert.equal(T.synchronizeOpenBoard(b, { projectFile: true }), false, "SavePcbFile syncs only when the .kicad_pro exists");
});

(async () => {
  console.log("board text variables: BOARD::SynchronizeProperties at Board Setup OK, File > Save, Save version… and Schematic Setup OK");
  for (const [name, fn] of queue) {
    try { await fn(); passed++; console.log("  ok   " + name); }
    catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || String(e)).split("\n").slice(0, 12).join("\n       ")); }
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
