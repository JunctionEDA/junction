// Browser test: a view-only person (a viewer, a guest, someone spectating) selects wires and labels in a schematic
// the way KiCad's selection tool does on a read-only document: the click selects and the selection is drawn; a drag
// from a wire draws a selection box and moves nothing.
// Needs a local server with KC_DEV_LOGIN=1 on a throwaway database, and Playwright.
//
//   E2E_PG_URL=… E2E_JWT_SECRET=… [E2E_BASE=http://127.0.0.1:8099] [SHOTS=/some/dir] node viewer-select-ui.mjs
//
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { chromium } = createRequire(import.meta.url)('playwright');
const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
const DEMOS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../demos');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-select-'));
const SHOTS = process.env.SHOTS || '';
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(sub, login) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64({ alg: 'HS256', typ: 'JWT' }), b = b64({ sub, login, iat: now, exp: now + 36000 });
  return `${h}.${b}.${crypto.createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url')}`;
}
async function api(token, p, opts = {}) {
  const r = await fetch(BASE + p, { ...opts, headers: { authorization: `Bearer ${token}`, ...(opts.json ? { 'content-type': 'application/json' } : {}) }, body: opts.json ? JSON.stringify(opts.json) : opts.body });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
}

pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL, ssl: false });
await db.connect();
const GH = [-9301, -9302];
const cleanup = async () => {
  await db.query('DELETE FROM projects WHERE owner_id IN (SELECT id FROM users WHERE github_id = ANY($1))', [GH]);
  await db.query('DELETE FROM users WHERE github_id = ANY($1)', [GH]).catch((e) => console.warn('cleanup: ' + e.message));
};
await cleanup();
const mk = async (gh, login, name) => { const id = (await db.query('INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) RETURNING id', [gh, login, name])).rows[0].id; return { id, login, token: jwt(id, login) }; };
const owner = await mk(-9301, 'vs-owner', 'Owner'), viewer = await mk(-9302, 'vs-viewer', 'Viewer');

const zip = path.join(TMP, 'p.zip');
execSync(`cd "${path.join(DEMOS, 'ecc83')}" && zip -qr "${zip}" . -i '*.kicad_pro' '*.kicad_sch' '*.kicad_pcb'`);
const f = new FormData(); f.append('name', 'Viewer select'); f.append('archive', new Blob([fs.readFileSync(zip)]), 'p.zip');
const P = (await api(owner.token, '/api/projects', { method: 'POST', body: f })).body.projectId;
check('project uploaded', !!P);
check('viewer invited', (await api(owner.token, `/api/projects/${P}/invites`, { method: 'POST', json: { login: viewer.login, role: 'viewer' } })).status === 200);

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1 });
await ctx.addInitScript(() => { try { localStorage.setItem('kui.tutorial.done', '1'); } catch (e) { /* no storage */ } });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto(`${BASE}/auth/dev?jwt=${viewer.token}&next=${encodeURIComponent(`/p/${P}/edit`)}`);
await page.waitForFunction(() => { const E = window.CollabEditor; return !!(E && E.kdoc && E.ws && E.ws.readyState === 1 && E.joinedDocId && E.DOC_TYPE === 'kicad_sch'); }, null, { timeout: 30000 });
await page.waitForTimeout(500);
await page.keyboard.press('Escape').catch(() => {});
check('the viewer is view-only', await page.evaluate(() => !!window.CollabEditor.viewOnly));

const clientOf = (mm) => page.evaluate(([x, y]) => {
  const E = window.CollabEditor, a = E.api.worldMm({ clientX: 0, clientY: 0 }), b = E.api.worldMm({ clientX: 1000, clientY: 1000 });
  return [(x - a[0]) / (b[0] - a[0]) * 1000, (y - a[1]) / (b[1] - a[1]) * 1000];
}, mm);
const schSel = () => page.evaluate(() => (window.CollabTools.sch.state.sel || null));
// a wire well inside the view, long enough to click its middle; and a label
const pick = (kind) => page.evaluate((kind) => {
  const E = window.CollabEditor, r = document.getElementById('stage').getBoundingClientRect();
  const a = E.api.worldMm({ clientX: r.left + 80, clientY: r.top + 80 }), b = E.api.worldMm({ clientX: r.right - 80, clientY: r.bottom - 80 });
  const inView = (p) => p[0] > a[0] && p[0] < b[0] && p[1] > a[1] && p[1] < b[1];
  for (const it of E.kdoc.items.values()) {
    if (it.kind !== kind) continue;
    const n = it.node;
    if (kind === 'wire') {
      const pts = n.find((k) => Array.isArray(k) && k[0] === 'pts'); const xy = pts.filter((k) => Array.isArray(k) && k[0] === 'xy').map((k) => [+k[1], +k[2]]);
      const len = Math.hypot(xy[1][0] - xy[0][0], xy[1][1] - xy[0][1]); const mid = [(xy[0][0] + xy[1][0]) / 2, (xy[0][1] + xy[1][1]) / 2];
      if (len > 5 && inView(mid)) return { id: it.id, at: mid, xy };
    } else {
      const at = n.find((k) => Array.isArray(k) && k[0] === 'at'); const p = [+at[1], +at[2]];
      if (inView(p)) return { id: it.id, at: p };
    }
  }
  return null;
}, kind);

const wire = await pick('wire');
check('a wire is in view', !!wire);
if (wire) {
  const at = await clientOf(wire.at);
  await page.mouse.move(at[0], at[1]); await page.mouse.down(); await page.mouse.up(); await page.waitForTimeout(300);
  check('a click on a wire selects it', (await schSel()) === wire.id, String(await schSel()));
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '01-viewer-wire-selected.png') });
  // a drag from the selected wire: nothing moves (a selection box instead)
  const before = JSON.stringify(wire.xy);
  await page.mouse.move(at[0], at[1]); await page.mouse.down();
  for (let i = 1; i <= 8; i++) { await page.mouse.move(at[0] + 10 * i, at[1] + 6 * i); await page.waitForTimeout(16); }
  await page.mouse.up(); await page.waitForTimeout(300);
  const after = await page.evaluate((id) => { const n = window.CollabEditor.kdoc.items.get(id).node; const pts = n.find((k) => Array.isArray(k) && k[0] === 'pts'); return JSON.stringify(pts.filter((k) => Array.isArray(k) && k[0] === 'xy').map((k) => [+k[1], +k[2]])); }, wire.id);
  check('a drag from the wire moves nothing', after === before, `${before} -> ${after}`);
}
const label = await pick('label') || await pick('global_label') || await pick('hierarchical_label');
if (label) {
  const at = await clientOf(label.at);
  await page.mouse.move(at[0] + 2, at[1] - 2); await page.mouse.down(); await page.mouse.up(); await page.waitForTimeout(300);
  check('a click on a label selects it', (await schSel()) === label.id, String(await schSel()));
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '02-viewer-label-selected.png') });
}
// Delete does nothing for a viewer
await page.keyboard.press('Delete'); await page.waitForTimeout(300);
if (label) check('Delete leaves the label', await page.evaluate((id) => window.CollabEditor.kdoc.items.has(id), label.id));
check('no page errors', !errors.length, errors.join(' | '));

await browser.close();
await cleanup(); await db.end();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
