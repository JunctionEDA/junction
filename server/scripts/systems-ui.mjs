// Browser test of the System Editor and the Harness Editor: one person, two boards (a main board and a sensor board
// with mating headers).  The system is opened, both boards added from Place > Add Board, the headers connected with
// Connect Boards (mated: the sensor board stacks over the main board), the checks and the system nets read, the 3D
// view orbited; a harness is made from the system, a connector that plugs into the main board added, a second one
// added and wired pin to pin, and the cut list and BOM read.  Screenshots of every step go to SHOTS.
//
// Needs a local server with KC_DEV_LOGIN=1 on a throwaway database:
//   E2E_PG_URL=… E2E_JWT_SECRET=… [SHOTS=/some/dir] [THEME=dark] node systems-ui.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import pg from 'pg';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL, SHOTS = process.env.SHOTS || '';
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
const aliceId = (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [-9501, 'sys-alice', 'Alice'])).rows[0].id;
await db.query('DELETE FROM projects WHERE owner_id = $1', [aliceId]);
const alice = mintJwt(aliceId, 'sys-alice');

// ---- two boards with mating 1x04 headers (J1 on each), and a 1x04 for a cable on the main board (J2)
const HEAD = '(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6)) (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user) (25 "Edge.Cuts" user) (49 "F.Fab" user) (31 "F.CrtYd" user)) (setup (pad_to_mask_clearance 0)) ';
const edge = (x0, y0, x1, y1) => `(gr_rect (start ${x0} ${y0}) (end ${x1} ${y1}) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "edge"))`;
const header = (ref, x, y, nets) => `(footprint "Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical" (layer "F.Cu") (uuid "fp-${ref}") (at ${x} ${y}) (property "Reference" "${ref}" (at 0 -3) (layer "F.SilkS") (uuid "r-${ref}")) (property "Value" "Conn_01x04" (at 0 11) (layer "F.SilkS") (uuid "v-${ref}") (hide yes)) (fp_rect (start -1.27 -1.27) (end 1.27 8.89) (stroke (width 0.1) (type default)) (fill no) (layer "F.Fab") (uuid "fab-${ref}"))`
  + nets.map((n, i) => ` (pad "${i + 1}" thru_hole ${i ? 'oval' : 'rect'} (at 0 ${i * 2.54}) (size 1.7 1.7) (drill 1) (layers "*.Cu" "*.Mask") (net "${n}") (uuid "p-${ref}-${i}"))`).join('') + ')';
const mainPcb = HEAD + edge(100, 100, 150, 130) + header('J1', 110, 108, ['+3V3', 'GND', 'SDA', 'SCL']) + header('J2', 142, 108, ['+5V', 'GND', 'TX', 'RX']) + ')\n';
const sensorPcb = HEAD + edge(100, 100, 125, 120) + header('J1', 108, 104, ['+3V3', 'GND', 'SDA', 'SCL']) + ')\n';
const zip = makeZip([['main.kicad_pcb', mainPcb], ['sensor.kicad_pcb', sensorPcb], ['main.kicad_pro', '{}']]);
const form = new FormData(); form.append('archive', new Blob([zip], { type: 'application/zip' }), 'project.zip'); form.append('name', 'system-demo');
const created = await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${alice}` }, body: form });
const project = await created.json();
check('the two boards uploaded', created.status === 200 && project.docs?.filter((d) => d.docType === 'kicad_pcb').length === 2, JSON.stringify(project).slice(0, 300));
const auth = { Authorization: `Bearer ${alice}` };
async function newDoc(p, docType, text) {
  const r = await (await fetch(`${BASE}/api/projects/${project.projectId}/docs`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ path: p, docType }) })).json();
  await fetch(`${BASE}/api/docs/${r.docId}/snapshots?seq=0`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/octet-stream' }, body: text });
  return r;
}
const sys = await newDoc('Stack.jsys', 'system', '{"junction":"system","version":1,"items":[\n{"id":"system","type":"system","units":"mm"}\n]}\n');
check('a system document is made', !!sys.docId, JSON.stringify(sys));

const browser = await chromium.launch(); const errors = [];
const ctx = await browser.newContext({ viewport: { width: 1600, height: 960 }, deviceScaleFactor: 1, colorScheme: process.env.THEME === 'dark' ? 'dark' : 'light', acceptDownloads: true });
const a = await ctx.newPage();
a.on('pageerror', (e) => errors.push(String(e)));
a.on('console', (m) => { if (m.type() === 'error' && !/favicon|fonts\.g|ERR_|40[0-9]|status of 4/.test(m.text())) errors.push(m.text()); });
const shot = async (name) => { if (SHOTS) await a.screenshot({ path: path.join(SHOTS, name + '.png') }); };
await a.goto(`${BASE}/auth/dev?jwt=${alice}&next=${encodeURIComponent(`/p/${project.projectId}/edit?doc=${sys.docId}`)}`);
await a.waitForFunction(() => window.JunctionSystem && window.JunctionSystem.doc && window.JunctionSystem.canEdit, null, { timeout: 60000 });
await a.waitForTimeout(1200);
check('the System Editor opens, live and editable', await a.locator('.sy-root .se-menubar .se-mb').count() >= 5);
await shot('01-empty-system');

async function menu(title, label) {
  await a.click(`.sy-root .se-mb[data-menu="${title}"]`);
  await a.locator(`text="${label}"`).last().click();
}
async function addBoard(file) {
  await menu('Place', 'Add Board...');
  await a.waitForSelector('.kd-dialog');
  await a.evaluate((f) => { const s = document.querySelector('.kd-dialog select, .kd-dialog k-select'); const o = Array.from(s.options || []).find((x) => x.text === f); if (o) { s.value = o.value; s.dispatchEvent(new Event('change')); } }, file);
  await shot('02-add-board-' + file.replace(/\..*/, ''));
  await a.click('.kd-foot .btn.primary');
  await a.waitForTimeout(800);
}
await addBoard('main.kicad_pcb'); await addBoard('sensor.kicad_pcb');
await a.waitForFunction(() => window.JunctionSystem.boards.size === 2 && Array.from(window.JunctionSystem.boards.values()).every(Boolean), null, { timeout: 30000 });
await a.waitForTimeout(600);
const nBoards = await a.evaluate(() => Array.from(window.JunctionSystem.doc.items.values()).filter((i) => i.type === 'board').length);
check('both boards are in the system', nBoards === 2, String(nBoards));
await shot('03-two-boards');

await menu('Place', 'Connect Boards...');
await a.waitForSelector('.kd-dialog');
await shot('04-connect-dialog');
await a.click('.kd-foot .btn.primary');
await a.waitForTimeout(1000);
const rep = await a.evaluate(() => { const r = window.JunctionSystem.report; return { errors: r.errors, warnings: r.warnings, links: r.links.map((l) => ({ offset: l.offset, facing: l.facing, gap: l.gap })), nets: r.nets.filter((n) => n.boards > 1).map((n) => n.name) }; });
check('the headers are connected and mated', rep.links.length === 1 && rep.links[0].offset < 0.5 && rep.links[0].facing, JSON.stringify(rep));
check('no errors once mated, the four nets cross the boards', rep.errors === 0 && ['GND', 'SDA', 'SCL'].every((n) => rep.nets.includes(n)), JSON.stringify(rep));
await a.locator('.sy-root .se-row', { hasText: 'J1' }).first().click().catch(() => {});
await a.waitForTimeout(300);
await shot('05-mated-link');
await a.locator('.sy-root .sy-bottom .se-tab', { hasText: 'System Nets' }).click();
await a.waitForTimeout(300);
await shot('06-system-nets');

// a reversed mapping is told
await a.evaluate(() => { const l = Array.from(window.JunctionSystem.doc.items.values()).find((i) => i.type === 'link'); window.JunctionSystem.select(l.id); });
await a.waitForTimeout(300);
await a.evaluate(() => { const s = document.querySelector('.sy-root .se-props select, .sy-root .se-props k-select'); s.value = 'reverse'; s.dispatchEvent(new Event('change')); });
await a.waitForTimeout(800);
await a.locator('.sy-root .sy-bottom .se-tab', { hasText: 'Messages' }).click();
await a.waitForTimeout(300);
const mism = await a.evaluate(() => window.JunctionSystem.report.messages.filter((m) => m.code === 'net_mismatch' || m.code === 'power_short').length);
check('a reversed pin mapping shows net mismatches', mism > 0, String(mism));
await shot('07-reversed');
await a.keyboard.press('Control+z'); await a.waitForTimeout(800);
const back = await a.evaluate(() => window.JunctionSystem.report.errors);
check('undo takes the mapping back', back === 0, String(back));

// 3D
await a.locator('.sy-root .se-tabs .se-tab', { hasText: '3D' }).first().click();
await a.waitForTimeout(500);
const box = await a.locator('.sy-root .se-canvas canvas').boundingBox();
await a.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await a.mouse.down(); await a.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2 + 30, { steps: 6 }); await a.mouse.up();
await a.waitForTimeout(300);
await shot('08-3d');

// ---- a harness from the system
await menu('Place', 'Add Harness...');
await a.waitForSelector('.kd-dialog');
await a.click('.kd-foot .btn.primary');
await a.waitForFunction(() => Array.from(window.JunctionSystem.doc.items.values()).some((i) => i.type === 'harness_ref' || (i.type !== 'board' && i.type !== 'link' && i.docId && /jhar/.test(i.path || ''))), null, { timeout: 20000 }).catch(() => {});
await a.waitForTimeout(800);
const har = await a.evaluate(() => { const h = Array.from(window.JunctionSystem.doc.items.values()).find((i) => /\.jhar$/i.test(i.path || '')); return h ? h.docId : null; });
check('Add Harness makes a harness beside the system', !!har, String(har));
await shot('09-harness-added');
if (har) {
  await a.goto(`${BASE}/p/${project.projectId}/edit?doc=${har}`);
  await a.waitForFunction(() => window.JunctionHarness && window.JunctionHarness.doc && window.JunctionHarness.canEdit, null, { timeout: 60000 });
  await a.waitForTimeout(800);
  await shot('10-empty-harness');
  // X1 plugs into main J2
  await menu('Place', 'Add Connector...');
  await a.waitForSelector('.kd-dialog');
  const ins = a.locator('.kd-dialog input[type=text], .kd-dialog input:not([type])');
  await a.evaluate(() => { const s = document.querySelector('.kd-dialog select, .kd-dialog k-select'); const o = Array.from(s.options || []).find((x) => x.text === 'main'); s.value = o.value; s.dispatchEvent(new Event('change')); });
  await ins.nth(1).fill('J2');
  await ins.nth(3).fill('22-01-3047'); await ins.nth(4).fill('08-50-0114');
  await shot('11-add-connector');
  await a.click('.kd-foot .btn.primary');
  await a.waitForTimeout(800);
  await menu('Place', 'Add Connector...');
  await a.waitForSelector('.kd-dialog');
  await ins.nth(2).fill('4'); await ins.nth(3).fill('22-01-3047'); await ins.nth(4).fill('08-50-0114');
  await a.click('.kd-foot .btn.primary');
  await a.waitForTimeout(800);
  await menu('Place', 'Wire Connectors Pin to Pin...');
  await a.waitForSelector('.kd-dialog');
  await a.locator('.kd-dialog input').nth(1).fill('300');
  await a.click('.kd-foot .btn.primary');
  await a.waitForTimeout(1000);
  const hw = await a.evaluate(() => { const d = window.JunctionHarness.doc; const all = Array.from(d.items.values()); return { conns: all.filter((i) => i.type === 'connector').length, wires: all.filter((i) => i.type === 'wire').map((w) => w.signal || ''), errors: window.JunctionHarness.msgs.filter((m) => m.severity === 'error').map((m) => m.text) }; });
  check('two connectors and four wires, signals from the board', hw.conns === 2 && hw.wires.length === 4 && hw.wires.includes('TX'), JSON.stringify(hw));
  await a.keyboard.press('Home'); await a.waitForTimeout(400);
  await shot('12-wiring-diagram');
  await a.locator('.sy-root .sy-bottom .se-tab', { hasText: 'Cut List' }).click(); await a.waitForTimeout(300);
  check('the cut list adds the strip allowance', (await a.locator('.sy-root .sy-msgs td', { hasText: '310' }).count()) >= 4);
  await shot('13-cut-list');
  await a.locator('.sy-root .sy-bottom .se-tab', { hasText: 'BOM' }).click(); await a.waitForTimeout(300);
  await shot('14-bom');
  await a.locator('.sy-root .se-tabs .se-tab', { hasText: 'Sheet 1' }).click(); await a.waitForTimeout(600);
  await shot('15-drawing-sheet');
  await a.locator('.sy-root .se-tabs .se-tab', { hasText: 'Sheet 2' }).click(); await a.waitForTimeout(600);
  await shot('16-layout-sheet');
  const [dl] = await Promise.all([a.waitForEvent('download', { timeout: 15000 }).catch(() => null), menu('File', 'Export Harness Drawing (PDF)...')]);
  check('Export Harness Drawing downloads a PDF', !!dl && /\.pdf$/.test(dl.suggestedFilename()), dl ? dl.suggestedFilename() : 'no download');
}
check('no page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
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
