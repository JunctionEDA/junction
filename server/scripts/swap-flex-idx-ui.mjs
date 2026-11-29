// Browser test of three board features in the real editor: Tools ▸ Optimize Pin and Gate Swaps (and the Update
// Schematic from PCB that follows), Place ▸ Rigid-Flex (the setup, a flex region and a bend drawn on the canvas,
// the rules check and the fabrication files), and File ▸ Export ▸ MCAD Exchange (IDX) with an MCAD proposal taken
// back through File ▸ Import ▸ IDX from MCAD.  Setup as fab-ui.mjs: local server with KC_DEV_LOGIN=1 and a
// throwaway database, plus Playwright.  DIR holds the project (a .kicad_pcb, .kicad_sch and .kicad_pro).
//
//   E2E_PG_URL=… E2E_JWT_SECRET=… DIR=… [SHOTS=/some/dir] node swap-flex-idx-ui.mjs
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
require(path.join(here, '..', 'static', 'kicad-canvas.js'));
require(path.join(here, '..', 'static', 'pcb-tools.js'));
const X = globalThis.PcbTools.mcadIdx;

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
const userId = (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [-9411, 'flex-alice', 'Alice'])).rows[0].id;
await db.query('DELETE FROM projects WHERE owner_id = $1', [userId]);
const jwt = mintJwt(userId, 'flex-alice');

const files = fs.readdirSync(DIR).filter((f) => /\.kicad_(pcb|sch|pro)$/.test(f)).map((f) => [f, fs.readFileSync(path.join(DIR, f))]);
const form = new FormData(); form.append('archive', new Blob([makeZip(files)], { type: 'application/zip' }), 'project.zip'); form.append('name', 'rigid-flex-demo');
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
await page.waitForFunction(() => window.PcbTools && window.PcbTools.mcadIdx && window.KDialogs, null, { timeout: 60000 });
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

// ---------------------------------------------------------------- pin and gate swaps
await page.evaluate(() => window.CollabEditor.api.fitView && window.CollabEditor.api.fitView());
await page.waitForTimeout(500); await shot('01-board-crossed');
const before = await fp('J1');
await menu('tools', 'Optimize Pin and Gate Swaps');
const sw = dialog('Optimize Pin and Gate Swaps'); await sw.waitFor({ timeout: 20000 });
await page.waitForTimeout(400);
const summary = await sw.locator('[data-k="summary"]').textContent();
check('the swap dialog plans the uncrossing', /pads? change net\. Connection length/.test(summary || ''), summary);
const rows = await sw.locator('[data-k="moves"] tbody tr').count(); check('it lists each pad that changes net', rows >= 2, String(rows));
await shot('02-optimize-swaps');
await sw.locator('.kd-foot .btn.primary').click();
const mb = page.locator('[data-k="messagebox"]'); await mb.waitFor({ timeout: 10000 });
await shot('03-update-schematic-offer');
const after = await fp('J1');
check('the board takes the swaps', JSON.stringify(after.pads) !== JSON.stringify(before.pads), JSON.stringify(after.pads));
await mb.locator('button', { hasText: 'Update Schematic from PCB' }).click();
await page.waitForTimeout(1500); console.log('after click:', await page.evaluate(() => [window.CollabEditor.kdoc.type, [...document.querySelectorAll('.toast, [class*=toast]')].map((e) => e.textContent).join(' | ')]));
const us = page.locator('.kd-dialog').filter({ hasText: /Update Schematic/ }).last();
const usOk = await us.waitFor({ timeout: 45000 }).then(() => true, () => false);
if (!usOk) { await shot('fail-update-schematic'); console.log('doc now:', await page.evaluate(() => window.CollabEditor.kdoc && window.CollabEditor.kdoc.type), await page.evaluate(() => document.body.innerText.match(/[^\n]*schematic[^\n]*/gi)?.slice(0, 5))); }
check('Update Schematic from PCB opens with the swaps', usOk);
if (usOk) { await page.waitForTimeout(800); await shot('04-update-schematic-from-pcb'); const txt = await us.textContent(); check('it lists the pin changes for the schematic', /J1/.test(txt || ''), (txt || '').slice(0, 200)); await us.locator('.kd-foot .btn.primary').last().click().catch(() => {}); await page.waitForTimeout(1500); await shot('04b-schematic-updated');
  const schNets = await page.evaluate(() => JSON.stringify([...window.CollabEditor.kdoc.items.values()].filter((i) => /label/.test(i.kind)).map((i) => i.node[1]).slice(0, 12)));
  console.log('schematic labels:', schNets);
  await page.locator('.kd-dialog .kd-foot .btn').last().click().catch(() => {}); }
await page.evaluate((id) => window.CollabApp.dispatch({ type: 'openDoc', docId: id }), doc.docId);
await page.waitForFunction(() => window.CollabEditor.kdoc && window.CollabEditor.kdoc.type === 'pcb' && window.CollabEditor.kdoc.items.size > 3, null, { timeout: 60000 });
await page.waitForTimeout(1000);
await page.keyboard.press('Escape').catch(() => {});
await page.waitForTimeout(400);

// ---------------------------------------------------------------- rigid-flex
await menu('place', 'Rigid-Flex', 'Rigid-Flex Setup');
const rf = dialog('Rigid-Flex Setup'); await rf.waitFor({ timeout: 20000 });
await rf.locator('[data-k="presets"]').click();
await page.waitForTimeout(300);
await shot('05-rigid-flex-setup');
await rf.locator('.kd-foot .btn.primary').click();
await page.waitForTimeout(800);
const stackups = await page.evaluate(() => { const s = window.PcbTools.rigidFlex.rigidFlexSettings(window.CollabEditor.proSettings); return s.stackups.map((t) => t.name); });
check('the flex stackup is saved in the project file', stackups.length > 0, JSON.stringify(stackups));
// draw a flex region across the middle of the board, then a bend inside it, with the mouse
const drawArea = async (kind, label, pts, fill) => {
  await menu('place', 'Rigid-Flex', label);
  const sub = page.locator('[data-k="subdialog"]').last(); await sub.waitFor({ timeout: 10000 });
  if (fill) await fill(sub);
  await shot(kind === 'flex' ? '06-draw-flex-region' : '07-draw-bend');
  await sub.locator('.btn.primary').first().click();
  await page.waitForTimeout(300);
  for (let i = 0; i < pts.length; i++) { const [x, y] = await screenOf(pts[i]); await page.mouse.click(x, y); await page.waitForTimeout(120); }
  const [x0, y0] = await screenOf(pts[0]); await page.mouse.dblclick(x0, y0);
  await page.waitForTimeout(600); await page.keyboard.press('Escape'); await page.waitForTimeout(200);
};
await drawArea('flex', 'Draw Flex Region', [[122, 100], [138, 100], [138, 125], [122, 125]]);
await drawArea('bend', 'Draw Bend Area', [[127, 100], [133, 100], [133, 125], [127, 125]], async (sub) => {
  const r = sub.locator('input').first(); await r.fill('0.3');      // too tight for the stackup: the check must say so
});
const areas = await page.evaluate(() => window.PcbTools.rigidFlex.flexAreas(window.CollabEditor.kdoc).map((a) => [a.kind, a.name]));
check('the flex region and the bend are on the board', areas.some((a) => a[0] === 'flex') && areas.some((a) => a[0] === 'bend'), JSON.stringify(areas));
await page.waitForTimeout(400); await shot('08-rigid-flex-areas');
const markers = await page.evaluate(() => { const P = window.PcbTools, E = window.CollabEditor; return P.drc(E.kdoc, P.designSettings(E.proSettings || null), { unconnected: false }).map((m) => m.code); });
check('the rules check finds the bend radius too small', markers.includes('bend_radius_too_small'), markers.filter((c) => /flex|bend/.test(c)).join(', '));
await menu('inspect', 'Design Rules Checker');
const drc = dialog('DRC'); const drcOpen = await drc.waitFor({ timeout: 15000 }).then(() => true, () => false);
if (drcOpen) { await drc.locator('button', { hasText: /Run DRC/ }).first().click().catch(() => {}); await page.waitForTimeout(4000); await shot('09-drc-rigid-flex'); await page.locator('.kd-modeless .kd-foot button', { hasText: 'Close' }).last().click().catch(() => {}); await page.waitForTimeout(300); await page.evaluate(() => document.querySelectorAll('.kd-overlay.kd-modeless').forEach((e) => e.remove())); }
await menu('place', 'Rigid-Flex', 'Rigid-Flex Setup'); await dialog('Rigid-Flex Setup').waitFor({ timeout: 10000 }); await page.waitForTimeout(400); await shot('10-rigid-flex-setup-areas');
await dialog('Rigid-Flex Setup').locator('.kd-foot .btn:not(.primary)').last().click();
await page.waitForTimeout(300);
// the fabrication package carries the flex files
await page.evaluate(() => window.CollabApp.dispatch({ type: 'action', id: 'fabPackage' }));   // the fabricator package (File ▸ Fabrication Package)
await page.waitForSelector('.kd-dialog'); await page.waitForFunction(() => document.querySelectorAll('.fab-files .it').length > 0 && !document.querySelector('.fab-view .spinner'), null, { timeout: 120000 }).catch(() => {});
await page.waitForTimeout(500);
const fabFiles = await page.evaluate(() => [...document.querySelectorAll('.fab-files .it')].map((e) => e.dataset.file || e.textContent));
await page.evaluate(() => { const it = [...document.querySelectorAll('.fab-files .it')].find((e) => /RigidFlex\.gbr/.test(e.dataset.file || '')); if (it) { it.scrollIntoView(); it.click(); } });
await page.waitForTimeout(1200); await shot('10b-fab-outputs-rigid-flex');
await page.click('.kd-foot .btn:not(.primary)'); await page.waitForTimeout(300);
check('the fabrication package has the rigid-flex Gerber, notes and IPC-2581C', ['-RigidFlex.gbr', '-RigidFlex.txt', '-IPC2581.xml'].every((s) => fabFiles.some((f) => f.endsWith(s))), fabFiles.join(', ').slice(0, 400));

// ---------------------------------------------------------------- MCAD exchange (IDX)
await menu('file', 'Export', 'MCAD Exchange');
const mx = dialog('MCAD Exchange'); await mx.waitFor({ timeout: 15000 });
await page.waitForTimeout(300); await shot('11-mcad-exchange-empty');
const [base] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), mx.locator('button', { hasText: 'Send Baseline' }).click()]);
const baseXml = fs.readFileSync(await base.path(), 'utf8');
check('the baseline downloads as ECAD Baseline.idx', base.suggestedFilename() === 'ECAD Baseline.idx' && /EDMDProcessInstructionSendInformation/.test(baseXml), base.suggestedFilename());
if (SHOTS) fs.writeFileSync(path.join(SHOTS, 'ECAD Baseline.idx'), baseXml);
await page.waitForTimeout(800);
await mx.locator('.kd-foot .btn:not(.primary)').last().click(); await page.waitForTimeout(300);
// move C1 on the board, then look again: one change since the baseline, and Send Changes writes only that
await page.evaluate(() => { const E = window.CollabEditor, P = window.PcbTools; const it = [...E.kdoc.items.values()].find((i) => i.kind === 'footprint' && i.ref === 'C1'); E.api.commitChanges(P.moveChanges(E.kdoc, [it.id], 3, -2), 'Move C1'); });
await page.waitForTimeout(600);
await menu('file', 'Export', 'MCAD Exchange'); await mx.waitFor({ timeout: 15000 }); await page.waitForTimeout(400);
const diffRows = await mx.locator('[data-k="diff"] tbody tr').count(); check('the dialog lists the change since the baseline', diffRows === 1, String(diffRows));
await shot('12-mcad-exchange-changes');
const [chg] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), mx.locator('button', { hasText: 'Send Changes' }).click()]);
const chgXml = fs.readFileSync(await chg.path(), 'utf8');
const chgFile = X.readIdx(chgXml);
check('Send Changes writes an incremental proposal with only C1', chg.suggestedFilename() === 'ECAD Changes 1.idx' && chgFile.changes.length === 1 && chgFile.changes[0].item.name === 'C1', `${chg.suggestedFilename()} ${chgFile.changes.length}`);
if (SHOTS) fs.writeFileSync(path.join(SHOTS, 'ECAD Changes 1.idx'), chgXml);
await page.waitForTimeout(600);
await mx.locator('.kd-foot .btn:not(.primary)').last().click(); await page.waitForTimeout(300);
// the MCAD side accepts it, and proposes its own: J2 turned and moved, a mounting hole, a wider board
const mcadBase = X.readIdx(baseXml).items;
const accept = X.writeIdx({ kind: 'response', items: [], system: 'MCAD test', changes: chgFile.changes.map((c) => ({ id: c.id, refs: c.refs, accepted: true })) });
const respPath = path.join(DIR, 'MCAD Response 1.idx'); fs.writeFileSync(respPath, accept.replace('<foundation:Body xsi:type="foundation:EDMDDataSetBody">', chgXml.split('<foundation:Body xsi:type="foundation:EDMDDataSetBody">')[1].split('</foundation:Body>')[0].replace(/^/, '<foundation:Body xsi:type="foundation:EDMDDataSetBody">')));
const importFile = async (file) => { const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 15000 }), menu('file', 'Import', 'IDX from MCAD')]); await chooser.setFiles(file); };
await importFile(respPath);
const ansBox = page.locator('[data-k="messagebox"]'); await ansBox.waitFor({ timeout: 15000 });
check('the MCAD answer is read as the response to our proposal', /Accepted: C1/.test(await ansBox.textContent() || ''), await ansBox.textContent());
await shot('13-mcad-response');
await ansBox.locator('button').last().click();
const j2 = mcadBase.find((i) => i.name === 'J2'), board = mcadBase.find((i) => i.kind === 'board');
const prop = X.writeIdx({ kind: 'changes', items: [], system: 'SolidWorks', creator: 'Bob (mechanical)', changes: [
  { item: { ...j2, x: j2.x - 2, rot: 90 }, was: j2, comment: 'Line up with the enclosure slot' },
  { item: { key: 'MCAD_BOSS_1', kind: 'hole', name: 'M2.5 boss', x: 104, y: 121, d: 2.7, plated: false }, comment: 'Screw boss' },
  { item: { ...board, poly: [[100, 100], [162, 100], [162, 125], [100, 125]] }, was: board, comment: 'Two more mm for the snap fit' }] });
const propPath = path.join(DIR, 'MCAD Changes 1.idx'); fs.writeFileSync(propPath, prop);
if (SHOTS) fs.writeFileSync(path.join(SHOTS, 'MCAD Changes 1.idx'), prop);
await importFile(propPath);
const pd = page.locator('[data-k="idxProposals"]'); await pd.waitFor({ timeout: 15000 });
const pRows = await pd.locator('[data-k="proposals"] tbody tr').count(); check('the MCAD proposal lists its three changes', pRows === 3, String(pRows));
await pd.locator('[data-k="proposals"] tbody tr').first().click(); await page.waitForTimeout(500);
await shot('14-mcad-proposal');
// reject the board outline change, take the rest
await pd.locator('[data-k="proposals"] tbody tr').filter({ hasText: 'Board outline' }).locator('input[type="checkbox"]').uncheck();
await pd.locator('[data-k="proposals"] tbody tr').filter({ hasText: 'Board outline' }).locator('input[type="text"]').fill('The USB-C must stay on the edge');
const [resp] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), pd.locator('.btn.primary').first().click()]);
const respXml = fs.readFileSync(await resp.path(), 'utf8');
if (SHOTS) fs.writeFileSync(path.join(SHOTS, resp.suggestedFilename()), respXml);
check('our answer accepts two and rejects one, with the reason', /ECAD Response \d+\.idx/.test(resp.suggestedFilename()) && (respXml.match(/<computational:Accepted>true/g) || []).length === 2 && /<computational:Accepted>false<\/computational:Accepted><foundation:Description>The USB-C must stay on the edge/.test(respXml), resp.suggestedFilename());
await page.waitForTimeout(800);
const j2now = await fp('J2');
check('J2 moved and turned as proposed', Math.abs(j2now.at[0] - (j2.x - 2)) < 1e-3 && Math.abs((j2now.at[2] || 0) - 90) < 1e-3, JSON.stringify(j2now.at));
const holes = await page.evaluate(() => [...window.CollabEditor.kdoc.items.values()].filter((i) => i.kind === 'footprint' && /MountingHole_MCAD/.test(String(i.node[1]))).length);
check('the screw boss is a mounting hole on the board', holes === 1, String(holes));
await shot('15-board-after-mcad');
await menu('file', 'Export', 'MCAD Exchange'); await mx.waitFor({ timeout: 15000 }); await page.waitForTimeout(400);
const left = await mx.locator('[data-k="summary"]').textContent();
check('after the exchange, both sides agree on what was taken', /Nothing has changed mechanically/.test(left || ''), left);
await shot('16-mcad-exchange-agreed');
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
