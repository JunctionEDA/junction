// The edits an assistant may send (web/domains/pcb/ai/tools.json, the `op` list) are the ones the editor carries out
// (ai/proposals.ts, ai/board-ops.ts): an op left out of the list is one no assistant that keeps to it can use, and the
// server refuses a call whose op is not in it before anything is opened (src/mcp.rs misnamed_edits).
//   node --test static/tests/edit-ops.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const web = path.join(__dirname, "..", "..", "web", "domains", "pcb", "ai");
const read = (f) => fs.readFileSync(path.join(web, f), "utf8");
const tool = JSON.parse(read("tools.json")).find((t) => t.name === "propose_changes");
const listed = tool.input_schema.properties.edits.items.properties.op.enum;

/** The ops buildProposal has a case for, and the ones it passes on to board-ops.ts. */
function carriedOut() {
  const src = read("proposals.ts"), from = src.indexOf("export async function buildProposal"), to = src.indexOf("No proposal was shown, because", from);
  assert.ok(from > 0 && to > from, "buildProposal is where this test looks for it");
  const ops = new Set();
  // the switch over e.op is the one indented by eight spaces; the ones inside its cases stand deeper
  for (const line of src.slice(from, to).split("\n")) if (/^ {8}case "/.test(line)) for (const m of line.split("{")[0].matchAll(/case "([a-z_0-9]+)"/g)) ops.add(m[1]);
  for (const name of ["SHEET_OPS", "BOARD_OPS"]) for (const m of new RegExp(name + " = new Set\\(\\[([^\\]]*)\\]").exec(read("board-ops.ts"))[1].matchAll(/"([a-z_0-9]+)"/g)) ops.add(m[1]);
  return [...ops].sort();
}

test("every edit the editor carries out is in the list, and the other way round", () => {
  const does = carriedOut();
  assert.ok(does.length > 80 && does.includes("set_page") && does.includes("annotate"), does.join(" "));
  assert.deepEqual([...listed].sort(), does);
  assert.equal(new Set(listed).size, listed.length, "none twice");
});

test("every edit in the list is described", () => {
  const lines = tool.description.split("\n").filter((l) => l.startsWith("- "));
  const named = new Set(lines.flatMap((l) => l.slice(2).split(/[:(]/)[0].split(",").map((w) => w.trim())));
  const without = listed.filter((op) => !named.has(op) && !new RegExp("\\b" + op + "\\b").test(tool.description));
  assert.deepEqual(without, []);
});
