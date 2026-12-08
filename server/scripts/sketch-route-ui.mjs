// Sketch Route, Route Bus and Sketch Placement in two real browsers.  Alice selects the two connectors of a small
// board and draws a line with Route > Route Bus: the eight tracks follow it side by side and fan out to the pads;
// Bob sees them arrive.  Undo takes the run back for both.  Then Place > Sketch Placement spreads the footprints
// along a line Alice drags.
//
//   E2E_PG_URL=… E2E_JWT_SECRET=… [E2E_BASE=http://127.0.0.1:8099] [SHOTS=/some/dir] node sketch-route-ui.mjs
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
const K = globalThis.KiCadCanvas;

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
const aliceId = await mkUser(-9311, 'sketch-alice', 'Alice'), bobId = await mkUser(-9312, 'sketch-bob', 'Bob');
await db.query('DELETE FROM projects WHERE owner_id = $1', [aliceId]);
const alice = mintJwt(aliceId, 'sketch-alice'), bob = mintJwt(bobId, 'sketch-bob');

// ---------------------------------------------------------------- the board: an 8 pin chip side and an 8 pin header
let n = 0; const u = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
function fp(ref, x, y, pads) {
  let s = `(footprint "T:${ref}" (layer "F.Cu") (uuid "${u()}") (at ${x} ${y})
    (property "Reference" "${ref}" (at 0 -3 0) (layer "F.SilkS") (uuid "${u()}") (effects (font (size 1 1) (thickness 0.15))))
    (property "Value" "V" (at 0 3 0) (layer "F.Fab") (uuid "${u()}") (effects (font (size 1 1) (thickness 0.15))))\n`;
  for (const [num, px, py, w, h, net, tht] of pads) s += `    (pad "${num}" ${tht ? 'thru_hole circle' : 'smd rect'} (at ${px} ${py}) (size ${w} ${h})${tht ? ' (drill 0.8)' : ''} (layers ${tht ? '"*.Cu" "*.Mask"' : '"F.Cu" "F.Mask" "F.Paste"'}) (net "${net}") (uuid "${u()}"))\n`;
  return s + '  )\n';
}
const N = 8;
const boardText = `(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "9.0")
  (general (thickness 1.6)) (paper "A4")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (1 "F.Mask" user) (3 "B.Mask" user) (5 "F.SilkS" user) (13 "F.Paste" user) (35 "F.Fab" user))
  (setup (pad_to_mask_clearance 0))
  ${fp('U1', 100, 110, Array.from({ length: N }, (_, i) => [i + 1, 0, i * 0.5, 1.0, 0.3, `A${i}`, false]))}
  ${fp('J1', 140, 140, Array.from({ length: N }, (_, i) => [i + 1, i * 2.54, 0, 1.7, 1.7, `A${N - 1 - i}`, true]))}
  (gr_rect (start 90 90) (end 170 150) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "${u()}"))
)\n`;
const zip = makeZip([['board.kicad_pcb', boardText], ['board.kicad_pro', '{}']]);
const form = new FormData(); form.append('archive', new Blob([zip], { type: 'application/zip' }), 'project.zip'); form.append('name', 'sketch-route-demo');
const created = await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${alice}` }, body: form });
const project = await created.json();
const doc = project.docs?.find((d) => d.docType === 'kicad_pcb');
check('board uploaded', created.status === 200 && !!doc, JSON.stringify(project).slice(0, 200));
const link = await (await fetch(`${BASE}/api/projects/${project.projectId}/links`, { method: 'POST', headers: { Authorization: `Bearer ${alice}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'editor' }) })).json();
await fetch(`${BASE}/api/join/${link.token}`, { method: 'POST', headers: { Authorization: `Bearer ${bob}` } });

// ---------------------------------------------------------------- two browsers
const browser = await chromium.launch(); const errors = [];
async function open(jwt, colorScheme) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|fonts\.g|ERR_|40[0-9]|status of 4/.test(m.text())) errors.push(m.text()); });
  await page.goto(`${BASE}/auth/dev?jwt=${jwt}&next=${encodeURIComponent(`/p/${project.projectId}/edit?doc=${doc.docId}`)}`);
  await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.kdoc.items.size >= 3 && window.CollabEditor.ws && window.CollabEditor.ws.readyState === 1, null, { timeout: 60000 }).catch(async (e) => { console.log('open failed:', await page.evaluate(() => JSON.stringify({ url: location.href, ed: !!window.CollabEditor, items: window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.kdoc.items.size, ws: window.CollabEditor && window.CollabEditor.ws && window.CollabEditor.ws.readyState, text: document.body.innerText.slice(0, 300) })), errors.slice(0, 5)); throw e; });
  await page.waitForTimeout(800);
  return page;
}
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };
const segments = (page) => page.evaluate(() => { let k = 0; for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'segment') k++; return k; });
const open0 = (page) => page.evaluate(() => window.PcbTools.ratsnest(window.CollabEditor.kdoc).length);
const at = (page, x, y) => page.evaluate(([x, y]) => window.CollabEditor.api.clientOfMm(x, y), [x, y]);
const engineReady = (page) => page.waitForFunction(() => window.CollabEditor.engine && window.CollabEditor.engine.hasAnalysis && window.CollabEditor.engine.hasAnalysis('sketch_route'), null, { timeout: 120000 });
const pick = async (page, menu, text) => { await page.click(`#kmenus [data-menu="${menu}"] > button`); await page.locator(`#kmenus [data-menu="${menu}"] .dd >> text=${text}`).first().click(); };

const a = await open(alice, 'light'), b = await open(bob, 'dark');
check('the board starts with eight open connections', await open0(a) === 8 && await segments(a) === 0);
await engineReady(a);
check('the board engine lists the sketch planner', true);

// ---- Route > Route Bus
await a.click('#kmenus [data-menu="route"] > button');
check('Route menu offers Sketch Route and Route Bus', await a.locator('#kmenus [data-menu="route"] .dd >> text=Sketch Route').count() === 1 && await a.locator('#kmenus [data-menu="route"] .dd >> text=Route Bus').count() === 1);
await shot(a, '01-route-menu');
await a.keyboard.press('Escape');
const mid = await at(a, 130, 120); await a.mouse.click(mid[0], mid[1]); await a.keyboard.press('Control+a'); await a.waitForTimeout(300);
await pick(a, 'route', 'Route Bus');
const path1 = [[101, 111.7], [120, 111.7], [148, 128], [148, 139]];
for (let i = 0; i < path1.length; i++) { const p = await at(a, path1[i][0], path1[i][1]); await a.mouse.move(p[0], p[1], { steps: 6 }); if (i < path1.length - 1) await a.mouse.click(p[0], p[1]); if (i === path1.length - 2) { const q = await at(a, 148, 134); await a.mouse.move(q[0], q[1], { steps: 6 }); await a.waitForTimeout(600); await shot(a, '02-drawing-the-line'); } }
{ const p = await at(a, 148, 139); await a.mouse.dblclick(p[0], p[1]); }
await a.waitForFunction(() => { let k = 0; for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'segment') k++; return k >= 16 && window.PcbTools.ratsnest(window.CollabEditor.kdoc).length === 0; }, null, { timeout: 60000 }).catch(() => {});
await a.waitForTimeout(800);
const s1 = await segments(a);
check('the bus is routed: all eight connections closed', await open0(a) === 0 && s1 >= 16, `segments ${s1}, open ${await open0(a)}`);
const drc = await a.evaluate(() => window.PcbTools.drc(window.CollabEditor.kdoc, null, { unconnected: false }).filter((m) => /clearance|short|crossing/.test(m.code)).length);
check('no clearance error, short or crossing', drc === 0, String(drc));
const mv = await at(a, 160, 100); await a.mouse.move(mv[0], mv[1]); await shot(a, '03-bus-routed');
await b.waitForFunction((n) => { let k = 0; for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'segment') k++; return k === n; }, s1, { timeout: 30000 }).catch(() => {});
check('Bob sees the same tracks', await segments(b) === s1 && await open0(b) === 0, String(await segments(b)));
await shot(b, '04-bob-sees-the-bus');

// ---- one undo step
await a.keyboard.press('Control+z');
await a.waitForFunction(() => { for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'segment') return false; return true; }, null, { timeout: 15000 }).catch(() => {});
await b.waitForFunction(() => { for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'segment') return false; return true; }, null, { timeout: 15000 }).catch(() => {});
check('one undo takes the whole run back, for Bob too', await segments(a) === 0 && await segments(b) === 0, `${await segments(a)} / ${await segments(b)}`);

// ---- Sketch Route with nothing selected: the connections at the ends of a dragged line
await a.keyboard.press('Escape'); { const p = await at(a, 160, 95); await a.mouse.click(p[0], p[1]); }
await pick(a, 'route', 'Sketch Route');
{ const p0 = await at(a, 100.3, 111.7), p1 = await at(a, 125, 113), p2 = await at(a, 147.5, 130), p3 = await at(a, 148.5, 139.6);
  await a.mouse.move(p0[0], p0[1]); await a.mouse.down(); await a.mouse.move(p1[0], p1[1], { steps: 12 }); await a.mouse.move(p2[0], p2[1], { steps: 12 }); await a.mouse.move(p3[0], p3[1], { steps: 8 }); await a.mouse.up(); }
await a.waitForFunction(() => { let k = 0; for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'segment') k++; return k >= 2; }, null, { timeout: 60000 }).catch(() => {});
await a.waitForTimeout(800);
check('a freehand line routes the connections at its ends', await open0(a) < 8 && await segments(a) >= 2, `open ${await open0(a)}`);
await shot(a, '05-sketch-route-freehand');
await a.keyboard.press('Control+z'); await a.waitForTimeout(800);

// ---- Place > Sketch Placement
{ const p = await at(a, 130, 120); await a.mouse.click(p[0], p[1]); } await a.keyboard.press('Control+a'); await a.waitForTimeout(300);
await pick(a, 'place', 'Sketch Placement');
await a.waitForSelector('.kd-dialog'); await shot(a, '06-sketch-placement-dialog');
await a.click('.kd-foot .btn.primary');
{ const p0 = await at(a, 110, 100), p1 = await at(a, 160, 102);
  await a.mouse.move(p0[0], p0[1]); await a.mouse.down(); await a.mouse.move(p1[0], p1[1], { steps: 20 }); await a.mouse.up(); }
const placed = async (page) => page.evaluate(() => { const o = {}; for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'footprint') { const at = window.KiCadCanvas.kid(it.node, 'at'); o[String(window.KiCadCanvas.kids(it.node, 'property')[0][2])] = [at[1], at[2]]; } return o; });
await a.waitForFunction(() => { for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'footprint') { const at = window.KiCadCanvas.kid(it.node, 'at'); if (Math.abs(at[2] - 110) < 0.01 && Math.abs(at[1] - 100) < 0.01) return false; } return true; }, null, { timeout: 30000 }).catch(() => {});
await a.waitForTimeout(800);
const pa = await placed(a);
check('the footprints moved onto the line', Math.abs(pa.U1[1] - 100) < 4 && Math.abs(pa.J1[1] - 101) < 4, JSON.stringify(pa));
await b.waitForTimeout(1200);
check('Bob sees them there', JSON.stringify(await placed(b)) === JSON.stringify(pa));
await shot(a, '07-sketch-placement');

check('no errors in either browser', errors.length === 0, errors.slice(0, 3).join(' | '));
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
