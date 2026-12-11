// Reuse Past Layout and the price chip in a real browser, against a running server and the stand-in vendors
// (fake-vendors.mjs).  Alice has two boards with the same 10-pin chip: on "Reuse source" its two capacitors sit
// beside pins 1 and 6 with their tracks and a via; on "Reuse target" the chip is turned and the capacitors (named
// the other way round) are parked at the edge.  She selects the chip, opens Tools > Reuse Past Layout..., sees the
// source board listed with a picture of the plan, and applies it: each capacitor lands beside the pin it is wired to
// and the tracks and via come along, in one undo step.  Then she selects a capacitor that has an MPN and the price
// chip asks the distributors and shows its price and stock; View > Show Part Prices turns it off.
//
//   node server/scripts/fake-vendors.mjs &
//   (server as in supply-hdi-ui.mjs)
//   E2E_PG_URL=postgres://postgres@127.0.0.1:55432/collabtest E2E_JWT_SECRET=testsecret [SHOTS=/tmp/shots] node layout-reuse-ui.mjs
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
const aliceId = (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [-9421, 'reuse-alice', 'Alice'])).rows[0].id;
await db.query('DELETE FROM projects WHERE owner_id = $1', [aliceId]);
const alice = mintJwt(aliceId, 'reuse-alice');

// ---------------------------------------------------------------- the boards (as in tools/wasm-engine/compare/reuse-price-test.cjs)
let uid = 1;
const U = () => `00000000-0000-4000-8000-${String(uid++).padStart(12, '0')}`;
const prop = (k, v, hide = true) => `(property "${k}" "${v}" (at 0 ${k === 'Reference' ? -1.2 : 1.2} 0) (layer "F.Fab")${hide ? ' (hide yes)' : ''} (uuid "${U()}") (effects (font (size 0.6 0.6) (thickness 0.1))))`;
function chip(ref, x, y, rot) {
  const nets = { 1: 'VCC', 2: 'GND', 3: 'SIG', 6: 'V2', 7: 'GND' }, pads = [];
  for (let i = 0; i < 10; i++) {
    const px = i < 5 ? -2.5 : 2.5, py = i < 5 ? -2 + i : 2 - (i - 5), n = nets[i + 1];
    pads.push(`(pad "${i + 1}" smd rect (at ${px} ${py} ${rot}) (size 0.8 0.5) (layers "F.Cu" "F.Mask")${n ? ` (net "${n}")` : ''} (uuid "${U()}"))`);
  }
  return `(footprint "Package_SO:TEST-10" (layer "F.Cu") (uuid "${U()}") (at ${x} ${y} ${rot}) ${prop('Reference', ref, false)} ${prop('Value', 'CHIP')}
    (fp_rect (start -2 -2.6) (end 2 2.6) (stroke (width 0.1) (type solid)) (fill no) (layer "F.SilkS") (uuid "${U()}")) (attr smd) ${pads.join(' ')})`;
}
function cap(ref, x, y, rot, net, extra = '') {
  const pad = (num, px, n) => `(pad "${num}" smd rect (at ${px} 0 ${rot}) (size 0.6 0.6) (layers "F.Cu" "F.Mask") (net "${n}") (uuid "${U()}"))`;
  return `(footprint "Capacitor_SMD:C_0402_1005Metric" (layer "F.Cu") (uuid "${U()}") (at ${x} ${y} ${rot}) ${prop('Reference', ref, false)} ${prop('Value', '100n')} ${extra}
    (fp_rect (start -0.9 -0.45) (end 0.9 0.45) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd") (uuid "${U()}")) (attr smd) ${pad('1', -0.5, 'GND')} ${pad('2', 0.5, net)})`;
}
const seg = (a, b, n) => `(segment (start ${a[0]} ${a[1]}) (end ${b[0]} ${b[1]}) (width 0.25) (layer "F.Cu") (net "${n}") (uuid "${U()}"))`;
const board = (body) => `(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "9.0")
  (general (thickness 1.6)) (paper "A4")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user "F.Silkscreen") (7 "B.SilkS" user "B.Silkscreen") (1 "F.Mask" user) (3 "B.Mask" user) (25 "Edge.Cuts" user) (35 "F.Fab" user) (37 "B.Fab" user) (31 "F.CrtYd" user "F.Courtyard"))
  (setup (pad_to_mask_clearance 0))
  (gr_rect (start 0 0) (end 100 80) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "${U()}"))
  ${body}
)
`;
const MPN = `${prop('MPN', 'CRCW060310K0FKEA')} ${prop('Manufacturer', 'Vishay')}`;
const SRC = board([chip('U1', 20, 20, 0), cap('C1', 15, 18, 0, 'VCC'), cap('C2', 25, 24, 90, 'V2'),
  seg([15.5, 18], [17.5, 18], 'VCC'), seg([22.5, 22], [25, 22], 'V2'), seg([25, 22], [25, 23.5], 'V2'), seg([25, 22], [26, 22], 'V2'),
  `(via (at 26 22) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "V2") (uuid "${U()}"))`].join('\n  '));
const TGT = board([chip('U7', 60, 40, 180), cap('C9', 90, 70, 0, 'VCC', MPN), cap('C8', 90, 74, 0, 'V2')].join('\n  '));

async function upload(name, text) {
  const zip = makeZip([['board.kicad_pcb', text], ['board.kicad_pro', '{}']]);
  const form = new FormData(); form.append('archive', new Blob([zip], { type: 'application/zip' }), 'project.zip'); form.append('name', name);
  const r = await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${alice}` }, body: form });
  const j = await r.json(); return { project: j, doc: j.docs?.find((d) => d.docType === 'kicad_pcb') };
}
const src = await upload('Reuse source', SRC);
await new Promise((r) => setTimeout(r, 1200));   // the target is the newer project
const tgt = await upload('Reuse target', TGT);
check('both boards uploaded', !!src.doc && !!tgt.doc);

const s = await (await fetch(`${BASE}/api/layout-reuse/search?footprint=${encodeURIComponent('Package_SO:TEST-10')}&value=CHIP&exclude=${tgt.doc.docId}`, { headers: { Authorization: `Bearer ${alice}` } })).json();
check('the server finds the chip on the other board, and not on the one asked from', s.sources?.length === 1 && s.sources[0].project_name === 'Reuse source' && s.sources[0].refs.join() === 'U1', JSON.stringify(s).slice(0, 300));

// ---------------------------------------------------------------- the browser
const browser = await chromium.launch(); const errors = [];
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error' && !/favicon|fonts\.g|ERR_|40[0-9]|status of 4/.test(m.text())) errors.push(m.text()); });
await page.goto(`${BASE}/auth/dev?jwt=${alice}&next=${encodeURIComponent(`/p/${tgt.project.projectId}/edit?doc=${tgt.doc.docId}`)}`);
await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.kdoc.items.size >= 3 && window.CollabEditor.ws && window.CollabEditor.ws.readyState === 1, null, { timeout: 60000 });
await page.waitForFunction(() => window.CollabEditor.engine && window.CollabEditor.engine.hasAnalysis && window.CollabEditor.engine.hasAnalysis('layout_reuse'), null, { timeout: 120000 }).catch(() => {});
check('the board engine has the layout reuse planner', await page.evaluate(() => !!(window.CollabEditor.engine && window.CollabEditor.engine.hasAnalysis && window.CollabEditor.engine.hasAnalysis('layout_reuse'))));
const shot = async (name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };
const at = (x, y) => page.evaluate(([x, y]) => window.CollabEditor.api.clientOfMm(x, y), [x, y]);
const clickMm = async (x, y) => { const p = await at(x, y); await page.mouse.click(p[0], p[1]); };
const pick = async (menu, text) => { await page.click(`#kmenus [data-menu="${menu}"] > button`); await page.locator(`#kmenus [data-menu="${menu}"] .dd >> text="${text}"`).first().click(); };
const fpAt = (ref) => page.evaluate((ref) => { for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'footprint' && it.ref === ref) return [it.x, it.y, it.rot || 0]; return null; }, ref);
const count = (kind) => page.evaluate((k) => { let n = 0; for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === k) n++; return n; }, kind);
const zoomTo = (box) =>   // [x, y, width, height] in mm
  page.evaluate((b) => window.CollabEditor.api.fitBox ? window.CollabEditor.api.fitBox(b) : null, box);

await zoomTo([48, 30, 50, 48]).catch(() => {}); await page.waitForTimeout(400);
await clickMm(60, 40); await page.waitForTimeout(300);
await pick('tools', 'Reuse Past Layout...');
await page.waitForSelector('.kd-dialog [data-k="candidates"] tr[data-i]', { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(600);
const rows = await page.locator('.kd-dialog [data-k="candidates"] tr[data-i]').allTextContents();
check('the dialog lists the layout on the other board', rows.length === 1 && rows[0].includes('Reuse source') && rows[0].includes('2 / 2'), JSON.stringify(rows) + ' ' + await page.locator('.kd-dialog [data-k="status"]').textContent().catch(() => ''));
const notes = await page.locator('.kd-dialog [data-k="details"]').textContent();
check('it says what it will do', /2 of 2 parts matched; 2 to move, 4 tracks and 1 via/.test(notes), notes);
await shot('01-reuse-dialog');
await page.click('.kd-dialog .kd-foot .btn.primary');
await page.waitForFunction(() => !document.querySelector('.kd-dialog'), null, { timeout: 30000 }).catch(() => {});
await page.waitForTimeout(800);
const c9 = await fpAt('C9'), c8 = await fpAt('C8');
check('C9 (on pin 1, VCC) lands where C1 sat, turned with the chip', Math.hypot(c9[0] - 65, c9[1] - 42) < 1e-3 && Math.abs(((c9[2] % 360) + 360) % 360 - 180) < 1e-3, JSON.stringify(c9));
check('C8 (on pin 6, V2) lands where C2 sat', Math.hypot(c8[0] - 55, c8[1] - 36) < 1e-3, JSON.stringify(c8));
check('the tracks and the via come along', await count('segment') === 4 && await count('via') === 1, `${await count('segment')} segments, ${await count('via')} vias`);
await page.evaluate(() => window.CollabEditor.selection.clear());
await page.mouse.move(10, 300); await page.waitForTimeout(300);
await shot('02-reuse-applied');
await page.keyboard.press('Control+z'); await page.waitForTimeout(800);
check('one undo takes it all back', (await fpAt('C9'))[0] === 90 && await count('segment') === 0 && await count('via') === 0, JSON.stringify(await fpAt('C9')));
await page.keyboard.press('Control+y'); await page.waitForTimeout(800);   // and again, for the chip below
if (await count('segment') === 0) { await page.keyboard.press('Control+Shift+z'); await page.waitForTimeout(800); }

// ---------------------------------------------------------------- the price chip
const c9b = await fpAt('C9');
await zoomTo([c9b[0] - 6, c9b[1] - 5, 12, 10]); await page.waitForTimeout(400);
await clickMm(c9b[0], c9b[1]); await page.waitForTimeout(200);
await page.waitForFunction(() => { const c = window.KcPriceChip && window.KcPriceChip.shown(); return c && c.state === 'priced'; }, null, { timeout: 30000 }).catch(() => {});
const chipNow = await page.evaluate(() => window.KcPriceChip && window.KcPriceChip.shown());
check('selecting a part with an MPN shows its price and stock', chipNow && chipNow.state === 'priced' && /^\$[0-9.]+ · [0-9,]+ in stock$/.test(chipNow.text), JSON.stringify(chipNow));
await shot('03-price-chip');
await zoomTo([c8[0] - 6, c8[1] - 5, 12, 10]); await page.waitForTimeout(400);
await clickMm(c8[0], c8[1]); await page.waitForTimeout(300);
const none = await page.evaluate(() => window.KcPriceChip && window.KcPriceChip.shown());
check('a part with no part number says so', none && none.state === 'none' && none.text === 'No part number', JSON.stringify(none));
await pick('view', 'Show Part Prices'); await page.waitForTimeout(300);
check('View > Show Part Prices turns the chip off', await page.evaluate(() => !window.KcPriceChip.shown()));
await pick('view', 'Show Part Prices');

check('no errors in the browser', errors.length === 0, errors.slice(0, 3).join(' | '));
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
