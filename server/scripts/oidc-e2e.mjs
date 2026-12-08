// oidc-e2e.mjs — Sign in with Google and Microsoft (src/oidc.rs) against a stand-in provider.
// Server env: KC_GOOGLE_CLIENT_ID/SECRET, KC_MICROSOFT_CLIENT_ID/SECRET and KC_{GOOGLE,MICROSOFT}_OIDC_BASE
// pointing at http://127.0.0.1:8192/{google,microsoft}.  Run: E2E_PG_URL=… node oidc-e2e.mjs
import http from 'node:http';
import pg from 'pg';

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };

// ---- the stand-in provider: whoever `next` names signs in
let next = null; const codes = new Map(); let n = 0; const seen = [];
const stub = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); const [, provider, step] = u.pathname.split('/');
  let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
    seen.push({ provider, step, query: Object.fromEntries(u.searchParams), body });
    if (step === 'authorize') {
      const code = `c${++n}`; codes.set(code, { provider, ...next });
      res.writeHead(302, { location: `${u.searchParams.get('redirect_uri')}?code=${code}&state=${encodeURIComponent(u.searchParams.get('state'))}` }); return res.end();
    }
    if (step === 'token') {
      const f = new URLSearchParams(body); const c = codes.get(f.get('code'));
      const ok = c && f.get('client_secret') === `${provider}-secret` && f.get('grant_type') === 'authorization_code';
      res.writeHead(ok ? 200 : 400, { 'content-type': 'application/json' }); return res.end(JSON.stringify(ok ? { access_token: `tok-${f.get('code')}`, token_type: 'Bearer' } : { error: 'invalid_grant' }));
    }
    if (step === 'userinfo') {
      const c = codes.get((req.headers.authorization || '').replace('Bearer tok-', ''));
      res.writeHead(c ? 200 : 401, { 'content-type': 'application/json' }); return res.end(JSON.stringify(c ? c.info : {}));
    }
    res.writeHead(404); res.end();
  });
});
await new Promise((r) => stub.listen(8192, '127.0.0.1', r));

const db = new pg.Client({ connectionString: process.env.E2E_PG_URL }); await db.connect();

const cookieOf = (r, name) => (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).find((c) => c.startsWith(name + '='));
/** One sign-in through `provider` as `info`; returns the session cookie, where it ended and the last page. */
async function signIn(provider, info, { next: to = '/', tamper = false, start } = {}) {
  next = { info };
  const r1 = await fetch(start || `${BASE}/auth/${provider}/login?next=${encodeURIComponent(to)}`, { redirect: 'manual' });
  const stateCookie = cookieOf(r1, 'kc_oidc_state');
  const r2 = await fetch(r1.headers.get('location'), { redirect: 'manual' });
  const cb = r2.headers.get('location');
  const r3 = await fetch(cb, { redirect: 'manual', headers: { cookie: tamper ? 'kc_oidc_state=nope' : stateCookie } });
  return { status: r3.status, session: cookieOf(r3, 'kc_session'), location: r3.headers.get('location'), text: await r3.text(), authorizeUrl: r1.headers.get('location') };
}
const me = async (session) => (await (await fetch(`${BASE}/api/me`, { headers: { cookie: session } })).json());

// the choice
const page = await (await fetch(`${BASE}/signin?next=/teams`)).text();
check('signin page offers Google and Microsoft', /\/auth\/google\/login\?next=%2Fteams/.test(page) && /\/auth\/microsoft\/login\?next=%2Fteams/.test(page), page.slice(0, 300));

// a new Google account
let s = await signIn('google', { sub: 'g-1', email: 'Jane.Doe@acme.test', email_verified: true, name: 'Jane Doe', picture: 'https://pic/1' }, { next: '/teams' });
check('google: sign-in sets a session and returns to next', s.status === 303 || s.status === 302 ? !!s.session && s.location === '/teams' : false, `${s.status} ${s.location} ${s.text.slice(0, 200)}`);
check('google: asks for openid email profile', /scope=openid%20email%20profile|scope=openid\+email\+profile/.test(s.authorizeUrl), s.authorizeUrl);
let m = await me(s.session);
check('google: a new account with a non-GitHub login', m.login === 'jane.doe_g' && m.name === 'Jane Doe', JSON.stringify(m));
const janeId = m.id;
s = await signIn('google', { sub: 'g-1', email: 'jane.doe@acme.test', email_verified: true, name: 'Jane Doe' });
check('google: the same person signs in to the same account', (await me(s.session)).id === janeId);

// joins an existing account by a verified email
const gh = (await db.query(`INSERT INTO users (github_id, login, email) VALUES (-9400, 'bob-gh', 'bob@acme.test')
  ON CONFLICT (github_id) DO UPDATE SET email = EXCLUDED.email RETURNING id`)).rows[0].id;
s = await signIn('google', { sub: 'g-2', email: 'BOB@acme.test', email_verified: true, name: 'Bob' });
check('google: a verified email joins the existing account', String((await me(s.session)).id) === String(gh));
s = await signIn('google', { sub: 'g-3', email: 'bob@acme.test', email_verified: false, name: 'Mallory' });
m = await me(s.session);
check('google: an unverified email does not', String(m.id) !== String(gh) && m.login === 'bob_g', JSON.stringify(m));

// Microsoft: the email never joins an account
s = await signIn('microsoft', { sub: 'ms-1', email: 'bob@acme.test', name: 'Bob M' });
m = await me(s.session);
check('microsoft: its email does not join an existing account', String(m.id) !== String(gh) && /_ms$/.test(m.login), JSON.stringify(m));
const tok = seen.filter((x) => x.provider === 'microsoft' && x.step === 'token').pop();
check('microsoft: the code goes back with the client secret and callback', /client_secret=microsoft-secret/.test(tok.body) && /redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A8099%2Fauth%2Fmicrosoft%2Fcallback/.test(tok.body), tok.body);

// refusals
s = await signIn('google', { sub: 'g-4', email: 'x@acme.test', email_verified: true }, { tamper: true });
check('a callback from another browser is refused', s.status === 400 && !s.session, `${s.status}`);
const r = await fetch(`${BASE}/auth/okta/login`, { redirect: 'manual' });
check('an unknown provider is 404', r.status === 404, `${r.status}`);

// the desktop app
const auth = await fetch(`${BASE}/auth/desktop/authorize?code_challenge=abc&code_challenge_method=S256&redirect_uri=${encodeURIComponent('http://127.0.0.1:5555/cb')}&state=st`, { redirect: 'manual' });
const choice = await auth.text();
const link = (choice.match(/href="(\/auth\/google\/login\?desktop=[^"]+)"/) || [])[1];
check('desktop: sign-in offers the choice', auth.status === 200 && !!link, choice.slice(0, 300));
s = await signIn('google', { sub: 'g-1', email: 'jane.doe@acme.test', email_verified: true }, { start: BASE + link.replace(/&amp;/g, '&') });
check('desktop: Google ends on the Allow page for that account', s.status === 200 && s.text.includes('jane.doe_g') && s.text.includes('127.0.0.1:5555'), `${s.status} ${s.text.slice(0, 200)}`);
const again = await fetch(BASE + link.replace(/&amp;/g, '&'), { redirect: 'manual' });
check('desktop: the ticket works once', again.status === 400, `${again.status}`);

console.log(`\n${pass} passed, ${fail} failed`);
await db.end(); stub.close();
process.exit(fail ? 1 : 0);
