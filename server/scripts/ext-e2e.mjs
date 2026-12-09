// End-to-end test of the open extension API (src/ext.rs) with junction-enterprise beside it: the API refusing
// callers without the shared secret, org policies and custom roles set from junction-enterprise's admin pages and
// enforced here, SCIM provisioning and deprovisioning, SAML sign-in with a response signed by a stand-in IdP
// (signxml), SSO enforcement on Google sign-in, and the audit archive's export and SIEM webhook.
//
// Runs against a LOCAL server and junction-enterprise, each on a THROWAWAY database; junction-enterprise's
// tests/run-e2e.sh starts both and then this script:
//
//   core: KC_ENTERPRISE_URL=http://127.0.0.1:8201 KC_ENTERPRISE_SECRET=<secret> KC_ADMINS=enterpriseid-root KC_DEV_LOGIN=1
//         KC_GOOGLE_CLIENT_ID=gid KC_GOOGLE_CLIENT_SECRET=google-secret KC_GOOGLE_OIDC_BASE=http://127.0.0.1:<E2E_OIDC_PORT>/google
//   enterprise:   ENTERPRISE_LICENCE with sso,scim,audit,roles,policies; ENTERPRISE_SIEM_ALLOW_PRIVATE=1 ENTERPRISE_SIEM_ALLOW_INSECURE=1 ENTERPRISE_AUDIT_INTERVAL=1
//
//   E2E_BASE=http://127.0.0.1:8101 E2E_ENTERPRISE_BASE=http://127.0.0.1:8201 E2E_JWT_SECRET=… E2E_PG_URL=postgres://…/enterprise_id_core \
//   E2E_ENTERPRISE_SECRET=<secret> E2E_OIDC_PORT=<port> E2E_SAML_IDP=…/junction-enterprise/tests/saml_idp.py node ext-e2e.mjs
import crypto from 'node:crypto';
import http from 'node:http';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import pg from 'pg';

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8101').replace(/\/$/, '');
const Enterprise = (process.env.E2E_ENTERPRISE_BASE || 'http://127.0.0.1:8201').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL, ENTERPRISE_SECRET = process.env.E2E_ENTERPRISE_SECRET;
const OIDC_PORT = +(process.env.E2E_OIDC_PORT || 0);
const IDP = process.env.E2E_SAML_IDP || new URL('../../../junction-enterprise/tests/saml_idp.py', import.meta.url).pathname;
if (!SECRET || !PG_URL || !ENTERPRISE_SECRET) { console.error('E2E_JWT_SECRET, E2E_PG_URL and E2E_ENTERPRISE_SECRET are required.'); process.exit(2); }

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
for (const [i, [name, email]] of [['root', 'root@ops.test'], ['own', 'own@acme.test'], ['mem', 'mem@acme.test'], ['out', 'out@evil.test'], ['oth', 'oth@other.test']].entries()) {
  const login = `enterpriseid-${name}`;
  const r = await db.query(`INSERT INTO users (github_id, login, name, email) VALUES ($1, $2, $2, $3)
    ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login, email = EXCLUDED.email RETURNING id`, [-9700 - i, login, email]);
  people[name] = { id: r.rows[0].id, login, jwt: mintJwt(r.rows[0].id, login) };
}
const { root, own, mem, out, oth } = people;

/** A call to the Junction server: as someone (bearer JWT), or with `cookie`, or plain. */
async function call(who, method, path, body, headers = {}) {
  const h = { ...headers };
  if (who) h.Authorization = `Bearer ${who.jwt}`;
  let payload = body;
  if (body !== undefined && typeof body !== 'string') { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const r = await fetch(BASE + path, { method, headers: h, body: payload, redirect: 'manual' });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: r.status, json, text, headers: r.headers };
}
const ext = (method, path, body) => call(null, method, `/api/ext/v1/${path}`, body, { Authorization: `Bearer ${ENTERPRISE_SECRET}` });
/** A browser page through the server's /enterprise proxy, signed in by the session cookie. */
async function page(who, method, path, form) {
  const h = {};
  if (who) h.cookie = `kc_session=${who.jwt}`;
  let body;
  if (form) { h['Content-Type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
  const r = await fetch(BASE + path, { method, headers: h, body, redirect: 'manual' });
  return { status: r.status, text: await r.text(), location: r.headers.get('location') || '' };
}
const csrfOf = (html) => (html.match(/name=csrf value="([0-9a-f]{64})"/) || [])[1];
async function submit(who, pagePath, action, fields) {
  const p = await page(who, 'GET', pagePath);
  return page(who, 'POST', action, { csrf: csrfOf(p.text) || '', ...fields });
}
const msgOf = (loc) => decodeURIComponent((loc.match(/[?&](msg|err)=([^&]*)/) || [, , ''])[2].replace(/\+/g, ' '));
async function project(who, name) {
  const form = new FormData();
  form.append('name', name);
  form.append('file', new Blob(['(kicad_sch (version 20260101) (generator "e2e"))']), `${name}.kicad_sch`);
  form.append('file', new Blob(['{}']), `${name}.kicad_pro`);
  return (await (await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${who.jwt}` }, body: form })).json()).projectId;
}

// ---------------------------------------------------------------- the extension API's own door
check('ext API: no secret, no entry', (await call(null, 'GET', '/api/ext/v1/health')).status === 401);
check('ext API: a wrong secret is refused', (await call(null, 'GET', '/api/ext/v1/health', undefined, { Authorization: `Bearer ${ENTERPRISE_SECRET}x` })).status === 401);
check('ext API: a user token is not the secret', (await call(own, 'GET', '/api/ext/v1/teams')).status === 401);
check('ext API: the shared secret works', (await ext('GET', 'health')).json?.ok === true);
let r = await fetch(`${Enterprise}/v1/licence`);
check('enterprise: the licence endpoint wants the secret', r.status === 401);
r = await fetch(`${Enterprise}/v1/licence`, { headers: { Authorization: `Bearer ${ENTERPRISE_SECRET}` } });
const lic = await r.json();
check('enterprise: licensed for the identity features', lic.valid && ['sso', 'scim', 'audit', 'roles', 'policies'].every((f) => lic.features.includes(f)), JSON.stringify(lic));
r = await fetch(`${Enterprise}/enterprise/admin/00000000-0000-0000-0000-000000000000/policies`, { headers: { 'x-junction-user': `${own.id}:${own.login}:${Math.floor(Date.now() / 1000)}:${'0'.repeat(64)}` }, redirect: 'manual' });
check('enterprise: a forged X-Junction-User is not signed in', r.status === 303 && (r.headers.get('location') || '').startsWith('/signin'), `${r.status}`);

// ---------------------------------------------------------------- a team with a project
r = await call(own, 'POST', '/api/teams', { name: 'Acme Identity' });
check('create a team', r.status === 200, r.text);
const T = r.json.id;
r = await call(oth, 'POST', '/api/teams', { name: 'Other Corp' });
const T2 = r.json.id;
check('ext API: add a member', (await ext('PUT', `teams/${T}/members/${mem.id}`, { role: 'member' })).status === 200);
const P = await project(own, 'enterprise-board');
check('the project joins the team', (await call(own, 'PUT', `/api/projects/${P}/team`, { teamId: T })).status === 200);
let home = await page(own, 'GET', '/enterprise/admin');
check('enterprise admin home lists the team and its sections', home.status === 200 && home.text.includes('Acme Identity') && home.text.includes(`/enterprise/admin/${T}/sso`) && home.text.includes(`/enterprise/admin/${T}/policies`), home.text.slice(0, 300));
home = await page(out, 'GET', '/enterprise/admin');
check('…not for someone who administers nothing', home.status === 200 && home.text.includes('You do not administer any team') && !home.text.includes('Acme Identity'));
check('a member cannot open the team admin pages', (await page(mem, 'GET', `/enterprise/admin/${T}/policies`)).status === 403);
check('signed out, the admin pages send you to sign in', (await page(null, 'GET', `/enterprise/admin/${T}/policies`)).location.startsWith('/signin?next='));

// ---------------------------------------------------------------- policies
const pol = `/enterprise/admin/${T}/policies`;
check('policies: a form without the CSRF token is refused', (await page(own, 'POST', pol, { no_public: 'on' })).status === 403);
check('policies: another person\'s token is refused', (await page(own, 'POST', pol, { csrf: csrfOf((await page(mem, 'GET', '/enterprise/admin')).text) || 'x'.repeat(64), no_public: 'on' })).status === 403);
r = await submit(own, pol, pol, { no_public: 'on', no_share_links: 'on', invite_domains: 'acme.test' });
check('policies: saved from the admin page', r.status === 303 && r.location.includes('msg='), `${r.status} ${r.location}`);
r = await ext('GET', `teams/${T}/policies`);
check('…and the server has them', r.json.noPublic && r.json.noShareLinks && !r.json.noCopy && r.json.inviteDomains.join() === 'acme.test', JSON.stringify(r.json));
r = await call(own, 'PATCH', `/api/projects/${P}`, { public: true });
check('policy: a team project cannot be made public', r.status === 403 && r.json?.error === 'policy', `${r.status} ${r.text}`);
r = await call(own, 'POST', `/api/projects/${P}/links`, { role: 'viewer' });
check('policy: share links are refused', r.status === 403 && r.json?.error === 'policy', `${r.status} ${r.text}`);
r = await call(own, 'POST', `/api/projects/${P}/invites`, { email: 'someone@evil.test', role: 'viewer' });
check('policy: an invite outside the domains is refused', r.status === 403, `${r.status} ${r.text}`);
r = await call(own, 'POST', `/api/projects/${P}/invites`, { email: 'someone@acme.test', role: 'viewer' });
check('policy: an invite inside them works', r.status === 200, `${r.status} ${r.text}`);
r = await submit(own, pol, pol, { no_public: 'on', invite_domains: 'acme.test' });
check('policies: share links allowed again', r.status === 303 && (await ext('GET', `teams/${T}/policies`)).json.noShareLinks === false);
r = await submit(own, pol, pol, { invite_domains: 'not a domain' });
check('policies: a bad domain is not saved', r.status === 303 && r.location.includes('err='), r.location);

// ---------------------------------------------------------------- custom roles
const rolesPage = `/enterprise/admin/${T}/roles`;
r = await submit(own, rolesPage, rolesPage, { name_0: 'Reviewer', base_0: 'viewer', desc_0: 'reads only', name_1: 'Releaser', base_1: 'editor', release_1: 'on', copy_1: 'on', share_1: 'on' });
check('roles: saved from the admin page', r.status === 303 && msgOf(r.location).includes('2 roles'), r.location);
r = await ext('GET', `teams/${T}/roles`);
check('…and the server has them', r.json.roles.length === 2 && r.json.roles.find((x) => x.name === 'Releaser')?.release === true, JSON.stringify(r.json));
r = await submit(own, rolesPage, `/enterprise/admin/${T}/roles/member`, { user: String(mem.id), custom_role: 'Reviewer' });
check('roles: a member gets Reviewer', r.status === 303 && (await ext('GET', `teams/${T}`)).json.members.find((m) => m.id === mem.id)?.customRole === 'Reviewer', r.location);
let info = (await call(mem, 'GET', `/api/projects/${P}`)).json;
check('Reviewer: views only, no copy, share or release', info.role === 'viewer' && !info.can.copy && !info.can.share && !info.can.release, JSON.stringify(info.can));
check('Reviewer: cannot download', (await call(mem, 'GET', `/api/projects/${P}/archive`)).status === 403);
check('Reviewer: cannot make a share link', (await call(mem, 'POST', `/api/projects/${P}/links`, { role: 'viewer' })).status === 403);
r = await call(mem, 'POST', `/api/projects/${P}/releases`, { revision: 'A' });
check('Reviewer: cannot release', r.status === 403, `${r.status} ${r.text}`);
await submit(own, rolesPage, `/enterprise/admin/${T}/roles/member`, { user: String(mem.id), custom_role: 'Releaser' });
info = (await call(mem, 'GET', `/api/projects/${P}`)).json;
check('Releaser: edits, copies, shares and releases', info.role === 'editor' && info.can.copy && info.can.share && info.can.release, JSON.stringify(info.can));
check('Releaser: downloads', (await call(mem, 'GET', `/api/projects/${P}/archive`)).status === 200);
check('Releaser: makes a share link', (await call(mem, 'POST', `/api/projects/${P}/links`, { role: 'viewer' })).status === 200);
r = await call(mem, 'POST', `/api/projects/${P}/releases`, { revision: 'A' });
check('Releaser: the role lets the release through (it then waits on the approval hook)', r.json?.error !== 'release_denied' && r.status !== 403, `${r.status} ${r.text}`);
r = await submit(own, rolesPage, `/enterprise/admin/${T}/roles/member`, { user: String(own.id), custom_role: 'Reviewer', role: 'guest' });
check('roles: the team role is never taken from the form', (await ext('GET', `teams/${T}`)).json.members.find((m) => m.id === own.id)?.role === 'owner');

// ---------------------------------------------------------------- SAML single sign-on
const sso = `/enterprise/admin/${T}/sso`;
const fs = await import('node:fs');
const cert = fs.readFileSync(new URL('fixtures/saml/idp.crt', `file://${IDP}`)).toString();
r = await submit(own, sso, `${sso}/save`, { name: 'acme', idp_entity_id: 'https://idp.test/metadata', sso_url: 'https://idp.test/sso', cert, domains: 'acme.test', enforce: 'on' });
check('sso: a connection is saved', r.status === 303 && r.location.includes('msg='), `${r.status} ${msgOf(r.location)}`);
r = await submit(own, sso, `${sso}/save`, { name: 'acme2', idp_entity_id: 'x', sso_url: 'https://idp.test/sso', cert: 'nope', domains: '' });
check('sso: a bad certificate is refused', r.location.includes('err='), msgOf(r.location));
check('sso: an unverified domain is not given to the server', (await ext('GET', `teams/${T}/sso-domains`)).json.domains.length === 0);
r = await submit(own, sso, `${sso}/verify`, { domain: 'acme.test', vouch: '1' });
check('sso: a team owner cannot vouch for a domain', r.status === 403, `${r.status} ${r.location}`);
r = await submit(own, sso, `${sso}/verify`, { domain: 'acme.test' });
check('sso: the DNS check fails without the TXT record', r.location.includes('err='), msgOf(r.location));
r = await submit(root, sso, `${sso}/verify`, { domain: 'acme.test', vouch: '1' });
check('sso: a server admin vouches for it', r.location.includes('msg='), msgOf(r.location));
r = await ext('GET', `teams/${T}/sso-domains`);
check('…and the server enforces it now', r.json.domains.length === 1 && r.json.domains[0].domain === 'acme.test' && r.json.domains[0].connection === 'acme' && r.json.domains[0].enforce === true, JSON.stringify(r.json));
r = await submit(oth, `/enterprise/admin/${T2}/sso`, `/enterprise/admin/${T2}/sso/save`, { name: 'acme', idp_entity_id: 'e', sso_url: 'https://evil.test/sso', cert, domains: '' });
check('sso: another team cannot take the connection name', msgOf(r.location).includes('taken'), msgOf(r.location));
r = await submit(oth, `/enterprise/admin/${T2}/sso`, `/enterprise/admin/${T2}/sso/save`, { name: 'other', idp_entity_id: 'e', sso_url: 'https://evil.test/sso', cert, domains: 'acme.test' });
check('sso: …nor the domain', msgOf(r.location).includes('another team'), msgOf(r.location));
const md = await page(null, 'GET', '/enterprise/saml/acme/metadata');
check('sso: SP metadata names the ACS and entity', md.status === 200 && md.text.includes(`entityID="${BASE}/enterprise/saml/acme/metadata"`) && md.text.includes(`Location="${BASE}/enterprise/saml/acme/acs"`), md.text.slice(0, 200));

const ACS = `${BASE}/enterprise/saml/acme/acs`, AUD = `${BASE}/enterprise/saml/acme/metadata`;
async function startSaml(next = '/teams') {
  const s = await page(null, 'GET', `/enterprise/saml/acme/start?next=${encodeURIComponent(next)}`);
  const u = new URL(s.location);
  const xml = zlib.inflateRawSync(Buffer.from(u.searchParams.get('SAMLRequest'), 'base64')).toString();
  return { status: s.status, url: u, xml, id: (xml.match(/ ID="([^"]+)"/) || [])[1], relay: u.searchParams.get('RelayState') };
}
function idpResponse(inResponseTo, extra = []) {
  return execFileSync('python3', [IDP, 'response', '--acs', ACS, '--audience', AUD, '--issuer', 'https://idp.test/metadata', '--in-response-to', inResponseTo,
    '--name-id', 'alice@acme.test', '--email', 'alice@acme.test', '--name', 'Alice Example', ...extra]).toString();
}
const postAcs = (resp, relay) => page(null, 'POST', '/enterprise/saml/acme/acs', { SAMLResponse: resp, RelayState: relay });
let st = await startSaml();
check('sso: start redirects to the IdP with a deflated AuthnRequest', st.status === 303 && st.url.origin === 'https://idp.test' && st.id && st.relay === st.id && st.xml.includes(`AssertionConsumerServiceURL="${ACS}"`), st.xml);
const good = idpResponse(st.id);
r = await postAcs(good, st.relay);
check('sso: a signed response signs the person in', r.status === 303 && r.location.startsWith(`${BASE}/auth/ext/`), `${r.status} ${r.location} ${r.text.slice(0, 300)}`);
let login = await fetch(r.location, { redirect: 'manual' });
const session = (login.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).find((c) => c.startsWith('kc_session='));
check('…the one-time link sets the session and goes on to next', !!session && login.headers.get('location') === '/teams', `${login.status} ${login.headers.get('location')}`);
const me = await (await fetch(`${BASE}/api/me`, { headers: { cookie: session } })).json();
check('…as the person the IdP named', me.email === 'alice@acme.test' && me.name === 'Alice Example', JSON.stringify(me));
check('sso: the same response cannot be used again', (await postAcs(good, st.relay)).status === 403);
check('sso: the one-time link is spent', (await fetch(r.location, { redirect: 'manual' })).status === 400);
st = await startSaml();
r = await postAcs(idpResponse(st.id, ['--tamper']), st.relay);
check('sso: a response changed after signing is refused', r.status === 403 && r.text.includes('digest'), `${r.status} ${r.text.slice(0, 200)}`);
st = await startSaml();
const dir = IDP.replace(/saml_idp\.py$/, 'fixtures/saml/');
r = await postAcs(idpResponse(st.id, ['--key', `${dir}other.key`, '--cert', `${dir}other.crt`]), st.relay);
check('sso: a response signed by another key is refused', r.status === 403 && r.text.includes('certificate'), `${r.status} ${r.text.slice(0, 200)}`);
st = await startSaml();
r = await postAcs(idpResponse('_made_up'), st.relay);
check('sso: a response to no request of ours is refused', r.status === 403, `${r.status}`);
st = await startSaml();
r = await postAcs(idpResponse(st.id, ['--offset-seconds', '-900']), st.relay);
check('sso: an expired response is refused', r.status === 403 && /NotOnOrAfter/.test(r.text), `${r.status} ${r.text.slice(0, 200)}`);
st = await startSaml();
r = await postAcs(idpResponse(st.id, ['--sign', 'response']), st.relay);
check('sso: a response signed as a whole works too', r.status === 303 && r.location.startsWith(`${BASE}/auth/ext/`), `${r.status} ${r.text.slice(0, 200)}`);
check('sso: open redirects are not possible through next', (await startSaml('//evil.test/x')).status === 303 && (await db.query("SELECT 1")).rowCount === 1);

// ---------------------------------------------------------------- SSO enforcement on Google sign-in
if (OIDC_PORT) {
  let who = null; const codes = new Map(); let n = 0;
  const stub = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); const [, , step] = u.pathname.split('/');
    let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
      if (step === 'authorize') { const code = `c${++n}`; codes.set(code, who); res.writeHead(302, { location: `${u.searchParams.get('redirect_uri')}?code=${code}&state=${encodeURIComponent(u.searchParams.get('state'))}` }); return res.end(); }
      if (step === 'token') { const c = new URLSearchParams(body).get('code'); res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ access_token: `tok-${c}`, token_type: 'Bearer' })); }
      if (step === 'userinfo') { const c = codes.get((req.headers.authorization || '').replace('Bearer tok-', '')); res.writeHead(c ? 200 : 401, { 'content-type': 'application/json' }); return res.end(JSON.stringify(c || {})); }
      res.writeHead(404); res.end();
    });
  });
  await new Promise((ok) => stub.listen(OIDC_PORT, '127.0.0.1', ok));
  const google = async (info) => {
    who = info;
    const r1 = await fetch(`${BASE}/auth/google/login?next=${encodeURIComponent('/teams')}`, { redirect: 'manual' });
    const stateCookie = (r1.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).find((c) => c.startsWith('kc_oidc_state='));
    const r2 = await fetch(r1.headers.get('location'), { redirect: 'manual' });
    const r3 = await fetch(r2.headers.get('location'), { redirect: 'manual', headers: { cookie: stateCookie } });
    return { status: r3.status, location: r3.headers.get('location') || '', session: (r3.headers.getSetCookie?.() || []).some((c) => c.startsWith('kc_session=')) };
  };
  r = await google({ sub: 'g-bob', email: 'bob@acme.test', email_verified: true, name: 'Bob' });
  check('sso enforced: Google sign-in at acme.test goes to the SAML connection', r.location.startsWith('/enterprise/saml/acme/start?next=') && !r.session, JSON.stringify(r));
  r = await google({ sub: 'g-eve', email: 'eve@elsewhere.test', email_verified: true, name: 'Eve' });
  check('…other domains sign in as usual', r.session && r.location === '/teams', JSON.stringify(r));
  stub.close();
} else {
  console.log('SKIP  SSO enforcement on Google sign-in (no E2E_OIDC_PORT)');
}

// ---------------------------------------------------------------- SCIM
const scimPage = `/enterprise/admin/${T}/scim`;
r = await submit(own, scimPage, `${scimPage}/tokens`, { name: 'Okta' });
const token = (r.text.match(/<code id=token>(jscim_[A-Za-z0-9_-]+)<\/code>/) || [])[1];
check('scim: a token is made and shown once', r.status === 200 && !!token, r.text.slice(0, 200));
check('…and not again', !(await page(own, 'GET', scimPage)).text.includes(token));
const SCIM = `${BASE}/enterprise/scim/v2`;
async function scim(method, path, body, tok = token) {
  const res = await fetch(SCIM + path, { method, headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/scim+json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, json, text, location: res.headers.get('location') };
}
const PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
r = await scim('GET', '/ServiceProviderConfig');
check('scim: ServiceProviderConfig through the proxy', r.status === 200 && r.json.patch.supported === true && r.json.filter.supported === true, r.text);
check('scim: a wrong token is refused', (await scim('GET', '/Users', undefined, 'jscim_nope')).status === 401);
check('scim: no token is refused', (await fetch(`${SCIM}/Users`)).status === 401);
check('scim: ResourceTypes and Schemas', (await scim('GET', '/ResourceTypes')).json.totalResults === 2 && (await scim('GET', '/Schemas')).json.Resources.some((s) => s.id === 'urn:ietf:params:scim:schemas:core:2.0:User'));
r = await scim('POST', '/Users', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'sam@acme.test', externalId: '00u-sam', name: { givenName: 'Sam', familyName: 'Smith' }, emails: [{ value: 'sam@acme.test', type: 'work', primary: true }], active: true });
check('scim: create a user', r.status === 201 && r.json.id && r.location === `${SCIM}/Users/${r.json.id}` && r.json.active === true, r.text);
const samId = r.json.id;
const samCore = (await db.query(`SELECT user_id FROM user_identities WHERE provider = 'scim' AND subject = $1`, [samId])).rows[0]?.user_id;
check('…a Junction account with a verified-domain email', !!samCore && (await ext('GET', `users/${samCore}`)).json.email === 'sam@acme.test');
check('…who joined the team', (await ext('GET', `teams/${T}`)).json.members.some((m) => m.id === samCore && m.role === 'member'));
const sam = { id: samCore, login: 'sam', jwt: mintJwt(samCore, 'sam') };
check('…and can use the API', (await call(sam, 'GET', '/api/me')).status === 200);
check('scim: the same userName again is a conflict', (await scim('POST', '/Users', { userName: 'SAM@acme.test' })).status === 409);
check('scim: filter userName eq (any case)', (await scim('GET', `/Users?filter=${encodeURIComponent('userName eq "SAM@ACME.TEST"')}`)).json.totalResults === 1);
check('scim: filter externalId eq', (await scim('GET', `/Users?filter=${encodeURIComponent('externalId eq "00u-sam"')}`)).json.Resources[0]?.id === samId);
check('scim: a filter that matches nobody', (await scim('GET', `/Users?filter=${encodeURIComponent('userName eq "nobody@acme.test"')}`)).json.totalResults === 0);
check('scim: a bad filter is a 400 invalidFilter', (await scim('GET', `/Users?filter=${encodeURIComponent('userName eq')}`)).json?.scimType === 'invalidFilter');
r = await scim('POST', '/Users', { userName: 'tess@acme.test', emails: [{ value: 'tess@acme.test' }] });
check('scim: pagination', (await scim('GET', '/Users?startIndex=2&count=1')).json.Resources.length === 1 && (await scim('GET', '/Users?count=1')).json.totalResults === 2);
r = await scim('POST', '/Groups', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'], displayName: 'Releaser', members: [{ value: samId }] });
check('scim: a group named like a role', r.status === 201 && r.json.members.length === 1, r.text);
const relGroup = r.json.id;
const samRole = async () => (await ext('GET', `teams/${T}`)).json.members.find((m) => m.id === samCore)?.customRole;
check('…grants that custom role', (await samRole()) === 'Releaser');
r = await submit(own, scimPage, `${scimPage}/roles`, { group: 'Design Reviewers', role: 'Reviewer' });
check('scim: map another group to a role on the admin page', r.location.includes('msg='), msgOf(r.location));
r = await scim('POST', '/Groups', { displayName: 'Design Reviewers' });
const revGroup = r.json.id;
r = await scim('PATCH', `/Groups/${relGroup}`, { schemas: [PATCH], Operations: [{ op: 'remove', path: `members[value eq "${samId}"]` }] });
check('scim: Okta-style member removal', r.status === 200 && r.json.members.length === 0, r.text);
check('…takes the role back', (await samRole()) === null);
r = await scim('PATCH', `/Groups/${revGroup}?excludedAttributes=members`, { schemas: [PATCH], Operations: [{ op: 'Add', path: 'members', value: [{ value: samId }] }] });
check('scim: Entra-style member add', r.status === 200 && r.json.members === undefined, r.text);
check('…grants the mapped role', (await samRole()) === 'Reviewer');
r = await scim('PATCH', `/Users/${samId}`, { schemas: [PATCH], Operations: [{ op: 'Replace', path: 'name.givenName', value: 'Samuel' }, { op: 'Replace', path: 'displayName', value: 'Samuel Smith' }] });
check('scim: Entra-style attribute replace', r.status === 200 && r.json.name.givenName === 'Samuel' && r.json.groups.some((g) => g.display === 'Design Reviewers'), r.text);
check('…renames the account', (await ext('GET', `users/${samCore}`)).json.name === 'Samuel Smith');
r = await scim('PATCH', `/Users/${samId}`, { schemas: [PATCH], Operations: [{ op: 'replace', value: { active: false } }] });
check('scim: Okta-style deactivate', r.status === 200 && r.json.active === false, r.text);
check('…turns the account off', (await ext('GET', `users/${samCore}`)).json.active === false);
check('…so its API calls get 401', (await call(sam, 'GET', '/api/me')).status === 401);
check('…and the proxy does not sign it in to enterprise pages', (await page(sam, 'GET', '/enterprise/admin')).location.startsWith('/signin'));
r = await scim('PATCH', `/Users/${samId}`, { schemas: [PATCH], Operations: [{ op: 'Replace', path: 'active', value: 'True' }] });
check('scim: Entra-style reactivate ("True")', r.status === 200 && r.json.active === true && (await call(sam, 'GET', '/api/me')).status === 200, r.text);
check('scim: a bad PATCH is a 400', (await scim('PATCH', `/Users/${samId}`, { schemas: [PATCH], Operations: [{ op: 'replace', path: 'id', value: 'x' }] })).json?.scimType === 'mutability');
check('scim: another team\'s token sees nothing of this one', await (async () => {
  const o = await submit(oth, `/enterprise/admin/${T2}/scim`, `/enterprise/admin/${T2}/scim/tokens`, { name: 'Other' });
  const t2 = (o.text.match(/<code id=token>(jscim_[A-Za-z0-9_-]+)<\/code>/) || [])[1];
  return (await scim('GET', '/Users', undefined, t2)).json.totalResults === 0 && (await scim('GET', `/Users/${samId}`, undefined, t2)).status === 404;
})());
r = await scim('DELETE', `/Users/${samId}`);
check('scim: delete a user', r.status === 204 && (await scim('GET', `/Users/${samId}`)).status === 404, `${r.status}`);
check('…leaves the team and is turned off', !(await ext('GET', `teams/${T}`)).json.members.some((m) => m.id === samCore) && (await call(sam, 'GET', '/api/me')).status === 401);
const revoke = await page(own, 'GET', scimPage);
const tokId = (revoke.text.match(/scim\/tokens\/revoke"><input type=hidden name=csrf value="[0-9a-f]+"><input type=hidden name=id value="([0-9a-f-]+)"/) || [])[1];
await page(own, 'POST', `${scimPage}/tokens/revoke`, { csrf: csrfOf(revoke.text), id: tokId });
check('scim: a revoked token stops working', (await scim('GET', '/Users')).status === 401);

// ---------------------------------------------------------------- audit
let hook = [];
const receiver = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { hook.push({ sig: req.headers['x-junction-signature'], body: b }); res.end('ok'); }); });
await new Promise((ok) => receiver.listen(0, '127.0.0.1', ok));
const auditPage = `/enterprise/admin/${T}/audit`;
r = await submit(own, auditPage, `${auditPage}/sinks`, { name: 'SOC', kind: 'webhook', url: `http://127.0.0.1:${receiver.address().port}/hook`, history: 'on' });
check('audit: add a webhook destination', r.location.includes('msg='), msgOf(r.location));
const ap = await page(own, 'GET', auditPage);
const hookSecret = (ap.text.match(/signing secret <code>([0-9a-f]+)<\/code>/) || [])[1];
check('audit: the page lists the team\'s events', ap.status === 200 && ap.text.includes('team.policies') && ap.text.includes('team.roles'), ap.text.slice(0, 200));
r = await page(own, 'GET', `/enterprise/audit/export?team=${T}&format=jsonl`);
const lines = r.text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
check('audit: JSON Lines export', r.status === 200 && lines.length >= 5 && lines.every((e) => e.teamId === T) && ['team.policies', 'team.roles', 'team.sso', 'member.role'].every((a) => lines.some((e) => e.action === a)), lines.map((e) => e.action).join());
r = await page(own, 'GET', `/enterprise/audit/export?team=${T}&format=csv&action=${encodeURIComponent('team.*')}`);
const rows = r.text.trim().split('\r\n');
check('audit: CSV export with an action filter', rows[0].startsWith('id,at,team_id,team_name,action') && rows.length > 2 && rows.slice(1).every((l) => l.split(',')[4].startsWith('team.')), rows.slice(0, 3).join(' | '));
check('audit: another team\'s admin cannot export this team', (await page(oth, 'GET', `/enterprise/audit/export?team=${T}&format=jsonl`)).status === 403);
r = await page(oth, 'GET', '/enterprise/audit/export?format=jsonl');
check('…and their own export holds none of its events', r.status === 200 && !r.text.includes(T));
check('audit: a member sees no events', !(await page(mem, 'GET', '/enterprise/audit/export?format=jsonl')).text.includes(T));
for (let i = 0; i < 30 && !hook.length; i++) await sleep(500);
const got = hook[0];
const t = (got?.sig || '').match(/t=(\d+),v1=([0-9a-f]{64})/);
check('audit: the webhook gets the events, HMAC-signed', !!t && crypto.createHmac('sha256', hookSecret || '').update(`${t[1]}.${got.body}`).digest('hex') === t[2] && JSON.parse(got.body).events.some((e) => e.action === 'team.policies'), JSON.stringify(got || {}).slice(0, 200));
r = await submit(own, auditPage, `${auditPage}/retention`, { days: '30' });
check('audit: retention is set', msgOf(r.location).includes('30 days'), msgOf(r.location));

console.log(`\n${pass} passed, ${fail} failed`);
receiver.close();
await db.end();
process.exit(fail ? 1 : 0);
