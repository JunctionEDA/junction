// Browser test of Inspect > Signal Integrity's Waveform, Eye / Channel and DDR Timing pages in the real editor: a
// routed board is uploaded, a net is simulated in time (reflections and crosstalk), the eye of a fast net is drawn
// against its mask, and the DDR page checks a memory bus's timing (a second board, DDR_BOARD).
// Setup as integrity-ui.mjs: local server with KC_DEV_LOGIN=1 and a throwaway database, plus Playwright.
//
//   E2E_PG_URL=… E2E_JWT_SECRET=… BOARD=a.kicad_pcb [WAVE_NET=USB_D+] [EYE_NET=USB_D+] [DDR_BOARD=b.kicad_pcb] [SHOTS=dir] node si-analysis-ui.mjs
//
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import pg from 'pg';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;
const SHOTS = process.env.SHOTS || '', BOARD = process.env.BOARD || '', DDR_BOARD = process.env.DDR_BOARD || '';
const WAVE_NET = process.env.WAVE_NET || 'USB_D+', EYE_NET = process.env.EYE_NET || WAVE_NET;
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
function makeZip(entries) {
  const table = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; table[n] = c; }
  const crc32 = (buf) => { let c = -1; for (const x of buf) c = table[(c ^ x) & 0xFF] ^ (c >>> 8); return (c ^ -1) >>> 0; };
  const locals = [], centrals = []; let off = 0;
  for (const [name, text] of entries) {
    const data = Buffer.from(text, 'utf8'), comp = zlib.deflateRawSync(data), nm = Buffer.from(name, 'utf8'), crc = crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nm.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nm, comp); centrals.push(ch, nm); off += 30 + nm.length + comp.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL, ssl: false });
await db.connect();
const userId = (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [-9402, 'si-bob', 'Bob'])).rows[0].id;
await db.query('DELETE FROM projects WHERE owner_id = $1', [userId]);
const jwt = mintJwt(userId, 'si-bob');

async function upload(file, name) {
  const pro = file.replace(/\.kicad_pcb$/, '.kicad_pro');
  const zip = makeZip([['board.kicad_pcb', fs.readFileSync(file, 'utf8')], ['board.kicad_pro', fs.existsSync(pro) ? fs.readFileSync(pro, 'utf8') : '{}']]);
  const form = new FormData(); form.append('archive', new Blob([zip], { type: 'application/zip' }), 'project.zip'); form.append('name', name);
  const res = await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${jwt}` }, body: form });
  const project = await res.json(); const doc = project.docs?.find((d) => d.docType === 'kicad_pcb');
  check(`${path.basename(file)} uploaded`, res.status === 200 && !!doc, JSON.stringify(project).slice(0, 200));
  return { project, doc };
}

const browser = await chromium.launch(); const errors = [];
const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error' && !/favicon|fonts\.g|ERR_|40[0-9]|status of 4/.test(m.text())) errors.push(m.text()); });
page.on('response', (r) => { if (r.status() >= 500) errors.push(`${r.status()} ${r.url()}`); });
const openEditor = async ({ project, doc }) => {
  await page.goto(`${BASE}/auth/dev?jwt=${jwt}&next=${encodeURIComponent(`/p/${project.projectId}/edit?doc=${doc.docId}`)}`);
  await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.kdoc.items.size > 10 && window.CollabEditor.ws && window.CollabEditor.ws.readyState === 1, null, { timeout: 90000 });
  await page.waitForTimeout(1500);
};
const shot = async (name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };
const openSi = async () => {
  await page.click('#kmenus [data-menu="inspect"] > button');
  await page.locator('#kmenus [data-menu="inspect"] .dd').getByText('Signal Integrity', { exact: false }).first().click();
  await page.waitForFunction(() => { const t = document.querySelector('.si-summary'); return t && !/Checking|Run the check/.test(t.textContent || ''); }, null, { timeout: 90000 });
};
const tab = (label) => page.locator('.pd-tab', { hasText: label }).click();
const pick = (key, v) => page.evaluate(([k, val]) => { const s = document.querySelector(`k-select[data-k="${k}"]`); if (!s) return null; s.value = val; s.dispatchEvent(new Event('change', { bubbles: true })); return s.value; }, [key, v]);
const run = () => page.locator('.kd-foot button', { hasText: /^Run$/ }).click();
const textOf = (sel) => page.evaluate((s) => Array.from(document.querySelectorAll(s)).map((e) => e.textContent).join(' | '), sel);

const main = await upload(BOARD, 'si-analysis');
await openEditor(main);
await openSi();
const tabs = await page.locator('.pd-tab').allTextContents();
check('the dialog has the four pages', ['Return Path and Stubs', 'Waveform', 'Eye / Channel', 'DDR Timing'].every((t) => tabs.includes(t)), tabs.join(', '));

// ---------------------------------------------------------------- Waveform
await tab('Waveform');
check(`${WAVE_NET} is offered among the routed nets`, (await pick('w-net', WAVE_NET)) === WAVE_NET);
await run();
await page.waitForFunction(() => /Clean edges|Needs work/.test(document.body.textContent || '') && document.querySelectorAll('svg polyline, svg path').length > 4, null, { timeout: 120000 });
const wave = await textOf('[data-k="w-rx"] tbody tr');
check('each receiver gets a delay, overshoot and ringback', /ns/.test(wave) || (await page.locator('[data-k="w-rx"] tbody tr').count()) > 0, wave.slice(0, 200));
const plots = await page.evaluate(() => Array.from(document.querySelectorAll('.kd-body svg')).filter((s) => s.getBoundingClientRect().width > 200).length);
check('the waveform is plotted', plots >= 1, `${plots} plots`);
const wsec = await page.locator('[data-k="w-sections"] tbody tr').count();
check('the net is listed section by section', wsec > 0 && /Ω/.test(await textOf('[data-k="w-sections"] tbody tr')), `${wsec} sections`);
await shot('01-waveform');
await page.locator('[data-k="w-sections"]').scrollIntoViewIfNeeded(); await shot('01b-waveform-sections');

// ---------------------------------------------------------------- Eye / Channel
await tab('Eye / Channel');
check(`${EYE_NET} can be chosen for the eye`, (await pick('c-net', EYE_NET)) === EYE_NET);
await run();
await page.waitForFunction(() => /Passes the mask|Fails the mask/.test(document.body.textContent || ''), null, { timeout: 120000 });
const eyeText = await page.evaluate(() => document.body.textContent.match(/(Passes|Fails) the mask[^]{0,300}/)?.[0] || '');
check('the eye is measured against the interface mask', /mV/.test(eyeText) && /UI/.test(eyeText), eyeText.slice(0, 200));
const eyeSvg = await page.evaluate(() => Array.from(document.querySelectorAll('.kd-body svg')).map((x) => x.textContent || '').find((t) => /eye at/.test(t)) || '');
check('the eye plot has its title, axes and mask legend', /eye at/.test(eyeSvg) && /Time from the bit centre/.test(eyeSvg) && /Mask \d/.test(eyeSvg), eyeSvg.slice(0, 160));
const csec = await page.locator('[data-k="c-sections"] tbody tr').count();
check('the channel is listed section by section', csec > 0, `${csec} sections`);
await page.locator('.kd-body svg').filter({ hasText: 'eye at' }).first().scrollIntoViewIfNeeded(); await shot('02-eye');
await page.locator('[data-k="c-sections"]').scrollIntoViewIfNeeded(); await shot('02b-eye-sections');

// ---------------------------------------------------------------- DDR Timing
if (DDR_BOARD) {
  await page.locator('.kd-foot button', { hasText: /^Close$/ }).click();
  const ddr = await upload(DDR_BOARD, 'si-ddr');
  await openEditor(ddr);
  await openSi();
  await tab('DDR Timing');
  await run();
  await page.waitForFunction(() => /Timing met|Timing fails/.test(document.body.textContent || ''), null, { timeout: 120000 });
  const rows = await page.locator('[data-k="d-checks"] tbody tr').count(), nrows = await page.locator('[data-k="d-nets"] tbody tr').count();
  check('the memory bus is found and its timing checked', rows > 0 && nrows > 10, `${rows} checks, ${nrows} nets`);
  await shot('03-ddr-timing');
}

check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
await browser.close(); await db.end();
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
