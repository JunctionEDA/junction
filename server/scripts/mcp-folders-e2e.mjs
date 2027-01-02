// End-to-end checks of the assistant's `folders` tool (src/mcp_folders.rs) over the real MCP endpoint: making,
// renaming, filling, deleting and restoring a project's folders, with a second client in the project's own document
// (as the Home tab of another person is) that must see each change as it happens.
//
//   - an empty folder shows at once, in a project that never had a document of its own too
//   - part studios and assemblies keep their id and history wherever they go
//   - a file found by its path (a board's 3D model, a sub-sheet) is not taken away from what uses it
//   - a PCB moves as one, takes its files' names along, and nothing else gets into its folder
//   - letter case, names a file system refuses, name clashes, a move that fails halfway leaves nothing half done
//   - the trash and back; a viewer may list and nothing more
//
// Run against a local server (see scripts/mcp-e2e.mjs):
//   E2E_PG_URL=… E2E_JWT_SECRET=testsecret [BASE=http://127.0.0.1:8099] node scripts/mcp-folders-e2e.mjs
import crypto from 'node:crypto';
import pg from 'pg';

const BASE = (process.env.BASE || process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + String(detail).slice(0, 700) : ''}`); ok ? pass++ : fail++; return ok; };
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
const ada = await user(9641, 'mcp-folders-ada'), bob = await user(9642, 'mcp-folders-bob');
await db.query(`DELETE FROM projects WHERE owner_id = ANY($1)`, [[ada, bob]]);
await db.query(`UPDATE users SET cad_enabled = true WHERE id = ANY($1)`, [[ada, bob]]);
const adaJwt = mintJwt(ada, 'mcp-folders-ada'), bobJwt = mintJwt(bob, 'mcp-folders-bob');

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
const api = async (path, body, token = adaJwt) => { const r = await fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) }); return { status: r.status, data: await r.json().catch(() => null) }; };
const rows = async (pid) => (await db.query(`SELECT id, path, doc_type FROM documents WHERE project_id = $1 ORDER BY path`, [pid])).rows;
const paths = async (pid) => (await rows(pid)).map((d) => d.path).filter((p) => !p.startsWith('.trash.collab/') && p !== 'project.jproj');
const until = async (what, ms = 4000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await what()) return true; await new Promise((r) => setTimeout(r, 25)); } return false; };

/** Another person's Home tab: a client in the project's own document that keeps its folder items as the web app does. */
async function watch(token, docId) {
  const items = new Map(), notices = [];
  const apply = (changes) => { for (const c of changes) {
    if (c.kind === 'ADDED') items.set(c.id, { ...c.item }); else if (c.kind === 'REMOVED') items.delete(c.id);
    else for (const p of c.props) if (items.has(c.id)) items.get(c.id)[p.path[0]] = p.value; } };
  const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws');
  await new Promise((resolve, reject) => {
    ws.onerror = reject;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', proto: 1, token, clientId: 'home-' + crypto.randomUUID(), linkToken: null, client: 'web' }));
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.type === 'hello_ok') ws.send(JSON.stringify({ type: 'join_doc', docId }));
      if (m.type === 'snapshot') resolve();
      if (m.type === 'op') apply(m.changes); if (m.type === 'ops') m.ops.forEach((o) => apply(o.changes));
      if (m.type === 'docs') notices.push(m);
    };
  });
  return { folders: () => [...items.values()].filter((i) => i.type === 'folder').map((i) => i.path).sort(), notices, close: () => ws.close() };
}

const made = await call(adaJwt, 'create_project', { name: 'mcp-folders-trial', private: true });
if (!check('a throwaway project is made', !made.isError, made.text)) process.exit(1);
const P = made.data.project_id, F = (args, token = adaJwt) => call(token, 'folders', { project: P, ...args });

// ------------------------------------------------------------------ an empty folder
{
  const initial = await F({ action: 'list' });
  check('the first PCB has its own folder', !initial.isError && initial.data.files_at_root === 0 && initial.data.folders.length === 1 &&
    initial.data.folders[0].pcb && initial.data.folders[0].path === 'mcp-folders-trial' && initial.data.folders[0].files === 3, initial.text);
  const first = await F({ action: 'create', path: 'Enclosure/Fasteners' });
  check('create makes a folder with its parents, in a project that had no document of its own', !first.isError && first.data.created === true && first.data.path === 'Enclosure/Fasteners', first.text);
  const l = await F({ action: 'list' });
  check('list shows it and its parent, both empty', l.data.folders.filter((f) => !f.pcb).map((f) => `${f.path}:${f.files}`).join() === 'Enclosure:0,Enclosure/Fasteners:0', l.text);
  const again = await F({ action: 'create', path: 'enclosure/FASTENERS' });
  check('making it again, in other letters, changes nothing and gives its real path', !again.isError && again.data.created === false && again.data.path === 'Enclosure/Fasteners', again.text);
  const got = await call(adaJwt, 'get_project', { project: P });
  check('get_project names the empty folder', JSON.stringify(got.data.empty_folders) === JSON.stringify(['Enclosure/Fasteners']), got.text.slice(0, 300));
}
const shellDoc = (await rows(P)).find((d) => d.doc_type === 'project_shell');
check('the project has one document of its own', !!shellDoc && (await rows(P)).filter((d) => d.doc_type === 'project_shell').length === 1);
await db.query(`INSERT INTO permissions (project_id, user_id, role, created_by) VALUES ($1, $2, 'editor', $3)`, [P, bob, ada]);
const home = await watch(bobJwt, shellDoc.id);
{
  const t0 = Date.now();
  await F({ action: 'create', path: 'Rev: A' });
  check('another person sees a new folder at once, with a name a file system takes', await until(() => home.folders().includes('Rev_ A')), home.folders());
  console.log(`      (${Date.now() - t0} ms from the call to the other screen)`);
  for (const bad of [{ action: 'create' }, { action: 'create', path: '../up' }, { action: 'create', path: '.trash.collab' }, { action: 'nope' }, { action: 'create', path: 'mcp-folders-trial/mcp-folders-trial.kicad_pro' }]) {
    const r = await F(bad); check(`refused: ${JSON.stringify(bad)}`, r.isError && !/server could not/.test(r.text), r.text);
  }
}

// ------------------------------------------------------------------ documents in and out
const studio = async (path) => { const r = await api(`/api/projects/${P}/docs`, { path, content: '{"junction":"part-studio","version":1,"items":[\n]}\n' }); if (r.status >= 300) throw new Error(`${path}: ${r.status} ${JSON.stringify(r.data)}`); return (await rows(P)).find((d) => d.path === path).id; };
{
  const lid = await studio('Lid.jpart'), box = await studio('Box.jpart'); await studio('Extra.jpart');
  await db.query(`INSERT INTO ops (doc_id, seq, author_id, client_id, client_op_id, changes) VALUES ($1, 1, $2, 'e2e', 'e2e-1', '[]')`, [lid, ada]);
  const r = await F({ action: 'move_documents', to: 'enclosure', documents: ['Lid.jpart', 'Box.jpart'] });
  check('two part studios go into a folder named in other letters', !r.isError && r.data.moved.map((m) => m.path).join() === 'Enclosure/Lid.jpart,Enclosure/Box.jpart', r.text);
  const now = await rows(P);
  check('they are the same documents, with their history', now.find((d) => d.path === 'Enclosure/Lid.jpart')?.id === lid && now.find((d) => d.path === 'Enclosure/Box.jpart')?.id === box && (await db.query('SELECT count(*)::int n FROM ops WHERE doc_id = $1', [lid])).rows[0].n === 1);
  check('the other person is told once for the whole move', await until(() => home.notices.some((n) => n.doc.path === 'Enclosure' && n.from === '2 files')) && new Set(home.notices.filter((n) => n.change === 'renamed').map((n) => n.n)).size === 1, JSON.stringify(home.notices.slice(-3)));
  const same = await F({ action: 'move_documents', to: 'Enclosure', documents: ['Enclosure/Lid.jpart'] });
  check('moving a document where it is changes nothing', !same.isError && same.data.moved.length === 0 && same.data.already_there[0] === 'Enclosure/Lid.jpart', same.text);
  const fresh = await F({ action: 'move_documents', to: 'Rev_ A', documents: ['Extra.jpart'] });
  check('a filled folder needs no empty-folder entry any more', !fresh.isError && await until(() => !home.folders().includes('Rev_ A')), home.folders());
  const back = await F({ action: 'move_documents', to: '', documents: ['Rev_ A/Extra.jpart'] });
  check('back to the root; the emptied folder is reported as gone', !back.isError && (await paths(P)).includes('Extra.jpart') && back.data.emptied.join() === 'Rev_ A', back.text);
  const near = await F({ action: 'move_documents', to: 'Enclosure', documents: ['extra.jpart'] });
  check('a near miss names the real document', near.isError && /Extra\.jpart/.test(near.text), near.text);
  await studio('Enclosure/Fasteners/Extra.jpart');
  const before = (await paths(P)).join();
  const clash = await F({ action: 'move_documents', to: 'Enclosure/Fasteners', documents: ['Enclosure/Lid.jpart', 'Extra.jpart'] });
  check('a name clash moves nothing at all', clash.isError && /two documents would be at/.test(clash.text) && (await paths(P)).join() === before, clash.text);
  for (const bad of [{ to: 'X' }, { to: 'X', documents: [] }, { documents: ['Extra.jpart'] }, { to: 'X', documents: ['mcp-folders-trial/mcp-folders-trial.kicad_pcb'] }, { to: 'X', documents: ['project.jproj'] }]) {
    const r = await F({ action: 'move_documents', ...bad }); check(`refused: move_documents ${JSON.stringify(bad)}`, r.isError && !/server could not/.test(r.text), r.text);
  }
}

// ------------------------------------------------------------------ files that are found by their path
{
  const board = (await rows(P)).find((d) => d.path.endsWith('.kicad_pcb'));
  const step = await fetch(`${BASE}/api/projects/${P}/docs`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adaJwt}` }, body: JSON.stringify({ path: 'models/usb-plug.step', content: 'ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n' }) });
  if (step.status >= 300) throw new Error('step upload: ' + step.status + ' ' + await step.text());
  const snap = (await db.query('SELECT seq, content FROM snapshots WHERE doc_id = $1 ORDER BY seq DESC LIMIT 1', [board.id])).rows[0];
  check('(the board has a stored file to read)', !!snap);
  await db.query(`INSERT INTO ops (doc_id, seq, author_id, client_id, client_op_id, changes) SELECT $1, GREATEST($2::bigint, COALESCE((SELECT max(seq) FROM ops WHERE doc_id = $1), 0)) + 1, $3, 'e2e', 'e2e-model', $4`,
    [board.id, snap ? snap.seq : 0, ada, JSON.stringify([{ id: crypto.randomUUID(), kind: 'ADDED', sexpr: '(footprint "x" (model "${KIPRJMOD}/models/usb-plug.step"))' }])]);
  const r = await F({ action: 'move_documents', to: 'Enclosure', documents: ['models/usb-plug.step'] });
  check('a 3D model a board uses is not taken away from it', r.isError && r.text.includes(board.path) && /models\/usb-plug\.step/.test(r.text) && (await paths(P)).includes('models/usb-plug.step'), r.text);
  const f = await F({ action: 'move', from: 'models', to: '3D' });
  check('nor by renaming its folder', f.isError && f.text.includes(board.path) && (await paths(P)).includes('models/usb-plug.step'), f.text);
  const forced = await F({ action: 'move', from: 'models', to: '3D', force: true });
  check('force moves it', !forced.isError && (await paths(P)).includes('3D/usb-plug.step'), forced.text);
}

// ------------------------------------------------------------------ folders as a whole
{
  await F({ action: 'create', path: 'Enclosure/Fasteners/Screws' });
  const r = await F({ action: 'move', from: 'enclosure', to: 'Case/Printed' });
  check('a folder moves with everything in it', !r.isError && r.data.moved.length === 3 && (await paths(P)).filter((p) => p.startsWith('Case/Printed/')).length === 3 && !(await paths(P)).some((p) => p.startsWith('Enclosure')), r.text);
  check('and its empty folders follow on the other screen', await until(() => home.folders().includes('Case/Printed/Fasteners/Screws') && !home.folders().some((p) => p.startsWith('Enclosure'))), home.folders());
  const cased = await F({ action: 'move', from: 'Case', to: 'CASE' });
  check('a rename that only changes the letters works', !cased.isError && (await paths(P)).includes('CASE/Printed/Lid.jpart') && await until(() => home.folders().includes('CASE/Printed/Fasteners/Screws')), cased.text);
  const self = await F({ action: 'move', from: 'CASE', to: 'case/Printed/Deeper' });
  check('a folder does not go into itself', self.isError && /into itself/.test(self.text), self.text);
  const onto = await F({ action: 'move', from: 'CASE/Printed/Fasteners', to: '3D' });
  check('nor onto a folder that has files', onto.isError && /already has/.test(onto.text), onto.text);
  const lost = await F({ action: 'move', from: 'Nowhere', to: 'X' });
  check('a folder that is not there is answered with the ones that are', lost.isError && /CASE\/Printed/.test(lost.text), lost.text);
  await F({ action: 'create', path: 'Spare' }); await F({ action: 'create', path: 'Spare too' });
  const e = await F({ action: 'move', from: 'Spare', to: 'Drawer' });
  check('an empty folder is renamed too', !e.isError && await until(() => home.folders().includes('Drawer') && !home.folders().includes('Spare') && home.folders().includes('Spare too')), home.folders());
}

// ------------------------------------------------------------------ a PCB moves as one
{
  const pcb = await call(adaJwt, 'create_pcb', { project: P, name: 'Main' });
  check('(a PCB beside the folders)', !pcb.isError, pcb.text);
  const ids = Object.fromEntries((await rows(P)).filter((d) => d.path.startsWith('Main/')).map((d) => [d.doc_type, d.id]));
  for (const [what, args] of [['a folder made in it', { action: 'create', path: 'Main/Notes' }], ['a document moved in', { action: 'move_documents', to: 'Main', documents: ['Extra.jpart'] }], ['a folder moved in', { action: 'move', from: 'Drawer', to: 'Main/Drawer' }],
    ['its board moved out', { action: 'move_documents', to: 'CASE', documents: ['Main/Main.kicad_pcb'] }], ['its folder deleted', { action: 'delete', path: 'Main' }]]) {
    const r = await F(args); check(`a PCB's folder is its own: ${what} is refused`, r.isError && /PCB/.test(r.text) && (await paths(P)).filter((p) => p.startsWith('Main/')).length === 3, r.text);
  }
  const l = await F({ action: 'list' });
  check('list marks it', l.data.folders.find((f) => f.path === 'Main')?.pcb === true, l.text);
  // Two boards use the same sheet name in different folders. Only an actual
  // link across folders should prevent the second PCB from being renamed.
  const first = 'mcp-folders-trial';
  const a = await api(`/api/projects/${P}/docs`, { path: `${first}/logic/power.kicad_sch` });
  const b = await api(`/api/projects/${P}/docs`, { path: 'Main/flight/power.kicad_sch' });
  const pending = async (kind, sexpr) => {
    const doc = (await rows(P)).find((d) => d.path === `${first}/${first}.${kind}`);
    await db.query(`INSERT INTO ops (doc_id, seq, author_id, client_id, client_op_id, changes)
      SELECT $1, GREATEST(COALESCE((SELECT max(seq) FROM snapshots WHERE doc_id = $1), 0), COALESCE((SELECT max(seq) FROM ops WHERE doc_id = $1), 0)) + 1, $2, 'e2e', $3, $4`,
    [doc.id, ada, crypto.randomUUID(), JSON.stringify([{ id: crypto.randomUUID(), kind: 'ADDED', sexpr }])]);
  };
  await pending('kicad_sch', '(sheet (property "Sheetfile" "logic/power.kicad_sch"))');
  await pending('kicad_pcb', '(footprint "x" (sheetfile "power.kicad_sch"))');
  const r = await F({ action: 'move', from: 'Main', to: 'Boards/Power' });
  const now = await rows(P);
  check('renamed, it takes its three files\' names along and they stay the same documents', !r.isError && ['kicad_pro', 'kicad_sch', 'kicad_pcb'].every((t) => now.find((d) => d.id === ids[t])?.path === `Boards/Power/Power.${t}`), r.text);
  check('the same-named sheets stay with their own PCBs', !r.isError && now.find((d) => d.id === a.data.docId)?.path === `${first}/logic/power.kicad_sch` &&
    now.find((d) => d.id === b.data.docId)?.path === 'Boards/Power/flight/power.kicad_sch', r.text);
  await pending('kicad_sch', '(sheet (property "Sheetfile" "../Boards/Power/flight/power.kicad_sch"))');
  const used = await F({ action: 'move', from: 'Boards/Power', to: 'Next' });
  check('a link from another PCB still blocks the move', used.isError && used.text.includes(`${first}/${first}.kicad_sch uses Boards/Power/flight/power.kicad_sch`) &&
    !used.text.includes(`${first}/${first}.kicad_pcb uses`) && (await paths(P)).includes('Boards/Power/flight/power.kicad_sch'), used.text);
}

// ------------------------------------------------------------------ the trash and back
{
  const before = await paths(P);
  const dry = await F({ action: 'delete', path: 'CASE', dry_run: true });
  check('dry_run says what would go and takes nothing', !dry.isError && dry.data.documents.length === 3 && (await paths(P)).join() === before.join(), dry.text);
  const whole = await F({ action: 'delete', path: 'Boards' });
  check('a folder with a whole PCB in it needs a yes', whole.isError && /Boards\/Power/.test(whole.text) && (await paths(P)).join() === before.join(), whole.text);
  const gone = await F({ action: 'delete', path: 'case' });
  check('delete takes the folder to the trash', !gone.isError && gone.data.removed.length === 3 && !!gone.data.batch && !(await paths(P)).some((p) => p.startsWith('CASE/')), gone.text);
  check('with its empty folders, on the other screen too', await until(() => !home.folders().some((p) => p.startsWith('CASE'))), home.folders());
  const back = await F({ action: 'restore', batch: gone.data.batch });
  check('restore puts every document back', !back.isError && (await paths(P)).join() === before.join(), back.text);
  const empty = await F({ action: 'delete', path: 'Drawer' });
  check('an empty folder goes without a batch', !empty.isError && empty.data.removed.length === 0 && !empty.data.batch && await until(() => !home.folders().includes('Drawer')), empty.text);
  const no = await F({ action: 'restore', batch: crypto.randomUUID() });
  check('a batch that is not there is refused', no.isError && /no batch/.test(no.text), no.text);
}

// ------------------------------------------------------------------ who may do what
{
  await db.query(`UPDATE permissions SET role = 'viewer' WHERE project_id = $1 AND user_id = $2`, [P, bob]);
  const before = await paths(P);
  const l = await F({ action: 'list' }, bobJwt);
  check('a viewer may list the folders', !l.isError && l.data.folders.some((f) => f.path === 'CASE/Printed'), l.text);
  for (const args of [{ action: 'create', path: 'Bobs' }, { action: 'move', from: 'CASE', to: 'Bobs' }, { action: 'move_documents', to: 'CASE', documents: ['Extra.jpart'] }, { action: 'delete', path: 'CASE' }, { action: 'delete', path: 'CASE', dry_run: true }]) {
    const r = await F(args, bobJwt); check(`a viewer cannot ${args.action}${args.dry_run ? ' (dry run)' : ''}`, r.isError && /view/.test(r.text) && (await paths(P)).join() === before.join(), r.text);
  }
  await db.query(`DELETE FROM permissions WHERE project_id = $1 AND user_id = $2`, [P, bob]);
  const out = await F({ action: 'list' }, bobJwt);
  check('somebody outside the project gets nothing', out.isError, out.text);
}

// ------------------------------------------------------------------ several at once
{
  const names = Array.from({ length: 12 }, (_, i) => `Shelf ${String(i + 1).padStart(2, '0')}`);
  const all = await Promise.all(names.map((n) => F({ action: 'create', path: n })));
  const l = await F({ action: 'list' });
  check('twelve folders made at the same moment are all there, once each', all.every((r) => !r.isError) && names.every((n) => l.data.folders.filter((f) => f.path === n).length === 1), l.text);
}

home.close();
await db.query(`DELETE FROM projects WHERE owner_id = ANY($1)`, [[ada, bob]]);
console.log(`\n${pass} passed, ${fail} failed`);
await db.end();
process.exit(fail ? 1 : 0);
