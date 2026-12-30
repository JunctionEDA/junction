// End-to-end test of the comments that are pinned to nothing: about a project as a whole (on no document), and about
// a whole document.  Over HTTP, over /mcp and with two clients listening on their documents' sockets:
//
//   - who may write one and read it (the project's roles), replies, tasks, resolving, editing, deleting
//   - they are no pin: a client that asks for a document's comments, or listens for `comment`, never gets one, since
//     the released desktop apps draw a pin at x, y for every thread they are given
//   - they outlive the project's documents, work in a project without any, and go with the project
//   - add_comment with only a project, or only a document; list_comments for the whole project, in order
//
// Run against a LOCAL server and a THROWAWAY database (see mcp-e2e.mjs for the setup):
//   E2E_BASE=… E2E_PG_URL=… E2E_JWT_SECRET=… node project-comments-e2e.mjs
import crypto from 'node:crypto';
import pg from 'pg';
import { setCad } from './cad-setting.mjs';

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? ' — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 600) : ''}`); ok ? pass++ : fail++; return ok; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const mint = (sub, login) => { const now = Math.floor(Date.now() / 1000); const h = b64({ alg: 'HS256', typ: 'JWT' }), b = b64({ sub, login, iat: now, exp: now + 3600 }); return `${h}.${b}.${crypto.createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url')}`; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { for (let t = 0; t < ms; t += 50) { if (fn()) return true; await sleep(50); } return !!fn(); };

pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL }); await db.connect();
const IDS = [-9411, -9412, -9413, -9414];
const mkUser = async (gh, login) => (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $2) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [gh, login])).rows[0].id;
await db.query(`DELETE FROM projects WHERE owner_id IN (SELECT id FROM users WHERE github_id = ANY($1))`, [IDS]);
const who = {}; for (const [i, n] of ['ada', 'bob', 'vic', 'eve'].entries()) who[n] = mint(await mkUser(IDS[i], `pcmt-${n}`), `pcmt-${n}`);
await setCad(BASE, who.ada);

const http = async (tok, method, url, body) => {
  const r = await fetch(BASE + url, { method, headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch { /* none */ } return { status: r.status, j };
};
let rpcId = 0;
const rpc = async (tok, method, params) => { const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${tok}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) }); return (await r.json()).result; };
/** Call a tool: `d` its answer, `err` the words of a refusal. */
const tool = async (tok, name, args) => { const r = await rpc(tok, 'tools/call', { name, arguments: args }); const text = (r.content.find((c) => c.type === 'text') || {}).text || ''; let d = null; try { d = JSON.parse(text); } catch { /* words */ } return r.isError ? { err: text, d: null } : { err: null, d }; };

// a project with a sheet, a board and a part studio; bob may comment, vic may look, eve is a stranger
const name = `pcmt-${Date.now().toString(36)}`;
const made = await tool(who.ada, 'create_project', { name, private: true });
const P = made.d && made.d.project_id; if (!P) { console.error('no project', made.err || JSON.stringify(made.d)); process.exit(1); }
for (const n of ['Lid', 'Old']) await tool(who.ada, 'cad_create_part_studio', { project: P, name: n });
const docs = (await db.query(`SELECT id, path, doc_type FROM documents WHERE project_id = $1 ORDER BY path`, [P])).rows;
const sch = docs.find((d) => d.doc_type === 'kicad_sch'), pcb = docs.find((d) => d.doc_type === 'kicad_pcb'), lid = docs.find((d) => d.path === 'Lid.jpart'), old = docs.find((d) => d.path === 'Old.jpart');
for (const [n, role] of [['bob', 'commenter'], ['vic', 'viewer']]) { const link = (await http(who.ada, 'POST', `/api/projects/${P}/links`, { role })).j; await http(who[n], 'POST', `/api/join/${link.token}`); }
const onProject = `/api/projects/${P}/comments`;
const listOn = async (doc, all = false) => (await http(who.ada, 'GET', `/api/docs/${doc.id}/comments${all ? '?all=true' : ''}`)).j.comments;

/** A client with one document open, as an editor is: what it is told. */
async function listen(doc, clientId) {
  const got = []; const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws');
  await new Promise((resolve, reject) => {
    ws.onerror = reject; ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', proto: 1, token: who.vic, clientId, linkToken: null, client: 'web' }));
    ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.type === 'hello_ok') ws.send(JSON.stringify({ type: 'join_doc', docId: doc.id })); if (m.type === 'doc_info') resolve(); got.push(m); };
  });
  const of = (type) => got.filter((m) => m.type === type);
  return { of, clear: () => { got.length = 0; }, close: () => ws.close() };
}
const onSheet = await listen(sch, 'pcmt-sheet'), onBoard = await listen(pcb, 'pcmt-board');

try {
  // ---------------------------------------------------------------- HTTP: who, and what it is
  const a = await http(who.ada, 'POST', onProject, { body: 'Ship the first ten by March?' });
  check('a comment needs a project and words, no document and no place', a.status === 200 && a.j.docId === null && a.j.projectId === P && a.j.anchor === null && a.j.parentId === null && a.j.authorLogin === 'pcmt-ada', a);
  const b = await http(who.bob, 'POST', onProject, { body: 'Who orders the enclosures?', task: { assignee: 'pcmt-ada', due: '2027-01-15' } });
  check('a commenter may write one, as a task too', b.status === 200 && b.j.task && b.j.task.assignee === 'pcmt-ada' && b.j.task.due === '2027-01-15', b);
  const v = await http(who.vic, 'POST', onProject, { body: 'x' }), e = await http(who.eve, 'POST', onProject, { body: 'x' }), n = await http(null, 'POST', onProject, { body: 'x' });
  check('a viewer, a stranger and nobody may not', v.status === 403 && v.j.error === 'comment_denied' && e.status === 403 && [401, 403].includes(n.status), [v, e, n]);
  const seen = await http(who.vic, 'GET', onProject);
  check('a viewer reads them; a stranger does not', seen.status === 200 && seen.j.comments.filter((c) => c.projectId === P).length === 2 && (await http(who.eve, 'GET', onProject)).status === 403, seen);
  check('a place or an anchor is refused, not dropped', (await http(who.ada, 'POST', onProject, { body: 'x', x: 5, y: 5 })).status === 400 && (await http(who.ada, 'POST', onProject, { body: 'x', anchor: { kind: 'net', id: 'GND' } })).status === 400);
  check('and so is no text', (await http(who.ada, 'POST', onProject, { body: '  ' })).status === 400);
  check('everyone with a document of the project open is told, on their own document', await until(() => onSheet.of('project_comment').length >= 2 && onBoard.of('project_comment').length >= 2)
    && onSheet.of('project_comment').every((m) => m.docId === sch.id && m.projectId === P) && onBoard.of('project_comment')[0].docId === pcb.id && onBoard.of('project_comment')[0].comment.action === 'added' && onBoard.of('project_comment')[0].comment.comment.id === a.j.id, onSheet.of('project_comment'));

  // ---------------------------------------------------------------- replies, tasks, resolving
  const r = await http(who.bob, 'POST', onProject, { body: 'April is safer.', parentId: a.j.id });
  check('a reply is in the thread, on no document', r.status === 200 && r.j.parentId === a.j.id && r.j.docId === null && r.j.projectId === P, r);
  check('a reply to a reply is refused', (await http(who.ada, 'POST', onProject, { body: 'x', parentId: r.j.id })).status === 400);
  check('a document has no such thread to reply to', (await http(who.ada, 'POST', `/api/docs/${sch.id}/comments`, { body: 'x', parentId: a.j.id })).status === 400);
  const moved = await http(who.ada, 'PATCH', `/api/comments/${b.j.id}`, { task: { state: 'done' } });
  check('its task moves along; done resolves it', moved.status === 200 && moved.j.task.state === 'done' && moved.j.resolved === true && moved.j.projectId === P, moved);
  check('anyone who can comment resolves and reopens it, a viewer does not', (await http(who.bob, 'PATCH', `/api/comments/${a.j.id}`, { resolved: true })).j.resolved === true && (await http(who.bob, 'PATCH', `/api/comments/${a.j.id}`, { resolved: false })).j.resolved === false && (await http(who.vic, 'PATCH', `/api/comments/${a.j.id}`, { resolved: true })).status === 403);
  check('its author edits the words, nobody else', (await http(who.ada, 'PATCH', `/api/comments/${a.j.id}`, { body: 'Ship the first ten by April?' })).j.body === 'Ship the first ten by April?' && (await http(who.bob, 'PATCH', `/api/comments/${a.j.id}`, { body: 'x' })).status === 403);
  check('it cannot be given a pin', (await http(who.ada, 'PATCH', `/api/comments/${a.j.id}`, { x: 10, y: 10 })).status === 400);
  const gone = (await http(who.bob, 'POST', onProject, { body: 'never mind' })).j;
  check('its author deletes it; a stranger does not', (await http(who.eve, 'DELETE', `/api/comments/${gone.id}`)).status === 403 && (await http(who.bob, 'DELETE', `/api/comments/${gone.id}`)).status === 200);
  check('and the others are told', await until(() => [onSheet, onBoard].every((c) => c.of('project_comment').some((m) => m.comment.action === 'deleted' && m.comment.comment.id === gone.id && m.comment.comment.projectId === P))));

  // ---------------------------------------------------------------- about a whole document; and no pin anywhere
  onSheet.clear(); onBoard.clear();
  const w = await http(who.bob, 'POST', `/api/docs/${pcb.id}/comments`, { body: 'Too tight for the fab as a whole.', anchor: { kind: 'document' }, x: 900, y: 900 });
  check('a comment about a whole document is on it, at no place', w.status === 200 && w.j.docId === pcb.id && w.j.anchor.kind === 'document' && w.j.x === 0 && w.j.y === 0 && w.j.projectId === null, w);
  const wr = await http(who.ada, 'POST', onProject, { body: 'Then six layers.', parentId: w.j.id });
  check('a reply over the project goes where its thread is', wr.status === 200 && wr.j.docId === pcb.id && wr.j.parentId === w.j.id, wr);
  const pin = await http(who.bob, 'POST', `/api/docs/${pcb.id}/comments`, { body: 'Move this.', x: 1000000, y: 2000000 });
  await until(() => onBoard.of('comment').length > 0);
  check('a pinned comment is news on its document alone, as it was', onBoard.of('comment').length === 1 && onBoard.of('comment')[0].comment.comment.id === pin.j.id && onSheet.of('comment').length === 0, onBoard.of('comment'));
  check('one without a pin never comes as `comment`', await until(() => onBoard.of('project_comment').length === 2 && onSheet.of('project_comment').length === 2) && onBoard.of('project_comment').every((m) => m.comment.comment.docId === pcb.id), onBoard.of('project_comment'));
  const plain = await listOn(pcb), all = await listOn(pcb, true);
  check('a client that asks for a document\'s comments gets only the pinned ones', plain.length === 1 && plain[0].id === pin.j.id && (await listOn(sch)).length === 0, plain);
  check('asked for all, the whole document\'s come with their replies; the project\'s do not', all.map((c) => c.id).join() === [w.j.id, wr.j.id, pin.j.id].join(), all.map((c) => c.id));
  check('a thread on the whole document stays without a pin, a pinned one keeps it', (await http(who.ada, 'PATCH', `/api/comments/${w.j.id}`, { x: 5, y: 5 })).status === 400 && (await http(who.ada, 'PATCH', `/api/comments/${pin.j.id}`, { anchor: { kind: 'document' } })).status === 400 && (await http(who.ada, 'PATCH', `/api/comments/${pin.j.id}`, { x: 3000000 })).j.x === 3000000);

  // another project's thread is not reachable from here
  const other = (await tool(who.bob, 'create_project', { name: `${name}-other`, private: true })).d.project_id;
  const theirs = (await http(who.bob, 'POST', `/api/projects/${other}/comments`, { body: 'elsewhere' })).j;
  check('a reply through another project is refused', (await http(who.ada, 'POST', onProject, { body: 'x', parentId: theirs.id })).status === 404);

  // ---------------------------------------------------------------- the tools
  const listed = (await rpc(who.ada, 'tools/list', {})).tools, def = (x) => listed.find((t) => t.name === x).inputSchema.required.join();
  check('the tools ask for no document', def('add_comment') === 'project,text' && def('list_comments') === 'project', [def('add_comment'), def('list_comments')]);
  const m1 = await tool(who.bob, 'add_comment', { project: name, text: 'From the assistant: the BOM has no second source.' });
  check('add_comment with only a project is about the project', !m1.err && m1.d.about === 'the whole project' && !m1.d.document && m1.d.x === undefined, m1);
  const m2 = await tool(who.bob, 'add_comment', { project: P, document: sch.path, text: 'This sheet needs splitting.' });
  check('with only a document it is about that document, and says so', !m2.err && m2.d.document === sch.path && m2.d.about === 'the whole document' && /no pin/.test(m2.d.note), m2);
  const m3 = await tool(who.bob, 'add_comment', { project: P, document: 'Lid.jpart', text: 'Print this one in PETG.', task: { assignee: 'pcmt-ada' } });
  check('a part studio takes one too, as a task', !m3.err && m3.d.document === 'Lid.jpart' && m3.d.task.assignee === 'pcmt-ada', m3);
  const m4 = await tool(who.bob, 'add_comment', { project: P, document: sch.path, x: 50, y: 60, text: 'Pinned here.' });
  check('a place still pins it', !m4.err && m4.d.x === 50 && m4.d.y === 60 && !m4.d.about, m4);
  const m5 = await tool(who.ada, 'add_comment', { project: P, reply_to: m1.d.id, text: 'Two are on the list now.' }), m6 = await tool(who.ada, 'add_comment', { project: P, reply_to: m4.d.id, text: 'Seen.' });
  check('a reply needs only the thread, wherever that is', !m5.err && m5.d.about === 'the whole project' && !m6.err && m6.d.document === sch.path, [m5, m6]);
  const w1 = await tool(who.ada, 'add_comment', { project: P, reply_to: m1.d.id, document: sch.path, text: 'x' });
  check('a reply on the wrong document says how to do it', /Leave document out/.test(w1.err || ''), w1);
  const w2 = await tool(who.ada, 'add_comment', { project: P, ref: 'R1', text: 'x' }), w3 = await tool(who.ada, 'add_comment', { project: P, document: sch.path, x: 5, text: 'x' }), w4 = await tool(who.ada, 'add_comment', { project: P, document: 'Lid.jpart', x: 5, y: 5, text: 'x' });
  check('a place without its document, half a place, and a place on a 3D part are each explained', /name it in document/.test(w2.err || '') && /x and y together/.test(w3.err || '') && /is neither/.test(w4.err || ''), [w2.err, w3.err, w4.err]);
  const w5 = await tool(who.vic, 'add_comment', { project: P, text: 'x' }), w6 = await tool(who.ada, 'add_comment', { project: P, document: 'nope.kicad_sch', text: 'x' });
  check('a viewer\'s assistant is refused, and a document that is not there named', /only view/.test(w5.err || '') && /no document "nope/.test(w6.err || ''), [w5.err, w6.err]);

  const L = await tool(who.vic, 'list_comments', { project: P }), T = L.d.comments;
  const heads = T.map((c) => c.document || c.about);
  check('list_comments without a document: the project\'s first, then each document\'s, named', !L.err && L.d.count === T.length && L.d.about_the_project === 2 && heads.slice(0, 2).every((x) => x === 'the whole project') && T.slice(2).every((c) => c.document)
    && JSON.stringify(heads.slice(2)) === JSON.stringify([...heads.slice(2)].sort((x, y) => docs.findIndex((d) => d.path === x) - docs.findIndex((d) => d.path === y))), heads);
  check('no thread without a pin has a position, every pinned one does', T.filter((c) => c.about).every((c) => c.x === undefined && c.y === undefined) && T.filter((c) => !c.about).every((c) => typeof c.x === 'number'), T);
  check('threads come with their replies', T.find((c) => c.id === a.j.id).replies.length === 1 && T.find((c) => c.id === m1.d.id).replies[0].text === 'Two are on the list now.' && T.find((c) => c.id === w.j.id).replies.length === 1);
  check('a resolved one is left out unless asked for', !T.some((c) => c.id === b.j.id) && (await tool(who.vic, 'list_comments', { project: P, include_resolved: true })).d.comments.some((c) => c.id === b.j.id && c.resolved && c.about === 'the whole project'));
  const tasks = (await tool(who.vic, 'list_comments', { project: P, tasks: true, assignee: '@pcmt-ada' })).d.comments;
  check('the open tasks of the whole project in one list', tasks.length === 1 && tasks[0].id === m3.d.id && tasks[0].document === 'Lid.jpart', tasks);
  const one = await tool(who.vic, 'list_comments', { project: P, document: sch.path });
  check('with a document, that document\'s alone', !one.err && one.d.document === sch.path && one.d.comments.map((c) => c.id).join() === [m2.d.id, m4.d.id].join() && one.d.comments[0].about === 'the whole document' && one.d.comments[1].x === 50, one);
  const done = await tool(who.bob, 'resolve_comment', { project: P, comment_id: m1.d.id });
  check('resolve_comment closes a project-wide thread', !done.err && done.d.resolved === true && !(await tool(who.vic, 'list_comments', { project: P })).d.comments.some((c) => c.id === m1.d.id), done);
  // a face of the part, as the CAD editor pins it: x and y hold a point of the model, not millimetres
  const face = (await http(who.ada, 'POST', `/api/docs/${lid.id}/comments`, { body: 'Sharp edge.', x: 10000 * 2 ** 26 + (5000 + 2 ** 25), y: 3000, anchor: { kind: 'item', id: 'face:f1', label: 'Face of Extrude 1', item: 'b1' } })).j;
  const onLid = (await tool(who.ada, 'list_comments', { project: P })).d.comments.find((c) => c.id === face.id);
  check('a comment on a face of a part is given at its point of the model', onLid && onLid.on === 'Face of Extrude 1' && JSON.stringify(onLid.point) === '[10,5,3]' && onLid.x === undefined, onLid);

  // in a team's project it is in the team's log, which its webhooks are sent from (comment.created)
  const team = (await http(who.ada, 'POST', '/api/teams', { name: `${name} team` })).j;
  await db.query('UPDATE projects SET team_id = $1 WHERE id = $2', [team.id, P]);
  const logged = (await http(who.ada, 'POST', onProject, { body: 'For the log.' })).j;
  const row = (await db.query(`SELECT target, meta FROM team_audit WHERE team_id = $1 AND action = 'comment.create'`, [team.id])).rows[0];
  check('a team project\'s log has it, with no document', row && row.target === String(logged.id) && row.meta.project === P && row.meta.doc === null && row.meta.body === 'For the log.', row || team);
  await db.query('UPDATE projects SET team_id = NULL WHERE id = $1', [P]); await db.query('DELETE FROM teams WHERE id = $1', [team.id]);

  // ---------------------------------------------------------------- without documents
  const wide = async () => (await http(who.ada, 'GET', onProject)).j.comments.filter((c) => c.projectId).length;
  const before = await wide();
  await tool(who.bob, 'add_comment', { project: P, document: 'Old', text: 'Superseded by the lid.' });
  const names = async () => (await tool(who.ada, 'list_comments', { project: P })).d.comments.map((c) => c.document);
  const had = (await names()).includes('Old.jpart'), del = await http(who.ada, 'DELETE', `/api/docs/${old.id}`);
  check('deleting a document takes its own comments and leaves the project\'s', had && del.status === 200 && !(await names()).includes('Old.jpart') && (await wide()) === before, del);
  await db.query(`DELETE FROM documents WHERE project_id = $1 AND doc_type LIKE 'kicad%'`, [P]);
  check('a project with only 3D documents', !(await tool(who.bob, 'add_comment', { project: P, text: 'Only the lid is left.' })).err && (await wide()) === before + 1 && (await tool(who.vic, 'list_comments', { project: P })).d.comments.some((c) => c.document === 'Lid.jpart'));
  await db.query(`DELETE FROM documents WHERE project_id = $1`, [P]);
  const bare = await tool(who.bob, 'add_comment', { project: P, text: 'Nothing here yet.' });
  check('a project with no document at all', !bare.err && (await wide()) === before + 2 && (await tool(who.vic, 'list_comments', { project: P })).d.comments.every((c) => c.about === 'the whole project'), bare);
  await http(who.ada, 'DELETE', `/api/projects/${P}`);
  check('in the project\'s trash they are out of reach', (await http(who.bob, 'PATCH', `/api/comments/${a.j.id}`, { resolved: true })).status >= 403 && (await db.query(`SELECT count(*)::int n FROM comments WHERE project_id = $1`, [P])).rows[0].n > 0);
  await http(who.ada, 'DELETE', `/api/projects/${P}?permanent=true`);
  check('and they go with the project', (await db.query(`SELECT count(*)::int n FROM comments WHERE project_id = $1`, [P])).rows[0].n === 0);
} finally {
  onSheet.close(); onBoard.close();
  await db.query(`DELETE FROM projects WHERE owner_id IN (SELECT id FROM users WHERE github_id = ANY($1))`, [IDS]).catch(() => {});
  await db.query(`DELETE FROM users WHERE github_id = ANY($1)`, [IDS]).catch(() => {});
  await db.end();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
