// Does a page's own helper connection show up as a collaborator?  Two people (alice, bob) open the same project's
// schematic.  Then alice's page opens the board, which reads the schematic through a short-lived helper socket
// (projectfile.ts liveDocument, as DRC and the schematic parity checks do), and then opens two raw sockets of her
// own on bob's sheet: one quiet (hello `quiet: true`, as every helper sends) and one not (a real second tab).
// Both pages record, every 25 ms, who their Collaborators pane lists (the open document's peers and the "elsewhere"
// list) and every peer_joined they are sent.  Passes when alice never sees herself and bob sees alice's quiet
// sockets nowhere, while the non-quiet socket does show (so the check can see a ghost when there is one).
//
//   E2E_PG_URL=… E2E_JWT_SECRET=… [E2E_BASE=http://127.0.0.1:8099] [DEMO=stickhub] node ghost-peers.mjs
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
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-'));
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(sub, login) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64({ alg: 'HS256', typ: 'JWT' }), b = b64({ sub, login, iat: now, exp: now + 36000 });
  return `${h}.${b}.${crypto.createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url')}`;
}
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL, ssl: false });
await db.connect();
await db.query('DELETE FROM projects WHERE owner_id IN (SELECT id FROM users WHERE github_id IN (-9331, -9332))');
await db.query('DELETE FROM users WHERE github_id IN (-9331, -9332)').catch(() => {});
const mk = async (gid, login) => (await db.query('INSERT INTO users (github_id, login, name, email) VALUES ($1, $2, $2, $3) RETURNING id', [gid, login, `${login}@example.com`])).rows[0].id;
const alice = await mk(-9331, 'alice'), bob = await mk(-9332, 'bob');
const tokA = jwt(alice, 'alice'), tokB = jwt(bob, 'bob');
const zip = path.join(TMP, 'p.zip');
execSync(`cd "${path.join(DEMOS, DEMO)}" && zip -qr "${zip}" . -i '*.kicad_pro' '*.kicad_sch' '*.kicad_pcb'`);
const form = new FormData(); form.append('name', DEMO); form.append('archive', new Blob([fs.readFileSync(zip)]), 'p.zip');
const projectId = (await (await fetch(BASE + '/api/projects', { method: 'POST', headers: { authorization: `Bearer ${tokA}` }, body: form })).json()).projectId;
await db.query("INSERT INTO permissions (project_id, user_id, role) VALUES ($1, $2, 'editor') ON CONFLICT DO NOTHING", [projectId, bob]);

const browser = await chromium.launch();
async function open(token, label) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const p0 = await ctx.newPage(); await p0.goto(`${BASE}/auth/dev?jwt=${token}&next=${encodeURIComponent('/api/me')}`); await p0.close();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log(`${label} pageerror: ${e.message}`));
  // every peer_joined / doc_info peer this page is told about, on any of its sockets
  page.__joined = []; page.__sockets = [];
  page.on('websocket', (ws) => page.__sockets.push(ws));
  page.on('websocket', (ws) => ws.on('framereceived', (f) => {
    const t = typeof f.payload === 'string' ? f.payload : '';
    if (!t.includes('peer_joined') && !t.includes('doc_info')) return;
    try {
      const m = JSON.parse(t);
      if (m.type === 'peer_joined') page.__joined.push(m.peer);
      if (m.type === 'doc_info') for (const p of m.peers || []) page.__joined.push(p);
    } catch (e) { /* not JSON */ }
  }));
  await page.goto(`${BASE}/p/${projectId}/edit`);
  await page.waitForFunction(() => window.CollabEditor && window.CollabEditor.kdoc && window.CollabEditor.joinedDocId, null, { timeout: 30000 });
  await page.waitForTimeout(1000);
  // what the Collaborators pane holds, sampled every 25 ms
  await page.evaluate(() => {
    const E = window.CollabEditor; window.__seen = new Map();
    setInterval(() => {
      const here = Object.values(E.peerState || {}).map((p) => (p && p.user ? p.user : p));
      const elsewhere = ((E.api.store.get().peers || {}).elsewhere || []);
      for (const p of here) if (p && p.clientId && p.clientId !== E.myClientId) window.__seen.set(p.clientId, { name: p.name || p.login, where: 'here' });
      for (const p of elsewhere) window.__seen.set(p.cid, { name: p.name, where: 'elsewhere ' + p.path });
    }, 25);
  });
  return page;
}
const A = await open(tokA, 'alice'), B = await open(tokB, 'bob');
const sheet = await B.evaluate(() => window.CollabEditor.joinedDocId);
const aliceMain = await A.evaluate(() => window.CollabEditor.myClientId);

// 1. alice opens the board: the board reads the schematic through a helper socket (schnets.ts → liveDocument)
await A.evaluate(() => { const E = window.CollabEditor; E.api.openDoc(E.api.state.docs.find((d) => d.docType === 'kicad_pcb')); });
await A.waitForFunction(() => document.body.dataset.editor === 'pcb' && window.CollabEditor.kdoc && window.CollabEditor.joinedDocId, null, { timeout: 30000 });
await A.waitForTimeout(2500);
const helpersSeen = async () => ({
  alice: await A.evaluate(() => [...window.__seen.entries()]),
  bob: await B.evaluate(() => [...window.__seen.entries()]),
});
const afterBoard = await helpersSeen();
console.log('sockets alice\'s page opened by now:', A.__sockets.length, '(the editor, the project file watcher, and the helpers that read other documents)');

// 2. two raw sockets of alice's on bob's sheet, held 600 ms each: quiet (a helper) and not (a real second tab)
async function rawJoin(quiet) {
  return A.evaluate(async ({ docId, quiet }) => {
    const r = await fetch('/api/ws-ticket').then((x) => x.ok ? x.json() : {}).catch(() => ({}));
    const id = (quiet ? 'web-file-' : 'web-tab-') + Math.random().toString(36).slice(2, 8);
    return new Promise((resolve) => {
      const s = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
      let mine = '';
      s.onopen = () => s.send(JSON.stringify({ type: 'hello', proto: 1, token: r.token || '', clientId: id, linkToken: null, client: 'web', quiet }));
      s.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.type === 'hello_ok') { mine = m.clientId; s.send(JSON.stringify({ type: 'join_doc', docId })); }
        if (m.type === 'doc_info') setTimeout(() => { s.close(); resolve(mine); }, 600);
      };
    });
  }, { docId: sheet, quiet });
}
const quietId = await rawJoin(true);
await A.waitForTimeout(1200);
const afterQuiet = await helpersSeen();
const loudId = await rawJoin(false);
await A.waitForTimeout(1200);
const afterLoud = await helpersSeen();

const bobJoined = B.__joined.map((p) => p.clientId), aliceJoined = A.__joined.map((p) => p.clientId);
const aliceIds = (list) => list.filter(([cid]) => cid.startsWith(alice + ':'));
console.log('alice main client:', aliceMain, '| quiet socket:', quietId, '| second-tab socket:', loudId);
console.log('after opening the board  — alice sees herself:', JSON.stringify(aliceIds(afterBoard.alice)), ' bob sees alice as:', JSON.stringify(afterBoard.bob));
console.log('after the quiet socket   — alice sees herself:', JSON.stringify(aliceIds(afterQuiet.alice)), ' bob sees:', JSON.stringify(afterQuiet.bob));
console.log('after the second-tab one — alice sees herself:', JSON.stringify(aliceIds(afterLoud.alice)), ' bob sees:', JSON.stringify(afterLoud.bob));
console.log('peer_joined/doc_info ids bob got:', JSON.stringify([...new Set(bobJoined)]));
console.log('peer_joined/doc_info ids alice got:', JSON.stringify([...new Set(aliceJoined)]));

const ghost = (list) => list.some(([cid]) => cid.startsWith(alice + ':') && cid !== aliceMain && cid !== loudId);
const ok = !ghost(afterLoud.alice) && !ghost(afterLoud.bob)
  && !bobJoined.some((c) => c !== aliceMain && c !== loudId && c.startsWith(alice + ':'))
  && bobJoined.includes(loudId) && afterLoud.bob.some(([cid]) => cid === loudId);
console.log(ok ? 'PASS: no ghost of alice anywhere; a real second socket still shows' : 'FAIL');
await browser.close();
await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
await db.end();
process.exit(ok ? 0 : 1);
