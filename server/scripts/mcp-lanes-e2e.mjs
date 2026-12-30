// One person, several calls at once, through the real MCP endpoint (src/mcp_host.rs, src/mcp.rs run_tool): what an
// assistant sees when it works on the board and on the parts at the same time.
//   - a small cad_edit_features does not wait for a run_python script that computes
//   - a call whose client gave up does not hold up the next one
//   - edits of one part studio sent at the same moment are all in the model, and every process sees a new document
//   - an edit of the board a script is working on waits for it, says so, and can be taken back
//   - a result survives a get_run that was cut off
//   - the title given to a sheet while a script draws on it does not wait, and is still there when the script is done
//   - an edit without a known op is refused at once, script or not, and the right one is named
//
// Server as for mcp-e2e.mjs, with KC_MCP_RUN_WAIT=3 so that a call hands over after three seconds:
//   E2E_PG_URL=… E2E_JWT_SECRET=testsecret [E2E_BASE=…] [LONG=15] node scripts/mcp-lanes-e2e.mjs
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setCad } from './cad-setting.mjs';

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, ''), SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;
const LONG = Number(process.env.LONG || 15);   // how long the script computes, s
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const sql = (t) => execFileSync('psql', [PG_URL, '-Atc', t], { encoding: 'utf8' }).trim();
sql(`INSERT INTO users (github_id, login, name) VALUES (990650, 'lanes-ada', 'Ada') ON CONFLICT (github_id) DO NOTHING`);
const id = Number(sql(`SELECT id FROM users WHERE github_id = 990650`)), now = Math.floor(Date.now() / 1000);
const head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64({ sub: id, login: 'lanes-ada', iat: now, exp: now + 3600 });
const token = `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`;
await setCad(BASE, token);

let n = 0, pass = 0, fail = 0;
/** One tools/call over an event stream, as Claude's connectors send it: { s (seconds it took), error, data }. */
async function once(name, args, signal) {
  const t0 = Date.now();
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', signal, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }) });
  const frames = (await r.text()).split(/\n\n/).map((f) => f.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')).filter(Boolean).map((d) => JSON.parse(d));
  const m = frames.find((f) => f.id !== undefined), text = m.result?.content?.find((c) => c.type === 'text')?.text; let data = text; try { data = JSON.parse(text); } catch { /* words */ }
  return { s: (Date.now() - t0) / 1000, error: m.error ? m.error.message : m.result.isError ? text : null, data };
}
/** The same, collected with get_run while it is still working. */
async function tool(name, args) {
  const t0 = Date.now(); let r = await once(name, args);
  for (let i = 0; i < 30 && r.data && r.data.running; i++) r = await once('get_run', { run_id: r.data.run_id, wait_s: 20 });
  return { ...r, s: (Date.now() - t0) / 1000 };
}
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + String(detail).slice(0, 500) : ''}`); ok ? pass++ : fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), took = (r) => `${r.s.toFixed(1)} s${r.error ? ` (${String(r.error).slice(0, 200)})` : ''}`;
const busy = (s) => `import time\nt = time.time()\nwhile time.time() - t < ${s}: pass\nprint("done")`;
const block = (x) => [{ op: 'add', type: 'sketch', ref: 's', plane: 'top', shapes: [{ type: 'rectangle', x1: x, y1: 0, x2: x + 40, y2: 20 }] }, { op: 'add', type: 'extrude', ref: 'b', params: { profile: '$s', depth: 10 } },
  { op: 'add', type: 'fillet', params: { edges: [{ kind: 'edge', body: '$b', pick: { of_face: 'top', all: true } }], radius: 1 } }];

const project = (await tool('create_project', { name: `lanes ${Date.now()}`, private: true })).data?.project_id;
check('a project to work in', !!project); if (!project) process.exit(1);
for (const name of ['Bracket', 'Lid']) await tool('cad_create_part_studio', { project, name });
const alone = await tool('cad_edit_features', { project, document: 'Bracket.jpart', edits: block(0) }); console.log(`a three-op edit with nothing else running: ${took(alone)}`);

{
  const script = tool('run_python', { project, code: busy(LONG), title: 'a script that computes', timeout_s: LONG + 60 }); await sleep(3500);
  const part = await tool('cad_edit_features', { project, document: 'Lid.jpart', edits: block(0) });
  check('a small edit of a part does not wait for the script', !part.error && part.s < LONG / 2, took(part));
  const slip = await once('apply_changes', { project, document: 'board', title: 'Name the sheet', edits: [{ set_title: 'Main' }] });
  check('an edit without an op is refused at once and told which one was meant', slip.s < 1 && /edit 1 has no op\. Did you mean \{ "op": "set_page", \.\.\. \}\?/.test(slip.error || ''), took(slip));
  const turn = await once('apply_changes', { project, document: 'board', title: 'A line', edits: [{ op: 'add_text', text: 'waits', x: 50, y: 50 }] });
  check('an edit of the board the script works on waits for it, and says what for', turn.data?.running === true && turn.data.state === 'waiting' && turn.data.waiting_for?.some((w) => w.tool === 'run_python'), JSON.stringify(turn.data || turn.error));
  const back = turn.data?.run_id ? await once('cancel_run', { run_id: turn.data.run_id }) : { error: 'no run' };
  check('and can be taken back before its turn', !back.error && back.data.state === 'cancelled' && (await once('get_run', { run_id: turn.data.run_id })).error, JSON.stringify(back.data || back.error));
  const second = await once('apply_changes', { project, document: 'board', title: 'Another line', edits: [{ op: 'add_text', text: 'goes ahead', x: 60, y: 60 }] });
  const cut = new AbortController(), run = second.data?.run_id; setTimeout(() => cut.abort(), 1200); await once('get_run', { run_id: run, wait_s: 20 }, cut.signal).catch(() => null);
  let end = { data: { running: true } }; for (let i = 0; i < 10 && end.data?.running; i++) end = await once('get_run', { run_id: run, wait_s: 20 });
  check('a result is still there after a get_run that was cut off', !end.error && end.data?.applied === true, JSON.stringify(end.data || end.error));
  const done = await script; check('the script ends as if it were alone', !done.error && done.data?.ok === true, took(done));
  const texts = await tool('get_items', { project, document: 'board', query: 'text' }); const said = JSON.stringify(texts.data || '');
  check('what was taken back was never drawn, what waited was', said.includes('goes ahead') && !said.includes('"waits"'), said);
}
{
  const script = tool('run_python', { project, title: 'draws a sheet', timeout_s: 60, code: `sch = project.schematic()\nsch.page("A3")\nsch.text("drawn by the script", (100, 100))\n${busy(6)}` });
  await sleep(4500);
  const title = await once('apply_changes', { project, document: 'schematic', title: 'Name the sheet', edits: [{ op: 'set_page', title: 'Fpga bank 34' }] });
  check('a sheet is named while a script draws on it', !title.error && title.data.applied === true && title.s < 3, took(title));
  const done = await script, text = JSON.stringify((await tool('read_document', { project, document: 'schematic' })).data || '');
  check('and keeps the name and what the script drew', !done.error && /paper \\*"A3/.test(text) && text.includes('Fpga bank 34') && text.includes('drawn by the script'), done.error || text);
}
{
  const cut = new AbortController(), gone = once('run_python', { project, code: busy(LONG), title: 'nobody waits for it', timeout_s: LONG + 60 }, cut.signal).catch(() => null); await sleep(1500); cut.abort(); await gone;
  const next = await tool('cad_edit_features', { project, document: 'Lid.jpart', edits: block(100) });
  check('a call whose client gave up does not hold up the next one', !next.error && next.s < LONG / 2, took(next));
}
{
  const three = [1, 2, 3], set = await Promise.all(three.map((i) => tool('cad_edit_features', { project, document: 'Bracket.jpart', edits: [{ op: 'set_variable', name: `w${i}`, value: i * 10 }] })));
  const read = await Promise.all([1, 2, 3, 4].map(() => tool('cad_get_features', { project, document: 'Bracket.jpart', compact: true })));
  check('edits of one part studio at the same moment are all in the model', set.every((r) => !r.error) && read.every((r) => three.every((i) => JSON.stringify(r.data).includes(`"w${i}"`))), set.map(took).join(', '));
  const made = await Promise.all(['One', 'Two', 'Three'].map((name) => tool('cad_create_part_studio', { project, name })));
  const seen = await Promise.all(three.map(() => tool('get_project', { project })));
  check('a new document is there for every process', made.every((r) => !r.error) && seen.every((r) => ['One', 'Two', 'Three'].every((x) => JSON.stringify(r.data).includes(`${x}.jpart`))), made.map(took).join(', '));
}
sql(`DELETE FROM projects WHERE id = '${project}'`);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
