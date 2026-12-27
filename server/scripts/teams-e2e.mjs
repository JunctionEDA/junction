// End-to-end test of teams and the hosted Team plan (teams.rs, billing.rs): creating a team,
// invites, team roles reaching team projects, moving projects in and out, the Free team's
// editor limit, Stripe Checkout / Portal / seat sync against a stand-in for Stripe, signed
// webhooks (and refused unsigned or replayed ones), dunning, credit packs, the audit view.
//
// Runs against a LOCAL server and a THROWAWAY database, with billing on and Stripe pointed at
// the stand-in this script starts on 127.0.0.1:8191:
//
//   DATABASE_URL=postgres://… JWT_SECRET=testsecret PUBLIC_URL=http://127.0.0.1:8099 PORT=8099 \
//   KC_BILLING=1 KC_STRIPE_SECRET=sk_test_x KC_STRIPE_WEBHOOK_SECRET=whsec_test \
//   KC_STRIPE_PRICE_MONTH=price_m KC_STRIPE_PRICE_YEAR=price_y KC_STRIPE_PRICE_CREDITS=price_c \
//   KC_STRIPE_API=http://127.0.0.1:8191 cargo run
//
//   cd server/scripts && npm install --no-save --no-package-lock pg && \
//   E2E_PG_URL=postgres://… E2E_JWT_SECRET=testsecret node teams-e2e.mjs
import crypto from 'node:crypto';
import http from 'node:http';
import pg from 'pg';

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;
const WHSEC = process.env.E2E_WEBHOOK_SECRET || 'whsec_test';
// Run the server with KC_STRIPE_MANAGED=1 and set E2E_STRIPE_MANAGED=1 to test Managed Payments checkout.
const MANAGED = process.env.E2E_STRIPE_MANAGED === '1';
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };

// ---- a stand-in for the parts of Stripe the server calls
const stripeCalls = [];
const stub = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const form = Object.fromEntries(new URLSearchParams(body));
    stripeCalls.push({ method: req.method, path: req.url, form, auth: req.headers.authorization, version: req.headers['stripe-version'] });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/checkout/sessions') return res.end(JSON.stringify({ id: 'cs_1', url: 'https://checkout.stripe.test/cs_1' }));
    if (req.url === '/v1/billing_portal/sessions') return res.end(JSON.stringify({ id: 'bps_1', url: 'https://billing.stripe.test/p_1' }));
    if (req.url.startsWith('/v1/subscription_items/')) return res.end(JSON.stringify({ id: req.url.split('/').pop(), quantity: +form.quantity }));
    res.statusCode = 404; res.end(JSON.stringify({ error: { message: 'no such route' } }));
  });
});
await new Promise((r) => stub.listen(8191, '127.0.0.1', r));

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function mintJwt(sub, login) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64({ sub, login, iat: now, exp: now + 3600 });
  return `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`;
}
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL });
await db.connect();
const people = {};
for (const [i, name] of ['own', 'adm', 'mem', 'gst', 'out', 'x1', 'x2', 'x3', 'cap'].entries()) {
  const login = `team-${name}`;
  const r = await db.query(`INSERT INTO users (github_id, login, name, email) VALUES ($1, $2, $2, $3)
    ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login, email = EXCLUDED.email RETURNING id`, [-9300 - i, login, `${login}@acme.test`]);
  people[name] = { id: r.rows[0].id, login, jwt: mintJwt(r.rows[0].id, login) };
}
const { own, adm, mem, gst, out, x1, x2, x3, cap } = people;

async function call(who, method, path, body, headers = {}) {
  const h = { ...headers };
  if (who) h.Authorization = `Bearer ${who.jwt}`;
  let payload = body;
  if (body !== undefined && typeof body !== 'string') { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const r = await fetch(BASE + path, { method, headers: h, body: payload });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: r.status, json, text };
}
async function project(who, name) {
  const form = new FormData();
  form.append('name', name);
  form.append('file', new Blob(['(kicad_sch (version 20260101) (generator "e2e"))']), `${name}.kicad_sch`);
  form.append('file', new Blob(['{}']), `${name}.kicad_pro`);
  return (await (await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${who.jwt}` }, body: form })).json()).projectId;
}
const role = async (who, p) => (await call(who, 'GET', '/api/projects')).json.projects.find((x) => x.projectId === p)?.role;
function webhook(event, { secret = WHSEC, t = Math.floor(Date.now() / 1000) } = {}) {
  const body = JSON.stringify(event);
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return call(null, 'POST', '/api/billing/stripe/webhook', body, { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${t},v1=${sig}` });
}
let evn = 0;
const ev = (type, object) => ({ id: `evt_${Date.now()}_${++evn}`, type, data: { object } });

// ---------------------------------------------------------------- a team
let r = await call(own, 'POST', '/api/teams', { name: 'Acme Robotics' });
check('create a team', r.status === 200 && r.json.slug.startsWith('acme-robotics'), r.text);
const T = r.json.id;
check('a bad name is refused', (await call(own, 'POST', '/api/teams', { name: 'x' })).status === 400);
r = await call(own, 'GET', `/api/teams/${T}`);
check('the creator owns it', r.json.myRole === 'owner' && r.json.members.length === 1);
check('a new team is on Free, 1 editor seat', r.json.billing.plan === 'free' && r.json.billing.editorSeats === 1 && r.json.billing.maxEditors === 3, JSON.stringify(r.json.billing));
check('outsiders cannot see it', (await call(out, 'GET', `/api/teams/${T}`)).status === 404);
check('it is in my team list', (await call(own, 'GET', '/api/teams')).json.teams.some((t) => t.id === T && t.role === 'owner'));

// ---------------------------------------------------------------- invites
r = await call(own, 'POST', `/api/teams/${T}/invites`, { invitee: adm.login, role: 'admin' });
check('invite an admin by login', r.status === 200 && r.json.url.includes('/teams/join/'), r.text);
const admInvite = r.json.token;
check('someone else cannot take it', (await call(out, 'POST', `/api/teams/join/${admInvite}`)).status === 403);
check('the invitee joins', (await call(adm, 'POST', `/api/teams/join/${admInvite}`)).status === 200);
check('an addressed invite is spent', (await call(adm, 'POST', `/api/teams/join/${admInvite}`)).status === 404);
r = await call(adm, 'POST', `/api/teams/${T}/invites`, { role: 'member' });
const memLink = r.json.token;
check('an admin makes an open member link', r.status === 200 && !!memLink);
check('an admin cannot invite admins', (await call(adm, 'POST', `/api/teams/${T}/invites`, { role: 'owner' })).status === 400);
check('a member joins by link', (await call(mem, 'POST', `/api/teams/join/${memLink}`)).status === 200);
r = await call(own, 'POST', `/api/teams/${T}/invites`, { invitee: `${gst.login}@acme.test`, role: 'guest' });
check('a guest joins by e-mail invite', (await call(gst, 'POST', `/api/teams/join/${r.json.token}`)).status === 200);
check('members cannot invite', (await call(mem, 'POST', `/api/teams/${T}/invites`, {})).status === 403);
check('members cannot see invites', (await call(mem, 'GET', `/api/teams/${T}`)).json.invites.length === 0);

// ---------------------------------------------------------------- team projects
const P = await project(own, 'team-board');
check('a team role gives nothing before the project joins', (await role(mem, P)) === undefined);
r = await call(out, 'PUT', `/api/projects/${P}/team`, { teamId: T });
check('an outsider cannot move a project into the team', r.status === 404 || r.status === 403, r.status + r.text);
r = await call(own, 'PUT', `/api/projects/${P}/team`, { teamId: T });
check('the owner moves the project into the team', r.status === 200, r.text);
check('members now edit it', (await role(mem, P)) === 'editor');
check('admins edit it', (await role(adm, P)) === 'editor');
check('guests get nothing', (await role(gst, P)) === undefined);
check('the listing names the team', (await call(mem, 'GET', '/api/projects')).json.projects.find((x) => x.projectId === P)?.teamName === 'Acme Robotics');
check('outsiders still cannot', (await role(out, P)) === undefined);
r = await call(adm, 'PATCH', `/api/projects/${P}`, { description: 'from admin' });
check('an admin may manage the project', r.status < 300, r.status + r.text);
check('a member may not manage it', (await call(mem, 'PUT', `/api/projects/${P}/team`, { teamId: null })).status === 403);
check('admins change the member role', (await call(adm, 'PATCH', `/api/teams/${T}`, { memberRole: 'commenter' })).status === 200);
check('members then comment only', (await role(mem, P)) === 'commenter');
await call(adm, 'PATCH', `/api/teams/${T}`, { memberRole: 'editor' });
check('a public mail domain is refused', (await call(adm, 'PATCH', `/api/teams/${T}`, { joinDomain: 'gmail.com' })).status === 400);

// ---------------------------------------------------------------- roles and members
check('an admin cannot make owners', (await call(adm, 'PATCH', `/api/teams/${T}/members/${mem.id}`, { role: 'owner' })).status === 403);
check('an admin cannot remove the owner', (await call(adm, 'DELETE', `/api/teams/${T}/members/${own.id}`)).status === 403);
check('the last owner cannot step down', (await call(own, 'PATCH', `/api/teams/${T}/members/${own.id}`, { role: 'member' })).status === 400);
check('the last owner cannot leave', (await call(own, 'DELETE', `/api/teams/${T}/members/${own.id}`)).status === 400);

// ---------------------------------------------------------------- the Free team's limit
r = await call(own, 'GET', `/api/teams/${T}`);
check('3 editor seats used (owner, admin, member); guests and viewers free', r.json.billing.editorSeats === 3, JSON.stringify(r.json.billing));
const link = (await call(own, 'POST', `/api/teams/${T}/invites`, { role: 'member' })).json.token;
await call(x1, 'POST', `/api/teams/join/${link}`);
const P2 = await project(x1, 'second-board');
r = await call(x1, 'PUT', `/api/projects/${P2}/team`, { teamId: T });
check('over 3 editors, a Free team cannot take more projects', r.status === 402 && r.json?.error === 'plan_required', r.text);
check('the audit view needs Team', (await call(own, 'GET', `/api/teams/${T}/audit`)).status === 402);

// ---------------------------------------------------------------- checkout
stripeCalls.length = 0;
check('members cannot start checkout', (await call(mem, 'POST', `/api/teams/${T}/billing/checkout`, { interval: 'year' })).status === 403);
r = await call(own, 'POST', `/api/teams/${T}/billing/checkout`, { interval: 'year' });
check('checkout answers a Stripe URL', r.status === 200 && r.json.url === 'https://checkout.stripe.test/cs_1', r.text);
const co = stripeCalls.find((c) => c.path === '/v1/checkout/sessions');
check('checkout asks for the yearly price, 4 seats, a 14-day trial, tax', co && co.form['line_items[0][price]'] === 'price_y'
  && co.form['line_items[0][quantity]'] === '4' && co.form['subscription_data[trial_period_days]'] === '14'
  && (MANAGED ? co.form['managed_payments[enabled]'] === 'true' && !('automatic_tax[enabled]' in co.form) && !('tax_id_collection[enabled]' in co.form)
             : co.form['automatic_tax[enabled]'] === 'true')
  && co.form.client_reference_id === T, JSON.stringify(co?.form));
check('checkout authenticates with the secret key', co?.auth === 'Basic ' + Buffer.from('sk_test_x:').toString('base64'));
check('checkout pins the Stripe API version', co?.version === '2025-03-31.basil', co?.version);
check('a bad interval is refused', (await call(own, 'POST', `/api/teams/${T}/billing/checkout`, { interval: 'week' })).status === 400);

// ---------------------------------------------------------------- webhooks
const sub = (status, extra = {}) => ({ id: 'sub_1', customer: 'cus_1', status, cancel_at_period_end: false, metadata: { team_id: T },
  items: { data: [{ id: 'si_1', quantity: 4, current_period_end: Math.floor(Date.now() / 1000) + 365 * 86400, price: { recurring: { interval: 'year' } } }] }, ...extra });
r = await call(null, 'POST', '/api/billing/stripe/webhook', JSON.stringify(ev('customer.subscription.created', sub('active'))), { 'Content-Type': 'application/json' });
check('an unsigned webhook is refused', r.status === 400);
r = await webhook(ev('customer.subscription.created', sub('active')), { secret: 'whsec_wrong' });
check('a wrongly signed webhook is refused', r.status === 400);
r = await webhook(ev('customer.subscription.created', sub('active')), { t: Math.floor(Date.now() / 1000) - 3600 });
check('an old webhook is refused', r.status === 400);
check('nothing changed', (await call(own, 'GET', `/api/teams/${T}`)).json.billing.plan === 'free');
const done = ev('checkout.session.completed', { client_reference_id: T, customer: 'cus_1', mode: 'subscription', payment_status: 'paid' });
check('checkout completed is taken', (await webhook(done)).status === 200);
check('the same event twice is ignored', (await webhook(done)).json?.duplicate === true);
check('subscription trialing is taken', (await webhook(ev('customer.subscription.created', sub('trialing', { trial_end: Math.floor(Date.now() / 1000) + 14 * 86400 })))).status === 200);
r = await call(own, 'GET', `/api/teams/${T}`);
check('the team is on Team while trialing', r.json.billing.plan === 'team' && r.json.billing.subscription.status === 'trialing' && !!r.json.billing.subscription.trialEnd, JSON.stringify(r.json.billing));
check('Team credits are 3,000 per editor', r.json.billing.credits.monthly === 12000);
check('a Team team takes more projects', (await call(x1, 'PUT', `/api/projects/${P2}/team`, { teamId: T })).status === 200);
check('a second checkout is refused while subscribed', (await call(own, 'POST', `/api/teams/${T}/billing/checkout`, {})).status === 409);
check('a subscribed team cannot be deleted', (await call(own, 'DELETE', `/api/teams/${T}`)).status === 409);

// ---------------------------------------------------------------- seats follow membership
await webhook(ev('customer.subscription.updated', sub('active')));
stripeCalls.length = 0;
const link2 = (await call(own, 'POST', `/api/teams/${T}/invites`, { role: 'member' })).json.token;
await call(x2, 'POST', `/api/teams/join/${link2}`);
let q = stripeCalls.find((c) => c.path === '/v1/subscription_items/si_1');
check('a new editor raises the seats at once, prorated', q && q.form.quantity === '5' && q.form.proration_behavior === 'always_invoice', JSON.stringify(stripeCalls));
stripeCalls.length = 0;
await call(own, 'PATCH', `/api/teams/${T}/members/${x2.id}`, { role: 'guest' });
q = stripeCalls.find((c) => c.path === '/v1/subscription_items/si_1');
check('a member made guest lowers the seats at renewal', q && q.form.quantity === '4' && q.form.proration_behavior === 'none', JSON.stringify(stripeCalls));
stripeCalls.length = 0;
await call(own, 'POST', `/api/teams/join/${link2}`);
check('nothing is billed when the count does not change', !stripeCalls.some((c) => c.path.startsWith('/v1/subscription_items')));

// ---------------------------------------------------------------- portal, credits, dunning, cancel
r = await call(adm, 'POST', `/api/teams/${T}/billing/portal`);
check('admins open the customer portal', r.status === 200 && r.json.url === 'https://billing.stripe.test/p_1', r.text);
r = await call(own, 'POST', `/api/teams/${T}/billing/credits`, { packs: 2 });
check('credit packs go through checkout', r.status === 200 && stripeCalls.some((c) => c.form['line_items[0][price]'] === 'price_c' && c.form['line_items[0][quantity]'] === '2'));
await webhook(ev('checkout.session.completed', { client_reference_id: T, customer: 'cus_1', mode: 'payment', payment_status: 'paid', metadata: { team_id: T, credit_packs: '2' } }));
check('paid packs add 2,000 credits', (await call(own, 'GET', `/api/teams/${T}`)).json.billing.credits.extra === 2000);
await webhook(ev('invoice.payment_failed', { customer: 'cus_1' }));
await webhook(ev('customer.subscription.updated', sub('past_due')));
check('past due keeps Team for now', (await call(own, 'GET', `/api/teams/${T}`)).json.billing.plan === 'team');
await db.query(`UPDATE subscriptions SET past_due_since = now() - interval '15 days' WHERE team_id = $1`, [T]);
check('after 14 days past due the team is on Free', (await call(own, 'GET', `/api/teams/${T}`)).json.billing.plan === 'free');
await webhook(ev('invoice.paid', { customer: 'cus_1' }));
await webhook(ev('customer.subscription.updated', sub('active')));
check('paying restores Team', (await call(own, 'GET', `/api/teams/${T}`)).json.billing.plan === 'team');
r = await call(own, 'GET', `/api/teams/${T}/audit`);
check('the audit view shows joins, roles, projects and billing', r.status === 200 && ['member.join', 'member.role', 'project.join', 'billing.subscription', 'billing.seats', 'billing.credits'].every((a) => r.json.events.some((e) => e.action === a)), JSON.stringify(r.json?.events?.map((e) => e.action)));
check('members cannot read the audit view', (await call(mem, 'GET', `/api/teams/${T}/audit`)).status === 403);
await webhook(ev('customer.subscription.deleted', sub('canceled')));
r = await call(own, 'GET', `/api/teams/${T}`);
check('a cancelled subscription falls back to Free', r.json.billing.plan === 'free');
check('nobody loses access to the designs', (await role(mem, P)) === 'editor');

// ---------------------------------------------------------------- leaving and deleting
check('a member leaves', (await call(x3, 'DELETE', `/api/teams/${T}/members/${x3.id}`)).status === 404);
check('a member leaves the team', (await call(mem, 'DELETE', `/api/teams/${T}/members/${mem.id}`)).status === 200);
check('and loses the team projects', (await role(mem, P)) === undefined);
check('a project moves back out', (await call(own, 'PUT', `/api/projects/${P}/team`, { teamId: null })).status === 200);
check('the owner deletes the team', (await call(own, 'DELETE', `/api/teams/${T}`)).status === 200);
check('its projects stay with their owners', (await role(x1, P2)) === 'editor' && (await role(adm, P2)) === undefined);
check('the team is gone', (await call(own, 'GET', `/api/teams/${T}`)).status === 404);
r = await call(own, 'GET', '/api/billing/me');
check('my own plan is Free with 500 credits', r.json.plan === 'free' && r.json.credits.monthly === 500);

// ---------------------------------------------------------------- the hosted Free plan's caps (run.sh sets KC_FREE_STORAGE_BYTES=5000)
{
  const form = new FormData();
  form.append('name', 'big-board');
  form.append('file', new Blob([`(kicad_sch (version 20260101) (generator "e2e") (title_block (comment 1 "${'x'.repeat(6000)}")))`]), 'big-board.kicad_sch');
  const first = await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${cap.jwt}` }, body: form });
  const BIG = (await first.json()).projectId;
  check('storage: an upload while under the cap is taken', first.ok && !!BIG);
  let me = (await call(cap, 'GET', '/api/billing/me')).json;
  check('storage: /api/billing/me reports what is used', me.storageBytes === 5000 && me.storageUsed > 5000, JSON.stringify(me));
  const second = new FormData(); second.append('name', 'more'); second.append('file', new Blob(['(kicad_sch)']), 'more.kicad_sch');
  const r2 = await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${cap.jwt}` }, body: second });
  const j2 = await r2.json().catch(() => ({}));
  check('storage: a new project past the cap is refused with 402', r2.status === 402 && j2.error === 'storage_full', `${r2.status} ${JSON.stringify(j2)}`);
  const small = await project(x2, 'small-board');
  check('storage: someone else is not affected', !!small);
  const cl = await call(cap, 'POST', `/api/projects/${small}/clone`);
  check('storage: a copy past the cap is refused', cl.status === 402, `${cl.status}`);

  // history: a version kept 100 days ago is hidden on Free and cannot be restored; a fresh one shows
  let v = await call(cap, 'POST', `/api/projects/${BIG}/versions`, { name: 'old one' });
  const oldV = v.json?.id || v.json?.versionId;
  v = await call(cap, 'POST', `/api/projects/${BIG}/versions`, { name: 'new one' });
  await db.query(`UPDATE versions SET created_at = now() - interval '100 days' WHERE id = $1`, [oldV]);
  const list = (await call(cap, 'GET', `/api/projects/${BIG}/versions`)).json.versions.map((x) => x.name);
  check('history: versions older than 90 days are hidden on Free', list.includes('new one') && !list.includes('old one'), JSON.stringify(list));
  const rs = await call(cap, 'POST', `/api/projects/${BIG}/versions/${oldV}/restore`);
  check('history: restoring one is refused with 402', rs.status === 402, `${rs.status} ${rs.text}`);
  const tl = (await call(cap, 'GET', `/api/projects/${BIG}/timeline`)).json;
  check('history: the timeline says how far back it goes', tl.historyDays === 90, JSON.stringify(tl.historyDays));
  await db.query(`UPDATE versions SET created_at = now() WHERE id = $1`, [oldV]);
}

// ---------------------------------------------------------------- the MCP tool
async function mcp(who, args) {
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${who.jwt}`, 'mcp-protocol-version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'teams', arguments: args } }) });
  const j = await r.json(); const text = j.result?.content?.find((c) => c.type === 'text')?.text || JSON.stringify(j.error);
  let data = null; try { data = JSON.parse(text); } catch { /* prose */ }
  return { isError: !!j.result?.isError || !j.result, text, data };
}
let m = await mcp(own, { action: 'create', name: 'MCP Team' });
check('mcp: create a team', !m.isError && m.data?.name === 'MCP Team', m.text);
m = await mcp(own, { action: 'invite', team: 'MCP Team', invitee: mem.login, role: 'member' });
check('mcp: invite gives a link', !m.isError && /\/teams\/join\//.test(m.data?.url), m.text);
await call(mem, 'POST', `/api/teams/join/${m.data.url.split('/').pop()}`);
const P3 = await project(own, 'mcp-board');
m = await mcp(own, { action: 'move_project', team: 'MCP Team', which_project: 'mcp-board' });
check('mcp: move a project in', !m.isError && (await role(mem, P3)) === 'editor', m.text);
m = await mcp(own, { action: 'set_role', team: 'MCP Team', user: mem.login, role: 'guest' });
check('mcp: set a role', !m.isError && (await role(mem, P3)) === undefined, m.text);
m = await mcp(own, { action: 'get', team: 'MCP Team' });
check('mcp: get shows members, projects and the plan', !m.isError && m.data.members.length === 2 && m.data.projects.length === 1 && m.data.billing.plan === 'free', m.text);
m = await mcp(own, { action: 'billing', team: 'MCP Team', interval: 'month' });
check('mcp: billing gives a checkout link', !m.isError && m.data.link === 'https://checkout.stripe.test/cs_1', m.text);
m = await mcp(mem, { action: 'invite', team: 'MCP Team' });
check('mcp: a guest cannot invite', m.isError, m.text);
m = await mcp(own, { action: 'list' });
check('mcp: list', !m.isError && m.data.teams.some((t) => t.name === 'MCP Team' && t.role === 'owner'), m.text);

console.log(`\n${pass} passed, ${fail} failed`);
await db.end();
stub.close();
process.exit(fail ? 1 : 0);
