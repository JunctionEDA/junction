// Browser test of a proposal an MCAD add-in sent (Fusion 360 / FreeCAD, server/mcad): it waits in the project, the
// board's File ▸ Export ▸ MCAD Exchange dialog shows it, and Review takes some of its changes onto the board.
// Setup as swap-flex-idx-ui.mjs (local server with KC_DEV_LOGIN=1, throwaway database, Playwright):
//   E2E_PG_URL=… E2E_JWT_SECRET=… [SHOTS=/some/dir] node mcad-addins-ui.mjs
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
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? ' — ' + String(detail).slice(0, 400) : ''}`); ok ? pass++ : fail++; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const mint = (sub, login) => { const now = Math.floor(Date.now() / 1000); const h = b64({ alg: 'HS256', typ: 'JWT' }), b = b64({ sub, login, iat: now, exp: now + 3600 }); return `${h}.${b}.${crypto.createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url')}`; };
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL }); await db.connect();
const uid = (await db.query(`INSERT INTO users (github_id, login, name) VALUES (-9482, 'mcad-bea', 'Bea') ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`)).rows[0].id;
await db.query('DELETE FROM projects WHERE owner_id = $1', [uid]);
const jwt = mint(uid, 'mcad-bea');
let rpc = 0;
const tool = async (name, args) => {
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name, arguments: args } }) });
  const m = await r.json(); const t = (m.result?.content || []).map((c) => c.text).join(''); if (m.result?.isError) throw new Error(t); return JSON.parse(t);
};

const BOARD = JSON.parse(cp.execFileSync('node', [path.join(here, '..', 'mcad', 'tests', 'ts_bridge.js')], { input: '{"op":"board"}' }).toString()).text;
const form = new FormData();
form.append('archive', new Blob([makeZip([['enclosure.kicad_pcb', BOARD], ['enclosure.kicad_pro', JSON.stringify({ meta: { filename: 'enclosure.kicad_pro', version: 3 } })]])], { type: 'application/zip' }), 'p.zip');
form.append('name', 'enclosure-review');
const project = await (await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${jwt}` }, body: form })).json();
const doc = project.docs.find((d) => d.docType === 'kicad_pcb');
const pid = project.projectId;

// the add-in pulls (the baseline goes out), then pushes: U1 moved, a screw boss, C1 to the top
const base = X.readIdx((await tool('mcad_exchange', { project: pid, action: 'send_baseline', inline: true })).idx).items;
const u1 = base.find((i) => i.name === 'U1'), c1 = base.find((i) => i.name === 'C1');
const prop = X.writeIdx({ kind: 'changes', items: [], system: 'Fusion 360', changes: [
  { item: { ...u1, x: 13, y: 12 }, was: u1 }, { item: { ...c1, side: 'top' }, was: c1 },
  { item: { key: 'MCAD_HOLE_1', kind: 'hole', name: 'M3 boss', x: 46, y: 4, d: 3.2, plated: false } }] });
const held = await tool('mcad_exchange', { project: pid, action: 'import', idx: prop, hold: true, file: 'Fusion 360 changes 1.idx' });
check('the add-in proposal is kept for review', held.held === true && held.proposals.length === 3, JSON.stringify(held));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, acceptDownloads: true });
const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
const shot = async (name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };
await page.goto(`${BASE}/auth/dev?jwt=${jwt}&next=${encodeURIComponent(`/p/${pid}/edit?doc=${doc.docId}`)}`);
await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.kdoc.items.size > 3 && window.CollabEditor.ws && window.CollabEditor.ws.readyState === 1, null, { timeout: 90000 });
await page.waitForFunction(() => window.PcbTools && window.PcbTools.mcadIdx && window.KDialogs, null, { timeout: 60000 });
await page.evaluate(() => window.CollabEditor.api.fitView && window.CollabEditor.api.fitView());
await page.waitForTimeout(1000);
const menu = async (top, ...path_) => {
  await page.click(`#kmenus [data-menu="${top}"] > button`);
  for (let i = 0; i < path_.length; i++) {
    const loc = page.locator(`#kmenus [data-menu="${top}"] .dd`).locator(`text=/^${path_[i].replace(/[.()]/g, (c) => '\\' + c)}/`).first();
    if (i < path_.length - 1) await loc.hover(); else await loc.click();
  }
};
const dialog = (title) => page.locator('.kd-dialog').filter({ hasText: title }).last();
const at = (ref) => page.evaluate((r) => { for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'footprint' && it.ref === r) { const a = it.node.find((c) => Array.isArray(c) && c[0] === 'at'); const l = it.node.find((c) => Array.isArray(c) && c[0] === 'layer'); return { x: +a[1], y: +a[2], layer: String(l[1]) }; } return null; }, ref);

await menu('file', 'Export', 'MCAD Exchange');
const mx = dialog('MCAD Exchange'); await mx.waitFor({ timeout: 15000 }); await page.waitForTimeout(400);
const inbox = await mx.locator('[data-k="inbox"]').textContent().catch(() => '');
check('the dialog shows what Fusion 360 sent', /Fusion 360 sent changes: 3 changes from mcad-bea/.test(inbox || ''), inbox);
await shot('01-mcad-exchange-inbox');
await mx.locator('[data-k="review"]').click();
const pd = page.locator('[data-k="idxProposals"]'); await pd.waitFor({ timeout: 15000 });
check('Review lists the three changes', (await pd.locator('[data-k="proposals"] tbody tr').count()) === 3);
const flip = pd.locator('[data-k="proposals"] tbody tr').filter({ hasText: 'C1' });
await flip.locator('input[type="checkbox"]').uncheck();
await flip.locator('input[type="text"]').fill('C1 stays under the board');
await shot('02-review');
let downloaded = false; page.on('download', () => { downloaded = true; });
await pd.locator('.btn.primary').first().click();
await page.waitForTimeout(1500);
check('taking an add-in proposal downloads nothing (the add-in pulls the answer)', !downloaded);
const u = await at('U1'), c = await at('C1');
check('U1 moved as Fusion 360 proposed', Math.abs(u.x - 13) < 1e-3 && Math.abs(u.y - 12) < 1e-3, JSON.stringify(u));
check('C1 stayed on the bottom', c.layer.startsWith('B.'), JSON.stringify(c));
const holes = await page.evaluate(() => [...window.CollabEditor.kdoc.items.values()].filter((i) => i.kind === 'footprint' && /MountingHole_MCAD/.test(String(i.node[1]))).length);
check('the screw boss is a mounting hole on the board', holes === 1, String(holes));
await shot('03-board-after');
await page.waitForTimeout(800);
const st = await tool('mcad_exchange', { project: pid, action: 'status' });
check('the inbox is answered and the baseline holds what was taken', !st.inbox && st.baseline.items === 7 && !(st.since_baseline.changed || []).length, JSON.stringify(st));
await page.waitForTimeout(400);
check('the dialog, still open, no longer shows an inbox', (await mx.locator('[data-k="inbox"]').count()) === 0);
await shot('04-mcad-exchange-after');
await mx.locator('.kd-foot .btn:not(.primary)').last().click();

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
