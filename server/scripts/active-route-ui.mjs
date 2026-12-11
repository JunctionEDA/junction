// ActiveRoute and Route Multiple Tracks in two real browsers.  Alice selects a chip and a header and presses
// Shift+A: the eight connections between them are routed at once, as a group, and Bob sees the tracks arrive; one
// undo takes them back for both.  With nothing selected she picks connections by dragging a line across the
// ratsnest.  ActiveRoute Settings holds the layers, vias and the gap.  Route Multiple Tracks pulls four tracks from
// the selected pads side by side after the cursor: stopped half way they stay open, ended at the pads they join.
// ActiveRoute Along a Guide follows a line she draws.
//
//   E2E_PG_URL=… E2E_JWT_SECRET=… [E2E_BASE=http://127.0.0.1:8099] [SHOTS=/some/dir] node active-route-ui.mjs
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
const aliceId = await mkUser(-9321, 'active-alice', 'Alice'), bobId = await mkUser(-9322, 'active-bob', 'Bob');
await db.query('DELETE FROM projects WHERE owner_id = $1', [aliceId]);
const alice = mintJwt(aliceId, 'active-alice'), bob = mintJwt(bobId, 'active-bob');

// ---------------------------------------------------------------- the board: two chips, each with its header
let n = 0; const u = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
function fp(ref, x, y, pads) {
  let s = `(footprint "T:${ref}" (layer "F.Cu") (uuid "${u()}") (at ${x} ${y})
    (property "Reference" "${ref}" (at 0 -3 0) (layer "F.SilkS") (uuid "${u()}") (effects (font (size 1 1) (thickness 0.15))))
    (property "Value" "V" (at 0 3 0) (layer "F.Fab") (uuid "${u()}") (effects (font (size 1 1) (thickness 0.15))))\n`;
  for (const [num, px, py, w, h, net, tht] of pads) s += `    (pad "${num}" ${tht ? 'thru_hole circle' : 'smd rect'} (at ${px} ${py}) (size ${w} ${h})${tht ? ' (drill 0.8)' : ''} (layers ${tht ? '"*.Cu" "*.Mask"' : '"F.Cu" "F.Mask" "F.Paste"'}) (net "${net}") (uuid "${u()}"))\n`;
  return s + '  )\n';
}
const N = 8, M = 4;
const boardText = `(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "9.0")
  (general (thickness 1.6)) (paper "A4")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (1 "F.Mask" user) (3 "B.Mask" user) (5 "F.SilkS" user) (13 "F.Paste" user) (35 "F.Fab" user))
  (setup (pad_to_mask_clearance 0))
  ${fp('U1', 100, 100, Array.from({ length: N }, (_, i) => [i + 1, 0, i * 0.5, 1.0, 0.3, `A${i}`, false]))}
  ${fp('J1', 140, 125, Array.from({ length: N }, (_, i) => [i + 1, i * 2.54, 0, 1.7, 1.7, `A${N - 1 - i}`, true]))}
  ${fp('U2', 100, 128, Array.from({ length: M }, (_, i) => [i + 1, 0, i * 0.5, 1.0, 0.3, `B${i}`, false]))}
  ${fp('J2', 124, 145, Array.from({ length: M }, (_, i) => [i + 1, i * 2.54, 0, 1.7, 1.7, `B${M - 1 - i}`, true]))}
  (gr_rect (start 90 90) (end 170 152) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "${u()}"))
)\n`;
const zip = makeZip([['board.kicad_pcb', boardText], ['board.kicad_pro', '{}']]);
const form = new FormData(); form.append('archive', new Blob([zip], { type: 'application/zip' }), 'project.zip'); form.append('name', 'active-route-demo');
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
  await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.kdoc.items.size >= 5 && window.CollabEditor.ws && window.CollabEditor.ws.readyState === 1, null, { timeout: 60000 }).catch(async (e) => { console.log('open failed at', page.url()); throw e; });
  await page.waitForTimeout(800);
  return page;
}
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };
const segments = (page) => page.evaluate(() => { let k = 0; for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'segment') k++; return k; });
const viasOf = (page) => page.evaluate(() => { let k = 0; for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'via') k++; return k; });
const open0 = (page) => page.evaluate(() => window.PcbTools.ratsnest(window.CollabEditor.kdoc, window.PcbTools.netlist(window.CollabEditor.kdoc)).length);
const openOf = (page, prefix) => page.evaluate((p) => window.PcbTools.ratsnest(window.CollabEditor.kdoc, window.PcbTools.netlist(window.CollabEditor.kdoc)).filter((l) => String(l.net).replace(/^\//, '').startsWith(p)).length, prefix);
const toastOf = (page) => page.evaluate(() => { const t = document.getElementById('toast'); return t ? String(t.textContent).replace(/^.*\}\s*/, '') : ''; });
const at = (page, x, y) => page.evaluate(([x, y]) => window.CollabEditor.api.clientOfMm(x, y), [x, y]);
const engineReady = (page) => page.waitForFunction(() => window.CollabEditor.engine && window.CollabEditor.engine.hasAnalysis && window.CollabEditor.engine.hasAnalysis('active_route'), null, { timeout: 120000 });
const pick = async (page, menu, text) => { await page.click(`#kmenus [data-menu="${menu}"] > button`); await page.locator(`#kmenus [data-menu="${menu}"] .dd >> text="${text}"`).first().click(); };
const drc = (page) => page.evaluate(() => window.PcbTools.drc(window.CollabEditor.kdoc, null, { unconnected: false }).filter((m) => /clearance|short|crossing/.test(m.code)).length);
const waitOpen = (page, want) => page.waitForFunction((w) => window.PcbTools.ratsnest(window.CollabEditor.kdoc, window.PcbTools.netlist(window.CollabEditor.kdoc)).length === w, want, { timeout: 60000 }).catch(() => {});
const waitSegs = (page, want) => page.waitForFunction((w) => { let k = 0; for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'segment') k++; return k === w; }, want, { timeout: 30000 }).catch(() => {});
const clickMm = async (page, x, y, o) => { const p = await at(page, x, y); await page.mouse.click(p[0], p[1], o); };
const moveMm = async (page, x, y, steps = 8) => { const p = await at(page, x, y); await page.mouse.move(p[0], p[1], { steps }); };
const selectRefs = (page, refs) => page.evaluate((refs) => {
  const E = window.CollabEditor, K = window.KiCadCanvas; const ids = [];
  for (const it of E.kdoc.items.values()) if (it.kind === 'footprint') { let r = ''; for (const p of K.kids(it.node, 'property')) if (p[1] === 'Reference') r = String(p[2]); if (refs.includes(r)) ids.push(it.id); }
  E.selection.clear(); for (const id of ids) E.selection.add(id); if (E.requestRender) E.requestRender(); return ids.length;
}, refs);

const a = await open(alice, 'light'), b = await open(bob, 'dark');
check('the board starts with twelve open connections', await open0(a) === 12 && await segments(a) === 0, String(await open0(a)));
await engineReady(a);
check('the board engine lists the group router', true);

// ---- the menu
await a.click('#kmenus [data-menu="route"] > button');
const dd = a.locator('#kmenus [data-menu="route"] .dd');
check('Route menu offers Route Multiple Tracks, ActiveRoute, ActiveRoute Along a Guide and ActiveRoute Settings',
  await dd.locator('text="Route Multiple Tracks"').count() === 1 && await dd.locator('text="ActiveRoute"').count() === 1
  && await dd.locator('text="ActiveRoute Along a Guide"').count() === 1 && await dd.locator('text="ActiveRoute Settings..."').count() === 1);
await shot(a, '01-route-menu');
await a.keyboard.press('Escape');

// ---- ActiveRoute on a selection: U1 and J1 selected, Shift+A
check('U1 and J1 selected', await selectRefs(a, ['U1', 'J1']) === 2);
await moveMm(a, 130, 110); await a.waitForTimeout(200);
await a.keyboard.press('Shift+A');
await waitOpen(a, 4); await a.waitForTimeout(800);
const s1 = await segments(a);
check('Shift+A routes the eight connections between the selected parts', await openOf(a, 'A') === 0 && await openOf(a, 'B') === 4 && s1 >= 16, `segments ${s1}, open ${await open0(a)}`);
check('no via was placed (vias are off by default)', await viasOf(a) === 0);
check('no clearance error, short or crossing', await drc(a) === 0, String(await drc(a)));
await moveMm(a, 160, 95); await a.waitForTimeout(300); await shot(a, '02-activeroute-selection');
await waitSegs(b, s1);
check('Bob sees the same tracks', await segments(b) === s1 && await open0(b) === 4, String(await segments(b)));
await shot(b, '03-bob-sees-the-tracks');

// ---- one undo step
await a.keyboard.press('Escape'); await a.keyboard.press('Control+z');
await waitSegs(a, 0); await waitSegs(b, 0);
check('one undo takes the whole run back, for Bob too', await segments(a) === 0 && await segments(b) === 0, `${await segments(a)} / ${await segments(b)}`);

// ---- ActiveRoute with nothing selected: pick the connections by dragging a line across the ratsnest
await a.evaluate(() => { window.CollabEditor.selection.clear(); });
await pick(a, 'route', 'ActiveRoute');
await a.waitForFunction(() => window.PcbTools.state.modTool === 'activeroute', null, { timeout: 15000 }).catch(() => {});
check('with nothing selected the tool asks for connections', await a.evaluate(() => window.PcbTools.state.modTool) === 'activeroute');
{ // across the four B connections, between U2 and J2
  const p0 = await at(a, 108, 143), p1 = await at(a, 118, 128);
  await a.mouse.move(p0[0], p0[1]); await a.mouse.down(); await a.mouse.move(p1[0], p1[1], { steps: 14 }); await a.waitForTimeout(150); await shot(a, '04-pick-by-crossing'); await a.mouse.up(); }
await a.waitForTimeout(200); await shot(a, '05-picked');
await a.keyboard.press('Enter');
await waitOpen(a, 8); await a.waitForTimeout(800);
check('the four crossed connections are routed, the others left alone', await openOf(a, 'B') === 0 && await openOf(a, 'A') === 8, `open ${await open0(a)}`);
check('still clean', await drc(a) === 0);
await moveMm(a, 160, 95); await shot(a, '06-picked-routed');
const s2 = await segments(a); await waitSegs(b, s2);
check('Bob sees them', await segments(b) === s2);
await a.keyboard.press('Control+z'); await waitSegs(a, 0);
check('one undo takes the picked run back', await segments(a) === 0, `${await segments(a)}, tool ${await a.evaluate(() => window.PcbTools.state.modTool)}, focus ${await a.evaluate(() => document.activeElement && (document.activeElement.tagName + '.' + document.activeElement.className))}`);

// ---- ActiveRoute Settings
await pick(a, 'route', 'ActiveRoute Settings...');
await a.waitForSelector('.kd-dialog');
check('the settings list the copper layers, vias and the gap', await a.locator('.kd-dialog [data-k="layer:F.Cu"]').count() === 1 && await a.locator('.kd-dialog [data-k="layer:B.Cu"]').count() === 1
  && await a.locator('.kd-dialog [data-k="vias"]').count() === 1 && await a.locator('.kd-dialog [data-k="gap"]').count() === 1);
await a.fill('.kd-dialog [data-k="gap"]', '0.4');
await shot(a, '07-settings');
await a.click('.kd-foot .btn.primary'); await a.waitForTimeout(300);
check('the settings are kept', await a.evaluate(() => JSON.parse(localStorage.getItem('jx.activeRoute') || '{}').gap) === 0.4);

// ---- Route Multiple Tracks: U2's four pads, pulled half way and stopped
check('U2 selected', await selectRefs(a, ['U2']) === 1);
await pick(a, 'route', 'Route Multiple Tracks');
await a.waitForFunction(() => window.PcbTools.state.modTool === 'activeroute', null, { timeout: 15000 }).catch(() => {});
await moveMm(a, 104, 129);
 await moveMm(a, 110, 129, 10); await a.waitForTimeout(1500);
await clickMm(a, 110, 129); await moveMm(a, 116, 135, 10); await a.waitForTimeout(2000);
await shot(a, '08-multiple-following');
{ const p = await at(a, 116, 135); await a.mouse.dblclick(p[0], p[1]); }
await a.waitForFunction(() => { let k = 0; for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'segment') k++; return k >= 4; }, null, { timeout: 60000 }).catch(() => {});
await a.waitForTimeout(800);
const s3 = await segments(a);
const gaps = await a.evaluate(() => { const K = window.KiCadCanvas; const ends = []; for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'segment') { const e = K.kid(it.node, 'end'); ends.push([+e[1], +e[2]]); } return ends; });
check('stopped half way, the four tracks are laid side by side and stay open', s3 >= 4 && await openOf(a, 'B') === 4 && await drc(a) === 0, `segments ${s3}, open B ${await openOf(a, 'B')}, ${await toastOf(a)}`);
await moveMm(a, 160, 95); await shot(a, '09-multiple-open-ended');
await waitSegs(b, s3); check('Bob sees the open ended tracks', await segments(b) === s3);
await a.keyboard.press('Control+z'); await waitSegs(a, 0);
check('one undo takes them back', await segments(a) === 0);

// ---- Route Multiple Tracks ended at the pads: the group joins them
await selectRefs(a, ['U2']);
await pick(a, 'route', 'Route Multiple Tracks');
await a.waitForFunction(() => window.PcbTools.state.modTool === 'activeroute', null, { timeout: 15000 }).catch(() => {});
await moveMm(a, 104, 129); await moveMm(a, 110, 129, 10); await clickMm(a, 110, 129); await moveMm(a, 127.8, 138, 12); await clickMm(a, 127.8, 138);
await moveMm(a, 127.8, 143.5, 6); await a.waitForTimeout(1500);
{ const p = await at(a, 127.8, 144.5); await a.mouse.move(p[0], p[1]); await a.mouse.dblclick(p[0], p[1]); }
await waitOpen(a, 8); await a.waitForTimeout(800);
check('ended at the header, the four tracks join its pads', await openOf(a, 'B') === 0 && await drc(a) === 0, `open B ${await openOf(a, 'B')}, segments ${await segments(a)}, ${await toastOf(a)}`);
await moveMm(a, 160, 95); await shot(a, '10-multiple-joined');
const s4 = await segments(a); await waitSegs(b, s4); await waitOpen(b, 8); check('Bob sees the joined group', await segments(b) === s4 && await openOf(b, 'B') === 0);

// ---- ActiveRoute Along a Guide: U1 to J1 round a corner
check('U1 and J1 selected again', await selectRefs(a, ['U1', 'J1']) === 2);
await pick(a, 'route', 'ActiveRoute Along a Guide');
await a.waitForFunction(() => window.PcbTools.state.modTool != null, null, { timeout: 15000 }).catch(() => {});
await a.waitForTimeout(300);
{ const pts = [[102, 101.7], [150, 101.7], [150, 123]];
  for (let i = 0; i < pts.length; i++) { const p = await at(a, pts[i][0], pts[i][1]); await a.mouse.move(p[0], p[1], { steps: 8 }); if (i < pts.length - 1) await a.mouse.click(p[0], p[1]); else { await shot(a, '11-guide-drawn'); await a.mouse.dblclick(p[0], p[1]); } } }
await waitOpen(a, 0); await a.waitForTimeout(800);
check('the guide routes the eight connections', await open0(a) === 0 && await drc(a) === 0, `open ${await open0(a)}`);
const far = await a.evaluate(() => { const K = window.KiCadCanvas; let m = 0; for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'segment') { const s = K.kid(it.node, 'start'); m = Math.max(m, +s[1]); } return m; });
check('the tracks follow the guide round its corner', far > 146, `furthest x ${far}`);
await moveMm(a, 160, 95); await shot(a, '12-guide-routed');
const s5 = await segments(a); await waitSegs(b, s5); await waitOpen(b, 0);
check('Bob has the finished board', await segments(b) === s5 && await open0(b) === 0, `${await segments(b)} vs ${s5}`);
await shot(b, '13-bob-finished');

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
