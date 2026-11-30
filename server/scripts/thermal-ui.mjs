// Browser test of Inspect > Thermal Map... in the real editor: a routed and poured board is uploaded, the parts'
// power and a rail's current are given, and the dialog solves the board's temperature coupled with the rail's DC
// drop: the summary, the parts against their limits, the hotspots, the rail hot and cold, the map in the dialog and
// on the canvas, another layer, a part over the limit it is given, and dark mode.
// Setup as github-ui.mjs: local server with KC_DEV_LOGIN=1 and a throwaway database, plus Playwright.
//
//   E2E_PG_URL=… E2E_JWT_SECRET=… BOARD=path/to/board.kicad_pcb [SUPPLY=+3V3] [POWERS='U1=0.15'] [SHOTS=/some/dir] node thermal-ui.mjs
//
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import pg from 'pg';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;
const SHOTS = process.env.SHOTS || '', BOARD = process.env.BOARD || '', SUPPLY = process.env.SUPPLY || '+3V3', POWERS = process.env.POWERS || 'U1=0.15';
if (!SECRET || !PG_URL || !BOARD) { console.error('E2E_JWT_SECRET, E2E_PG_URL and BOARD are required.'); process.exit(2); }
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function mintJwt(sub, login) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64({ sub, login, iat: now, exp: now + 3600 });
  return `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`;
}
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL, ssl: false });
await db.connect();
const userId = (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [-9402, 'th-alice', 'Alice'])).rows[0].id;
await db.query('DELETE FROM projects WHERE owner_id = $1', [userId]);
const jwt = mintJwt(userId, 'th-alice');

const pro = BOARD.replace(/\.kicad_pcb$/, '.kicad_pro');
const zip = makeZip([['board.kicad_pcb', fs.readFileSync(BOARD, 'utf8')], ['board.kicad_pro', fs.existsSync(pro) ? fs.readFileSync(pro, 'utf8') : '{}']]);
const form = new FormData(); form.append('archive', new Blob([zip], { type: 'application/zip' }), 'project.zip'); form.append('name', 'thermal-test');
const created = await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${jwt}` }, body: form });
const project = await created.json();
const doc = project.docs?.find((d) => d.docType === 'kicad_pcb');
check('board uploaded', created.status === 200 && !!doc, JSON.stringify(project).slice(0, 200));

const browser = await chromium.launch(); const errors = [];
const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error' && !/favicon|fonts\.g|ERR_|40[0-9]|status of 4/.test(m.text())) errors.push(m.text()); });
const openEditor = async () => {
  await page.goto(`${BASE}/auth/dev?jwt=${jwt}&next=${encodeURIComponent(`/p/${project.projectId}/edit?doc=${doc.docId}`)}`);
  await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.kdoc.items.size > 10 && window.CollabEditor.ws && window.CollabEditor.ws.readyState === 1, null, { timeout: 90000 });
  await page.waitForTimeout(1500);
};
const shot = async (name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };
const menu = async (label) => {
  await page.click('#kmenus [data-menu="inspect"] > button');
  const entry = page.locator('#kmenus [data-menu="inspect"] .dd').getByText(label, { exact: false }).first();
  return entry;
};
const dialogTitle = () => page.locator('.kd-title span').last().textContent();

await openEditor();
const entry = await menu('Thermal Map');
check('Inspect offers Thermal Map…', await entry.count() === 1);
await shot('01-inspect-menu');
await entry.click();
await page.waitForSelector('input[data-k="powers"]');
const firstRef = POWERS.split(/[=,]/)[0].trim();
await page.fill('input[data-k="powers"]', POWERS);
await page.fill('input[data-k="rails"]', `${SUPPLY}=0.4`);
const run = async () => {
  await page.locator('.kd-foot button', { hasText: /^Run$/ }).click();
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.pd-box')).some((b) => /Hottest:|Nothing heats|There is no/.test(b.textContent || '')), null, { timeout: 120000 });
};
await run();
const text = await page.evaluate(() => Array.from(document.querySelectorAll('.pd-box')).map((b) => b.textContent).join(' | '));
check('the board is solved: heat in, hottest place, the part closest to its limit', /W in all/.test(text) && /Hottest:/.test(text) && /Closest to its limit/.test(text), text.slice(0, 300));
check(`${SUPPLY}'s drop is given hot and cold`, new RegExp(`${SUPPLY.replace('+', '\\+')}: [\\d.]+ mV drop hot`).test(text), text.slice(0, 400));
check('the map is drawn in the dialog', await page.locator('.pd-box svg rect').count() > 20);
const parts = await page.locator('[data-k="th-parts"] tbody tr').count(), spots = await page.locator('[data-k="th-spots"] tbody tr').count(), rails = await page.locator('[data-k="th-rails"] tbody tr').count();
check('parts, hotspots and the rail are listed', parts > 0 && spots > 0 && rails === 1, `${parts} parts, ${spots} hotspots, ${rails} rails`);
const firstRow = await page.locator('[data-k="th-parts"] tbody tr').first().textContent();
check(`${firstRef} is listed with its given power`, (await page.locator('[data-k="th-parts"] tbody tr', { hasText: firstRef }).count()) > 0 && /Given/.test(await page.locator('[data-k="th-parts"]').textContent()), firstRow || '');
// the map is on the canvas: the canvas under the dialog has the ramp's colours where the hot part is
await shot('02-thermal-map');
await page.locator('[data-k="th-spots"] tbody tr').first().click();
await page.waitForTimeout(900);
// the map on the canvas itself: the dialog out of the way for the picture
const hideDlg = (v) => page.evaluate((on) => { for (const d of document.querySelectorAll('.kd-title')) { const w = d.closest('dialog, .kd-dialog, .kd') || d.parentElement; if (w) w.style.visibility = on ? 'hidden' : ''; } }, v);
await hideDlg(true); await page.waitForTimeout(400);
const tinted = await page.evaluate(() => { const c = Array.from(document.querySelectorAll('canvas')).sort((a, b) => b.width * b.height - a.width * a.height)[0]; const g = c.getContext('2d'); if (!g) return -1; const d = g.getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 64) if (d[i] > 150 && d[i + 1] < 120 && d[i + 2] < 90) n++; return n; });
check('the heat map is drawn on the board', tinted !== 0, `${tinted} hot pixels sampled`);
await shot('03-hotspot-on-canvas');
await hideDlg(false);
const layers = await page.evaluate(() => Array.from(document.querySelector('k-select[data-k="thlayer"]').options).map((o) => o.value));
check('every copper layer can be shown', layers.length >= 2, layers.join(', '));
await page.evaluate((v) => { const s = document.querySelector('k-select[data-k="thlayer"]'); s.value = v; s.dispatchEvent(new Event('change', { bubbles: true })); }, layers[layers.length - 1]);
await page.waitForTimeout(800);
const titles = (await page.locator('.pd-box svg text').allTextContents()).filter((t) => /^Temperature, /.test(t));
check('the map follows the layer', titles.length === 1 && titles[0].includes(layers[layers.length - 1]), titles.join(' | '));
await shot('04-other-layer');
// a limit the part cannot meet
await page.fill('input[data-k="limits"]', `${firstRef}=26`);
await run();
const t2 = await page.evaluate(() => Array.from(document.querySelectorAll('.pd-box')).map((b) => b.textContent).join(' | '));
check('a part over the limit it is given is an error', /Too hot/.test(t2) && /over its 26 C limit/.test(t2), t2.slice(0, 300));
check('it is marked Over in the parts list', (await page.locator('[data-k="th-parts"] tbody tr', { hasText: 'Over' }).count()) > 0);
await shot('05-over-limit');
await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
await page.waitForTimeout(600);
await shot('06-dark');
await page.locator('.kd-foot button', { hasText: /^Close$/ }).click();
check('no errors in the page', errors.length === 0, errors.slice(0, 5).join(' / '));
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
