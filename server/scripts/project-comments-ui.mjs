// Browser test of the comments about a project as a whole: two people, one on the board and one in a part studio, see
// the same "Project" threads in their Comments panels, live.  Such a thread has no pin, and opening one does not
// move the view.
//
// Setup as scripts/review-ui.mjs: a local server with KC_DEV_LOGIN=1 on a throwaway database (cad-static-proxy.mjs in
// front of it to test the bundles of this checkout).
//
//   E2E_BASE=… E2E_PG_URL=… E2E_JWT_SECRET=… [SHOTS=/some/dir] node project-comments-ui.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { openPanel } from './cad-chrome.mjs';
import { setCad } from './cad-setting.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL, SHOTS = process.env.SHOTS || '';
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const DEMO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../demos/pic_programmer');
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const mint = (sub, login) => { const now = Math.floor(Date.now() / 1000); const h = b64({ alg: 'HS256', typ: 'JWT' }), b = b64({ sub, login, iat: now, exp: now + 3600 }); return `${h}.${b}.${crypto.createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url')}`; };
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL }); await db.connect();
const mkUser = async (gh, login, name) => (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [gh, login, name])).rows[0].id;
const aliceId = await mkUser(-9421, 'pcui-alice', 'Alice'), bobId = await mkUser(-9422, 'pcui-bob', 'Bob');
await db.query('DELETE FROM projects WHERE owner_id = ANY($1)', [[aliceId, bobId]]);
const alice = mint(aliceId, 'pcui-alice'), bob = mint(bobId, 'pcui-bob');
for (const t of [alice, bob]) await setCad(BASE, t);
const api = async (tok, url, o = {}) => { const r = await fetch(BASE + url, { method: o.method || (o.json ? 'POST' : 'GET'), headers: { authorization: `Bearer ${tok}`, ...(o.json ? { 'content-type': 'application/json' } : {}) }, body: o.json ? JSON.stringify(o.json) : o.body }); const t = await r.text(); let j = t; try { j = JSON.parse(t); } catch { /* words */ } return { status: r.status, j }; };

const zip = path.join(fs.mkdtempSync('/tmp/project-comments-ui-'), 'p.zip');
execSync(`cd "${DEMO}" && zip -qr "${zip}" . -i '*.kicad_pro' '*.kicad_sch' '*.kicad_pcb'`);
const form = new FormData(); form.append('name', 'PIC programmer'); form.append('archive', new Blob([fs.readFileSync(zip)]), 'p.zip');
const made = (await api(alice, '/api/projects', { method: 'POST', body: form })).j, pid = made.projectId;
const pcb = made.docs.find((d) => d.docType === 'kicad_pcb');
await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${alice}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cad_create_part_studio', arguments: { project: pid, name: 'Case' } } }) });
await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${alice}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cad_edit_features', arguments: { project: pid, document: 'Case', edits: [
  { op: 'add', type: 'sketch', ref: 's', plane: 'top', shapes: [{ type: 'rectangle', x1: 0, y1: 0, x2: 80, y2: 50 }] }, { op: 'add', type: 'extrude', params: { profile: '$s', depth: 20 } }] } } }) });
const lid = (await db.query(`SELECT id FROM documents WHERE project_id = $1 AND path = 'Case.jpart'`, [pid])).rows[0].id;
const link = (await api(alice, `/api/projects/${pid}/links`, { json: { role: 'commenter' } })).j; await api(bob, `/api/join/${link.token}`, { method: 'POST' });
await api(alice, `/api/docs/${pcb.docId}/comments`, { json: { body: 'Is this pad big enough for the relay?', x: 120e6, y: 90e6 } });
await api(alice, `/api/docs/${pcb.docId}/comments`, { json: { body: 'The whole board is due for a respin in green.', anchor: { kind: 'document' } } });

const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const errors = [];
async function open(jwt, docId, scheme) {
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: scheme })).newPage(); page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${BASE}/auth/dev?jwt=${jwt}&next=${encodeURIComponent(`/p/${pid}/edit?doc=${docId}`)}`);
  return page;
}
const until = async (page, fn, arg, ms = 15000) => { try { await page.waitForFunction(fn, arg, { timeout: ms }); return true; } catch { return false; } };
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };

try {
  const a = await open(alice, pcb.docId, 'dark'), b = await open(bob, lid, 'light');
  await a.waitForFunction(() => { const E = window.CollabEditor; return E && E.kdoc && E.kdoc.items.size > 1 && E.ws && E.ws.readyState === 1; }, null, { timeout: 60000 });
  await b.waitForFunction(() => { const s = window.JunctionPartStudio && window.JunctionPartStudio.getState(); return s && s.loaded && s.kernel.state === 'ready' && s.bodies.length === 1; }, null, { timeout: 60000 });
  await openPanel(b, 'comments');
  await a.evaluate(() => window.CollabApp.dispatch({ type: 'showPane', pane: 'comments', show: true }));
  await a.waitForSelector('[data-project-comments]');
  check('both panels have a Project part, with a way to write in it', await a.isVisible('[data-comment-project]') && await b.isVisible('[data-comment-project]'));
  check('a thread on the whole board is listed and has no pin; the pinned one has its pin', await until(a, () => document.querySelectorAll('#threads .cmt-card').length === 2) && await a.locator('#threads .cmt-anchor.whole').count() === 1 && await a.evaluate(() => document.querySelectorAll('#world [data-thread]').length) === 1, String(await a.evaluate(() => document.querySelectorAll('#world [data-thread]').length)));

  // Alice writes one from the board
  await a.click('[data-comment-project]');
  await a.fill('[data-project-compose] textarea', 'Ship ten of these by March. Who orders the parts?');
  await shot(a, '01-board-writing');
  await a.click('[data-project-compose] button[type=submit]');
  const card = '[data-project-comments] .cmt-card';
  check('it is listed under Project at once, and the box is gone', await until(a, (s) => document.querySelectorAll(s).length === 1 && !document.querySelector('[data-project-compose]'), card));
  check('Bob sees it in the part studio, live', await until(b, (s) => /Ship ten/.test(document.querySelector(s)?.textContent || ''), card));
  const view = () => a.evaluate(() => [window.CollabEditor.panX, window.CollabEditor.panY, window.CollabEditor.zoom].join());
  const before = await view();
  await a.click(card);
  check('its card opens and says what it is about', await until(a, () => document.querySelector('#cmtPanel.open .cmt-anchor')?.textContent === 'The whole project'));
  check('the view did not move, and no pin was drawn for it', before === await view() && await a.evaluate(() => document.querySelectorAll('#world [data-thread]').length) === 1);

  // Bob answers from the part studio; Alice's open card shows it
  await b.click(card);
  await b.waitForSelector('.cad-thread');
  check('in the part studio it opens in the corner, without a pin', await b.locator('.cad-pins [data-pin]').count() === 0 && /The whole project/.test(await b.textContent('.cad-thread')));
  await b.fill('.cad-thread textarea', 'I will, once the case is final.');
  await b.click('.cad-thread button[type=submit]');
  check('a reply reaches the card Alice has open', await until(a, () => /once the case is final/.test(document.querySelector('#cmtPanel')?.textContent || '')));
  await a.click('#cmtPanel [data-make-task]');
  check('it can be made a task there', await until(a, () => !!document.querySelector('#cmtPanel [data-task-state]')) && await until(a, (s) => !!document.querySelector(`${s} [data-task-state="todo"]`), card));
  await shot(a, '02-board-thread');
  await shot(b, '03-part-studio-thread');

  // Bob writes one, and resolves Alice's
  await b.click('[data-comment-project]');
  await b.fill('[data-project-compose] textarea', 'Colour of the case: grey or black?');
  await b.keyboard.press('Control+Enter');
  check('one written in the part studio shows on the board', await until(b, (s) => document.querySelectorAll(s).length === 2, card) && await until(a, (s) => document.querySelectorAll(s).length === 2, card));
  await b.click('.cad-thread [data-resolve]');
  check('a resolved one leaves the open list for both', await until(b, (s) => document.querySelectorAll(s).length === 1, card) && await until(a, (s) => document.querySelectorAll(s).length === 1, card));
  await shot(b, '04-part-studio-list');
  await a.click('.cmt-tabs [data-tab=resolved]');
  check('and is under Resolved', await until(a, (s) => /Ship ten/.test(document.querySelector(s)?.textContent || ''), card));
  await a.click('.cmt-tabs [data-tab=open]');

  // the list is the project's: another document has the same one
  await a.click('#cmtPanel .cmt-x').catch(() => {});
  const sch = made.docs.find((d) => d.path === 'pic_programmer.kicad_sch');
  await a.evaluate((id) => window.CollabApp.dispatch({ type: 'openDoc', docId: id }), sch.docId);
  await a.waitForFunction(() => { const E = window.CollabEditor; return E.kdoc && E.kdoc.type === 'sch' && E.ws && E.ws.readyState === 1; }, null, { timeout: 30000 });
  await a.waitForTimeout(500);
  await a.evaluate(() => window.CollabApp.dispatch({ type: 'showPane', pane: 'comments', show: true }));
  check('the schematic lists the same thread, over its own', await until(a, (s) => /grey or black/.test(document.querySelector(s)?.textContent || '') && /This sheet/.test(document.querySelector('[data-pane=comments]')?.textContent || ''), card, 30000));
  await a.click(card);
  check('and opens it there', await until(a, () => /grey or black/.test(document.querySelector('#cmtPanel.open')?.textContent || '')));
  await shot(a, '05-schematic-list');
  check('no page error', errors.length === 0, errors.join(' | '));
} catch (e) { check('the script ran to its end', false, e.message.split('\n')[0]); } finally {
  await browser.close();
  await db.query('DELETE FROM projects WHERE owner_id = ANY($1)', [[aliceId, bobId]]).catch(() => {});
  await db.end();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
