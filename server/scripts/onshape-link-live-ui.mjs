// The Onshape part of File ▸ Export ▸ MCAD Exchange against the real server, with real clicks: the window, the server's
// link, the headless editor's sync and scripts/fake-onshape.mjs in place of Onshape.  onshape-link-ui.mjs plays the
// server itself and goes through every state of the window; this one proves that the two fit together.
//
//   node scripts/fake-onshape.mjs --port 8130
//   KC_ONSHAPE_TEST_BASE=http://127.0.0.1:8130 KC_ONSHAPE_QUIET_S=3 KC_ONSHAPE_MIN_GAP_S=2 KC_ONSHAPE_STEP_PACE=0.1 \
//     ONSHAPE_CLIENT_ID=x ONSHAPE_CLIENT_SECRET=x KC_DEV_LOGIN=1 …  (the server, throwaway database)
//   E2E_BASE=… E2E_PG_URL=… E2E_JWT_SECRET=… E2E_ONSHAPE=http://127.0.0.1:8130 [SHOTS=/some/dir] node scripts/onshape-link-live-ui.mjs
import crypto from 'node:crypto';
import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { chromium } = createRequire(import.meta.url)('playwright');
const here = path.dirname(fileURLToPath(import.meta.url));
const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, ''), FAKE = (process.env.E2E_ONSHAPE || 'http://127.0.0.1:8130').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL, SHOTS = process.env.SHOTS || '';
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
let pass = 0, fail = 0, shots = 0;
const began = Date.now(), check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${String(Math.round((Date.now() - began) / 1000)).padStart(3)} s  ${name}${!ok ? ' — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 700) : ''}`); ok ? pass++ : fail++; return ok; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20000) => { const end = Date.now() + ms; let v; do { try { v = await fn(); } catch { v = null; } if (v) return v; await sleep(100); } while (Date.now() < end); return v; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const mint = (sub, login) => { const now = Math.floor(Date.now() / 1000), t = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, login, iat: now, exp: now + 3600 })}`; return `${t}.${crypto.createHmac('sha256', SECRET).update(t).digest('base64url')}`; };
/** Somebody at work in Onshape, or a look at what is there. */
const onshape = async (what, body = {}) => { const r = await fetch(`${FAKE}/__test/${what}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), t = await r.text(); if (!r.ok) throw new Error(`${what}: ${t}`); return JSON.parse(t); };

pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL }); await db.connect();
const LOGIN = 'ons-live', id = (await db.query('INSERT INTO users (github_id, login, name) VALUES (-9493, $1, $2) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id', [LOGIN, 'Lena'])).rows[0].id;
await db.query('DELETE FROM projects WHERE owner_id = $1', [id]); await db.query('DELETE FROM onshape_accounts WHERE user_id = $1', [id]); await db.query('DELETE FROM onshape_calls WHERE user_id = $1', [id]);
await onshape('reset');
const jwt = mint(id, LOGIN), auth = { Authorization: `Bearer ${jwt}` };
const tool = async (name, args) => {
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  const m = await r.json(), t = (m.result?.content || []).map((c) => c.text).join(''); if (m.result?.isError || m.error) throw new Error(t || JSON.stringify(m.error)); try { return JSON.parse(t); } catch { return t; }
};
const BOARD = JSON.parse(cp.execFileSync('node', [path.join(here, '..', 'mcad', 'tests', 'ts_bridge.js')], { input: '{"op":"board"}' }).toString()).text;
const form = new FormData();
form.append('archive', new Blob([makeZip([['sensor.kicad_pcb', BOARD], ['sensor.kicad_pro', JSON.stringify({ meta: { filename: 'sensor.kicad_pro', version: 3 } })]])], { type: 'application/zip' }), 'p.zip'); form.append('name', 'Sensor');
const project = await (await fetch(`${BASE}/api/projects`, { method: 'POST', headers: auth, body: form })).json(), pid = project.projectId, doc = project.docs.find((d) => d.path === 'sensor.kicad_pcb');

// ---------------------------------------------------------------- the browser
const browser = await chromium.launch(), errors = [], context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 }), page = await context.newPage();
page.on('pageerror', (e) => errors.push(String(e))); page.on('response', (r) => { if (r.status() >= 500 && /onshape/.test(r.url())) errors.push(`${r.status()} ${r.url()}`); });
const ready = () => page.waitForFunction(() => window.CollabEditor?.kdoc?.items.size > 3 && window.PcbTools?.onshape && window.KDialogs && window.CollabEditor.ws?.readyState === 1, null, { timeout: 90000 });
await page.goto(`${BASE}/auth/dev?jwt=${jwt}&next=${encodeURIComponent(`/p/${pid}/edit?doc=${doc.docId}`)}`); await ready();
const shot = async (name) => { if (!SHOTS) return; await sleep(150); await page.screenshot({ path: path.join(SHOTS, `live-${String(++shots).padStart(2, '0')}-${name}.png`) }); };
const win = page.locator('.kd-dialog').filter({ hasText: 'MCAD Exchange (IDX)' }).first(), ons = (key) => win.locator(`[data-k="${key}"]`), btn = (key) => ons(`ons-${key}`), sub = (key) => page.locator(`.kd-overlay[data-k="${key}"]`), ok = (key) => sub(key).locator('[data-k="sub-ok"]');
const bar = page.locator('#toast.kinfobar'), mb = page.locator('[data-k="messagebox"]'), pd = sub('idxProposals');
const states = async () => (await ons('ons-state').allTextContents()).join(' | '), said = async () => ((await btn('said').count()) ? btn('said').textContent() : ''), all = () => ons('onshape').textContent();
const told = async (key) => ((await sub(key).locator('[data-k="ons-form-said"]').isVisible()) ? sub(key).locator('[data-k="ons-form-said"]').textContent() : '');
const openWindow = async () => { await page.click('#kmenus [data-menu="file"] > button'); const m = page.locator('#kmenus [data-menu="file"] .dd'); await m.locator('text=/^Export/').first().hover(); await m.locator('text=/^MCAD Exchange/').first().click(); await win.waitFor(); await until(async () => !/Reading the link/.test(await all())); };
const closeWindow = async () => { await win.locator('.kd-foot .btn', { hasText: /^Close$/ }).click(); await win.waitFor({ state: 'detached' }); };
const at = (ref) => page.evaluate((r) => { for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'footprint' && it.ref === r) { const a = it.node.find((c) => Array.isArray(c) && c[0] === 'at'); return [+a[1], +a[2]]; } return null; }, ref);
const near = (a, b) => !!a && !!b && Math.abs(a[0] - b[0]) < 0.006 && Math.abs(a[1] - b[1]) < 0.006;
const idle = () => until(async () => !(await btn('send').isDisabled()) && /^Send Now$/.test((await btn('send').textContent()).trim()) && /^Check Onshape Now$/.test((await btn('check').textContent()).trim()), 90000);

// ---------------------------------------------------------------- a plan that makes public documents only
const field = (key) => sub('onshapeKeys').locator(`[data-k="ons-${key}"]`), documents = async () => (await onshape('state')).documents.length;
await openWindow(); await btn('keys').click(); await sub('onshapeKeys').waitFor();
await field('access').fill('fakeAccessFred'); await field('secret').fill('fakeSecretFred'); await ok('onshapeKeys').click(); await until(async () => /Connected to Onshape as/.test(await said()));
const had = await documents();
await btn('link').click(); await sub('onshapeLink').waitFor(); await ok('onshapeLink').click(); await mb.waitFor({ timeout: 30000 });
check('a Free plan: it says that anyone could find the board, and asks', /Anyone on the internet can find/.test(await mb.textContent()), await mb.textContent()); await shot('public-question');
await page.keyboard.press('Escape'); await mb.waitFor({ state: 'detached' }); await sleep(300); await sub('onshapeLink').locator('[data-k="sub-cancel"]').click();
check('no: no document is made', (await documents()) === had && (await db.query('SELECT count(*)::int AS n FROM onshape_links WHERE project_id = $1', [pid])).rows[0].n === 0, { had, now: await documents() });
await btn('account').click(); await sub('onshapeAccount').locator('[data-k="ons-disconnect"]').click(); await mb.waitFor(); await mb.locator('.btn', { hasText: 'Disconnect' }).click(); await sub('onshapeAccount').waitFor({ state: 'detached' });
check('disconnected', !!(await until(async () => btn('keys').isVisible())) && (await db.query('SELECT count(*)::int AS n FROM onshape_accounts WHERE user_id = $1', [id])).rows[0].n === 0, await all());

// ---------------------------------------------------------------- the account, with keys
await btn('keys').click(); await sub('onshapeKeys').waitFor();
await field('access').fill('fakeAccessAda'); await field('secret').fill('wrong'); await ok('onshapeKeys').click();
check('keys that Onshape refuses: the server\'s reason is in the form', !!(await until(async () => /keys/i.test(await told('onshapeKeys')))), await told('onshapeKeys')); await shot('keys-refused');
await field('secret').fill('fakeSecretAda'); await ok('onshapeKeys').click(); await until(async () => !(await sub('onshapeKeys').count()));
check('the right keys: connected, with the name of the account', !!(await until(async () => /Connected to Onshape as Ada/.test(await said()))), { said: await said(), all: await all() });

// ---------------------------------------------------------------- the link and the first board
await btn('link').click(); await sub('onshapeLink').waitFor(); await ok('onshapeLink').click();
check('the board is linked with a new document', !!(await until(async () => !(await sub('onshapeLink').count()) && /Linked|Sent/.test(await said()), 60000)), { said: await said(), told: await told('onshapeLink').catch(() => '') });
await idle();
const look = () => onshape('look'), u1 = await at('U1'); let there = await look().catch((e) => ({ error: String(e) }));
check('the board and its parts stand in Onshape', there.board && Math.abs(there.board.area - (50 * 30 - Math.PI * (2 ** 2 + 1.6 ** 2))) < 0.01 && !!there.parts.U1 && !!there.parts.C1 && !there.problems.length, there);
check('in step, and the calls are counted', /In step with Onshape/.test(await states()) && /of 2,500 this year/.test(await all()), { s: await states(), all: await all() }); await shot('linked');
check('the address of the document is the server\'s', /^https?:\/\/.+\/documents\/[0-9a-f]{24}\/w\/[0-9a-f]{24}\/e\/[0-9a-f]{24}/.test(await btn('open').getAttribute('href')), await btn('open').getAttribute('href'));

// ---------------------------------------------------------------- the board changes: Send Now
await btn('auto').click(); await until(async () => !(await btn('auto').isChecked()) && !(await btn('auto').isDisabled()));
const start = there.parts.U1;
await tool('apply_changes', { project: pid, document: 'sensor.kicad_pcb', title: 'U1 over', edits: [{ op: 'move', ref: 'U1', x: u1[0] + 3, y: u1[1] + 1 }] });
await until(async () => near(await at('U1'), [u1[0] + 3, u1[1] + 1])); await closeWindow(); await openWindow();
check('a part moved on the board: one change is not in Onshape yet', /1 change on the board is not in Onshape yet: U1/.test(await states()), await states()); await shot('to-send');
await btn('send').click(); await until(async () => !/^Send Now$/.test((await btn('send').textContent()).trim()), 3000); await idle(); there = await look();
check('Send Now: the part moved in Onshape', near([there.parts.U1.x, there.parts.U1.y], [start.x + 3, start.y - 1]) && /In step/.test(await states()), { u1: there.parts.U1, start, s: await states(), said: await said() });

// ---------------------------------------------------------------- Onshape changes: Check, Review, taken
const b1 = await at('U1'), c1 = await at('C1');
await onshape('edit', { op: 'transform', key: 'U1', dx: 2, dy: 1 }); await onshape('edit', { op: 'transform', key: 'C1', dx: -1, dy: 0 });
await btn('check').click(); await until(async () => /wait for review/.test(await states()), 60000);
check('two parts moved in Onshape: they wait for review', /2 changes from Onshape wait for review/.test(await states()), { s: await states(), said: await said() }); await idle();
await btn('review').click(); await pd.waitFor({ timeout: 20000 });
check('the review lists both', (await pd.locator('tbody tr').count()) === 2 && /^Changes from Onshape/.test(await pd.locator('.kd-title').textContent()), await pd.textContent());
const rowC = pd.locator('tbody tr').filter({ hasText: 'C1' }); await rowC.locator('input[type="checkbox"]').uncheck(); await rowC.locator('input[type="text"]').fill('C1 stays by the pin'); await shot('review');
await ok('idxProposals').click(); await pd.waitFor({ state: 'detached' });
check('U1 moved on the board, C1 did not', !!(await until(async () => near(await at('U1'), [b1[0] + 2, b1[1] - 1]))) && near(await at('C1'), c1), { u1: await at('U1'), b1, c1: await at('C1') });
await sleep(400); await idle(); there = await look();
const place = { U1: [start.x + 5, start.y], C1: [c1[0] - u1[0] + start.x, start.y - (c1[1] - u1[1])] };
check('and Onshape follows: U1 is where it was put, C1 back at its place', near([there.parts.U1.x, there.parts.U1.y], place.U1) && near([there.parts.C1.x, there.parts.C1.y], place.C1), { u1: there.parts.U1, c1: there.parts.C1, place, said: await said(), s: await states() });
check('in step again', /In step/.test(await states()), { s: await states(), said: await said() }); await shot('answered');
await btn('check').click(); await sleep(300); await idle();
check('looked at again: nothing is asked twice', /In step/.test(await states()) && !(await pd.count()), { s: await states(), said: await said() });

// ---------------------------------------------------------------- by itself: a change in Onshape comes up on the open board
await btn('auto').click(); await until(async () => (await btn('auto').isChecked()) && !(await btn('auto').isDisabled())); await closeWindow();
await db.query("UPDATE onshape_links SET sent_at = now() - interval '5 minutes' WHERE project_id = $1", [pid]);   // our own send was a while ago
const b2 = await at('U1'); await onshape('edit', { op: 'transform', key: 'U1', dx: 0, dy: -2 });
check('keep in step: the change is announced on the board by itself', !!(await until(async () => /Onshape sent 1 change to this board\. It waits for your review\./.test(await bar.textContent()), 60000)), await bar.textContent().catch(() => 'no bar')); await shot('notice');
await bar.locator('.kinfobar-link').click().catch(() => {}); await pd.waitFor({ timeout: 20000 }); await ok('idxProposals').click(); await pd.waitFor({ state: 'detached' });
check('taken from the notice', !!(await until(async () => near(await at('U1'), [b2[0], b2[1] + 2]))), { u1: await at('U1'), b2 });
await sleep(400); await idle(); check('and in step', !!(await until(async () => /In step/.test(await states()))), { s: await states(), said: await said() });

// ---------------------------------------------------------------- the enclosure
await onshape('edit', { op: 'box', name: 'Case', min: [-3, -3, -6], max: [53, 33, -2.5] });
await btn('enclosure').click(); await sub('onshapeEnclosure').locator('.ons-tabs input').first().waitFor({ timeout: 30000 }); await shot('enclosure');
await ok('onshapeEnclosure').click();
check('the enclosure comes into the project', !!(await until(async () => !(await sub('onshapeEnclosure').count()) && /Brought in the enclosure.*1 part \(Case\), in place around the board\. Open it/.test(await said()), 120000)), { said: await said(), told: await told('onshapeEnclosure').catch(() => '') }); await shot('enclosure-in');
const files = (await db.query('SELECT path FROM documents WHERE project_id = $1', [pid])).rows.map((r) => r.path);
check('as a part studio and an assembly', files.some((f) => /\.jpart$/.test(f)) && files.some((f) => /\.jasm$/.test(f)), files);

// ---------------------------------------------------------------- trouble, signing in with Onshape, the end of the link
await onshape('revoke', { login: 'ada' }); await btn('check').click();
check('the keys stop working: it says so and offers to connect again', !!(await until(async () => /Onshape/.test(await states()) && !/In step/.test(await states()) && (await btn('oauth').isVisible()), 30000)) && ((await all()).match(/Connect it again/g) || []).length === 1, { s: await states(), said: await said(), all: await all() }); await shot('trouble');
await onshape('revoke', { login: 'ada', revoked: false });
await btn('oauth').click(); await page.waitForURL((u) => u.pathname.startsWith(`/p/${pid}`) && !/oauth/.test(u.pathname), { timeout: 30000 }).catch(() => {}); await ready(); await win.waitFor({ timeout: 20000 });
check('Connect with Onshape: back on the board, the window open, connected', !!(await until(async () => /Connected to Onshape\./.test(await said()) && /Ada Lovelace/.test(await all()))), { said: await said(), url: page.url(), all: await all() });
await btn('check').click(); await sleep(300); await idle(); check('the link works with the new sign-in', /In step/.test(await states()), { s: await states(), said: await said() });
await btn('remove').click(); await sub('onshapeRemove').waitFor(); await sub('onshapeRemove').locator('input[type="radio"]').nth(1).click(); await shot('remove');
await ok('onshapeRemove').click(); await sub('onshapeRemove').waitFor({ state: 'detached', timeout: 60000 });
check('the link is removed, with its tabs', !!(await until(async () => /link is removed/.test(await said()) && (await btn('link').isVisible()), 30000)), { all: await all(), said: await said() });
const links = (await db.query('SELECT count(*)::int AS n FROM onshape_links WHERE project_id = $1', [pid])).rows[0].n;
there = await look().catch((e) => ({ error: String(e) })); check('and nothing of it is left on either side', links === 0 && !there.board, { links, there }); await shot('removed');

// ---------------------------------------------------------------- a document that is there already
const machine = await onshape('document', { do: 'create', user: 'ada', name: 'Machine' });
await btn('link').click(); await sub('onshapeLink').waitFor(); const url = sub('onshapeLink').locator('[data-k="ons-url"]'); await url.click(); await url.fill(machine.url); await page.keyboard.press('Enter');
check('linked with a document of the person\'s own, by its address', !!(await until(async () => !(await sub('onshapeLink').count()) && /Linked|Sent/.test(await said()), 60000)) && (await btn('open').getAttribute('href')).includes(machine.id), { said: await said(), all: await all() });
await idle(); there = await onshape('look', { doc: machine.id }).catch((e) => ({ error: String(e) }));
check('the board stands in it, and it is in step', !!there.board && !!there.parts.U1 && /In step/.test(await states()), { there, s: await states() }); await shot('own-document');

check('no errors in the page, none from the server', !errors.length, errors);
await browser.close(); await db.query('DELETE FROM projects WHERE owner_id = $1', [id]); await db.end();
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);

function makeZip(files) {   // stored, not compressed
  const crc = (b) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xEDB88320 : c >>> 1; } return ~c >>> 0; }, parts = [], dir = []; let off = 0;
  for (const [name, text] of files) {
    const n = Buffer.from(name), b = Buffer.from(text), h = Buffer.alloc(30), d = Buffer.alloc(46), k = crc(b);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt32LE(k, 14); h.writeUInt32LE(b.length, 18); h.writeUInt32LE(b.length, 22); h.writeUInt16LE(n.length, 26);
    d.writeUInt32LE(0x02014b50, 0); d.writeUInt16LE(20, 4); d.writeUInt16LE(20, 6); d.writeUInt32LE(k, 16); d.writeUInt32LE(b.length, 20); d.writeUInt32LE(b.length, 24); d.writeUInt16LE(n.length, 28); d.writeUInt32LE(off, 42);
    parts.push(h, n, b); dir.push(d, n); off += 30 + n.length + b.length;
  }
  const c = Buffer.concat(dir), e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(c.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, c, e]);
}
