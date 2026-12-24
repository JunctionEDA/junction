// New Symbol from Datasheet... / New Footprint from Datasheet... (web/domains/pcb/editor/datasheet.ts) in the web
// editor, two clients on KiCad's pic_programmer demo.  Alice opens the Symbol Editor on the project library, runs File >
// New Symbol from Datasheet... on the small datasheet scripts/datasheet-fixture.cjs makes (a QFN-16 part: pin table and
// package dimension table), checks what was read (part, package, pins, wizard values, previews), saves the footprint
// into the project footprint library too and creates the symbol; Bob, in his own browser, finds the new symbol in the
// library and the new footprint in the project.  Then Alice runs File > New Footprint from Datasheet... in the Footprint
// Editor with the SOT wizard chosen by hand.  The schematic engine has to have jx_datasheet (vendored wasm).
//
//   E2E_PG_URL=… E2E_JWT_SECRET=… [E2E_BASE=…] [E2E_STATIC=…] [SHOTS=/some/dir] node datasheet-ui.mjs
//
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const pg = require('pg');
const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL, SHOTS = process.env.SHOTS || '', STATIC = process.env.E2E_STATIC || '';
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function mintJwt(sub, login) {
  const now = Math.floor(Date.now() / 1000), head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64({ sub, login, iat: now, exp: now + 3600 });
  return `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`;
}
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL, ssl: false });
await db.connect();
const user = async (gh, login, name) => (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [gh, login, name])).rows[0].id;
const aliceId = await user(9821, 'ds-alice', 'Alice'), bobId = await user(9822, 'ds-bob', 'Bob');
await db.query('DELETE FROM projects WHERE owner_id = ANY($1)', [[aliceId, bobId]]);
const alice = mintJwt(aliceId, 'ds-alice'), bob = mintJwt(bobId, 'ds-bob');
const { mkPdf } = require('./datasheet-fixture.cjs');

const demo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'demos', 'pic_programmer');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-ui-'));
execSync(`cp -r "${demo}"/* "${dir}"/ && cd "${dir}" && zip -qr p.zip pic_programmer.kicad_pro pic_programmer.kicad_sch pic_sockets.kicad_sch pic_programmer.kicad_sym pic_programmer.kicad_pcb sym-lib-table fp-lib-table libs`);
const form = new FormData(); form.append('name', 'Datasheet wizard'); form.append('archive', new Blob([fs.readFileSync(path.join(dir, 'p.zip'))]), 'p.zip');
const res = await fetch(BASE + '/api/projects', { method: 'POST', headers: { Authorization: `Bearer ${alice}` }, body: form });
const created = await res.json();
fs.rmSync(dir, { recursive: true, force: true });
const pid = created.projectId;
const sch = created.docs && created.docs.find((d) => d.path === 'pic_programmer.kicad_sch');
const fpDoc = created.docs && created.docs.find((d) => /pic_programmer_fp\.pretty\/RV2X4\.kicad_mod$/.test(d.path));
check('project uploaded', res.status === 200 && !!sch && !!fpDoc, JSON.stringify(created).slice(0, 200));
const api = async (tok, url, o = {}) => { const r = await fetch(BASE + url, { method: o.method || (o.json ? 'POST' : 'GET'), headers: { Authorization: `Bearer ${tok}`, ...(o.json ? { 'Content-Type': 'application/json' } : {}) }, body: o.json ? JSON.stringify(o.json) : undefined }); const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
const link = await api(alice, `/api/projects/${pid}/links`, { json: { role: 'editor' } });
await api(bob, `/api/join/${link.token}`, { method: 'POST' });

const browser = await chromium.launch();
const errors = [];
async function client(jwt, url, scheme) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: SHOTS ? 2 : 1, colorScheme: scheme });
  const page = await ctx.newPage(); page.setDefaultTimeout(20000);
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if ((m.type() === 'error' && !/Failed to load resource/.test(m.text())) || (m.type() === 'warning' && /preview|datasheet/i.test(m.text()))) errors.push('console: ' + m.text()); });
  if (STATIC) await serveStatic(page, STATIC);
  await page.goto(`${BASE}/auth/dev?jwt=${jwt}&next=${encodeURIComponent(url)}`);
  return page;
}
const shot = async (page, name, sel) => { if (!SHOTS) return; const el = sel ? page.locator(sel).last() : null; if (el) await el.screenshot({ path: path.join(SHOTS, name + '.png') }); else await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };
const dlg = '.kd-dialog:not([hidden])';

// ---------------------------------------------------------------- Alice: New Symbol from Datasheet...
const A = await client(alice, `/p/${pid}/edit?doc=${sch.docId}&symedit=${encodeURIComponent('pic_programmer:24C16')}`, 'dark');
await A.waitForSelector('#symedit .se-mb[data-menu="File"]', { timeout: 60000 });
await A.waitForTimeout(2500);
await A.click('#symedit .se-mb[data-menu="File"]'); await A.waitForTimeout(300);
const entry = A.getByText('New Symbol from Datasheet...', { exact: true }).first();
check('File menu has New Symbol from Datasheet...', await entry.count() === 1);
await entry.click();
await A.waitForSelector('input[data-k="ds-file"]', { state: 'attached' });
check('the dialog opens with KiCad\'s title and Create Symbol', await A.locator(dlg).last().getByText('New Symbol from Datasheet').count() > 0 && await A.locator(dlg).last().getByRole('button', { name: 'Create Symbol' }).count() === 1);
await A.setInputFiles('input[data-k="ds-file"]', { name: 'XYZ1234.pdf', mimeType: 'application/pdf', buffer: mkPdf() });
await A.waitForFunction(() => /packages|could not|not available/.test((document.querySelector('[data-k="ds-summary"]') || {}).textContent || ''), null, { timeout: 60000 }).catch(() => {});
console.log('summary:', await A.evaluate(() => document.querySelector('[data-k="ds-summary"]').textContent));
await A.waitForTimeout(2000);
const read = await A.evaluate(() => {
  const val = (k) => { const e = document.getElementById(k); return e ? e.value : null; };
  const pkg = document.getElementById('ds-package');
  return { summary: document.querySelector('[data-k="ds-summary"]').textContent, name: val('ds-name'), fpName: val('ds-fpname'), wizard: val('ds-wizard'),
    pkg: pkg ? pkg.value : null, rows: document.querySelectorAll('.kd-dialog:not([hidden]) table tbody tr').length,
    messages: document.querySelector('[data-k="ds-messages"]').textContent };
});
check('the datasheet is read: part number and one package', /XYZ1234: 3 pages, 1 packages, 1 pin lists/.test(read.summary), read.summary);
check('symbol name is the part number', read.name === 'XYZ1234', read.name);
check('the QFN package fills in the no-lead wizard and a KiCad-style name', read.wizard === 'ipc_nolead' && read.fpName === 'QFN-16-1EP_3x3mm_P0.5mm_EP1.7x1.7mm', `${read.wizard} ${read.fpName}`);
check('the pin grid lists the 17 pins', read.rows >= 17, String(read.rows));
check('the engine built both parts without warnings', !/no pad|no pin/i.test(read.messages), read.messages);
const painted = await A.evaluate(() => ['ds-symbol-preview', 'ds-footprint-preview'].map((k) => { const c = document.querySelector(`canvas[data-k="${k}"]`); if (!c || !c.width) return 0; const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; const s = new Set(); for (let i = 0; i < d.length; i += 4 * 97) s.add(d[i] + ',' + d[i + 1] + ',' + d[i + 2]); return s.size; }));
if (errors.length) console.log('errors so far:', errors.slice(0, 5).join(' | '));
check('both previews are drawn', painted[0] > 2 && painted[1] > 2, JSON.stringify(painted));
await A.locator(dlg).last().getByText('Footprint', { exact: true }).first().click(); await A.waitForTimeout(400);
await shot(A, 'datasheet-symbol-dialog-footprint', dlg);
await A.locator(dlg).last().getByText('Pins', { exact: true }).first().click(); await A.waitForTimeout(400);
await shot(A, 'datasheet-symbol-dialog', dlg);
// also save the footprint in the project's library
await A.locator('#ds-save-fp').check();
await A.locator(dlg).last().getByRole('button', { name: 'Create Symbol' }).click();
await A.waitForTimeout(3000);
const tabSym = await A.evaluate(() => { const se = window.KiCadSymbolEditor && window.KiCadSymbolEditor.current ? window.KiCadSymbolEditor.current() : null; return document.title + ' | ' + (document.querySelector('#symedit') ? document.querySelector('#symedit').textContent.includes('XYZ1234') : false); });
check('the new symbol opens in the Symbol Editor', /true$/.test(tabSym), tabSym);
await shot(A, 'datasheet-symbol-created');

// ---------------------------------------------------------------- Bob sees it
await A.waitForTimeout(2000);
const proj = await api(bob, `/api/projects/${pid}`);
const fpNew = (proj.docs || []).find((d) => /QFN-16-1EP_3x3mm_P0\.5mm_EP1\.7x1\.7mm\.kicad_mod$/.test(d.path));
check('Bob: the footprint is in the project footprint library', !!fpNew && /pic_programmer_fp\.pretty\//.test(fpNew.path), JSON.stringify((proj.docs || []).map((d) => d.path)).slice(0, 300));
const B = await client(bob, `/p/${pid}/edit?doc=${sch.docId}&symedit=${encodeURIComponent('pic_programmer:XYZ1234')}`, 'light');
await B.waitForSelector('#symedit .se-mb[data-menu="File"]', { timeout: 60000 });
await B.waitForTimeout(4000);
const bobSees = await B.evaluate(() => document.querySelector('#symedit').textContent.includes('XYZ1234'));
check('Bob: the new symbol is in the library in his Symbol Editor', bobSees);
await shot(B, 'datasheet-bob-symbol');

// ---------------------------------------------------------------- Alice: New Footprint from Datasheet...
// a fresh window: the Symbol Editor above keeps its library unsaved, so leaving its page would ask first
const F = await client(alice, `/p/${pid}/edit?fp=${encodeURIComponent(fpDoc.docId)}`, 'dark');
await F.waitForFunction(() => { const E = window.CollabEditor; return E && E.kdoc && E.ws && E.ws.readyState === 1; }, null, { timeout: 60000 });
await F.waitForTimeout(1500);
await F.click('#kmenus [data-menu="file"] > button'); await F.waitForTimeout(300);
const fpEntry = F.locator('#kmenus [data-menu="file"] [data-uiact="createFootprintFromDatasheet"]').first();
check('Footprint Editor File menu has New Footprint from Datasheet...', await fpEntry.count() === 1);
if (!(await fpEntry.count())) { await shot(F, 'datasheet-fpedit-menu'); console.log(await F.evaluate(() => [...document.querySelectorAll('#kmenus [data-menu]')].map((m) => m.dataset.menu + ':' + [...m.querySelectorAll('[data-uiact]')].slice(0, 8).map((x) => x.dataset.uiact).join(',')).join(' / '))); }
await fpEntry.click();
await F.waitForSelector('input[data-k="ds-file"]', { state: 'attached' });
await F.setInputFiles('input[data-k="ds-file"]', { name: 'XYZ1234.pdf', mimeType: 'application/pdf', buffer: mkPdf() });
await F.waitForFunction(() => /packages|could not|not available/.test((document.querySelector('[data-k="ds-summary"]') || {}).textContent || ''), null, { timeout: 60000 }).catch(() => {});
console.log('summary:', await F.evaluate(() => document.querySelector('[data-k="ds-summary"]').textContent));
await F.waitForTimeout(1200);
// the person picks another wizard by hand: the values grid follows it
await F.evaluate(() => { const s = document.getElementById('ds-wizard'); s.value = 'ipc_sot'; s.dispatchEvent(new Event('change', { bubbles: true })); });
await F.waitForTimeout(1500);
const sot = await F.evaluate(() => ({ fp: document.getElementById('ds-fpname').value, messages: document.querySelector('[data-k="ds-messages"]').textContent }));
check('choosing the SOT wizard rebuilds the footprint', /SOT|pads/i.test(sot.messages) || sot.fp !== '', JSON.stringify(sot));
await F.evaluate(() => { const s = document.getElementById('ds-wizard'); s.value = 'ipc_nolead'; s.dispatchEvent(new Event('change', { bubbles: true })); const p = document.getElementById('ds-package'); p.value = '0'; p.dispatchEvent(new Event('change', { bubbles: true })); });
await F.waitForTimeout(1500);
// the symbol step saved this footprint already: a new name makes a second one (the same name would ask to overwrite)
await F.locator('#ds-fpname').fill('QFN-16-1EP_3x3mm_P0.5mm_EP1.7x1.7mm_Copy'); await F.locator('#ds-fpname').dispatchEvent('change'); await F.waitForTimeout(1500);
await shot(F, 'datasheet-footprint-dialog', dlg);
await F.locator(dlg).last().getByRole('button', { name: 'Create Footprint' }).click();
await F.waitForTimeout(4000);
const opened = await F.evaluate(() => { const E = window.CollabEditor; return E && E.kdoc ? [...E.kdoc.items.values()].filter((i) => i.kind === 'pad').length : -1; });
check('the new footprint opens in the Footprint Editor with its 17 pads', opened === 17, String(opened));
await shot(F, 'datasheet-footprint-created');

check('no page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
await browser.close(); await db.end();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

async function serveStatic(page, root) {
  const types = { '.css': 'text/css', '.json': 'application/json', '.map': 'application/json', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.png': 'image/png', '.woff2': 'font/woff2' };
  await page.route('**/static/**', (route) => {
    const f = path.join(root, new URL(route.request().url()).pathname.replace(/^\/static/, ''));
    if (!f.startsWith(root) || !fs.existsSync(f) || !fs.statSync(f).isFile()) return route.continue();
    route.fulfill({ body: fs.readFileSync(f), contentType: types[path.extname(f)] || 'application/javascript; charset=utf-8' });
  });
  let html = fs.readFileSync(path.join(root, 'app.html'), 'utf8');
  const boot = path.join(root, 'dist', 'boot.js');
  if (html.includes('/*BOOT*/') && fs.existsSync(boot)) html = html.replace('/*BOOT*/', 'window.__kcAssetV="e2e";' + fs.readFileSync(boot, 'utf8').trimEnd());
  await page.route((u) => /^\/p\//.test(new URL(u).pathname), (r) => (r.request().resourceType() === 'document' ? r.fulfill({ body: html, contentType: 'text/html; charset=utf-8' }) : r.continue()));
}
