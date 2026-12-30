// Browser test of the Onshape part of File ▸ Export ▸ MCAD Exchange, with real clicks: connect an account (API keys,
// Connect with Onshape), link the board, the state of the link, send, check, review, the enclosure, the options, the
// end of the link; every kind of trouble; somebody else's link, a viewer; the keyboard, a narrow window, the dark
// theme; and the notice on the board when changes from a mechanical CAD tool wait for review.
//
// Onshape's side of Junction's server (/api/me/onshape, /api/projects/{id}/onshape) is played by this script, so that
// nothing here calls Onshape and every answer can be had: slow, refused, lost.  Everything else is the real thing.
// Setup as mcad-addins-ui.mjs (local server with KC_DEV_LOGIN=1, throwaway database, Playwright), about a minute:
//   E2E_PG_URL=… E2E_JWT_SECRET=… [SHOTS=/some/dir] node onshape-link-ui.mjs
import crypto from 'node:crypto';
import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const here = path.dirname(fileURLToPath(import.meta.url));
require(path.join(here, '..', 'static', 'kicad-canvas.js'));
require(path.join(here, '..', 'static', 'pcb-tools.js'));
const X = globalThis.PcbTools.mcadIdx;

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL, SHOTS = process.env.SHOTS || '';
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
let pass = 0, fail = 0;
const began = Date.now(), check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${String(Math.round((Date.now() - began) / 1000)).padStart(3)} s  ${name}${!ok ? ' — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 500) : ''}`); ok ? pass++ : fail++; return ok; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; let v; do { try { v = await fn(); } catch { v = null; } if (v) return v; await sleep(60); } while (Date.now() < end); return v; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const mint = (sub, login) => { const now = Math.floor(Date.now() / 1000); const h = b64({ alg: 'HS256', typ: 'JWT' }), b = b64({ sub, login, iat: now, exp: now + 3600 }); return `${h}.${b}.${crypto.createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url')}`; };

// ---------------------------------------------------------------- a project with a board, an editor and a viewer
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL }); await db.connect();
const user = async (n, login, name) => (await db.query('INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login, name = EXCLUDED.name RETURNING id', [n, login, name])).rows[0].id;
const adaId = await user(-9491, 'ons-ada', 'Ada'), vicId = await user(-9492, 'ons-vic', 'Vic');
await db.query('DELETE FROM projects WHERE owner_id = $1', [adaId]);
const jwt = mint(adaId, 'ons-ada'), vicJwt = mint(vicId, 'ons-vic');
let rpc = 0;
const tool = async (name, args) => {
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name, arguments: args } }) });
  const m = await r.json(); const t = (m.result?.content || []).map((c) => c.text).join(''); if (m.result?.isError || m.error) throw new Error(t || JSON.stringify(m.error)); try { return JSON.parse(t); } catch { return t; }
};
const BOARD = JSON.parse(cp.execFileSync('node', [path.join(here, '..', 'mcad', 'tests', 'ts_bridge.js')], { input: '{"op":"board"}' }).toString()).text;
const form = new FormData();
form.append('archive', new Blob([makeZip([['sensor.kicad_pcb', BOARD], ['sensor.kicad_pro', JSON.stringify({ meta: { filename: 'sensor.kicad_pro', version: 3 } })], ['test-jig.kicad_pcb', BOARD]])], { type: 'application/zip' }), 'p.zip');
form.append('name', 'Sensor');
const project = await (await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${jwt}` }, body: form })).json();
const doc = project.docs.find((d) => d.path === 'sensor.kicad_pcb'), panel = project.docs.find((d) => d.path === 'test-jig.kicad_pcb'), pid = project.projectId;
await db.query('INSERT INTO permissions (project_id, user_id, role, created_by) VALUES ($1, $2, $3, $4)', [pid, vicId, 'viewer', adaId]);
/** Changes from a mechanical CAD tool, kept for review: parts moved by (dx, dy), and a hole. */
let sent = 0, page;
const items = () => page.evaluate(() => window.PcbTools.mcadIdx.idxItems(window.CollabEditor.kdoc));
const propose = async (system, moves, hole) => {
  const base = await items();
  const changes = Object.entries(moves).map(([ref, [dx, dy]]) => { const was = base.find((i) => i.name === ref); return { item: { ...was, x: was.x + dx, y: was.y + dy }, was }; });
  if (hole) changes.push({ item: { key: `MCAD_HOLE_${sent}`, kind: 'hole', name: 'M3 boss', x: hole[0], y: hole[1], d: 3.2, plated: false } });
  return tool('mcad_exchange', { project: pid, action: 'import', idx: X.writeIdx({ kind: 'changes', items: [], system, changes }), hold: true, file: `${system} changes ${++sent}.idx` });
};

/** Somebody else changes what the project file keeps of the exchange, over the collaboration socket. */
const editExchange = (change) => new Promise((ok, no) => {
  const pro = project.docs.find((d) => d.docType === 'kicad_pro'), ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws`), send = (o) => ws.send(JSON.stringify(o)), late = setTimeout(() => no(new Error('the project file did not open')), 15000); let file = null;
  ws.onerror = () => no(new Error('the socket failed')); ws.onopen = () => send({ type: 'hello', proto: 1, token: jwt, clientId: 'ons-test', linkToken: null, client: 'web' });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data), kept = (list) => (list || []).flatMap((o) => o.changes).flatMap((c) => c.properties || []).filter((x) => x.name === 'junction.mcad_exchange').map((x) => x.after.v).pop();
    if (m.type === 'hello_ok') send({ type: 'join_doc', docId: pro.docId });
    else if (m.type === 'snapshot') {
      file = JSON.parse(m.file); const v = change(kept(m.thenOps) || file.junction?.mcad_exchange || {}); file.junction = { ...file.junction, mcad_exchange: v };
      send({ type: 'op', docId: pro.docId, clientOpId: `ons-test:${crypto.randomUUID()}`, baseSeq: null, changes: [{ id: 'project', kind: 'MODIFIED', typeName: 'PROJECT_FILE', properties: [{ name: 'junction.mcad_exchange', after: { type: 'json', v } }] }] });
    } else if (m.type === 'ack') {   // as the editor does: the edit, then the whole file
      clearTimeout(late); ws.close();
      fetch(`${BASE}/api/docs/${pro.docId}/snapshots?seq=${m.seq}`, { method: 'POST', headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/octet-stream' }, body: JSON.stringify(file) }).then((r) => (r.ok ? ok() : no(new Error(`snapshot ${r.status}`))), no);
    } else if (m.type === 'error') { clearTimeout(late); ws.close(); no(new Error(m.message)); }
  };
});

// ---------------------------------------------------------------- Onshape's side of the server
const ID = (c) => c.repeat(24), LINK = '11111111-2222-4333-8444-555555555555', HOME = 'https://cad.onshape.com';
const now = (back = 0) => new Date(Date.now() - back * 1000).toISOString();
const srv = {
  oauth: true, account: null, link: null, state: null, rev: 1, log: [], next: [], owner: 'ons-ada',
  tabs: [{ id: ID('1'), name: 'Sensor', type: 'partstudio', board: true }, { id: ID('2'), name: 'Enclosure', type: 'partstudio', board: false }, { id: ID('3'), name: 'Whole product', type: 'assembly', board: false }],
};
const account = (o = {}) => ({ kind: 'keys', name: 'Ada Lovelace', baseUrl: HOME, allowance: 2500, usedYear: 118, usedToday: 4, connectedAt: now(86400), problem: null, ...o });
const newLink = (o = {}) => ({ id: LINK, docId: doc.docId, name: 'Sensor', url: `${HOME}/documents/${ID('a')}/w/${ID('b')}/e/${ID('1')}`, documentId: ID('a'), workspaceId: ID('b'), dataTab: ID('d'), featureTab: ID('f'), studioTab: ID('1'),
  auto: true, parts: 'all', minHeight: 0, dailyCap: 60, sentAt: now(), checkedAt: now(), changedInOnshapeAt: null, waiting: null, problem: null, problemCode: null, callsToday: 4, callsTotal: 57, webhook: true, ...o });
const asked = (re) => srv.log.filter((l) => re.test(l.key));
const refuse = (match, status, error, message, more = {}) => srv.next.push({ match, status, body: { error, message }, ...more });
const slow = (match, delay) => srv.next.push({ match, delay });
/** What the board's Onshape side holds after a sync, as the window's own tools write it. */
const inOnshape = () => page.evaluate((o) => window.PcbTools.onshape.startLink(window.CollabEditor.kdoc, o).state, { name: 'Sensor', parts: srv.link.parts, minHeight: srv.link.minHeight });
async function play(route, me) {
  const rq = route.request(), u = new URL(rq.url()), body = rq.postData() ? JSON.parse(rq.postData()) : null;
  const key = `${rq.method()} ${u.pathname.replace(/^\/api\/projects\/[^/]+/, '/project').replace(/^\/api/, '')}`;
  srv.log.push({ key, query: u.search, body });
  const i = srv.next.findIndex((n) => n.match.test(key)), n = i < 0 ? {} : srv.next.splice(i, 1)[0];
  const answer = (o, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(o) }).catch(() => {});
  if (n.delay) await sleep(n.delay);
  if (n.lost) return route.abort('connectionfailed').catch(() => {});
  if (n.status) return answer(n.body, n.status);
  const mine = { oauth: srv.oauth, account: me === 'ons-ada' ? srv.account : null };
  const link = () => (srv.link ? { ...srv.link, owner: { login: srv.owner, name: srv.owner === 'ons-ada' ? 'Ada' : 'Eli Fox', me: srv.owner === me } } : null);
  if (key === 'GET /me/onshape') return answer(mine);
  if (key === 'PUT /me/onshape/keys') { srv.account = account({ baseUrl: body.baseUrl || HOME, allowance: body.allowance || 2500, usedYear: 1, usedToday: 1 }); if (srv.link) Object.assign(srv.link, { problem: null, problemCode: null, waiting: null }); return answer({ ...mine, account: srv.account }); }
  if (key === 'PATCH /me/onshape') { srv.account.allowance = body.allowance; return answer(mine); }
  if (key === 'DELETE /me/onshape') { srv.account = null; return answer({ ...mine, account: null }); }
  if (key === 'GET /project/onshape') return answer({ link: link(), ...mine });
  if (key === 'POST /project/onshape/link') {
    srv.link = newLink({ name: body.target.new ? body.name : 'Machine', auto: body.options.auto, parts: body.options.parts, minHeight: body.options.minHeight }); srv.state = body.state; return answer({ link: link() });
  }
  if (!srv.link || !key.includes(LINK)) return answer({ error: 'not_found', message: 'not found' }, 404);
  if (/^PATCH/.test(key)) { Object.assign(srv.link, body); return answer({ link: link() }); }
  if (/^DELETE/.test(key)) { srv.link = null; return answer({ ok: true, note: null }); }
  if (/^PUT .*\/state$/.test(key)) { if (body.rev !== srv.rev) return answer({ error: 'stale', message: 'Somebody else changed it in the meantime.' }, 409); srv.state = body.state; return answer({ rev: ++srv.rev }); }
  if (/\/state$/.test(key)) return answer({ state: srv.state, rev: srv.rev, link: link() });
  if (/\/tabs$/.test(key)) return answer({ tabs: srv.tabs });
  if (body.enclosure) return answer({ text: 'Enclosure is in the project: 2 parts, in place around the board.', docId: doc.docId, parts: ['Case', 'Lid'] });
  if (body.send) srv.state = await inOnshape();
  Object.assign(srv.link, { checkedAt: now(), callsToday: srv.link.callsToday + 3, callsTotal: srv.link.callsTotal + 3, waiting: null, problem: null, problemCode: null, changedInOnshapeAt: null }, body.send ? { sentAt: now() } : {});
  return answer({ text: body.send ? 'Sent to Onshape.' : 'Nothing has changed in Onshape.', in_step: true, waiting: null, sent: 1, calls: 3 });
}

// ---------------------------------------------------------------- the browser
const browser = await chromium.launch(), errors = [], consoleText = [];
/** The board of the project open in a browser of its own, as `me`. */
async function openBoard(me, token, query = '') {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, acceptDownloads: true }), p = await context.newPage();
  p.on('pageerror', (e) => errors.push(`${me}: ${e}`)); p.on('console', (m) => consoleText.push(m.text()));
  await p.route((u) => /^\/api\/(me|projects\/[^/]+)\/onshape(\/|$)/.test(u.pathname), (r) => play(r, me));
  await p.route((u) => u.pathname === '/api/onshape/oauth/start', (r) => { const u = new URL(r.request().url()), next = new URL(u.searchParams.get('next'), BASE); srv.log.push({ key: 'GET /onshape/oauth/start', query: u.search }); next.searchParams.set(...(srv.oauthSays || ['onshape', 'ok'])); return r.fulfill({ status: 302, headers: { location: next.href } }); });
  // the parts' 3D models: none, unless the test has one to give (their heights are estimates then)
  await p.route((u) => u.pathname === '/api/kicad-lib/model', (r) => (srv.model ? r.fulfill({ status: 200, contentType: 'model/step', body: srv.model }) : r.fulfill({ status: 404, contentType: 'application/json', body: '{}' })));
  await p.goto(`${BASE}/auth/dev?jwt=${token}&next=${encodeURIComponent(`/p/${pid}/edit?doc=${doc.docId}${query}`)}`);
  await ready(p); return p;
}
async function ready(p) {
  await p.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.kdoc.items.size > 3 && window.PcbTools && window.PcbTools.mcadIdx && window.KDialogs, null, { timeout: 90000 });
  // what the server and this page work out together (pcb-tools/onshape.ts); without it, only what this window needs of it
  await p.evaluate(() => {
    if (window.PcbTools.onshape) return;
    const M = window.PcbTools.mcadIdx, goes = (o) => (i) => i.kind !== 'component' || o.parts === 'all' || (o.parts === 'tall' && (i.height || 0) > o.minHeight);
    window.PcbTools.onshape = { startLink: (d, o) => ({ data: JSON.stringify({ v: 1, seq: 1, name: o.name }), state: { v: 1, seq: 1, base: M.idxItems(d) } }), unsent: (d, s, o) => M.diffItems(s.base.filter(goes(o)), M.idxItems(d).filter(goes(o))), claimReview: (s, date, now) => (s.answering && s.answering.date === date && now - Date.parse(s.answering.at) < 60000 ? null : { ...s, answering: { date, at: now.toISOString() } }) };
  });
}
let shots = 0;
const shot = async (name, p = page) => { if (!SHOTS) return; await sleep(120); await p.screenshot({ path: path.join(SHOTS, `${String(++shots).padStart(2, '0')}-${name}.png`) }); };
const theme = (t, p = page) => p.evaluate((x) => { document.documentElement.dataset.theme = x; }, t);
const menu = async (p, ...path_) => {
  await p.click('#kmenus [data-menu="file"] > button');
  for (let i = 0; i < path_.length; i++) { const loc = p.locator('#kmenus [data-menu="file"] .dd').locator(`text=/^${path_[i]}/`).first(); if (i < path_.length - 1) await loc.hover(); else await loc.click(); }
};
const win = (p = page) => p.locator('.kd-dialog').filter({ hasText: 'MCAD Exchange (IDX)' }).first();
const ons = (key, p = page) => win(p).locator(`[data-k="${key}"]`), btn = (key, p = page) => ons(`ons-${key}`, p);
const states = async (p = page) => (await ons('ons-state', p).allTextContents()).join(' | ');
const said = async (p = page) => ((await ons('ons-said', p).count()) ? ons('ons-said', p).textContent() : '');
const openWindow = async (p = page) => { await menu(p, 'Export', 'MCAD Exchange'); await win(p).waitFor({ timeout: 15000 }); await until(async () => !/Reading the link/.test(await ons('onshape', p).textContent())); };
const closeWindow = async (p = page) => { await win(p).locator('.kd-foot .btn', { hasText: /^Close$/ }).click(); await win(p).waitFor({ state: 'detached' }); };
const sub = (key, p = page) => p.locator(`.kd-overlay[data-k="${key}"]`), ok = (key) => sub(key).locator('[data-k="sub-ok"]'), told = async (key) => ((await sub(key).locator('[data-k="ons-form-said"]').isVisible()) ? sub(key).locator('[data-k="ons-form-said"]').textContent() : '');
const gone = (key) => sub(key).waitFor({ state: 'detached', timeout: 8000 });
const focused = (p = page) => p.evaluate(() => document.activeElement && (document.activeElement.dataset.k || document.activeElement.tagName));
const again = async () => { await closeWindow(); await openWindow(); };   // the window as somebody finds it who opens it now
const at = (ref) => page.evaluate((r) => { for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'footprint' && it.ref === r) { const a = it.node.find((c) => Array.isArray(c) && c[0] === 'at'); return [+a[1], +a[2]]; } return null; }, ref);
const near = (a, b) => !!a && Math.abs(a[0] - b[0]) < 1e-3 && Math.abs(a[1] - b[1]) < 1e-3;

page = await openBoard('ons-ada', jwt);
await page.waitForFunction(() => window.CollabEditor.ws && window.CollabEditor.ws.readyState === 1);

// ---------------------------------------------------------------- nobody is connected
await openWindow();
check('nobody connected: one sentence says what the link does', /in step with this board.*for your review/.test(await ons('onshape').textContent()), await ons('onshape').textContent());
check('Connect with Onshape and Use API Keys are offered', (await btn('oauth').isVisible()) && (await btn('keys').isVisible()) && (await ons('onshape').locator('button').count()) === 2);
await shot('not-connected');
srv.oauth = false; await again();
check('a server without the Onshape sign-in offers only the keys', (await btn('oauth').count()) === 0 && (await btn('keys').getAttribute('class')).includes('primary'));

// API keys
const ACCESS = 'on_ACCESSaccess0123456789', SECRET_KEY = 'zzSECRETsecret9876543210';
await btn('keys').click(); await sub('onshapeKeys').waitFor();
const access = sub('onshapeKeys').locator('[data-k="ons-access"]'), secret = sub('onshapeKeys').locator('[data-k="ons-secret"]'), address = sub('onshapeKeys').locator('[data-k="ons-address"]');
check('the keys are typed into password fields, the first has the keyboard', (await access.getAttribute('type')) === 'password' && (await secret.getAttribute('type')) === 'password' && (await focused()) === 'ons-access', await focused());
check('it says where Onshape makes keys, and links there', /My account.*Developer > API keys > Create new API key/.test(await sub('onshapeKeys').textContent()) && /^https:\/\/cad\.onshape\.com\//.test(await sub('onshapeKeys').locator('a').getAttribute('href')));
await page.keyboard.press('Enter');
check('Enter without keys: it asks for both', /Paste both keys/.test(await told('onshapeKeys')) && !asked(/^PUT/).length, await told('onshapeKeys'));
await access.fill(ACCESS); await secret.fill('wrong'); await address.fill('https://onshape.com.evil.example/');
await page.keyboard.press('Enter');
check('an address that is not Onshape\'s is refused before anything is sent', /ends in \.onshape\.com/.test(await told('onshapeKeys')) && !asked(/^PUT/).length, await told('onshapeKeys'));
await address.fill('acme.onshape.com/documents'); await shot('keys');
refuse(/^PUT/, 409, 'onshape_signin', 'Onshape does not accept these keys. Check that both are copied completely and that they belong to this address.', { delay: 700 });
await ok('onshapeKeys').click(); await ok('onshapeKeys').click({ force: true }); await page.keyboard.press('Enter');
check('while it checks, the button says so', /Checking/.test(await ok('onshapeKeys').textContent()));
await until(async () => /does not accept/.test(await told('onshapeKeys')));
check('wrong keys: the reason is shown, what was typed stays, three presses ask once', /does not accept these keys/.test(await told('onshapeKeys')) && ['sub-ok', 'ons-secret'].includes(await focused()) && (await access.inputValue()) === ACCESS && asked(/^PUT/).length === 1 && (await ok('onshapeKeys').textContent()) === 'Connect', { told: await told('onshapeKeys'), n: asked(/^PUT/).length });
await shot('keys-refused');
await secret.fill(SECRET_KEY);
await sub('onshapeKeys').locator('[data-k="ons-plan"]').click(); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
const plan = await sub('onshapeKeys').locator('[data-k="ons-plan"]').evaluate((e) => e.value);
await ok('onshapeKeys').click(); await gone('onshapeKeys');
const put = asked(/^PUT/).pop().body;
check('the keys go to the server once, with the address and the plan', put.accessKey === ACCESS && put.secretKey === SECRET_KEY && put.baseUrl === 'https://acme.onshape.com' && put.allowance === 5000 && plan === '5000', { ...put, plan });
await until(async () => /Connected/.test(await said()));
check('it says whose account is connected, and the next step has the keyboard', /Connected to Onshape as Ada Lovelace\./.test(await said()) && (await focused()) === 'ons-link', { said: await said(), f: await focused() });
const kept = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + document.documentElement.outerHTML + [...document.querySelectorAll('input')].map((i) => i.value).join(' ') + location.href + JSON.stringify(window.CollabEditor.proSettings || ''));
check('the keys are not kept in the page, its storage or the console', ![ACCESS, SECRET_KEY].some((k) => kept.includes(k) || consoleText.some((t) => t.includes(k))));

// ---------------------------------------------------------------- link the board
await shot('connected');
await btn('link').click(); await sub('onshapeLink').waitFor();
const lk = (key) => sub('onshapeLink').locator(`[data-k="${key}"]`);
check('a new document with the project\'s name is proposed', (await lk('ons-target-0').isChecked()) && (await lk('ons-name').inputValue()).toLowerCase() === 'sensor', await lk('ons-name').inputValue());
check('the height is asked only for "taller than"', !(await lk('ons-min-height').isVisible()));
await lk('ons-parts').click(); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
check('taller than: a height in mm', await lk('ons-min-height').isVisible());
await shot('link-form');
await lk('ons-url').click();
check('a click in the address chooses the document I have', (await lk('ons-target-1').isChecked()) && !(await lk('ons-target-0').isChecked()) && (await focused()) === 'ons-url', await focused());
const wrongs = [['', /Paste the address/], ['https://example.com/documents/x', /not an address of Onshape/], [`${HOME}/documents/${ID('a')}/v/${ID('b')}/e/${ID('c')}`, /saved version/], [`${HOME}/documents/${ID('a')}`, /copy the whole address/]];
let wrongOk = true, wrongSaid = [];
for (const [t, re] of wrongs) { await lk('ons-url').fill(t); await page.keyboard.press('Enter'); const s = await told('onshapeLink'); wrongSaid.push(s); if (!re.test(s)) wrongOk = false; }
check('addresses that cannot work are refused with the reason, before anything is sent', wrongOk && !asked(/^POST .*link$/).length, wrongSaid);
await shot('link-address');
await lk('ons-target-0').click(); await lk('ons-name').fill('Sensor board'); await lk('ons-min-height').fill('1.2');
refuse(/^POST .*link$/, 409, 'onshape_public_only', 'This plan makes public documents only.');
await ok('onshapeLink').click();
const mb = page.locator('[data-k="messagebox"]'); await mb.waitFor();
check('a plan with public documents only: it says who could see what, and asks', /Anyone on the internet can find.*outline.*parts/s.test(await mb.textContent()), await mb.textContent());
await shot('public-question');
await page.keyboard.press('Escape'); await mb.waitFor({ state: 'detached' }); await sleep(200);
check('no: nothing is made, the form is still there', asked(/^POST .*link$/).length === 1 && (await sub('onshapeLink').isVisible()) && (await ok('onshapeLink').textContent()) === 'Link');
refuse(/^POST .*link$/, 409, 'onshape_public_only', 'This plan makes public documents only.'); slow(/^POST .*link$/, 900);
await ok('onshapeLink').dblclick(); await mb.waitFor(); await mb.locator('.btn', { hasText: 'Make It Public' }).click();
await sleep(300);
check('while the document is made, the button says so', /Linking/.test(await ok('onshapeLink').textContent()));
await gone('onshapeLink');
const posts = asked(/^POST .*link$/).map((l) => l.body);
check('yes: one public document, with the name, the parts and the board\'s data', posts.length === 3 && posts[1].target.new.public === false && posts[2].target.new.public === true && posts[2].name === 'Sensor board' && posts[2].options.parts === 'tall' && posts[2].options.minHeight === 1.2 && posts[2].options.auto === true && posts[2].docId === doc.docId && typeof posts[2].data === 'string' && !!posts[2].state, posts.map((p) => ({ ...p, data: 0, state: 0 })));
await until(async () => /Linked/.test(await said()));

// ---------------------------------------------------------------- linked: the state, send, check
const all = async () => ons('onshape').textContent();
check('linked: the document, a link that opens it in a new tab, the times, the calls', /Sensor board/.test(await all()) && (await btn('open').getAttribute('href')) === srv.link.url && (await btn('open').getAttribute('target')) === '_blank' && /1 of 5,000 this year/.test(await all()) && /4 today \(keeping in step stops at 60 a day\), 57 in all/.test(await all()), await all());
check('in step', /^In step with Onshape\.$/.test(await states()), await states());
check('the usual next thing has the keyboard', (await focused()) === 'ons-send', await focused());
await shot('linked');
Object.assign(srv.link, { parts: 'all', minHeight: 0 }); srv.state = await inOnshape(); await again();
const u1 = await at('U1');
await tool('apply_changes', { project: pid, document: 'sensor.kicad_pcb', title: 'U1 over', edits: [{ op: 'move', ref: 'U1', x: u1[0] + 1, y: u1[1] }] });
await until(async () => near(await at('U1'), [u1[0] + 1, u1[1]])); srv.link.waiting = 'send'; await again();
check('a part moved on the board: it says what is not in Onshape yet, and that it goes by itself', /1 change on the board is not in Onshape yet: U1\. It goes there by itself in a few minutes\./.test(await states()), await states());
await shot('to-send');
slow(/sync$/, 700); srv.log.length = 0;
await btn('send').click(); await btn('send').click({ force: true }); await btn('check').click({ force: true });
check('Send Now is at work: it says so', /Sending/.test(await btn('send').textContent())); await shot('sending');
await until(async () => /Sent to Onshape/.test(await said()));
check('several presses send once, and look at Onshape as well', asked(/sync$/).length === 1 && asked(/sync$/)[0].body.send === true && asked(/sync$/)[0].body.check === true, asked(/sync$/));
check('after it: in step', (await until(async () => /^In step/.test(await states()))) && /7 today/.test(await all()), await states());
srv.link.changedInOnshapeAt = now(-5); await again();
check('changed in Onshape after the last look: it says so', /changed in Onshape after the last check/.test(await states()), await states());
srv.log.length = 0; await btn('check').click(); await until(async () => /Nothing has changed/.test(await said()));
check('Check Onshape Now sends nothing', asked(/sync$/).length === 1 && asked(/sync$/)[0].body.send === false && asked(/sync$/)[0].body.check === true, asked(/sync$/));
Object.assign(srv.link, { waiting: 'cap', callsToday: 60 }); srv.link.changedInOnshapeAt = null; await again();
check('the day\'s calls are used up: it says so', /Today's 60 calls are used up/.test(await states()), await states());
Object.assign(srv.link, { waiting: null, callsToday: 7 });

// keep in step on and off, and a switch that does not get through
await again(); srv.log.length = 0;
await btn('auto').click(); await until(async () => asked(/^PATCH/).length && !(await btn('auto').isChecked()) && !srv.link.auto);
check('keep in step: off', asked(/^PATCH/)[0].body.auto === false && !(await btn('auto').isChecked()) && (await focused()) === 'ons-auto', { log: asked(/^PATCH/), f: await focused() });
srv.next.push({ match: /^PATCH/, lost: true }); await btn('auto').click(); await until(async () => /could not be reached/.test(await said()));
check('the connection is lost: it says so, and the box shows what is true', /could not be reached/.test(await said()) && !(await btn('auto').isChecked()), await said());
await btn('auto').click(); await until(async () => srv.link.auto && (await btn('auto').isChecked()));
check('and on again', srv.link.auto && (await btn('auto').isChecked()));

// ---------------------------------------------------------------- changes from Onshape: the review
await closeWindow();
const before = await at('U1');
await propose('Onshape', { U1: [2, 0.5], C1: [1, 1] }, [46, 4]);
srv.link.waiting = 'review';
const bar = page.locator('#toast.kinfobar');
await until(() => bar.isVisible());
check('with the window closed, an info bar says that Onshape sent changes', /Onshape sent 3 changes to this board\. They wait for your review\./.test(await bar.textContent().catch(() => '')), await bar.textContent().catch(() => 'none'));
await shot('notice');
await bar.locator('.kinfobar-link').click();
const pd = sub('idxProposals'); await pd.waitFor({ timeout: 15000 });
check('Review opens the window with the changes', (await win().isVisible()) && (await pd.locator('tbody tr').count()) === 3 && /^Changes from Onshape/.test(await pd.locator('.kd-title').textContent()), await pd.locator('.kd-title').textContent());
const c1 = pd.locator('tbody tr').filter({ hasText: 'C1' }); await c1.locator('input[type="checkbox"]').uncheck(); await c1.locator('input[type="text"]').fill('C1 stays by the pin');
await shot('review');
await pd.locator('[data-k="sub-cancel"]').click();
check('not now: the window says what waits', /3 changes from Onshape wait for review/.test(await states()), await states());
await shot('to-review');
await btn('review').click(); await pd.waitFor(); await c1.locator('input[type="checkbox"]').uncheck();
srv.log.length = 0; await ok('idxProposals').dblclick(); await gone('idxProposals');
await until(async () => /Sent to Onshape/.test(await said()));
check('taken: U1 moved once, the answer goes to Onshape at once', near(await at('U1'), [before[0] + 2, before[1] + 0.5]) && asked(/sync$/).length === 1 && asked(/sync$/)[0].body.send === true, { u1: await at('U1'), before, log: asked(/sync$/) });
check('nothing waits any more', /^In step/.test(await states()), await states());
const st = await tool('mcad_exchange', { project: pid, action: 'status' });
check('the project file has no changes to review left', !st.inbox, st.inbox);

// two people with the same changes open: the second answer changes nothing
await propose('Onshape', { U1: [-2, -0.5] }); await until(async () => /1 change from Onshape waits/.test(await states()));
await btn('review').click(); await pd.waitFor();
await propose('Onshape', { U1: [-3, 1] });
const held = await at('U1'); await ok('idxProposals').click(); await mb.waitFor();
check('newer changes came while the review was open: it says so and changes nothing', /newer changes/.test(await mb.textContent()) && near(await at('U1'), held), await mb.textContent());
await mb.locator('.btn').last().click();
await until(async () => /1 change from Onshape waits/.test(await states())); await btn('review').click(); await pd.waitFor(); await pd.locator('input[type="checkbox"]').uncheck();
srv.log.length = 0; await ok('idxProposals').click(); await gone('idxProposals'); await until(async () => asked(/sync$/).length && /^In step/.test(await states()) && !/Sending/.test(await btn('send').textContent()));
check('all turned down: Onshape hears that as well', asked(/sync$/).length === 1 && asked(/sync$/)[0].body.send === true, asked(/sync$/));
await propose('Onshape', { U1: [0.25, 0] }); await until(async () => /1 change from Onshape waits/.test(await states()));

// two answers at the same moment: the second one finds the first at it
await btn('review').click(); await pd.waitFor();
const waits = await page.evaluate(() => JSON.parse(window.CollabEditor.proSettings).junction.mcad_exchange.inbox); srv.state = { ...srv.state, answering: { date: waits.date, at: now() } };
const still = await at('U1'); await ok('idxProposals').click(); await mb.waitFor();
check('somebody else is answering at this very moment: it says so and changes nothing', /Somebody else has just answered/.test(await mb.textContent()) && near(await at('U1'), still), await mb.textContent());
await mb.locator('.btn').last().click(); delete srv.state.answering;

// the project's other board: what waits for it is opened there, not taken here
await closeWindow(); await editExchange((x) => ({ ...x, inbox: { ...x.inbox, doc: panel.docId, date: now() } }));
await until(async () => /test-jig/.test(await bar.textContent()));
check('changes for another board of the project are announced with its name', /Onshape sent 1 change to test-jig\.kicad_pcb\. It waits for your review\.\s*Open/.test(await bar.textContent().catch(() => '')), await bar.textContent().catch(() => 'none'));
await openWindow();
check('the window says for which board they are, and offers no review here', /1 change for test-jig\.kicad_pcb/.test(await ons('inbox').textContent()) && (await btn('review').count()) === 0 && !/from Onshape waits for review/.test(await states()), { i: await ons('inbox').textContent(), s: await states() });
await shot('other-board');
await ons('review').click(); await page.waitForFunction((id) => window.CollabEditor.kdoc && new URLSearchParams(location.search).get('doc') === id, panel.docId, { timeout: 15000 });
await until(async () => /to this board/.test(await bar.textContent()));
check('Open that board: there it is announced, with Review', /Onshape sent 1 change to this board\. It waits for your review\.\s*Review/.test(await bar.textContent().catch(() => '')), await bar.textContent().catch(() => 'none'));
await editExchange((x) => ({ ...x, inbox: null })); await until(async () => /have been reviewed/.test(await bar.textContent()), 5000);
check('reviewed by somebody else: the bar says so', /The changes from Onshape have been reviewed\./.test(await bar.textContent().catch(() => '')), await bar.textContent().catch(() => 'none'));
await page.goto(`${BASE}/p/${pid}/edit?doc=${doc.docId}`); await ready(page); await openWindow(); await until(async () => /^In step/.test(await states()));

// ---------------------------------------------------------------- the enclosure
await btn('enclosure').focus(); slow(/tabs$/, 500); await page.keyboard.press('Enter'); await sub('onshapeEnclosure').waitFor();
check('the tabs are read: it says so', /Reading the tabs/.test(await sub('onshapeEnclosure').textContent()));
await sub('onshapeEnclosure').locator('.ons-tabs input').first().waitFor();
const picked = () => sub('onshapeEnclosure').locator('.ons-tabs label:has(input:checked)').textContent();
check('the tabs of the document, the one called Enclosure chosen', (await sub('onshapeEnclosure').locator('.ons-tabs label').count()) === 3 && /^Enclosure/.test(await picked()), await picked());
await page.keyboard.press('ArrowDown'); check('the arrow keys choose another', /^Whole product/.test(await picked()), await picked()); await page.keyboard.press('ArrowUp');
await shot('enclosure');
srv.log.length = 0; srv.next.push({ match: /sync$/, status: 200, body: { text: 'Onshape is still exporting the tab. Press Bring In again in a minute.', pending: true } });
await page.keyboard.press('Enter'); await until(async () => /still exporting/.test(await told('onshapeEnclosure')));
check('Onshape is still at it: the form stays and says so', /still exporting/.test(await told('onshapeEnclosure')) && (await ok('onshapeEnclosure').textContent()) === 'Bring In', await told('onshapeEnclosure'));
await ok('onshapeEnclosure').click(); await gone('onshapeEnclosure'); await until(async () => /in the project/.test(await said()));
check('brought in: what came, and Open it', /2 parts, in place around the board\. Open it/.test(await said()) && asked(/sync$/)[1].body.enclosure.elementId === ID('2') && asked(/sync$/)[1].body.enclosure.type === 'partstudio', { said: await said(), log: asked(/sync$/) });
check('the keyboard is back on the button', (await focused()) === 'ons-enclosure', await focused());
refuse(/tabs$/, 409, 'onshape_unreachable', 'Onshape did not answer. Try again in a few minutes.'); await btn('enclosure').click(); await until(async () => /did not answer/.test(await told('onshapeEnclosure')));
check('the tabs cannot be read: the reason', /did not answer/.test(await told('onshapeEnclosure')), await told('onshapeEnclosure'));
await page.keyboard.press('Escape'); await gone('onshapeEnclosure');
check('Escape closes the form, not the window', await win().isVisible());

// ---------------------------------------------------------------- options, the account
await btn('options').click(); await sub('onshapeOptions').waitFor(); srv.log.length = 0;
await sub('onshapeOptions').locator('[data-k="ons-cap"]').fill('0'); await page.keyboard.press('Enter');
check('no calls a day is not a number to stop at', /from 1 to 10,000/.test(await told('onshapeOptions')) && !asked(/^PATCH/).length, await told('onshapeOptions'));
await shot('options');
await sub('onshapeOptions').locator('[data-k="ons-cap"]').fill('100'); await sub('onshapeOptions').locator('[data-k="ons-parts"]').click(); await page.keyboard.press('End'); await page.keyboard.press('Enter');
await ok('onshapeOptions').click(); await gone('onshapeOptions'); await until(async () => /Saved/.test(await said()));
check('options are saved, and what to press next is said', asked(/^PATCH/)[0].body.dailyCap === 100 && asked(/^PATCH/)[0].body.parts === 'none' && /Send Now puts the other choice/.test(await said()) && /stops at 100 a day/.test(await all()), { log: asked(/^PATCH/), said: await said() });
Object.assign(srv.link, { parts: 'all' });
await btn('account').click(); await sub('onshapeAccount').waitFor(); await shot('account');
await sub('onshapeAccount').locator('[data-k="ons-plan"]').click(); await page.keyboard.press('End'); await page.keyboard.press('Enter');
const own = sub('onshapeAccount').locator('[data-k="ons-plan-own"]');
check('another number of calls: a field for it, with the keyboard', (await own.isVisible()) && (await focused()) === 'ons-plan-own', await focused());
await own.fill('lots'); await page.keyboard.press('Enter'); check('not a number: it says so', /as a number/.test(await told('onshapeAccount')), await told('onshapeAccount'));
await own.fill('7,500'); await page.keyboard.press('Enter'); await gone('onshapeAccount');
check('the plan is saved', srv.account.allowance === 7500 && (await until(async () => /of 7,500 this year/.test(await all()))), srv.account);
await btn('account').click(); await sub('onshapeAccount').locator('[data-k="ons-disconnect"]').click(); await mb.waitFor(); await shot('disconnect');
await mb.locator('.btn', { hasText: 'Disconnect' }).click(); await gone('onshapeAccount');
await until(async () => /not connected to your Onshape account/.test(await states()));
check('disconnected: it says what stops and offers to connect again', srv.account === null && /not connected to your Onshape account any more/.test(await states()) && (await btn('keys').isVisible()), await states());
await shot('trouble-disconnected');

// ---------------------------------------------------------------- trouble, and what to do about it
const trouble = async (code, text, o = {}) => { srv.account = account(o.account); Object.assign(srv.link, { waiting: 'trouble', problem: text, problemCode: code }); await again(); return states(); };
let s = await trouble('onshape_signin', 'Onshape does not accept this account\'s sign-in any more. Connect it again.', { account: { problem: 'Onshape does not accept this account\'s sign-in any more. Connect it again.' } });
check('signed out by Onshape: connect again', /Connect it again/.test(s) && (await btn('keys').isVisible()), s); await shot('trouble-signin');
s = await trouble('onshape_limit', 'Junction has used the 2500 calls a year set for this Onshape account. Raise the number if your plan has more.', { account: { usedYear: 2500 } });
check('the year\'s calls are used up: change the number', /used the 2500 calls a year/.test(s) && (await btn('fix-account').isVisible()), s); await shot('trouble-limit');
await btn('fix-account').click(); await sub('onshapeAccount').waitFor(); await page.keyboard.press('Escape'); await gone('onshapeAccount');
s = await trouble('onshape_no_access', 'Onshape has no such document or tab for this account: it was deleted, or it is not shared with that account.');
check('the document is gone: remove the link and link again', /was deleted.*remove the link and link the board again/.test(s), s);
s = await trouble('feature', 'The Junction board feature fails in Onshape: the outline crosses itself.');
check('the feature fails in Onshape: where to look', /outline crosses itself.*Open the board's Part Studio in Onshape/.test(s), s); await shot('trouble-feature');
s = await trouble('onshape_unreachable', 'Onshape did not answer. Try again in a few minutes.');
check('Onshape is down: said once', (s.match(/try again/ig) || []).length === 1, s);
refuse(/sync$/, 500, 'internal', 'relation "x" does not exist'); await btn('check').click(); await until(async () => /Something went wrong/.test(await said()));
check('a fault of our own server is not shown in its own words', /Something went wrong on Junction's server \(500\)/.test(await said()) && !/relation/.test(await said()), await said());
Object.assign(srv.link, { waiting: null, problem: null, problemCode: null });

// somebody else's link
srv.owner = 'ons-eli'; await again();
check('somebody else\'s link: whose account it works with', /Eli Fox's\. Everything this link does counts on that account/.test(await all()) && (await btn('send').isVisible()) && !/this year/.test(await all()), await all()); await shot('somebody-elses');
s = await trouble('onshape_signin', 'Onshape does not accept this account\'s sign-in any more. Connect it again.');
check('their sign-in ended: who can fix it', /Eli Fox can connect it again/.test(s) && (await btn('keys').count()) === 0, s);
srv.owner = 'ons-ada'; Object.assign(srv.link, { waiting: null, problem: null, problemCode: null });

// the link cannot be read
refuse(/^GET \/project\/onshape$/, 503, 'busy', 'Junction is restarting.'); await closeWindow(); await menu(page, 'Export', 'MCAD Exchange'); await btn('again').waitFor();
check('the link cannot be read: the reason, and try again', /could not be read\. Junction is restarting\./.test(await states()), await states());
await btn('again').click(); check('try again works', await until(async () => /^In step/.test(await states())), await states());

// ---------------------------------------------------------------- a viewer
await propose('Onshape', { U1: [0.5, 0] });
const vic = await openBoard('ons-vic', vicJwt); await openWindow(vic);
await until(async () => /wait/.test(await states(vic)));
check('a viewer sees the state, and nothing to press', /1 change from Onshape waits for review/.test(await states(vic)) && (await ons('onshape', vic).locator('button').count()) === 0 && (await btn('auto', vic).isDisabled()) && (await btn('open', vic).isVisible()) && (await win(vic).locator('.kd-foot button:visible').allInnerTexts()).join() === 'Close', { s: await states(vic), n: await ons('onshape', vic).locator('button').count(), foot: await win(vic).locator('.kd-foot button:visible').allInnerTexts() });
check('a viewer is not asked to review', (await vic.locator('#toast.kinfobar').filter({ hasText: 'review' }).count()) === 0);
await shot('viewer', vic); await vic.context().close();

// ---------------------------------------------------------------- the notice, for every CAD tool and only once
await until(async () => /1 change from Onshape waits/.test(await states()));
await closeWindow(); await page.reload(); await ready(page); await sleep(1500);
check('changes seen in the window are not announced again after a reload', !(await bar.isVisible()), await bar.textContent().catch(() => ''));
await tool('mcad_exchange', { project: pid, action: 'send_baseline', inline: true }); await propose('FreeCAD', { C1: [0.5, 0] }); await until(() => bar.isVisible());
check('changes from FreeCAD are announced as well', /FreeCAD sent 1 change to this board\. It waits for your review\./.test(await bar.textContent().catch(() => '')), await bar.textContent().catch(() => 'none'));
await theme('dark'); await shot('notice-dark'); await theme('light');
await sleep(4300); await page.reload(); await ready(page); await sleep(1500);
check('seen once: not again after a reload', !(await bar.isVisible()), await bar.textContent().catch(() => ''));
await openWindow(); check('the window has them for review', /FreeCAD sent changes: 1 change/.test(await ons('inbox').textContent()), await ons('inbox').textContent());
await ons('review').click(); await pd.waitFor(); srv.log.length = 0; await ok('idxProposals').click(); await gone('idxProposals'); await sleep(500);
check('an answer to FreeCAD is not sent to Onshape by this window', !asked(/sync$/).length, asked(/sync$/));

// ---------------------------------------------------------------- the end of the link
await btn('remove').click(); await sub('onshapeRemove').waitFor(); await shot('remove'); srv.log.length = 0;
await page.keyboard.press('Escape'); await gone('onshapeRemove'); check('Escape: still linked', !!srv.link && !asked(/^DELETE/).length && (await focused()) === 'ons-remove', await focused());
await btn('remove').click(); await sub('onshapeRemove').locator('input[type="radio"]').nth(1).click();
srv.next.push({ match: /^DELETE/, delay: 400 }); await ok('onshapeRemove').dblclick(); await gone('onshapeRemove'); await until(async () => /link is removed/.test(await said()));
check('removed, the tabs in Onshape with it, asked once', asked(/^DELETE/).length === 1 && /tabs=delete/.test(asked(/^DELETE/)[0].query) && /tabs in Onshape are deleted/.test(await said()) && (await btn('link').isVisible()), { log: asked(/^DELETE/), said: await said() });

// ---------------------------------------------------------------- Connect with Onshape: there and back
srv.account = null; srv.oauth = true; await again(); srv.account = account({ kind: 'oauth' });
srv.log.length = 0; await btn('oauth').click(); await page.waitForURL(/\/edit/); await ready(page);
await win().waitFor({ timeout: 15000 }); await until(async () => /Connected/.test(await said()));
check('back from Onshape: the window is open again and says so', /Connected to Onshape\./.test(await said()) && asked(/oauth\/start/).length === 1 && decodeURIComponent(asked(/oauth\/start/)[0].query).includes(`next=${new URL(page.url()).pathname}?doc=${doc.docId}`), { said: await said(), log: asked(/oauth/) });
await btn('account').click(); await sub('onshapeAccount').waitFor(); check('an account that signed in has a number of calls, not a plan', !(await sub('onshapeAccount').locator('[data-k="ons-plan"]').isVisible()) && (await own.isVisible()) && /by signing in to Onshape/.test(await sub('onshapeAccount').textContent())); await page.keyboard.press('Escape'); await gone('onshapeAccount');
srv.account = null; srv.oauthSays = ['onshape_error', 'Onshape was not connected: access was not allowed.']; await again(); await btn('oauth').click(); await page.waitForTimeout(500); await ready(page);
await win().waitFor({ timeout: 15000 }); await until(async () => /not allowed/.test(await said()));
check('turned down in Onshape: the reason', /access was not allowed/.test(await said()) && (await btn('oauth').isVisible()), await said());

// ---------------------------------------------------------------- dark, and a narrow window
await theme('dark'); await btn('keys').click(); await sub('onshapeKeys').waitFor(); await shot('keys-dark'); await page.keyboard.press('Escape');
srv.account = account(); srv.link = newLink({ name: 'Sensor board' }); srv.state = await inOnshape(); await again(); await shot('linked-dark');
await btn('enclosure').click(); await sub('onshapeEnclosure').locator('.ons-tabs input').first().waitFor(); await shot('enclosure-dark'); await page.keyboard.press('Escape');
await page.setViewportSize({ width: 420, height: 860 }); await sleep(300);
/** Whether a dialog keeps inside the window, and nothing in it is cut off or runs over. */
const fits = (key) => page.evaluate((k) => { const d = (k ? document.querySelector(`.kd-overlay[data-k="${k}"] .kd-dialog`) : [...document.querySelectorAll('.kd-dialog')].find((x) => /MCAD Exchange/.test(x.textContent))), r = d.getBoundingClientRect(), b = d.querySelector('.kd-body'), over = [...d.querySelectorAll('.ons *, .kd-foot *')].filter((e) => { const q = e.getBoundingClientRect(); return q.width && (q.right > r.right + 0.5 || q.left < r.left - 0.5); }).map((e) => e.dataset.k || e.className || e.tagName); return { ok: r.left >= 0 && r.right <= innerWidth && b.scrollWidth <= b.clientWidth + 1 && !over.length, r: [r.left, r.right], b: [b.scrollWidth, b.clientWidth], over: over.slice(0, 6) }; }, key);
let f = await fits(''); check('a narrow window: the state fits', f.ok, f); await shot('narrow-dark'); await theme('light'); await shot('narrow');
await btn('options').click(); await sub('onshapeOptions').waitFor(); f = await fits('onshapeOptions'); check('a narrow window: the options fit', f.ok, f); await page.keyboard.press('Escape');
await btn('enclosure').click(); await sub('onshapeEnclosure').locator('.ons-tabs input').first().waitFor(); f = await fits('onshapeEnclosure'); check('a narrow window: the tabs fit', f.ok, f); await page.keyboard.press('Escape');
srv.link = null; srv.account = null; await sleep(100); await page.setViewportSize({ width: 1440, height: 900 }); await again(); await page.setViewportSize({ width: 420, height: 860 });
await btn('keys').click(); await sub('onshapeKeys').waitFor(); f = await fits('onshapeKeys'); check('a narrow window: the keys fit', f.ok, f); await shot('narrow-keys'); await page.keyboard.press('Escape');
srv.account = account(); await page.setViewportSize({ width: 1440, height: 900 }); await again(); await page.setViewportSize({ width: 420, height: 860 });
await btn('link').click(); await sub('onshapeLink').waitFor(); f = await fits('onshapeLink'); check('a narrow window: the link form fits', f.ok, f); await shot('narrow-link'); await page.keyboard.press('Escape');

// ---------------------------------------------------------------- a height that is known only after the board was linked
await page.setViewportSize({ width: 1440, height: 900 }); srv.link = newLink({ waiting: 'send' }); srv.state = await inOnshape(); srv.model = fs.readFileSync(path.join(here, '..', '..', 'demos', 'cm5_minima', '3d_lib', 'M.2-B.step'));
const late = await openBoard('ons-ada', jwt); await openWindow(late); await until(async () => /real heights? of/.test(await states(late)), 30000);
check('heights read from the 3D models after the board was linked: said as that, and that they go by themselves', /^The real heights? of \d+ parts? (is|are) not in Onshape yet: .*C1.*\. (It goes there by itself|They go there by themselves) in a few minutes\.$/.test(await states(late)), await states(late)); await shot('real-height', late);
srv.link.waiting = null; await closeWindow(late); await openWindow(late); await until(async () => /Send Now/.test(await states(late)), 30000); check('and when nothing is due, that Send Now brings them', /Send Now brings (it|them) there\.$/.test(await states(late)), await states(late)); srv.model = null; await late.context().close();

check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
await browser.close(); await db.end();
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
