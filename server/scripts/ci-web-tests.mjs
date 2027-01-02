#!/usr/bin/env node
// ci-web-tests.mjs — runs the web tests the way `npm test` does, but reports every file instead of stopping at
// the first failure, and allows the files listed in static/tests/known-failures.txt to fail.
//
// The list of test files is static/tests/list.txt, the one place to add a test (`npm test` reads it too).  Exit
// status: 1 when a test outside the known-failures list fails (a regression), 0 otherwise.  A known failure that
// now passes is reported so it can be taken off the list.
//
//   node scripts/ci-web-tests.mjs          (from server/)
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const server = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const names = (file) => fs.readFileSync(path.join(server, "static", "tests", file), "utf8").split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean);
const files = names("list.txt");
const known = new Set(names("known-failures.txt"));

const results = [];
const run = (name, cmd, args, cwd) => {
  const t0 = Date.now();
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const ok = r.status === 0;
  results.push({ name, ok, ms: Date.now() - t0 });
  if (!ok && !known.has(name)) {
    console.log(`::group::${name} output`);
    process.stdout.write((r.stdout || "") + (r.stderr || ""));
    console.log("::endgroup::");
  }
};

for (const t of files) run(t, process.execPath, [`tests/${t}.test.js`], path.join(server, "static"));
for (const s of ["test:review", "test:compact", "test:session", "test:drcrules", "test:pointprobe", "test:local-datasheets", "test:history-point", "test:sheet-path", "test:sim-live"]) run(s, "npm", ["run", "--silent", s], server);

const regressions = results.filter((r) => !r.ok && !known.has(r.name));
const stillKnown = results.filter((r) => !r.ok && known.has(r.name));
const fixed = results.filter((r) => r.ok && known.has(r.name));
const unknownListed = [...known].filter((k) => !results.some((r) => r.name === k));

console.log(`\n${results.length} test files: ${results.filter((r) => r.ok).length} passed, ${stillKnown.length} known failures, ${regressions.length} regressions`);
for (const r of stillKnown) console.log(`  known failure: ${r.name}`);
for (const r of fixed) console.log(`::notice::${r.name} passes now; take it off static/tests/known-failures.txt`);
for (const k of unknownListed) console.log(`::warning::known-failures.txt lists ${k}, which is not a test`);
for (const r of regressions) console.log(`::error::${r.name} failed`);
process.exit(regressions.length ? 1 : 0);
