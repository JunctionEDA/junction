// End-to-end checks of copying and moving documents between projects (src/transfer.rs), over the HTTP route the web
// app uses and the assistant's `copy_to_project` tool, and of the copies made with the same code ("Make a copy" of a
// project, Duplicate).
//
//   - an assembly brings its parts and what those are made from; in the copy everything names the copies, in every
//     stored file and every edit of the history, and nothing names the first project
//   - a part held to a point of its history is copied with that point, whatever else of the history is left out
//   - a move keeps the document: its id, history and comments; whoever had it open through the old project and may
//     not see the new one is put out of it at once
//   - what something else still uses is copied and not taken; a move that breaks something is refused with the names
//   - who may do what: viewers, commenters, a project that lets nobody copy, somebody else's project, branches
//   - what the target has already is used; two at once do not both take a name
//
// Run against a local server (see scripts/mcp-e2e.mjs):
//   E2E_PG_URL=… E2E_JWT_SECRET=testsecret [BASE=http://127.0.0.1:8099] node scripts/transfer-e2e.mjs
import crypto from 'node:crypto';
import pg from 'pg';

const BASE = (process.env.BASE || process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : ''}`); ok ? pass++ : fail++; return ok; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function mintJwt(sub, login) {
  const now = Math.floor(Date.now() / 1000); const head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64({ sub, login, iat: now, exp: now + 7200 });
  return `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`;
}
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL, ssl: false });
await db.connect();
const q = async (sql, args = []) => (await db.query(sql, args)).rows;
const user = async (gid, login) => (await q(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $2) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [gid, login]))[0].id;
const ada = await user(9651, 'transfer-ada'), bob = await user(9652, 'transfer-bob'), cyd = await user(9653, 'transfer-cyd');
await q(`DELETE FROM projects WHERE owner_id = ANY($1)`, [[ada, bob, cyd]]);
await q(`UPDATE users SET cad_enabled = true WHERE id = ANY($1)`, [[ada, bob, cyd]]);
const jwt = { ada: mintJwt(ada, 'transfer-ada'), bob: mintJwt(bob, 'transfer-bob'), cyd: mintJwt(cyd, 'transfer-cyd') };

const api = async (path, body, who = 'ada', method = 'POST') => {
  const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${jwt[who]}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, data: await r.json().catch(() => null) };
};
let rpcId = 0;
async function call(who, name, args) {
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${jwt[who]}`, 'mcp-protocol-version': '2025-06-18' },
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
const until = async (what, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await what()) return true; await new Promise((r) => setTimeout(r, 25)); } return false; };

/** A project with nothing in it, not even the PCB a new project starts with. */
const project = async (name, who = ada) => (await q(`INSERT INTO projects (owner_id, name) VALUES ($1, $2) RETURNING id`, [who, name]))[0].id;
const share = (p, u, role) => q(`INSERT INTO permissions (project_id, user_id, role, created_by) VALUES ($1, $2, $3, $4)`, [p, u, role, ada]);
const docs = async (p) => Object.fromEntries((await q(`SELECT id, path FROM documents WHERE project_id = $1 AND path NOT LIKE '.trash.collab/%' ORDER BY path`, [p])).filter((d) => d.path !== 'project.jproj').map((d) => [d.path, d.id]));
const paths = async (p) => Object.keys(await docs(p));
const add = async (p, path, content, who = 'ada') => {
  const r = await api(`/api/projects/${p}/docs`, { path }, who);
  if (r.status >= 300) throw new Error(`${path}: ${r.status} ${JSON.stringify(r.data)}`);
  const up = await fetch(`${BASE}/api/docs/${r.data.docId}/snapshots?seq=0`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', authorization: `Bearer ${jwt[who]}` }, body: content });
  if (up.status >= 300) throw new Error(`${path}: ${up.status} ${await up.text()}`);
  return r.data.docId;
};
const text = (kind, items) => `{"junction":"${kind}","version":1,"items":[\n${items.map((i) => JSON.stringify(i)).join(',\n')}\n]}\n`;
const studio = (...sources) => text('part-studio', sources.map((s, i) => ({ id: `d${i}`, type: 'feature', order: `a${i}`, name: `Derived ${i}`, featureType: 'derived', params: typeof s === 'string' ? { source: s } : s })));
const part = (id, source, x = 0) => ({ id, type: 'instance', order: id, name: id, source: { kind: 'part', body: 'b1', ...source }, transform: [1, 0, 0, x, 0, 1, 0, 0, 0, 0, 1, 0] });
/** Everything stored of a document, as one text: each stored file and each edit. */
const everything = async (doc) => {
  const seqs = (await q(`SELECT seq FROM snapshots WHERE doc_id = $1 ORDER BY seq`, [doc])).map((r) => r.seq);
  const files = [];
  for (const s of seqs) files.push((await api(`/api/docs/${doc}/at/${s}`, undefined, 'ada', 'GET')).data?.file || `no file at ${s}`);
  return files.join('\n') + '\n' + (await q(`SELECT changes::text AS t FROM ops WHERE doc_id = $1 ORDER BY seq`, [doc])).map((r) => r.t).join('\n');
};

/** A client in a document, as an open tab is. */
async function socket(who) {
  const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws'), seen = [];
  const s = {
    seen, ws,
    send: (m) => ws.send(JSON.stringify(m)),
    of: (type, docId) => seen.filter((m) => m.type === type && (!docId || m.docId === docId)),
    join: async (docId) => { s.send({ type: 'join_doc', docId }); await until(() => s.of('snapshot', docId).length || s.of('error', docId).length); return s.of('snapshot', docId)[0]; },
    op: (docId, changes, baseSeq = 0) => { const id = crypto.randomUUID(); s.send({ type: 'op', docId, clientOpId: id, baseSeq, changes }); return id; },
    close: () => ws.close(),
  };
  await new Promise((resolve, reject) => {
    ws.onerror = reject;
    ws.onmessage = (ev) => { const m = JSON.parse(ev.data); seen.push(m); if (m.type === 'hello_ok') resolve(); };
    ws.onopen = () => s.send({ type: 'hello', proto: 1, token: jwt[who], clientId: `tab-${crypto.randomUUID()}`, linkToken: null, client: 'web' });
  });
  return s;
}

// ------------------------------------------------------------------ the first project: an assembly and its parts
const A = await project('transfer source'), B = await project('transfer target');
await share(A, bob, 'editor'); await share(A, cyd, 'viewer');
const profile = await add(A, 'Shapes/Profile.jpart', studio());
const old = await add(A, 'Shapes/Old profile.jpart', studio());
const lid = await add(A, 'Lid.jpart', studio(old));
const base = await add(A, 'Base.jpart', studio());
const spare = await add(A, 'Spare.jpart', studio());
const rig = await add(A, 'Rig.jasm', text('assembly', [part('i1', { docId: base })]));
const caseDoc = await add(A, 'Case.jasm', text('assembly', [part('i1', { docId: lid }), part('i2', { docId: base })]));
const bobTab = await socket('bob');
await bobTab.join(lid); await bobTab.join(caseDoc);
// edits as a person makes them: the lid is made from another profile now, and the case holds the lid to how it was at 1
const said = async (doc, changes) => { const id = bobTab.op(doc, changes); await until(() => bobTab.seen.some((m) => (m.type === 'ack' || m.type === 'op_ack' || m.type === 'op') && m.clientOpId === id)); };
await said(lid, [{ id: 'note', kind: 'ADDED', typeName: 'note', item: { id: 'note', type: 'note', text: 'first' } }]);
await said(lid, [{ id: 'd0', kind: 'MODIFIED', typeName: 'feature', props: [{ path: ['params', 'source'], value: profile }] }]);
await said(caseDoc, [{ id: 'i1', kind: 'MODIFIED', typeName: 'instance', props: [{ path: ['source'], value: { kind: 'part', docId: lid, body: 'b1', version: '1' } }] }]);
await said(caseDoc, [{ id: 'i3', kind: 'ADDED', typeName: 'instance', item: part('i3', { docId: spare }) }]);
await said(caseDoc, [{ id: 'i3', kind: 'REMOVED', typeName: 'instance' }]);
check('the source is as it should be', (await q(`SELECT count(*)::int AS n FROM ops WHERE doc_id = ANY($1)`, [[lid, caseDoc]]))[0].n === 5, await q(`SELECT doc_id, seq, changes FROM ops WHERE doc_id = ANY($1)`, [[lid, caseDoc]]));
await api(`/api/docs/${lid}/comments`, { body: 'Too thin here', xNm: 0, yNm: 0 });
const comments = (await q(`SELECT count(*)::int AS n FROM comments WHERE doc_id = $1`, [lid]))[0].n;

// ------------------------------------------------------------------ copying with the whole history
{
  const dry = await api(`/api/projects/${A}/docs/transfer`, { to: B, documents: ['Case.jasm'], dry_run: true });
  const want = ['Base.jpart>Base.jpart', 'Case.jasm>Case.jasm', 'Lid.jpart>Lid.jpart', 'Shapes/Old profile.jpart>Shapes/Old profile.jpart', 'Shapes/Profile.jpart>Shapes/Profile.jpart'];
  check('a dry run lists the assembly, its parts, and what they are and were made from', dry.status === 200 && dry.data.documents.map((d) => `${d.from}>${d.path}`).sort().join() === want.join() && dry.data.documents[0].from === 'Case.jasm' && dry.data.documents.every((d) => d.action === 'copy'), dry.data);
  check('it says why each one comes along', dry.data.documents.find((d) => d.from === 'Shapes/Old profile.jpart').because === 'Lid.jpart uses it' && !dry.data.documents[0].because, dry.data);
  check('and changes nothing', (await paths(B)).length === 0);
  const fresh = await api(`/api/projects/${A}/docs/transfer`, { documents: ['Case.jasm'], dry_run: true });
  check('a dry run needs no project to go into: what a new one would get', fresh.status === 200 && fresh.data.documents.length === 5 && fresh.data.to.project === null, fresh.data);
  const watcher = await socket('ada'); await q(`SELECT 1`);
  const r = await call('ada', 'copy_to_project', { project: 'transfer source', to_project: 'transfer target', documents: ['Case.jasm'] });
  check('the assistant copies it by the projects\' names', !r.isError && r.data.ok && r.data.history === true && /\/p\/.*\/edit$/.test(r.data.to.url), r.text);
  watcher.close();
  const b = await docs(B), ids = { [lid]: b['Lid.jpart'], [base]: b['Base.jpart'], [profile]: b['Shapes/Profile.jpart'], [old]: b['Shapes/Old profile.jpart'], [caseDoc]: b['Case.jasm'] };
  check('five new documents', Object.keys(b).sort().join() === ['Base.jpart', 'Case.jasm', 'Lid.jpart', 'Shapes/Old profile.jpart', 'Shapes/Profile.jpart'].join() && Object.entries(ids).every(([a, c]) => c && a !== c), b);
  check('the source has all it had', (await paths(A)).length === 7);
  for (const [from, to] of [[lid, ids[lid]], [caseDoc, ids[caseDoc]]]) {
    const was = await everything(from), now = await everything(to);
    let expect = was; for (const [x, y] of Object.entries(ids)) expect = expect.split(x).join(y);
    // the spare part was only ever named in the middle of the history: it is no part of the case, and its id stays
    check(`every stored file and edit of the copy names the copies (${from === lid ? 'the lid' : 'the case'})`, now === expect && now !== was, { now: now.slice(0, 500), expect: expect.slice(0, 500) });
  }
  const o = await q(`SELECT o.seq, o.author_id, o.created_at = p.created_at AS then FROM ops o JOIN ops p ON p.doc_id = $2 AND p.seq = o.seq WHERE o.doc_id = $1 ORDER BY o.seq`, [ids[caseDoc], caseDoc]);
  check('edits keep their numbers, their authors and their times', o.length === 3 && o.every((x) => x.author_id === bob && x.then), o);
  const tab = await socket('ada'); const snap = await tab.join(ids[caseDoc]);
  const all = JSON.stringify(snap);
  check('it opens with its edits', !!snap && all.includes(ids[lid]) && !all.includes(lid), all);
  const at = await api(`/api/docs/${ids[lid]}/at/1`, undefined, 'ada', 'GET');
  check('the point the case holds the lid to is there, naming the old profile\'s copy', at.status === 200 && JSON.stringify(at.data).includes(ids[old]) && !JSON.stringify(at.data).includes(old), at.data);
  // an edit of the copy goes to the copy
  const id = tab.op(ids[lid], []); tab.close(); void id;
  check('comments stay with the first project', (await q(`SELECT count(*)::int AS n FROM comments WHERE doc_id = $1`, [ids[lid]]))[0].n === 0 && comments === 1);

  const twice = await call('ada', 'copy_to_project', { project: A, to_project: B, documents: ['Case.jasm'] });
  check('a second copy finds the parts there already and copies the assembly alone', !twice.isError && twice.data.documents.filter((d) => d.action === 'copy').map((d) => d.path).join() === 'Case 2.jasm' && twice.data.documents.filter((d) => d.action === 'reuse').length === 4, twice.text);
  const c2 = (await docs(B))['Case 2.jasm'];
  check('and it uses those', (await everything(c2)).includes(ids[base]) && !(await everything(c2)).includes(base));
  // once a part there is changed it is another part
  await q(`INSERT INTO ops (doc_id, seq, author_id, client_id, client_op_id, changes) VALUES ($1, 1, $2, 'e2e', 'e2e-x', '[{"id":"n","kind":"ADDED","typeName":"note","item":{"id":"n","type":"note"}}]')`, [ids[base], ada]);
  const third = await call('ada', 'copy_to_project', { project: A, to_project: B, documents: ['Case.jasm'], folder: 'third', history: false });
  check('a part that was changed there is not taken for the same one', !third.isError && third.data.history === false && third.data.documents.find((d) => d.from === 'Base.jpart').path === 'third/Base.jpart', third.text);
  const t = await docs(B);
  const n = await q(`SELECT (SELECT count(*)::int FROM ops WHERE doc_id = $1) AS ops, (SELECT count(*)::int FROM snapshots WHERE doc_id = $1) AS snaps`, [t['third/Case.jasm']]);
  check('without the history a copy still reads the same', n[0].snaps === 1 && !(await everything(t['third/Case.jasm'])).includes(base) && (await everything(t['third/Case.jasm'])).includes(t['third/Base.jpart']), n);
}

// ------------------------------------------------------------------ who may
{
  const mine = await project('transfer cyd', cyd);
  const r = await call('cyd', 'copy_to_project', { project: A, to_project: mine, documents: ['Case.jasm'] });
  check('a viewer copies into a project of their own, as it is now', !r.isError && r.data.history === false && (await paths(mine)).length === 5, r.text);
  const d = await docs(mine);
  const at = await q(`SELECT (SELECT count(*)::int FROM ops WHERE doc_id = $1) AS n`, [d['Lid.jpart']]);
  const lidAt1 = await api(`/api/docs/${d['Lid.jpart']}/at/1`, undefined, 'cyd', 'GET');
  check('with the point the case holds its lid to', lidAt1.status === 200 && JSON.stringify(lidAt1.data).includes(d['Shapes/Old profile.jpart']), { at, lidAt1: lidAt1.data });
  const m = await call('cyd', 'copy_to_project', { project: A, to_project: mine, documents: ['Lid.jpart'], move: true });
  check('a viewer may not move', m.isError && /only view/.test(m.text), m.text);
  const mh = await api(`/api/projects/${A}/docs/transfer`, { to: mine, documents: ['Lid.jpart'], move: true }, 'cyd');
  check('nor over the route', mh.status === 403 && mh.data.error === 'source_read_only', mh.data);
  const into = await api(`/api/projects/${mine}/docs/transfer`, { to: A, documents: ['Case.jasm'] }, 'cyd');
  check('nobody puts anything in a project they may only view', into.status === 403 && into.data.error === 'target_read_only', into.data);
  const unseen = await api(`/api/projects/${A}/docs/transfer`, { to: mine, documents: ['Lid.jpart'] }, 'bob');
  check('somebody else\'s private project is not there', unseen.status === 404, unseen.data);
  const outside = await api(`/api/projects/${mine}/docs/transfer`, { to: A, documents: ['Case.jasm'] }, 'bob');
  check('nor can anything be taken from one', outside.status === 404, outside.data);
  await q(`UPDATE projects SET viewers_can_copy = false WHERE id = $1`, [A]);
  const no = await api(`/api/projects/${A}/docs/transfer`, { to: mine, documents: ['Lid.jpart'] }, 'cyd');
  check('an owner who lets viewers copy nothing is heard', no.status === 403 && no.data.error === 'copy_disabled', no.data);
  await q(`UPDATE projects SET viewers_can_copy = true WHERE id = $1`, [A]);
  for (const [body, why] of [[{ documents: ['Lid.jpart'] }, /which project/], [{ to: A, documents: ['Lid.jpart'] }, /Duplicate/], [{ to: B }, /name the documents/], [{ to: B, documents: ['lid.jpart'] }, /did you mean/], [{ to: B, folders: ['Nope'] }, /no folder/], [{ to: B, documents: ['Lid.jpart'], folder: '../x' }, /not a folder/]]) {
    const x = await api(`/api/projects/${A}/docs/transfer`, body);
    check(`refused: ${JSON.stringify(body)}`.replace(A, 'A').replace(B, 'B'), x.status === 400 && why.test(x.data.message), x.data);
  }
}

// ------------------------------------------------------------------ moving
{
  const C = await project('transfer moved to');
  const refused = await call('ada', 'copy_to_project', { project: A, to_project: C, documents: ['Lid.jpart'], move: true });
  check('a part something uses is not taken away', refused.isError && /Case\.jasm uses Lid\.jpart/.test(refused.text) && (await paths(C)).length === 0, refused.text);
  const plan = await api(`/api/projects/${A}/docs/transfer`, { to: C, documents: ['Lid.jpart'], move: true, dry_run: true });
  check('a dry run of it says what stands in the way', plan.status === 200 && plan.data.blocked.join() === 'Case.jasm uses Lid.jpart', plan.data);

  // people in it: an editor of this project alone, and somebody who only looks
  const viewer = await socket('cyd'); await viewer.join(lid); await viewer.join(base);
  const owner = await socket('ada'); await owner.join(caseDoc);
  const r = await api(`/api/projects/${A}/docs/transfer`, { to: C, documents: ['Case.jasm'], move: true });
  const act = r.data?.documents && Object.fromEntries(r.data.documents.map((d) => [d.from, d.action]));
  check('the case moves with its lid and the profiles; the base, which the rig uses too, is copied', r.status === 200 && JSON.stringify(act) === JSON.stringify({ 'Case.jasm': 'move', 'Base.jpart': 'copy', 'Lid.jpart': 'move', 'Shapes/Old profile.jpart': 'move', 'Shapes/Profile.jpart': 'move' }), r.data);
  const c = await docs(C);
  check('the moved ones are the same documents', c['Case.jasm'] === caseDoc && c['Lid.jpart'] === lid && c['Shapes/Profile.jpart'] === profile && c['Base.jpart'] !== base, c);
  check('what stays is the rig, the base and the spare part', (await paths(A)).join() === 'Base.jpart,Rig.jasm,Spare.jpart', await paths(A));
  check('the moved case places the copy of the base', JSON.stringify((await api(`/api/docs/${caseDoc}/at/head`, undefined, 'ada', 'GET')).data).includes(c['Base.jpart']));
  check('and whoever has it open sees that as an edit', await until(() => owner.of('op', caseDoc).some((m) => JSON.stringify(m.changes).includes(c['Base.jpart']))), owner.seen.slice(-3));
  check('its history and comments came with it', (await q(`SELECT count(*)::int AS n FROM ops WHERE doc_id = $1`, [caseDoc]))[0].n === 4 && (await q(`SELECT count(*)::int AS n FROM comments WHERE doc_id = $1`, [lid]))[0].n === 1);
  check('a viewer of the first project is put out of the lid', await until(() => viewer.of('error', lid).some((m) => m.code === 'permission_denied')), viewer.seen.slice(-4));
  check('but not out of the base, which stayed', viewer.of('error', base).length === 0);
  const before = (await q(`SELECT count(*)::int AS n FROM ops WHERE doc_id = $1`, [lid]))[0].n;
  bobTab.seen.length = 0;
  bobTab.op(lid, [{ id: 'note', kind: 'REMOVED', typeName: 'note' }]);
  check('an editor of the first project can no longer change it', await until(() => bobTab.of('error', lid).length > 0) && (await q(`SELECT count(*)::int AS n FROM ops WHERE doc_id = $1`, [lid]))[0].n === before, bobTab.seen);
  check('nor read it', (await api(`/api/docs/${lid}/at/head`, undefined, 'bob', 'GET')).status === 404 || (await api(`/api/docs/${lid}/at/head`, undefined, 'bob', 'GET')).status === 403);
  const tell = await socket('bob'); const j = await tell.join(lid);
  check('nor open it again', !j && tell.of('error', lid).length === 1, tell.seen);
  viewer.close(); owner.close(); tell.close();

  const forced = await call('ada', 'copy_to_project', { project: A, to_project: C, documents: ['Base.jpart'], move: true, force: true });
  check('with force it goes, and what is left without it is said', !forced.isError && forced.data.left_without.join() === 'Rig.jasm uses Base.jpart' && forced.data.documents[0].path === 'Base 2.jpart' && (await docs(C))['Base 2.jpart'] === base, forced.text);
  const back = await call('ada', 'copy_to_project', { project: C, to_project: A, documents: ['Base 2.jpart'], move: true });
  check('and back', !back.isError && (await docs(A))['Base 2.jpart'] === base, back.text);
  void rig;
}

// ------------------------------------------------------------------ versions, releases and branches of the first project
{
  const S = await project('transfer kept'), T = await project('transfer kept to');
  const p1 = await add(S, 'One.jpart', studio()), p2 = await add(S, 'Two.jpart', studio());
  const v = await api(`/api/projects/${S}/versions`, { name: 'before' });
  const count = async () => { const l = await api(`/api/projects/${S}/versions`, undefined, 'ada', 'GET'); return (l.data.versions || l.data).find((x) => x.name === 'before').docs.length; };
  check('a version holds both', v.status < 300 && await count() === 2, v.data);
  await q(`INSERT INTO project_releases (project_id, revision, version_id, created_by) SELECT $1, 'A', id, $2 FROM versions WHERE project_id = $1`, [S, ada]).catch(async (e) => check('a release is made', false, e.message));
  const held = await api(`/api/projects/${S}/docs/transfer`, { to: T, documents: ['One.jpart'], move: true });
  check('what a release holds is not moved', held.status === 409 && /release A holds One\.jpart/.test(held.data.message), held.data);
  const copy = await api(`/api/projects/${S}/docs/transfer`, { to: T, documents: ['One.jpart'] });
  check('but it can be copied', copy.status === 200, copy.data);
  const force = await api(`/api/projects/${S}/docs/transfer`, { to: T, documents: ['One.jpart'], move: true, force: true });
  check('or moved all the same', force.status === 200 && (await docs(T))['One 2.jpart'] === p1, force.data);
  check('the version of the first project no longer shows it', await count() === 1);
  const vid = (await q(`SELECT id FROM versions WHERE project_id = $1`, [S]))[0].id;
  const restored = await api(`/api/projects/${S}/versions/${vid}/restore`, {});
  check('and restoring that version leaves it alone', restored.status === 200 && restored.data.docs.every((d) => (d.docId || d.doc_id || d) !== p1), restored.data);
  void p2;
  const br = await api(`/api/projects/${S}/branches`, { name: 'try' });
  const branch = br.data && (br.data.id || br.data.projectId || (br.data.branch || {}).id);
  if (check('a branch is made', br.status < 300 && !!branch, br.data)) {
    const m = await api(`/api/projects/${branch}/docs/transfer`, { to: T, documents: ['Two.jpart'], move: true });
    check('nothing is moved out of a branch', m.status === 400 && /branch keeps/.test(m.data.message), m.data);
    const c = await api(`/api/projects/${branch}/docs/transfer`, { to: T, documents: ['Two.jpart'] });
    check('but copied from one', c.status === 200, c.data);
    const g = await api(`/api/projects/${S}/docs/transfer`, { to: T, documents: ['Two.jpart'], move: true, force: true });
    check('to a branch, what left its main line was deleted there', g.status === 200 && (await q(`SELECT count(*)::int AS n FROM branch_docs b JOIN documents d ON d.id = b.doc_id WHERE d.project_id = $1`, [branch]))[0].n === 0, g.data);
  }
}

// ------------------------------------------------------------------ a PCB
{
  const S = await project('transfer board'), T = await project('transfer board to');
  await add(S, 'Main/Main.kicad_pro', '{"meta":{"filename":"Main.kicad_pro"}}');
  await add(S, 'Main/Main.kicad_sch', '(kicad_sch (version 20250114) (generator "e2e") (uuid "11111111-2222-4333-8444-555555555555") (paper "A4"))');
  const step = 'ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n';
  await add(S, 'models/usb.step', step); await add(S, 'models/other.step', step + '\n');
  const board = await add(S, 'Main/Main.kicad_pcb', '(kicad_pcb (version 20241229) (generator "e2e") (footprint "USB" (layer "F.Cu") (model "${KIPRJMOD}/../models/usb.step")))');
  await add(S, 'Enclosure/Case.jpart', text('part-studio', [{ id: 'b', type: 'feature', order: 'a', name: 'Board', featureType: 'board', params: { board } }]));
  const r = await call('ada', 'copy_to_project', { project: S, to_project: T, folders: ['Enclosure'] });
  check('an enclosure brings its board\'s whole PCB and the 3D model that finds by path', !r.isError && (await paths(T)).join() === 'Enclosure/Case.jpart,Main/Main.kicad_pcb,Main/Main.kicad_pro,Main/Main.kicad_sch,models/usb.step', r.text);
  const t = await docs(T);
  check('and is made round the copy', (await everything(t['Enclosure/Case.jpart'])).includes(t['Main/Main.kicad_pcb']) && !(await everything(t['Enclosure/Case.jpart'])).includes(board));
  const again = await call('ada', 'copy_to_project', { project: S, to_project: T, documents: ['Main/Main.kicad_sch'], folder: 'Second' });
  check('a file of a PCB stands for all of it', !again.isError && ['Second/Main/Main.kicad_pcb', 'Second/Main/Main.kicad_pro', 'Second/Main/Main.kicad_sch', 'Second/models/usb.step'].every((p) => again.data.documents.some((d) => d.path === p)), again.text);
  const inside = await api(`/api/projects/${S}/docs/transfer`, { to: T, documents: ['models/other.step'], folder: 'Main' });
  check('nothing goes into another PCB\'s folder', inside.status === 400 && /PCB's own folder/.test(inside.data.message), inside.data);
}

// ------------------------------------------------------------------ "Make a copy" and Duplicate
{
  const S = await project('transfer whole');
  const one = await add(S, 'Set/Lid.jpart', studio()), two = await add(S, 'Shape.jpart', studio());
  const asm = await add(S, 'Set/Case.jasm', text('assembly', [part('i1', { docId: one, version: '1' }), part('i2', { docId: two })]));
  await q(`INSERT INTO ops (doc_id, seq, author_id, client_id, client_op_id, changes) SELECT $1, s, $2, 'e2e', 'e2e-' || s, jsonb_build_array(jsonb_build_object('id', 'n' || s, 'kind', 'ADDED', 'typeName', 'note', 'item', jsonb_build_object('id', 'n' || s, 'type', 'note'))) FROM generate_series(1, 3) s`, [one, ada]);
  const dup = await api(`/api/projects/${S}/duplicate`, { folder: 'Set', to: 'Set 2' });
  const d = await docs(S);
  const copy = await everything(d['Set 2/Case.jasm']);
  check('a duplicated folder\'s assembly places the folder\'s own copies, and what is outside it as before', dup.status === 200 && copy.includes(d['Set 2/Lid.jpart']) && !copy.includes(one) && copy.includes(two), copy);
  const at = await api(`/api/docs/${d['Set 2/Lid.jpart']}/at/1`, undefined, 'ada', 'GET');
  check('a lid held to a point is held to the same one in the copy', at.status === 200 && at.data.seq === 1 && at.data.ops.length === 1, at.data);
  const alone = await api(`/api/projects/${S}/duplicate`, { docId: asm, path: 'Set/Case copy.jasm' });
  check('an assembly duplicated alone keeps the parts it had', alone.status === 200 && (await everything((await docs(S))['Set/Case copy.jasm'])).includes(one), alone.data);
  const clone = await api(`/api/projects/${S}/clone`, {});
  const k = clone.data && await docs(clone.data.projectId);
  const text2 = k && await everything(k['Set/Case.jasm']);
  check('a copy of the project reads from itself', clone.status === 200 && Object.keys(k).length === 6 && text2.includes(k['Set/Lid.jpart']) && text2.includes(k['Shape.jpart']) && !text2.includes(one) && !text2.includes(two), clone.data);
  const kat = await api(`/api/docs/${k['Set/Lid.jpart']}/at/1`, undefined, 'ada', 'GET');
  check('with the point its assembly is held to, and its last edit', kat.status === 200 && kat.data.seq === 1 && JSON.stringify((await api(`/api/docs/${k['Set/Lid.jpart']}/at/head`, undefined, 'ada', 'GET')).data).includes('n3'), kat.data);
}

// ------------------------------------------------------------------ two at once
{
  const S = await project('transfer race'), T = await project('transfer race to');
  await add(S, 'One.jpart', studio());
  const all = await Promise.all(Array.from({ length: 6 }, () => call('ada', 'copy_to_project', { project: S, to_project: T, documents: ['One.jpart'] })));
  const ok = all.filter((r) => !r.isError).length, got = await paths(T);
  check('six copies at once: each is made whole or refused in words, never half', got.length === ok && ok >= 1 && all.filter((r) => r.isError).every((r) => /try again/.test(r.text)), all.map((r) => r.text));
}

bobTab.close();
await q(`DELETE FROM projects WHERE owner_id = ANY($1)`, [[ada, bob, cyd]]);
await db.end();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
