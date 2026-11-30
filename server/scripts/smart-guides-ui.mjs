// Browser test of the smart guides (web/domains/pcb/tools/smart-guides.ts) in the real editor: a project is
// uploaded, and with real pointer events a footprint is dragged near another until its pad lines up with the
// other's pad (guides drawn, the drop lands exactly in line), Shift drags past without guides, and on the sheet a resistor is dragged until its pins line up with another's and stays on the grid.
// Setup as thermal-ui.mjs: local server with KC_DEV_LOGIN=1 and a throwaway database, plus Playwright.
//
//   E2E_PG_URL=… E2E_JWT_SECRET=… PROJECT=dir/with/name.kicad_pro [SHOTS=/some/dir] node smart-guides-ui.mjs
//
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import pg from 'pg';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL, PRO = process.env.PROJECT || '';
const SHOTS = process.env.SHOTS || '';
if (!SECRET || !PG_URL || !PRO) { console.error('E2E_JWT_SECRET, E2E_PG_URL and PROJECT are required.'); process.exit(2); }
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
const userId = (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [-9417, 'sg-alice', 'Alice'])).rows[0].id;
await db.query('DELETE FROM projects WHERE owner_id = $1', [userId]);
const jwt = mintJwt(userId, 'sg-alice');

const stem = PRO.replace(/\.kicad_pro$/, ''), files = [];
for (const ext of ['kicad_pro', 'kicad_sch', 'kicad_pcb']) if (fs.existsSync(`${stem}.${ext}`)) files.push([`board.${ext}`, fs.readFileSync(`${stem}.${ext}`, 'utf8')]);
// a small unrouted board of its own, so the guides are easy to see: resistors, capacitors and a header in an outline
const demoBoard = () => {
  const fp = (ref, lib, at, rot, pads, cy, val) => `(footprint "${lib}" (layer "F.Cu") (uuid "${crypto.randomUUID()}") (at ${at[0]} ${at[1]} ${rot})
    (property "Reference" "${ref}" (at 0 ${-cy[1] - 1} ${rot}) (layer "F.SilkS") (uuid "${crypto.randomUUID()}") (effects (font (size 1 1) (thickness 0.15))))
    (property "Value" "${val}" (at 0 ${cy[1] + 1} ${rot}) (layer "F.Fab") (uuid "${crypto.randomUUID()}") (effects (font (size 1 1) (thickness 0.15))))
    (fp_rect (start ${-cy[0]} ${-cy[1]}) (end ${cy[0]} ${cy[1]}) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd") (uuid "${crypto.randomUUID()}"))
    ${pads.map((p, i) => `(pad "${i + 1}" ${p.th ? 'thru_hole circle' : 'smd roundrect'} (at ${p.at[0]} ${p.at[1]} ${rot}) (size ${p.size[0]} ${p.size[1]}) ${p.th ? '(drill 1) (layers "*.Cu" "*.Mask")' : '(layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25)'} (uuid "${crypto.randomUUID()}"))`).join('\n    ')})`;
  const r0603 = [{ at: [-0.8, 0], size: [0.95, 1] }, { at: [0.8, 0], size: [0.95, 1] }];
  const hdr = [0, 1, 2, 3].map((i) => ({ at: [0, i * 2.54 - 3.81], size: [1.7, 1.7], th: true }));
  const parts = [
    fp('R1', 'Resistor_SMD:R_0603_1608Metric', [20, 15], 0, r0603, [1.48, 0.73], '10k'),
    fp('R2', 'Resistor_SMD:R_0603_1608Metric', [26, 15], 0, r0603, [1.48, 0.73], '10k'),
    fp('R3', 'Resistor_SMD:R_0603_1608Metric', [32, 15], 0, r0603, [1.48, 0.73], '4k7'),
    fp('C1', 'Capacitor_SMD:C_0603_1608Metric', [24.3, 23.4], 90, r0603, [1.48, 0.73], '100n'),
    fp('C2', 'Capacitor_SMD:C_0603_1608Metric', [36, 24], 0, r0603, [1.48, 0.73], '1u'),
    fp('J1', 'Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical', [10, 20], 0, hdr, [1.8, 5.1], 'Conn'),
  ];
  return `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6)) (paper "A4")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (13 "F.Paste" user) (1 "F.Mask" user) (3 "B.Mask" user) (5 "F.SilkS" user "F.Silkscreen") (7 "B.SilkS" user "B.Silkscreen") (25 "Edge.Cuts" user) (31 "F.CrtYd" user "F.Courtyard") (35 "F.Fab" user))
  (setup (pad_to_mask_clearance 0)) (net 0 "")
  (gr_rect (start 5 8) (end 42 32) (stroke (width 0.05) (type solid)) (fill no) (layer "Edge.Cuts") (uuid "${crypto.randomUUID()}"))
  ${parts.join('\n  ')})`;
};
if (process.env.DEMO) { const i = files.findIndex((f) => f[0] === 'board.kicad_pcb'); files[i >= 0 ? i : files.length] = ['board.kicad_pcb', demoBoard()]; }
const form = new FormData(); form.append('archive', new Blob([makeZip(files)], { type: 'application/zip' }), 'project.zip'); form.append('name', 'smart-guides-test');
const created = await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${jwt}` }, body: form });
const project = await created.json();
const pcbDoc = project.docs?.find((d) => d.docType === 'kicad_pcb'), schDoc = project.docs?.find((d) => d.docType === 'kicad_sch');
check('project uploaded', created.status === 200 && !!pcbDoc && !!schDoc, JSON.stringify(project).slice(0, 200));

const browser = await chromium.launch(); const errors = [];
const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error' && !/favicon|fonts\.g|ERR_|40[0-9]|status of 4/.test(m.text())) errors.push(m.text()); });
const open = async (doc) => {
  await page.goto(`${BASE}/auth/dev?jwt=${jwt}&next=${encodeURIComponent(`/p/${project.projectId}/edit?doc=${doc.docId}`)}`);
  await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.kdoc.items.size > 3 && window.CollabEditor.ws && window.CollabEditor.ws.readyState === 1 && !window.CollabEditor.viewOnly, null, { timeout: 90000 });
  await page.waitForTimeout(1500); await page.keyboard.press('Escape').catch(() => {});
};
const shot = async (name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };
/** design mm -> page pixels */
const clientOf = (mm) => page.evaluate(([x, y]) => {
  const E = window.CollabEditor, a = E.api.worldMm({ clientX: 0, clientY: 0 }), b = E.api.worldMm({ clientX: 1000, clientY: 1000 });
  return [(x - a[0]) / (b[0] - a[0]) * 1000, (y - a[1]) / (b[1] - a[1]) * 1000];
}, mm);
const pxPerMm = () => page.evaluate(() => { const E = window.CollabEditor, a = E.api.worldMm({ clientX: 0, clientY: 0 }), b = E.api.worldMm({ clientX: 1000, clientY: 0 }); return 1000 / (b[0] - a[0]); });
async function zoomAt(mm, wantPx) {
  for (let i = 0; i < 30 && (await pxPerMm()) < wantPx; i++) { const p = await clientOf(mm); await page.mouse.move(p[0], p[1]); await page.mouse.wheel(0, -200); await page.waitForTimeout(120); }
  await page.waitForTimeout(400);
}
/** press on `from`, travel to `to` in steps, return the state just before the release */
async function dragTo(from, to, { shift = false, hold, release = true } = {}) {
  const a = await clientOf(from), b = await clientOf(to);
  await page.mouse.move(a[0], a[1]); await page.waitForTimeout(80); await page.mouse.down(); await page.mouse.up(); await page.waitForTimeout(700);   // select it first
  await page.mouse.down(); await page.waitForTimeout(60);
  if (shift) await page.keyboard.down('Shift');
  const steps = 14; for (let i = 1; i <= steps; i++) { await page.mouse.move(a[0] + (b[0] - a[0]) * i / steps, a[1] + (b[1] - a[1]) * i / steps); await page.waitForTimeout(25); }
  await page.waitForTimeout(250);
  const st = await page.evaluate(hold || (() => null));
  if (release) { await page.mouse.up(); if (shift) await page.keyboard.up('Shift'); await page.waitForTimeout(500); }
  return st;
}

// ---------------------------------------------------------------- the board
await open(pcbDoc);
check('smart guides are on by default in the board editor', await page.evaluate(() => !!(window.PcbTools.state.smartGuides && window.PcbTools.state.smartGuides.enabled !== false)));
// two small footprints on the top side, the second some way from the first
const fps = await page.evaluate(() => {
  const E = window.CollabEditor, K = window.KiCadCanvas, out = [];
  for (const it of E.kdoc.items.values()) {
    if (it.kind !== 'footprint' || !it.bbox) continue;
    const t = window.PcbTools.smartMove.boardGuideTarget(it), pads = t.points;
    const w = t.box[2] - t.box[0], h = t.box[3] - t.box[1];
    if (pads.length === 2 && w < 4 && h < 4) out.push({ id: it.id, ref: it.ref, at: K.atOf(it.node).slice(0, 2), pads, bbox: it.bbox });
  }
  return out;
});
check('the board has small two-pad parts', fps.length >= 3, String(fps.length));
// A stays; B (the nearest other small part) is dragged to sit beside A with a pad nearly (0.1 mm off) in line with A's
let best = null;
for (const a of fps) for (const b of fps) { if (a === b) continue; const d = Math.hypot(a.at[0] - b.at[0], a.at[1] - b.at[1]); if (d > 3 && d < 9 && (!best || d < best.d)) best = { a, b, d }; }
let A = best.a, B = best.b;
if (process.env.DEMO) { const by = (r) => fps.find((f) => f.ref === r); A = by('R2'); B = by('C1'); }
const target = process.env.DEMO ? [A.pads[0][0] - (B.pads[0][0] - B.at[0]) - 0.08, B.at[1] - 2.3] : [A.pads[0][0] - (B.pads[0][0] - B.at[0]) + 0.04, B.at[1] + (B.at[1] > A.at[1] ? 1 : -1) * 1.5];
await zoomAt([(A.at[0] + target[0]) / 2, (A.at[1] + target[1]) / 2], 30);
const grab = B.at, drop = [grab[0] + target[0] - B.at[0], grab[1] + target[1] - B.at[1]];
const guides = await dragTo(grab, drop, { hold: () => { const S = window.PcbTools.state, r = (S.move && S.move.smart) || (S.smartDrag && S.smartDrag.result) || null; return r ? { snapped: r.snapped, how: r.how, lines: r.lines.length, gaps: r.gaps.length } : null; }, release: false });
check('dragging B near A shows guides', !!guides && guides.snapped[0] && guides.lines > 0, JSON.stringify(guides));
await shot('01-pcb-pad-guide');
await page.mouse.up(); await page.waitForTimeout(600);
const placed = await page.evaluate((id) => { const it = window.CollabEditor.kdoc.items.get(id); return window.PcbTools.smartMove.boardGuideTarget(it).points; }, B.id);
const lined = placed.some((p) => A.pads.some((q) => Math.abs(p[0] - q[0]) < 1e-4));
check('the drop puts a pad of B exactly in line with a pad of A', lined, JSON.stringify({ placed, a: A.pads }));
// Shift: the guides let go, the grid alone
const bAt = [(placed[0][0] + placed[1][0]) / 2, (placed[0][1] + placed[1][1]) / 2];
const sh = await dragTo(bAt, [bAt[0] + 0.05, bAt[1] + 2], { shift: true, hold: () => { const S = window.PcbTools.state, r = (S.move && S.move.smart) || (S.smartDrag && S.smartDrag.result) || null; return !!r; } });
check('holding Shift drags without guides', sh === false, String(sh));
await page.keyboard.press('Control+z'); await page.waitForTimeout(400);   // B back where the first drag left it
// Ctrl/Cmd+K finds the Align and Distribute commands (Edit > Align and Distribute)
await page.mouse.click(5, 300).catch(() => {}); await page.keyboard.press('Control+k'); await page.waitForTimeout(400);
for (const q of ['distribute left', 'align selection to board', 'measurement between']) {
  await page.fill('[data-palette-input]', q); await page.waitForTimeout(300);
  const rows = await page.evaluate(() => [...document.querySelectorAll('#palette-list [role=option]')].map((e) => e.textContent).slice(0, 4));
  check(`Ctrl+K finds "${q}"`, rows.some((t) => t.toLowerCase().includes(q.split(' ')[0])), JSON.stringify(rows));
}
await shot('03-palette'); await page.keyboard.press('Escape'); await page.waitForTimeout(200);

// ---------------------------------------------------------------- the sheet
await open(schDoc);
check('smart guides are on by default in the schematic editor', await page.evaluate(() => !!(window.CollabTools.sch.state.smartGuides && window.CollabTools.sch.state.smartGuides.enabled !== false)));
const syms = await page.evaluate(() => {
  const E = window.CollabEditor, sch = window.CollabTools.sch, K = window.KiCadCanvas, out = [];
  for (const it of E.kdoc.items.values()) {
    if (it.kind !== 'symbol') continue; const t = sch._.smartDrag.schGuideTarget(E.kdoc, it);
    if (t && t.points && t.points.length === 2) out.push({ id: it.id, at: K.atOf(it.node).slice(0, 2), pins: t.points, box: t.box });
  }
  return out;
});
check('the sheet has two-pin parts', syms.length >= 2, String(syms.length));
const S1 = syms[0], S2 = syms.find((s) => Math.abs(s.at[0] - S1.at[0]) > 10) || syms[1];
const sTarget = [S1.at[0] + 12.7 + 0.3, S1.at[1] + 0.3];
await zoomAt([(S1.at[0] + sTarget[0]) / 2, (S1.at[1] + sTarget[1]) / 2], 14);
console.log('S1', JSON.stringify(S1), 'S2', JSON.stringify(S2));
const sg = await dragTo(S2.at, sTarget, { hold: () => { const d = window.CollabTools.sch.state.drag; return d && d.smart ? { snapped: d.smart.snapped, how: d.smart.how } : null; }, release: false });
check('dragging a resistor near another shows guides', !!sg && (sg.snapped[0] || sg.snapped[1]), JSON.stringify(sg));
await shot('02-sch-pin-guide');
await page.mouse.up(); await page.waitForTimeout(600);
const sAt = await page.evaluate((id) => { const it = window.CollabEditor.kdoc.items.get(id); return window.CollabTools.sch._.smartDrag.schGuideTarget(window.CollabEditor.kdoc, it).points; }, S2.id);
const onGrid = sAt.every((p) => p.every((v) => Math.abs(v / 1.27 - Math.round(v / 1.27)) < 1e-4));
check('its pins are still on the 1.27 mm grid', onGrid, JSON.stringify(sAt));
check('a pin lines up with the other part', sAt.some((p) => S1.pins.some((q) => Math.abs(p[0] - q[0]) < 1e-4 || Math.abs(p[1] - q[1]) < 1e-4)), JSON.stringify({ sAt, s1: S1.pins }));

// ---------------------------------------------------------------- preferences
await page.keyboard.press('Control+z'); await page.waitForTimeout(400);
// ---------------------------------------------------------------- texts: a symbol's value field lines up with another's
const fbox = (id, name) => page.evaluate(([id, name]) => { const it = window.CollabEditor.kdoc.items.get(id); const fb = window.KiCadCanvas.fieldBoxes(it, null).find((b) => b.name === name); if (!fb) return null; const xs = fb.pts.map((p) => p[0]), ys = fb.pts.map((p) => p[1]); return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]; }, [id, name]);
const v1 = await fbox(S1.id, 'Value'), v2 = await fbox(S2.id, 'Value');
if (v1 && v2) {
  const c2 = [(v2[0] + v2[2]) / 2, (v2[1] + v2[3]) / 2], want = [c2[0] + (v1[0] - v2[0]) + 0.25, c2[1] + (v1[3] - v2[1]) + 3];
  await zoomAt([(c2[0] + want[0]) / 2, (c2[1] + want[1]) / 2], 14);
  const tg = await dragTo(c2, want, { hold: () => { const st = window.CollabTools.sch.state.smartText; return st && st.result ? { snapped: st.result.snapped, how: st.result.how } : null; }, release: false });
  check('dragging a value text near another shows guides', !!tg && tg.snapped[0], JSON.stringify(tg));
  await shot('04-sch-text-guide');
  await page.mouse.up(); await page.waitForTimeout(600);
  const v2b = await fbox(S2.id, 'Value');
  check('the text lines up with the other text', !!v2b && [0, 2].some((i) => Math.abs(v2b[0] - v1[i]) < 2e-3) || (!!v2b && Math.abs((v2b[0] + v2b[2]) / 2 - (v1[0] + v1[2]) / 2) < 2e-3), JSON.stringify({ v1, v2b }));
  await page.keyboard.press('Control+z'); await page.waitForTimeout(400);
} else check('the parts have value texts', false);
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
