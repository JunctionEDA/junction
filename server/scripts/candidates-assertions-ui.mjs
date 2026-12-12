// Layout Candidates and design assertions in real browsers, two people on one board, against a running server.
//
// Alice and Bob share a board with four chips, ten capacitors strewn over it and one routed net.  Three requirements
// carry assertions.  Alice opens Inspect > Requirements..., runs them, and sees each pass or fail with its figure;
// Bob's dialog shows the same outcome from the server.  Alice deletes a track: a moment later the requirement it
// broke is Failed for both, and the strict results route answers 409 (what a CI job gates on).  Then Alice opens
// Tools > Layout Candidates..., generates four, saves two as branches (each branch's board carries that placement,
// the main board is untouched), and applies the best: Bob sees every part move, and one undo takes it back.
//
//   (server as in supply-hdi-ui.mjs)
//   E2E_PG_URL=postgres://postgres@127.0.0.1:55432/collabtest E2E_JWT_SECRET=testsecret [SHOTS=/tmp/shots] node candidates-assertions-ui.mjs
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
const mkUser = async (gid, login, name) => (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [gid, login, name])).rows[0].id;
const aliceId = await mkUser(-9431, 'cand-alice', 'Alice'), bobId = await mkUser(-9432, 'cand-bob', 'Bob');
await db.query('DELETE FROM projects WHERE owner_id = $1', [aliceId]);
const alice = mintJwt(aliceId, 'cand-alice'), bob = mintJwt(bobId, 'cand-bob');
const api = async (who, method, url, body) => { const r = await fetch(BASE + url, { method, headers: { Authorization: `Bearer ${who}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch { /* no body */ } return { status: r.status, json: j }; };

// ---------------------------------------------------------------- the board
let uid = 1;
const U = () => `00000000-0000-4000-8000-${String(uid++).padStart(12, '0')}`;
const prop = (k, v, hide = true) => `(property "${k}" "${v}" (at 0 ${k === 'Reference' ? -1.2 : 1.2} 0) (layer "F.Fab")${hide ? ' (hide yes)' : ''} (uuid "${U()}") (effects (font (size 0.6 0.6) (thickness 0.1))))`;
function chip(ref, x, y) {
  const nets = { 1: 'VCC', 2: 'GND', 3: 'SIG', 6: 'V2', 7: 'GND' }, pads = [];
  for (let i = 0; i < 10; i++) {
    const px = i < 5 ? -2.5 : 2.5, py = i < 5 ? -2 + i : 2 - (i - 5), n = nets[i + 1];
    pads.push(`(pad "${i + 1}" smd rect (at ${px} ${py}) (size 0.8 0.5) (layers "F.Cu" "F.Mask")${n ? ` (net "${n}")` : ''} (uuid "${U()}"))`);
  }
  return `(footprint "Package_SO:TEST-10" (layer "F.Cu") (uuid "${U()}") (at ${x} ${y}) ${prop('Reference', ref, false)} ${prop('Value', 'CHIP')}
    (fp_rect (start -2 -2.6) (end 2 2.6) (stroke (width 0.1) (type solid)) (fill no) (layer "F.SilkS") (uuid "${U()}"))
    (fp_rect (start -3.2 -2.8) (end 3.2 2.8) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd") (uuid "${U()}")) (attr smd) ${pads.join(' ')})`;
}
function cap(ref, x, y, net) {
  const pad = (num, px, n) => `(pad "${num}" smd rect (at ${px} 0) (size 0.6 0.6) (layers "F.Cu" "F.Mask") (net "${n}") (uuid "${U()}"))`;
  return `(footprint "Capacitor_SMD:C_0402_1005Metric" (layer "F.Cu") (uuid "${U()}") (at ${x} ${y}) ${prop('Reference', ref, false)} ${prop('Value', '100n')}
    (fp_rect (start -0.9 -0.45) (end 0.9 0.45) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd") (uuid "${U()}")) (attr smd) ${pad('1', -0.5, 'GND')} ${pad('2', 0.5, net)})`;
}
const seg = (a, b, n) => `(segment (start ${a[0]} ${a[1]}) (end ${b[0]} ${b[1]}) (width 0.25) (layer "F.Cu") (net "${n}") (uuid "${U()}"))`;
const body = [];
const CHIPS = [[15, 20], [37, 50], [59, 20], [81, 50]];
CHIPS.forEach(([x, y], i) => body.push(chip('U' + (i + 1), x, y)));
for (let i = 0; i < 10; i++) body.push(cap('C' + (i + 1), 8 + i * 9, 72 - (i % 3) * 5, i % 2 ? 'VCC' : 'V2'));
// SIG (pin 3 of every chip, at x - 2.5, y) is routed chip to chip, clear of the other pads
for (let i = 0; i + 1 < CHIPS.length; i++) {
  const a = [CHIPS[i][0] - 2.5, CHIPS[i][1]], b = [CHIPS[i + 1][0] - 2.5, CHIPS[i + 1][1]];
  body.push(seg(a, [a[0] - 4, a[1]], 'SIG'), seg([a[0] - 4, a[1]], [a[0] - 4, 35], 'SIG'), seg([a[0] - 4, 35], [b[0] - 4.5, 35], 'SIG'), seg([b[0] - 4.5, 35], [b[0] - 4.5, b[1]], 'SIG'), seg([b[0] - 4.5, b[1]], b, 'SIG'));
}
const boardText = `(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "9.0")
  (general (thickness 1.6)) (paper "A4")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user "F.Silkscreen") (7 "B.SilkS" user "B.Silkscreen") (1 "F.Mask" user) (3 "B.Mask" user) (25 "Edge.Cuts" user) (35 "F.Fab" user) (37 "B.Fab" user) (31 "F.CrtYd" user "F.Courtyard"))
  (setup (pad_to_mask_clearance 0))
  (gr_rect (start 0 0) (end 100 80) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "${U()}"))
  ${body.join('\n  ')}
)
`;
const zip = makeZip([['board.kicad_pcb', boardText], ['board.kicad_pro', '{}']]);
const form = new FormData(); form.append('archive', new Blob([zip], { type: 'application/zip' }), 'project.zip'); form.append('name', 'Candidates demo');
const project = await (await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${alice}` }, body: form })).json();
const doc = project.docs?.find((d) => d.docType === 'kicad_pcb');
check('board uploaded', !!doc, JSON.stringify(project).slice(0, 200));
const pid = project.projectId;
const link = (await api(alice, 'POST', `/api/projects/${pid}/links`, { role: 'editor' })).json;
await api(bob, 'POST', `/api/join/${link.token}`);

const reqs = [
  ['SIG reaches every chip', 'routed SIG\nvias SIG <= 2'],
  ['SIG stays short', 'length SIG <= 250 mm'],
  ['U1 and U3 sit together', 'distance U1 U3 <= 20 mm'],
];
for (const [title, assertion] of reqs) { const r = await api(alice, 'POST', `/api/projects/${pid}/requirements`, { title, assertion }); if (r.status !== 200) check('requirement made: ' + title, false, JSON.stringify(r)); }
const listed = (await api(bob, 'GET', `/api/projects/${pid}/requirements`)).json;
check('the requirements keep their assertions', listed.requirements?.length === 3 && listed.requirements.every((r) => r.assertion && r.result == null), JSON.stringify(listed).slice(0, 300));
const none = await api(bob, 'GET', `/api/projects/${pid}/requirements/results?strict=1`);
check('strict results refuse a project whose assertions never ran', none.status === 409, `${none.status} ${JSON.stringify(none.json).slice(0, 200)}`);

// ---------------------------------------------------------------- the browsers
const browser = await chromium.launch(); const errors = [];
async function open(jwt, scheme) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: scheme });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|fonts\.g|ERR_|40[0-9]|status of 4/.test(m.text())) errors.push(m.text()); });
  await page.goto(`${BASE}/auth/dev?jwt=${jwt}&next=${encodeURIComponent(`/p/${pid}/edit?doc=${doc.docId}`)}`);
  await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.kdoc.items.size >= 14 && window.CollabEditor.ws && window.CollabEditor.ws.readyState === 1, null, { timeout: 60000 });
  await page.waitForFunction(() => window.CollabEditor.engine && window.CollabEditor.engine.hasAnalysis && window.CollabEditor.engine.hasAnalysis('design_assertions'), null, { timeout: 120000 }).catch(() => {});
  return page;
}
const a = await open(alice, 'light'), b = await open(bob, 'dark');
const has = (page, kind) => page.evaluate((k) => !!(window.CollabEditor.engine && window.CollabEditor.engine.hasAnalysis && window.CollabEditor.engine.hasAnalysis(k)), kind);
check('the board engine has both features', await has(a, 'design_assertions') && await has(a, 'layout_candidates'));
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };
const pick = async (page, menu, text) => { await page.click(`#kmenus [data-menu="${menu}"] > button`); await page.locator(`#kmenus [data-menu="${menu}"] .dd >> text="${text}"`).first().click(); };
const clickMm = async (page, x, y) => { const p = await page.evaluate(([x, y]) => window.CollabEditor.api.clientOfMm(x, y), [x, y]); await page.mouse.click(p[0], p[1]); };
const fps = (page) => page.evaluate(() => { const K = window.KiCadCanvas, o = {}; for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'footprint') { let r = ''; for (const p of K.kids(it.node, 'property')) if (p[1] === 'Reference') r = String(p[2]); o[r] = [Math.round(it.x * 1000) / 1000, Math.round(it.y * 1000) / 1000, it.rot || 0]; } return Object.fromEntries(Object.keys(o).sort().map((r) => [r, o[r]])); });
const count = (page, kind) => page.evaluate((k) => { let n = 0; for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === k) n++; return n; }, kind);
const closeDialog = async (page) => { await page.keyboard.press('Escape'); await page.waitForFunction(() => !document.querySelector('.kd-dialog'), null, { timeout: 10000 }).catch(() => {}); };
const results = async () => (await api(bob, 'GET', `/api/projects/${pid}/requirements/results`)).json;

// ---------------------------------------------------------------- assertions
await pick(a, 'inspect', 'Requirements...');
await a.waitForSelector('.kd-dialog >> text="Run Assertions"', { timeout: 30000 });
await a.click('.kd-dialog >> text="Run Assertions"');
await a.waitForFunction(() => /Pass|Fail/.test((document.querySelector('.kd-dialog') || {}).textContent || ''), null, { timeout: 60000 }).catch(() => {});
await a.waitForTimeout(800);
const text1 = await a.locator('.kd-dialog').textContent();
check('Run Assertions shows each requirement pass or fail with its figure', (text1.match(/Pass/g) || []).length >= 2 && /Fail/.test(text1) && /mm/.test(text1), text1.slice(0, 500));
await a.locator('.kd-dialog >> text="SIG stays short"').first().click().catch(() => {}); await a.waitForTimeout(400);
await shot(a, '01-alice-requirements-run');
let res = await results();
const byTitle = (r, t) => (r.assertions || r.requirements || r.results || []).find((x) => x.title === t);
check('the outcome is kept with the requirements: two pass, the distance fails', res.passed === 2 && res.failed === 1, JSON.stringify(res).slice(0, 500));
check('the status follows the check', byTitle(res, 'SIG stays short')?.status === 'met' && byTitle(res, 'U1 and U3 sit together')?.status === 'failed', JSON.stringify(res).slice(0, 500));
await closeDialog(a);

await pick(b, 'inspect', 'Requirements...');
await b.waitForSelector('.kd-dialog >> text="Run Assertions"', { timeout: 30000 });
await b.waitForTimeout(800);
const text2 = await b.locator('.kd-dialog').textContent();
check('Bob sees the same outcome without running anything', (text2.match(/Pass/g) || []).length >= 2 && /Fail/.test(text2), text2.slice(0, 400));
await shot(b, '02-bob-sees-the-results');
await closeDialog(b);

// Alice deletes the middle of the SIG route: "routed SIG" breaks a moment after the edit
const segs0 = await count(a, 'segment');
await clickMm(a, 25, 35); await a.waitForTimeout(300);
await a.keyboard.press('Delete'); await a.waitForTimeout(500);
check('Alice deleted a track', await count(a, 'segment') === segs0 - 1, `${segs0} -> ${await count(a, 'segment')}`);
let broke = null;
for (let i = 0; i < 30 && !broke; i++) { await a.waitForTimeout(500); res = await results(); if (byTitle(res, 'SIG reaches every chip')?.status === 'failed') broke = res; }
check('the edit fails the requirement it broke, with no one asking', !!broke && broke.failed === 2, JSON.stringify(res).slice(0, 500));
await a.waitForTimeout(400);   // the infobar's slide-in
await shot(a, '03-alice-told-what-broke');
const strict = await api(bob, 'GET', `/api/projects/${pid}/requirements/results?strict=1`);
check('the strict route answers 409 for CI', strict.status === 409 && /assertions_failed/.test(JSON.stringify(strict.json)), `${strict.status} ${JSON.stringify(strict.json).slice(0, 200)}`);
await a.keyboard.press('ControlOrMeta+z');
let mended = null;
for (let i = 0; i < 30 && !mended; i++) { await a.waitForTimeout(500); res = await results(); if (byTitle(res, 'SIG reaches every chip')?.status === 'met') mended = res; }
check('undo mends it again', !!mended, JSON.stringify(res).slice(0, 300));

// ---------------------------------------------------------------- candidates
const before = await fps(a);
await a.evaluate(() => window.CollabEditor.selection.clear());
await pick(a, 'tools', 'Layout Candidates...');
await a.waitForSelector('.kd-dialog [data-k="generate"]', { timeout: 30000 });
await a.click('.kd-dialog [data-k="generate"]');
await a.waitForSelector('.kd-dialog .card[data-candidate="A"]', { timeout: 180000 }).catch(() => {});
await a.waitForTimeout(800);
const cards = await a.locator('.kd-dialog .card').evaluateAll((els) => els.map((e) => [e.getAttribute('data-candidate'), e.querySelector('.hd span').textContent, e.querySelector('canvas').width]));
check('four candidates beside the board as it stands, best first', cards.length === 5 && cards[0][0] === 'current' && cards[1][1] === 'score 100' && cards.every((c) => c[2] > 0), JSON.stringify(cards));
check('generating moved nothing', JSON.stringify(await fps(a)) === JSON.stringify(before));
await shot(a, '04-alice-layout-candidates');
const names = cards.slice(1, 3).map((c) => c[0]);
for (const n of names) await a.click(`.kd-dialog [data-k="keep-${n}"]`);
await a.click('.kd-dialog [data-k="branches"]');
await a.waitForFunction((n) => (document.querySelector('.kd-dialog').textContent.match(/Saved as branch/g) || []).length === n, names.length, { timeout: 60000 }).catch(() => {});
await a.waitForTimeout(500);
const br = (await api(alice, 'GET', `/api/projects/${pid}/branches`)).json;
check('two branches were made, named after their candidates', br.branches?.length === 2 && names.every((n) => br.branches.some((x) => x.name === `Layout ${n}`)), JSON.stringify(br.branches?.map((x) => [x.name, x.ahead])));
check('each branch starts one change ahead of main (its placement)', br.branches?.every((x) => x.ahead >= 1), JSON.stringify(br.branches?.map((x) => x.ahead)));
check('saving branches moved nothing on main', JSON.stringify(await fps(a)) === JSON.stringify(before));
await shot(a, '05-alice-saved-branches');
// a branch's board has the parts where the candidate put them
const bdoc = br.branches?.[0]?.docs?.find((d) => d.docType === 'kicad_pcb' || /\.kicad_pcb$/.test(d.path || ''));
if (bdoc) {
  const c = await open2(alice, br.branches[0].projectId, bdoc.docId);
  const there = await fps(c);
  check('the branch board carries the placement', Object.keys(there).length === 14 && Object.keys(there).filter((r) => there[r][0] !== before[r][0] || there[r][1] !== before[r][1]).length >= 10, JSON.stringify(there).slice(0, 300));
  await shot(c, '06-branch-board'); await c.context().close();
} else check('the branch has a board', false, JSON.stringify(br.branches?.[0]).slice(0, 300));

await a.click('.kd-dialog .card[data-candidate="' + cards[1][0] + '"]');
await a.click('.kd-dialog [data-k="apply"]');
await a.waitForTimeout(1500);
const after = await fps(a);
const moved = Object.keys(after).filter((r) => after[r][0] !== before[r][0] || after[r][1] !== before[r][1]).length;
check('Apply to Board places the parts', moved >= 10, `${moved} moved`);
await b.waitForFunction((want) => { const K = window.KiCadCanvas; for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'footprint') for (const p of K.kids(it.node, 'property')) if (p[1] === 'Reference' && p[2] === 'C1') return Math.abs(it.x - want[0]) < 1e-3 && Math.abs(it.y - want[1]) < 1e-3; return false; }, after.C1, { timeout: 20000 }).catch(() => {});
check('Bob sees the same placement', JSON.stringify(await fps(b)) === JSON.stringify(after));
await closeDialog(a);
await shot(a, '07-alice-applied'); await shot(b, '08-bob-sees-the-placement');
await a.mouse.move(700, 450); await a.keyboard.press('ControlOrMeta+z'); await a.waitForTimeout(1200);
check('one undo takes the placement back', JSON.stringify(await fps(a)) === JSON.stringify(before));

check('no errors in the browsers', errors.length === 0, errors.slice(0, 3).join(' | '));
await browser.close(); await db.end();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

async function open2(jwt, projectId, docId) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/auth/dev?jwt=${jwt}&next=${encodeURIComponent(`/p/${projectId}/edit?doc=${docId}`)}`);
  await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.kdoc.items.size >= 14, null, { timeout: 60000 });
  await page.waitForTimeout(800);
  return page;
}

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
