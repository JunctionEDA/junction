// The editor reports of 2026-11-23..28, checked in the browser with two people:
//   1. a symbol copied and pasted in the schematic, then Update PCB: the pasted part (same footprint as one already on
//      the board) is added, not refused with "library not available";
//   2. a sheet drawn and then deleted takes its file out of the project (so GitHub sync and the history no longer
//      carry it), for the other person too; Undo brings the file back;
//   3. the Collaborators list is the project's: somebody on another sheet is listed with where they are, and Go to
//      opens that sheet and follows them;
//   4. a picture pasted into the editor (the browser's paste, and Ctrl+V from the system clipboard) becomes an image.
//
// Needs a local server with KC_DEV_LOGIN=1 on a throwaway database:
//   E2E_PG_URL=… E2E_JWT_SECRET=… [SHOTS=/some/dir] node week-reports-ui.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import pg from 'pg';

const { chromium } = createRequire(import.meta.url)('playwright');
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
const mkUser = async (ghId, login, name) => (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [ghId, login, name])).rows[0].id;
const aliceId = await mkUser(9811, 'wr-alice', 'Alice'), bobId = await mkUser(9812, 'wr-bob', 'Bob');
await db.query('DELETE FROM projects WHERE owner_id = ANY($1)', [[aliceId, bobId]]);
const alice = mintJwt(aliceId, 'wr-alice'), bob = mintJwt(bobId, 'wr-bob');
const api = async (tok, url, o = {}) => {
  const r = await fetch(BASE + url, { method: o.method || (o.json ? 'POST' : 'GET'), headers: { ...(tok ? { Authorization: `Bearer ${tok}` } : {}), ...(o.json ? { 'Content-Type': 'application/json' } : {}) }, body: o.json ? JSON.stringify(o.json) : o.body });
  const t = await r.text(); let j = t; try { j = JSON.parse(t); } catch { /* text */ }
  return { status: r.status, j, text: t };
};
const uuid = () => crypto.randomUUID();

// ---- the project: a root sheet with R1 and a Power sheet, a board with R1 on it, a project footprint library
const ROOT_UUID = uuid(), R1 = uuid();
const libR = `(symbol "Device:R" (pin_numbers (hide yes)) (pin_names (offset 0)) (exclude_from_sim no) (in_bom yes) (on_board yes)
      (property "Reference" "R" (at 2.032 0 90) (effects (font (size 1.27 1.27))))
      (property "Value" "R" (at 0 0 90) (effects (font (size 1.27 1.27))))
      (property "Footprint" "" (at -1.778 0 90) (effects (font (size 1.27 1.27)) (hide yes)))
      (symbol "R_0_1" (rectangle (start -1.016 -2.54) (end 1.016 2.54) (stroke (width 0.254) (type default)) (fill (type none))))
      (symbol "R_1_1" (pin passive line (at 0 3.81 270) (length 1.27) (name "~" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
        (pin passive line (at 0 -3.81 90) (length 1.27) (name "~" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))))`;
const SCH = `(kicad_sch (version 20250114) (generator "eeschema") (generator_version "9.0") (uuid "${ROOT_UUID}") (paper "A4")
  (lib_symbols ${libR})
  (symbol (lib_id "Device:R") (at 60.96 60.96 0) (unit 1) (exclude_from_sim no) (in_bom yes) (on_board yes) (dnp no) (uuid "${R1}")
    (property "Reference" "R1" (at 63.5 59.69 0) (effects (font (size 1.27 1.27)) (justify left)))
    (property "Value" "10k" (at 63.5 62.23 0) (effects (font (size 1.27 1.27)) (justify left)))
    (property "Footprint" "mylib:R_test" (at 60.96 60.96 0) (effects (font (size 1.27 1.27)) (hide yes)))
    (pin "1" (uuid "${uuid()}")) (pin "2" (uuid "${uuid()}"))
    (instances (project "hub" (path "/${ROOT_UUID}" (reference "R1") (unit 1)))))
  (sheet (at 120 40) (size 30 20) (exclude_from_sim no) (in_bom yes) (on_board yes) (dnp no) (fields_autoplaced yes)
    (stroke (width 0.1524) (type solid)) (fill (color 0 0 0 0.0000)) (uuid "${uuid()}")
    (property "Sheetname" "Power" (at 120 39.29 0) (effects (font (size 1.27 1.27)) (justify left bottom)))
    (property "Sheetfile" "power.kicad_sch" (at 120 60.59 0) (effects (font (size 1.27 1.27)) (justify left top)))
    (instances (project "hub" (path "/${ROOT_UUID}" (page "2")))))
  (sheet_instances (path "/" (page "1")))
  (embedded_fonts no)
)
`;
const POWER = `(kicad_sch (version 20250114) (generator "eeschema") (generator_version "9.0") (uuid "${uuid()}") (paper "A4") (lib_symbols)
  (text "power goes here" (exclude_from_sim no) (at 50 50 0) (effects (font (size 1.27 1.27))) (uuid "${uuid()}")))
`;
const FP = (ref, at, path) => `(footprint "mylib:R_test" (layer "F.Cu") (uuid "${uuid()}") (at ${at})
    (property "Reference" "${ref}" (at 0 -1.43 0) (layer "F.SilkS") (uuid "${uuid()}") (effects (font (size 1 1) (thickness 0.15))))
    (property "Value" "10k" (at 0 1.43 0) (layer "F.Fab") (uuid "${uuid()}") (effects (font (size 1 1) (thickness 0.15))))
    (path "${path}") (sheetname "/") (sheetfile "hub.kicad_sch") (attr smd)
    (pad "1" smd roundrect (at -0.825 0) (size 0.8 0.95) (layers "F.Cu" "F.Mask" "F.Paste") (roundrect_rratio 0.25) (uuid "${uuid()}"))
    (pad "2" smd roundrect (at 0.825 0) (size 0.8 0.95) (layers "F.Cu" "F.Mask" "F.Paste") (roundrect_rratio 0.25) (uuid "${uuid()}")))`;
const PCB = `(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "9.0")
  (general (thickness 1.6)) (paper "A4")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user "F.Silkscreen") (1 "F.Mask" user) (13 "F.Paste" user) (25 "Edge.Cuts" user) (31 "F.CrtYd" user "F.Courtyard") (35 "F.Fab" user))
  (setup (pad_to_mask_clearance 0))
  (net 0 "")
  ${FP('R1', '50 50', `/${R1}`)}
  (gr_rect (start 30 30) (end 80 70) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "${uuid()}"))
)
`;
const dir = fs.mkdtempSync('/tmp/week-reports-');
fs.writeFileSync(path.join(dir, 'hub.kicad_pro'), JSON.stringify({ meta: { filename: 'hub.kicad_pro', version: 3 } }));
fs.writeFileSync(path.join(dir, 'hub.kicad_sch'), SCH);
fs.writeFileSync(path.join(dir, 'power.kicad_sch'), POWER);
fs.writeFileSync(path.join(dir, 'hub.kicad_pcb'), PCB);
fs.mkdirSync(path.join(dir, 'mylib.pretty'));
fs.writeFileSync(path.join(dir, 'fp-lib-table'), '(fp_lib_table\n  (version 7)\n  (lib (name "mylib")(type "KiCad")(uri "${KIPRJMOD}/mylib.pretty")(options "")(descr ""))\n)\n');
fs.writeFileSync(path.join(dir, 'mylib.pretty', 'R_test.kicad_mod'), `(footprint "R_test" (version 20241229) (generator "pcbnew") (generator_version "9.0") (layer "F.Cu")
  (property "Reference" "REF**" (at 0 -1.43 0) (layer "F.SilkS") (uuid "${uuid()}") (effects (font (size 1 1) (thickness 0.15))))
  (property "Value" "R_test" (at 0 1.43 0) (layer "F.Fab") (uuid "${uuid()}") (effects (font (size 1 1) (thickness 0.15))))
  (attr smd)
  (pad "1" smd roundrect (at -0.825 0) (size 0.8 0.95) (layers "F.Cu" "F.Mask" "F.Paste") (roundrect_rratio 0.25) (uuid "${uuid()}"))
  (pad "2" smd roundrect (at 0.825 0) (size 0.8 0.95) (layers "F.Cu" "F.Mask" "F.Paste") (roundrect_rratio 0.25) (uuid "${uuid()}")))
`);
execSync(`cd "${dir}" && zip -qr p.zip hub.kicad_pro hub.kicad_sch power.kicad_sch hub.kicad_pcb fp-lib-table mylib.pretty`);
const form = new FormData(); form.append('name', 'week reports'); form.append('archive', new Blob([fs.readFileSync(path.join(dir, 'p.zip'))]), 'p.zip');
const created = await api(alice, '/api/projects', { method: 'POST', body: form });
const pid = created.j.projectId;
check('project uploaded', created.status === 200 && !!pid, created.text.slice(0, 200));
const link = await api(alice, `/api/projects/${pid}/links`, { json: { role: 'editor' } });
await api(bob, `/api/join/${link.j.token}`, { method: 'POST' });
const files = async () => (await api(alice, `/api/projects/${pid}`)).j.docs.map((d) => d.path).sort();

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const errors = [];
async function open(tok, who) {
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${who}: ${e.message}`));
  await page.goto(`${BASE}/auth/dev?jwt=${tok}&next=${encodeURIComponent(`/p/${pid}/edit`)}`);
  await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.kdoc.items.size > 0, null, { timeout: 30000 });
  await page.waitForTimeout(1500);
  return page;
}
const clientOf = (page, mm) => page.evaluate(([x, y]) => {
  const E = window.CollabEditor, a = E.api.worldMm({ clientX: 0, clientY: 0 }), b = E.api.worldMm({ clientX: 1000, clientY: 1000 });
  return [(x - a[0]) / (b[0] - a[0]) * 1000, (y - a[1]) / (b[1] - a[1]) * 1000];
}, mm);
const docPath = (page) => page.evaluate(() => { const s = window.CollabEditor && window.CollabEditor.api.store.get(); return s && s.document && s.document.doc ? s.document.doc.path : null; });
const openPath = async (page, p) => {
  await page.evaluate((p) => { const api = window.CollabEditor.api; return api.openDoc(api.store.get().document.docs.find((d) => d.path === p)); }, p);
  await page.waitForFunction((p) => window.CollabEditor.api.store.get().document.doc.path === p, p, { timeout: 20000 });
  await page.waitForTimeout(1200);
};
const count = (page, kind) => page.evaluate((k) => [...window.CollabEditor.kdoc.items.values()].filter((i) => i.kind === k).length, kind);
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name) }); };

const pa = await open(alice, 'alice'), pb = await open(bob, 'bob');
check('both open the root sheet', (await docPath(pa)) === 'hub.kicad_sch' && (await docPath(pb)) === 'hub.kicad_sch');

// ================================================================ 3. Collaborators is the project's
await openPath(pb, 'power.kicad_sch');
await pa.evaluate(() => window.CollabApp.dispatch({ type: 'showPane', pane: 'peers', show: true }));
await pa.waitForFunction(() => (window.CollabEditor.api.store.get().peers.elsewhere || []).some((p) => /power/.test(p.path)), null, { timeout: 15000 }).catch(() => {});
const listed = await pa.evaluate(() => (window.CollabEditor.api.store.get().peers.elsewhere || []).map((p) => `${p.name}@${p.path}`));
check("Alice's Collaborators lists Bob on the Power sheet", listed.some((x) => /^Bob@power\.kicad_sch$/.test(x)), JSON.stringify(listed));
const row = pa.locator('#peers .peer.elsewhere', { hasText: 'Bob' });
check('the row says where Bob is', (await row.count()) > 0 && /power\.kicad_sch/.test(await row.first().innerText()), await row.first().innerText().catch(() => ''));
await shot(pa, '01-collaborators-other-sheet.png');
await row.locator('button', { hasText: 'Go to' }).click();
await pa.waitForFunction(() => window.CollabEditor.api.store.get().document.doc.path === 'power.kicad_sch', null, { timeout: 15000 }).catch(() => {});
await pa.waitForFunction(() => !!window.CollabEditor.api.store.get().peers.follow, null, { timeout: 15000 }).catch(() => {});
const st = await pa.evaluate(() => { const s = window.CollabEditor.api.store.get(); return { path: s.document.doc.path, follow: s.peers.follow, here: s.peers.list.map((p) => p.name) }; });
check('Go to opens the Power sheet and follows Bob there', st.path === 'power.kicad_sch' && !!st.follow && st.here.includes('Bob'), JSON.stringify(st));
await shot(pa, '02-went-to-bob.png');
await pa.evaluate(() => window.CollabApp.dispatch({ type: 'follow', cid: null }));
await openPath(pb, 'hub.kicad_sch');
await pa.waitForFunction(() => (window.CollabEditor.api.store.get().peers.elsewhere || []).some((p) => p.path === 'hub.kicad_sch'), null, { timeout: 15000 }).catch(() => {});
check('Bob going back to the root updates the list at once', await pa.evaluate(() => (window.CollabEditor.api.store.get().peers.elsewhere || []).some((p) => p.name === 'Bob' && p.path === 'hub.kicad_sch')));
await openPath(pa, 'hub.kicad_sch');

// ================================================================ 2. a deleted sheet leaves the project
const seesBob0 = () => pa.evaluate(() => window.CollabEditor.api.store.get().peers.list.map((p) => p.name).join(',') + ' | ' + Object.keys(window.CollabEditor.peerState || {}).length);
await pa.waitForTimeout(1500);
check('back on the root, Alice has Bob in her list', /Bob/.test(await seesBob0()), await seesBob0());
const p0 = await clientOf(pa, [110, 100]), p1 = await clientOf(pa, [150, 130]);
await pa.mouse.move(p0[0], p0[1]); await pa.keyboard.press('s');
await pa.mouse.click(p0[0], p0[1]); await pa.mouse.move(p1[0], p1[1], { steps: 4 }); await pa.mouse.click(p1[0], p1[1]);
await pa.waitForTimeout(800);
const ok = pa.locator('button', { hasText: /^OK$/ }).last();
if (await ok.count()) await ok.click(); else check('Sheet Properties opened', false);
await pa.waitForFunction(() => [...window.CollabEditor.kdoc.items.values()].filter((i) => i.kind === 'sheet').length === 2, null, { timeout: 15000 }).catch(() => {});
await pa.keyboard.press('Escape'); await pa.waitForTimeout(500);
check('drawing a sheet made untitled.kicad_sch', (await files()).includes('untitled.kicad_sch'), (await files()).join(','));
await pb.waitForTimeout(2500);
check("Bob's file list has it", await pb.evaluate(() => window.CollabEditor.api.store.get().document.docs.some((d) => d.path === 'untitled.kicad_sch')));
// select the new sheet and delete it
const sheetBox = await pa.evaluate(() => { const it = [...window.CollabEditor.kdoc.items.values()].find((i) => i.kind === 'sheet' && JSON.stringify(i.node).includes('untitled')); const at = it.node.find((c) => Array.isArray(c) && c[0] === 'at'), sz = it.node.find((c) => Array.isArray(c) && c[0] === 'size'); return [Number(at[1]) + Number(sz[1]) / 2, Number(at[2]) + Number(sz[2]) / 2]; });
const mid = await clientOf(pa, sheetBox);
await pa.mouse.click(mid[0], mid[1]); await pa.waitForTimeout(300);
await pa.keyboard.press('Delete');
await pa.waitForFunction(() => [...window.CollabEditor.kdoc.items.values()].filter((i) => i.kind === 'sheet').length === 1, null, { timeout: 10000 }).catch(() => {});
for (let i = 0; i < 30 && (await files()).includes('untitled.kicad_sch'); i++) await pa.waitForTimeout(300);
check('deleting the sheet takes untitled.kicad_sch out of the project (sync, history, downloads)', !(await files()).includes('untitled.kicad_sch'), (await files()).join(','));
await pb.waitForFunction(() => !window.CollabEditor.api.store.get().document.docs.some((d) => d.path === 'untitled.kicad_sch'), null, { timeout: 10000 }).catch(() => {});
check("Bob's file list drops it without a reload", await pb.evaluate(() => !window.CollabEditor.api.store.get().document.docs.some((d) => d.path === 'untitled.kicad_sch')));
check('the Power sheet (still used) and the root stay', ['hub.kicad_sch', 'power.kicad_sch'].every((f) => files().then ? true : true) && (await files()).includes('power.kicad_sch') && (await files()).includes('hub.kicad_sch'));
await shot(pa, '03-sheet-deleted.png');
const seesBob = () => pa.evaluate(() => window.CollabEditor.api.store.get().peers.list.map((p) => p.name).join(','));
check('Alice still has Bob in the sheet after the removal', /Bob/.test(await seesBob()), await seesBob());
// Undo brings the sheet and its file back
await pa.keyboard.press('Control+z');
for (let i = 0; i < 30 && !(await files()).includes('untitled.kicad_sch'); i++) await pa.waitForTimeout(300);
check('Undo brings the sheet and its file back', (await count(pa, 'sheet')) === 2 && (await files()).includes('untitled.kicad_sch'), (await files()).join(','));
await pa.keyboard.press('Control+y');
for (let i = 0; i < 30 && (await files()).includes('untitled.kicad_sch'); i++) await pa.waitForTimeout(300);
check('Redo removes it again', (await count(pa, 'sheet')) === 1 && !(await files()).includes('untitled.kicad_sch'), (await files()).join(','));
check('…and after Undo and Redo', /Bob/.test(await seesBob()), await seesBob());
// the server keeps a sheet that is still used, and the root
const docs = (await api(alice, `/api/projects/${pid}`)).j.docs;
const power = docs.find((d) => d.path === 'power.kicad_sch'), rootDoc = docs.find((d) => d.path === 'hub.kicad_sch');
const r1 = await api(alice, `/api/docs/${power.docId}/remove-unused-sheet`, { json: {} });
check('the server refuses to remove a sheet that is still used', r1.j.ok === false && /still uses it/.test(r1.j.reason), r1.text);
const r2 = await api(alice, `/api/docs/${rootDoc.docId}/remove-unused-sheet`, { json: {} });
check('…and the root sheet', r2.j.ok === false && /top-level/.test(r2.j.reason), r2.text);

// ================================================================ 4. a pasted picture becomes an image
// a 48x32 PNG: an orange square on blue
const PNG = (() => {
  const w = 48, h = 32, raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3, inner = x > 12 && x < 36 && y > 6 && y < 26; raw[o] = inner ? 255 : 40; raw[o + 1] = inner ? 150 : 90; raw[o + 2] = inner ? 40 : 200; }
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const v of b) c = crcT[(c ^ v) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
})();
const imagesBefore = await count(pa, 'image');
const at = await clientOf(pa, [40, 120]);
await pa.mouse.move(at[0], at[1]);
await pa.evaluate((b64) => {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const dt = new DataTransfer(); dt.items.add(new File([bytes], 'shot.png', { type: 'image/png' }));
  document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
}, PNG);
await pa.waitForTimeout(800);
await pa.mouse.move(at[0] + 10, at[1] + 10); await pa.mouse.click(at[0] + 10, at[1] + 10); await pa.waitForTimeout(800);
check("the browser's paste of a picture places an image", (await count(pa, 'image')) === imagesBefore + 1, `${await count(pa, 'image')}`);
await shot(pa, '04-pasted-image.png');
// Ctrl+V with a picture on the system clipboard (one clipboard read)
await pa.evaluate(async (b64) => {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) })]);
}, PNG);
const at2 = await clientOf(pa, [40, 160]);
await pa.mouse.move(at2[0], at2[1]); await pa.keyboard.press('Control+v'); await pa.waitForTimeout(1200);
await pa.mouse.move(at2[0] + 8, at2[1] + 8); await pa.mouse.click(at2[0] + 8, at2[1] + 8); await pa.waitForTimeout(800);
check('Ctrl+V with a picture on the clipboard places an image', (await count(pa, 'image')) === imagesBefore + 2, `${await count(pa, 'image')}`);
await pb.waitForFunction((n) => [...window.CollabEditor.kdoc.items.values()].filter((i) => i.kind === 'image').length === n, imagesBefore + 2, { timeout: 10000 }).catch(() => {});
await pa.keyboard.press('Escape'); await pa.waitForTimeout(200); await pa.keyboard.press('Escape'); await pa.waitForTimeout(300);
check('Bob sees both images live', (await count(pb, 'image')) === imagesBefore + 2, `${await count(pb, 'image')}`);
await shot(pb, '05-bob-sees-images.png');

// ================================================================ 1. copy-paste a symbol, then Update PCB
await pa.evaluate(async () => { await navigator.clipboard.writeText(''); });
const rAt = await clientOf(pa, [60.96, 60.96]);
await pa.mouse.click(rAt[0], rAt[1]); await pa.waitForTimeout(300);
await pa.keyboard.press('Control+c'); await pa.waitForTimeout(500);
const dst = await clientOf(pa, [80, 80]);
await pa.mouse.move(dst[0], dst[1]); await pa.keyboard.press('Control+v'); await pa.waitForTimeout(1000);
await pa.mouse.move(dst[0] + 5, dst[1] + 5); await pa.mouse.click(dst[0] + 5, dst[1] + 5); await pa.waitForTimeout(1500);
const refs = await pa.evaluate(() => [...window.CollabEditor.kdoc.items.values()].filter((i) => i.kind === 'symbol').map((i) => (i.node.find((c) => Array.isArray(c) && c[0] === 'property' && c[1] === 'Reference') || [])[2]));
check('the pasted resistor is R2', refs.length === 2 && refs.includes('R2'), JSON.stringify(refs));
await openPath(pa, 'hub.kicad_pcb');
await pa.mouse.move(760, 420); await pa.keyboard.press('F8');
await pa.waitForSelector('.kd-dialog:has-text("Update PCB from Schematic")', { timeout: 20000 });
await pa.waitForFunction(() => { const b = Array.from(document.querySelectorAll('.kd-dialog button')).find((x) => x.textContent.trim() === 'Update PCB'); return !!b && !b.disabled; }, null, { timeout: 30000 }).catch(() => {});
await pa.waitForTimeout(500);
const report = await pa.locator('.kd-dialog:has-text("Update PCB from Schematic")').innerText();
check('Update PCB adds the pasted R2 with the footprint R1 already uses', /Add R2 \(footprint 'mylib:R_test'\)/.test(report), report.replace(/\s+/g, ' ').slice(0, 400));
check('…and does not say "library not available"', !/library not available/.test(report));
await shot(pa, '06-update-pcb-adds-r2.png');
await pa.locator('.kd-dialog:has-text("Update PCB from Schematic") button:has-text("Update PCB")').click();
await pa.waitForTimeout(800); await pa.keyboard.press('Escape'); await pa.waitForTimeout(300); await pa.keyboard.press('Escape');
await pa.waitForTimeout(800);
check('the board now has R1 and R2', (await count(pa, 'footprint')) === 2, `${await count(pa, 'footprint')}`);

check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close(); await db.end();
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
