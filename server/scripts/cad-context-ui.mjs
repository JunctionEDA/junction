// Browser test of what an assembly does with the documents under it, and of a pattern that rebuilds its copies,
// driven as a person would drive them:
//
//   flexible sub-assemblies    a hinge (its own .jasm) placed in another assembly: rigid it moves as one; made
//                              flexible, its leaf is dragged and turns on the hinge, here only; a reload keeps it
//   Configuration…             one instance of a part shown in another configuration of its part studio
//   Configurations             the assembly's own variants: a list, two columns, the variant in view
//   Edit in context            the part studio opens with the assembly's other parts as references; again updates
//   Rebuild each copy          a linear pattern of a peg "up to next" reaches down to the lower step
//
// Setup as scripts/cad-assembly-ui.mjs (a server with KC_DEV_LOGIN=1 on a throwaway database, Playwright, psql):
//
//   E2E_PG_URL=postgres://… E2E_JWT_SECRET=testsecret [E2E_BASE=http://127.0.0.1:8099] [SHOTS=/some/dir] node scripts/cad-context-ui.mjs
//
// SHOTS: a folder for screenshots (light theme, two device pixels per pixel), named ctx-*.png.
// LOCAL_DIST=static/dist: the bundles come from that folder instead of the server's own copy (which is built into
// it), so a change to the page is tried without building the server again.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { setCad } from './cad-setting.mjs';
import { pickOption } from './kselect-pick.mjs';   // the app's drop-downs are <k-select>, not <select>

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;
const SHOTS = process.env.SHOTS || '';
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };
const shot = async (page, name) => { if (SHOTS) { await page.waitForTimeout(400); await page.screenshot({ path: `${SHOTS}/ctx-${name}.png` }); } };

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(sub, login) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64({ sub, login, iat: now, exp: now + 3600 });
  return `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`;
}
const sql = (text) => execFileSync('psql', [PG_URL, '-Atc', text], { encoding: 'utf8' }).trim();
function user(login, githubId) {
  sql(`INSERT INTO users (github_id, login, name) VALUES (${githubId}, '${login}', '${login}') ON CONFLICT (github_id) DO NOTHING`);
  return Number(sql(`SELECT id FROM users WHERE github_id = ${githubId}`));
}

// ---- documents as files (the formats of mechanical/CONTRACT.md and assembly/document/format.ts)
const poly = (pts) => { const e = {}; pts.forEach(([x, y], i) => { e['p' + i] = { type: 'point', x, y }; }); pts.forEach((_, i) => { e['l' + i] = { type: 'line', a: 'p' + i, b: 'p' + ((i + 1) % pts.length) }; }); return e; };
const rect = (x0, y0, x1, y1) => poly([[x0, y0], [x1, y0], [x1, y1], [x0, y1]]);
const circle = (id, x, y, r) => ({ [id + 'c']: { type: 'point', x, y }, [id]: { type: 'circle', center: id + 'c', r } });
const TOP = { kind: 'plane', plane: 'top' };
const studioText = (items) => JSON.stringify({ junction: 'part-studio', version: 1, items: [{ id: 'studio', type: 'studio', units: 'mm', rollback: null }, ...items] });
const feature = (id, order, featureType, name, params) => ({ id, type: 'feature', featureType, name, order, params });
const sketch = (id, order, entities, plane = TOP) => feature(id, order, 'sketch', 'Sketch', { plane, sketch: { version: 1, entities, constraints: {} } });
const extrude = (id, order, sk, name, o = {}) => feature(id, order, 'extrude', name, { profile: { sketch: sk, regions: null }, operation: 'new', endType: 'blind', depth: 10, flip: false, targets: [], ...o });
const BASE_PART = studioText([sketch('s1', 'V', rect(0, 0, 100, 60)), extrude('box', 'h', 's1', 'Base', { depth: 40 })]);
const LEAF_PART = studioText([sketch('s1', 'V', rect(0, 0, 100, 60)), extrude('leaf', 'h', 's1', 'Leaf', { depth: 5 })]);
// a bracket in two sizes: Large is 30 tall instead of 12
const BRACKET = studioText([sketch('s1', 'V', rect(0, 0, 40, 20)), extrude('bracket', 'h', 's1', 'Bracket', { depth: 12 }),
  { id: 'cfg:size', type: 'config-input', name: 'Height', kind: 'list', order: 'V', options: { low: { name: 'Low', order: 'V' }, tall: { name: 'Tall', order: 'h' } }, default: 'low',
    columns: { d: { target: 'param', feature: 'bracket', key: 'depth', order: 'V' } }, values: { tall: { d: 30 } } }]);
// a 100 × 60 plate 5 thick with a step up to 15 over x 0..50, and a ⌀6 peg dropped from z = 30 to the next face at x = 10
const STEPPED = studioText([sketch('s1', 'B', rect(0, 0, 100, 60)), extrude('plate', 'F', 's1', 'Plate', { depth: 5 }), sketch('s2', 'J', rect(0, 0, 50, 60)), extrude('step', 'N', 's2', 'Step', { depth: 15, operation: 'add' }),
  feature('pl', 'R', 'plane', 'Plane', { method: 'offset', ref: TOP, distance: 30, flip: false }), sketch('s3', 'V', circle('peg', 10, 30, 3), { kind: 'datum', feature: 'pl' }), extrude('pegs', 'Z', 's3', 'Peg', { operation: 'add', endType: 'upToNext', flip: true }),
  feature('lp', 'h', 'linear-pattern', 'Linear pattern', { of: 'features', features: ['pegs'], bodies: [], merge: false, reapply: false, direction: { kind: 'plane', plane: 'right' }, spacing: 30, count: 3, flip: false, second: false, direction2: null, spacing2: 10, count2: 2, flip2: false, skip: [], center: false })]);
const ID = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
const asmText = (items) => JSON.stringify({ junction: 'assembly', version: 1, items: [{ id: 'assembly', type: 'assembly', units: 'mm' }, ...items] });
const instance = (id, order, name, source, o = {}) => ({ id, type: 'instance', name, order, source, transform: ID, ...o });

const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const errors = [];
const asm = (page, fn, arg) => page.evaluate(fn, arg);
const near = (a, b, eps = 1e-3) => Math.abs(a - b) <= eps;
/** Where a model point is on screen, once the view stands still (a pane opened beside the viewport resizes it). */
const at = (page, p, studio = false) => page.evaluate(async ({ p, studio }) => {
  const v = (studio ? window.JunctionPartStudio : window.JunctionAssembly).viewport, frame = () => new Promise((ok) => requestAnimationFrame(() => ok()));
  const still = () => { const c = v.camera, r = v.canvas.getBoundingClientRect(); return { key: `${r.left},${r.top},${r.width},${r.height}`, fitted: Math.abs((c.right - c.left) / (c.top - c.bottom) - r.width / r.height) < 1e-2 }; };
  for (let i = 0, last = ''; i < 120; i++) { await frame(); await frame(); const n = still(); if (n.fitted && n.key === last) break; last = n.key; }
  v.camera.updateMatrixWorld();
  const s = v.camera.position.clone().set(p[0], p[1], p[2]).project(v.camera), r = v.canvas.getBoundingClientRect();
  return { x: r.left + ((s.x + 1) / 2) * r.width, y: r.top + ((1 - s.y) / 2) * r.height };
}, { p, studio });
const settled = (page, n) => page.waitForFunction((n) => {
  const a = window.JunctionAssembly, s = a && a.getState();
  return !!s && s.loaded && !s.building && s.instances.length === n && s.instances.every((i) => i.suppressed || s.instanceInfo[i.id]?.status === 'ready' || s.instanceInfo[i.id]?.status === 'suppressed') && (!s.canEdit || a.unsettled < 1e-6) && a.session.unsaved === 0;
}, n, { timeout: 90000 });
const built = (page, docId) => page.waitForFunction((docId) => {
  const st = window.JunctionPartStudio, s = st && st.getState();
  return !!s && st.host.doc.docId === docId && s.loaded && s.kernel.state === 'ready' && !s.editing && s.features.length > 0 && s.features.slice(0, s.rollback).every((f) => s.reports[f.id]) && st.session.unsaved === 0;
}, docId, { timeout: 120000, polling: 200 });
const menu = async (page, row, entry) => { await page.click(row, { button: 'right' }); await page.click(`[role=menu] >> text="${entry}"`); };
const look = (page, dir) => page.evaluate((d) => { const a = window.JunctionAssembly, v = a.viewport; v.lookAlong(v.target.clone().set(d[0], d[1], d[2]), v.target.clone().set(0, 0, 1), false); a.fit(); }, dir);
/** A tool of the assembly's bar, wherever it is (on the bar, in a menu, under More): the tool search runs it. */
async function run(page, title) {
  await page.evaluate(() => window.JunctionAssembly.viewport.canvas.focus());
  await page.keyboard.press('s');
  await page.fill('[data-palette-input]', title);
  await page.waitForFunction((t) => document.querySelector('#asm-palette-list [role=option]')?.getAttribute('data-command') === t, title);
  await page.keyboard.press('Enter');
}
/** The instance's pieces as they are drawn: the box round each, in model space. */
const drawn = (page, name) => page.evaluate((name) => {
  const a = window.JunctionAssembly, i = a.getState().instances.find((x) => x.name === name);
  return a.placed().filter((p) => p.item.id === i.id).flatMap((p) => p.pieces.map((q) => {
    const m = q.mesh.positions, t = q.transform, lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
    for (let k = 0; k < m.length; k += 3) for (let r = 0; r < 3; r++) { const v = t[r * 4] * m[k] + t[r * 4 + 1] * m[k + 1] + t[r * 4 + 2] * m[k + 2] + t[r * 4 + 3]; lo[r] = Math.min(lo[r], v); hi[r] = Math.max(hi[r], v); }
    return { id: q.id, lo: lo.map((v) => Math.round(v * 1000) / 1000), hi: hi.map((v) => Math.round(v * 1000) / 1000) };
  }));
}, name);

try {
  const uid = user('cad-context-ui', 990411), token = jwt(uid, 'cad-context-ui');
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: SHOTS ? 2 : 1, colorScheme: 'light' });
  const page = await ctx.newPage();
  if (process.env.LOCAL_DIST) await ctx.route(/\/static\/dist\/[\w.-]+\.js(\?|$)/, (r) => { const f = `${process.env.LOCAL_DIST}/${new URL(r.request().url()).pathname.split('/').pop()}`; return fs.existsSync(f) ? r.fulfill({ path: f, contentType: 'text/javascript' }) : r.continue(); });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource/.test(m.text())) errors.push('console: ' + m.text()); });
  await setCad(BASE, token);
  await page.goto(`${BASE}/auth/dev?jwt=${token}&next=/`);
  await page.waitForLoadState('networkidle');
  const project = await page.evaluate(async () => (await (await fetch('/api/projects/blank', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Context UI test', template: 'pcb' }) })).json()));
  const pid = project.projectId;
  const newDoc = (name, text) => page.evaluate(async ({ pid, name, text }) => {
    const made = await (await fetch(`/api/projects/${pid}/docs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: name }) })).json();
    const r = await fetch(`/api/docs/${made.docId}/snapshots?seq=0`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: text });
    if (!r.ok) throw new Error(`${name}: ${r.status}`);
    return made.docId;
  }, { pid, name, text });
  const dBase = await newDoc('Base.jpart', BASE_PART), dLeaf = await newDoc('Leaf.jpart', LEAF_PART), dBracket = await newDoc('Bracket.jpart', BRACKET), dStepped = await newDoc('Stepped.jpart', STEPPED);
  const part = (docId, body) => ({ kind: 'part', docId, body });
  // the hinge: a fixed box, and a leaf that turns on the box's back top edge; closed, it lies on the box
  const dHinge = await newDoc('Hinge.jasm', asmText([
    instance('iBase', 'V', 'Base', part(dBase, 'box'), { fixed: true }), instance('iLeaf', 'h', 'Leaf', part(dLeaf, 'leaf'), { transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 40] }),
    { id: 'mHinge', type: 'mate', mateType: 'revolute', name: 'Hinge', order: 'V', params: {}, a: { instance: 'iBase', ref: { kind: 'edge', body: 'box', name: 'edge(box:end:l0|box:side:l2)' } }, b: { instance: 'iLeaf', ref: { kind: 'edge', body: 'leaf', name: 'edge(leaf:side:l2|leaf:start:l0)' } } }]));
  // the assembly round it: the hinge, a bracket fixed in front of it and a second one beside
  const dTop = await newDoc('Machine.jasm', asmText([
    instance('H', 'V', 'Door', { kind: 'assembly', docId: dHinge }, { fixed: true }),
    instance('B1', 'h', 'Bracket', part(dBracket, 'bracket'), { fixed: true, transform: [1, 0, 0, 0, 0, 1, 0, -40, 0, 0, 1, 0] }),
    instance('B2', 'p', 'Bracket 2', part(dBracket, 'bracket'), { fixed: true, transform: [1, 0, 0, 60, 0, 1, 0, -40, 0, 0, 1, 0] })]));
  const stored = async (docId) => page.evaluate(async (id) => { const r = await fetch(`/api/docs/${id}/content`); return r.ok ? r.text() : String(r.status); }, docId);
  const open = async (docId) => { await page.goto(`${BASE}/p/${pid}/edit?doc=${docId}`); };

  // ---------------------------------------------------------------- a flexible sub-assembly
  await open(dTop);
  await settled(page, 3);
  const rigid = await drawn(page, 'Door');
  check('the hinge is drawn as its own assembly has it: a box and its leaf on top', rigid.length === 2 && rigid.some((p) => near(p.hi[2], 40)) && rigid.some((p) => near(p.lo[2], 40) && near(p.hi[2], 45)), JSON.stringify(rigid.map((p) => [p.lo, p.hi])));
  await look(page, [-0.7, 0.75, -0.5]);
  await shot(page, '01-rigid');
  // dragging a fixed, rigid instance by its leaf moves nothing
  const grip = [50, 6, 45];
  { const from = await at(page, grip), to = await at(page, [50, 6, 90]); await page.mouse.move(from.x, from.y); await page.mouse.down(); await page.mouse.move(to.x, to.y, { steps: 10 }); await page.mouse.up(); }
  await settled(page, 3);
  check('rigid and fixed, dragging its leaf moves nothing', JSON.stringify(await drawn(page, 'Door')) === JSON.stringify(rigid));
  await page.click('[data-instance=Door]');
  await run(page, 'Flexible sub-assembly');
  await page.waitForFunction(() => { const s = window.JunctionAssembly.getState(); return s.instances[0].flexible === true && s.dof === 1; }, null, { timeout: 20000 });
  await settled(page, 3);
  check('made flexible, the hinge has its one freedom in this assembly', true);
  check('nothing jumped when it was made flexible', JSON.stringify((await drawn(page, 'Door')).map((p) => [p.lo, p.hi])) === JSON.stringify(rigid.map((p) => [p.lo, p.hi])), JSON.stringify(await drawn(page, 'Door')));
  const hingeBefore = await stored(dHinge);
  { // drag the leaf's front edge up and back: it turns on the hinge under the pointer
    const from = await at(page, grip), to = await at(page, [50, 22, 82]);
    await page.mouse.move(from.x, from.y); await page.mouse.down(); await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 8 }); await page.mouse.move(to.x, to.y, { steps: 8 });
    await shot(page, '02-dragging');
    await page.mouse.up();
  }
  await settled(page, 3);
  const opened = await drawn(page, 'Door');
  const inner = await asm(page, () => window.JunctionAssembly.getState().instances[0].inner);
  const t = inner && inner.iLeaf;
  const angle = t ? (Math.atan2(t[9], t[5]) * 180) / Math.PI : 0;
  const box = opened.find((p) => p.id.startsWith('iBase')), leaf = opened.find((p) => p.id.startsWith('iLeaf'));
  // the hinge line is y = 60, z = 40: the leaf's own (y 60, z 0) edge stays on it
  const onLine = t ? [t[5] * 60 + t[7], t[9] * 60 + t[11]] : [];
  check('dragged by its front, the leaf turns on the hinge and the box stays', !!t && Math.abs(angle) > 15 && near(onLine[0], 60, 1e-3) && near(onLine[1], 40, 1e-3) && JSON.stringify(box) === JSON.stringify(rigid.find((p) => p.id.startsWith('iBase'))) && leaf.hi[2] > 55, `${angle.toFixed(2)}°, hinge edge at ${onLine.map((v) => v.toFixed(4)).join(', ')}, leaf ${JSON.stringify([leaf.lo, leaf.hi])}`);
  check('the hinge\'s own document is not written', (await stored(dHinge)) === hingeBefore);
  await shot(page, '03-open');
  // what is picked is where it is drawn: the frame of a click on the leaf's underside (it faces the view now) lies on the turned leaf
  const mid = [0, 1, 2].map((r) => t[r * 4] * 50 + t[r * 4 + 1] * 30 + t[r * 4 + 3]);
  await asm(page, () => { window.__picked = null; window.JunctionAssembly.pick('Pick the leaf', (p, f) => { window.__picked = { instance: p.instance, kind: p.kind, o: f && (f.o || f.origin || f.p) }; }); });
  { const p = await at(page, mid); await page.mouse.move(p.x, p.y, { steps: 3 }); await page.mouse.down(); await page.mouse.up(); }
  await page.waitForFunction(() => !!window.__picked, null, { timeout: 5000 }).catch(() => {});
  const picked = await asm(page, () => window.__picked);
  check('a click on the turned leaf gives a frame on the leaf where it is drawn', !!picked && picked.instance === 'H' && !!picked.o && picked.o.every((v, k) => near(v, mid[k], 0.01)), `${JSON.stringify(picked)} against ${mid.map((v) => v.toFixed(3))}`);
  await page.keyboard.press('Escape');
  // one step of undo, and back
  const angleNow = () => asm(page, () => { const a = window.JunctionAssembly, i = a.getState().instances[0], q = i.inner && i.inner.iLeaf; return q ? (Math.atan2(q[9], q[5]) * 180) / Math.PI : 0; });
  await asm(page, () => window.JunctionAssembly.undo());
  await settled(page, 3);
  const closed = await drawn(page, 'Door'), undone = await angleNow();
  await asm(page, () => window.JunctionAssembly.redo());
  await settled(page, 3);
  check('undo closes it again in one step, redo opens it', near(undone, 0, 1e-3) && near(closed.find((p) => p.id.startsWith('iLeaf')).hi[2], 45, 1e-3) && near(await angleNow(), angle, 1e-3), `${undone.toFixed(3)}° and ${(await angleNow()).toFixed(3)}°`);
  // it is kept in this assembly
  await page.reload();
  await settled(page, 3);
  check('a reload shows it as it was left', JSON.stringify((await drawn(page, 'Door')).map((p) => [p.lo, p.hi])) === JSON.stringify(opened.map((p) => [p.lo, p.hi])), JSON.stringify((await drawn(page, 'Door')).map((p) => [p.lo, p.hi])));
  await look(page, [-0.7, 0.75, -0.5]);

  // ---------------------------------------------------------------- one instance in another configuration of its part
  await menu(page, "[data-instance='Bracket 2']", 'Configuration…');
  await page.waitForSelector("[data-form='Bracket 2: configuration']");
  await pickOption(page, "[data-form] [data-param='cfg:size']", { label: 'Tall' });
  await page.click('[data-form] [data-accept]');
  await page.waitForFunction(() => { const i = window.JunctionAssembly.getState().instances[2]; return i.source.configuration && i.source.configuration['cfg:size'] === 'tall'; });
  await settled(page, 3);
  await page.waitForTimeout(300);
  const b1 = (await drawn(page, 'Bracket'))[0], b2 = (await drawn(page, 'Bracket 2'))[0];
  check('Configuration… gives one instance another size of its part; the other keeps its own', near(b1.hi[2], 12) && near(b2.hi[2], 30), `${b1.hi[2]} and ${b2.hi[2]}`);

  // ---------------------------------------------------------------- the assembly's own configurations
  await run(page, 'Configurations');
  await page.waitForSelector('[data-panel=configurations]');
  check('the panel says what configurations are for before there are any', /variants of this assembly/.test(await page.textContent('[data-panel=configurations]')) && !(await page.$('[data-panel=configurations] [data-add-config=number]')));
  await page.click('[data-panel=configurations] [data-add-config=list]');
  await page.waitForSelector("[data-panel=configurations] [data-config-row='Default']");
  await page.click('[data-panel=configurations] [data-add-config-option]');
  await page.waitForSelector("[data-panel=configurations] [data-config-row='Option 2']");
  const addColumn = async (words) => {
    await page.click('[data-panel=configurations] [data-add-config-column]');
    await page.waitForSelector('[data-config-picker]');
    await page.click(`[data-config-picker] [role=option]:has-text("${words[1]}") >> nth=${words[2] || 0}`);
  };
  // the picker groups by instance: Door, Bracket, Bracket 2, each with Suppressed and Configuration
  await addColumn(['Bracket 2', 'Suppressed', 2]);
  await page.waitForSelector("[data-config-column='Bracket 2 suppressed']");
  await addColumn(['Bracket', 'Configuration', 1]);
  await page.waitForSelector("[data-config-column='Bracket configuration']");
  const cell = async (row, column, text) => { const el = page.locator(`[data-panel=configurations] input[aria-label='${row}: ${column}']`); await el.fill(text); await el.press('Enter'); };
  await cell('Option 2', 'Bracket 2 suppressed', 'true');
  await cell('Option 2', 'Bracket configuration', 'Height=Tall');
  await page.waitForFunction(() => { const d = window.JunctionAssembly.doc, c = [...d.items.values()].find((i) => i.type === 'config-input'); return Object.values(Object.values(c.values || {})[0] || {}).length === 2; });
  await settled(page, 3);
  check('the default configuration still shows both brackets low and tall', near((await drawn(page, 'Bracket'))[0].hi[2], 12) && (await drawn(page, 'Bracket 2')).length === 1);
  await pickOption(page, "[data-panel=configurations] [data-config-choice='Size']", { label: 'Option 2' });
  await page.waitForFunction(() => { const a = window.JunctionAssembly, s = a.getState(); return s.instanceInfo.B2 && s.instanceInfo.B2.status === 'suppressed' && s.instanceInfo.B1.status === 'ready' && !s.building; }, null, { timeout: 30000 }).catch(() => {});
  await page.waitForFunction(() => { const a = window.JunctionAssembly; const p = a.placed().find((x) => x.item.id === 'B1'); return p && Math.max(...Array.from(p.pieces[0].mesh.positions).filter((_, k) => k % 3 === 2)) > 29; }, null, { timeout: 30000 }).catch(() => {});
  const inView = await asm(page, () => { const a = window.JunctionAssembly, s = a.getState(); return { b2: s.instanceInfo.B2.status, drawn: a.placed().map((p) => p.item.name), stored: a.doc.items.get('B2').suppressed === true, storedCfg: a.doc.items.get('B1').source.configuration || null }; });
  check('the variant in view leaves out one bracket and shows the other tall; the assembly itself is not changed', !inView.drawn.includes('Bracket 2') && near((await drawn(page, 'Bracket'))[0].hi[2], 30) && !inView.stored && !inView.storedCfg, JSON.stringify(inView));
  await shot(page, '04-configurations');
  // a cell that cannot be read says so and is not stored
  await cell('Option 2', 'Bracket configuration', 'Height=Enormous');
  await page.waitForTimeout(300);
  check('a configuration the part does not have is refused in words', /no|not/i.test(await page.evaluate(() => document.body.innerText.match(/[^\n]*Enormous[^\n]*/)?.[0] || '')), await page.evaluate(() => document.body.innerText.match(/[^\n]*Enormous[^\n]*/)?.[0] || 'nothing said'));
  await page.click('[data-panel=configurations] [data-config-view] >> text=Default');
  await page.waitForFunction(() => window.JunctionAssembly.placed().length === 3, null, { timeout: 30000 });
  await settled(page, 3);
  check('Default shows the assembly as it is stored again', near((await drawn(page, 'Bracket'))[0].hi[2], 12) && near((await drawn(page, 'Bracket 2'))[0].hi[2], 30));

  // ---------------------------------------------------------------- Edit in context
  await menu(page, "[data-instance='Bracket 2']", 'Configuration…');
  await page.waitForSelector("[data-form='Bracket 2: configuration']");
  await pickOption(page, "[data-form] [data-param='cfg:size']", { label: 'Low' });
  await page.click('[data-form] [data-accept]');
  await page.waitForFunction(() => !window.JunctionAssembly.getState().instances[2].source.configuration);
  await settled(page, 3);
  check('back to the size the part has by default, the instance stores no configuration', near((await drawn(page, 'Bracket 2'))[0].hi[2], 12));
  await menu(page, '[data-instance=Bracket]', 'Edit in context');
  await built(page, dBracket);
  const context = await asm(page, () => { const st = window.JunctionPartStudio, s = st.getState(); return { list: s.features.map((f) => `${f.name}:${s.reports[f.id]?.status}${s.reports[f.id]?.message ? ' (' + s.reports[f.id].message + ')' : ''}`), type: s.features[s.features.length - 1].featureType, bodies: s.bodies.map((b) => ({ id: b.id, name: b.name, reference: b.reference === true, ...Object.fromEntries(['x', 'y', 'z'].map((axis, n) => { let lo = 1e9, hi = -1e9; for (let i = n; i < b.mesh.positions.length; i += 3) { lo = Math.min(lo, b.mesh.positions[i]); hi = Math.max(hi, b.mesh.positions[i]); } return [axis, [Math.round(lo * 100) / 100, Math.round(hi * 100) / 100]]; })) })), params: s.features[s.features.length - 1].params }; });
  check('Edit in context opens the bracket\'s part studio with the assembly as a feature that builds', context.type === 'assembly-context' && context.list.every((l) => / ?:ok$/.test(l)), context.list.join(' · '));
  check('it brings the other parts where they stand: the box, the leaf turned as it is here, the second bracket', context.params.items.length === 3 && context.params.assemblyName === 'Machine', `${context.params.items.map((i) => i.name).join(', ')}; ${JSON.stringify(context.bodies)}`);
  await page.evaluate(() => { const st = window.JunctionPartStudio; if (st.fit) st.fit(); else st.viewport.fit?.(); });
  await shot(page, '05-in-context');
  // the box's front face stands at y = 60 − 60 = 0 of the assembly, which is y = 40 in the bracket's own space
  const face = await asm(page, () => {
    const st = window.JunctionPartStudio, s = st.getState(), out = [];
    for (const b of s.bodies) for (let i = 0; i < b.mesh.faces.names.length; i++) {
      let all = true, n = 0; for (let k = b.mesh.faces.start[i]; k < b.mesh.faces.start[i] + b.mesh.faces.count[i]; k++) { n++; if (Math.abs(b.mesh.positions[b.mesh.indices[k] * 3 + 1] - 40) > 1e-3) { all = false; break; } }
      if (all && n) out.push({ body: b.id, name: b.mesh.faces.names[i] });
    }
    return out;
  });
  check('a face of the neighbouring box is there to model against, 40 mm from the bracket\'s own origin', face.length >= 1, JSON.stringify(face));
  const second = context.bodies.find((b) => b.name === 'Bracket 2');
  check('the second bracket, a part of this same part studio, stands 60 mm along as a reference', !!second && second.x[0] === 60 && second.x[1] === 100 && second.reference === true, JSON.stringify(second));
  { // the pointer finds that face, so a sketch can start on it or a feature end at it
    const p = await at(page, [85, 40, 30], true);
    const hit = await asm(page, (p) => { const h = window.JunctionPartStudio.view.pick({ clientX: p.x, clientY: p.y }); return h && { kind: h.kind, name: h.name }; }, p);
    check('the pointer picks it', !!hit && hit.kind === 'face' && face.some((f) => f.name === hit.name), JSON.stringify(hit));
  }
  // back in the assembly, the same command updates the context instead of adding another
  await open(dTop); await settled(page, 3);
  await menu(page, '[data-instance=Bracket]', 'Edit in context');
  await built(page, dBracket);
  check('again, it updates the same feature', (await asm(page, () => window.JunctionPartStudio.getState().features.filter((f) => f.featureType === 'assembly-context').length)) === 1);
  await open(dTop); await settled(page, 3);
  check('the assembly still shows the bracket alone: what is in context is not part of it', (await drawn(page, 'Bracket')).length === 1 && near((await drawn(page, 'Bracket'))[0].hi[1], -20));

  // ---------------------------------------------------------------- a pattern that rebuilds each copy
  await open(dStepped);
  await built(page, dStepped);
  const bodies = () => asm(page, () => window.JunctionPartStudio.getState().bodies.length);
  check('copying, the peg past the step hangs in the air as a piece of its own', (await bodies()) === 2, `${await bodies()} bodies`);
  await page.dblclick('[data-feature-name="Linear pattern"], [data-feature=lp]').catch(async () => { await page.evaluate(() => window.JunctionPartStudio.editFeature('lp')); });
  await page.waitForSelector('.cad-dialog [data-param=reapply]', { timeout: 15000 });
  await page.check('.cad-dialog [data-param=reapply]').catch(() => page.click('.cad-dialog [data-param=reapply]'));
  await page.waitForFunction(() => { const s = window.JunctionPartStudio.getState(); return s.editing && s.editing.draft.params.reapply === true && s.kernel.state === 'ready'; }, null, { timeout: 60000 });
  await shot(page, '06-rebuild-each-copy');
  await page.click('.cad-dialog [data-accept]');
  await built(page, dStepped);
  const one = await asm(page, () => { const s = window.JunctionPartStudio.getState(); return { n: s.bodies.length, lp: s.reports.lp }; });
  check('with "Rebuild each copy" it reaches down to the plate: one body', one.n === 1 && one.lp.status === 'ok', JSON.stringify(one.lp));
  await page.reload();
  await built(page, dStepped);
  check('and it is kept', (await bodies()) === 1);

  check('no errors in the page', errors.length === 0, errors.slice(0, 4).join(' | '));
} catch (e) {
  check('the script ran to its end', false, e.stack || String(e));
  if (SHOTS) for (const c of browser.contexts()) for (const p of c.pages()) await p.screenshot({ path: `${SHOTS}/ctx-failed.png` }).catch(() => {});
} finally {
  await browser.close();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
