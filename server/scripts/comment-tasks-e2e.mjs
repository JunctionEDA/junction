// End-to-end test of comment tasks (Altium's Tasks): a thread made into a task with an assignee, a state and a due
// date; only people with access can be assigned; done resolves the thread; clearTask makes it a comment again.
// Run against a LOCAL server and a THROWAWAY database (see e2e.mjs for the setup):
//   E2E_PG_URL=… E2E_JWT_SECRET=… node comment-tasks-e2e.mjs
import crypto from 'node:crypto';
import pg from 'pg';

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const mint = (sub, login) => { const now = Math.floor(Date.now() / 1000); const h = b64({ alg: 'HS256', typ: 'JWT' }), b = b64({ sub, login, iat: now, exp: now + 3600 }); return `${h}.${b}.${crypto.createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url')}`; };
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL }); await db.connect();
const mkUser = async (gh, login) => (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $2) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [gh, login])).rows[0].id;
const alice = mint(await mkUser(-9301, 'task-alice'), 'task-alice'), bob = mint(await mkUser(-9302, 'task-bob'), 'task-bob');
await mkUser(-9303, 'task-carol');
const call = async (tok, method, url, body) => { const r = await fetch(BASE + url, { method, headers: { Authorization: `Bearer ${tok}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch { /* none */ } return { status: r.status, j }; };

const form = new FormData();
form.append('archive', new Blob([makeZip([['t.kicad_sch', '(kicad_sch (version 20260101) (generator "e2e"))'], ['t.kicad_pro', '{}']])], { type: 'application/zip' }), 'p.zip');
form.append('name', 'task-e2e');
const project = await (await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${alice}` }, body: form })).json();
const doc = project.docs.find((d) => d.docType === 'kicad_sch');
const link = (await call(alice, 'POST', `/api/projects/${project.projectId}/links`, { role: 'commenter' })).j;
await call(bob, 'POST', `/api/join/${link.token}`);

const c1 = await call(alice, 'POST', `/api/docs/${doc.docId}/comments`, { body: 'Check the pull-up value', x: 0, y: 0, task: { assignee: 'task-bob', due: '2026-12-05' } });
check('a new thread can be a task', c1.status === 200 && c1.j.task && c1.j.task.state === 'todo' && c1.j.task.assignee === 'task-bob' && c1.j.task.due === '2026-12-05', JSON.stringify(c1.j && c1.j.task));
const bad = await call(alice, 'POST', `/api/docs/${doc.docId}/comments`, { body: 'x', task: { assignee: 'task-carol' } });
check('someone without access cannot be assigned', bad.status === 400 && /cannot comment on this project/.test(JSON.stringify(bad.j)), `${bad.status} ${JSON.stringify(bad.j)}`);
const reply = await call(bob, 'POST', `/api/docs/${doc.docId}/comments`, { body: 'on it', parentId: c1.j.id, task: { state: 'todo' } });
check('a reply cannot be a task', reply.status === 400, String(reply.status));
const prog = await call(bob, 'PATCH', `/api/comments/${c1.j.id}`, { task: { state: 'in_progress' } });
check('the assignee moves it along; the rest stays', prog.status === 200 && prog.j.task.state === 'in_progress' && prog.j.task.assignee === 'task-bob' && prog.j.task.due === '2026-12-05', JSON.stringify(prog.j && prog.j.task));
const done = await call(bob, 'PATCH', `/api/comments/${c1.j.id}`, { task: { state: 'done' } });
check('done resolves the thread', done.j.resolved === true && done.j.task.state === 'done');
const again = await call(alice, 'PATCH', `/api/comments/${c1.j.id}`, { task: { state: 'todo', assignee: '', due: '' } });
check('reopening the task reopens the thread, unassigned, no due date', again.j.resolved === false && again.j.task.assignee === null && again.j.task.due === null, JSON.stringify(again.j));
const badState = await call(alice, 'PATCH', `/api/comments/${c1.j.id}`, { task: { state: 'later' } });
check('an unknown state is refused', badState.status === 400);
const plain = await call(alice, 'PATCH', `/api/comments/${c1.j.id}`, { clearTask: true });
check('clearTask makes it a plain comment', plain.status === 200 && plain.j.task === null);
const list = await call(bob, 'GET', `/api/docs/${doc.docId}/comments`);
check('the list carries the task field', Array.isArray(list.j.comments) && 'task' in list.j.comments[0]);

await call(alice, 'DELETE', `/api/projects/${project.projectId}`);
await db.query(`DELETE FROM users WHERE github_id IN (-9301, -9302, -9303)`).catch(() => {});
await db.end();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

function makeZip(entries) {
  const table = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; table[n] = c; }
  const crc32 = (buf) => { let c = -1; for (const x of buf) c = table[(c ^ x) & 0xFF] ^ (c >>> 8); return (c ^ -1) >>> 0; };
  const locals = [], centrals = []; let offset = 0;
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name), data = Buffer.from(content), crc = crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nameBuf.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, nameBuf, data); centrals.push(ch, nameBuf); offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals); const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
