// The live Onshape link from end to end: a real Junction server with its headless editor, people editing over the
// collaboration socket, and scripts/fake-onshape.mjs in place of Onshape.  No browser and no internet.
//
//   E2E_PG_URL=postgres://… node scripts/onshape-link-e2e.mjs [part …]        (parts: see PARTS below; none = all)
//
// E2E_SERVER   the server program (default: target/release, then target/debug)      E2E_PORT  its port (8131)
// E2E_HOST_JS  this build of the headless editor instead of the one inside the program (static/dist/mcp-host.js after
//              `npm run build:mcp`): a change in TypeScript is tried without building the server again
// E2E_FS       1: the stand-in runs the real FeatureScript (onshape/junction.fs and readback.fs, by way of
//              onshape/test/fs-run.mjs) instead of its own model of it; slower
// E2E_LOG      a file for the server's log
//
// Each part makes its own board, link and Onshape document.  Links are made without the automatic sync, except in the
// part about it, so that a test decides when something is sent.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startFake } from './fake-onshape.mjs';

const require = createRequire(import.meta.url);
const pg = require('pg');
const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
require(path.join(SERVER_DIR, 'static/kicad-canvas.js')); require(path.join(SERVER_DIR, 'static/pcb-tools.js'));
const K = globalThis.KiCadCanvas, T = globalThis.PcbTools, X = T.mcadIdx;

const PG_URL = process.env.E2E_PG_URL, PORT = +(process.env.E2E_PORT || 8131), BASE = `http://127.0.0.1:${PORT}`, SECRET = crypto.randomBytes(24).toString('hex');
if (!PG_URL) { console.error('E2E_PG_URL is required.'); process.exit(2); }
const PROGRAM = process.env.E2E_SERVER || ['target/release/kicad-collab-server', 'target/debug/kicad-collab-server'].map((p) => path.join(SERVER_DIR, p)).find((p) => fs.existsSync(p));
if (!PROGRAM) { console.error('Build the server first (cargo build), or give E2E_SERVER.'); process.exit(2); }
/** Seconds of quiet before an automatic sync, and between two of them. */
const QUIET = 1, GAP = 2;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'onshape-e2e-'));
let pass = 0, fail = 0;
const failed = [], here = new AsyncLocalStorage();       // here: the part that is running (two of them do at times)
const check = (name, ok, detail = '') => {
  const part = here.getStore();
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${part}: ${name}${!ok && detail !== '' ? ' -- ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : ''}`);
  if (ok) pass++; else { fail++; failed.push(`${part}: ${name}`); }
  return ok;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000, every = 60) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return v; await sleep(every); } };
const near = (a, b, tol = 0.006) => Math.abs(a - b) <= tol;
const turn = (a) => ((a % 360) + 540) % 360 - 180;

// ------------------------------------------------------------------ the server, its people, the stand-in

const F = await startFake({ port: 0, quiet: true, fs: process.env.E2E_FS === '1' || process.env.E2E_FS || false });
let child = null, ended = false;
async function startServer() {
  const env = { ...process.env, DATABASE_URL: PG_URL, JWT_SECRET: SECRET, PUBLIC_URL: BASE, PORT: String(PORT), KC_BIND_ADDR: '127.0.0.1', KC_DEV_LOGIN: '1', GITHUB_CLIENT_ID: 'e2e', GITHUB_CLIENT_SECRET: 'e2e',
    ONSHAPE_CLIENT_ID: 'e2e-client', ONSHAPE_CLIENT_SECRET: 'e2e-secret', KC_ONSHAPE_TEST_BASE: F.url, KC_ONSHAPE_QUIET_S: String(QUIET), KC_ONSHAPE_MIN_GAP_S: String(GAP), KC_ONSHAPE_RETRY_S: '1', RUST_LOG: process.env.RUST_LOG || 'info,sqlx=warn' };
  if (process.env.E2E_HOST_JS) {
    // the server starts `<node> --max-old-space-size=… <its own copy of mcp-host.js>`: the same with ours
    const node = path.join(TMP, 'node'); fs.writeFileSync(node, `#!/bin/sh\nexec "${process.execPath}" "$1" "${path.resolve(process.env.E2E_HOST_JS)}"\n`, { mode: 0o755 }); env.KC_NODE = node;
  }
  const log = fs.openSync(process.env.E2E_LOG || path.join(TMP, 'server.log'), 'w');
  child = spawn(PROGRAM, [], { cwd: SERVER_DIR, env, stdio: ['ignore', log, log] }); child.on('exit', (code) => { if (!ended) { console.error(`The server stopped (${code}).`); process.exit(1); } });
  if (!await until(async () => { try { return (await fetch(`${BASE}/healthz`)).ok; } catch { return false; } }, 90000, 200)) throw new Error('the server did not start');
}
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL, ssl: false });
function jwt(sub, login) {
  const now = Math.floor(Date.now() / 1000), b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url'), head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64({ sub, login, iat: now, exp: now + 7200 });
  return `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`;
}
async function person(n, name) {
  const login = `onshape-e2e-${name.toLowerCase()}`;
  const id = (await db.query('INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login, name = EXCLUDED.name RETURNING id', [-9700 - n, login, name])).rows[0].id;
  await db.query('DELETE FROM projects WHERE owner_id = $1', [id]);
  await db.query('DELETE FROM onshape_accounts WHERE user_id = $1', [id]); await db.query('DELETE FROM onshape_calls WHERE user_id = $1', [id]);
  return { id, name, login, jwt: jwt(id, login) };
}
/** One request to Junction: { s: status, j: answer }. */
async function api(who, method, url, body) {
  const r = await fetch(BASE + url, { method, redirect: 'manual', headers: { ...(who ? { authorization: `Bearer ${who.jwt}` } : {}), ...(body !== undefined && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body) });
  const text = await r.text(); let j = text; try { j = JSON.parse(text); } catch { /* not JSON */ }
  return { s: r.status, j, headers: r.headers };
}
let rpc = 0;
/** One tool call as an assistant makes it: { error: "…" } or { data }. */
async function tool(who, name, args) {
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${who.jwt}`, 'mcp-protocol-version': '2025-06-18' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name, arguments: args } }) });
  const raw = await r.text(); let j = null;
  if ((r.headers.get('content-type') || '').includes('text/event-stream')) j = raw.split(/\n\n/).map((f) => f.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('')).filter(Boolean).map((d) => JSON.parse(d)).find((e) => e.id !== undefined);
  else j = JSON.parse(raw);
  if (!j || !j.result) return { error: JSON.stringify((j && j.error) || raw) };
  const text = (j.result.content.find((c) => c.type === 'text') || {}).text || ''; if (j.result.isError) return { error: text };
  try { return { data: JSON.parse(text) }; } catch { return { data: text }; }
}
/** Calls that Onshape counts, whose address has this in it. */
const calls = (what) => F.controls.calls().filter((c) => c.counted && c.path.includes(what)).length;

// ------------------------------------------------------------------ a board, and somebody editing it

const footprint = (ref, lib, [x, y, rot = 0], side, body) => `(footprint "${lib}" (layer "${side}") (uuid "${crypto.randomUUID()}") (at ${x} ${y} ${rot})
  (property "Reference" "${ref}" (at 0 -1.5) (layer "${side[0]}.SilkS") (uuid "${crypto.randomUUID()}") (effects (font (size 1 1) (thickness 0.15)))) ${body})`;
const box = (w, h, side) => `(fp_rect (start ${-w / 2} ${-h / 2}) (end ${w / 2} ${h / 2}) (stroke (width 0.05) (type solid)) (fill no) (layer "${side[0]}.CrtYd") (uuid "${crypto.randomUUID()}"))`;
const height = (h) => `(property "Height" "${h}" (at 0 0) (layer "F.Fab") (hide yes) (uuid "${crypto.randomUUID()}") (effects (font (size 1 1))))`;
const PARTS = {
  U1: (ref = 'U1', at = [110, 70, 90]) => footprint(ref, 'Package_SO:SOIC-8_3.9x4.9mm_P1.27mm', at, 'F.Cu', `${height(1.75)} ${box(7.4, 5.4, 'F')} (pad "1" smd roundrect (at -2.475 -1.905 ${at[2]}) (size 0.6 1.95) (layers "F.Cu" "F.Mask" "F.Paste") (uuid "${crypto.randomUUID()}"))`),
  C1: () => footprint('C1', 'Capacitor_SMD:C_0402_1005Metric', [120, 70], 'B.Cu', `${height(0.6)} ${box(1.82, 0.92, 'B')} (pad "1" smd roundrect (at -0.48 0) (size 0.56 0.62) (layers "B.Cu" "B.Mask" "B.Paste") (uuid "${crypto.randomUUID()}"))`),
  J1: () => footprint('J1', 'Connector:USB', [125, 84, 30], 'F.Cu', `${height(3.2)} ${box(9, 6, 'F')} (pad "1" smd rect (at -3 0 30) (size 1 1) (layers "F.Cu" "F.Mask") (uuid "${crypto.randomUUID()}"))`),
};
const hole = (ref, x, y, d) => footprint(ref, `MountingHole:MountingHole_${d}mm`, [x, y], 'F.Cu', `(pad "" np_thru_hole circle (at 0 0) (size ${d} ${d}) (drill ${d}) (layers "*.Cu" "*.Mask") (uuid "${crypto.randomUUID()}"))`);
/** 50 x 30 mm from (100, 60), a round cutout of 4 mm, a chip and a connector on top, a capacitor below, a 3.2 mm hole, a keep-out. */
const boardText = (o = {}) => `(kicad_pcb (version 20260728) (generator "pcbnew") (general (thickness 1.6))
 (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (31 "F.CrtYd" user) (29 "B.CrtYd" user) (5 "F.SilkS" user) (7 "B.SilkS" user) (35 "F.Fab" user))
 (net 0 "")
 ${o.outline === false ? '' : `(gr_rect (start 100 60) (end 150 90) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "${crypto.randomUUID()}"))
 (gr_circle (center 140 80) (end 142 80) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "${crypto.randomUUID()}"))`}
 ${[PARTS.U1(), PARTS.C1(), PARTS.J1(), hole('H1', 104, 64, 3.2)].join('\n ')}
 (zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (uuid "${crypto.randomUUID()}") (name "Antenna") (hatch edge 0.5) (connect_pads (clearance 0)) (min_thickness 0.25)
  (keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints not_allowed)) (fill (thermal_gap 0.5) (thermal_bridge_width 0.5))
  (polygon (pts (xy 130 60) (xy 150 60) (xy 150 68) (xy 130 68))))
)`;
function zip(files) {
  const out = [], dir = []; let at = 0; const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; }, u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
  for (const [name, text] of Object.entries(files)) {
    const n = Buffer.from(name), d = Buffer.from(text), head = Buffer.concat([u16(20), u16(0x800), u16(0), u16(0), u16(0x5b21), u32(zlib.crc32(d)), u32(d.length), u32(d.length), u16(n.length), u16(0)]);
    out.push(u32(0x04034b50), head, n, d); dir.push(u32(0x02014b50), u16(20), head, u16(0), u16(0), u16(0), u32(0), u32(at), n); at += 30 + n.length + d.length;
  }
  const D = Buffer.concat(dir); return Buffer.concat([...out, D, u32(0x06054b50), u16(0), u16(0), u16(dir.length / 9), u16(dir.length / 9), u32(D.length), u32(at), u16(0)]);
}

/** Somebody with a board open in the editor: joined over the socket, up to date, and sending changes as a browser does. */
async function openBoard(who, docId) {
  const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws'), acks = new Map(); let doc = null, n = 0;
  const apply = (list) => { for (const c of list || []) K.applyChange(doc, c, 1e6); };
  await new Promise((ok, no) => {
    const late = setTimeout(() => no(new Error('the board did not open')), 15000);
    ws.onerror = () => no(new Error('the socket failed')); ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', proto: 1, token: who.jwt, clientId: `e2e-${crypto.randomBytes(4).toString('hex')}`, linkToken: null, client: 'web' }));
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.type === 'hello_ok') ws.send(JSON.stringify({ type: 'join_doc', docId }));
      else if (m.type === 'snapshot') { doc = K.parseDoc(m.file, 'kicad_pcb'); for (const o of m.thenOps || []) apply(o.changes); clearTimeout(late); ok(); }
      else if (m.type === 'op') apply(m.changes); else if (m.type === 'ops') for (const o of m.ops) apply(o.changes);
      else if (m.type === 'ack') { acks.get(m.clientOpId)?.ok(m.seq); acks.delete(m.clientOpId); }
      else if (m.type === 'error') { const w = acks.get(m.clientOpId); acks.delete(m.clientOpId); (w ? w.no : no)(new Error(`${m.code}: ${m.message}`)); }
    };
  });
  const send = (changes) => new Promise((ok, no) => { if (!changes.length) return no(new Error('nothing to change')); const id = `e2e:${++n}`; acks.set(id, { ok, no }); apply(changes); ws.send(JSON.stringify({ type: 'op', docId, clientOpId: id, baseSeq: null, changes })); });
  const items = () => X.idxItems(doc), find = (kind, name) => { const i = items().find((x) => x.kind === kind && x.name === name); if (!i) throw new Error(`no ${kind} ${name} on the board`); return i; };
  const put = (kind, was, item) => { const r = X.applyProposals(doc, [{ id: 'x', applicable: true, itemKind: kind, kind: was && item ? 'changed' : item ? 'added' : 'removed', item, was, name: (item || was).name, text: '' }]); if (r.skipped.length) throw new Error(r.skipped[0].why); return send(r.changes); };
  return {
    get doc() { return doc; }, items, find, send, close: () => ws.close(),
    part: (ref) => { const { x, y, rot, side } = find('component', ref); return { x, y, rot: turn(rot || 0), side: side || 'top' }; },
    move: (ref, to) => { const was = find('component', ref); return put('component', was, { ...was, ...to }); },
    moveHole: (name, to) => { const was = find('hole', name); return put('hole', was, { ...was, ...to }); },
    outline: (poly) => { const was = items().find((i) => i.kind === 'board'); return put('board', was, { ...was, poly, segments: undefined }); },
    cutout: (poly) => put('cutout', undefined, { kind: 'cutout', key: 'new', name: 'new', poly }),
    keepout: (name, poly) => put('keepout', undefined, { kind: 'keepout', key: 'new', name, poly, what: 'component' }),
    remove: (ref) => send([T.removedChange([...doc.items.values()].find((i) => i.kind === 'footprint' && i.ref === ref))]),
    add: (text) => send([T.addedChange(doc, K.parse(text))]),
  };
}

/** A project with one board or more, owned by `who`: { project, docs: { "a.kicad_pcb": docId } }. */
async function project(who, name, files) {
  const form = new FormData(); form.append('name', `onshape-e2e ${name}`); form.append('private', 'true'); form.append('archive', new Blob([zip(files)]), 'p.zip');
  const r = await api(who, 'POST', '/api/projects', form); if (r.s !== 200) throw new Error(`no project: ${r.s} ${JSON.stringify(r.j)}`);
  return { project: r.j.projectId, docs: Object.fromEntries(r.j.docs.map((d) => [d.path, d.docId])) };
}
const share = (p, who, role) => db.query('INSERT INTO permissions (project_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT (project_id, user_id) DO UPDATE SET role = EXCLUDED.role', [p, who.id, role]);

/** A board and everything a test does with it. */
class Board {
  static async make(who, name, o = {}) {
    const file = o.file || `${name}.kicad_pcb`, p = o.in || await project(who, name, { [`${name}.kicad_pro`]: '{}', ...(o.files || { [file]: o.text || boardText() }) });
    const b = Object.assign(new Board(), { who, name, file, project: p.project, docs: p.docs, docId: p.docs[file] }); b.ed = await openBoard(who, b.docId); return b;
  }
  get url() { return `/api/projects/${this.project}/onshape`; }
  get tab() { return { doc: this.link.documentId, studio: this.link.studioTab }; }
  /** Link the board as the window does.  Returns the answer; the link is kept. */
  async connect(o = {}) {
    const opt = { parts: 'all', minHeight: 0, auto: false, ...(o.options || {}) }, start = T.onshape.startLink(this.ed.doc, { name: this.name, parts: opt.parts, minHeight: opt.minHeight });
    const r = await api(o.who || this.who, 'POST', `${this.url}/link`, { docId: this.docId, name: this.name, target: o.target || { new: { public: false } }, data: start.data, state: start.state, rough: start.rough, options: opt });
    if (r.s === 200) this.link = r.j.link; return r;
  }
  async linked(o) { const r = await this.connect(o); if (r.s !== 200) throw new Error(`no link: ${r.s} ${JSON.stringify(r.j)}`); return this; }
  async read(who = this.who) { this.link = (await api(who, 'GET', `${this.url}?doc=${this.docId}`)).j.link; return this.link; }
  async state() { return (await api(this.who, 'GET', `${this.url}/${this.link.id}/state`)).j; }
  /** One sync: the answer, with the calls to Onshape it took. */
  calls() { return calls(this.link.documentId); }
  async sync(body, who = this.who) { const doc = this.link.documentId, n = calls(doc), r = await api(who, 'POST', `${this.url}/${this.link.id}/sync`, body || {}); await this.read(); return { ...r, calls: calls(doc) - n, j: r.j && typeof r.j === 'object' ? r.j : { text: r.j } }; }
  /** The last send was a while ago: a change reported right after one is taken for our own. */
  longAgo() { return db.query("UPDATE onshape_links SET sent_at = now() - interval '2 minutes' WHERE id = $1", [this.link.id]); }
  onshape(edit) { return F.controls.edit({ ...this.tab, ...edit }); }
  look() { return F.controls.look(this.tab); }
  data() { return F.controls.data(this.tab); }
  /** What waits for review, and the answer to it: { name: "accept" | "reject" | "reject: why" }. */
  async review(answers, who = this.who) {
    const at = { project: this.project, action: 'import', ...(Object.keys(this.docs).filter((f) => f.endsWith('.kicad_pcb')).length > 1 ? { doc: this.docId } : {}) };
    const list = await tool(who, 'mcad_exchange', at); if (list.error || !answers) return list;
    const decide = {}; for (const p of list.data.proposals || []) { const a = answers[p.name] ?? answers['*']; if (a) decide[p.id] = a; }
    return tool(who, 'mcad_exchange', { ...at, decide });
  }
  /** Everything Junction's board has that Onshape's does not, or has elsewhere (nothing: both sides are the same). */
  async differences() {
    const L = this.look(), [ox, oy] = (await this.state()).state.origin, out = [], items = this.ed.items(), kinds = (k) => items.filter((i) => i.kind === k); if (L.status !== 'ok') return [`the board in Onshape is ${L.status}: ${L.problems}`];
    const wanted = (i) => i.height !== 0 && (this.link.parts === 'all' || (this.link.parts === 'tall' && (i.height || 0) > (this.link.minHeight || 0))), parts = kinds('component').filter(wanted), where = (p) => `(${p.x}, ${p.y}) turned ${p.rot} ${p.side}`;
    for (const i of parts) {
      const o = L.parts[i.name], w = { x: +(i.x - ox).toFixed(4), y: +(oy - i.y).toFixed(4), rot: i.rot || 0, side: i.side || 'top' }; if (!o) { out.push(`${i.name} is missing in Onshape`); continue; }
      if (!near(o.x, w.x) || !near(o.y, w.y) || o.side !== w.side || !o.flat || !near(turn(o.rot - w.rot), 0, 0.02)) out.push(`${i.name} is at ${where(o)} in Onshape, at ${where(w)} here`);
      if (!i.heightGuess && !near(o.h, i.height || 0, 0.011)) out.push(`${i.name} is ${o.h} high in Onshape, ${i.height} here`);
    }
    // (this script guesses heights; the server reads them from the parts' 3D models when it can reach them, so a part guessed at nothing may be there)
    for (const n of Object.keys(L.parts)) if (!parts.some((i) => i.name === n) && !kinds('component').some((i) => i.name === n && i.heightGuess && L.parts[n].h > 0)) out.push(`${n} is only in Onshape`);
    // (a hole within a larger one is not to be seen)
    const all = kinds('hole').map((i) => [i.x - ox, oy - i.y, i.d]), holes = all.filter((h, i) => !all.some((g, k) => k !== i && Math.hypot(h[0] - g[0], h[1] - g[1]) + h[2] / 2 <= g[2] / 2 + 1e-3 && (h[2] < g[2] || k < i))), round = kinds('cutout').map((i) => i.poly), area = (p) => Math.abs(p.reduce((s, q, k) => { const r = p[(k + 1) % p.length]; return s + q[0] * r[1] - r[0] * q[1]; }, 0)) / 2;
    const B = L.board; if (!B) { if (kinds('board').length) out.push('Onshape has no board'); return out; }
    for (const h of holes) { const n = B.circles.filter((c) => near(c[0], h[0]) && near(c[1], h[1]) && near(c[2], h[2])).length; if (n !== 1) out.push(`the hole of ${h[2]} at (${h[0].toFixed(3)}, ${h[1].toFixed(3)}) is ${n} times in Onshape`); }
    const outline = kinds('board')[0], poly = outline.poly.map((p) => [p[0] - ox, oy - p[1]]), xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]), bounds = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    if (!bounds.every((v, i) => near(v, B.box[i], 0.02))) out.push(`the board spans ${B.box} in Onshape, ${bounds} here`); if (B.pieces !== 1) out.push(`the board is ${B.pieces} pieces in Onshape`);
    const net = area(outline.poly) - round.reduce((s, p) => s + area(p), 0) - holes.reduce((s, h) => s + Math.PI * h[2] * h[2] / 4, 0); if (!near(net, B.area, Math.max(0.3, net * 4e-4))) out.push(`the board has ${B.area} mm2 in Onshape, ${net.toFixed(3)} here`);
    if (outline.thickness && !near(outline.thickness, B.t, 0.002)) out.push(`the board is ${B.t} thick in Onshape, ${outline.thickness} here`);
    const zones = kinds('keepout'); if (zones.length !== L.keepouts.length) out.push(`${L.keepouts.length} keep-outs in Onshape, ${zones.length} here`);
    for (const z of zones) if (!L.keepouts.some((k) => near(k.area, area(z.poly), 0.05) && near(k.box[0], Math.min(...z.poly.map((p) => p[0])) - ox, 0.02) && near(k.box[1], oy - Math.max(...z.poly.map((p) => p[1])), 0.02))) out.push(`the keep-out ${z.name} is not in Onshape`);
    return out;
  }
  async same(name) { const d = await this.differences(); return check(name, !d.length, d.join('; ')); }
  /** A sync that must work, cost at most `max` calls, and leave nothing waiting unless `waits` (names of the proposals). */
  async step(name, { max = 3, waits = [], sends } = {}, body, who) {
    const r = await this.sync(body, who), names = (r.j.proposals || []).map((p) => p.name).sort();
    check(name, r.s === 200 && typeof r.j.text === 'string' && r.j.text.length > 0 && r.calls <= max && names.join() === [...waits].sort().join() && (waits.length ? r.j.waiting === 'review' && this.link.waiting === 'review' : !r.j.waiting && this.link.waiting !== 'review') && (sends === undefined || (r.j.sent > 0) === sends),
      { status: r.s, calls: r.calls, waiting: this.link && this.link.waiting, answer: r.j });
    return r;
  }
}

// ------------------------------------------------------------------ the parts

let ada, fred, vera, olga, sam, nell;
const KEYS = { ada: { accessKey: 'fakeAccessAda', secretKey: 'fakeSecretAda' }, fred: { accessKey: 'fakeAccessFred', secretKey: 'fakeSecretFred' } };
const code = (r) => (r.j && (r.j.error || r.j.code)) || '';
const says = (r) => String((r.j && (r.j.message || r.j.text)) || '');

const TESTS = {
  async account() {
    const none = await api(sam, 'GET', '/api/me/onshape'); check('nobody is connected at first, and "Connect with Onshape" is offered', none.s === 200 && none.j.account === null && none.j.oauth === true, none);
    const asked = () => calls('sessioninfo'), n = asked(), wrong = await api(sam, 'PUT', '/api/me/onshape/keys', { accessKey: 'fakeAccessAda', secretKey: 'wrong' });
    check('wrong keys are refused in words', wrong.s === 409 && code(wrong) === 'onshape_signin' && says(wrong).length > 20, wrong); check('and nothing is kept or counted', (await api(sam, 'GET', '/api/me/onshape')).j.account === null && asked() === n);
    for (const [what, baseUrl] of [['another host', 'https://example.com'], ['a host that only looks like Onshape', 'https://cad.onshape.com.example.com'], ['plain http', 'http://cad.onshape.com']]) { const r = await api(sam, 'PUT', '/api/me/onshape/keys', { ...KEYS.ada, baseUrl }); check(`${what} never gets the keys`, r.s === 400 && asked() === n, r); }
    const ok = await api(sam, 'PUT', '/api/me/onshape/keys', KEYS.ada), a = ok.j.account || {};
    check('right keys connect the account', ok.s === 200 && a.kind === 'keys' && !!a.name && a.allowance === 2500 && a.problem === null, ok); check('the one call of it is counted', a.usedYear === 1 && a.usedToday === 1 && asked() === n + 1, a);
    check('the keys never come back', !/fakeSecret|fakeAccess/.test(JSON.stringify([ok.j, (await api(sam, 'GET', '/api/me/onshape')).j])));
    check('the plan\'s calls a year can be set', (await api(sam, 'PATCH', '/api/me/onshape', { allowance: 5000 })).j.account?.allowance === 5000 && (await api(sam, 'PATCH', '/api/me/onshape', { allowance: 0 })).s === 400);
    check('somebody else does not see it', (await api(vera, 'GET', '/api/me/onshape')).j.account === null); check('without sign-in there is nothing', (await api(null, 'GET', '/api/me/onshape')).s === 401);
    const gone = await api(sam, 'DELETE', '/api/me/onshape'); check('the account can be disconnected', gone.s === 200 && gone.j.account === null, gone);
  },

  async oauth() {
    const jar = new Map([['kc_session', olga.jwt]]), go = async (url, cookies = jar) => { const r = await fetch(url.startsWith('/') ? BASE + url : url, { redirect: 'manual', headers: url.startsWith('/') || url.startsWith(BASE) ? { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {} }); for (const c of r.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); if (cookies === jar) jar.set(k, v); } return { s: r.status, to: r.headers.get('location') || '', text: await r.text() }; };
    const start = async () => { const a = await go('/api/onshape/oauth/start?next=/p/x'), b = await go(a.to); return { a, b }; };
    F.controls.oauth({ mode: 'deny', user: 'ada', expiresIn: 3600 }); const no = await start(), back = await go(no.b.to); check('a refusal at Onshape comes back to the page with a reason', back.s >= 300 && back.s < 400 && /^\/p\/x\?onshape_error=/.test(back.to), back);
    F.controls.oauth({ mode: 'auto' }); const { a, b } = await start(); check('"Connect with Onshape" goes to Onshape', a.s >= 300 && a.to.startsWith(`${F.url}/oauth/authorize?`) && /state=/.test(a.to), a);
    const stranger = await go(b.to, new Map([['kc_session', vera.jwt]])); check('the answer works only in the browser that asked', stranger.s === 400, stranger);
    const done = await go(b.to); check('and connects the account', done.to === '/p/x?onshape=ok' && (await api(olga, 'GET', '/api/me/onshape')).j.account?.kind === 'oauth', done);
    const again = await go(b.to); check('a second time the same answer is refused', again.s === 400, again);
    const o = await (await Board.make(olga, 'oauth')).linked(); check('a board is linked with it', !!o.link.studioTab);
    F.controls.oauth({ expireTokens: true }); await o.ed.move('U1', { x: 113 }); await o.step('an expired sign-in is renewed without a word', { sends: true }); await o.same('and the change arrives');
    F.controls.oauth({ expireTokens: true }); F.controls.revoke({ login: 'ada' }); const out = await o.sync(); check('a sign-in Onshape took back is said', out.s === 409 && code(out) === 'onshape_signin' && !!o.link.problem, out);
    check('on the account too', !!(await api(olga, 'GET', '/api/me/onshape')).j.account.problem); F.controls.revoke({ login: 'ada', revoked: false });
    const re = await start(); await go(re.b.to); await until(async () => !(await o.read()).problem, 3000); check('connecting again clears it', !o.link.problem, o.link.problem); await o.step('and the link goes on'); o.ed.close();
  },

  async first() {
    const b = await Board.make(fred, 'first'), documents = () => F.controls.state().documents.filter((d) => d.owner.name === 'Fred Free').length, before = documents();
    const no = await b.connect({ target: { new: { public: false } } }); check('a free plan is asked about a public document', no.s === 409 && code(no) === 'onshape_public_only', no); check('and nothing is left behind', documents() === before && !(await b.read()));
    const all = () => F.controls.calls().filter((c) => c.counted && c.user === 'fred').length, n = all(), yes = await b.connect({ target: { new: { public: true } } }); if (!check('a public one is made and linked', yes.s === 200 && !!yes.j.link, yes)) return;
    const l = b.link, made = all() - n; check(`making the link takes at most 10 calls (${made})`, made <= 10); check('they are counted on the link', l.callsTotal === made && l.callsToday === made, l);
    check('the link says what it is', l.docId === b.docId && l.name === 'first' && l.owner.me === true && l.url.includes(l.documentId) && l.url.includes(l.studioTab) && l.webhook === true && !l.problem && !!l.sentAt, l);
    const d = F.controls.state().documents.find((x) => x.id === l.documentId); check('the document is public, as was agreed', !!d && d.public === true, d);
    await b.same('the board in Onshape is the board here'); const s = await b.step('a first sync finds nothing to do', { max: 1, sends: false }); check('and says both are in step', s.j.in_step === true, s.j);
    const twice = await b.connect({ target: { new: { public: true } } }); check('the same board is not linked twice', twice.s === 409 && code(twice) === 'onshape_linked' && documents() === before + 1, twice); await b.read(); b.ed.close();
  },

  async existing() {
    const b = await Board.make(ada, 'existing'), doc = F.controls.document({ do: 'create', name: 'Enclosure', user: 'ada' }), had = F.controls.state().documents.find((x) => x.id === doc.id).tabs.length;
    for (const [what, url] of [['a web address that is not Onshape', 'https://example.com/documents/1'], ['an address without a document', 'https://cad.onshape.com/documents']]) { const r = await b.connect({ target: { url } }); check(`${what} is refused`, r.s === 400 && says(r).length > 10, r); }
    const theirs = F.controls.document({ do: 'create', name: 'Not hers', user: 'fred', public: false }), r = await b.connect({ target: { url: theirs.url } }); check('a document of somebody else is refused', code(r) === 'onshape_no_access', r);
    F.controls.document({ do: 'share', doc: theirs.id, user: 'ada', role: 'READ' }); const ro = await b.connect({ target: { url: theirs.url } }); check('one she may only look at, too', code(ro) === 'onshape_no_access' && F.controls.state().documents.find((x) => x.id === theirs.id).tabs.length === had, ro);
    const ok = await b.connect({ target: { url: doc.url } }); if (!check('an existing document takes the link', ok.s === 200, ok)) return;
    const tabs = F.controls.state().documents.find((x) => x.id === doc.id).tabs; check('as three new tabs, the others untouched', b.link.documentId === doc.id && tabs.length === had + 3 && tabs.some((t) => t.name === 'existing data.json') && tabs.some((t) => t.name === 'Junction features') && tabs.some((t) => t.name === 'existing'), tabs.map((t) => t.name));
    await b.same('the board is there'); await b.step('and in step', { max: 1 }); b.ed.close();
  },

  async edits() {
    const b = await (await Board.make(ada, 'edits')).linked(); await share(b.project, fred, 'editor');
    const r = await tool(ada, 'apply_changes', { project: b.project, document: b.file, title: 'Move U1', edits: [{ op: 'move', ref: 'U1', x: 113.5, y: 72, rotation: 45 }] }); check('an assistant moves U1', !r.error, r.error);
    await b.step('sent in three calls at most', { sends: true }); await b.same('U1 is where it was put');
    const f = await openBoard(fred, b.docId); await f.move('C1', { x: 121, y: 76, rot: 90 }); await f.move('J1', { side: 'bottom', rot: -20 }); await f.remove('H1'); await b.step('somebody else turns, flips and removes parts', { sends: true }, {}, fred); await b.same('all of it arrives');
    await f.add(hole('H2', 146, 86, 2.7)); await f.add(PARTS.U1('U2', [130, 80, 90])); await f.cutout([[108, 80], [114, 80], [114, 84], [108, 84]]); await f.keepout('Battery', [[102, 82], [106, 82], [106, 88], [102, 88]]);
    await b.step('a new part, hole, cutout and keep-out', { sends: true }); await b.same('all of it arrives');
    await f.outline([[100, 60], [155, 60], [155, 85], [150, 90], [100, 90]]); await b.step('another outline', { sends: true }); await b.same('it arrives');
    await b.step('nothing to do costs one call', { max: 1, sends: false }); await b.read(); check('Junction counted every call that Onshape did', b.link.callsTotal === b.calls() + 2, [b.link.callsTotal, b.calls(), 'and two that do not name the document: making it, and the webhook']); f.close(); b.ed.close();
  },

  async auto() {
    const b = await (await Board.make(nell, 'auto')).linked({ options: { auto: true } }); await sleep(1500); let n = b.calls();
    await b.ed.move('U1', { x: 116 }); await sleep(QUIET * 400); await b.ed.move('U1', { x: 117 }); check('nothing is sent while somebody is still editing', b.calls() === n);
    const there = () => near(b.look().parts.U1.x, 17); check('the board is sent by itself once it is quiet', await until(there, 15000), b.look().parts.U1); await until(async () => !(await b.read()).waiting, 8000);
    await sleep((QUIET + GAP) * 1000 + 1500); const spent = b.calls() - n; check(`in at most 4 calls (${spent})`, spent <= 4); n = b.calls(); await sleep((QUIET + GAP) * 1000 + 500); check('our own change does not start another sync', b.calls() === n, `${b.calls() - n} calls`); await b.same('both sides are the same');
    await b.ed.add('(segment (start 110 80) (end 120 80) (width 0.2) (layer "F.Cu") (net 0) (uuid "' + crypto.randomUUID() + '"))'); await sleep((QUIET + 1) * 1000 + 800); check('a track is nothing for Onshape', b.calls() === n, `${b.calls() - n} calls`);
    b.onshape({ op: 'transform', key: 'U1', dx: -2, dy: 1 }); check('a change in Onshape is noticed by itself and waits for review', await until(async () => (await b.read()).waiting === 'review', 15000), b.link); check('for one call', b.calls() - n <= 1, `${b.calls() - n} calls`);
    n = b.calls(); await sleep((QUIET + GAP) * 1000 + 500); check('and is not looked at again and again', b.calls() === n, `${b.calls() - n} calls`);
    const r = await b.review({ U1: 'accept' }); check('it is accepted', !r.error && near(b.ed.part('U1').x, 115), r); await until(async () => !(await b.read()).waiting, 10000); await sleep((QUIET + GAP) * 1000 + 500); await b.same('the answer needs no button either'); await b.read(); check('nothing waits any more', !b.link.waiting && !b.link.problem, b.link);
    await api(nell, 'PATCH', `${b.url}/${b.link.id}`, { auto: false }); n = b.calls(); await b.ed.move('U1', { x: 111 }); await sleep((QUIET + 1) * 1000 + 500); check('switched off, nothing goes by itself', b.calls() === n && (await b.read()).waiting === 'send', b.link);
    await api(nell, 'PATCH', `${b.url}/${b.link.id}`, { auto: true, dailyCap: 1 }); await sleep((QUIET + 1) * 1000 + 500); check('nor beyond the day\'s number of calls', b.calls() === n && (await b.read()).waiting === 'cap', b.link);
    const by = await b.sync(); check('but by hand it does', by.s === 200 && by.j.sent > 0, by); await api(nell, 'PATCH', `${b.url}/${b.link.id}`, { auto: false }); b.ed.close();
    const model = '(model "${KICAD9_3DMODEL_DIR}/Package_SO.3dshapes/SOIC-8_3.9x4.9mm_P1.27mm.step" (offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))';
    const h = await (await Board.make(nell, 'heights', { text: boardText().replace(/\(property "Height" "1\.75" .*?\(size 1 1\)\)\)\)/, () => model) })).linked({ options: { auto: true } }); check('linked while a 3D model was still being read: a sync is due', (await h.read()).waiting === 'send', h.link);
    check('it comes by itself, without an edit', await until(async () => !(await h.read()).waiting && !!h.link.checkedAt, 20000), h.link); await api(nell, 'PATCH', `${h.url}/${h.link.id}`, { auto: false }); await h.same('both sides are the same after it'); h.ed.close();
  },

  async moves() {
    const b = await (await Board.make(ada, 'moves')).linked(), at = b.ed.part('U1');
    b.onshape({ op: 'transform', key: 'U1', dx: 2, dy: -1.5, rotZ: 90 });
    const s = await b.step('a move in Onshape waits for review', { waits: ['U1'], sends: false }); check('with a sentence that names it', /U1/.test(s.j.text) && /U1/.test(JSON.stringify(s.j.proposals)), s.j); check('nothing moves here before that', near(b.ed.part('U1').x, at.x));
    const r = await b.review({ U1: 'accept' }); check('accepted, it moves here', !r.error && near(b.ed.part('U1').x, at.x + 2) && near(b.ed.part('U1').y, at.y + 1.5) && near(turn(b.ed.part('U1').rot - at.rot), 90, 0.01), [r, b.ed.part('U1')]);
    await b.step('and both agree'); await b.same('without moving it twice in Onshape');
    await b.ed.move('U1', { x: 108, y: 80, rot: 30 }); await b.step('moved again here, it follows in Onshape', { max: 5, sends: true }); await b.same('to the right place'); await b.step('for good', { max: 1, sends: false });
    b.onshape({ undo: true }); await b.step('the Transform is deleted in Onshape: no question', { sends: true }); await b.same('U1 stays where the board has it');
    b.onshape({ op: 'transform', key: 'C1', dx: 0, dy: 3 }); await b.step('a part below, too', { waits: ['C1'] }); const c = b.ed.part('C1'), no = await b.review({ C1: 'reject: The battery is there' }); check('turned down, it stays here', !no.error && near(b.ed.part('C1').y, c.y), no);
    await b.step('and goes back in Onshape'); await b.same('to where the board has it'); check('with the reason in Onshape', (b.data().tab.notes || []).some((t) => /battery is there/.test(t)), b.data().tab.notes); await b.step('it is not asked again', { max: 1, sends: false });
    b.onshape({ op: 'transform', key: 'C1', dx: 1.5, dy: 0.5 }); await b.step('another move of it is a new question', { waits: ['C1'] }); await b.review({ C1: 'accept' }); await b.step('taken this time'); await b.same('both agree');
    b.onshape({ op: 'transform', key: 'J1', rotZ: 179.99999 }); await b.step('half a turn, as a computer turns it', { waits: ['J1'] }); await b.review({ J1: 'accept' }); await b.step('taken'); await b.same('both agree'); await b.step('and once is enough', { max: 1, sends: false });
    b.onshape({ op: 'transform', key: 'J1', dx: 0.004, dy: -0.003 }); await b.step('four thousandths of a millimetre are nothing', { max: 1, sends: false });
    const u = b.ed.part('U1'), c1 = b.ed.part('C1'); b.onshape({ op: 'transform', key: 'U1', dx: 1 }); b.onshape({ op: 'transform', key: 'C1', dy: 1 }); await b.step('two moves in one review', { waits: ['C1', 'U1'] }); await b.ed.move('U1', { rot: 0 }); const half = await b.review({ U1: 'accept', C1: 'reject: no' });
    check('one taken, one not, and U1 was turned here meanwhile', !half.error && near(b.ed.part('U1').x, u.x + 1) && near(b.ed.part('C1').y, c1.y), [half, b.ed.part('U1')]); await b.step('and both sides', { max: 5 }); await b.same('agree'); await b.step('for good', { max: 1, sends: false });
    const j = [...b.ed.doc.items.values()].find((i) => i.kind === 'footprint' && i.ref === 'J1'), node = K.cloneNode(j.node), at0 = b.ed.part('J1'); node.splice(2, 0, ['locked', 'yes']); await b.ed.send([T.replacedChange(j, node)]); b.onshape({ op: 'transform', key: 'J1', dx: 3 }); await b.step('a part that is locked here', { waits: ['J1'] }); await b.review({ J1: 'accept' }); check('cannot be moved from there', near(b.ed.part('J1').x, at0.x)); await b.step('so it goes back', { max: 5 }); await b.same('both agree'); check('and Onshape\'s person reads why', (b.data().tab.notes || []).some((t) => /J1/.test(t) && /locked/i.test(t)), b.data().tab.notes); await b.step('once', { max: 1, sends: false });
    b.onshape({ op: 'transform', key: 'J1', rotX: 20 }); const tilt = await b.sync(); check('a part tilted off the board cannot be taken, and is named', tilt.s === 200 && /J1/.test(JSON.stringify(tilt.j)), tilt); b.ed.close();
  },

  async holes() {
    const b = await (await Board.make(ada, 'holes')).linked(), [ox, oy] = (await b.state()).state.origin, count = () => b.ed.items().filter((i) => i.kind === 'hole').length, n = count();
    b.onshape({ op: 'hole', x: 30, y: 5, d: 2.5 }); const s = await b.sync(); check('a hole drilled in Onshape waits for review', s.s === 200 && s.j.waiting === 'review' && s.j.proposals.length === 1, s); await b.review({ '*': 'accept' });
    const h = b.ed.items().find((i) => i.kind === 'hole' && near(i.x, ox + 30) && near(i.y, oy - 5)); if (!check('accepted, the board has it', count() === n + 1 && !!h && near(h.d, 2.5), b.ed.items().filter((i) => i.kind === 'hole'))) return;
    await b.step('and both agree'); await b.same('with one hole, not two'); await b.step('nothing more', { max: 1, sends: false });
    await b.ed.moveHole(h.name, { x: h.x + 4, y: h.y - 2 }); const m = await b.step('moved here, the new one is sent', { sends: true }), c = b.look().board.circles; check('the old one stays, because Onshape drilled it', c.some((q) => near(q[0], 30) && near(q[1], 5)) && c.some((q) => near(q[0], 34) && near(q[1], 7)), c);
    check('and Onshape\'s person is told', [m.j.text, ...(m.j.lines || []), ...(b.data().tab.notes || [])].some((t) => /hole/i.test(t) && /delete|remove/i.test(t)), [m.j, b.data().tab.notes]); await b.step('without asking for ever', { max: 1, sends: false });
    b.onshape({ undo: true }); await b.step('they delete it'); await b.same('both agree');
    b.onshape({ op: 'hole', x: 20, y: 3, d: 2 }); await b.sync(); await b.review({ '*': 'reject: A track runs there' }); await b.step('a hole turned down'); check('is not on the board', count() === n + 1); check('and says why in Onshape', (b.data().tab.notes || []).some((t) => /track runs there/.test(t)), b.data().tab.notes); await b.step('and is not asked again', { max: 1, sends: false });
    b.onshape({ undo: true }); await b.step('they delete it'); await b.same('both agree'); check('and the note goes', !(b.data().tab.notes || []).some((t) => /track runs there/.test(t)), b.data().tab.notes); b.ed.close();
  },

  async outline() {
    const b = await (await Board.make(ada, 'outline')).linked(), area = () => b.look().board.area, full = area();
    b.onshape({ op: 'cut', rect: [-1, 10, 6, 16] }); const s = await b.sync(); check('a cut in the edge waits for review', s.s === 200 && s.j.waiting === 'review' && s.j.proposals.length === 1, s); await b.review({ '*': 'accept' }); check('it is on the board after that', b.ed.items().find((i) => i.kind === 'board').poly.length === 8, b.ed.items().find((i) => i.kind === 'board'));
    await b.step('and both agree'); await b.same('cut once'); check('by 36 mm2', near(area(), full - 36, 0.01), area() - full); await b.step('nothing more', { max: 1, sends: false });
    b.onshape({ op: 'cut', rect: [44, 24, 51, 31] }); await b.sync(); await b.review({ '*': 'reject: The label goes there' }); await b.step('a cut that is turned down'); check('stays off the board', near(b.ed.items().find((i) => i.kind === 'board').poly.reduce((m, p) => Math.max(m, p[0]), 0), 150)); check('with the reason in Onshape', (b.data().tab.notes || []).some((t) => /label goes there/.test(t)), b.data().tab.notes); await b.step('and is not asked again', { max: 1, sends: false });
    b.onshape({ undo: true }); await b.step('they delete it'); await b.same('both agree');
    b.onshape({ op: 'cut', rect: [-1, 20, 4, 24] }); const o = b.ed.items().find((i) => i.kind === 'board').poly; await b.ed.outline(o.map(([x, y]) => [x > 149 ? 154 : x, y])); await b.ed.move('U1', { x: 118 });
    const both = await b.sync(); check('a cut there and a wider board here at once: the cut waits', both.s === 200 && both.j.waiting === 'review', both); check('the parts are sent meanwhile', near(b.look().parts.U1.x, 18), b.look().parts.U1); await b.review({ '*': 'accept' }); await b.step('taken', { max: 5 }); await b.same('both agree'); check('the wider board is not lost', near(b.look().board.box[2], 54, 0.01), b.look().board.box); await b.step('and that is all', { max: 1, sends: false });
    b.onshape({ op: 'fillet', corners: [[0, 0]], r: 3 }); await b.sync(); await b.review({ '*': 'accept' }); await b.step('a rounded corner is taken'); await b.same('as an arc'); await b.step('once', { max: 1, sends: false }); b.ed.close();
  },

  async keepouts() {
    const b = await (await Board.make(ada, 'keepouts')).linked();
    b.onshape({ op: 'keepout', name: 'Boss', rect: [30, 10, 36, 16], height: 8 }); const s = await b.sync(); check('a keep-out made in Onshape waits for review', s.s === 200 && s.j.waiting === 'review' && s.j.proposals.length === 1, s); await b.review({ '*': 'accept' });
    check('accepted, the board has it', b.ed.items().filter((i) => i.kind === 'keepout').length === 2, b.ed.items().filter((i) => i.kind === 'keepout')); await b.step('and both agree'); const k = b.look().keepouts; check('it is not sent back as a second one', k.filter((q) => near(q.box[0], 30) && near(q.box[1], 10)).length === 1, k); await b.step('nothing more', { max: 1, sends: false }); b.ed.close();
  },

  async deleted() {
    const b = await (await Board.make(ada, 'deleted')).linked(), has = (n) => !!b.look().parts[n];
    b.onshape({ op: 'delete', key: 'C1' }); const s = await b.step('a part deleted in Onshape is no question, because the schematic has it', { max: 1, sends: false }); check('but it is said', /C1/.test(s.j.text) && /delet/i.test(s.j.text), s.j); check('the board keeps it', !!b.ed.part('C1'));
    await b.ed.move('C1', { x: 123 }); await b.step('moved here, it stays away there'); check('as its person wanted', !has('C1')); await b.step('and that is all', { max: 1, sends: false }); b.onshape({ undo: true }); await b.step('they take the delete back'); await b.same('and it is where the board has it');
    b.onshape({ op: 'transform', key: 'J1', dx: 2 }); await b.ed.remove('J1'); await b.step('a part moved there and deleted here goes', { sends: true }); await b.same('both agree'); b.onshape({ op: 'fill', key: 'H1' }); await b.sync(); check('a filled hole waits for review', b.link.waiting === 'review', b.link); await b.review({ '*': 'accept' }); check('accepted, it is gone here', !b.ed.items().some((i) => i.kind === 'hole')); await b.step('and both'); await b.same('agree'); b.ed.close();
  },

  async filter() {
    const b = await (await Board.make(ada, 'filter')).linked({ options: { parts: 'tall', minHeight: 1.5 } }); check('only tall parts are sent', Object.keys(b.look().parts).sort().join() === 'J1,U1', b.look().parts); await b.step('the others are not "deleted in Onshape"', { max: 1, sends: false });
    await b.ed.move('C1', { x: 125 }); await b.step('moving a small one is nothing for Onshape', { max: 1, sends: false }); const set = async (o) => { const r = await api(ada, 'PATCH', `${b.url}/${b.link.id}`, o); b.link = r.j.link; return r; };
    await set({ parts: 'none' }); await b.step('no parts at all', { sends: true }); check('Onshape has none', !Object.keys(b.look().parts).length); await b.step('and that is no question either', { max: 1, sends: false }); await set({ parts: 'all' }); await b.step('all parts', { sends: true }); await b.same('they are all there'); b.ed.close();
  },

  async shapes() {
    const b = await (await Board.make(ada, 'shapes')).linked(), line = (kind, pts) => `(${kind} ${pts} (stroke (width 0.05) (type solid)) (layer "F.CrtYd") (uuid "${crypto.randomUUID()}"))`, pad = (x, y) => `(pad "1" smd rect (at ${x} ${y}) (size 1 1) (layers "F.Cu" "F.Mask") (uuid "${crypto.randomUUID()}"))`;
    const can = footprint('C7', 'Capacitor_SMD:CP_Elec_6.3x7.7', [112, 82], 'F.Cu', `${height(7.7)} ${line('fp_circle', '(center 0 0) (end 3.4 0)')} ${pad(-2, 0)}`), test = footprint('TP1', 'TestPoint:TestPoint_Pad_D1.0mm', [146, 72], 'F.Cu', `${line('fp_circle', '(center 0 0) (end 1 0)')} ${pad(0, 0)}`);
    const crystal = footprint('Y1', 'Crystal:Crystal_HC49-4H_Vertical', [122, 77, 20], 'F.Cu', `${height(3.5)} ${line('fp_line', '(start -3 -2.5) (end 3 -2.5)')} ${line('fp_arc', '(start 3 -2.5) (mid 5.5 0) (end 3 2.5)')} ${line('fp_line', '(start 3 2.5) (end -3 2.5)')} ${line('fp_arc', '(start -3 2.5) (mid -5.5 0) (end -3 -2.5)')} ${pad(-2, 0)}`);
    await b.ed.send([can, crystal, test].map((t) => T.addedChange(b.ed.doc, K.parse(t)))); await b.step('a round part, one with round ends and a test point', { sends: true }); await b.same('are where they belong'); check('the test point has no body there', !b.look().parts.TP1 && !!b.look().parts.C7, b.look().parts); await b.step('which is no difference', { max: 1, sends: false });
    b.onshape({ op: 'transform', key: 'C7', dx: 2, dy: -1, rotZ: 45 }); b.onshape({ op: 'transform', key: 'Y1', dx: -1, dy: 1.5, rotZ: 90 }); await b.step('both moved and turned there', { waits: ['C7', 'Y1'] }); await b.review({ '*': 'accept' }); await b.step('taken'); await b.same('they are at the same places on both sides');
    b.onshape({ op: 'transform', key: 'Y1', flip: true }); await b.step('one put on the other side there', { waits: ['Y1'] }); await b.review({ '*': 'reject' }); await b.step('not wanted: it goes back', { max: 5 }); await b.same('and is on top again'); b.onshape({ clear: true }); await b.step('all Transforms deleted', { sends: true }); await b.same('they stay where they are'); b.ed.close();
  },

  async odd() {
    const none = await Board.make(ada, 'open', { text: boardText({ outline: false }) }); let why = ''; try { const r = await none.connect(); why = r.s === 200 ? '' : says(r); } catch (e) { why = e.message; } check('a board without an outline is told so', /outline|Edge\.Cuts/i.test(why), why); none.ed.close();
    const b = await (await Board.make(ada, 'odd')).linked(); b.onshape({ op: 'transform', key: 'C1', dx: 1, dy: 2, rotZ: 90 }); await b.step('a part below the board, moved and turned', { waits: ['C1'] }); await b.review({ C1: 'accept' }); await b.step('taken'); await b.same('to the right side'); b.onshape({ clear: true }); await b.step('its Transform deleted', { sends: true }); await b.same('it stays');
    const edge = [...b.ed.doc.items.values()].filter((i) => i.node && JSON.stringify(i.node).includes('"Edge.Cuts"') && i.kind !== 'footprint'), was = b.look().board.area; await b.ed.send(edge.map((i) => T.removedChange(i))); const gone = await b.sync();
    check('the outline deleted here: said, and Onshape keeps its board', /outline/i.test(says(gone)) && near(b.look().board?.area, was, 0.01), [gone, b.look().board]); await b.ed.send([T.addedChange(b.ed.doc, K.parse(`(gr_rect (start 100 60) (end 150 90) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "${crypto.randomUUID()}"))`))]); await b.step('drawn again'); await b.same('both agree'); b.ed.close();
  },

  async whole() {
    const b = await (await Board.make(ada, 'whole')).linked(), u = b.ed.part('U1'); b.onshape({ op: 'transform', key: '*', dx: 12, dy: 5, rotZ: 90 }); await b.step('the whole board moved and turned in Onshape is its own business', { max: 1, sends: false });
    await b.ed.move('C1', { x: 123 }); await b.step('changes go on', { sends: true }); await b.step('and once', { max: 1, sends: false }); b.onshape({ op: 'transform', key: 'U1', dx: 2 }); await b.step('a part moved on that board waits', { waits: ['U1'] }); await b.review({ U1: 'accept' });
    const v = b.ed.part('U1'); check('and moves in the board\'s own direction', near(Math.abs(v.y - u.y), 2) && near(v.x, u.x) && near(turn(v.rot - u.rot), 0, 0.01), [u, v]); await b.step('both agree', { max: 5 }); await b.step('for good', { max: 1, sends: false }); b.onshape({ clear: true }); await b.step('all of it deleted in Onshape', { max: 5 }); await b.same('everything is where the board has it');
    b.onshape({ op: 'thickness', t: 2 }); const t = await b.sync(); check('a thicker board there is said, not taken', t.s === 200 && /thick/i.test(says(t)) && !(t.j.proposals || []).length, t); b.onshape({ undo: true }); b.onshape({ op: 'cut', rect: [22, -1, 24, 31] }); const two = await b.sync(); check('a board cut in two there is said', two.s === 200 && /piece|two|apart|split/i.test(says(two)), two); b.onshape({ undo: true }); b.onshape({ op: 'delete', key: 'BOARD' }); const no = await b.sync(); check('a board deleted there is said, and nothing here is', no.s === 200 && /delet|gone/i.test(says(no)) && b.ed.items().some((i) => i.kind === 'board'), no); b.onshape({ undo: true }); await b.step('all undone'); await b.same('both agree'); b.ed.close();
  },

  async undo() {
    const b = await (await Board.make(ada, 'undo')).linked(), x = b.ed.part('U1').x; b.onshape({ op: 'transform', key: 'U1', dx: 3 }); await b.step('a move waits for review', { waits: ['U1'] }); const r = await b.review({ U1: 'accept' }); await b.step('taken');
    const u = await tool(ada, 'undo_changes', { project: b.project, change_id: r.data?.change_id }); check('and undone here', !u.error && near(b.ed.part('U1').x, x), u); await b.step('it is a question again', { waits: ['U1'] }); await b.review({ U1: 'reject' }); await b.step('turned down this time'); await b.same('both agree'); await b.step('for good', { max: 1, sends: false }); b.ed.close();
  },

  async addins() {
    const b = await (await Board.make(ada, 'addins')).linked(), x = (o) => tool(ada, 'mcad_exchange', { project: b.project, ...o }), base = await x({ action: 'send_baseline', inline: true }); check('the same board also goes to FreeCAD', !base.error, base);
    b.onshape({ op: 'transform', key: 'U1', dx: 2 }); await b.step('a move in Onshape waits', { waits: ['U1'] }); await b.review({ U1: 'accept' }); await b.step('taken'); const st = await x({ action: 'status' }); check('FreeCAD still has to hear of it', (st.data?.since_baseline?.changed || []).some((c) => c.name === 'U1') && st.data.baseline, st);
    const c = b.ed.find('component', 'C1'), idx = X.writeIdx({ kind: 'changes', items: [], system: 'FreeCAD', changes: [{ item: { ...c, x: c.x + 1 }, was: c }] }), held = await x({ action: 'import', idx, hold: true, file: 'FreeCAD.idx' }); check('FreeCAD proposes a move', !held.error && held.data.held === true, held);
    b.onshape({ op: 'transform', key: 'J1', dx: 1 }); const s = await b.sync(), box = await x({ action: 'status' }); check('Onshape\'s next move does not push it out', s.s === 200 && box.data?.inbox?.from === 'FreeCAD', [s, box]); check('and the sync says what it waits for', /FreeCAD|another|other/i.test(says(s)), s); await b.review({ C1: 'accept' }); check('FreeCAD\'s move is taken', near(b.ed.part('C1').x, c.x + 1));
    await b.step('then it is Onshape\'s turn', { waits: ['J1'] }); check('and C1 has moved there', near(b.look().parts.C1.x, c.x + 1 - 100), b.look().parts.C1); await b.review({ J1: 'accept' }); await b.step('taken too'); await b.same('both agree'); b.ed.close();
  },

  async real() {
    const demos = path.resolve(SERVER_DIR, '../demos');
    for (const f of ['stickhub/StickHub.kicad_pcb', 'royalblue54L_feather/RoyalBlue54L-Feather.kicad_pcb', 'cm5_minima/CM5_MINIMA_3.kicad_pcb']) {
      const file = path.join(demos, f), name = path.basename(f, '.kicad_pcb'); if (!fs.existsSync(file)) { check(`${name} is there`, false, file); continue; } const t = Date.now(), b = await (await Board.make(ada, name, { text: fs.readFileSync(file, 'utf8') })).linked(), n = b.ed.items().filter((i) => i.kind === 'component').length;
      check(`${name}, ${n} parts: Onshape builds all of it`, !b.look().problems.length, b.look().problems); await b.same(`${name}: it is the same board`); await b.step(`${name}: the heights its 3D models have may still go out`, { max: 3 }); await b.step(`${name}: in step`, { max: 1, sends: false }); const p = b.ed.items().find((i) => i.kind === 'component'); await b.ed.move(p.name, { x: p.x + 1, rot: turn((p.rot || 0) + 15) }); await b.step(`${name}: ${p.name} is moved`, { sends: true }); await b.same(`${name}: it arrives (${((Date.now() - t) / 1000).toFixed(1)} s in all)`); b.ed.close();
    }
  },

  async trouble() {
    const b = await (await Board.make(ada, 'trouble')).linked(); let x = 110; const nudge = () => b.ed.move('U1', { x: x += 1 }), good = async (name) => { await b.step(name, { max: 8 }); await b.same('and both agree'); check('no trouble is left on the link', !b.link.problem, b.link.problem); };
    await nudge(); F.controls.next({ status: 429, retryAfter: 1 }); await good('asked to wait a second, it waits');
    await nudge(); F.controls.next({ status: 429, retryAfter: 120 }); let r = await b.sync(); check('asked to wait two minutes, it says so', r.s === 409 && code(r) === 'onshape_busy', r); await good('and goes on later');
    await nudge(); F.controls.next({ status: 500, match: 'featurescript' }); await good('one failure of Onshape\'s own is tried again');
    await nudge(); F.controls.next({ drop: true, count: 9 }); r = await b.sync(); check('Onshape cannot be reached: said', r.s >= 400 && code(r) === 'onshape_unreachable', r); F.controls.next({ clear: true }); await good('and later everything arrives');
    await nudge(); F.controls.next({ drop: 'after', match: 'blobelements' }); r = await b.sync(); check('the answer to a send got lost: said', r.s >= 400, r); await good('the next sync finds out what arrived'); await b.step('and sends nothing twice', { max: 1, sends: false });
    await nudge(); F.controls.next({ status: 402 }); r = await b.sync(); check('the plan\'s calls are used up: said', r.s === 409 && code(r) === 'onshape_limit' && b.link.waiting === 'trouble' && /call/i.test(b.link.problem), [r, b.link]); await good('and it goes on when Onshape allows it');
    const used = (await api(ada, 'GET', '/api/me/onshape')).j.account.usedYear; await api(ada, 'PATCH', '/api/me/onshape', { allowance: used }); await nudge(); const n = F.controls.calls().length; r = await b.sync(); check('the number set here is used up: nothing is sent at all', r.s === 409 && code(r) === 'onshape_limit' && F.controls.calls().length === n, r); await api(ada, 'PATCH', '/api/me/onshape', { allowance: 100000 }); await good('and with more it goes on');
    await nudge(); F.controls.revoke({ login: 'ada' }); r = await b.sync(); check('keys deleted in Onshape: said', r.s === 409 && code(r) === 'onshape_signin' && !!b.link.problem, r); F.controls.revoke({ login: 'ada', revoked: false }); await api(ada, 'PUT', '/api/me/onshape/keys', KEYS.ada); await until(async () => !(await b.read()).problem, 3000); await good('connected again, it goes on');
    b.onshape({ op: 'noBoard' }); r = await b.sync(); check('the board feature deleted in Onshape: said, and no part is "deleted"', !!b.link.problem && b.link.problemCode === 'deleted' && !(r.j.proposals || []).length, [r, b.link]); b.onshape({ undo: true }); await good('undone, it goes on');
    b.onshape({ op: 'fail', text: 'The outline crosses itself' }); r = await b.sync(); check('the board feature fails in Onshape: said with its reason', /crosses itself/.test(b.link.problem || ''), [r, b.link]); b.onshape({ undo: true }); await good('repaired, it goes on');
    F.controls.document({ doc: b.link.documentId, do: 'unshare', user: 'ada' }); F.controls.document({ doc: b.link.documentId, do: 'delete' }); await nudge(); r = await b.sync(); check('the document deleted in Onshape: said', code(r) === 'onshape_no_access' && !!b.link.problem, [r, b.link]); F.controls.document({ doc: b.link.documentId, do: 'restore' }); await good('taken out of the bin, it goes on'); b.ed.close();
  },

  async stale() {
    const b = await (await Board.make(ada, 'stale')).linked(); F.controls.stale({ on: true });
    try { await b.ed.move('U1', { x: 119 }); await b.step('Onshape keeps showing the old data: the feature is linked to the new', { max: 8, sends: true }); await b.same('and the board is up to date'); } finally { F.controls.stale({ on: false }); } b.ed.close();
  },

  async people() {
    const b = await (await Board.make(ada, 'people')).linked(); await share(b.project, fred, 'editor'); await share(b.project, vera, 'viewer'); const url = `${b.url}/${b.link.id}`;
    const seen = await api(vera, 'GET', `${b.url}?doc=${b.docId}`); check('a viewer sees the link', seen.s === 200 && seen.j.link.id === b.link.id && seen.j.link.owner.me === false && seen.j.account === null, seen); for (const [m, u, body] of [['POST', `${url}/sync`, {}], ['PATCH', url, { auto: true }], ['DELETE', url]]) { const r = await api(vera, m, u, body); check(`but may not ${m.toLowerCase()} it`, r.s === 403, r); }
    const out = await api(sam, 'GET', `${b.url}?doc=${b.docId}`); check('somebody outside sees nothing', out.s === 404 || out.s === 403, out); check('nor through another project', (await api(ada, 'POST', `/api/projects/${(await project(ada, 'empty', { 'e.kicad_pro': '{}', 'e.kicad_pcb': boardText() })).project}/onshape/${b.link.id}/sync`, {})).s === 404);
    const f = await openBoard(fred, b.docId); await f.move('U1', { x: 114 }); await b.step('an editor without an Onshape account of his own syncs with hers', { sends: true }, {}, fred); await b.same('it arrives'); const del = await api(fred, 'DELETE', url); check('he may not remove her link', del.s === 403, del);
    await f.move('U1', { x: 116 }); const seq = b.data().tab.seq, two = await Promise.all([b.sync(), b.sync({}, fred)]); check('two people press Sync at once: both get an answer', two.every((r) => r.s === 200), two); check('and the board is sent once', b.data().tab.seq === seq + 1, [seq, b.data().tab.seq]); await b.same('both sides agree');
    const st = await b.state(), old = await api(ada, 'PUT', `${url}/state`, { state: st.state, rev: st.rev - 1 }); check('an answer from an older sync is refused', old.s === 409 && code(old) === 'stale', old);
    b.onshape({ op: 'hole', x: 30, y: 5, d: 2.5 }); b.onshape({ op: 'transform', key: 'U1', dx: 3 }); await b.sync(); const n = b.ed.items().filter((i) => i.kind === 'hole').length, answers = await Promise.all([b.review({ '*': 'accept' }), b.review({ '*': 'accept' }, fred)]); await sleep(200);
    check('two people accept the same changes at once: they are made once', b.ed.items().filter((i) => i.kind === 'hole').length === n + 1 && near(b.ed.part('U1').x, 119), [answers, b.ed.part('U1')]); const late = await b.review({ '*': 'reject' }, fred); check('somebody later is told that nothing waits', !!late.error || !(late.data.proposals || []).length, late); await b.step('and both sides', { max: 5 }); await b.same('agree'); f.close(); b.ed.close();
  },

  async boards() {
    const files = { 'main.kicad_pcb': boardText(), 'side.kicad_pcb': boardText() }, a = await Board.make(ada, 'main', { files }), doc = F.controls.document({ do: 'create', name: 'Two boards', user: 'ada' }); await a.linked({ target: { url: doc.url } });
    const b = await Board.make(ada, 'side', { in: { project: a.project, docs: a.docs } }); await b.linked({ target: { url: doc.url } }); check('two boards of one project are linked into one document', a.link.documentId === b.link.documentId && a.link.studioTab !== b.link.studioTab && a.link.featureTab !== b.link.featureTab);
    check('each board has its own link', (await a.read()).id !== (await b.read()).id); await a.ed.move('U1', { x: 118 }); await a.step('one is changed and sent', { sends: true }); await a.same('it arrives'); check('the other stays as it was', near(b.look().parts.U1.x, 10)); await b.step('and has nothing to send', { max: 1, sends: false });
    a.onshape({ op: 'transform', key: 'C1', dx: 2 }); b.onshape({ op: 'transform', key: 'J1', dy: 2 }); const ra = await a.sync(), rb = await b.sync(); check('both are changed in Onshape: the first waits for review', ra.s === 200 && ra.j.waiting === 'review', ra); check('the second says what it waits for', rb.s === 200 && /J1|review/i.test(JSON.stringify(rb.j)), rb);
    const y = b.ed.part('J1').y, r1 = await a.review({ C1: 'accept' }); check('the first is taken on its own board', !r1.error && near(a.ed.part('C1').x, 122) && near(b.ed.part('C1').x, 120), [r1, a.ed.part('C1'), b.ed.part('C1')]); await a.step('and is done'); await a.same('both agree');
    if (rb.j.waiting !== 'review' || !(await b.review()).data?.proposals?.length) await b.sync(); const r2 = await b.review({ J1: 'accept' }); check('then the second on its own', !r2.error && near(b.ed.part('J1').y, y - 2) && near(a.ed.part('J1').y, y), [r2, b.ed.part('J1')]); await b.step('and is done'); await b.same('both agree'); a.ed.close(); b.ed.close();
  },

  async webhooks() {
    const b = await (await Board.make(ada, 'webhooks')).linked(), hook = F.controls.state().hooks.find((h) => h.url.includes(b.link.id)), body = JSON.stringify({ event: 'onshape.model.lifecycle.changed', documentId: b.link.documentId }); if (!check('Onshape has the address to call', !!hook)) return; await sleep(400); await b.sync(); await b.longAgo(); await b.read(); const at = b.link.changedInOnshapeAt;
    for (const [what, u] of [['a wrong secret', hook.url.replace(/[^/]+$/, 'x'.repeat(44))], ['an unknown link', `${BASE}/api/onshape/webhook/${crypto.randomUUID()}/${'y'.repeat(44)}`]]) { const r = await fetch(u, { method: 'POST', body, headers: { 'content-type': 'application/json' } }); await sleep(150); await b.read(); check(`${what} is answered and ignored`, r.status === 200 && b.link.changedInOnshapeAt === at, [r.status, b.link.changedInOnshapeAt]); }
    F.controls.webhooks({ mode: 'twice' }); b.onshape({ op: 'transform', key: 'U1', dx: 1 }); F.controls.webhooks({ mode: 'normal' }); check('a change in Onshape is noticed and shown', await until(async () => (await b.read()).changedInOnshapeAt !== at, 4000), b.link); await b.step('one change reported twice is one question', { waits: ['U1'] }); await b.review({ U1: 'accept' }); await b.step('and one answer'); await b.same('both agree');
    F.controls.webhooks({ register: 'late' }); const c = await Board.make(ada, 'late'); await c.linked(); F.controls.webhooks({ register: 'first' }); check('a webhook confirmed late works too', c.link.webhook === true); c.ed.close(); b.ed.close();
  },

  async remove() {
    const b = await (await Board.make(ada, 'remove')).linked(), doc = b.link.documentId, tabs = () => F.controls.state().documents.find((d) => d.id === doc).tabs.map((t) => t.id), three = [b.link.dataTab, b.link.featureTab, b.link.studioTab], hooks = () => F.controls.state().hooks.filter((h) => h.url.includes(b.link.id)).length;
    const id = b.link.id; let r = await api(ada, 'DELETE', `${b.url}/${id}?tabs=keep`); check('the link is removed, the tabs stay', r.s === 200 && three.every((t) => tabs().includes(t)) && !F.controls.state().hooks.some((h) => h.url.includes(id)), r); await b.read(); check('Junction forgot it', b.link === null); check('a sync of it is refused', (await api(ada, 'POST', `${b.url}/${id}/sync`, {})).s === 404);
    await b.linked({ target: { url: `https://cad.onshape.com/documents/${doc}` } }); const mine = [b.link.dataTab, b.link.featureTab, b.link.studioTab]; check('the board can be linked again', !mine.some((t) => three.includes(t))); check('with a webhook of its own', hooks() === 1); r = await api(ada, 'DELETE', `${b.url}/${b.link.id}?tabs=delete`); check('removed with its tabs, the older ones stay', r.s === 200 && !mine.some((t) => tabs().includes(t)) && three.every((t) => tabs().includes(t)), [r, tabs()]); b.ed.close();
    const c = await (await Board.make(ada, 'gone')).linked(), cid = c.link.id; c.ed.close(); r = await api(ada, 'DELETE', `/api/projects/${c.project}?permanent=true`); if (r.s >= 400) await db.query('DELETE FROM projects WHERE id = $1', [c.project]); check('a deleted project takes its webhook away', await until(() => !F.controls.state().hooks.some((h) => h.url.includes(cid)), 8000), F.controls.state().hooks.length);
  },

  async tool() {
    const b = await Board.make(ada, 'tool'), x = (o) => tool(ada, 'mcad_exchange', { project: b.project, action: 'onshape', ...o }); let r = await x({ do: 'status' }); check('an assistant is told that the board has no link', !r.error || /link/i.test(r.error), r);
    r = await x({ do: 'link' }); await b.read(); check('and links it', !r.error && !!b.link && /Onshape/.test(r.data.text), r); if (!b.link) return; await b.same('the board is there'); r = await x({ do: 'options', auto: false, parts: 'all' }); await b.read(); check('sets the options', !r.error && b.link.auto === false, r);
    await b.ed.move('U1', { x: 115 }); r = await x({ do: 'sync' }); check('syncs', !r.error && r.data.sent > 0, r); await b.same('and the change arrives'); r = await x({ do: 'status' }); check('says how it stands', !r.error && typeof r.data.text === 'string', r); r = await x({ do: 'unlink' }); await b.read(); check('and removes the link', !r.error && b.link === null, r); b.ed.close();
  },
};

// ------------------------------------------------------------------ run

const only = process.argv.slice(2).filter((a) => !a.startsWith('-')); for (const n of only) if (!TESTS[n]) { console.error(`No part "${n}". Parts: ${Object.keys(TESTS).join(', ')}`); process.exit(2); }
const t0 = Date.now(); let bad = 0;
try {
  await startServer(); await db.connect(); ada = await person(1, 'Ada'); fred = await person(2, 'Fred'); vera = await person(3, 'Vera'); olga = await person(4, 'Olga'); sam = await person(5, 'Sam'); nell = await person(6, 'Nell');
  const own = F.controls.user({ login: 'nell', name: 'Nell' }); KEYS.nell = { accessKey: own.accessKey, secretKey: own.secretKey };
  for (const [who, k] of [[ada, 'ada'], [fred, 'fred'], [nell, 'nell']]) { const r = await api(who, 'PUT', '/api/me/onshape/keys', { ...KEYS[k], allowance: 100000 }); if (r.s !== 200) throw new Error(`${k} could not connect: ${JSON.stringify(r.j)}`); }
  const run = (n) => here.run(n, async () => {
    if (only.length && !only.includes(n)) return; const t = Date.now();
    try { await TESTS[n](); } catch (e) { check('ran to its end', false, e.stack || String(e)); } console.log(`      ${n}: ${((Date.now() - t) / 1000).toFixed(1)} s`);
  }), row = async (names) => { for (const n of names) await run(n); };
  // the automatic sync mostly waits: beside the parts that leave Onshape as it is; the others break it on purpose, one by one
  const breaking = ['oauth', 'webhooks', 'stale', 'trouble', 'remove']; await Promise.all([run('auto'), row(Object.keys(TESTS).filter((n) => n !== 'auto' && !breaking.includes(n)))]); await row(breaking);
} catch (e) { bad = 1; console.error(e.stack || e); }
console.log(`\n${pass} passed, ${fail} failed, ${((Date.now() - t0) / 1000).toFixed(0)} s${failed.length ? '\n' + failed.map((f) => `  ${f}`).join('\n') : ''}`);
ended = true; child?.kill(); await db.end().catch(() => {}); await F.close(); if (!process.env.E2E_KEEP) fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail || bad ? 1 : 0);
