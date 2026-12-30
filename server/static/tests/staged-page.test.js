// A script plans a sheet before anyone sees it (web/domains/pcb/mcp/session.ts, the stage), which takes a while, and
// the sheet's page can be set by another call or a person meanwhile.  Page settings travel as a whole (the paper and
// the title block), so drawing the plan must not put the half it never touched back to what it was at the start.
//   node --test static/tests/staged-page.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.join(__dirname, "..", "..");
require(path.join(root, "static", "kicad-canvas.js"));
const K = globalThis.KiCadCanvas;
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "kc-session-")), "session.cjs");
esbuild.buildSync({ entryPoints: [path.join(root, "web", "domains", "pcb", "mcp", "session.ts")], bundle: true, format: "cjs", platform: "node", outfile: file, logLevel: "silent" });
const { DocSession } = require(file);

const SHEET = `(kicad_sch (version 20250114) (generator "eeschema") (uuid "u0") (paper "A4") (title_block (title "Old") (rev "1")) (lib_symbols) (text "x" (exclude_from_sim no) (at 10 10 0) (effects (font (size 1.27 1.27))) (uuid "t1")))`;

/** A server with one sheet: it hands every op on to the other sessions. */
function server() {
  const ops = [], socks = new Set();
  globalThis.WebSocket = class {
    constructor() { this.readyState = 0; setTimeout(() => { this.readyState = 1; socks.add(this); this.onopen({}); }, 1); }
    say(m) { setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify(m) }), 0); }
    close() { this.readyState = 3; socks.delete(this); }
    send(t) {
      const m = JSON.parse(t);
      if (m.type === "hello") this.say({ type: "hello_ok" });
      else if (m.type === "join_doc") { this.say({ type: "doc_info", role: "editor" }); this.say({ type: "snapshot", file: SHEET, seq: ops.length, thenOps: ops.slice() }); }
      else if (m.type === "op") {
        const op = { type: "op", seq: ops.length + 1, changes: m.changes }; ops.push(op);
        for (const s of socks) if (s !== this) s.say(op);
        this.say({ type: "ack", clientOpId: m.clientOpId, seq: op.seq });
      }
    }
  };
  const session = () => new DocSession({ docId: "d", path: "fpga.kicad_sch", docType: "kicad_sch" }, { base: "http://x", token: "t", agent: "a" });
  const page = () => { const d = K.parseDoc(SHEET, "kicad_sch"); for (const o of ops) for (const c of o.changes) if (c.docProps) K.applyDocProps(d, c.docProps); return look(d); };
  return { session, page };
}
const look = (d) => ({ paper: d.paper, title: d.titleBlock.title, rev: d.titleBlock.rev });
const settle = () => new Promise((r) => setTimeout(r, 25));

/** What the set_page edit makes (ai/proposals.ts): both halves, the one it does not name as the document has it. */
function setPage(doc, e) {
  const block = (t) => `(title_block${t.title ? ` (title ${JSON.stringify(t.title)})` : ""}${t.rev ? ` (rev ${JSON.stringify(t.rev)})` : ""})`;
  const was = { paper: `(paper "${doc.paper}")`, titleBlock: block(doc.titleBlock) };
  const tb = { ...doc.titleBlock }; for (const k of ["title", "rev"]) if (e[k]) tb[k] = e[k];
  return { id: "p", kind: "MODIFIED", typeName: "PAGE_SETTINGS", docProps: { paper: e.paper ? `(paper "${e.paper}")` : was.paper, titleBlock: block(tb) }, was };
}
async function two() {
  const s = server(), script = s.session(), other = s.session();
  await script.current(); await other.current();
  return { ...s, script, other, end: () => { script.close(); other.close(); } };
}

test("a title set beside a script that fits the page stays, and the page is fitted", async () => {
  const { page, script, other, end } = await two();
  script.beginStage(); script.stageApply([setPage(script.kdoc, { paper: "A3" })]);
  await other.commit([setPage(other.kdoc, { title: "FPGA" })]); await settle();
  assert.deepEqual(page(), { paper: "A4", title: "FPGA", rev: "1" });
  assert.deepEqual(look(script.kdoc), { paper: "A3", title: "FPGA", rev: "1" }, "the script goes on with its own page and the new title");
  // the script fits the page once more, and the title is set once more
  script.stageApply([setPage(script.kdoc, { paper: "A2" })]);
  await other.commit([setPage(other.kdoc, { title: "FPGA bank 34" })]); await settle();
  const undo = await script.publishStage(false); await settle();
  assert.deepEqual(page(), { paper: "A2", title: "FPGA bank 34", rev: "1" });
  assert.deepEqual(look(script.kdoc), page()); assert.deepEqual(look(other.kdoc), page());
  // taking the script back gives the old paper, not the old title
  await other.commit(undo.inverse);
  assert.deepEqual(page(), { paper: "A4", title: "FPGA bank 34", rev: "1" });
  end();
});

test("a paper set beside a script that writes the title block stays", async () => {
  const { page, script, other, end } = await two();
  script.beginStage(); script.stageApply([setPage(script.kdoc, { title: "Power" })]);
  await other.commit([setPage(other.kdoc, { paper: "A3" })]); await settle();
  await script.publishStage(false); await settle();
  assert.deepEqual(page(), { paper: "A3", title: "Power", rev: "1" });
  end();
});

test("a plan that leaves the page as it was, or is thrown away, does not send it", async () => {
  const { page, script, other, end } = await two();
  script.beginStage(); script.stageApply([setPage(script.kdoc, { paper: "A3" })]); script.stageApply([setPage(script.kdoc, { paper: "A4" })]);
  await other.commit([setPage(other.kdoc, { title: "FPGA" })]); await settle();
  assert.equal(await script.publishStage(false), null);
  script.beginStage(); script.stageApply([setPage(script.kdoc, { paper: "A1", title: "No" })]);
  assert.equal(script.dropStage(), 1);
  assert.deepEqual(look(script.kdoc), { paper: "A4", title: "FPGA", rev: "1" }); assert.deepEqual(page(), look(script.kdoc));
  end();
});
