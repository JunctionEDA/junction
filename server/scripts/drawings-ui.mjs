// Browser test of the Drawing Editor (File > Fabrication Outputs > Fabrication Drawings…): two people on one board.
// Alice opens the editor, makes a fabrication + assembly drawing from the template, adds a text on
// the drill map, and moves a table; Bob (dark theme) has the same drawing open and sees each edit arrive; undo takes
// Alice's edit back; Export PDF downloads the PDF.  (That the pages follow the board is drawings.test.js's.)
// Screenshots of every step go to SHOTS.
//
// Needs a local server with KC_DEV_LOGIN=1 on a throwaway database:
//   E2E_PG_URL=… E2E_JWT_SECRET=… [SHOTS=/some/dir] [BOARD=path.kicad_pcb] node drawings-ui.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const here = path.dirname(fileURLToPath(import.meta.url));
const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL, SHOTS = process.env.SHOTS || '';
const BOARD = process.env.BOARD || path.join(here, '..', '..', 'demos', 'pic_programmer', 'pic_programmer.kicad_pcb');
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
const db = new pg.Client({ connectionString: PG_URL, ssl: false }); await db.connect();
const mkUser = async (ghId, login, name) => (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [ghId, login, name])).rows[0].id;
const aliceId = await mkUser(-9401, 'drw-alice', 'Alice'), bobId = await mkUser(-9402, 'drw-bob', 'Bob');
await db.query('DELETE FROM projects WHERE owner_id = $1', [aliceId]);
const alice = mintJwt(aliceId, 'drw-alice'), bob = mintJwt(bobId, 'drw-bob');

const pro = BOARD.replace(/\.kicad_pcb$/, '.kicad_pro');
const zip = makeZip([['board.kicad_pcb', fs.readFileSync(BOARD, 'utf8')], ['board.kicad_pro', fs.existsSync(pro) ? fs.readFileSync(pro, 'utf8') : '{}']]);
const form = new FormData(); form.append('archive', new Blob([zip], { type: 'application/zip' }), 'project.zip'); form.append('name', 'drawings-demo');
const created = await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${alice}` }, body: form });
const project = await created.json();
const doc = project.docs?.find((d) => d.docType === 'kicad_pcb');
check('board uploaded', created.status === 200 && !!doc, JSON.stringify(project).slice(0, 200));
const link = await (await fetch(`${BASE}/api/projects/${project.projectId}/links`, { method: 'POST', headers: { Authorization: `Bearer ${alice}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'editor' }) })).json();
await fetch(`${BASE}/api/join/${link.token}`, { method: 'POST', headers: { Authorization: `Bearer ${bob}` } });

const browser = await chromium.launch(); const errors = [];
async function open(jwt, colorScheme) {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 960 }, deviceScaleFactor: 2, colorScheme, acceptDownloads: true });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|fonts\.g|ERR_|40[0-9]|status of 4/.test(m.text())) errors.push(m.text()); });
  await page.goto(`${BASE}/auth/dev?jwt=${jwt}&next=${encodeURIComponent(`/p/${project.projectId}/edit?doc=${doc.docId}`)}`);
  await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.kdoc.items.size > 10 && window.CollabEditor.ws && window.CollabEditor.ws.readyState === 1, null, { timeout: 60000 });
  await page.waitForTimeout(800);
  return page;
}
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };
const a = await open(alice, 'light'), b = await open(bob, 'dark');

// ---- the command, from the File menu
await a.click('#kmenus [data-menu="file"] > button');
await a.hover('#kmenus [data-menu="file"] .dd >> text=Fabrication Outputs');
const entry = a.locator('#kmenus .dd >> text=/Fabrication Drawings/');
await entry.first().waitFor({ timeout: 5000 }).catch(() => {});
check('File > Fabrication Outputs offers Fabrication Drawings…', await entry.count() >= 1);
await shot(a, '01-menu');
await entry.first().click();
await a.waitForSelector('#drawframe .dw-start [data-template="fabrication_assembly"]', { timeout: 30000 });
check('the editor opens on its start page, offering the templates', await a.locator('#drawframe .dw-tpl button').count() === 4);
await shot(a, '02-start');

// ---- a drawing from the template
await a.click('#drawframe [data-template="fabrication_assembly"]');
await a.waitForSelector('.kd-dialog');
await shot(a, '03-name');
await a.click('.kd-foot .btn.primary');
await a.waitForFunction(() => document.querySelectorAll('#drawframe .se-tab').length >= 2 && document.querySelectorAll('#drawframe .se-row.obj').length > 5, null, { timeout: 30000 });
const tabs = await a.locator('#drawframe .se-tab').allTextContents();
check('the drawing has a fabrication sheet and an assembly sheet per side', tabs[0] === 'Fabrication' && tabs.length >= 2, tabs.join(', '));
const rows = await a.locator('#drawframe .se-row.obj').count();
const warn = await a.locator('#drawframe .se-row .warn').count();
check('the objects are listed, none with a problem', rows >= 7 && warn === 0, `${rows} rows, ${warn} problems`);
await a.waitForTimeout(600);
await shot(a, '04-fabrication-sheet');
const docs = (await (await fetch(`${BASE}/api/projects/${project.projectId}`, { headers: { Authorization: `Bearer ${alice}` } })).json()).docs || [];
const drw = docs.find((d) => d.docType === 'drawing');
check('the drawing is a document of the project, drawings/<name>.jdrw', !!drw && /drawings\/.+\.jdrw$/.test(drw.path), JSON.stringify(docs.map((d) => [d.path, d.docType])));

// ---- Bob opens it too (his editor opens the drawing used last, or the only one)
await b.evaluate(() => window.CollabEditor.api.runAction ? window.CollabEditor.api.runAction('module:drawingEditor') : null).catch(() => null);
if (!(await b.locator('#drawframe').count())) { await b.click('#kmenus [data-menu="file"] > button'); await b.hover('#kmenus [data-menu="file"] .dd >> text=Fabrication Outputs'); await b.locator('#kmenus .dd >> text=/Fabrication Drawings/').first().click(); }
await b.waitForFunction(() => document.querySelectorAll('#drawframe .se-row.obj').length > 5, null, { timeout: 30000 });
check('Bob sees the same drawing', await b.locator('#drawframe .se-row.obj').count() === rows);

// ---- Alice adds a text: Place tool, click on the sheet
const objCount = (p) => p.locator('#drawframe .se-row.obj').count();
const canvasBox = await a.locator('#drawframe .se-canvas canvas').boundingBox();
await a.click('#drawframe .se-menubar [data-menu="Place"]');
await a.locator('.se-menu .se-mi:has-text("Add Text")').first().click();
await a.mouse.click(canvasBox.x + canvasBox.width * 0.45, canvasBox.y + canvasBox.height * 0.12);
await a.waitForFunction((n) => document.querySelectorAll('#drawframe .se-row.obj').length === n + 1, rows, { timeout: 10000 }).catch(() => {});
check('Place > Add Text puts a text on the sheet', await objCount(a) === rows + 1, String(await objCount(a)));
await b.waitForFunction((n) => document.querySelectorAll('#drawframe .se-row.obj').length === n + 1, rows, { timeout: 10000 }).catch(() => {});
check('Bob sees the text arrive', await objCount(b) === rows + 1);
// its properties: type a new text
const textInput = a.locator('#drawframe .se-props .se-prow:has(.k:text-is("Text")) input');
await textInput.fill('REV B: SEE NOTES'); await textInput.press('Enter');
await a.waitForTimeout(500);
await shot(a, '05-text-added');

// ---- undo takes it back for both
await a.locator('#drawframe .se-canvas canvas').click({ position: { x: 5, y: 5 } });
await a.keyboard.press('Control+z'); await a.keyboard.press('Control+z');
await a.waitForFunction((n) => document.querySelectorAll('#drawframe .se-row.obj').length === n, rows, { timeout: 10000 }).catch(() => {});
check('undo takes the text back', await objCount(a) === rows);
await b.waitForFunction((n) => document.querySelectorAll('#drawframe .se-row.obj').length === n, rows, { timeout: 10000 }).catch(() => {});
check('… for Bob too', await objCount(b) === rows);

// ---- drag the drill table: its x and y change, and Bob's follow
const tableRow = a.locator('#drawframe .se-row.obj:has(.ds:text-is("Drill Table"))').first();
await tableRow.click();
const xBefore = await a.locator('#drawframe .se-props .se-prow:has(.k:text-is("X (mm)")) input').inputValue();
const sel = await a.evaluate(() => { const c = document.querySelector('#drawframe .se-canvas canvas'); const r = c.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
// the table's centre on screen, from its row in the tree: the props have its page x/y; the view maps page mm to screen
const center = await a.evaluate(() => {
  const inp = (k) => Number(document.querySelector(`#drawframe .se-props .se-prow:has(.k[title="${k}"]) input`).value);
  return { x: inp('X (mm)'), y: inp('Y (mm)') };
});
// drag from a point just inside its top left corner
const mm = await a.evaluate(({ x, y }) => { const st = window.__drawView ? window.__drawView() : null; return st ? [st.ox + (x + 3) * st.s, st.oy + (y + 3) * st.s] : null; }, center);
check('the page view is known', !!mm, JSON.stringify(center));
if (mm) {
  await a.mouse.move(sel.x + mm[0], sel.y + mm[1]); await a.mouse.down(); await a.mouse.move(sel.x + mm[0] - 40, sel.y + mm[1] + 30, { steps: 6 }); await a.mouse.up();
  await a.waitForTimeout(600);
  const xAfter = await a.locator('#drawframe .se-props .se-prow:has(.k:text-is("X (mm)")) input').inputValue();
  check('dragging the drill table moves it', Number(xAfter) < Number(xBefore), `${xBefore} -> ${xAfter}`);
}

// ---- back to the board
await a.keyboard.press('Control+w');
await a.waitForFunction(() => !document.querySelector('#drawframe'), null, { timeout: 5000 }).catch(() => {});
check('Ctrl+W goes back to the board', !(await a.locator('#drawframe').count()));
await shot(b, '06-bob-dark');

// ---- Export PDF
await a.click('#kmenus [data-menu="file"] > button'); await a.hover('#kmenus [data-menu="file"] .dd >> text=Fabrication Outputs');
await a.locator('#kmenus .dd >> text=/Fabrication Drawings/').first().click();
await a.waitForFunction(() => document.querySelectorAll('#drawframe .se-row.obj').length > 5, null, { timeout: 30000 });
const [dl] = await Promise.all([a.waitForEvent('download', { timeout: 20000 }), a.click('#drawframe .se-tb button[title^="Export PDF"]')]);
const pdfPath = path.join(SHOTS || '/tmp', 'drawing.pdf'); await dl.saveAs(pdfPath);
const head = fs.readFileSync(pdfPath).subarray(0, 5).toString('latin1');
check('Export PDF downloads the drawing', head === '%PDF-', head);
// the assembly sheet
await a.locator('#drawframe .se-tab').nth(1).click();
await a.waitForTimeout(800);
await shot(a, '07-assembly-sheet');

check('no page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
await browser.close();
await db.query('DELETE FROM projects WHERE owner_id = $1', [aliceId]);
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
