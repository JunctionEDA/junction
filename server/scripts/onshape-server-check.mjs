// The server's side of the Onshape link (src/onshape.rs) against the stand-in (fake-onshape.mjs): accounts and their
// sign-in, making and removing a link, what the sync uses, the webhook, call counting and limits, automatic sync.
// It starts the stand-in, one or two servers and a small stand-in for the headless editor (KC_NODE), and stops them.
//
//   KC_SERVER_BIN=target/debug/kicad-collab-server E2E_PG_URL=postgres://postgres:test@127.0.0.1:5432/onshape_check \
//     node scripts/onshape-server-check.mjs [part …]          (parts: account link sync errors oauth auto remove; default all)
//
// The database is a throwaway one: the server makes its tables, the script adds its own people.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(process.env.KC_SERVER_BIN || path.join(HERE, '../target/debug/kicad-collab-server'));
const PG_URL = process.env.E2E_PG_URL;
if (!PG_URL || !fs.existsSync(BIN)) { console.error('E2E_PG_URL (a throwaway database) and KC_SERVER_BIN (a built server) are required.'); process.exit(2); }
const PORT = Number(process.env.E2E_PORT || 8112), FAKE = Number(process.env.E2E_FAKE_PORT || PORT + 1), PORT2 = PORT + 2;
const BASE = `http://127.0.0.1:${PORT}`, SECRET = 'onshape-check', OS = `http://127.0.0.1:${FAKE}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'onshape-check-')), LOG = path.join(TMP, 'runs.log'), CTL = path.join(TMP, 'control.json');
const QUIET = 1, GAP = 3, RETRY = 2;
const want = process.argv.slice(2), part = (n) => !want.length || want.includes(n);

let pass = 0, fail = 0; const secrets = new Set(['fakeAccessAda', 'fakeSecretAda', 'fakeAccessFred', 'fakeSecretFred', 'fakeAccessRita', 'fakeSecretRita', 'rig-client-secret']);
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail !== '' ? ' - ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 600) : ''}`); if (ok) pass++; else fail++; return ok; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000, step = 150) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(step); } };

// ---------------------------------------------------------------- a stand-in for the headless editor: it does what a sync does, without a board
const HOST = path.join(TMP, 'host.mjs');
fs.writeFileSync(HOST, `#!${process.execPath}
import fs from 'node:fs'; import readline from 'node:readline';
const LOG = ${JSON.stringify(LOG)}, CTL = ${JSON.stringify(CTL)};
const say = (o) => fs.appendFileSync(LOG, JSON.stringify(o) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const q = JSON.parse(line), a = q.args, ctl = fs.existsSync(CTL) ? JSON.parse(fs.readFileSync(CTL, 'utf8')) : {};
  const at = '/api/projects/' + a.project + '/onshape/' + a.link, api = async (m, p, b) => { const r = await fetch(q.base + at + p, { method: m, headers: { authorization: 'Bearer ' + q.token, ...(b ? { 'content-type': 'application/json' } : {}) }, body: b ? JSON.stringify(b) : undefined }); const j = await r.json(); if (!r.ok) throw new Error(j.message); return j; };
  say({ t: Date.now(), what: 'start', user: q.user.login, pid: process.pid, args: a });
  let out;
  try {
    if (ctl.delay) await new Promise((r) => setTimeout(r, ctl.delay));
    if (ctl.fail) throw new Error(ctl.fail);
    if (a.do === 'enclosure') out = { ok: true, result: { text: 'Brought the enclosure in.', tab: a.tab, type: a.type } };
    else {
      const st = await api('GET', '/state'); let state = st.state, sent = 0;
      if (a.check) await api('POST', '/read');
      if (a.send && !ctl.same) { state = { ...state, seq: (state.seq || 1) + 1 }; await api('POST', '/data', { text: JSON.stringify({ ...state.board, seq: state.seq }), seq: state.seq }); await api('POST', '/read', { seq: state.seq }); sent = 1; }
      const put = await api('PUT', '/state', { state, rev: st.rev, ...(ctl.waiting !== undefined ? { waiting: ctl.waiting } : {}) });
      out = { ok: true, result: { text: sent ? 'Sent 1 change to Onshape.' : 'Nothing to send.', sent, rev: put.rev } };
    }
  } catch (e) { out = { ok: false, error: e.message }; }
  say({ t: Date.now(), what: 'end', user: q.user.login, ok: out.ok, args: a });
  process.stdout.write(JSON.stringify({ id: q.id, ...out }) + '\\n');
});
`, { mode: 0o755 });
const runs = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const control = (o) => fs.writeFileSync(CTL, JSON.stringify(o));

// ---------------------------------------------------------------- the processes (gone with this one, however it ends)
const kids = [];
function run(cmd, args, env, name) { const out = fs.openSync(path.join(TMP, name + '.log'), 'w'), k = spawn(cmd, args, { env, stdio: ['ignore', out, out] }); k.name = name; kids.push(k); return k; }
const stop = (k) => new Promise((r) => { if (k.exitCode !== null || k.signalCode) return r(); k.once('exit', r); k.kill('SIGTERM'); setTimeout(() => k.kill('SIGKILL'), 3000).unref(); });
const server = (port, extra = {}) => run(BIN, [], { PATH: process.env.PATH, HOME: process.env.HOME, GITHUB_CLIENT_ID: 'rig', GITHUB_CLIENT_SECRET: 'rig', DATABASE_URL: PG_URL, JWT_SECRET: SECRET, PUBLIC_URL: `http://127.0.0.1:${port}`, SITE_URL: BASE,
  PORT: String(port), KC_BIND_ADDR: '127.0.0.1', KC_DEV_LOGIN: '1', KC_NODE: HOST, KC_ONSHAPE_TEST_BASE: OS, KC_ONSHAPE_QUIET_S: String(QUIET), KC_ONSHAPE_MIN_GAP_S: String(GAP), KC_ONSHAPE_RETRY_S: String(RETRY),
  ONSHAPE_CLIENT_ID: 'rig-client', ONSHAPE_CLIENT_SECRET: 'rig-client-secret', RUST_LOG: 'info,sqlx=warn', ...extra }, `server-${port}`);
const up = (url) => until(async () => { try { return (await fetch(url)).ok; } catch { return false; } }, 60000, 200);
let ended = false; const end = async (code) => { if (ended) return; ended = true; await Promise.all(kids.map(stop)); if (!process.env.KEEP) fs.rmSync(TMP, { recursive: true, force: true }); else console.log('kept', TMP); process.exit(code); };
process.on('SIGINT', () => end(130)); process.on('SIGTERM', () => end(143)); process.on('exit', () => kids.forEach((k) => k.kill('SIGKILL')));

run(process.execPath, [process.env.KC_FAKE_ONSHAPE || path.join(HERE, 'fake-onshape.mjs'), '--port', String(FAKE)], process.env, 'fake');
let main = server(PORT);
if (!(await up(`${OS}/__test/state`)) || !(await up(`${BASE}/healthz`))) { console.error('the stand-in or the server did not start:', fs.readFileSync(path.join(TMP, `server-${PORT}.log`), 'utf8').slice(-2000), fs.readFileSync(path.join(TMP, 'fake.log'), 'utf8').slice(-2000)); await end(1); }

const os_ = async (p, b) => { const r = await fetch(`${OS}/__test/${p}`, b === undefined ? {} : { method: 'POST', body: JSON.stringify(b) }); const j = await r.json(); if (!r.ok) throw new Error(`${p}: ${JSON.stringify(j)}`); return j; };
const osUsed = async (login) => (await os_('state')).users.find((u) => u.login === login).used;
const osCalls = async () => (await os_('calls')).filter((c) => c.path.startsWith('/api/'));

// ---------------------------------------------------------------- people, a project, a board
const db = new pg.Client({ connectionString: PG_URL }); await db.connect(); pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const mint = (sub, login) => { const now = Math.floor(Date.now() / 1000), h = b64({ alg: 'HS256', typ: 'JWT' }), b = b64({ sub, login, iat: now, exp: now + 7200 }); return `${h}.${b}.${crypto.createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url')}`; };
const person = async (gh, login) => { await db.query('DELETE FROM projects WHERE owner_id IN (SELECT id FROM users WHERE github_id = $1)', [gh]); await db.query('DELETE FROM onshape_accounts WHERE user_id IN (SELECT id FROM users WHERE github_id = $1)', [gh]); await db.query('DELETE FROM onshape_calls WHERE user_id IN (SELECT id FROM users WHERE github_id = $1)', [gh]);
  const id = (await db.query('INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id', [gh, login, login[0].toUpperCase() + login.slice(1)])).rows[0].id; return { id, login, tok: mint(id, login) }; };
const ann = await person(-9401, 'os-ann'), bob = await person(-9402, 'os-bob'), vic = await person(-9403, 'os-vic'), eve = await person(-9404, 'os-eve');
const answers = [];
const call = async (who, method, url, body) => {
  const r = await fetch(BASE + url, { method, headers: { ...(who ? { Authorization: `Bearer ${who.tok}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  const t = await r.text(); answers.push(t); let j = null; try { j = JSON.parse(t); } catch { /* none */ } return { status: r.status, j, t };
};
const BOARD = { format: 'junction-board/1', seq: 1, board: 'link-check', origin: [100, 92], pcb: { key: 'BOARD', t: 1.6, edge: [[40, 0], [40, 30], [0, 30], [0, 0]] }, cutouts: [], holes: [{ key: 'h1#1', name: 'H1', x: 3.5, y: 3.5, d: 3.2, plated: false }],
  parts: [{ key: 'u1', name: 'U1', x: 20, y: 15, rot: 30, side: 'top', h: 1.6, edge: [[2, -2], [2, 2], [-2, 2], [-2, -2]] }], keepouts: [], notes: [] };
const STATE = { v: 1, seq: 1, origin: [100, 92], board: BOARD };
async function project(name) {
  const j = (await call(ann, 'POST', '/api/projects/blank', { name })).j, id = j.projectId || j.id || (j.project && j.project.id);
  let docs = (await call(ann, 'GET', `/api/projects/${id}`)).j.documents || []; let pcb = docs.find((d) => /\.kicad_pcb$/.test(d.path));
  if (!pcb) { const r = await db.query("SELECT id FROM documents WHERE project_id = $1 AND doc_type = 'kicad_pcb'", [id]); pcb = r.rows[0] && { docId: r.rows[0].id }; }
  await db.query('UPDATE projects SET public = false WHERE id = $1', [id]);
  return { id, doc: pcb && (pcb.docId || pcb.id) };
}
let clock = 0;
/** An edit of the board as the server stores one. */
const edit = async (p, typeName = 'FOOTPRINT') => { const head = (await db.query('SELECT GREATEST(COALESCE((SELECT max(seq) FROM ops WHERE doc_id = $1), 0), COALESCE((SELECT max(seq) FROM snapshots WHERE doc_id = $1), 0)) AS h', [p.doc])).rows[0].h; await db.query('INSERT INTO ops (doc_id, seq, author_id, client_id, client_op_id, changes) VALUES ($1, $2, $3, $4, $5, $6)', [p.doc, head + 1, ann.id, 'check', `check-${process.pid}-${++clock}`, JSON.stringify([{ id: 'x', kind: 'MODIFIED', typeName }])]); };
const linkBody = (p, target, options) => ({ docId: p.doc, name: 'link-check', target, data: JSON.stringify(BOARD), state: STATE, ...(options ? { options } : {}) });
const keys = (who, name, more = {}) => call(who, 'PUT', '/api/me/onshape/keys', { accessKey: `fakeAccess${name}`, secretKey: `fakeSecret${name}`, ...more });
const linkOf = async (who, p) => (await call(who, 'GET', `/api/projects/${p.id}/onshape?doc=${p.doc}`)).j;
const P = await project('onshape-check');
if (!P.id || !P.doc) { console.error('no project with a board', P); await end(1); }
await call(ann, 'POST', `/api/projects/${P.id}/invites`, { login: vic.login, role: 'viewer' }); await call(ann, 'POST', `/api/projects/${P.id}/invites`, { login: bob.login, role: 'editor' });

if (part('account')) {
  console.log('\nThe account');
  let r = await call(ann, 'GET', '/api/me/onshape');
  check('nobody is connected at first', r.status === 200 && r.j.account === null && r.j.oauth === true, r);
  check('a stranger without a session gets nothing', (await call(null, 'GET', '/api/me/onshape')).status === 401);
  r = await keys(ann, 'Ada', { secretKey: 'wrong' });
  check('wrong keys are refused with onshape_signin', r.status === 409 && r.j.error === 'onshape_signin' && (await call(ann, 'GET', '/api/me/onshape')).j.account === null, r);
  for (const base of ['http://cad.onshape.com', 'https://onshape.com.evil.example', 'https://evil.example', 'https://cad.onshape.com:8443', 'https://me:pw@cad.onshape.com', 'https://onshape.com', 'ftp://cad.onshape.com'])
    { r = await keys(ann, 'Ada', { baseUrl: base }); check(`the address ${base} is refused`, r.status === 400, r); }
  const before = await osUsed('ada');
  r = await keys(ann, 'Ada', { allowance: 5000 });
  check('right keys connect the account', r.status === 200 && r.j.account.kind === 'keys' && r.j.account.name === 'Ada Lovelace' && r.j.account.allowance === 5000 && r.j.account.usedYear === 1 && r.j.account.usedToday === 1 && r.j.account.problem === null, r);
  check('that took one call', (await osUsed('ada')) === before + 1);
  const row = (await db.query('SELECT sealed FROM onshape_accounts WHERE user_id = $1', [ann.id])).rows[0].sealed;
  check('the keys are sealed in the database', !row.includes('fakeAccessAda') && !row.includes('fakeSecretAda') && row.length > 30);
  r = await call(ann, 'PATCH', '/api/me/onshape', { allowance: 2500 }); check('the yearly number can be changed', r.status === 200 && r.j.account.allowance === 2500, r);
  r = await call(ann, 'PATCH', '/api/me/onshape', { allowance: 0 }); check('a yearly number of 0 is refused', r.status === 400, r);
  r = await call(eve, 'PATCH', '/api/me/onshape', { allowance: 10 }); check('a number without an account is onshape_signin', r.status === 409 && r.j.error === 'onshape_signin', r);
} else await keys(ann, 'Ada');

let L = null;
if (part('link')) {
  console.log('\nMaking a link');
  const url = `/api/projects/${P.id}/onshape/link`;
  check('a viewer cannot link', (await call(vic, 'POST', url, linkBody(P, { new: { public: false } }))).status === 403);
  const eves = [await call(eve, 'POST', url, linkBody(P, { new: { public: false } })), await call(eve, 'GET', `/api/projects/${P.id}/onshape?doc=${P.doc}`)]; check('a stranger does not see the project', eves.every((x) => x.status === 404), eves);
  let r = await call(bob, 'POST', url, linkBody(P, { new: { public: false } })); check('without an account: onshape_signin', r.status === 409 && r.j.error === 'onshape_signin', r);
  await keys(bob, 'Fred');
  r = await call(bob, 'POST', url, linkBody(P, { new: { public: false } })); check('a free plan and a private document: onshape_public_only', r.status === 409 && r.j.error === 'onshape_public_only', r);
  check('nothing was made', (await os_('state')).documents.length === 0);
  for (const [what, target] of [['no target', {}], ['a version of a document', { url: `https://cad.onshape.com/documents/${'a'.repeat(24)}/v/${'b'.repeat(24)}/e/${'c'.repeat(24)}` }], ['another site', { url: `https://evil.example/documents/${'a'.repeat(24)}/w/${'b'.repeat(24)}` }], ['not an id', { url: 'https://cad.onshape.com/documents/1/w/2' }]])
    { r = await call(ann, 'POST', url, linkBody(P, target)); check(`${what} is refused`, r.status === 400 && r.j.message.length > 20, r); }
  r = await call(ann, 'POST', url, { ...linkBody(P, { new: {} }), data: '{"format":"other"}' }); check('data of another format is refused', r.status === 400, r);
  check('none of that made a call that counts', (await os_('state')).documents.length === 0);

  // every step fails once: nothing may stay behind
  for (const [what, match] of [['the document', 'POST /api/v\\d+/documents$'], ['the data tab', 'POST .*/blobelements/'], ['the Feature Studio', 'POST .*/featurestudios/d/[0-9a-f]+/w/[0-9a-f]+$'], ['its text', 'POST .*/featurestudios/.*/e/'], ['its specs', 'GET .*/featurespecs'], ['the Part Studio', 'POST .*/partstudios/d/[0-9a-f]+/w/[0-9a-f]+$'], ['the feature', 'POST .*/features$']]) {
    await os_('next', { status: 500, match, count: 2 });
    r = await call(ann, 'POST', url, linkBody(P, { new: { public: false } })); const left = (await os_('state')).documents.filter((d) => !d.trashed && !d.trash);
    check(`${what} fails: said so, and nothing is left`, r.status === 503 && r.j.error === 'onshape_unreachable' && left.length === 0 && (await linkOf(ann, P)).link === null, { r, left: left.length });
    await os_('next', { clear: true });
  }
  const before = await osUsed('ada'), mine = (await call(ann, 'GET', '/api/me/onshape')).j.account.usedYear;
  r = await call(ann, 'POST', url, linkBody(P, { new: { public: false } }, { dailyCap: 1000 })); L = r.j && r.j.link;
  check('a link in a new document', r.status === 200 && !!L && L.docId === P.doc && L.name === 'link-check' && L.owner.login === 'os-ann' && L.owner.me === true && L.auto === true && L.parts === 'all' && L.minHeight === 0 && L.dailyCap === 1000 && L.webhook === true && L.problem === null && !!L.sentAt, r); if (!L) { console.error('the other parts need that link'); await end(1); }
  const S = await os_('state'), D = S.documents.find((d) => d.id === L.documentId), names = D.tabs.map((t) => t.name);
  check('its three tabs are there', ['link-check data.json', 'Junction features', 'link-check'].every((n) => names.includes(n)), names);
  check('its address opens the Part Studio', L.url === `${OS}/documents/${L.documentId}/w/${L.workspaceId}/e/${L.studioTab}`, L.url);
  check('the webhook watches the document', S.hooks.length === 1 && S.hooks[0].documentId === L.documentId && S.hooks[0].isTransient === false, S.hooks);
  const used = (await osUsed('ada')) - before; check('every call was counted, here as there', used === (await call(ann, 'GET', '/api/me/onshape')).j.account.usedYear - mine && L.callsTotal === used && L.callsToday === used, { used, L });
  console.log(`      (making it took ${used} calls)`);
  const model = await os_('read'); check('the board is built there', model.status === 'ok' && model.pcb.n === 1 && model.parts.length === 1, model);
  r = await call(ann, 'POST', url, linkBody(P, { new: { public: false } })); check('a second link of the same board: onshape_linked', r.status === 409 && r.j.error === 'onshape_linked', r);
  const v = await linkOf(vic, P); check('a viewer sees it, with the own account beside it', v.link.id === L.id && v.link.owner.me === false && v.account === null && v.oauth === true, v);

  // an existing document
  const Q = await project('onshape-check-2'), have = await os_('document', { do: 'create', user: 'ada', name: 'Enclosure' }), other = await os_('document', { do: 'create', user: 'fred', name: 'Freds' });
  r = await call(ann, 'POST', `/api/projects/${Q.id}/onshape/link`, linkBody(Q, { url: other.url })); check("somebody else's document: onshape_no_access", [403, 404].includes(r.status) && r.j.error === 'onshape_no_access' && /Ada Lovelace/.test(r.j.message), r);
  await os_('document', { doc: other.id, do: 'share', user: 'ada', role: 'READ' });
  r = await call(ann, 'POST', `/api/projects/${Q.id}/onshape/link`, linkBody(Q, { url: other.url })); check('one shared for reading only: onshape_no_access', r.status === 403 && r.j.error === 'onshape_no_access', r);
  await os_('next', { status: 500, match: 'POST .*/features$', count: 1 });
  r = await call(ann, 'POST', `/api/projects/${Q.id}/onshape/link`, linkBody(Q, { url: have.url })); let tabs = (await os_('state')).documents.find((d) => d.id === have.id).tabs.length;
  check('a failure in an existing document takes only the new tabs away', r.status === 503 && tabs === have.tabs.length, { r, tabs });
  r = await call(ann, 'POST', `/api/projects/${Q.id}/onshape/link`, linkBody(Q, { url: have.url + '?renderMode=0#x' }, { auto: false, parts: 'tall', minHeight: 3 }));
  check('a link in an existing document, with options', r.status === 200 && r.j.link.documentId === have.id && r.j.link.auto === false && r.j.link.parts === 'tall' && r.j.link.minHeight === 3 && r.j.link.url.startsWith('https://cad.onshape.com/'), r);
  // Onshape tries the webhook's address before it keeps it
  const post2 = async (p) => { const x = await fetch(`http://127.0.0.1:${PORT2}/api/projects/${p.id}/onshape/link`, { method: 'POST', headers: { Authorization: `Bearer ${ann.tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify(linkBody(p, { new: { public: true } }, { auto: false })) }); return { status: x.status, j: await x.json() }; };
  const far = server(PORT2, { PUBLIC_URL: 'http://127.0.0.1:9' }); await up(`http://127.0.0.1:${PORT2}/healthz`); const Y = await project('onshape-check-7'); r = await post2(Y); await stop(far); check('a server Onshape cannot reach: the link is made, and shows that it has no webhook', r.status === 200 && r.j.link.webhook === false && !(await os_('state')).hooks.some((h) => h.documentId === r.j.link.documentId), r);
  await os_('webhooks', { register: 'late' }); const Z = await project('onshape-check-8'); r = await call(ann, 'POST', `/api/projects/${Z.id}/onshape/link`, linkBody(Z, { new: { public: true } }, { auto: false })); check('one that is tried a moment later counts too', r.status === 200 && r.j.link.webhook === true, r); await os_('webhooks', { register: 'first' });
  const X = await project('onshape-check-3'), n0 = (await os_('state')).documents.length;
  const both = await Promise.all([0, 1].map(() => call(ann, 'POST', `/api/projects/${X.id}/onshape/link`, linkBody(X, { new: { public: true } }))));
  check('two presses at once make one link and one document', both.filter((b) => b.status === 200).length === 1 && both.some((b) => b.status === 409) && (await os_('state')).documents.length === n0 + 1, both.map((b) => b.status));
}

const at = (p, l, tail = '') => `/api/projects/${p.id}/onshape/${l.id}${tail}`;
const patchLink = (o, p = P, l = L) => call(ann, 'PATCH', at(p, l), o);
/** The echo of our own writes is told apart by time: put the last one far enough back. */
const longAgo = (l = L) => db.query("UPDATE onshape_links SET sent_at = now() - interval '2 minutes' WHERE id = $1", [l.id]);
const stored = async (l = L) => (await db.query('SELECT * FROM onshape_links WHERE id = $1', [l.id])).rows[0];
if (!L && ['sync', 'errors', 'oauth', 'auto', 'remove'].some(part)) { await keys(bob, 'Fred'); const r = await call(ann, 'POST', `/api/projects/${P.id}/onshape/link`, linkBody(P, { new: { public: false } }, { dailyCap: 1000 })); L = r.j.link; if (!L) { console.error('no link', r); await end(1); } }
if (L) await patchLink({ auto: false });
const DOC = L && { doc: L.documentId };

if (part('sync')) {
  console.log('\nWhat the sync uses');
  let r = await call(vic, 'GET', at(P, L, '/state')); check('a viewer reads the record', r.status === 200 && r.j.rev === 1 && r.j.state.seq === 1 && r.j.link.id === L.id, r);
  check('a viewer changes nothing', (await Promise.all([call(vic, 'PUT', at(P, L, '/state'), { state: STATE, rev: 1 }), call(vic, 'POST', at(P, L, '/data'), { text: JSON.stringify(BOARD), seq: 1 }), call(vic, 'POST', at(P, L, '/read')), call(vic, 'POST', at(P, L, '/sync')), call(vic, 'PATCH', at(P, L), { auto: true }), call(vic, 'DELETE', at(P, L))])).every((x) => x.status === 403));
  const eves = await Promise.all([call(eve, 'GET', at(P, L, '/state')), call(eve, 'POST', at(P, L, '/read')), call(eve, 'DELETE', at(P, L))]); check('a stranger sees nothing', eves.every((x) => x.status === 404), eves);
  check('nor does an editor under another project', (await call(ann, 'POST', at({ id: (await project('onshape-check-4')).id }, L, '/read'))).status === 404);
  r = await call(bob, 'PUT', at(P, L, '/state'), { state: { ...STATE, note: 1 }, rev: 1, waiting: 'review' }); check('an editor writes it', r.status === 200 && r.j.rev === 2, r);
  check('what waits for review is shown', (await linkOf(ann, P)).link.waiting === 'review');
  r = await call(ann, 'PUT', at(P, L, '/state'), { state: STATE, rev: 1 }); check('with an old number: stale', r.status === 409 && r.j.error === 'stale', r);
  r = await call(ann, 'PUT', at(P, L, '/state'), { state: STATE, rev: 2 }); check('without `waiting` that stays', r.status === 200 && (await linkOf(ann, P)).link.waiting === 'review', r);
  r = await call(ann, 'PUT', at(P, L, '/state'), { state: STATE, rev: 3, waiting: null }); check('and null ends it', r.status === 200 && (await linkOf(ann, P)).link.waiting === null, r);
  check('anything else is refused', (await call(ann, 'PUT', at(P, L, '/state'), { state: STATE, rev: 4, waiting: 'x' })).status === 400 && (await call(ann, 'PUT', at(P, L, '/state'), { state: [], rev: 4 })).status === 400);

  const board = (seq, x) => ({ ...BOARD, seq, parts: [{ ...BOARD.parts[0], x }] }), send = (seq, x) => call(ann, 'POST', at(P, L, '/data'), { text: JSON.stringify(board(seq, x)), seq });
  const n0 = await osUsed('ada');
  r = await send(2, 22); check('new data is one call', r.status === 200 && r.j.calls === 1, r);
  r = await call(ann, 'POST', at(P, L, '/read'), { seq: 2 }); check('the read-back shows it, one call', r.status === 200 && r.j.calls === 1 && r.j.relinked === false && r.j.read.status === 'ok' && r.j.read.seq === 2 && r.j.read.parts.length === 1, r);
  check('both were counted', (await osUsed('ada')) === n0 + 2); const l2 = (await linkOf(ann, P)).link; check('when it was sent and looked at is kept', l2.sentAt > L.sentAt && !!l2.checkedAt, l2);
  await os_('stale', { on: true }); await send(3, 23); r = await call(ann, 'POST', at(P, L, '/read'), { seq: 3 });
  check('an import Onshape did not follow is linked again', r.status === 200 && r.j.relinked === true && r.j.read.seq === 3 && r.j.calls <= 5, r);
  await send(4, 24); r = await call(ann, 'POST', at(P, L, '/relink')); check('or on request', r.status === 200 && (await call(ann, 'POST', at(P, L, '/read'))).j.read.seq === 4, r); await os_('stale', { on: false });
  r = await call(ann, 'POST', at(P, L, '/data'), { text: '[]', seq: 5 }); check('data of another kind is refused before Onshape sees it', r.status === 400, r);

  // the webhook
  const hook = async () => (await os_('state')).hooks.find((h) => h.documentId === L.documentId), seen = async () => (await linkOf(ann, P)).link.changedInOnshapeAt;
  const knock = async (url, body) => { const x = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }); return { status: x.status, text: await x.text() }; };
  const h = await hook(), event = { event: 'onshape.model.lifecycle.changed', documentId: L.documentId, workspaceId: L.workspaceId, elementId: L.studioTab };
  await sleep(400);   // the stand-in may still be telling of our own last write
  await longAgo(); const same = [await knock(h.url.slice(0, -4) + 'AAAA', event), await knock(h.url.replace(L.id, crypto.randomUUID()), event), await knock(`${BASE}/api/onshape/webhook/x/y`, event), await knock(h.url, { ...event, elementId: L.dataTab }), await knock(h.url, { ...event, elementId: 'f'.repeat(24) })];
  await sleep(300); check('a wrong secret, an unknown link and other tabs: 200 and nothing happens', same.every((x) => x.status === 200 && x.text === '') && (await seen()) === null, { same, seen: await seen() });
  await os_('edit', { ...DOC, op: 'transform', key: 'U1', dx: 2 }); check('a change in Onshape is noted within a second', !!(await until(seen, 1500)));
  check('only the hash of the secret is stored', !(JSON.stringify(await stored()).includes(h.url.split('/').pop())));
  r = await call(ann, 'POST', at(P, L, '/read')); check('the read-back has it', r.j.read.parts[0] && r.j.read.parts[0].same !== true, r.j.read);
  const was = await seen(); await sleep(1100); await db.query('UPDATE onshape_links SET sent_at = now() WHERE id = $1', [L.id]); await knock(h.url, event); await sleep(300); const row = await stored();
  check('right after our own write it is taken for that write', (await seen()) === was && row.echo_at > row.checked_at, row);
  await knock(h.url, 'garbage'); await fetch(`${OS}/api/v6/webhooks/${h.id}`, { method: 'DELETE', headers: { authorization: 'Basic ' + Buffer.from('fakeAccessAda:fakeSecretAda').toString('base64') } }); check('Onshape ending the webhook is noted', !!(await until(async () => (await linkOf(ann, P)).link.webhook === false, 1500)));
  r = await call(ann, 'POST', at(P, L, '/sync')); check('the next sync makes it again', r.status === 200 && !!(await until(async () => (await linkOf(ann, P)).link.webhook, 3000)), r);
  await os_('edit', { ...DOC, undo: true });

  // the feature breaks
  await os_('edit', { ...DOC, op: 'noBoard' }); r = await call(ann, 'POST', at(P, L, '/read')); let l = (await linkOf(ann, P)).link; check('the board deleted there: said so', r.j.read.status === 'missing' && l.problemCode === 'deleted' && l.waiting === 'trouble', l);
  await os_('edit', { ...DOC, undo: true }); await call(ann, 'POST', at(P, L, '/read')); l = (await linkOf(ann, P)).link; check('and over once it is back', l.problem === null && l.waiting === null, l);
  await os_('edit', { ...DOC, op: 'fail', text: 'The outline crosses itself.' }); await call(ann, 'POST', at(P, L, '/read')); l = (await linkOf(ann, P)).link; check('a failing feature: said why', l.problemCode === 'feature' && /outline crosses/.test(l.problem), l);
  await os_('edit', { ...DOC, undo: true }); await call(ann, 'POST', at(P, L, '/read')); check('and over', (await linkOf(ann, P)).link.problem === null);

  // options
  r = await patchLink({ parts: 'tall', minHeight: 5, dailyCap: 60 }); check('options are kept, and the board counts as changed', r.status === 200 && r.j.link.parts === 'tall' && r.j.link.minHeight === 5 && r.j.link.dailyCap === 60 && r.j.link.waiting === 'send', r);
  check('impossible options are refused', (await Promise.all([{ parts: 'x' }, { minHeight: -1 }, { dailyCap: -1 }, { dailyCap: 'many' }].map((o) => patchLink(o)))).every((x) => x.status >= 400 && x.status < 500)); await patchLink({ parts: 'all', minHeight: 0, dailyCap: 1000 });
}

if (part('errors')) {
  console.log('\nWhat can go wrong');
  await keys(ann, 'Ada', { allowance: 5000 }); await until(async () => (await linkOf(ann, P)).link.webhook, 4000);
  const read = (who = ann) => call(who, 'POST', at(P, L, '/read')), link = async () => (await linkOf(ann, P)).link, wrong = async (o) => { await os_('next', { clear: true }).catch(() => {}); await os_('next', { count: 1, ...o }); };
  check('a webhook that was lost is made again on connecting', (await link()).webhook === true);
  let used0 = await osUsed('ada'), r;
  await wrong({ status: 402 }); r = await read(); check('402, the year is used up: onshape_limit, on the link too', r.status === 409 && r.j.error === 'onshape_limit' && (await link()).problemCode === 'onshape_limit', r);
  check('a refused call is not counted', (await osUsed('ada')) === used0 && (await link()).callsTotal === (await db.query('SELECT sum(n)::int AS n FROM onshape_calls WHERE link_id = $1', [L.id])).rows[0].n);
  r = await read(); check('the next answer ends that', r.status === 200 && (await link()).problem === null, r);
  let t = Date.now(); await wrong({ status: 429, retryAfter: 1 }); r = await read(); check('429 with a second to wait: waited, then done', r.status === 200 && Date.now() - t >= 1000, r);
  t = Date.now(); await wrong({ status: 429, retryAfter: 450 }); r = await read(); check('429 with minutes to wait: said so at once', r.status === 409 && r.j.error === 'onshape_busy' && /8 minutes/.test(r.j.message) && Date.now() - t < 2000 && (await link()).problem === null, r);
  await wrong({ drop: true }); r = await read(); check('no answer: onshape_unreachable', r.status === 503 && r.j.error === 'onshape_unreachable' && (await link()).problemCode === 'onshape_unreachable', r);
  await wrong({ status: 503, match: 'elements' }); r = await call(ann, 'POST', at(P, L, '/relink')); check('a look that fails once is tried again', r.status === 200 && (await link()).problem === null, r);
  await wrong({ status: 500 }); check('so is a read-back', (await read()).status === 200);
  await wrong({ status: 500, count: 2 }); r = await read(); check('an error of theirs that stays is not passed on as one of ours', r.status === 503 && r.j.error === 'onshape_unreachable' && /500/.test(r.j.message), r); await read();
  used0 = await osUsed('ada'); r = await read(bob); check('another editor uses the account of who made the link', r.status === 200 && (await osUsed('ada')) === used0 + 1, r);
  const mine = (await call(ann, 'GET', '/api/me/onshape')).j.account.usedYear; await call(ann, 'PATCH', '/api/me/onshape', { allowance: mine }); await os_('calls/clear', {}); r = await read();
  check('the yearly number reached: nothing is sent any more', r.status === 409 && r.j.error === 'onshape_limit' && (await osCalls()).length === 0, r); await call(ann, 'PATCH', '/api/me/onshape', { allowance: 5000 });
  await os_('revoke', { login: 'ada' }); r = await read(); let a = (await call(ann, 'GET', '/api/me/onshape')).j.account; check('keys that were revoked: onshape_signin, on the account too', r.status === 409 && r.j.error === 'onshape_signin' && !!a.problem && (await link()).problemCode === 'onshape_signin', { r, a });
  await os_('revoke', { login: 'ada', revoked: false }); await keys(ann, 'Ada'); await until(async () => (await link()).problem === null, 3000); a = (await call(ann, 'GET', '/api/me/onshape')).j.account;
  check('connecting again ends it, and keeps the yearly number', a.problem === null && a.allowance === 5000 && (await link()).problem === null, a);
  await os_('document', { ...DOC, do: 'unshare', user: 'ada' }).catch(() => {});

  // somebody who made a link and then left
  const X = await project('onshape-check-5'); await call(ann, 'POST', `/api/projects/${X.id}/invites`, { login: bob.login, role: 'editor' });
  r = await call(bob, 'POST', `/api/projects/${X.id}/onshape/link`, linkBody(X, { new: { public: true } })); const lb = r.j.link; check('an editor links with a free plan and a public document', r.status === 200 && !!lb, r);
  check('the project\'s owner can use it', (await call(ann, 'POST', at(X, lb, '/read'))).status === 200);
  await call(ann, 'PATCH', `/api/projects/${X.id}/members/${bob.id}`, { role: 'viewer' }); await os_('calls/clear', {});
  r = await call(ann, 'POST', at(X, lb, '/read')); check('once its maker may not edit any more, their account is not used', r.status === 409 && r.j.error === 'onshape_signin' && /os-bob/.test(r.j.message) && (await osCalls()).length === 0, r);
  r = await call(ann, 'DELETE', at(X, lb, '?tabs=keep')); check('who manages the project can remove it, webhook and all', r.status === 200 && !(await os_('state')).hooks.some((h) => h.documentId === lb.documentId), r);
}

if (part('oauth')) {
  console.log('\nConnect with Onshape');
  const go = async (url, who, cookie = '') => { const r = await fetch(url.startsWith('http') ? url : BASE + url, { redirect: 'manual', headers: { cookie: [who ? `kc_session=${who.tok}` : '', cookie].filter(Boolean).join('; ') } }); return { status: r.status, to: r.headers.get('location') || '', cookie: r.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => /^kc_onshape_state=./.test(c)) || '', raw: r.headers.getSetCookie().join('\n'), text: await r.text() }; };
  let r = await go('/api/onshape/oauth/start?next=/p/x', null); check('without a session: to the sign-in page and back', /^\/signin\?next=/.test(r.to) && decodeURIComponent(r.to).includes('/api/onshape/oauth/start'), r);
  const start = await go('/api/onshape/oauth/start?next=' + encodeURIComponent('/projects?x=1#link'), ann); check('to Onshape, with a cookie of this browser', start.to.startsWith(OS + '/oauth/authorize?') && /HttpOnly/i.test(start.raw) && /SameSite=Lax/i.test(start.raw) && start.to.includes(encodeURIComponent(`${BASE}/api/onshape/oauth/callback`)), start);
  const back = await go(start.to, null); r = await go(back.to, ann); check('another browser cannot finish it', r.status === 400, r); r = await go(back.to, eve, start.cookie); check('nor another person', r.status === 400, r);
  r = await go(back.to, ann, start.cookie); check('that attempt is then used up', r.status === 400, r);
  const connect = async (who) => { const s = await go('/api/onshape/oauth/start?next=' + encodeURIComponent('/projects?x=1#link'), who), b = await go(s.to, null); return { s, b, r: await go(b.to, who, s.cookie) }; };
  await os_('oauth', { mode: 'deny' }); let c = await connect(ann); check('not allowed there: back with a sentence', c.r.to.startsWith('/projects?x=1&onshape_error=') && c.r.to.endsWith('#link') && (await call(ann, 'GET', '/api/me/onshape')).j.account.kind === 'keys', c.r);
  await os_('oauth', { mode: 'auto', user: 'ada', expiresIn: 3600 }); c = await connect(ann); let a = (await call(ann, 'GET', '/api/me/onshape')).j.account;
  check('allowed: connected', c.r.to === '/projects?x=1&onshape=ok#link' && a.kind === 'oauth' && a.name === 'Ada Lovelace' && a.allowance === 5000 || a.allowance === 2500, { c: c.r, a }); check('its calls are counted apart: they are not the person\'s own', a.usedYear >= 1 && a.usedYear <= 3, a);
  r = await go(c.b.to, ann, c.s.cookie); check('the same answer twice does nothing', r.status === 400, r);
  const read = () => call(ann, 'POST', at(P, L, '/read')), refreshes = async () => (await os_('calls')).filter((x) => x.path === '/oauth/token' && x.grant === 'refresh_token').length;
  check('the link works with it', (await read()).status === 200); await os_('calls/clear', {});
  await os_('oauth', { expireTokens: true }); r = await read(); check('an ended token is renewed by itself', r.status === 200 && (await refreshes()) === 1, r);
  await os_('oauth', { expireTokens: true }); await os_('calls/clear', {}); const many = await Promise.all(Array.from({ length: 6 }, read)); check('six at once renew it once', many.every((x) => x.status === 200) && (await refreshes()) === 1, { many: many.map((x) => x.status), n: await refreshes() });
  await db.query("UPDATE onshape_accounts SET expires_at = now() + interval '1 minute' WHERE user_id = $1", [ann.id]); await os_('calls/clear', {}); r = await read(); check('one about to end is renewed before it is refused', r.status === 200 && (await refreshes()) === 1 && !(await osCalls()).some((x) => x.status === 401), r);
  const other = server(PORT2, { ONSHAPE_APP_ALLOWANCE: '1' }); await up(`http://127.0.0.1:${PORT2}/healthz`); r = await fetch(`http://127.0.0.1:${PORT2}${at(P, L, '/read')}`, { method: 'POST', headers: { Authorization: `Bearer ${ann.tok}` } }); const j = await r.json(); check('the number for everybody together (ONSHAPE_APP_ALLOWANCE) holds', r.status === 409 && j.error === 'onshape_limit' && /API keys of your own/.test(j.message), j); await stop(other);
  await os_('revoke', { login: 'ada' }); r = await read(); check('access taken back in Onshape: onshape_signin', r.status === 409 && r.j.error === 'onshape_signin' && !!(await call(ann, 'GET', '/api/me/onshape')).j.account.problem, r); await os_('revoke', { login: 'ada', revoked: false });
  await keys(ann, 'Ada', { allowance: 5000 }); check('keys again', (await read()).status === 200);
}

if (part('auto')) {
  console.log('\nBy itself');
  await keys(ann, 'Ada', { allowance: 5000 }); await until(async () => (await linkOf(ann, P)).link.webhook, 4000);
  const link = async () => (await linkOf(ann, P)).link, starts = () => runs().filter((x) => x.what === 'start'), mark = () => starts().length, since = (n) => starts().slice(n), settle = (GAP + QUIET) * 1000 + 1500;
  const idle = async () => { await until(async () => { const l = await stored(); return !l.lease_until; }, 20000); await sleep(300); };
  control({}); await call(ann, 'POST', at(P, L, '/read')); let r = await patchLink({ auto: true, dailyCap: 1000 }); check('switched on', r.j.link.auto === true, r); await sleep(settle); await idle();

  let n = mark(), l0 = await link(); await edit(P); check('an edit waits to be sent', (await link()).waiting === 'send'); await until(() => since(n).length, 8000); await idle(); let l = await link(), a = since(n)[0];
  check('then it is sent as its owner would: one run', since(n).length === 1 && a.user === 'os-ann' && a.args.do === 'sync' && a.args.send === true && a.args.check === false && a.args.link === L.id && a.args.doc === P.doc, since(n));
  check('nothing waits after it, and the calls are counted', l.waiting === null && l.sentAt > l0.sentAt && l.callsToday === l0.callsToday + 2, l);
  await sleep(settle); await idle(); check('what our own write causes there: at most one more look, no loop', since(n).length <= 2 && since(n).slice(1).every((x) => x.args.check && !x.args.send), since(n)); const m = mark(); await sleep(settle + 1500); check('and then silence', mark() === m, since(m));

  n = mark(); for (let i = 0; i < 3; i++) await edit(P, 'PCB_TRACK'); await edit(P, 'PCB_VIA'); await sleep(settle); check('tracks and vias alone are not sent', mark() === n && (await link()).waiting === null, since(n));
  n = mark(); const t0 = Date.now(); for (let i = 0; i < 6; i++) { await edit(P); await sleep(450); } const last = Date.now(); await until(() => since(n).length, 8000); await idle(); check('while somebody works it waits for a quiet moment, then sends once', since(n).length >= 1 && since(n).filter((x) => x.args.send).length === 1 && since(n)[0].t - last > QUIET * 1000 - 500, { t0, last, s: since(n) });
  await sleep(settle); await idle(); n = mark(); await edit(P); await until(() => since(n).length, 8000); await idle(); await edit(P); await until(() => since(n).filter((x) => x.args.send).length > 1, 12000); await idle(); const s2 = since(n);
  check('two of them are never closer than the pause between', s2.length >= 2 && s2[1].t - s2[0].t >= GAP * 1000 - 200, s2);

  await sleep(settle); await idle(); await longAgo(); n = mark(); await os_('edit', { ...DOC, op: 'transform', key: 'U1', dx: 1 }); await until(() => since(n).length, 8000); await idle();
  check('a change in Onshape is looked at by itself, nothing is sent', since(n).length === 1 && since(n)[0].args.check === true && since(n)[0].args.send === false && (await stored()).checked_at >= (await stored()).changed_at, since(n));

  await db.query("UPDATE onshape_links SET checked_at = now() - interval '25 hours', changed_at = NULL, echo_at = NULL WHERE id = $1", [L.id]); await sleep(GAP * 1000); n = mark(); await edit(P); await until(() => since(n).length, 8000); await idle(); check('once a day it looks there before it sends, whatever the webhook said', since(n)[0].args.check === true && since(n)[0].args.send === true, since(n)); await sleep(settle); await idle();

  // the day's number
  await sleep(GAP * 1000); await patchLink({ dailyCap: (await link()).callsToday + 2 }); n = mark(); await edit(P); await sleep(settle); l = await link(); check('the day\'s number is kept: it waits, and says so', mark() === n && l.waiting === 'cap', l);
  r = await call(bob, 'POST', at(P, L, '/sync'), {}); check('by hand it still goes, as whoever pressed', r.status === 200 && r.j.text === 'Sent 1 change to Onshape.' && since(n)[0].user === 'os-bob' && (await link()).waiting === null, r); await patchLink({ dailyCap: 1000 }); await sleep(settle); await idle();

  // failures
  n = mark(); control({ fail: 'The board has no closed outline.' }); await edit(P); await until(async () => (await stored()).failures >= 1, 8000); l = await link(); let row = await stored(); check('a failure is shown', l.waiting === 'trouble' && l.problem === 'The board has no closed outline.' && row.failures === 1 && row.retry_at > new Date(), { l, row });
  await until(async () => (await stored()).failures >= 2, 12000); row = await stored(); check('tried again, then the pause grows', row.failures === 2 && row.retry_at - Date.now() > RETRY * 3000, row);
  r = await call(ann, 'POST', at(P, L, '/sync')); check('by hand the reason comes back', r.status === 409 && r.j.error === 'onshape_sync' && r.j.message === 'The board has no closed outline.', r);
  control({}); n = mark(); await patchLink({ auto: true }); await until(() => since(n).length, 8000); await idle(); l = await link(); check('switched on again it starts at once, and the trouble is over', since(n).length >= 1 && l.problem === null && l.waiting === null && (await stored()).failures === 0, l);

  // two servers, and by hand at the same time
  await sleep(settle); await idle(); const two = server(PORT2); await up(`http://127.0.0.1:${PORT2}/healthz`); n = mark(); await edit(P); await until(() => since(n).length, 8000); await sleep(1500); await idle(); check('two servers on one database: still one run', since(n).filter((x) => x.args.send).length === 1, since(n)); await stop(two);
  await sleep(settle); await idle(); control({ delay: 2500 }); n = runs().length; await edit(P); await until(() => runs().length > n, 8000); const by = await Promise.all([call(ann, 'POST', at(P, L, '/sync')), call(bob, 'POST', at(P, L, '/sync'))]); const all = runs().slice(n).filter((x) => x.args.do === 'sync');
  check('by hand it waits for the one that runs: never two at once', by.every((x) => x.status === 200) && all.length >= 6 && all.every((x, i) => (i % 2 ? x.what === 'end' && x.user === all[i - 1].user : x.what === 'start')), { by: by.map((x) => x.status), all: all.map((x) => x.what + ' ' + x.user) }); control({});
  r = await call(ann, 'POST', at(P, L, '/sync'), { enclosure: { elementId: L.studioTab, type: 'partstudio' } }); check('bringing the enclosure in runs the same tool', r.status === 200 && r.j.tab === L.studioTab && r.j.type === 'partstudio', r);
  check('with a tab that is none: refused', (await call(ann, 'POST', at(P, L, '/sync'), { enclosure: { elementId: '../x', type: 'partstudio' } })).status === 400);
  await db.query('UPDATE projects SET deleted_at = now() WHERE id = $1', [P.id]); await sleep(GAP * 1000); n = mark(); await edit(P); await sleep(settle); check('a project in the trash is left alone', mark() === n, since(n)); await db.query('UPDATE projects SET deleted_at = NULL WHERE id = $1', [P.id]);
  await patchLink({ auto: false }); n = mark(); await edit(P); await sleep(settle); check('switched off: nothing by itself', mark() === n && (await link()).waiting === 'send', since(n));
}

if (part('remove')) {
  console.log('\nTaking it apart');
  const S = async () => os_('state'), tabs = async (id) => ((await S()).documents.find((d) => d.id === id) || { tabs: [] }).tabs.map((t) => t.name);
  await keys(ann, 'Ada', { allowance: 5000 }); await until(async () => (await linkOf(ann, P)).link.webhook, 4000);
  let r = await call(bob, 'DELETE', at(P, L)); check('another editor cannot remove it', r.status === 403 && r.j.error === 'edit_denied', r); check('tabs is keep or delete', (await call(ann, 'DELETE', at(P, L, '?tabs=x'))).status === 400);

  // the account goes, the link stays
  r = await call(ann, 'DELETE', '/api/me/onshape'); let l = (await linkOf(ann, P)).link; check('disconnected: the link stays, its webhook is gone there', r.status === 200 && r.j.account === null && l.webhook === false && !(await S()).hooks.some((h) => h.documentId === L.documentId), { r, l });
  check('nothing of the account is left', (await db.query('SELECT count(*)::int AS n FROM onshape_accounts WHERE user_id = $1', [ann.id])).rows[0].n === 0);
  r = await call(bob, 'POST', at(P, L, '/read')); check('the link says whose account is missing', r.status === 409 && r.j.error === 'onshape_signin' && /os-ann/.test(r.j.message), r);
  await keys(ann, 'Ada', { allowance: 5000 }); check('connected again it works again', !!(await until(async () => { const x = (await linkOf(ann, P)).link; return x.webhook && x.problem === null; }, 4000)) && (await call(bob, 'POST', at(P, L, '/read'))).status === 200);

  const n = await osUsed('ada'), total = (await call(ann, 'GET', '/api/me/onshape')).j.account.usedYear;
  r = await call(ann, 'DELETE', at(P, L, '?tabs=keep')); check('removed, its tabs kept', r.status === 200 && r.j.note === null && (await linkOf(ann, P)).link === null && (await tabs(L.documentId)).length >= 3 && !(await S()).hooks.some((h) => h.documentId === L.documentId), r);
  check('the year\'s count stays with the account', (await call(ann, 'GET', '/api/me/onshape')).j.account.usedYear === total + (await osUsed('ada')) - n);
  const again = async (p = P) => (await call(ann, 'POST', `/api/projects/${p.id}/onshape/link`, linkBody(p, { new: { public: false } }))).j.link;
  let l2 = await again(); r = await call(ann, 'DELETE', at(P, l2, '?tabs=delete')); const left = await tabs(l2.documentId); check('removed with its tabs', r.status === 200 && r.j.note === null && !left.includes('Junction features') && !left.includes('link-check'), { r, left });
  l2 = await again(); await os_('document', { doc: l2.documentId, do: 'delete' }); r = await call(ann, 'POST', at(P, l2, '/read')); l = (await linkOf(ann, P)).link; check('the document deleted in Onshape: said so', [403, 404].includes(r.status) && r.j.error === 'onshape_no_access' && !!l.problem, { r, l });
  r = await call(ann, 'DELETE', at(P, l2, '?tabs=delete')); check('and the link can still be removed', r.status === 200 && (await linkOf(ann, P)).link === null, r);
  l2 = await again(); await os_('revoke', { login: 'ada' }); r = await call(ann, 'DELETE', at(P, l2, '?tabs=delete')); check('without access the link goes, and what stays there is said', r.status === 200 && /still in Onshape/.test(r.j.note || '') && (await linkOf(ann, P)).link === null, r);
  await os_('revoke', { login: 'ada', revoked: false }); await keys(ann, 'Ada', { allowance: 5000 }); await db.query('UPDATE onshape_webhooks_gone SET next_at = now()'); check('its webhook is taken away later', !!(await until(async () => !(await S()).hooks.some((h) => h.documentId === l2.documentId), 8000)));
  const X = await project('onshape-check-6'); l2 = await again(X); check('a link in another project', !!l2.webhook, l2); r = await call(ann, 'DELETE', `/api/projects/${X.id}?permanent=true`); check('deleting the project takes its webhook away too', r.status === 200 && !!(await until(async () => !(await S()).hooks.some((h) => h.documentId === l2.documentId), 8000)), r);
}

const logs = fs.readdirSync(TMP).filter((f) => /^server-/.test(f)).map((f) => fs.readFileSync(path.join(TMP, f), 'utf8')).join('\n'), said = answers.join('\n');
for (const h of (await os_('state')).hooks) secrets.add(h.url.split('/').pop());
const leaks = [...secrets].filter((x) => said.includes(x) || logs.includes(x)); if (/\b[ar]t_[0-9a-f]{48}/.test(said + logs)) leaks.push('a token');
console.log(''); check('no key, token or webhook secret in any answer or in the log', leaks.length === 0, leaks.map((x) => x.slice(0, 6) + '...')); check('the server did not panic', !/panicked at/.test(logs), logs.split('\n').filter((x) => /panicked/.test(x)).slice(0, 3));
console.log(`\n${pass} passed, ${fail} failed`); await db.end(); await end(fail ? 1 : 0);
