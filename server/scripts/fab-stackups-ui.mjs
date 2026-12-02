// Browser test of Board Setup's manufacturer stackups and its folding tree: the Design Rules families start folded,
// open with their arrow, are remembered and searched; a JLCPCB flex stackup applied over a rigid board replaces the
// whole stack (no FR4 left, coverlay in the chosen colour, the flex thickness); a PCBWay 6-layer flex changes the
// copper count; a PCBWay rigid-flex stackup is kept with its flex part in the project file on OK.  Setup as
// swap-flex-idx-ui.mjs: local server with KC_DEV_LOGIN=1 and a throwaway database, plus Playwright.
//
//   E2E_PG_URL=… E2E_JWT_SECRET=… DIR=… [SHOTS=/some/dir] node fab-stackups-ui.mjs
//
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
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL, DIR = process.env.DIR;
const SHOTS = process.env.SHOTS || '';
if (!SECRET || !PG_URL || !DIR) { console.error('E2E_JWT_SECRET, E2E_PG_URL and DIR are required.'); process.exit(2); }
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
const userId = (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [-9412, 'stack-alice', 'Alice'])).rows[0].id;
await db.query('DELETE FROM projects WHERE owner_id = $1', [userId]);
const jwt = mintJwt(userId, 'stack-alice');

const files = fs.readdirSync(DIR).filter((f) => /\.kicad_(pcb|sch|pro)$/.test(f)).map((f) => [f, fs.readFileSync(path.join(DIR, f))]);
const form = new FormData(); form.append('archive', new Blob([makeZip(files)], { type: 'application/zip' }), 'project.zip'); form.append('name', 'fab-stackups-demo');
const created = await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${jwt}` }, body: form });
const project = await created.json();
const doc = project.docs?.find((d) => d.docType === 'kicad_pcb');
check('project uploaded', created.status === 200 && !!doc, created.status !== 200 ? JSON.stringify(project).slice(0, 200) : '');

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, acceptDownloads: true });
const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
const shot = async (name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };
await page.goto(`${BASE}/auth/dev?jwt=${jwt}&next=${encodeURIComponent(`/p/${project.projectId}/edit?doc=${doc.docId}`)}`);
await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.kdoc.items.size > 3 && window.CollabEditor.ws && window.CollabEditor.ws.readyState === 1, null, { timeout: 90000 });
await page.waitForFunction(() => window.PcbTools && window.KDialogs, null, { timeout: 60000 });
await page.waitForTimeout(1000);
const menu = async (top, ...path_) => {
  await page.click(`#kmenus [data-menu="${top}"] > button`);
  for (let i = 0; i < path_.length; i++) {
    const loc = page.locator(`#kmenus [data-menu="${top}"] .dd`).locator(`text=/^${path_[i].replace(/[.()]/g, (c) => '\\' + c)}/`).first();
    if (i < path_.length - 1) await loc.hover(); else await loc.click();
  }
};
const dialog = (title) => page.locator('.kd-dialog').filter({ hasText: title }).last();
const fp = (ref) => page.evaluate((r) => { for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'footprint' && it.ref === r) { const pads = {}; for (const p of it.node.filter((c) => Array.isArray(c) && c[0] === 'pad')) { const n = p.find((c) => Array.isArray(c) && c[0] === 'net'); pads[p[1]] = n ? String(n[2] ?? n[1]) : ''; } const at = it.node.find((c) => Array.isArray(c) && c[0] === 'at'); return { id: it.id, pads, at: at.slice(1) }; } return null; }, ref);
const screenOf = (mm) => page.evaluate((m) => { const api = window.CollabEditor.api; const probe = (x, y) => api.worldMm({ clientX: x, clientY: y }); const o = probe(400, 300), u = probe(500, 400); const sx = (u[0] - o[0]) / 100, sy = (u[1] - o[1]) / 100; return [400 + (m[0] - o[0]) / sx, 300 + (m[1] - o[1]) / sy]; }, mm);


// ---------------------------------------------------------------- Board Setup: the folding tree
await menu('file', 'Board Setup...');
const bs = dialog('Board Setup'); await bs.waitFor({ timeout: 20000 });
await page.waitForTimeout(500);
const visible = (sel) => bs.locator(sel).evaluateAll((els) => els.filter((e) => e.offsetParent !== null).map((e) => e.textContent.trim()));
let leaves = await visible('.pd-tree .leaf.sub');
check('Design Rules families start folded', !leaves.includes('Minimum clearance'), leaves.slice(0, 6).join(', '));
await bs.locator('.pd-tree .leaf.fam[data-family="Clearance"] .tw').click();
leaves = await visible('.pd-tree .leaf.sub');
check('the arrow opens a family', leaves.includes('Minimum clearance') && !leaves.includes('Minimum track width'), leaves.join(', '));
await bs.locator('.pd-tree .grp[data-group="Text & Graphics"] .tw').click();
check('a group folds shut', !(await visible('.pd-tree .leaf')).includes('Formatting'));
await bs.locator('[data-k="treebook-find"]').fill('via');
await page.waitForTimeout(200);
leaves = await visible('.pd-tree .leaf');
check('search keeps the matching pages and opens their families', leaves.includes('Minimum via diameter') && leaves.includes('Microvia Stacks') && !leaves.includes('Minimum clearance'), leaves.join(', '));
await shot('01-tree-search');
await bs.locator('[data-k="treebook-find"]').fill('');
await page.waitForTimeout(200);
leaves = await visible('.pd-tree .leaf');
check('clearing the search restores what was open', leaves.includes('Minimum clearance') && !leaves.includes('Formatting') && !leaves.includes('Minimum track width'), leaves.join(', '));

// ---------------------------------------------------------------- Physical Stackup: a flex stackup replaces the stack
await bs.locator('.pd-tree .leaf', { hasText: /^Physical Stackup$/ }).click();
await bs.locator('[data-k="stackupGrid"] tbody tr').first().waitFor({ timeout: 10000 });
await page.waitForTimeout(400);
const pick = async (key, value) => { await bs.locator(`[data-k="${key}"]`).evaluate((el, v) => { el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); }, value); await page.waitForTimeout(150); };
const rows = () => bs.locator('[data-k="stackupGrid"] tbody tr').evaluateAll((trs) => trs.map((tr) => ({ kind: tr.dataset.kind, cells: [...tr.children].map((td) => { const i = td.querySelector('input,k-select'); return i ? i.value : td.textContent.trim(); }), icon: getComputedStyle(tr.querySelector('.stk-icon i')).backgroundColor, bg: getComputedStyle(tr.children[1]).backgroundColor })));
const before = await rows();
check('the board starts on FR4', before.some((r) => r.cells.includes('FR4')));
check('copper rows are tinted and every row has its colour bar', before.filter((r) => r.kind === 'copper').every((r) => r.bg !== 'rgba(0, 0, 0, 0)' && r.icon === 'rgb(220, 180, 30)') && before.filter((r) => r.kind === 'dielectric').every((r) => r.icon === 'rgb(75, 120, 75)'), JSON.stringify(before.map((r) => [r.kind, r.icon, r.bg])));
await shot('02-rigid-before');
const shown = (k) => bs.locator(`[data-k="${k}"]`).evaluateAll((els) => els.some((e) => e.offsetParent !== null));
check('a board with no saved source starts on Custom, picker hidden', await bs.locator('[data-k="stackup-source-custom"]').isChecked() && !(await shown('stackup-vendor')));
await shot('08-custom');
await bs.locator('[data-k="stackup-source-manufacturer"]').check(); await page.waitForTimeout(200);
check('Manufacturer stackup shows the picker', await shown('stackup-vendor') && await shown('stackup-opt-layers'));
await pick('stackup-vendor', 'JLCPCB'); await pick('stackup-board-type', 'flex');
const optsOf = (key) => bs.locator(`[data-k="stackup-opt-${key}"] option`).evaluateAll((os) => os.map((o) => o.textContent));
const opts = await optsOf('layers');
check('JLCPCB flex offers 1, 2 and 4 layers', opts.join(',') === '1 layer,2 layers,4 layers', opts.join(' | '));
check('no single list of every stackup any more', await bs.locator('[data-k="stackup-build"]').count() === 0);
await pick('stackup-opt-layers', '2 layers');
const th = await optsOf('thickness');
check('2-layer JLCPCB flex thicknesses', th.join(',') === '0.11 mm,0.12 mm,0.19 mm,0.2 mm,0.24 mm', th.join(','));
await pick('stackup-opt-thickness', '0.12 mm');
await pick('stackup-coverlay-color', 'Black');
const hint = await bs.locator('*', { hasText: /^JLCPCB 2L polyimide 25 µm · 0\.5 oz\. Stack .*read \d/ }).last().textContent();
check('the choice says its stack, source and date', /0\.116 mm/.test(hint) && /read 2026-11-30/.test(hint), hint);
await bs.locator('[data-k="stackup-apply"]').click();
await page.waitForTimeout(300);
const flex = await rows();
check('applying replaces the stack: no FR4 left', !flex.some((r) => r.cells.includes('FR4')), JSON.stringify(flex.map((r) => r.cells.slice(1, 6))));
check('coverlay in the chosen colour on both sides', flex.filter((r) => r.kind === 'mask').every((r) => /coverlay/i.test(r.cells.join(' ')) && r.cells.includes('Black')));
const total = await bs.locator('[data-k="stackupThickness"]').textContent();
check('the board thickness is the flex stack', /0\.116/.test(total), total);
await shot('03-jlc-flex-applied');
await bs.locator('[data-k="stackup-change"]').click(); await page.waitForTimeout(200);
await pick('stackup-vendor', 'PCBWay');
const pwl = await optsOf('layers');
check('PCBWay flex offers 1 to 16 layers', pwl.join(',') === '1 layer,2 layers,4 layers,6 layers,8 layers,10 layers,12 layers,14 layers,16 layers', pwl.join(','));
await pick('stackup-opt-layers', '6 layers');
await bs.locator('[data-k="stackup-apply"]').click();
await page.waitForTimeout(500);
const six = await rows();
check('a 6-layer flex changes the copper count', six.filter((r) => r.kind === 'copper').length === 6, String(six.filter((r) => r.kind === 'copper').length));
await shot('04-pcbway-6l-flex');
await bs.locator('[data-k="stackup-change"]').click(); await page.waitForTimeout(200);
await pick('stackup-board-type', 'rigid');
await pick('stackup-opt-layers', '4 layers');
check('PCBWay 4-layer rigid thicknesses', (await optsOf('thickness')).join(',') === '0.4 mm,0.6 mm,0.8 mm,1 mm,1.2 mm,1.6 mm,2 mm,2.4 mm');
await pick('stackup-opt-thickness', '1 mm'); await pick('stackup-opt-outer', '2 oz');
const res = await optsOf('residual');
check('residual copper offers what PCBWay builds at 1 mm, 2 oz', res.join(',') === '30%,50%,70%', res.join(','));
await pick('stackup-opt-residual', '50%');
const rhint = await bs.locator('b', { hasText: /^PCBWay 4L/ }).first().textContent();
check('the options resolve to PCBWay 4L #27', rhint === 'PCBWay 4L #27 · 50% residual copper', rhint);
await pick('stackup-opt-thickness', '0.6 mm');
check('changing thickness keeps 2 oz outer and 50%', (await bs.locator('b', { hasText: /^PCBWay 4L/ }).first().textContent()) === 'PCBWay 4L #38 · 50% residual copper');
await bs.locator('[data-k="stackup-opt-residual"]').scrollIntoViewIfNeeded();
await bs.locator('[data-k="stackup-opt-residual"]').click(); await page.waitForTimeout(300);
await shot('06-pcbway-options-open');
await bs.locator('.pd-box .hd', { hasText: 'Stackup source' }).click(); await page.waitForTimeout(200);
await pick('stackup-vendor', 'JLCPCB'); await pick('stackup-opt-layers', '6 layers');
const jb = await optsOf('build');
check('JLCPCB 6-layer: impedance stackups in the Stackup dropdown', jb.length === 18 && jb[0].startsWith('JLC06161H'), String(jb.length));
await shot('07-jlc-6l-impedance');
await pick('stackup-vendor', 'PCBWay');
await pick('stackup-board-type', 'rigid-flex');
await bs.locator('[data-k="stackup-apply"]').click();
await page.waitForTimeout(500);
const appliedLine = await bs.locator('[data-k="stackup-applied"]').textContent().catch(() => '');
check('an applied stackup folds to one line with Change...', /PCBWay/.test(appliedLine) && await shown('stackup-change') && !(await shown('stackup-vendor')), appliedLine);
await shot('05-pcbway-rigid-flex');
await bs.locator('.kd-foot .btn.primary').click();
// the removed inner layers may be confirmed
for (let i = 0; i < 3; i++) { const yes = page.locator('[data-k="messagebox"] button', { hasText: /^(Yes|OK)$/ }); if (await yes.count()) { await yes.first().click(); await page.waitForTimeout(400); } }
await page.waitForTimeout(2000);
const saved = await page.evaluate(() => { const E = window.CollabEditor; const rf = window.PcbTools.rigidFlex.rigidFlexSettings(E.proSettings); return { copper: E.kdoc.copper, flex: rf.stackups.map((t) => t.name + ':' + t.layers.join('/')) }; });
check('OK keeps 4 copper layers', saved.copper && saved.copper.length === 4, JSON.stringify(saved.copper));
const src = await page.evaluate(() => { const p = window.CollabEditor.proSettings; const o = typeof p === 'string' ? JSON.parse(p) : p; return (o.junction || {}).fab_stackup; });
check('OK saves the manufacturer stackup as the source', src && src.source === 'manufacturer' && src.vendor === 'PCBWay' && src.type === 'rigid-flex' && !!src.stackup, JSON.stringify(src));
check('OK hands the flex part to Rigid-Flex Setup', saved.flex.some((s) => /PCBWay 4L rigid-flex.*In1\.Cu\/In2\.Cu/.test(s)), saved.flex.join(', '));
await menu('file', 'Board Setup...');
const bs2 = dialog('Board Setup'); await bs2.waitFor({ timeout: 20000 });
await page.waitForTimeout(400);
const leaves2 = await bs2.locator('.pd-tree .leaf.sub').evaluateAll((els) => els.filter((e) => e.offsetParent !== null).map((e) => e.textContent.trim()));
check('the tree remembers what was open', leaves2.includes('Minimum clearance') && !leaves2.includes('Minimum track width'), leaves2.join(', '));
await bs2.locator('.pd-tree .leaf', { hasText: /^Physical Stackup$/ }).click(); await page.waitForTimeout(400);
const after = await bs2.locator('[data-k="stackupGrid"] tbody tr').evaluateAll((trs) => trs.map((tr) => tr.textContent + [...tr.querySelectorAll('input,k-select')].map((i) => i.value).join(' ')).join('\n'));
check('the stored stack has FR4 caps and polyimide flex', /Polyimide/.test(after) && /FR4/.test(after), after.slice(0, 300));
const bsShown = (k) => bs2.locator(`[data-k="${k}"]`).evaluateAll((els) => els.some((e) => e.offsetParent !== null));
check('reopened: the saved stackup is shown folded', await bs2.locator('[data-k="stackup-source-manufacturer"]').isChecked() && await bsShown('stackup-applied') && !(await bsShown('stackup-vendor')));
await shot('06-reopened');
await bs2.locator('[data-k="stackup-change"]').click(); await page.waitForTimeout(200);
check('Change... opens the picker on the saved stackup', (await bs2.locator('[data-k="stackup-vendor"]').evaluate((e) => e.value)) === 'PCBWay');
await bs2.locator('[data-k="stackup-source-custom"]').check(); await page.waitForTimeout(200);
check('Custom hides the picker again', !(await bsShown('stackup-vendor')) && !(await bsShown('stackup-applied')));
await shot('09-custom-after');
await bs2.locator('.kd-foot .btn', { hasText: 'Cancel' }).click().catch(() => {});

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
