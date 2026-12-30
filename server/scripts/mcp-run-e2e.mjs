// End-to-end test of a long MCP call as a job (src/mcp.rs runs, src/mcp_host.rs job state, web/domains/pcb/mcp/host.ts
// runHooks, pcbnew/analysis/analysis_job.h): an autoroute of a real board that outlives the wait its caller is given.
//
//   - an edit with a field the op does not know is refused before anything runs, with a code and the field
//   - failures carry structuredContent.error.code
//   - the call hands over a run_id; get_run shows the progress and the router's log while it works
//   - cancel_run keep: true stops it and the best state so far is laid down
//   - cancel_run cancels the next one and nothing is laid down
//
// Server as for mcp-e2e.mjs, with KC_MCP_RUN_WAIT=2 so that a call hands over after two seconds:
//   E2E_PG_URL=… E2E_JWT_SECRET=testsecret [BOARD=path.kicad_pcb] node mcp-run-e2e.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOARD = process.env.BOARD || path.join(HERE, '..', '..', 'demos', 'royalblue54L_feather', 'RoyalBlue54L-Feather.kicad_pcb');
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + String(detail).slice(0, 600) : ''}`); ok ? pass++ : fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function mintJwt(sub, login) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64({ sub, login, iat: now, exp: now + 3600 });
  return `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`;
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
// the board without its tracks, arcs and vias, so there is a lot to route
function stripped(text) {
  let out = '', from = 0, depth = 0, q = false, start = -1;
  for (let k = 0; k < text.length; k++) {
    const ch = text[k];
    if (q) { if (ch === '\\') k++; else if (ch === '"') q = false; continue; }
    if (ch === '"') { q = true; continue; }
    if (ch === '(') { if (depth === 1) start = k; depth++; continue; }
    if (ch === ')') { depth--; if (depth === 1 && start >= 0) { if (/^\((segment|arc|via)[\s)]/.test(text.slice(start, start + 9))) { out += text.slice(from, start); from = k + 1; } start = -1; } }
  }
  return out + text.slice(from);
}

pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL, ssl: false }); await db.connect();
const userId = (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [-9411, 'run-ada', 'Ada'])).rows[0].id;
await db.query('DELETE FROM projects WHERE owner_id = $1', [userId]);
const jwt = mintJwt(userId, 'run-ada');

const NAME = 'mcp-run-e2e';
const pro = BOARD.replace(/\.kicad_pcb$/, '.kicad_pro');
const zip = makeZip([['board.kicad_pcb', stripped(fs.readFileSync(BOARD, 'utf8'))], ['board.kicad_pro', fs.existsSync(pro) ? fs.readFileSync(pro, 'utf8') : '{}']]);
const form = new FormData(); form.append('archive', new Blob([zip], { type: 'application/zip' }), 'project.zip'); form.append('name', NAME);
const created = await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${jwt}` }, body: form });
const project = await created.json();
check('the board is uploaded', created.status === 200 && !!project.docs?.find((d) => d.docType === 'kicad_pcb'), JSON.stringify(project));

// an MCP token for the person: the OAuth flow of mcp-e2e.mjs, shortened to what a test needs
const tokens = await (async () => {
  const reg = await (await fetch(`${BASE}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'run-e2e', redirect_uris: ['http://127.0.0.1:53999/cb'], grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none' }) })).json();
  const verifier = crypto.randomBytes(32).toString('base64url'), challenge = crypto.createHash('sha256').update(verifier).digest('base64url'), state = crypto.randomBytes(8).toString('hex');
  const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: 'http://127.0.0.1:53999/cb', code_challenge: challenge, code_challenge_method: 'S256', state, scope: 'read write' });
  const page = await fetch(`${BASE}/oauth/authorize?${q}`, { headers: { cookie: `kc_session=${jwt}`, authorization: `Bearer ${jwt}` }, redirect: 'manual' });
  const html = await page.text(); const fields = new URLSearchParams();
  for (const m of html.matchAll(/<input[^>]*type="hidden"[^>]*>/g)) { const n = /name="([^"]*)"/.exec(m[0]), v = /value="([^"]*)"/.exec(m[0]); if (n) fields.set(n[1], v ? v[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"') : ''); }
  fields.set('decision', 'allow'); fields.set('write', '1');
  const done = await fetch(`${BASE}/oauth/authorize`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `kc_session=${jwt}`, authorization: `Bearer ${jwt}` }, body: fields, redirect: 'manual' });
  const loc = new URL(done.headers.get('location') || 'http://x/');
  return (await fetch(`${BASE}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: loc.searchParams.get('code') || '', redirect_uri: 'http://127.0.0.1:53999/cb', client_id: reg.client_id, code_verifier: verifier }) })).json();
})();
check('an MCP token is issued', /^kcm_at_/.test(tokens.access_token || ''), JSON.stringify(tokens));

let rpcId = 0;
async function call(name, args) {
  const r = await (await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${tokens.access_token}`, 'mcp-protocol-version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }) })).json();
  if (!r || !r.result) return { isError: true, text: JSON.stringify(r && r.error), error: {} };
  const text = (r.result.content.find((c) => c.type === 'text') || {}).text || ''; let data = null; try { data = JSON.parse(text); } catch { /* prose */ }
  return { isError: !!r.result.isError, text, data, error: (r.result.structuredContent && r.result.structuredContent.error) || {} };
}
/** A call followed to its end: one that handed over a run (the first call of a session starts the headless editor) is collected. */
async function finished(name, args) { let r = await call(name, args); for (let i = 0; i < 12 && !r.isError && r.data && r.data.running; i++) r = await call('get_run', { run_id: r.data.run_id, wait_s: 45 }); return r; }
const routeOf = (r) => (r.data && r.data.details && r.data.details.map((d) => d.autoroute).find(Boolean)) || null;
const tracks = async () => { const i = await call('get_board_info', { project: NAME }); return i.data && i.data.board ? (i.data.board.tracks ?? i.data.board.segments ?? -1) : JSON.stringify(i.data || i.text).length; };

// ------------------------------------------------------------------ refused before anything runs
{
  const bad = await finished('apply_changes', { project: NAME, document: 'board', title: 'Route', edits: [{ op: 'autoroute', time_s: 5, layer: ['F.Cu'] }] });
  check('an unknown field of autoroute is refused by name', bad.isError && bad.error.code === 'INVALID_PARAM' && bad.error.field === 'layer' && /did you mean "layers"/.test(bad.text), bad.text + ' ' + JSON.stringify(bad.error));
  const bad2 = await finished('apply_changes', { project: NAME, document: 'board', title: 'Place', edits: [{ op: 'auto_place', spaceing: 1 }] });
  check('an unknown field of auto_place is refused by name', bad2.isError && bad2.error.code === 'INVALID_PARAM' && bad2.error.field === 'spaceing' && /did you mean "spacing"/.test(bad2.text), bad2.text);
  const none = await call('get_run', { run_id: 'nosuchrun' });
  check('get_run: an unknown run has a code', none.isError && none.error.code === 'RUN_NOT_FOUND' && /no run with that id/.test(none.text), none.text + JSON.stringify(none.error));
  const none2 = await call('cancel_run', { run_id: 'nosuchrun' });
  check('cancel_run: an unknown run has a code', none2.isError && none2.error.code === 'RUN_NOT_FOUND', none2.text);
}

// ------------------------------------------------------------------ a run that is stopped and kept
const before = await tracks();
{
  const start = await call('apply_changes', { project: NAME, document: 'board', title: 'Route the board', edits: [{ op: 'autoroute', time_s: 240, explain: true }] });
  const id = start.data && start.data.run_id;
  check('a long autoroute hands over a run', !start.isError && start.data && start.data.running === true && typeof id === 'string' && start.data.state === 'running', start.text);
  let seen = null;
  for (let i = 0; i < 40 && id; i++) { await sleep(1500); const look = await call('get_run', { run_id: id, wait_s: 0, log_lines: 50 }); if (look.isError || !look.data || !look.data.running) { seen = look; break; } seen = look; if (look.data.progress && look.data.log_lines >= 2) break; }
  const d = seen && seen.data;
  check('get_run shows the progress and the log while it works', !!d && d.running === true && d.progress && d.progress.kind === 'autoroute' && d.progress.total > 0 && Array.isArray(d.log) && d.log.some((l) => /^grid /.test(l)) && d.log.some((l) => /^precheck:/.test(l)), seen && seen.text);
  const stop = await call('cancel_run', { run_id: id, keep: true });
  check('cancel_run keep: true is taken', !stop.isError && stop.data.asked === 'stop', stop.text);
  let end = null; for (let i = 0; i < 8; i++) { end = await call('get_run', { run_id: id, wait_s: 45 }); if (end.isError || !end.data || !end.data.running) break; }
  const ar = end && routeOf(end);
  check('the stopped run lays down what it had routed', !!end && !end.isError && !!ar && ar.stopped === 'stopped' && ar.routed > 0 && ar.engine === 'core' && Array.isArray(ar.log) && /^stopped/.test(ar.log[ar.log.length - 1]), end && end.text.slice(0, 900));
  check('the board has the new tracks', (await tracks()) !== before);
  const again = await call('get_run', { run_id: id, wait_s: 0 });
  check('a result can be asked for again, in case it was lost on the way', !again.isError && JSON.stringify(again.data) === JSON.stringify(end.data), again.text && again.text.slice(0, 200));
}

// ------------------------------------------------------------------ a run that is cancelled
{
  const had = await tracks();
  const start = await call('apply_changes', { project: NAME, document: 'board', title: 'Route the rest', edits: [{ op: 'autoroute', time_s: 240 }] });
  const id = start.data && start.data.run_id;
  check('a second long autoroute hands over a run', !start.isError && start.data && start.data.running === true && !!id, start.text);
  await sleep(2500);
  const stop = await call('cancel_run', { run_id: id });
  check('cancel_run is taken', !stop.isError && stop.data.asked === 'cancel', stop.text);
  const soft = await call('cancel_run', { run_id: id, keep: true });
  const look = await call('get_run', { run_id: id, wait_s: 0 });
  check('a cancel is not softened into a stop afterwards', !soft.isError && (look.isError || look.data.asked === 'cancel' || !look.data.running), look.text);
  let end = look; for (let i = 0; i < 8 && !end.isError && end.data && end.data.running; i++) end = await call('get_run', { run_id: id, wait_s: 45 });
  check('the cancelled run says so with a code', end.isError && end.error.code === 'CANCELLED' && /cancelled/.test(end.text), end.text.slice(0, 600) + JSON.stringify(end.error));
  check('and lays nothing down', (await tracks()) === had);
}

await db.query('DELETE FROM projects WHERE owner_id = $1', [userId]);
await db.end();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
