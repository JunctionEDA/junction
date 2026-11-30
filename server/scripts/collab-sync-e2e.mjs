// The live-collaboration improvements of 2026-11-30, checked with two people in two real browsers.
// Alice and Bob open the same schematic.
//
//   1. Save status: Alice's edit says "Saved" in the status bar once the server has it.
//   2. Offline edits: Alice's connection drops (her socket is closed and new ones are refused). Her edits
//      say "N edits not sent" and wait in IndexedDB. Meanwhile Bob edits too.
//   3. Quick rejoin: Alice's connection comes back. She rejoins from her last seq (an `ops` tail, not a
//      snapshot). Bob's edit reaches her, and hers reach Bob.
//   4. Unsent edits outlive the tab: Alice goes offline again, edits, and closes the tab. A new tab of hers
//      offers the edits and sends them on request. Bob gets them, sent once only.
//   5. Presence: Alice's tool shows beside her name on Bob's canvas and in his Collaborators list. Her tab
//      going to the background shows her as away.
//   6. Typing: Alice typing in a property shows "Alice is editing" on that row for Bob. Bob typing while
//      Alice changes the same property keeps Bob's draft and says the value changed underneath.
//
//   E2E_PG_URL=… E2E_JWT_SECRET=… [E2E_BASE=http://127.0.0.1:8099] [SHOTS=dir] node collab-sync-e2e.mjs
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
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL, SHOTS = process.env.SHOTS || '';
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
const DEMOS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../demos');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'csync-'));
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(sub, login) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64({ alg: 'HS256', typ: 'JWT' }), b = b64({ sub, login, iat: now, exp: now + 36000 });
  return `${h}.${b}.${crypto.createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url')}`;
}
let pass = 0, fail = 0;
const check = (name, ok, extra) => { if (ok) { pass++; console.log(`  ok   ${name}`); } else { fail++; console.log(`  FAIL ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ''}`); } };
const until = async (fn, ms = 10000, step = 100) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await fn()) return true; } catch (e) { /* not yet */ } await new Promise((r) => setTimeout(r, step)); } return false; };

pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL, ssl: false });
await db.connect();
await db.query('DELETE FROM projects WHERE owner_id IN (SELECT id FROM users WHERE github_id IN (-9441, -9442))');
await db.query('DELETE FROM users WHERE github_id IN (-9441, -9442)').catch(() => {});
const mk = async (gid, login, name) => (await db.query('INSERT INTO users (github_id, login, name, email) VALUES ($1, $2, $3, $4) RETURNING id', [gid, login, name, `${login}@example.com`])).rows[0].id;
const alice = await mk(-9441, 'alice', 'Alice'), bob = await mk(-9442, 'bob', 'Bob');
const tokA = jwt(alice, 'alice'), tokB = jwt(bob, 'bob');
const zip = path.join(TMP, 'p.zip');
execSync(`cd "${path.join(DEMOS, 'stickhub')}" && zip -qr "${zip}" . -i '*.kicad_pro' '*.kicad_sch' '*.kicad_pcb'`);
const form = new FormData(); form.append('name', 'collab-sync'); form.append('archive', new Blob([fs.readFileSync(zip)]), 'p.zip');
const projectId = (await (await fetch(BASE + '/api/projects', { method: 'POST', headers: { authorization: `Bearer ${tokA}` }, body: form })).json()).projectId;
await db.query("INSERT INTO permissions (project_id, user_id, role) VALUES ($1, $2, 'editor') ON CONFLICT DO NOTHING", [projectId, bob]);

const browser = await chromium.launch();
const ctxA = await browser.newContext({ viewport: { width: 1400, height: 860 } });
const ctxB = await browser.newContext({ viewport: { width: 1400, height: 860 } });
async function signIn(ctx, token) { const p = await ctx.newPage(); await p.goto(`${BASE}/auth/dev?jwt=${token}&next=${encodeURIComponent('/api/me')}`); await p.close(); }
await signIn(ctxA, tokA); await signIn(ctxB, tokB);

async function open(ctx, label, docId) {
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log(`${label} pageerror: ${e.message}`));
  page.__frames = [];
  page.on('websocket', (ws) => ws.on('framereceived', (f) => { const t = typeof f.payload === 'string' ? f.payload : ''; const m = /"type":"(\w+)"/.exec(t); if (m) page.__frames.push({ type: m[1], at: Date.now(), len: t.length }); }));
  await page.goto(`${BASE}/p/${projectId}/edit${docId ? `?doc=${docId}` : ''}`);
  await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.joinedDocId, null, { timeout: 30000 });
  await page.waitForTimeout(800);
  return page;
}
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name) }); };
const saveCell = (page) => page.evaluate(() => { const el = document.getElementById('sbSave'); return el ? { text: el.textContent, state: el.dataset.state, title: el.title } : null; });
/** A symbol's Value as this page has it. */
const valueOf = (page, id) => page.evaluate((id) => { const it = window.CollabEditor.kdoc.items.get(id); return it ? it.value : null; }, id);
/** Select one item and set one of its properties through the Properties panel model, as typing in it does. */
async function setValue(page, id, text) {
  return page.evaluate(([id, text]) => {
    const E = window.CollabEditor; E.api.toolCtx().setSelection([id]); E.api.renderProps();
    const P = window.CollabPanels; const row = P.propGrid().groups.flatMap((g) => g.rows).find((r) => /(^|\/)Value$/.test(r.id) && !r.readOnly);
    if (!row) return 'no Value row';
    return P.setProp(row.id, text) || 'ok';
  }, [id, text]);
}

// the open document: a schematic sheet with symbols
const A = await open(ctxA, 'alice');
const docId = await A.evaluate(() => window.CollabEditor.joinedDocId);
const B = await open(ctxB, 'bob', docId);
const syms = await A.evaluate(() => { const out = []; for (const it of window.CollabEditor.kdoc.items.values()) if (it.kind === 'symbol' && it.ref && !it.ref.startsWith('#') && it.value) out.push({ id: it.id, ref: it.ref, value: it.value }); return out.slice(0, 6); });
check('the sheet has symbols to edit', syms.length >= 4, syms.length);
const [s1, s2, s3, s4] = syms;

console.log('1. save status');
check('Alice edits R/C value', (await setValue(A, s1.id, 'SAVE-1')) === 'ok');
check('…and the status bar says Saved once the server has it', await until(async () => (await saveCell(A))?.state === 'saved', 8000), await saveCell(A));
check('…with when, in the tooltip', /saved on the server/.test((await saveCell(A))?.title || ''));
check('Bob sees the edit', await until(async () => (await valueOf(B, s1.id)) === 'SAVE-1'));

console.log('2. offline edits');
await A.route('**/api/ws-ticket', (r) => r.abort());
await A.evaluate(() => { window.CollabEditor.ws.close(); });
await until(async () => A.evaluate(() => !window.CollabEditor.ws || window.CollabEditor.ws.readyState !== 1), 5000);
check('Alice edits while offline', (await setValue(A, s2.id, 'OFF-2')) === 'ok' && (await setValue(A, s3.id, 'OFF-3')) === 'ok');
check('…status says 2 edits not sent', await until(async () => (await saveCell(A))?.text === '2 edits not sent', 4000), await saveCell(A));
await shot(A, '01-offline-status.png');
const kept = await A.evaluate((docId) => new Promise((res) => { const r = indexedDB.open('junction-edits'); r.onsuccess = () => { const q = r.result.transaction('pending').objectStore('pending').index('docId').getAll(docId); q.onsuccess = () => res(q.result.length); }; r.onerror = () => res(-1); }), docId);
check('…and both wait in IndexedDB', kept === 2, kept);
check('Bob edits meanwhile', (await setValue(B, s4.id, 'BOB-4')) === 'ok');
await until(async () => (await saveCell(B))?.state === 'saved', 8000);

console.log('3. quick rejoin');
const framesBefore = A.__frames.length;
await A.unroute('**/api/ws-ticket');
check('Alice reconnects by herself', await until(async () => A.evaluate(() => window.CollabEditor.ws && window.CollabEditor.ws.readyState === 1 && !!window.CollabEditor.joinedDocId), 25000));
const after = A.__frames.slice(framesBefore).map((f) => f.type);
check('…and rejoins from her last seq: an ops tail, no snapshot', after.includes('ops') && !after.includes('snapshot'), after.filter((t) => t !== 'presence'));
check('…Bob\'s edit reaches her', await until(async () => (await valueOf(A, s4.id)) === 'BOB-4'));
check('…hers reach Bob', await until(async () => (await valueOf(B, s2.id)) === 'OFF-2' && (await valueOf(B, s3.id)) === 'OFF-3', 8000));
check('…status says Saved again', await until(async () => (await saveCell(A))?.state === 'saved', 8000), await saveCell(A));
const left = await A.evaluate((docId) => new Promise((res) => { const r = indexedDB.open('junction-edits'); r.onsuccess = () => { const q = r.result.transaction('pending').objectStore('pending').index('docId').getAll(docId); q.onsuccess = () => res(q.result.length); }; }), docId);
check('…and nothing is left in IndexedDB', left === 0, left);

console.log('4. unsent edits outlive the tab');
await A.route('**/api/ws-ticket', (r) => r.abort());
await A.evaluate(() => window.CollabEditor.ws.close());
await until(async () => A.evaluate(() => !window.CollabEditor.ws || window.CollabEditor.ws.readyState !== 1), 5000);
check('Alice edits offline', (await setValue(A, s1.id, 'TAB-CLOSED-1')) === 'ok');
await A.waitForTimeout(300);
await A.close();
const opsBefore = (await db.query('SELECT count(*)::int AS n FROM ops WHERE doc_id = $1', [docId])).rows[0].n;
const A2 = await open(ctxA, 'alice-2', docId);
check('her new tab offers the edit left behind', await until(async () => A2.evaluate(() => !!document.querySelector('[data-k="choice"]')), 8000));
await shot(A2, '02-recover-prompt.png');
const promptText = await A2.evaluate(() => document.querySelector('[data-k="choice"]')?.textContent || '');
check('…saying how many', /1 edit to this document/.test(promptText), promptText.slice(0, 160));
await A2.evaluate(() => { const ov = document.querySelector('[data-k="choice"]'); const ok = Array.from(ov.querySelectorAll('button')).find((b) => b.textContent === 'OK'); ok.click(); });
check('…sending it puts it on Bob\'s sheet', await until(async () => (await valueOf(B, s1.id)) === 'TAB-CLOSED-1', 10000));
check('…and on her new tab', await until(async () => (await valueOf(A2, s1.id)) === 'TAB-CLOSED-1', 8000));
const opsAfter = (await db.query('SELECT count(*)::int AS n FROM ops WHERE doc_id = $1', [docId])).rows[0].n;
check('…stored once', opsAfter === opsBefore + 1, { opsBefore, opsAfter });
check('…and the journal is empty again', (await A2.evaluate((docId) => new Promise((res) => { const r = indexedDB.open('junction-edits'); r.onsuccess = () => { const q = r.result.transaction('pending').objectStore('pending').index('docId').getAll(docId); q.onsuccess = () => res(q.result.length); }; }), docId)) === 0);

console.log('5. presence: what each is doing');
const peerTag = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#peerCursorG .peer-cursor')).map((g) => ({ text: g.textContent, activity: g.dataset.activity || '', opacity: g.style.opacity })));
const listed = (page) => page.evaluate(() => window.CollabApp.getState().peers.list.map((p) => ({ name: p.name, activity: p.activity || '' })));
await A2.mouse.move(700, 420); await A2.mouse.move(720, 430);
await A2.evaluate(() => window.CollabEditor.api.setTool('wire'));
await A2.mouse.move(740, 440);
check('Bob sees "Drawing wires" by Alice\'s pointer', await until(async () => (await peerTag(B)).some((t) => t.activity === 'Drawing wires' && /Alice · Drawing wires/.test(t.text)), 6000), await peerTag(B));
check('…and in his Collaborators list', await until(async () => (await listed(B)).some((p) => p.name === 'Alice' && p.activity === 'Drawing wires'), 4000), await listed(B));
await shot(B, '03-activity.png');
await A2.evaluate(() => window.CollabEditor.api.setTool('select'));
check('…which goes when she goes back to selecting', await until(async () => !(await peerTag(B)).some((t) => t.activity), 4000), await peerTag(B));
await A2.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
check('her tab in the background shows her as away', await until(async () => (await peerTag(B)).some((t) => /\(away\)/.test(t.text) && t.opacity === '0.45') && (await listed(B)).some((p) => p.activity === 'away'), 4000), { tag: await peerTag(B), list: await listed(B) });
await A2.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); document.dispatchEvent(new Event('visibilitychange')); });
check('…and back', await until(async () => !(await peerTag(B)).some((t) => /\(away\)/.test(t.text)), 4000));

console.log('6. typing in a property');
const select = (page, id) => page.evaluate((id) => { const E = window.CollabEditor; E.api.toolCtx().setSelection([id]); E.api.renderProps(); }, id);
await select(A2, s2.id); await select(B, s2.id);
await A2.waitForTimeout(400);
const valueInput = '#props input[data-prop$="/Value"]';
check('Alice has the Value row', await until(async () => (await A2.$(valueInput)) !== null, 4000));
await A2.focus(valueInput);
check('Bob sees "Alice is editing" on that row', await until(async () => B.evaluate(() => { const el = document.querySelector('[data-peer-editing]'); return el ? el.textContent : ''; }).then((t) => t === 'Alice is editing'), 5000));
await shot(B, '04-peer-editing.png');
await A2.evaluate(() => document.activeElement.blur());
check('…which goes when she leaves the field', await until(async () => B.evaluate(() => !document.querySelector('[data-peer-editing]')), 4000));
await B.click(valueInput); await B.keyboard.press('ControlOrMeta+a'); await B.keyboard.type('BOB-DRAFT');
check('Alice changes the same value while Bob types', (await setValue(A2, s2.id, 'ALICE-WINS-RACE')) === 'ok');
await until(async () => (await valueOf(B, s2.id)) === 'ALICE-WINS-RACE', 6000);
await until(async () => B.evaluate(() => !!document.querySelector('[data-prop-remote]')), 4000);
const bobInput = await B.evaluate((sel) => { const el = document.querySelector(sel); return el ? { value: el.value, remote: el.dataset.remote || '', note: document.querySelector('[data-prop-remote]')?.textContent || '' } : null; }, valueInput);
check('…Bob\'s draft is kept', bobInput && bobInput.value === 'BOB-DRAFT', bobInput);
check('…and he is told it changed underneath', bobInput && bobInput.remote === '1' && /ALICE-WINS-RACE/.test(bobInput.note), bobInput);
await shot(B, '05-changed-underneath.png');
await B.keyboard.press('Enter');
check('…Enter keeps his (the later edit wins for both)', await until(async () => (await valueOf(A2, s2.id)) === 'BOB-DRAFT' && (await valueOf(B, s2.id)) === 'BOB-DRAFT', 6000));

console.log('7. an assistant (MCP) as a collaborator');
let rpcId = 0;
async function mcp(name, args) {
  const r = await (await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${tokB}`, 'mcp-protocol-version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }) })).json();
  if (!r.result) return { isError: true, text: JSON.stringify(r.error) };
  const text = (r.result.content.find((c) => c.type === 'text') || {}).text || ''; let data = null; try { data = JSON.parse(text); } catch { /* prose */ }
  return { isError: !!r.result.isError, text, data };
}
const sheetPath = await A2.evaluate(() => window.CollabEditor.api.state.doc.path);
await select(A2, s3.id); await A2.waitForTimeout(300);
await A2.focus(valueInput);
await A2.evaluate(() => window.CollabEditor.api.setTool('wire'));
await A2.mouse.move(760, 450);
await A2.evaluate(() => document.querySelector('#props input[data-prop$="/Value"]')?.focus());
await A2.waitForTimeout(400);
const sel = await mcp('get_selection', { project: 'collab-sync', document: sheetPath });
const aliceRow = sel.data && (sel.data.people || []).find((p) => p.name === 'Alice');
check('get_selection says what Alice is doing', aliceRow && aliceRow.doing === 'Drawing wires', sel.text.slice(0, 400));
check('…and the property she is typing in', aliceRow && aliceRow.typing_in && aliceRow.typing_in.property === 'Value' && aliceRow.typing_in.id === s3.id, aliceRow);
await A2.evaluate(() => { document.activeElement && document.activeElement.blur(); window.CollabEditor.api.setTool('select'); });
// while a tool runs, Alice sees the assistant's activity beside its name
const seen = new Set();
const watch = setInterval(async () => { try { for (const p of await listed(A2)) if (p.activity) seen.add(`${p.name}|${p.activity}`); } catch (e) { /* page busy */ } }, 50);
const checks = await mcp('run_checks', { project: 'collab-sync', document: sheetPath });
await new Promise((r) => setTimeout(r, 400));
clearInterval(watch);
check('run_checks answered', !checks.isError, checks.text.slice(0, 200));
check('Alice saw the assistant "Running checks"', [...seen].some((k) => /\|Running checks$/.test(k)), [...seen]);
check('…and it goes back to idle after', await until(async () => !(await listed(A2)).some((p) => p.activity === 'Running checks'), 12000), await listed(A2));

console.log(`\n${pass} passed, ${fail} failed`);
await browser.close();
await db.query('DELETE FROM projects WHERE id = $1', [projectId]).catch(() => {});
await db.end();
process.exit(fail ? 1 : 0);
