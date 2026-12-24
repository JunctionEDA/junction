// One person, one collaborator (web/domains/pcb/editor/peer-groups.ts).  Alice opens the same board in two tabs and
// bob in one.  Checks, with real editors:
//   1. alice's tab never draws her other tab's pointer, and her Collaborators lists only bob;
//   2. bob's Collaborators lists alice once, active while any of her tabs is in front;
//   3. a tab of alice's in the background is not drawn for bob while another of hers is in front;
//   4. with every tab of hers in the background, bob sees one faded pointer and one "away" row;
//   5. a session that has been in the background for long (awayMs 40 min) is in neither the list nor the canvas;
//   6. an assistant working for alice (client "mcp") still shows, to her and to bob.
// Screenshots go to SHOTS (default: a temp folder).
//
//   E2E_PG_URL=… E2E_JWT_SECRET=… [E2E_BASE=http://127.0.0.1:8099] [DEMO=stickhub] [SHOTS=dir] node own-sessions.mjs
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
const DEMO = process.env.DEMO || 'stickhub';
const DEMOS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../demos');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'own-'));
const SHOTS = process.env.SHOTS || TMP;
fs.mkdirSync(SHOTS, { recursive: true });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(sub, login) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64({ alg: 'HS256', typ: 'JWT' }), b = b64({ sub, login, iat: now, exp: now + 36000 });
  return `${h}.${b}.${crypto.createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url')}`;
}
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL, ssl: false });
await db.connect();
await db.query('DELETE FROM projects WHERE owner_id IN (SELECT id FROM users WHERE github_id IN (-9341, -9342))');
await db.query('DELETE FROM users WHERE github_id IN (-9341, -9342)').catch(() => {});
const mk = async (gid, login, name) => (await db.query('INSERT INTO users (github_id, login, name, email) VALUES ($1, $2, $3, $4) RETURNING id', [gid, login, name, `${login}@example.com`])).rows[0].id;
const alice = await mk(-9341, 'alice', 'Alice'), bob = await mk(-9342, 'bob', 'Bob');
const tokA = jwt(alice, 'alice'), tokB = jwt(bob, 'bob');
const zip = path.join(TMP, 'p.zip');
execSync(`cd "${path.join(DEMOS, DEMO)}" && zip -qr "${zip}" . -i '*.kicad_pro' '*.kicad_sch' '*.kicad_pcb'`);
const form = new FormData(); form.append('name', DEMO); form.append('archive', new Blob([fs.readFileSync(zip)]), 'p.zip');
const projectId = (await (await fetch(BASE + '/api/projects', { method: 'POST', headers: { authorization: `Bearer ${tokA}` }, body: form })).json()).projectId;
await db.query("INSERT INTO permissions (project_id, user_id, role) VALUES ($1, $2, 'editor') ON CONFLICT DO NOTHING", [projectId, bob]);

const browser = await chromium.launch();
const contexts = new Map();
async function open(token, label) {
  let ctx = contexts.get(token);
  if (!ctx) {
    ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    const p0 = await ctx.newPage(); await p0.goto(`${BASE}/auth/dev?jwt=${token}&next=${encodeURIComponent('/api/me')}`); await p0.close();
    contexts.set(token, ctx);
  }
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log(`${label} pageerror: ${e.message}`));
  await page.goto(`${BASE}/p/${projectId}/edit`);
  await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.joinedDocId, null, { timeout: 30000 });
  // the board, for everyone
  await page.evaluate(() => { const E = window.CollabEditor; if (document.body.dataset.editor !== 'pcb') E.api.openDoc(E.api.state.docs.find((d) => d.docType === 'kicad_pcb')); });
  await page.waitForFunction(() => document.body.dataset.editor === 'pcb' && window.CollabEditor.kdoc && window.CollabEditor.joinedDocId, null, { timeout: 30000 });
  await page.evaluate(() => window.CollabEditor.api.dispatchAction({ type: 'action', id: 'tab-peers' }));
  await page.waitForTimeout(800);
  return page;
}
// Put a tab in the background (or bring it back) the way a browser does: visibilityState and its event.
const setHidden = (page, hidden) => page.evaluate((hidden) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);
async function wiggle(page, x, y) {
  const box = await page.locator('#stage, #world, canvas').first().boundingBox();
  const bx = box ? box.x + box.width * x : 400, by = box ? box.y + box.height * y : 300;
  for (let i = 0; i < 6; i++) { await page.mouse.move(bx + i * 6, by + i * 3); await page.waitForTimeout(30); }
}
// What a page shows: its Collaborators rows (here and elsewhere) and the pointers on its canvas.
const shows = (page) => page.evaluate(() => {
  const E = window.CollabEditor, peers = E.api.store.get().peers;
  const cursors = [...document.querySelectorAll('#peerCursorG .peer-cursor')].map((g) => ({ label: (g.textContent || '').trim(), faded: g.style.opacity !== '' }));
  return { rows: peers.list.map((p) => `${p.name}${p.activity ? ' · ' + p.activity : ''}`), elsewhere: (peers.elsewhere || []).map((p) => p.name), cursors, pane: (document.querySelector('#peers')?.textContent || '').replace(/\s+/g, ' ').trim() };
});

const checks = [];
const check = (name, ok, got) => { checks.push(ok); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : '  got: ' + JSON.stringify(got)}`); };
const named = (list, who) => list.filter((s) => s.startsWith(who)).length;
const cursorsOf = (s, who) => s.cursors.filter((c) => c.label.startsWith(who));

const A1 = await open(tokA, 'alice-1'), A2 = await open(tokA, 'alice-2'), B = await open(tokB, 'bob');
await wiggle(A1, 0.3, 0.4); await wiggle(A2, 0.6, 0.5); await wiggle(B, 0.5, 0.6);
await B.waitForTimeout(1200);

// 1. alice does not see herself
let a1 = await shows(A1), a2 = await shows(A2), b = await shows(B);
check('alice tab 1 draws no pointer of her own', cursorsOf(a1, 'Alice').length === 0, a1.cursors);
check('alice tab 2 draws no pointer of her own', cursorsOf(a2, 'Alice').length === 0, a2.cursors);
check('alice tab 1 lists only bob', a1.rows.length === 1 && named(a1.rows, 'Bob') === 1 && a1.elsewhere.length === 0, a1);
check('alice sees bob\'s pointer', cursorsOf(a1, 'Bob').length === 1, a1.cursors);
// 2. bob sees one alice
check('bob lists alice once (two tabs open)', named(b.rows, 'Alice') === 1 && b.rows.length === 1, b.rows);
check('bob draws one alice pointer, the tab she moved in last', cursorsOf(b, 'Alice').length === 1, b.cursors);
check('bob\'s Collaborators pane shows alice once', (b.pane.match(/Alice/g) || []).length === 1, b.pane);
await A1.screenshot({ path: path.join(SHOTS, '01-alice-own-tab.png') });
await B.screenshot({ path: path.join(SHOTS, '02-bob-two-alice-tabs.png') });

// 3. alice's first tab goes to the background: bob draws only the tab in front
await setHidden(A1, true); await wiggle(A2, 0.55, 0.45); await B.waitForTimeout(800);
b = await shows(B);
check('bob: one alice pointer while one of her tabs is in front', cursorsOf(b, 'Alice').length === 1 && !cursorsOf(b, 'Alice')[0].faded, b.cursors);
check('bob: alice listed once and not away', b.rows.length === 1 && !/away/.test(b.rows[0]), b.rows);
await B.screenshot({ path: path.join(SHOTS, '03-bob-one-tab-in-background.png') });

// 4. both tabs in the background: one faded pointer, one "away" row
await setHidden(A2, true); await B.waitForTimeout(800);
b = await shows(B);
check('bob: one faded alice pointer when all her tabs are away', cursorsOf(b, 'Alice').length === 1 && cursorsOf(b, 'Alice')[0].faded, b.cursors);
check('bob: alice listed once as away', b.rows.length === 1 && /away/.test(b.rows[0]), b.rows);
await B.screenshot({ path: path.join(SHOTS, '04-bob-alice-away.png') });

// 5. alice closes both tabs; a session of hers left in the background 40 minutes ago is gone for bob
await A1.close(); await A2.close(); await B.waitForTimeout(800);
const docId = await B.evaluate(() => window.CollabEditor.joinedDocId);
const ctxA = contexts.get(tokA);
const raw = await ctxA.newPage(); await raw.goto(`${BASE}/api/me`);
async function rawSession(id, client, state) {
  await raw.evaluate(async ({ docId, id, client, state }) => {
    const r = await fetch('/api/ws-ticket').then((x) => x.ok ? x.json() : {}).catch(() => ({}));
    await new Promise((resolve) => {
      const s = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
      (window.__raw = window.__raw || []).push(s);
      s.onopen = () => s.send(JSON.stringify({ type: 'hello', proto: 1, token: r.token || '', clientId: id, linkToken: null, client, ...(client === 'mcp' ? { agent: 'Claude' } : {}) }));
      s.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.type === 'hello_ok') s.send(JSON.stringify({ type: 'join_doc', docId }));
        if (m.type === 'doc_info') { s.send(JSON.stringify({ type: 'presence', docId, state })); resolve(); }
      };
    });
  }, { docId, id, client, state });
}
const cur = await B.evaluate(() => { const E = window.CollabEditor, m = E.lastPresenceMm || [100, 100]; return [Math.round((m[0] + 8) * E.IU), Math.round((m[1] + 5) * E.IU)]; });
await rawSession('web-tab-left-open', 'web', { cursor: cur, away: true, awayMs: 40 * 60_000 });
await B.waitForTimeout(1200);
b = await shows(B);
check('bob: a tab left in the background 40 min ago is not listed', named(b.rows, 'Alice') === 0, b.rows);
check('bob: and its pointer is not drawn', cursorsOf(b, 'Alice').length === 0, b.cursors);

// 6. an assistant working for alice is its own collaborator
await rawSession('mcp-agent', 'mcp', { cursor: cur, activity: 'Running checks' });
await B.waitForTimeout(1200);
b = await shows(B);
check('bob: alice\'s assistant shows', b.rows.some((r) => /Alice \(Claude\)/.test(r)), b.rows);
const A3 = await open(tokA, 'alice-3'); await A3.waitForTimeout(1500);
const a3 = await shows(A3);
check('alice: her own assistant still shows to her', a3.rows.some((r) => /Alice \(Claude\)/.test(r)), a3.rows);
check('alice: her left-open background tab does not', named(a3.rows.filter((r) => !/Claude/.test(r)), 'Alice') === 0, a3.rows);
await B.screenshot({ path: path.join(SHOTS, '05-bob-assistant-not-merged.png') });

const ok = checks.every(Boolean);
console.log(`${checks.filter(Boolean).length}/${checks.length} checks passed; screenshots in ${SHOTS}`);
await browser.close();
await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
await db.end();
process.exit(ok ? 0 : 1);
