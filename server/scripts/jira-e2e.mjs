// jira-e2e.mjs — the Jira link (src/jira.rs) against a stand-in Jira Cloud on :8193.
// Server: KC_BILLING=1, KC_WEBHOOK_ALLOW_LOCAL=1 (http to the stand-in).  Run: E2E_PG_URL=… E2E_JWT_SECRET=… node jira-e2e.mjs
import http from 'node:http';
import crypto from 'node:crypto';
import pg from 'pg';

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET;
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };

const issues = new Map([['HW-7', { summary: 'Rework the USB footprint', status: 'In Progress' }]]); let seq = 100; const made = [];
const stub = http.createServer((req, res) => {
  let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
    const auth = Buffer.from((req.headers.authorization || '').replace('Basic ', ''), 'base64').toString();
    const send = (code, j) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
    if (auth !== 'bot@acme.test:jira-token') return send(401, { errorMessages: ['nope'] });
    const u = new URL(req.url, 'http://x');
    let m = u.pathname.match(/^\/rest\/api\/3\/issue\/([A-Z0-9_]+-\d+)$/);
    if (m && req.method === 'GET') { const i = issues.get(m[1]); return i ? send(200, { key: m[1], fields: { summary: i.summary, status: { name: i.status } } }) : send(404, { errorMessages: ['Issue does not exist'] }); }
    if (u.pathname === '/rest/api/3/issue' && req.method === 'POST') {
      const j = JSON.parse(body); made.push(j); const key = `${j.fields.project.key}-${++seq}`;
      issues.set(key, { summary: j.fields.summary, status: 'To Do' }); return send(201, { id: String(seq), key });
    }
    send(404, {});
  });
});
await new Promise((r) => stub.listen(8193, '127.0.0.1', r));

const db = new pg.Client({ connectionString: process.env.E2E_PG_URL }); await db.connect();
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (sub, login) => { const now = Math.floor(Date.now() / 1000), h = b64({ alg: 'HS256', typ: 'JWT' }), b = b64({ sub, login, iat: now, exp: now + 3600 }); return `${h}.${b}.${crypto.createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url')}`; };
const people = {};
for (const [i, n] of ['ed', 'vw'].entries()) {
  const r = await db.query(`INSERT INTO users (github_id, login) VALUES ($1, $2) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [-9500 - i, `jira-${n}`]);
  people[n] = { id: Number(r.rows[0].id), jwt: jwt(Number(r.rows[0].id), `jira-${n}`) };
}
const call = async (who, method, path, body) => {
  const r = await fetch(BASE + path, { method, headers: { Authorization: `Bearer ${who.jwt}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* */ } return { status: r.status, json: j, text: t };
};
const form = new FormData(); form.append('name', 'jira-board'); form.append('file', new Blob(['(kicad_sch (version 20260101) (generator "e2e"))']), 'jira-board.kicad_sch');
const P = (await (await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${people.ed.jwt}` }, body: form })).json()).projectId;
await db.query(`INSERT INTO permissions (project_id, user_id, role) VALUES ($1, $2, 'viewer')`, [P, people.vw.id]);

let r = await call(people.ed, 'GET', `/api/projects/${P}/jira`);
check('not set up: list says so', r.status === 200 && r.json.connected === false && r.json.links.length === 0, r.text);
for (const [k, v] of Object.entries({ JIRA_URL: 'http://127.0.0.1:8193', JIRA_EMAIL: 'bot@acme.test', JIRA_API_TOKEN: 'jira-token', JIRA_PROJECT: 'HW' }))
  await call(people.ed, 'PUT', `/api/projects/${P}/secrets/${k}`, { value: v });
r = await call(people.ed, 'POST', `/api/projects/${P}/jira/link`, { key: 'HW-7' });
check('Free plan: linking asks for the Team plan', r.status === 402 && r.json.error === 'plan_required', r.text);

// a team on the Team plan (a hand-given grant)
const T = (await call(people.ed, 'POST', '/api/teams', { name: 'Jira Team' })).json.id;
await db.query(`UPDATE teams SET plan = 'team', plan_note = 'e2e grant' WHERE id = $1`, [T]);
await call(people.ed, 'PUT', `/api/projects/${P}/team`, { teamId: T });

r = await call(people.ed, 'POST', `/api/projects/${P}/jira/link`, { key: 'hw-7' });
check('link an issue that exists', r.status === 200 && r.json.key === 'HW-7' && r.json.status === 'In Progress' && r.json.url === 'http://127.0.0.1:8193/browse/HW-7', r.text);
r = await call(people.ed, 'POST', `/api/projects/${P}/jira/link`, { key: 'HW-999' });
check('an issue Jira does not have is 404', r.status === 404, r.text);
r = await call(people.ed, 'POST', `/api/projects/${P}/jira/link`, { key: '../etc' });
check('a key that is not one is refused', r.status === 400, r.text);

// from a comment thread
const doc = (await db.query(`SELECT id FROM documents WHERE project_id = $1 LIMIT 1`, [P])).rows[0].id;
const c = await call(people.ed, 'POST', `/api/docs/${doc}/comments`, { body: 'C4 is too far from U1\nMove it under the ball', x: 1, y: 1 });
const cid = c.json?.id ?? c.json?.comment?.id;
r = await call(people.ed, 'POST', `/api/projects/${P}/jira/issues`, { summary: 'C4 is too far from U1', description: 'jira-ed: C4 is too far from U1', commentId: cid });
check('create an issue from a thread', r.status === 200 && /^HW-\d+$/.test(r.json.key) && r.json.commentId === cid && r.json.status === 'To Do', r.text);
const sent = made.at(-1);
check('the issue carries the summary, type and a link back', sent?.fields.summary === 'C4 is too far from U1' && sent.fields.issuetype.name === 'Task' && JSON.stringify(sent.fields.description).includes(`/p/${P}?comment=${cid}`), JSON.stringify(sent));
r = await call(people.vw, 'GET', `/api/projects/${P}/jira`);
check('a viewer sees the links', r.status === 200 && r.json.links.length === 2, r.text);
r = await call(people.vw, 'POST', `/api/projects/${P}/jira/link`, { key: 'HW-7' });
check('a viewer cannot link', r.status === 403, r.text);
// statuses refresh
issues.get('HW-7').status = 'Done';
await db.query(`UPDATE jira_links SET refreshed_at = now() - interval '10 minutes' WHERE project_id = $1`, [P]);
r = await call(people.ed, 'GET', `/api/projects/${P}/jira`);
check('stale statuses are refreshed from Jira', r.json.links.find((l) => l.key === 'HW-7')?.status === 'Done', r.text);
const audit = await call(people.ed, 'GET', `/api/teams/${T}/audit`);
check('links show in the team audit log', audit.json.events.some((e) => e.action === 'jira.link' && e.target === 'HW-7'), audit.text);
r = await call(people.ed, 'DELETE', `/api/projects/${P}/jira/HW-7`);
check('unlink', r.status === 200 && (await call(people.ed, 'GET', `/api/projects/${P}/jira`)).json.links.length === 1, r.text);
await call(people.ed, 'PUT', `/api/projects/${P}/secrets/JIRA_API_TOKEN`, { value: 'wrong' });
r = await call(people.ed, 'POST', `/api/projects/${P}/jira/link`, { key: 'HW-7' });
check('a wrong token is reported', r.status === 502 && r.json.error === 'jira_denied', r.text);

console.log(`\n${pass} passed, ${fail} failed`);
await db.end(); stub.close(); process.exit(fail ? 1 : 0);
