// The enclosure from Onshape, from end to end: a real Junction server (src/onshape.rs, src/onshape_step.rs), the
// headless editor's bringEnclosure (web/domains/assembly/mcp/onshape-enclosure.ts) with the real modelling kernel,
// and scripts/fake-onshape.mjs in place of Onshape.  No browser and no internet.
//
//   E2E_PG_URL=postgres://… node scripts/onshape-enclosure-e2e.mjs [folder for pictures]
//
// E2E_SERVER       the server program (default: target/release, then target/debug)      E2E_PORT  its port (8150)
// KC_FAKE_ONSHAPE  the stand-in, when it is not beside this file
// E2E_HOST_JS      a build of the tool host (static/dist/mcp-host.js after `npm run build:mcp`): the server uses it, and the
//                  enclosure is also asked for as the window and an AI assistant do it, through the server
// E2E_BROWSER=1    also open the assembly in the app, in Chromium (Playwright), where the board is drawn too
// The database is a throwaway one: the server makes its tables, the script adds its own person.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const pg = require('pg'), esbuild = require('esbuild');
const HERE = path.dirname(fileURLToPath(import.meta.url)), SERVER_DIR = path.resolve(HERE, '..');
const { startFake } = await import(pathToFileURL(process.env.KC_FAKE_ONSHAPE || path.join(HERE, 'fake-onshape.mjs')).href);
const PG_URL = process.env.E2E_PG_URL, PORT = +(process.env.E2E_PORT || 8150), BASE = `http://127.0.0.1:${PORT}`, SECRET = crypto.randomBytes(24).toString('hex');
const PROGRAM = process.env.E2E_SERVER || ['target/release/kicad-collab-server', 'target/debug/kicad-collab-server'].map((p) => path.join(SERVER_DIR, p)).find((p) => fs.existsSync(p));
if (!PG_URL || !PROGRAM) { console.error('E2E_PG_URL (a throwaway database) and a built server (cargo build, or E2E_SERVER) are required.'); process.exit(2); }
const PICTURES = process.argv[2] ? path.resolve(process.argv[2]) : null, TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'onshape-enclosure-'));

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail !== '' ? ' -- ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 1200) : ''}`); if (ok) pass++; else fail++; return ok; };
const until = async (fn, ms = 10000, every = 100) => { const t = Date.now(); for (;;) { const v = await fn(); if (v || Date.now() - t > ms) return v; await new Promise((r) => setTimeout(r, every)); } };
const near = (a, b, tol = 0.01) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= tol);

// ---------------------------------------------------------------- the stand-in for Onshape
const F = await startFake({ port: 0, quiet: true });
const test = async (p, b) => { const r = await fetch(`${F.url}/__test/${p}`, b === undefined ? {} : { method: 'POST', body: JSON.stringify(b) }); const j = await r.json(); if (!r.ok) throw new Error(`${p}: ${JSON.stringify(j)}`); return j; };

// ---------------------------------------------------------------- the server and its person
const log = path.join(TMP, 'server.log'), out = fs.openSync(log, 'w'), HOST = process.env.E2E_HOST_JS ? path.resolve(process.env.E2E_HOST_JS) : '', hosted = {};
// the server starts `<node> --max-old-space-size=… <its own copy of mcp-host.js>`: the same with this one
if (HOST) { hosted.KC_NODE = path.join(TMP, 'node'); fs.writeFileSync(hosted.KC_NODE, `#!/bin/sh\nexec "${process.execPath}" "$1" "${HOST}"\n`, { mode: 0o755 }); }
if (!process.env.KC_OCC_WASM) process.env.KC_OCC_WASM = path.join(SERVER_DIR, 'node_modules/replicad-opencascadejs/dist/replicad_single.wasm');
let ended = false;
const child = spawn(PROGRAM, [], { cwd: SERVER_DIR, stdio: ['ignore', out, out], env: { ...process.env, DATABASE_URL: PG_URL, JWT_SECRET: SECRET, PUBLIC_URL: BASE, PORT: String(PORT), KC_BIND_ADDR: '127.0.0.1', GITHUB_CLIENT_ID: 'e2e', GITHUB_CLIENT_SECRET: 'e2e',
  KC_ONSHAPE_TEST_BASE: F.url, KC_ONSHAPE_STEP_PACE: '0.02', KC_DEV_LOGIN: '1', KC_ONSHAPE_QUIET_S: '3600', ...hosted, RUST_LOG: 'info,sqlx=warn' } });
const end = async (code) => { if (ended) return; ended = true; child.kill('SIGTERM'); await F.close(); if (!fail && !code) fs.rmSync(TMP, { recursive: true, force: true }); else console.log(`the server's log: ${log}`); process.exit(code); };
child.on('exit', (c) => { if (!ended) { console.error(`The server stopped (${c}).`, fs.readFileSync(log, 'utf8').slice(-2000)); void end(1); } });
process.on('unhandledRejection', (e) => { console.error(e); void end(1); });
if (!(await until(async () => { try { return (await fetch(`${BASE}/healthz`)).ok; } catch { return false; } }, 90000, 200))) { console.error('the server did not start'); await end(1); }
const db = new pg.Client({ connectionString: PG_URL }); await db.connect();
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url'), jwt = (sub, login) => { const now = Math.floor(Date.now() / 1000), t = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, login, iat: now, exp: now + 7200 })}`; return `${t}.${crypto.createHmac('sha256', SECRET).update(t).digest('base64url')}`; };
const login = 'onshape-enclosure', id = Number((await db.query('INSERT INTO users (github_id, login, name) VALUES (-9790, $1, $2) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id', [login, 'Ada'])).rows[0].id);
for (const t of ['projects WHERE owner_id', 'onshape_accounts WHERE user_id', 'onshape_calls WHERE user_id']) await db.query(`DELETE FROM ${t} = $1`, [id]);
const token = jwt(id, login);
const api = async (method, url, body) => { const r = await fetch(BASE + url, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body) }), t = await r.text(); let j = t; try { j = JSON.parse(t); } catch { /* text */ } return { s: r.status, j }; };

// ---------------------------------------------------------------- a board of 50 x 30 mm from (100, 60), a chip and a connector on it, a mounting hole
const u = () => crypto.randomUUID(), part = (ref, at, h, w, d) => `(footprint "Test:${ref}" (layer "F.Cu") (uuid "${u()}") (at ${at.join(' ')}) (attr smd) (property "Reference" "${ref}" (at 0 -1.5) (layer "F.SilkS") (uuid "${u()}") (effects (font (size 1 1) (thickness 0.15))))
  (property "Height" "${h}" (at 0 0) (layer "F.Fab") (hide yes) (uuid "${u()}") (effects (font (size 1 1)))) (fp_rect (start ${-w / 2} ${-d / 2}) (end ${w / 2} ${d / 2}) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd") (uuid "${u()}")) ${[-1, 1].map((x, n) => `(pad "${n + 1}" smd rect (at ${x} 0) (size 1 1) (layers "F.Cu" "F.Mask") (uuid "${u()}"))`).join(' ')})`;
const BOARD = `(kicad_pcb (version 20260728) (generator "pcbnew") (general (thickness 1.6))
 (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (31 "F.CrtYd" user) (29 "B.CrtYd" user) (5 "F.SilkS" user) (7 "B.SilkS" user) (35 "F.Fab" user)) (net 0 "")
 (gr_rect (start 100 60) (end 150 90) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "${u()}"))
 ${part('U1', [110, 70, 90], 1.75, 7, 5)} ${part('J1', [143, 80, 0], 5, 8, 9)}
 (footprint "MountingHole:3.2" (layer "F.Cu") (uuid "${u()}") (at 104 64) (property "Reference" "H1" (at 0 -3) (layer "F.SilkS") (uuid "${u()}") (effects (font (size 1 1)))) (pad "" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2) (layers "*.Cu" "*.Mask") (uuid "${u()}")))
)`;
function zip(files) {
  const all = [], dir = []; let at = 0; const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; }, u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
  for (const [name, text] of Object.entries(files)) { const n = Buffer.from(name), d = Buffer.from(text), head = Buffer.concat([u16(20), u16(0x800), u16(0), u16(0), u16(0x5b21), u32(zlib.crc32(d)), u32(d.length), u32(d.length), u16(n.length), u16(0)]); all.push(u32(0x04034b50), head, n, d); dir.push(u32(0x02014b50), u16(20), head, u16(0), u16(0), u16(0), u32(0), u32(at), n); at += 30 + n.length + d.length; }
  const D = Buffer.concat(dir); return Buffer.concat([...all, D, u32(0x06054b50), u16(0), u16(0), u16(dir.length / 9), u16(dir.length / 9), u32(D.length), u32(at), u16(0)]);
}
const form = new FormData(); form.append('name', 'case-test'); form.append('private', 'true'); form.append('archive', new Blob([zip({ 'case-test.kicad_pro': '{}', 'case-test.kicad_pcb': BOARD })]), 'case-test.zip');
const made = await api('POST', '/api/projects', form), projectId = made.j.projectId;
const documents = async () => (await api('GET', `/api/projects/${projectId}`)).j.docs;
const board = (await documents()).find((d) => d.docType === 'kicad_pcb');
if (!check('a project with a board', !!board, made)) await end(1);

// ---------------------------------------------------------------- the link: the board as Junction sends it (web/domains/pcb/tools/pcb-tools/onshape.ts makes this)
const DATA = { format: 'junction-board/1', seq: 1, board: 'case-test', origin: [100, 90], pcb: { key: 'BOARD', t: 1.6, edge: [[50, 0], [50, 30], [0, 30], [0, 0]] }, cutouts: [], holes: [{ key: 'h1#1', name: 'H1', x: 4, y: 26, d: 3.2, plated: false }],
  parts: [{ key: 'u1', name: 'U1', x: 10, y: 20, rot: 90, side: 'top', h: 1.75, edge: [[3.5, -2.5], [3.5, 2.5], [-3.5, 2.5], [-3.5, -2.5]] }, { key: 'j1', name: 'J1', x: 43, y: 10, rot: 0, side: 'top', h: 5, edge: [[4, -4.5], [4, 4.5], [-4, 4.5], [-4, -4.5]] }], keepouts: [], notes: [] };
check('Onshape is connected', (await api('PUT', '/api/me/onshape/keys', { accessKey: 'fakeAccessAda', secretKey: 'fakeSecretAda' })).s === 200);
const linked = await api('POST', `/api/projects/${projectId}/onshape/link`, { docId: board.docId, name: 'case-test', target: { new: { public: false } }, data: JSON.stringify(DATA), state: { v: 1, seq: 1, origin: [100, 90], base: [] }, options: { auto: false } });
if (!check('the board is linked', linked.s === 200 && !!linked.j.link, linked)) await end(1);
const LINK = linked.j.link, at = `/api/projects/${projectId}/onshape/${LINK.id}`;

// ---------------------------------------------------------------- the headless editor's part, as the tool host runs it
require(path.join(SERVER_DIR, 'static/kicad-canvas.js'));      // the board reader, which the tool host loads the same way
const bundle = path.join(TMP, 'host.cjs');
await esbuild.build({ stdin: { contents: 'export { bringEnclosure } from "./assembly/mcp/onshape-enclosure"; export { MECHANICAL_TOOLS } from "./mechanical/mcp/host"; export { ASSEMBLY_TOOLS } from "./assembly/mcp/host";', resolveDir: path.join(SERVER_DIR, 'web/domains'), loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', target: 'node20', outfile: bundle, logLevel: 'error',
  inject: [path.join(SERVER_DIR, 'web/platform/mcp/import-meta.js')], define: { 'import.meta.url': '__kc_import_meta_url' } });
const H = require(bundle);
const request = async (tool, args = {}) => ({ id: 1, base: BASE, token, agent: 'e2e', canWrite: true, user: { id, login, name: 'Ada' }, tool, project: { projectId, name: 'case-test', role: 'editor', docs: await documents() }, args });
const bring = async (tab, type) => { const req = await request('mcad_exchange'); try { return await H.bringEnclosure(req, req.project, LINK, tab, type); } catch (e) { return { error: e.message }; } };
const tool = async (name, args) => { const req = await request(name, args), t = H.MECHANICAL_TOOLS.tools[name] || H.ASSEMBLY_TOOLS.tools[name]; try { return await t(req); } catch (e) { return { error: e.message, stack: e.stack }; } };
const undo = async (record) => { const req = await request('undo_changes', { __record: record }); return (record.undo.domain === 'assembly' ? H.ASSEMBLY_TOOLS : H.MECHANICAL_TOOLS).undo(req); };
const picture = async (name, args) => { const r = await tool('cad_render_view', args); if (PICTURES && r.png) { fs.mkdirSync(PICTURES, { recursive: true }); fs.writeFileSync(path.join(PICTURES, name), Buffer.from(r.png, 'base64')); } return r; };
/** Where each part of the enclosure is: { Walls: [x0, y0, z0, x1, y1, z1] } in mm. */
const boxes = async () => { const r = await tool('cad_get_bodies', { document: STUDIO }); return Object.fromEntries(((r.result && r.result.bodies) || []).map((b) => [b.name, [...b.bbox_mm.min, ...b.bbox_mm.max]])); };
const STUDIO = 'Enclosure/Enclosure (Onshape).jpart', ASSEMBLY = 'Enclosure/case-test with enclosure.jasm';
const sorted = (l) => l.slice().sort();
/** Calls Onshape counted since the last time this was asked. */
let counted = (await test('calls')).filter((c) => c.counted).length; const cost = async () => { const n = (await test('calls')).filter((c) => c.counted).length, d = n - counted; counted = n; return d; };
const rectangle = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
/** The case as somebody models it round the board: a floor, walls and a lid, `h` high inside. */
const model = async (o = {}) => { const h = o.h ?? 8, w = o.w ?? 2, ids = [];
  for (const b of [{ op: 'prism', name: 'Floor', poly: rectangle(-3, -3, 53, 33), z0: -6, z1: -4 }, { op: 'prism', name: 'Walls', poly: rectangle(-1 - w, -1 - w, 51 + w, 31 + w), holes: [rectangle(-1, -1, 51, 31)], z0: -4, z1: h }, ...(o.lid === false ? [] : [{ op: 'prism', name: 'Lid', poly: rectangle(-3, -3, 53, 33), z0: h, z1: h + 2 }])]) ids.push((await test('edit', { ...b, ...(o.studio ? { studio: o.studio } : {}) })).id);
  return ids; };
const unmodel = async (ids) => { for (const i of ids) await test('edit', { remove: i }); };

/** The assembly as a person sees it: the tool host builds no boards in an assembly, the app does. */
async function inTheApp() {
  const { chromium } = require('playwright'), { setCad } = await import('./cad-setting.mjs'); await setCad(BASE, token);
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1400, height: 850 } })).newPage(), doc = (await documents()).find((d) => d.path === ASSEMBLY).docId;
    // the server hands out the kernel from its runtime folder, which a plain checkout does not have
    await page.route(/\/static\/pyodide\/occ-kernel\.wasm/, (x) => x.fulfill({ path: process.env.KC_OCC_WASM, contentType: 'application/wasm' }));
    await page.goto(`${BASE}/auth/dev?jwt=${token}&next=${encodeURIComponent(`/p/${projectId}/edit?doc=${doc}`)}`);
    await page.waitForFunction(() => { const a = window.JunctionAssembly, s = a && a.getState(); return !!s && s.loaded && a.placed().length === 4 && a.placed().every((p) => p.pieces.length); }, null, { timeout: 100000 });
    const at = await page.evaluate(() => { const a = window.JunctionAssembly; return Object.fromEntries(a.placed().map((p) => { const b = p.pieces.find((x) => x.id === 'board:board' || !/^board:/.test(x.id)).mesh.bbox, t = p.transform; return [p.item.name, [b[0] + t[3], b[1] + t[7], b[2] + t[11], b[3] + t[3], b[4] + t[7], b[5] + t[11]].map((v) => Math.round(v * 1000) / 1000)]; })); });
    check('in the app the board stands in the enclosure, in the frame of the link', near(at['case-test'] || [], [0, 0, 0, 50, 30, 1.6]) && near(at.Walls || [], WALLS), at);
    if (PICTURES) { await page.evaluate(() => { const a = window.JunctionAssembly, lid = a.placed().find((p) => p.item.name === 'Lid'); if (a.setHidden) a.setHidden([lid.item.id], true); a.viewport.setView('iso', false); a.fit(); }); await page.waitForTimeout(2500); await page.screenshot({ path: path.join(PICTURES, '3-app.png') }); }
  } finally { await browser.close(); }
}
let ids = [];
const said = (r) => { console.log(`      ${r.error || r.result.text}`); return r; };
const names = (r) => JSON.stringify(sorted((r.result && r.result.parts) || []));
const ALL = '["Floor","Lid","Walls"]', WALLS = [-3, -3, -4, 53, 33, 8];
async function run() {
  const tabs = await api('GET', `${at}/tabs`), assembly = tabs.j.tabs.find((t) => t.type === 'assembly');
  check("the tabs are the Part Studios and assemblies, the board's first", tabs.s === 200 && tabs.j.tabs[0].board === true && tabs.j.tabs[0].name === 'case-test' && !!assembly && !tabs.j.tabs.some((t) => /data|features/i.test(t.name)), tabs);
  let r = await bring();
  check('nothing but the board there: it says so and names the other tabs', /no part besides the board/.test(r.error || '') && /other tabs: .*Assembly 1/.test(r.error || ''), r);
  check('no document was made for it', !(await documents()).some((d) => /Enclosure/.test(d.path)));

  // the first time
  ids = await model(); await cost(); r = said(await bring()); let calls = await cost();
  check("the enclosure is brought in: three parts, without the board's own", r.result && r.result.updated === false && names(r) === ALL, r);
  check(`that took ${calls} calls (at most 6)`, calls <= 6);
  let docs = await documents();
  check('a STEP file, a part studio and an assembly were made', ['models/Enclosure (Onshape).step', STUDIO, ASSEMBLY].every((p) => docs.some((d) => d.path === p)) && r.result.part_studio.path === STUDIO && r.result.assembly.path === ASSEMBLY && r.result.docId === r.result.assembly.docId, docs);
  let b = await boxes(); check("the parts are where they were modelled, in the board's frame", near(b.Walls || [], WALLS), b);
  const states = async (document) => Object.fromEntries((await tool('cad_get_features', { document })).result.features.map((f) => [f.name, f.status])), first = await states(STUDIO);
  check('the board, the import and the Board fit check are built, and the board fits', first.Board === 'ok' && first['Enclosure (Onshape)'] === 'ok' && first['Board fit'] === 'ok' && !r.result.fit && !/not checked|into the enclosure/.test(r.result.text), [first, r.result]);
  const spots = async () => { const a = (await tool('cad_get_assembly', { document: ASSEMBLY })).result; return Object.fromEntries((a.instances || []).map((i) => [i.name, i])); };
  const both = await spots(); check('the assembly has the board and the three parts, all in place', ['case-test', 'Floor', 'Walls', 'Lid'].every((n) => both[n]), both);
  const look = await picture('1-first.png', { document: STUDIO, views: ['iso', 'top'], bodies: ['Board', 'board:parts', 'Floor', 'Walls'] }); check('it can be drawn', !!look.png, look);
  await picture('1-section.png', { document: STUDIO, views: ['front', 'iso'], section: { plane: 'front', offset: 0 } });
  const firstRecord = r.record;
  if (process.env.E2E_BROWSER) await inTheApp();

  // again, without a change
  await cost(); r = await bring(); calls = await cost();
  check(`again without a change: nothing is made (${calls} calls)`, r.result && r.result.unchanged === true && !r.record && (await documents()).length === docs.length, r);
  await test('translations', { unit: 'm', redirect: true }); r = await bring();
  check('the same in metres, from a storage address: still nothing changed', r.result && r.result.unchanged === true, r);
  await test('translations', { unit: 'mm', redirect: false });

  // something is built on it: a rounded edge of the lid, and the lid held on the walls in the assembly
  const rounded = await tool('cad_edit_features', { document: STUDIO, edits: [{ op: 'add', type: 'fillet', name: 'Rounded lid', params: { edges: [{ kind: 'edge', body: 'Lid', pick: { parallel_to: 'x', of_face: 'top', nearest: [25, -3, 10] } }], radius: 1 } }] });
  check('a rounded edge on the lid', !rounded.error && (await states(STUDIO))['Rounded lid'] === 'ok', rounded);
  const mated = await tool('cad_edit_assembly', { document: ASSEMBLY, edits: [{ op: 'fix', instance: 'Lid', fixed: false }, { op: 'mate', type: 'fastened', name: 'Lid on walls', a: { instance: 'Lid', face: 'bottom' }, b: { instance: 'Walls', face: 'top' } }] });
  check('a mate between the lid and the walls', !mated.error, mated);

  // changed in Onshape
  await unmodel(ids); ids = await model({ h: 12, w: 3 }); r = said(await bring()); b = await boxes();
  check('a higher case with thicker walls: brought up to date, everything built on it works', r.result && r.result.updated === true && !r.result.lost && /Everything built on it still works/.test(r.result.text), r);
  check('the walls are the new ones', near(b.Walls || [], [-4, -4, -4, 54, 34, 12]), b);
  const second = await states(STUDIO); check('the rounded edge followed the lid', Object.values(second).every((x) => x === 'ok'), second);
  const mates = (await tool('cad_get_assembly', { document: ASSEMBLY })).result.mates || []; check('the mate holds on the new faces', mates.length === 1 && mates[0].state === 'ok', mates);
  await picture('2-higher.png', { document: STUDIO, views: ['front', 'iso'], section: { plane: 'front', offset: 0 } });
  docs = await documents(); check('the new file is beside the old one', docs.filter((d) => /^models\/Enclosure/.test(d.path)).length === 2, docs);
  const undone = await undo(r.record); b = await boxes(); check('undo brings the old case back', near(b.Walls || [], WALLS) && Object.values(await states(STUDIO)).every((x) => x === 'ok'), [undone, b]);
  r = await bring(); check('and it can be brought in again', r.result && r.result.updated === true && !r.result.lost, r);

  // a part that is gone, a part that is new, a case that is too low
  await unmodel(ids); ids = await model({ h: 12, w: 3, lid: false }); r = said(await bring());
  check('the lid is gone: what was built on it is said', r.result && r.result.updated && (r.result.lost || []).some((x) => /Rounded lid/.test(x)) && (r.result.lost || []).some((x) => /“Lid” in .*gone/.test(x)), r);
  await unmodel(ids); ids = await model({ h: 4 }); r = said(await bring());
  check('a case that is too low: the connector runs into the lid', r.result && (r.result.fit || []).some((f) => f.part === 'J1' && f.problem === 'collides') && /J1 runs into the enclosure/.test(r.result.text), r);
  check('the new lid is a part of the assembly', ((await tool('cad_get_assembly', { document: ASSEMBLY })).result.instances || []).filter((i) => /^Lid/.test(i.name)).length === 2);

  // somebody moves everything of the board in its Part Studio: the enclosure is still brought in around the board
  await unmodel(ids); ids = await model(); r = await bring(); b = await boxes(); check('the first case once more', near(b.Walls || [], WALLS), b);
  const moved = await test('edit', { op: 'transform', key: '*', dx: 7, dy: -3, dz: 5 }); await cost(); r = await bring(); calls = await cost(); b = await boxes();
  check(`the board was moved in Onshape by (7, -3, 5): here the case moves the other way (${calls} calls)`, r.result && r.result.updated && near(b.Walls || [], [-10, 0, -9, 46, 36, 3]), [r, b]);
  await test('edit', { remove: moved.id }); r = await bring(); b = await boxes(); check('and back', near(b.Walls || [], WALLS), b);
  const tilted = await test('edit', { op: 'transform', key: '*', rotX: 90 }); r = said(await bring());
  check('the board stands on its edge in the Part Studio: that is said', /does not lie flat there/.test((r.result && r.result.text) || ''), r); await test('edit', { remove: tilted.id });

  // an assembly: it is exported whole, the board's own bodies are left out here, and it is turned to where the board is
  await test('assemble', { doc: LINK.documentId, studio: LINK.studioTab, x: 120, y: -40, z: 15, rotZ: 30 }); await cost(); r = said(await bring(assembly.name)); calls = await cost(); b = await boxes();
  check(`from an assembly with the board turned by 30 degrees and moved: the same case in the same place (${calls} calls)`, names(r) === ALL && near(b.Walls || [], WALLS), [r, b]);
  r = await bring(); check('and next time it comes from the assembly by itself', r.result && r.result.unchanged === true, r);
  await test('assemble', { doc: LINK.documentId, clear: true }); await test('assemble', { doc: LINK.documentId, studio: LINK.studioTab, rotX: 90, z: 40 }); r = await bring(); b = await boxes();
  check('also when the board stands on its edge there', r.result && !/does not lie flat/.test(r.result.text) && near(b.Walls || [], WALLS), [r, b]);
  await test('assemble', { doc: LINK.documentId, clear: true });

  // another Part Studio, without the board in it
  const auth = { authorization: `Basic ${Buffer.from('fakeAccessAda:fakeSecretAda').toString('base64')}`, accept: 'application/json', 'content-type': 'application/json' };
  const other = await (await fetch(`${F.url}/api/v9/partstudios/d/${LINK.documentId}/w/${LINK.workspaceId}`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'Case' }) })).json();
  const there = await model({ studio: other.id }); r = said(await bring('Case')); b = await boxes();
  check('from another Part Studio without the board: where it was modelled, and that is said', names(r) === ALL && near(b.Walls || [], WALLS) && /The board is not in “Case”/.test(r.result.text), [r, b]); void there;
  r = await bring('Cover'); check('a tab that is not there: the names of those that are', /There is no tab “Cover”.*Case \(Part Studio/.test(r.error || ''), r);

  // a long export
  await test('translations', { polls: 12 }); r = said(await bring(LINK.studioTab)); check('an export that takes longer than one request waits: come back later', r.result && r.result.pending === true && /again in a minute/.test(r.result.text), r);
  const started = async () => (await test('calls')).filter((c) => /translations$/.test(c.path) && c.method === 'POST').length, before = await started(); r = await bring(LINK.studioTab);
  check('the second time goes on waiting for the same export', r.result && !r.result.pending && (await started()) === before, r);
  await test('translations', { polls: 2, fail: 'The part is faulty.' }); r = said(await bring()); check('an export that fails says why', /could not write the STEP file: The part is faulty\./.test(r.error || ''), r); await test('translations', { fail: null });

  // the one of the update that was undone stays as well: redo would need it
  const files = (await documents()).filter((d) => /^models\//.test(d.path)); check('the file in use, the four before it and the undone one are kept, older ones are in the trash', files.length === 6, files);
  // the first change is taken back: what it made goes to the trash
  const back = await undo(firstRecord).catch((e) => ({ error: e.message }));
  check('undo of the first one puts what it made in the trash', back.result && !(await documents()).some((d) => d.path === STUDIO || d.path === ASSEMBLY), back);
  if (HOST) await throughTheServer();
  await inAFullerProject();
  if (PICTURES) console.log(`pictures in ${PICTURES}`);
}
/** Two boards in the project, an assembly of the person's own with this one, a part studio that takes the enclosure's lid, and a rename. */
async function inAFullerProject() {
  const gone = (await documents()).filter((d) => /^(Enclosure|models)\//.test(d.path)).map((d) => d.path); if (gone.length) await api('POST', `/api/projects/${projectId}/docs/remove`, { paths: gone, force: true });
  const add = async (path, text) => { const m = await api('POST', `/api/projects/${projectId}/docs`, { path }); await fetch(`${BASE}/api/docs/${m.j.docId}/snapshots?seq=0`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' }, body: text }); };
  await add('panel/panel.kicad_pcb', BOARD.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, () => u()));
  await add('Product.jasm', JSON.stringify({ junction: 'assembly', version: 1, items: [{ id: 'assembly', type: 'assembly', units: 'mm' }, { id: 'b1', type: 'instance', name: 'Board', order: 'V', source: { kind: 'board', docId: board.docId }, transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], fixed: true }] }));
  const mine = 'Enclosure/Enclosure (Onshape, case-test).jpart';
  await unmodel(ids); ids = await model(); let r = said(await bring(LINK.studioTab));
  check('two boards, and an assembly has this one already: named after the board, no second assembly, and that is said', r.result && r.result.part_studio.path === mine && r.result.assembly === null && r.result.docId === r.result.part_studio.docId && /Product\.jasm has this board already/.test(r.result.text), r);
  const taken = [await tool('cad_create_part_studio', { name: 'Label' }), await tool('cad_edit_features', { document: 'Label.jpart', edits: [{ op: 'add', type: 'derived', name: 'Lid for the label', params: { source: mine, parts: 'Lid' } }] })], state = async () => (await tool('cad_get_features', { document: 'Label.jpart' })).result.features.map((f) => f.status).join();
  check('a part studio takes the lid', !taken[0].error && !taken[1].error && (await state()) === 'ok', taken);
  await unmodel(ids); ids = await model({ h: 12 }); r = said(await bring()); check('a higher case: the part studio that takes the lid goes on working', r.result && r.result.updated && !r.result.lost && (await state()) === 'ok', [r, await state()]);
  await unmodel(ids); ids = await model({ h: 12, lid: false }); r = said(await bring()); check('without the lid: the part studio that took it is named', r.result && (r.result.lost || []).some((x) => /“Lid for the label” in Label\.jpart no longer works/.test(x)), r);
  await api('PATCH', `/api/docs/${r.result.part_studio.docId}`, { path: 'Housing/My case.jpart' });
  await unmodel(ids); ids = await model(); r = said(await bring()); check('renamed and moved, it is still the one that is brought up to date', r.result && r.result.updated && r.result.part_studio.path === 'Housing/My case.jpart' && !(await documents()).some((d) => d.path === mine), r);
}
/** The way the window and an AI assistant take: the server runs mcad_exchange in the person's headless editor. */
async function throughTheServer() {
  const mcp = async (name, args) => { const j = (await (await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}`, 'mcp-protocol-version': '2025-06-18' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { project: projectId, ...args } } }) })).json()).result, t = ((j && j.content) || []).map((c) => c.text || '').join(''); if (!j || j.isError) return { error: t || 'no answer' }; try { return JSON.parse(t); } catch { return { text: t }; } };
  const there = async () => (await documents()).filter((d) => d.path === STUDIO || d.path === ASSEMBLY).length;
  let j = await api('POST', `${at}/sync`, { enclosure: { elementId: LINK.studioTab, type: 'partstudio' } }); console.log(`      ${j.j.text || j.j.message}`);
  check('asked for by the window: the same three parts, two documents', j.s === 200 && JSON.stringify(sorted(j.j.parts || [])) === ALL && (await there()) === 2, j);
  j = await api('POST', `${at}/sync`, { enclosure: { elementId: LINK.studioTab, type: 'partstudio' } }); check('and again: nothing has changed', j.s === 200 && j.j.unchanged === true, j);
  await unmodel(ids); ids = await model({ h: 12 }); j = await mcp('mcad_exchange', { action: 'onshape', do: 'enclosure' }); console.log(`      ${j.text || j.error}`);
  check('asked for by an AI assistant: brought up to date, with a change to take back', !j.error && j.updated === true && !!j.change_id, j);
  const back = await mcp('undo_changes', { change_id: j.change_id }), b = await boxes(); check('undo_changes takes it back', !back.error && near(b.Walls || [], WALLS), [back, b]);
}
await run().catch((e) => { check('the run came to its end', false, e.stack || String(e)); });
console.log(`\n${pass} passed, ${fail} failed`);
await end(fail ? 1 : 0);
