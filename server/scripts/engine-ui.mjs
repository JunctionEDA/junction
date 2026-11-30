// Browser test of KiCad's wasm engine in the real editor (web/domains/pcb/engine), two people in one board.
// Alice has the engine switched on (?engine=wasm), Bob does not.  The engine reads the board once; after that
// every edit, Alice's own, Bob's over the wire and undo, reaches it as one item and never as a reload.  At each
// step the engine's items are checked against the document and its live DRC is compared, marker for marker, with a
// fresh engine that reads the live board's saved text; the first one also with a desktop kicad-cli report when given.
// Setup as autoroute-ui.mjs: local server with KC_DEV_LOGIN=1 and a throwaway database, plus Playwright.
//
//   E2E_PG_URL=… E2E_JWT_SECRET=… [SHOTS=dir] [BOARD=path.kicad_pcb] [REF_REPORT=kicad-cli.json] node engine-ui.mjs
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
process.env.JX_ENGINE_DIR = process.env.JX_ENGINE_DIR || path.join(here, '..', 'static', 'dist', 'pyodide');
const ENG = require(path.join(here, '..', '..', 'tools', 'wasm-engine', 'compare', 'engine.cjs'));

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;
const SHOTS = process.env.SHOTS || '';
const BOARD = process.env.BOARD || path.join(here, '..', '..', 'demos', 'stickhub', 'StickHub.kicad_pcb');
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
if (!ENG.available()) { console.error('no built engine in ' + process.env.JX_ENGINE_DIR + ' (npm run build unpacks it)'); process.exit(2); }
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
const aliceId = await mkUser(-9401, 'engine-alice', 'Alice'), bobId = await mkUser(-9402, 'engine-bob', 'Bob');
await db.query('DELETE FROM projects WHERE owner_id = $1', [aliceId]);
const alice = mintJwt(aliceId, 'engine-alice'), bob = mintJwt(bobId, 'engine-bob');

const boardText = fs.readFileSync(BOARD, 'utf8');
const proPath = BOARD.replace(/\.kicad_pcb$/, '.kicad_pro'), proText = fs.existsSync(proPath) ? fs.readFileSync(proPath, 'utf8') : '{}';
const zip = makeZip([['board.kicad_pcb', boardText], ['board.kicad_pro', proText]]);
const form = new FormData(); form.append('archive', new Blob([zip], { type: 'application/zip' }), 'project.zip'); form.append('name', 'engine-demo');
const created = await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${alice}` }, body: form });
const project = await created.json();
const doc = project.docs?.find((d) => d.docType === 'kicad_pcb');
check('board uploaded', created.status === 200 && !!doc, JSON.stringify(project).slice(0, 200));
const link = await (await fetch(`${BASE}/api/projects/${project.projectId}/links`, { method: 'POST', headers: { Authorization: `Bearer ${alice}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'editor' }) })).json();
await fetch(`${BASE}/api/join/${link.token}`, { method: 'POST', headers: { Authorization: `Bearer ${bob}` } });

const browser = await chromium.launch(); const errors = []; const requests = [];
async function open(jwt, colorScheme, engine) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if ((m.type() === 'error' || /engine/.test(m.text()) && m.type() === 'warning') && !/favicon|fonts\.g|ERR_|40[0-9]|status of 4/.test(m.text())) errors.push(m.text()); });
  if (engine) page.on('request', (r) => requests.push(r.url()));
  await page.goto(`${BASE}/auth/dev?jwt=${jwt}&next=${encodeURIComponent(`/p/${project.projectId}/edit?doc=${doc.docId}${engine ? '&engine=wasm' : ''}`)}`);
  await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.kdoc.items.size > 10 && window.CollabEditor.ws && window.CollabEditor.ws.readyState === 1, null, { timeout: 60000 });
  await page.waitForTimeout(800);
  return page;
}
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };
const stats = (page) => page.evaluate(() => window.CollabEditor.engine.stats());
const engineText = (page) => page.evaluate(() => window.CollabEditor.engine.text());
const liveDrc = (page) => page.evaluate(async () => { const t0 = performance.now(); const r = await window.CollabEditor.engine.drc({}); return r ? { report: r.report, ms: performance.now() - t0 } : null; });
const fresh = await ENG.open();
/** The live engine's report against a fresh engine reading the live board's saved text. */
async function sameAsFresh(page, name) {
  const live = await liveDrc(page);
  if (!live) { check(name, false, 'the engine gave no report'); return null; }
  fresh.load({ 'board.kicad_pcb': await engineText(page), 'board.kicad_pro': proText, 'board.kicad_dru': null });
  const c = ENG.compareReports(fresh.drc().report, live.report, { ratsnestByPos: true });
  check(name, c.identical, `${c.b} markers live, ${c.a} from a fresh load, ${c.same} the same, ${Math.round(live.ms)} ms${c.identical ? '' : ' | ' + [...c.onlyA.slice(0, 2), ...c.onlyB.slice(0, 2)].join(' || ').slice(0, 400)}`);
  return live;
}

const a = await open(alice, 'light', true), b = await open(bob, 'dark', false);
check('the engine is on for Alice only', await a.evaluate(() => window.CollabEditor.engine.enabled()) && !(await b.evaluate(() => window.CollabEditor.engine.enabled())));
const t0 = Date.now();
const synced = await a.evaluate(() => window.CollabEditor.engine.sync());
const s0 = await stats(a);
check('the engine reads the board once', synced === true && s0.phase === 'live' && s0.loads === 1, JSON.stringify({ ...s0, wallMs: Date.now() - t0 }));
check('no cross-origin isolation is needed', await a.evaluate(() => !window.crossOriginIsolated));

// ---- first DRC: against a fresh load, and against the desktop when its report is given
const first = await sameAsFresh(a, 'DRC of the untouched board equals a fresh load');
if (process.env.REF_REPORT && first) {
  const c = ENG.compareReports(JSON.parse(fs.readFileSync(process.env.REF_REPORT, 'utf8')), first.report, { ratsnestByPos: true });
  check('…and equals the desktop kicad-cli report', c.identical, `${c.a} desktop, ${c.b} engine, ${c.same} the same`);
}
// the checks the editor ran before the engine, for the time they take
const ts = await a.evaluate(() => { const P = window.PcbTools, d = window.CollabEditor.kdoc; const t = performance.now(); const m = P.drc(d, P.designSettings(window.CollabEditor.proSettings || null)); return { ms: performance.now() - t, markers: m.length }; });
console.log(`INFO  DRC time: engine ${Math.round(first ? first.ms : 0)} ms, TypeScript ${Math.round(ts.ms)} ms (${ts.markers} markers)`);

// ---- Bob (no engine) edits: removes tracks and moves a footprint; Alice's engine takes them as items
const bobEdit = await b.evaluate(() => {
  const K = window.KiCadCanvas, E = window.CollabEditor, d = E.kdoc, changes = [], gone = [];
  const tracks = [...d.items.values()].filter((it) => it.kind === 'segment').slice(10, 16);
  for (const it of tracks) { changes.push(K.removeChange(it)); gone.push(it.id); }
  const fp = [...d.items.values()].filter((it) => it.kind === 'footprint')[3];
  const at = K.kid(fp.node, 'at'); at[1] = +(at[1] + 0.5).toFixed(6); at[2] = +(at[2] + 0.5).toFixed(6);
  changes.push(K.replaceChange(d, fp));
  E.api.commitChanges(changes, 'engine test');
  return { gone, moved: fp.id, at: [at[1], at[2]] };
});
await a.waitForFunction((ids) => ids.every((id) => !window.CollabEditor.kdoc.items.has(id)), bobEdit.gone, { timeout: 15000 }).catch(() => {});
await a.evaluate(() => window.CollabEditor.engine.sync());
const s1 = await stats(a);
check("the other person's edits reach the engine as items, with no reload", s1.loads === 1 && s1.reloads === 0 && s1.applied >= bobEdit.gone.length + 1 && s1.failed === 0, JSON.stringify(s1));
const goneInEngine = await a.evaluate(async (ids) => { let n = 0; for (const id of ids) if (!(await window.CollabEditor.engine.item(id))) n++; return n; }, bobEdit.gone);
check('the removed tracks are gone from the engine', goneInEngine === bobEdit.gone.length, `${goneInEngine} of ${bobEdit.gone.length}`);
const movedInEngine = await a.evaluate((id) => window.CollabEditor.engine.item(id), bobEdit.moved);
const tr = /\(translate ([-\d.]+) ([-\d.]+)\)/.exec(movedInEngine || '') || /\(at ([-\d.]+) ([-\d.]+)/.exec((movedInEngine || '').replace(/^.*?\(footprint/, ''));
check('the moved footprint is where Bob put it', !!tr && Math.abs(+tr[1] - bobEdit.at[0]) < 1e-5 && Math.abs(+tr[2] - bobEdit.at[1]) < 1e-5, `${tr ? tr[1] + ' ' + tr[2] : 'not found'} vs ${bobEdit.at.join(' ')}`);
await sameAsFresh(a, "DRC after the other person's edits equals a fresh load");

// ---- Alice's own edit, then undo: the engine follows both
const before = await stats(a);
const own = await a.evaluate(() => {
  const K = window.KiCadCanvas, E = window.CollabEditor, d = E.kdoc;
  const via = [...d.items.values()].filter((it) => it.kind === 'via')[5]; const at = K.kid(via.node, 'at'); const was = [at[1], at[2]];
  at[1] = +(at[1] + 0.4).toFixed(6);
  E.api.commitChanges([K.replaceChange(d, via)], 'engine test');
  return { id: via.id, was, now: [at[1], at[2]] };
});
await a.evaluate(() => window.CollabEditor.engine.sync());
const viaNow = await a.evaluate((id) => window.CollabEditor.engine.item(id), own.id);
check("Alice's own edit reaches the engine", new RegExp(`\\(at ${String(own.now[0]).replace('.', '\\.')}0* `).test(viaNow || '') || (viaNow || '').includes(`(at ${own.now[0]} `), (viaNow || '').slice(40, 160));
await sameAsFresh(a, 'DRC after an own edit equals a fresh load');
await a.mouse.move(700, 450); await a.keyboard.press('Control+z');
await a.waitForTimeout(600);
await a.evaluate(() => window.CollabEditor.engine.sync());
await sameAsFresh(a, 'DRC after undo equals a fresh load');
const after = await stats(a);
check('still one load, nothing refused', after.loads === 1 && after.failed === 0 && after.applied > before.applied, JSON.stringify(after));

// ---- the Design Rules Checker dialog runs on the engine and says so; no request goes to the server's kicad-cli
requests.length = 0;
await a.evaluate(() => window.CollabEditor.hotkeys.runKicadAction('runDRC'));
await a.waitForSelector('.kd-dialog');
await a.click('.kd-foot .btn.primary');
await a.waitForFunction(() => /Completed in/.test(document.querySelector('.kd-dialog')?.textContent || ''), null, { timeout: 120000 });
const dlg = await a.textContent('.kd-dialog');
check('the dialog reports the run as the KiCad engine in the browser', /KiCad engine in the browser/.test(dlg), (/Completed in[^.]*\)?/.exec(dlg) || [''])[0].slice(0, 120));
check("no DRC request went to the server", !requests.some((u) => /\/api\/docs\/[^/]+\/drc/.test(u)), requests.filter((u) => /drc/.test(u)).join(' ').slice(0, 200));
await shot(a, '01-drc-dialog-engine');
await a.keyboard.press('Escape'); await a.waitForTimeout(300);
if (await a.locator('.kd-dialog').count()) await a.click('.kd-foot .btn:not(.primary)').catch(() => {});

// ---- zone fill on the engine: Alice fills, Bob receives the same fills
const zonesBefore = await b.evaluate(() => { let n = 0; for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'zone') n++; return n; });
if (zonesBefore) {
  const tf = Date.now();
  await a.evaluate(() => window.CollabEditor.hotkeys.runKicadAction('zoneFillAll'));
  await a.waitForFunction(() => window.CollabEditor.engine.stats().queued === 0, null, { timeout: 120000 });
  await a.waitForTimeout(2500);
  const fillA = await a.evaluate(() => { const K = window.KiCadCanvas, d = window.CollabEditor.kdoc, out = {}; for (const it of d.items.values()) if (it.kind === 'zone') out[it.id] = (K.serializeItem(d, it).match(/\(filled_polygon/g) || []).length; return out; });
  await b.waitForTimeout(1500);
  const fillB = await b.evaluate(() => { const K = window.KiCadCanvas, d = window.CollabEditor.kdoc, out = {}; for (const it of d.items.values()) if (it.kind === 'zone') out[it.id] = (K.serializeItem(d, it).match(/\(filled_polygon/g) || []).length; return out; });
  const total = Object.values(fillA).reduce((x, y) => x + y, 0);
  check('Fill All Zones fills on the engine', total > 0, `${total} filled polygons in ${Object.keys(fillA).length} zones, ${Date.now() - tf} ms with the wait`);
  check('the other person receives the same fills', JSON.stringify(fillA) === JSON.stringify(fillB));
  await sameAsFresh(a, 'DRC after the fill equals a fresh load');
  const s2 = await stats(a);
  check('the fill came back without a reload of the engine', s2.loads === 1 && s2.failed === 0, JSON.stringify(s2));
  await shot(a, '02-filled'); await shot(b, '03-peer-dark');
}

check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | ').slice(0, 400));
await browser.close();
await db.query('DELETE FROM projects WHERE owner_id = $1', [aliceId]);
await db.end();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

function makeZip(entries) {
  const table = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; table[n] = c; }
  const crc32 = (buf) => { let c = -1; for (const x of buf) c = table[(c ^ x) & 0xFF] ^ (c >>> 8); return (c ^ -1) >>> 0; };
  const locals = [], centrals = []; let offset = 0;
  for (const [name, text] of entries) {
    const nameBuf = Buffer.from(name), data = Buffer.from(text), crc = crc32(data);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data); centrals.push(central, nameBuf); offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
