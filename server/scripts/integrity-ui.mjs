// Browser test of Inspect > Signal Integrity... and Inspect > Power Integrity (DC Drop)... in the real editor: a
// routed and poured four-layer board is uploaded, the signal integrity check runs on its fast nets and marks the
// findings on the canvas, a line rate that makes its via stubs too long brings a backdrill plan that the dialog sets
// on the vias (one commit, stored: a reload still has it, and the drill files carry a backdrill file), and the power
// integrity dialog solves a supply net and draws its voltage drop and current density over the board.
// Setup as github-ui.mjs: local server with KC_DEV_LOGIN=1 and a throwaway database, plus Playwright.
//
//   E2E_PG_URL=… E2E_JWT_SECRET=… BOARD=path/to/board.kicad_pcb [SUPPLY=+3.3V] [SHOTS=/some/dir] node integrity-ui.mjs
//
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import pg from 'pg';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;
const SHOTS = process.env.SHOTS || '', BOARD = process.env.BOARD || '', SUPPLY = process.env.SUPPLY || '+3.3V';
if (!SECRET || !PG_URL || !BOARD) { console.error('E2E_JWT_SECRET, E2E_PG_URL and BOARD are required.'); process.exit(2); }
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
const userId = (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [-9401, 'si-alice', 'Alice'])).rows[0].id;
await db.query('DELETE FROM projects WHERE owner_id = $1', [userId]);
const jwt = mintJwt(userId, 'si-alice');

const pro = BOARD.replace(/\.kicad_pcb$/, '.kicad_pro');
const zip = makeZip([['board.kicad_pcb', fs.readFileSync(BOARD, 'utf8')], ['board.kicad_pro', fs.existsSync(pro) ? fs.readFileSync(pro, 'utf8') : '{}']]);
const form = new FormData(); form.append('archive', new Blob([zip], { type: 'application/zip' }), 'project.zip'); form.append('name', 'integrity-test');
const created = await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${jwt}` }, body: form });
const project = await created.json();
const doc = project.docs?.find((d) => d.docType === 'kicad_pcb');
check('board uploaded', created.status === 200 && !!doc, JSON.stringify(project).slice(0, 200));

const browser = await chromium.launch(); const errors = [];
const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error' && !/favicon|fonts\.g|ERR_|40[0-9]|status of 4/.test(m.text())) errors.push(m.text()); });
const openEditor = async () => {
  await page.goto(`${BASE}/auth/dev?jwt=${jwt}&next=${encodeURIComponent(`/p/${project.projectId}/edit?doc=${doc.docId}`)}`);
  await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.kdoc.items.size > 10 && window.CollabEditor.ws && window.CollabEditor.ws.readyState === 1, null, { timeout: 90000 });
  await page.waitForTimeout(1500);
};
const shot = async (name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };
const menu = async (label) => {
  await page.click('#kmenus [data-menu="inspect"] > button');
  const entry = page.locator('#kmenus [data-menu="inspect"] .dd').getByText(label, { exact: false }).first();
  return entry;
};
const dialogTitle = () => page.locator('.kd-title span').last().textContent();
const backdrilled = () => page.evaluate(() => { let n = 0; for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'via' && JSON.stringify(it.node).match(/"(backdrill|tertiary_drill)"/)) n++; return n; });

await openEditor();

// ---------------------------------------------------------------- Signal Integrity
let entry = await menu('Signal Integrity');
check('Inspect offers Signal Integrity…', await entry.count() === 1);
await shot('01-inspect-menu');
await entry.click();
await page.waitForFunction(() => { const t = document.querySelector('.si-summary'); return t && !/Checking|Run the check/.test(t.textContent || ''); }, null, { timeout: 60000 });
const t1 = await page.evaluate(() => Array.from(document.querySelectorAll('.kd-title')).map((e) => e.textContent.trim()).join('|'));
check('the Signal Integrity dialog opens and runs', /Signal Integrity/.test(t1), t1);
const summary = await page.locator('.si-summary').textContent();
check('it reports the fast nets and their reference plane', /over a solid reference plane/.test(summary || ''), (summary || '').slice(0, 200));
const netRows = await page.locator('[data-k="si-nets"] tbody tr').count(), findRows = await page.locator('[data-k="si-findings"] tbody tr').count();
check('nets and findings are listed', netRows > 0 && findRows > 0, `${netRows} nets, ${findRows} findings`);
await shot('02-signal-integrity');
await page.locator('[data-k="si-findings"] tbody tr').first().click();
await page.waitForTimeout(800);
await shot('03-finding-on-canvas');

// a line rate that makes the board's via stubs too long: a backdrill plan, carried out by the dialog
await page.fill('[data-k="rate"] input, input[data-k="rate"]', '10');
await page.locator('.kd-foot button', { hasText: /^Run$/ }).click();
await page.waitForTimeout(1500);
const drillRows = await page.locator('[data-k="si-drills"] tbody tr').count();
check('a 10 Gb/s line rate plans backdrills for the long stubs', drillRows > 0, `${drillRows} planned`);
await shot('04-backdrill-plan');
const before = await backdrilled();
const apply = page.locator('.kd-foot button', { hasText: 'Backdrill Vias' });
check('Backdrill Vias is offered', await apply.isEnabled());
await apply.click();
await page.waitForTimeout(1500);
const after = await backdrilled();
check('the vias get their backdrill', after > before && after >= Math.min(drillRows, 1), `${before} -> ${after}`);
const left = await page.locator('[data-k="si-drills"] tbody tr').count();
check('the check run again plans nothing more for them', left < drillRows, `${drillRows} -> ${left}`);
await shot('05-backdrilled');
const files = await page.evaluate(async () => {
  const f = window.KiCadFab; const doc = window.CollabEditor.kdoc;
  return f.drillFiles({ doc, setup: null, projectName: 'board' }, {}).map((x) => ({ name: x.name, backdrill: /BackDrill|Backdrill stub/.test(x.text) }));
});
check('the drill files carry a backdrill file', files.some((x) => /Backdrills_Drill/.test(x.name) && x.backdrill), files.map((x) => x.name).join(', '));
await page.locator('.kd-foot button', { hasText: /^Close$/ }).click();

// ---------------------------------------------------------------- Power Integrity
entry = await menu('Power Integrity');
check('Inspect offers Power Integrity (DC Drop)…', await entry.count() === 1);
await entry.click();
await page.waitForFunction(() => { const s = document.querySelector('k-select[data-k="net"]'); return s && s.options.length > 1; }, null, { timeout: 60000 });
const pick = (key, v) => page.evaluate(([k, val]) => { const s = document.querySelector(`k-select[data-k="${k}"]`); s.value = val; s.dispatchEvent(new Event('change', { bubbles: true })); return s.value; }, [key, v]);
check(`${SUPPLY} is offered among the supply nets`, (await pick('net', SUPPLY)) === SUPPLY);
await page.locator('.kd-foot button', { hasText: /^Run$/ }).click();
await page.waitForFunction(() => Array.from(document.querySelectorAll('.pd-box')).some((b) => /Worst load/.test(b.textContent || '')), null, { timeout: 120000 });
const piText = await page.evaluate(() => Array.from(document.querySelectorAll('.pd-box')).map((b) => b.textContent).join(' | '));
check(`${SUPPLY} is solved: worst load, densest current, power lost`, /Worst load/.test(piText) && /Densest current/.test(piText) && /lost in the copper/.test(piText), piText.slice(0, 300));
check('the map is drawn in the dialog', await page.locator('.pd-box svg rect').count() > 20);
const loads = await page.locator('[data-k="pi-loads"] tbody tr').count();
check('the loads are listed', loads > 0, `${loads}`);
await shot('06-power-integrity-drop');
await pick('what', 'density');
await page.waitForTimeout(800);
await shot('07-power-integrity-density');
await page.locator('[data-k="pi-loads"] tbody tr').first().click();
await page.waitForTimeout(800);
await shot('08-worst-load');
await page.locator('.kd-foot button', { hasText: /^Close$/ }).click();

// ---------------------------------------------------------------- stored
await openEditor();
check('the backdrills are stored (still there after a reload)', (await backdrilled()) === after, `${after}`);
check('no errors in the page', errors.length === 0, errors.slice(0, 5).join(' / '));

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
