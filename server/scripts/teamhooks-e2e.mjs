// teamhooks-e2e.mjs — team webhooks (src/teamhooks.rs) and org API tokens (src/tokens.rs) against a stand-in
// receiver on :8194 that checks every signature.
// Server: KC_BILLING=1, KC_WEBHOOK_ALLOW_LOCAL=1 (http to the stand-in), KC_TEAMHOOK_BACKOFF_MS=100 (fast retries).
// Run: E2E_PG_URL=… E2E_JWT_SECRET=… node teamhooks-e2e.mjs
import http from 'node:http';
import crypto from 'node:crypto';
import pg from 'pg';

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET;
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 20000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(150); } }

// ---------------------------------------------------------------- the stand-in receiver
const got = []; // { path, headers, body, json }
let flaky = 0;
const receiver = http.createServer((req, res) => {
  let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
    let json = null; try { json = JSON.parse(body); } catch { /* */ }
    got.push({ path: req.url, headers: req.headers, body, json });
    if (req.url === '/down') { res.writeHead(500); return res.end('down'); }
    if (req.url === '/flaky' && ++flaky <= 2) { res.writeHead(503); return res.end('busy'); }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
  });
});
await new Promise((r) => receiver.listen(8194, '127.0.0.1', r));
const R = 'http://127.0.0.1:8194';
const signed = (g, secret) => {
  const ts = g.headers['x-junction-timestamp'];
  const want = 'sha256=' + crypto.createHmac('sha256', secret).update(`${ts}.${g.body}`).digest('hex');
  return !!ts && g.headers['x-junction-signature'] === want && Math.abs(Date.now() / 1000 - Number(ts)) < 300;
};

// ---------------------------------------------------------------- people
const db = new pg.Client({ connectionString: process.env.E2E_PG_URL }); await db.connect();
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (sub, login) => { const now = Math.floor(Date.now() / 1000), h = b64({ alg: 'HS256', typ: 'JWT' }), b = b64({ sub, login, iat: now, exp: now + 3600 }); return `${h}.${b}.${crypto.createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url')}`; };
const people = {};
for (const [i, n] of ['own', 'adm', 'mem', 'oth'].entries()) {
  const login = `hooks-${n}-${Date.now() % 100000}`;
  const r = await db.query(`INSERT INTO users (github_id, login, demo_seeded) VALUES ($1, $2, true) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [-9600 - i, login]);
  people[n] = { id: Number(r.rows[0].id), login, jwt: jwt(Number(r.rows[0].id), login) };
}
const { own, adm, mem, oth } = people;
const bearer = (t) => ({ jwt: t });
async function call(who, method, path, body) {
  const h = who ? { Authorization: `Bearer ${who.jwt}` } : {};
  if (body !== undefined) h['content-type'] = 'application/json';
  const r = await fetch(BASE + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* */ } return { status: r.status, json: j, text: t };
}
async function project(who, name, team) {
  const form = new FormData(); form.append('name', name);
  if (team) form.append('team', team);
  form.append('file', new Blob(['(kicad_sch (version 20260101) (generator "e2e"))']), `${name}.kicad_sch`);
  const r = await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${who.jwt}` }, body: form });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* */ } return { status: r.status, json: j, text: t };
}
const enterprise = (t) => db.query(`UPDATE teams SET plan = 'enterprise', plan_note = 'e2e contract' WHERE id = $1`, [t]);

// ---------------------------------------------------------------- teams and the plan gate
const A = (await call(own, 'POST', '/api/teams', { name: 'Hooks Acme' })).json.id;
const B = (await call(oth, 'POST', '/api/teams', { name: 'Hooks Other' })).json.id;
let r = await call(own, 'GET', `/api/teams/${A}/webhooks`);
check('Free plan: webhooks ask for Enterprise', r.status === 402 && r.json.error === 'plan_required', r.text);
r = await call(own, 'POST', `/api/teams/${A}/tokens`, { name: 'CI' });
check('Free plan: tokens ask for Enterprise', r.status === 402, r.text);
await db.query(`UPDATE teams SET plan = 'team', plan_note = 'e2e grant' WHERE id = $1`, [A]);
check('Team plan: still Enterprise only', (await call(own, 'GET', `/api/teams/${A}/webhooks`)).status === 402);
await enterprise(A); await enterprise(B);
r = await call(own, 'GET', `/api/teams/${A}`);
check('Enterprise plan shows with both features', r.json.billing.plan === 'enterprise' && r.json.billing.features.webhooks && r.json.billing.features.apiTokens, JSON.stringify(r.json.billing));
const inv = async (role, who) => { const t = (await call(own, 'POST', `/api/teams/${A}/invites`, { invitee: who.login, role })).json.token; return call(who, 'POST', `/api/teams/join/${t}`); };
await inv('admin', adm);

// ---------------------------------------------------------------- webhooks
check('another team cannot see them', (await call(oth, 'GET', `/api/teams/${A}/webhooks`)).status === 404);
check('a non-https address is refused', (await call(own, 'POST', `/api/teams/${A}/webhooks`, { url: 'ftp://example.com/x' })).status === 400);
check('a bad filter is refused', (await call(own, 'POST', `/api/teams/${A}/webhooks`, { url: `${R}/ok`, events: ['*.x'] })).status === 400);
r = await call(adm, 'POST', `/api/teams/${A}/webhooks`, { url: `${R}/ok`, name: 'PLM', events: ['member.*', 'project.*', 'release.*', 'comment.created', 'token.*'] });
check('an admin adds a webhook and sees its secret once', r.status === 200 && /^whsec_[0-9a-f]{48}$/.test(r.json.secret) && r.json.enabled, r.text);
const H1 = r.json.id, S1 = r.json.secret;
r = await call(own, 'GET', `/api/teams/${A}/webhooks`);
check('the list never shows the secret', r.status === 200 && r.json.webhooks.length === 1 && !r.text.includes(S1) && r.json.events.includes('release.created'), r.text);

r = await call(own, 'POST', `/api/teams/${A}/webhooks/${H1}/test`, {});
const ping = got.find((g) => g.json?.event === 'ping');
check('send test: a signed ping, answered 200', r.json.ok && r.json.status === 200 && !!ping && signed(ping, S1) && ping.headers['x-junction-event'] === 'ping' && ping.json.team.id === A, r.text);
check('a wrong secret does not verify', !!ping && !signed(ping, 'whsec_wrong'));

check('members cannot see webhooks', (await inv('member', mem)).status === 200 && (await call(mem, 'GET', `/api/teams/${A}/webhooks`)).status === 403);
const ev = (name, pred = () => true) => until(() => got.find((g) => g.path === '/ok' && g.json?.event === name && pred(g)));
let g = await ev('member.join', (x) => x.json.target === mem.login);
check('member.join reaches the hook, signed, with the actor', !!g && signed(g, S1) && g.json.actor.login === mem.login && g.headers['x-junction-delivery'] === g.json.id, JSON.stringify(g?.json));

r = await project(own, 'hooks-board', A);
check('a project made in the team', r.status === 200 && r.json.teamId === A, r.text);
const PA = r.json.projectId, DOC = r.json.docs[0].docId;
g = await ev('project.created', (x) => x.json.data.project === PA);
check('project.created fires', !!g && signed(g, S1) && g.json.action === 'project.create', JSON.stringify(g?.json));
const PM = (await project(own, 'hooks-moved')).json.projectId;
await call(own, 'PUT', `/api/projects/${PM}/team`, { teamId: A });
g = await ev('project.moved', (x) => x.json.target === PM);
check('project.moved fires with the direction', !!g && g.json.data.direction === 'in', JSON.stringify(g?.json));
await call(own, 'POST', `/api/docs/${DOC}/comments`, { body: 'check the USB footprint' });
g = await ev('comment.created');
check('comment.created fires with the text', !!g && g.json.data.body === 'check the USB footprint' && g.json.data.project === PA, JSON.stringify(g?.json));
r = await call(own, 'POST', `/api/projects/${PA}/releases`, { revision: 'A' });
check('release the project', r.status === 200, r.text);
const RID = r.json.id;
g = await ev('release.created', (x) => x.json.data.project === PA);
check('release.created fires', !!g && g.json.target === 'A' && g.json.data.revision === 'A', JSON.stringify(g?.json));
await call(own, 'PATCH', `/api/releases/${RID}`, { state: 'obsolete' });
g = await ev('release.state');
check('release.state fires', !!g && g.json.data.state === 'obsolete', JSON.stringify(g?.json));
const tmp = (await project(own, 'hooks-gone', A)).json.projectId;
await call(own, 'DELETE', `/api/projects/${tmp}`);
g = await ev('project.deleted', (x) => x.json.data.project === tmp);
check('project.deleted fires', !!g, '');
await call(own, 'PATCH', `/api/teams/${A}`, { name: 'Hooks Acme Inc' });
await sleep(600);
check('events outside the filters are not sent', !got.some((x) => x.path === '/ok' && x.json?.event === 'team.settings'));
r = await call(own, 'GET', `/api/teams/${A}/webhooks/${H1}/deliveries`);
check('the delivery log lists them, delivered first time', r.status === 200 && r.json.deliveries.length >= 7 && r.json.deliveries.filter((d) => d.event !== 'ping').every((d) => d.status === 'ok' && d.attempts === 1 && d.lastStatus === 200), JSON.stringify(r.json?.deliveries?.map((d) => [d.event, d.status, d.attempts])));
const first = r.json.deliveries.find((d) => d.event === 'member.join');
const before = got.length;
r = await call(own, 'POST', `/api/teams/${A}/webhooks/${H1}/deliveries/${first.id}/redeliver`, {});
check('redeliver sends it again', r.status === 200 && !!(await until(() => got.slice(before).find((x) => x.json?.event === 'member.join'))), r.text);

// retries
r = await call(own, 'POST', `/api/teams/${A}/webhooks`, { url: `${R}/flaky`, events: ['team.*'] });
const H2 = r.json.id, S2 = r.json.secret;
await call(own, 'PATCH', `/api/teams/${A}`, { name: 'Hooks Acme' });
const ok2 = await until(async () => { const d = (await call(own, 'GET', `/api/teams/${A}/webhooks/${H2}/deliveries`)).json.deliveries; return d.find((x) => x.status === 'ok') ? d : null; });
const tries = got.filter((x) => x.path === '/flaky');
check('a failing endpoint is retried until it answers', !!ok2 && ok2[0].attempts === 3 && tries.length === 3 && new Set(tries.map((x) => x.headers['x-junction-delivery'])).size === 1 && tries.every((x) => signed(x, S2)), JSON.stringify(ok2));
check('the retries back off', tries.length === 3 && (Number(tries[2].headers['x-junction-timestamp']) >= Number(tries[0].headers['x-junction-timestamp'])));

// turned off after repeated failures
r = await call(own, 'POST', `/api/teams/${A}/webhooks`, { url: `${R}/down`, name: 'Down', events: ['invite.*'] });
const H3 = r.json.id;
for (let i = 0; i < 5; i++) await call(own, 'POST', `/api/teams/${A}/invites`, { invitee: `someone${i}@acme.test` });
const off = await until(async () => { const h = (await call(own, 'GET', `/api/teams/${A}/webhooks`)).json.webhooks.find((x) => x.id === H3); return h && !h.enabled ? h : null; }, 40000);
check('a hook that keeps failing turns itself off', !!off && /turned off after 5/.test(off.disabledReason || ''), JSON.stringify(off));
r = await call(own, 'GET', `/api/teams/${A}/webhooks/${H3}/deliveries`);
check('its deliveries ran out of retries', r.json.deliveries.length === 5 && r.json.deliveries.every((d) => d.status === 'dead' && d.attempts === 7 && d.lastStatus === 500), JSON.stringify(r.json.deliveries.map((d) => [d.status, d.attempts])));
r = await call(own, 'GET', `/api/teams/${A}/audit?action=webhook`);
check('the audit log says so', r.json.events.some((e) => e.action === 'webhook.disable') && r.json.events.some((e) => e.action === 'webhook.create'), r.text.slice(0, 300));
r = await call(own, 'PATCH', `/api/teams/${A}/webhooks/${H3}`, { enabled: true, rotateSecret: true });
check('turning it back on resets it; a new secret is shown', r.json.enabled && r.json.failures === 0 && !r.json.disabledReason && /^whsec_/.test(r.json.secret), r.text);
check('another team cannot touch it', (await call(oth, 'DELETE', `/api/teams/${A}/webhooks/${H3}`)).status === 404 && (await call(oth, 'DELETE', `/api/teams/${B}/webhooks/${H3}`)).status === 404);
check('delete it', (await call(own, 'DELETE', `/api/teams/${A}/webhooks/${H3}`)).status === 200);

// ---------------------------------------------------------------- API tokens
check('members cannot make tokens', (await call(mem, 'POST', `/api/teams/${A}/tokens`, { name: 'x' })).status === 403);
check('admins cannot make admin tokens', (await call(adm, 'POST', `/api/teams/${A}/tokens`, { name: 'x', scope: 'admin' })).status === 403);
r = await call(adm, 'POST', `/api/teams/${A}/tokens`, { name: 'Reader', scope: 'read' });
check('an admin makes a read token, shown once', r.status === 200 && /^jt_[A-Za-z0-9_-]{43}$/.test(r.json.token) && r.json.prefix === r.json.token.slice(0, 11) && r.json.scope === 'read', r.text);
const READ = bearer(r.json.token);
const WRITE = bearer((await call(own, 'POST', `/api/teams/${A}/tokens`, { name: 'CI', scope: 'write', expiresInDays: 30 })).json.token);
r = await call(own, 'POST', `/api/teams/${A}/tokens`, { name: 'Ops', scope: 'admin' });
const ADMIN = bearer(r.json.token), ADMIN_ID = r.json.id;
const OTHER = bearer((await call(oth, 'POST', `/api/teams/${B}/tokens`, { name: 'B bot', scope: 'write' })).json.token);
r = await call(own, 'GET', `/api/teams/${A}/tokens`);
check('the list shows prefixes, never tokens', r.json.tokens.length === 3 && !r.text.includes(READ.jwt) && r.json.tokens.every((t) => t.prefix.startsWith('jt_') && !t.lastUsedAt), r.text.slice(0, 300));
g = await ev('token.create', (x) => x.json.target === 'CI');
check('token.create reaches the webhook', !!g && g.json.data.scope === 'write', JSON.stringify(g?.json));
r = await call(own, 'GET', `/api/teams/${A}`);
check('bots are not listed as members and take no seat', r.json.members.length === 3 && r.json.billing.editorSeats === 3, JSON.stringify([r.json.members.map((m) => m.login), r.json.billing.editorSeats]));

const PO = (await project(own, 'hooks-own-public')).json.projectId; // a public project outside the team
const PB = (await project(oth, 'hooks-b-board', B)).json.projectId;
r = await call(READ, 'GET', '/api/projects');
check('a read token lists only its team\'s projects, as viewer', r.status === 200 && r.json.projects.length === 2 && r.json.projects.every((p) => p.teamId === A && p.role === 'viewer'), JSON.stringify(r.json?.projects?.map((p) => [p.name, p.role])));
r = await call(READ, 'GET', `/api/projects/${PA}/info`);
check('a read token opens a team project', r.status === 200, r.text.slice(0, 200));
check('not a public project outside the team', (await call(READ, 'GET', `/api/projects/${PO}/info`)).status === 404);
check('not another team\'s project', (await call(READ, 'GET', `/api/projects/${PB}/info`)).status === 404);
check('the other team\'s token cannot reach this team', (await call(OTHER, 'GET', `/api/projects/${PA}/info`)).status === 404 && (await call(OTHER, 'GET', `/api/teams/${A}`)).status === 404);
check('a read token cannot comment', (await call(READ, 'POST', `/api/docs/${DOC}/comments`, { body: 'nope' })).status === 403);
check('a read token cannot make projects', (await project(READ, 'nope')).status === 403);
r = await call(WRITE, 'POST', `/api/docs/${DOC}/comments`, { body: 'from CI' });
check('a write token comments', r.status === 200, r.text);
g = await ev('comment.created', (x) => x.json.data.body === 'from CI');
check('the bot is the actor', !!g && g.json.actor.bot === true, JSON.stringify(g?.json?.actor));
r = await project(WRITE, 'ci-made');
check('a write token makes projects, in its team', r.status === 200 && r.json.teamId === A, r.text);
check('a write token cannot manage the team', (await call(WRITE, 'POST', `/api/teams/${A}/invites`, {})).status === 403);
r = await call(ADMIN, 'POST', `/api/teams/${A}/invites`, { role: 'member' });
check('an admin token manages the team', r.status === 200, r.text);
check('an admin token can list webhooks', (await call(ADMIN, 'GET', `/api/teams/${A}/webhooks`)).status === 200);
check('no token makes tokens', (await call(ADMIN, 'POST', `/api/teams/${A}/tokens`, { name: 'more' })).status === 403);
check('no token makes teams', (await call(ADMIN, 'POST', '/api/teams', { name: 'Bot Team' })).status === 403);
check('an unknown token is refused', (await call(bearer('jt_' + 'x'.repeat(43)), 'GET', '/api/projects')).status === 401);
r = await call(own, 'GET', `/api/teams/${A}/audit?action=token`);
const uses = r.json.events.filter((e) => e.action === 'token.use');
check('first use is audited once per token', uses.length === 3 && ['Reader', 'CI', 'Ops'].every((n) => uses.some((e) => e.target === n)), JSON.stringify(r.json.events.map((e) => [e.action, e.target])));
r = await call(own, 'GET', `/api/teams/${A}/tokens`);
check('last use is shown', r.json.tokens.filter((t) => t.lastUsedAt).length === 3);

// expiry, plan lapse, revocation
const tid = (await call(own, 'GET', `/api/teams/${A}/tokens`)).json.tokens.find((t) => t.name === 'CI').id;
await db.query(`UPDATE team_tokens SET expires_at = now() - interval '1 second' WHERE id = $1`, [tid]);
check('an expired token is refused', (await call(WRITE, 'GET', '/api/projects')).status === 401);
await db.query(`UPDATE teams SET plan = 'team' WHERE id = $1`, [A]);
check('off the Enterprise plan, tokens stop', (await call(READ, 'GET', '/api/projects')).status === 402);
await enterprise(A);
check('admins cannot revoke admin tokens', (await call(adm, 'DELETE', `/api/teams/${A}/tokens/${ADMIN_ID}`)).status === 403);
r = await call(own, 'DELETE', `/api/teams/${A}/tokens/${ADMIN_ID}`);
check('the owner revokes it', r.status === 200 && (await call(ADMIN, 'GET', `/api/teams/${A}`)).status === 401, r.text);
g = await ev('token.revoke', (x) => x.json.target === 'Ops');
check('token.revoke reaches the webhook', !!g);
check('another team cannot revoke this team\'s tokens', (await call(oth, 'DELETE', `/api/teams/${B}/tokens/${tid}`)).status === 404);

// ---------------------------------------------------------------- MCP: tokens and the team_integrations tool
async function mcp(who, method, params) {
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${who.jwt}`, 'mcp-protocol-version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return { status: r.status, json: await r.json().catch(() => null) };
}
const tool = async (who, args) => {
  const j = (await mcp(who, 'tools/call', { name: 'team_integrations', arguments: args })).json;
  const text = j?.result?.content?.find((c) => c.type === 'text')?.text || JSON.stringify(j?.error);
  let data = null; try { data = JSON.parse(text); } catch { /* */ } return { isError: !!j?.result?.isError || !j?.result, text, data };
};
r = await mcp(READ, 'tools/list', {});
check('mcp: a read token connects, without the tools that change things', r.status === 200 && r.json.result.tools.length > 5 && !r.json.result.tools.some((t) => t.name === 'apply_changes'), JSON.stringify(r.json).slice(0, 200));
let m = await tool(own, { action: 'list', team: 'Hooks Acme' });
check('mcp: list shows webhooks and tokens', !m.isError && m.data.webhooks.length === 2 && m.data.tokens.length === 3, m.text.slice(0, 300));
m = await tool(own, { action: 'create_webhook', team: 'Hooks Acme', url: `${R}/ok`, events: ['release.*'], name: 'From MCP' });
check('mcp: create_webhook gives the secret', !m.isError && /^whsec_/.test(m.data.secret), m.text);
m = await tool(own, { action: 'test_webhook', team: 'Hooks Acme', id: m.data.id });
check('mcp: test_webhook', !m.isError && m.data.ok === true, m.text);
m = await tool(own, { action: 'create_token', team: 'Hooks Acme', name: 'MCP made', scope: 'read' });
check('mcp: create_token gives the token once', !m.isError && /^jt_/.test(m.data.token), m.text);
const mt = m.data.id;
m = await tool(own, { action: 'revoke_token', team: 'Hooks Acme', id: mt });
check('mcp: revoke_token', !m.isError && m.data.revoked === true, m.text);
m = await tool(mem, { action: 'list', team: 'Hooks Acme' });
check('mcp: a member is refused', m.isError, m.text);

receiver.close(); await db.end();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
