// End-to-end checks over the MCP endpoint for two things asked from live use (2026-12-18):
//   - read_document gives the live page: paper size and title block set after the file was stored (set_page, sch.title,
//     sch.build's fit_page) are in the text it returns, as get_design_overview and render_view show them.
//   - run_python in a project of several PCBs must name its PCB (pcb: "<name>"); it never inherits the PCB an earlier
//     call used.  Unknown names and a document in another PCB are refused; dry_run works with pcb.
// Everything runs on a throwaway user and projects made here (mcp-trial-cy), deleted first.
//
// Run against a local server started with KC_PYODIDE_DIR (see scripts/mcp-e2e.mjs):
//   E2E_PG_URL=… E2E_JWT_SECRET=testsecret [BASE=http://127.0.0.1:8099] node mcp-live-feedback-e2e.mjs
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const pg = require('pg');

const BASE = process.env.BASE || 'http://127.0.0.1:8099';
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + String(detail).slice(0, 600) : ''}`); ok ? pass++ : fail++; return ok; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function mintJwt(sub, login) {
  const now = Math.floor(Date.now() / 1000); const head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64({ sub, login, iat: now, exp: now + 7200 });
  return `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`;
}
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL, ssl: false });
await db.connect();
const user = async (gid, login) => (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $2)
  ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [gid, login])).rows[0].id;
const cy = await user(9613, 'mcp-trial-cy');
await db.query(`DELETE FROM projects WHERE owner_id = $1`, [cy]);
const cyJwt = mintJwt(cy, 'mcp-trial-cy');

let rpcId = 0;
async function call(token, name, args) {
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, 'mcp-protocol-version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }) });
  let j;
  if ((r.headers.get('content-type') || '').includes('text/event-stream')) {
    const text = await r.text(); const ev = text.split(/\n\n/).map((f) => f.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')).filter(Boolean).map((d) => JSON.parse(d));
    j = ev.find((e) => e.id !== undefined) || {};
  } else j = await r.json();
  if (!j.result) return { isError: true, text: JSON.stringify(j.error) };
  const text = (j.result.content.find((c) => c.type === 'text') || {}).text || ''; let data = null; try { data = JSON.parse(text); } catch { /* prose */ }
  return { isError: !!j.result.isError, text, data };
}

// ------------------------------------------------------------------ read_document: the live page header

{
  const made = await call(cyJwt, 'create_project', { name: 'mcp-trial-page', private: true });
  check('a throwaway project is made', !made.isError, made.text);
  const P = made.data.project_id;
  const before = await call(cyJwt, 'read_document', { project: P, document: 'schematic' });
  check('read_document reads the new sheet', !before.isError && /\(paper "A4"\)/.test(before.data.text), before.text.slice(0, 300));
  const set = await call(cyJwt, 'apply_changes', { project: P, document: 'schematic', title: 'Page', edits: [{ op: 'set_page', paper: 'A2', title: 'Synthetic audio sheet', rev: 'B', company: 'Test fixture' }] });
  check('set_page A2 with a title applies', !set.isError, set.text);
  const ov = await call(cyJwt, 'get_design_overview', { project: P });
  check('get_design_overview shows A2 (594 x 420 mm) and the title', !ov.isError && /"page_mm":\[594\.0\d*,419\.9\d*\]/.test(ov.text) && /Synthetic audio sheet/.test(ov.text), ov.text.slice(0, 400));
  const after = await call(cyJwt, 'read_document', { project: P, document: 'schematic' });
  const t = after.data ? after.data.text : '';
  check('read_document has (paper "A2")', /\(paper "A2"\)/.test(t) && !/\(paper "A4"\)/.test(t), t.slice(0, 400));
  check('read_document has the title block', /\(title_block[^]*\(title "Synthetic audio sheet"\)[^]*\(rev "B"\)[^]*\(company "Test fixture"\)/.test(t), t.slice(0, 600));
  const order = ['(version', '(generator', '(uuid', '(paper', '(title_block', '(lib_symbols'].map((s) => t.indexOf(s));
  check('the header is in KiCad\'s order', order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1])), JSON.stringify(order));
  // a custom page and the title changed again: still the live one
  await call(cyJwt, 'apply_changes', { project: P, document: 'schematic', title: 'Page', edits: [{ op: 'set_page', paper: 'User', width: 500, height: 320, title: 'Renamed' }] });
  const t2 = (await call(cyJwt, 'read_document', { project: P, document: 'schematic' })).data.text;
  check('a User page and a new title are read back', /\(paper "User" 500 320\)/.test(t2) && /\(title "Renamed"\)/.test(t2) && !/Synthetic audio sheet/.test(t2), t2.slice(0, 400));
  // the board's header follows too (a page set on the board by the person in the editor): read_document stays parseable
  const brd = await call(cyJwt, 'read_document', { project: P, document: 'board' });
  check('the board still reads with its header', !brd.isError && /^\(kicad_pcb/.test(brd.data.text) && /\(paper "/.test(brd.data.text), brd.text.slice(0, 300));
  // sch.title and sch.page from a script (the way the report made it): read_document agrees
  const py = await call(cyJwt, 'run_python', { project: P, code: 'sch = project.schematic()\nsch.page("A1")\nsch.title("From a script", rev="C")\nprint("ok")' });
  if (py.isError && /Python is not available/.test(py.text)) console.log('SKIP  run_python (no Python runtime on this server)');
  else {
    check('a script sets page and title', !py.isError, py.text);
    const t3 = (await call(cyJwt, 'read_document', { project: P, document: 'schematic' })).data.text;
    check('read_document has the script\'s A1 page and title', /\(paper "A1"\)/.test(t3) && /\(title "From a script"\)/.test(t3) && /\(rev "C"\)/.test(t3), t3.slice(0, 400));
  }
}

// ------------------------------------------------------------------ run_python: an explicit PCB

{
  const made = await call(cyJwt, 'create_project', { name: 'mcp-trial-two-pcbs', private: true });
  const P = made.data.project_id;
  for (const name of ['Alpha', 'Beta']) check(`create_pcb ${name}`, !(await call(cyJwt, 'create_pcb', { project: P, name })).isError);
  // an earlier call works on Beta: a later script that names nothing must not land on Beta
  await call(cyJwt, 'list_components', { project: P, document: 'Beta/schematic' });
  const code = 'sch = project.schematic()\nprint("sheet", sch.path)\nsch.place("Device:R", ref="R1", value="1k")\nprint("refs", sch.refs())';
  const none = await call(cyJwt, 'run_python', { project: P, code, dry_run: true });
  check('run_python without pcb in a two-PCB project is refused and lists the PCBs', none.isError && /\d PCBs:/.test(none.text) && /"Alpha"/.test(none.text) && /"Beta"/.test(none.text) && /pcb:/.test(none.text), none.text);
  const bad = await call(cyJwt, 'run_python', { project: P, code, pcb: 'Gamma', dry_run: true });
  check('an unknown pcb is refused', bad.isError && /no PCB "Gamma"/.test(bad.text), bad.text);
  const clash = await call(cyJwt, 'run_python', { project: P, code, pcb: 'Alpha', document: 'Beta/Beta.kicad_sch', dry_run: true });
  check('pcb and a document in another PCB are refused', clash.isError && /is in PCB "Beta"/.test(clash.text), clash.text);
  const dry = await call(cyJwt, 'run_python', { project: P, code, pcb: 'alpha', dry_run: true });
  if (dry.isError && /Python is not available/.test(dry.text)) console.log('SKIP  run_python dry runs (no Python runtime on this server)');
  else {
    check('pcb "alpha" (any case) dry run works on Alpha', !dry.isError && /Alpha/.test(JSON.stringify(dry.data && dry.data.pcb)) && /refs \['R1'\]/.test(dry.text), dry.text);
    const nothing = await call(cyJwt, 'list_components', { project: P, document: 'Alpha/schematic' });
    check('the dry run changed nothing', !nothing.isError && !/R1/.test(nothing.text), nothing.text.slice(0, 300));
    const real = await call(cyJwt, 'run_python', { project: P, code, pcb: 'Beta' });
    check('a real run with pcb Beta draws on Beta only', !real.isError, real.text);
    const a = await call(cyJwt, 'list_components', { project: P, document: 'Alpha/schematic' });
    const b = await call(cyJwt, 'list_components', { project: P, document: 'Beta/schematic' });
    check('R1 is on Beta and not on Alpha', /R1/.test(b.text) && !/R1/.test(a.text), a.text.slice(0, 200) + ' | ' + b.text.slice(0, 200));
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
await db.end();
process.exit(fail ? 1 : 0);
