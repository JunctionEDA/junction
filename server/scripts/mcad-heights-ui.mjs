// Part heights from the parts' 3D models, on a real board (demos/royalblue54L_feather) against a running server: the
// baseline an MCAD add-in gets over MCP, the same board in the page's File ▸ Export ▸ MCAD Exchange dialog, and a
// baseline that was sent with estimates.  The models come from KiCad's 3D library, so the server needs the network.
// Setup as mcad-addins-ui.mjs (local server with KC_DEV_LOGIN=1, throwaway database, Playwright):
//   E2E_PG_URL=… E2E_JWT_SECRET=… [SHOTS=/some/dir] node mcad-heights-ui.mjs
// PAGE_FILES=1 gives the page this checkout's bundles instead of the ones built into the server.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const here = path.dirname(fileURLToPath(import.meta.url)), demo = path.join(here, '..', '..', 'demos', 'royalblue54L_feather');
require(path.join(here, '..', 'static', 'kicad-canvas.js'));
require(path.join(here, '..', 'static', 'pcb-tools.js'));
const X = globalThis.PcbTools.mcadIdx;

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL, SHOTS = process.env.SHOTS || '';
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? ' — ' + String(detail).slice(0, 600) : ''}`); ok ? pass++ : fail++; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const mint = (sub, login) => { const now = Math.floor(Date.now() / 1000); const h = b64({ alg: 'HS256', typ: 'JWT' }), b = b64({ sub, login, iat: now, exp: now + 3600 }); return `${h}.${b}.${crypto.createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url')}`; };
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL }); await db.connect();
const uid = (await db.query(`INSERT INTO users (github_id, login, name) VALUES (-9483, 'mcad-cal', 'Cal') ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`)).rows[0].id;
await db.query('DELETE FROM projects WHERE owner_id = $1', [uid]);
const jwt = mint(uid, 'mcad-cal');
let rpc = 0;
const tool = async (name, args) => {
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name, arguments: args } }) });
  const m = await r.json(); const t = (m.result?.content || []).map((c) => c.text).join(''); if (m.result?.isError || m.error) throw new Error(t || JSON.stringify(m.error)); return JSON.parse(t);
};

const files = ['RoyalBlue54L-Feather.kicad_pcb', 'RoyalBlue54L-Feather.kicad_pro'];
const walk = (dir) => { for (const e of fs.readdirSync(path.join(demo, dir), { withFileTypes: true })) { const f = `${dir}/${e.name}`; if (e.isDirectory()) walk(f); else if (/\.(step|stp)$/i.test(e.name)) files.push(f); } };
walk('lib/3dmodels');
const form = new FormData();
form.append('archive', new Blob([makeZip(files.map((f) => [f, fs.readFileSync(path.join(demo, f))]))], { type: 'application/zip' }), 'p.zip');
form.append('name', 'real-heights');
const project = await (await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${jwt}` }, body: form })).json();
const doc = project.docs.find((d) => d.docType === 'kicad_pcb'), pid = project.projectId;

// ---- the add-in's way: a baseline over MCP
const timed = async (fn) => { const t = Date.now(), r = await fn(); return [r, Date.now() - t]; };
const [first, t1] = await timed(() => tool('mcad_exchange', { project: pid, action: 'send_baseline' }));
check(`the first baseline waits ten seconds for models at most (${(t1 / 1000).toFixed(1)} s, ${first.estimated_heights ? first.estimated_heights.count : 0} estimates)`, t1 < 20000, t1);
await new Promise((ok) => setTimeout(ok, 15000));      // the models that were not read in time are read on
const [again, t2] = await timed(() => tool('mcad_exchange', { project: pid, action: 'get_baseline' }));
check(`the next call has the rest and is quick (${(t2 / 1000).toFixed(1)} s)`, t2 < 5000, t2);
const idxOf = async (r) => { const a = await fetch(r.download, { headers: { Authorization: `Bearer ${jwt}` } }); if (!a.ok) throw new Error(`${r.download}: ${a.status}`); return a.text(); };
const items = X.readIdx(await idxOf(again)).items.filter((i) => i.kind === 'component');
console.log(items.map((i) => `${i.name} ${i.pkg.split(':').pop()} ${i.side} ${i.height}${i.heightGuess ? ' (estimate)' : ''}`).join('\n'));
const byPkg = (re) => items.filter((i) => re.test(i.pkg));
for (const [what, re, lo, hi] of [['0402 resistors', /R_0402/, 0.35, 0.35], ['0402 capacitors', /C_0402/, 0.5, 0.5], ['0603 capacitors', /C_0603/, 0.8, 0.8], ['0805 capacitors', /C_0805/, 1.25, 1.25], ['the USB-C socket', /USB_C/, 3.1, 3.5]]) {
  const p = byPkg(re); if (p.length) check(`${what}: ${[...new Set(p.map((i) => i.height))].join(', ')} mm, from their models`, p.every((i) => i.height >= lo && i.height <= hi && !i.heightGuess), JSON.stringify(p[0]));
}
const st = await tool('mcad_exchange', { project: pid, action: 'status' });
check('heights that were estimates and are known now are not listed as changes', !(st.since_baseline.changed || []).length && !st.since_baseline.added.length && !st.since_baseline.removed.length, JSON.stringify(st.since_baseline));

// ---- the page: the same heights, from the 3D view's models
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, acceptDownloads: true });
const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
const shot = async (name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };
if (process.env.PAGE_FILES) await page.route((u) => u.pathname.startsWith('/static/'), async (route) => {
  const f = path.join(here, '..', decodeURIComponent(new URL(route.request().url()).pathname)); if (!fs.existsSync(f) || !fs.statSync(f).isFile()) return route.continue();
  await route.fulfill({ path: f, contentType: { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json' }[path.extname(f)] });
});
await page.goto(`${BASE}/auth/dev?jwt=${jwt}&next=${encodeURIComponent(`/p/${pid}/edit?doc=${doc.docId}`)}`);
await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.kdoc.items.size > 3 && window.CollabEditor.ws && window.CollabEditor.ws.readyState === 1, null, { timeout: 90000 });
await page.waitForFunction(() => window.PcbTools && window.PcbTools.mcadIdx && window.KDialogs, null, { timeout: 60000 });
// opening a board in the page points VRML models that are missing at STEP files of that name (KiCad's own migration), and
// those can be of another height: the baseline the page is compared with is taken after that
const models = () => page.evaluate(() => [...window.CollabEditor.kdoc.items.values()].filter((i) => i.kind === 'footprint').map((i) => JSON.stringify(i.node.filter((c) => Array.isArray(c) && c[0] === 'model'))).join());
for (let was = '', still = 0, n = 0; still < 8 && n < 60; n++) { const m = await models(); still = m === was ? still + 1 : 0; was = m; await page.waitForTimeout(1000); }
await tool('mcad_exchange', { project: pid, action: 'send_baseline', confirm: true });
const menu = async (top, ...path_) => {
  await page.click(`#kmenus [data-menu="${top}"] > button`);
  for (let i = 0; i < path_.length; i++) {
    const loc = page.locator(`#kmenus [data-menu="${top}"] .dd`).locator(`text=/^${path_[i].replace(/[.()]/g, (c) => '\\' + c)}/`).first();
    if (i < path_.length - 1) await loc.hover(); else await loc.click();
  }
};
await menu('file', 'Export', 'MCAD Exchange');
const mx = page.locator('.kd-dialog').filter({ hasText: 'MCAD Exchange' }).last(); await mx.waitFor({ timeout: 15000 });
const line = async () => (await mx.locator('[data-k="heights"]').textContent({ timeout: 500 }).catch(() => '')) || '';
console.log('at first: ' + await mx.locator('[data-k="heights"]').first().textContent({ timeout: 500 }).catch(() => '-')); await shot('01-reading');
await page.waitForFunction(() => { const e = document.querySelector('[data-k="heights"]'); return !e || !/^Reading/.test(e.textContent); }, null, { timeout: 60000 });
check('once every model is read, nothing with a body has an estimated height', (await line()) === '', await line());
check('the page measures what the host measured: the dialog lists no change', /Nothing has changed mechanically/.test(await mx.locator('[data-k="summary"]').textContent()), await mx.locator('[data-k="changes"]').textContent());
await shot('02-heights');
const [file] = await Promise.all([page.waitForEvent('download', { timeout: 40000 }), (async () => { await mx.getByRole('button', { name: 'Send Baseline...' }).click(); await page.locator('.kd-dialog, .kd-msg').getByRole('button', { name: 'Send Baseline', exact: true }).last().click(); })()]);
const mine = X.readIdx(fs.readFileSync(await file.path(), 'utf8')).items.filter((i) => i.kind === 'component'), known = mine.filter((i) => !i.heightGuess);
check(`the page's file has the real height of all ${known.length} parts with a body (of ${mine.length} footprints)`, known.length === items.filter((i) => !i.heightGuess).length && mine.every((i) => !i.heightGuess || i.height === 0));
await page.waitForTimeout(1500);
const same = await tool('mcad_exchange', { project: pid, action: 'status' });
check('and the other way round, against the page\'s baseline', same.baseline.items === mine.length + same.board_items - items.length && !(same.since_baseline.changed || []).length, JSON.stringify(same.since_baseline));
const mcp = X.readIdx(await idxOf(await tool('mcad_exchange', { project: pid, action: 'send_baseline', confirm: true }))).items.filter((i) => i.kind === 'component'), host = new Map(mcp.map((i) => [i.key, i.height]));
check('to the hundredth of a millimetre', mine.every((i) => host.get(i.key) === i.height), JSON.stringify(mine.filter((i) => host.get(i.key) !== i.height).slice(0, 5).map((i) => [i.name, i.height, host.get(i.key)])));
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
