// Tools > Enclosure from Board in a real browser: a demo board (RoyalBlue54L Feather: four mounting holes, connectors
// at the edges) opens, the dialog shows the plan from the board engine (standoffs, screws, openings), leaving an
// opening out updates it, and Download STEP / Download STL hand over files with the Base and Lid in them.
//
//   E2E_PG_URL=… E2E_JWT_SECRET=… [E2E_BASE=http://127.0.0.1:8099] [SHOTS=/some/dir] node enclosure-ui.mjs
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
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;

const SHOTS = process.env.SHOTS || '';
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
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
const mkUser = async (ghId, login, name) => (await db.query(
  `INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [ghId, login, name])).rows[0].id;
const aliceId = await mkUser(-9411, 'encl-alice', 'Alice'), bobId = await mkUser(-9412, 'encl-bob', 'Bob');
await db.query('DELETE FROM projects WHERE owner_id = $1', [aliceId]);
const alice = mintJwt(aliceId, 'encl-alice'), bob = mintJwt(bobId, 'encl-bob');

// ---------------------------------------------------------------- the board
const demo = path.join(here, '..', '..', 'demos', 'royalblue54L_feather');
const zip = makeZip([['board.kicad_pcb', fs.readFileSync(path.join(demo, 'RoyalBlue54L-Feather.kicad_pcb'))], ['board.kicad_pro', fs.readFileSync(path.join(demo, 'RoyalBlue54L-Feather.kicad_pro'))]]);
const form = new FormData(); form.append('archive', new Blob([zip], { type: 'application/zip' }), 'project.zip'); form.append('name', 'enclosure-demo');
const created = await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${alice}` }, body: form });
const project = await created.json();
const doc = project.docs?.find((d) => d.docType === 'kicad_pcb');
check('board uploaded', created.status === 200 && !!doc, JSON.stringify(project).slice(0, 200));

const browser = await chromium.launch(); const errors = [];
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, acceptDownloads: true });
const page = await ctx.newPage();
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'warning' && /engine/.test(m.text())) errors.push('WARN ' + m.text()); if (m.type() === 'error' && !/favicon|fonts\.g|ERR_|40[0-9]|status of 4/.test(m.text())) errors.push(m.text()); });
await page.goto(`${BASE}/auth/dev?jwt=${alice}&next=${encodeURIComponent(`/p/${project.projectId}/edit?doc=${doc.docId}`)}`);
await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.kdoc.items.size >= 3, null, { timeout: 90000 });
await page.waitForFunction(() => window.CollabEditor.engine && window.CollabEditor.engine.hasAnalysis && window.CollabEditor.engine.hasAnalysis('enclosure'), null, { timeout: 180000 }).catch(() => {});
check('the board engine lists the enclosure planner', await page.evaluate(() => !!(window.CollabEditor.engine && window.CollabEditor.engine.hasAnalysis && window.CollabEditor.engine.hasAnalysis('enclosure'))), await page.evaluate(() => { const e = window.CollabEditor.engine; try { return JSON.stringify(e.stats ? e.stats() : Object.keys(e)); } catch (x) { return String(x); } }) + ' ' + errors.slice(0, 3).join(' | '));
const shot = async (name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };

await page.click('#kmenus [data-menu="tools"] > button');
const item = page.locator('#kmenus [data-menu="tools"] .dd >> text=Enclosure from Board').first();
check('Tools menu offers Enclosure from Board...', await item.count() === 1);
await shot('01-tools-menu');
await item.click();
const dlg = page.locator('.encl').first();
await dlg.waitFor({ timeout: 60000 });
await page.waitForFunction(() => /Outside/.test((document.querySelector('.encl') || {}).innerText || ''), null, { timeout: 120000 }).catch(() => {});
const text = await dlg.innerText();
check('the dialog shows the plan: size, standoffs, M2 screws', /Outside/.test(text) && /M2/.test(text), text.slice(0, 300));
const rows = await dlg.locator('.list label').count();
check('one row per opening', rows >= 3, String(rows));
await page.waitForTimeout(500);
await shot('02-enclosure-dialog');

// leave the first opening out: the plan has one fewer
await dlg.locator('.list label input').first().uncheck();
await page.waitForTimeout(2500);
const rows2 = await dlg.locator('.list label input:checked').count();
check('leaving an opening out keeps the others', rows2 === rows - 1, `${rows2} of ${rows}`);
await dlg.locator('.list label input').first().check();
await page.waitForTimeout(2500);

for (const [label, ext, min] of [['Download STEP', 'step', 50000], ['Download STL', 'stl', 20000]]) {
  const wait = page.waitForEvent('download', { timeout: 180000 });
  await page.locator(`button:has-text("${label}")`).first().click();
  const dl = await wait.catch(() => null);
  let size = 0, body = '';
  if (dl) { const p = await dl.path(); const buf = fs.readFileSync(p); size = buf.length; body = buf.subarray(0, 4000000).toString('latin1'); if (SHOTS) fs.copyFileSync(p, path.join(SHOTS, dl.suggestedFilename())); }
  check(`${label} hands over a .${ext} file`, !!dl && dl.suggestedFilename().endsWith('.' + ext) && size > min && (ext !== 'step' || (/PRODUCT\('Base'/.test(body) && /PRODUCT\('Lid'/.test(body))), `${dl && dl.suggestedFilename()} ${size} bytes`);
}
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
