// Browser test of Move board part (web/domains/mechanical/boardmove, web/domains/assembly/tools/move-board-part.ts):
// two people, one board made for this test.
//
// Alice has a part studio open with the board and an enclosure around it (a wall with a round hole in its left side,
// a lid over the right half with a round hole).  Bob has the board open in the board editor.
//
//   1. Alice moves the connector J1 from the model: she clicks it, drags it by its body, by its arrows and by its
//      ring, types a place, and lines it up with the hole in the wall: it goes in line with it and keeps its
//      distance.  Nothing changes on the board before OK; then Bob's board has it there at once.
//   2. Undo and redo in the part studio move it back and forth on the board; a part Bob has moved since stays his.
//   3. A part that is moved by Bob while Alice's dialog is open; a locked part; a part turned over; a part under the
//      hole of the lid, "On it"; what the dialog warns about.
//   4. Somebody who may only view the board cannot move it from the model.
//   5. The same from an assembly: the board, the enclosure and its lid as instances.
//
// Setup as scripts/cad-ui.mjs: a server with KC_DEV_LOGIN=1 on a throwaway database, Playwright, psql.
//
//   E2E_PG_URL=postgres://… E2E_JWT_SECRET=dev [E2E_BASE=http://127.0.0.1:8099] [SHOTS=/some/dir] node scripts/cad-board-move-ui.mjs
//
// To test bundles newer than the server binary, stand scripts/cad-static-proxy.mjs in front of it.  ONLY=studio or
// ONLY=assembly runs one half.  IMG=1 also takes the pictures of the documentation page (mech/move-board-parts.md).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { setCad } from './cad-setting.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { tool, toolTitles } = await import(new URL('./cad-chrome.mjs', import.meta.url));

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL, SHOTS = process.env.SHOTS || '', ONLY = process.env.ONLY || '';
const IMG = !!process.env.IMG, SCALE = Number(process.env.SCALE || (IMG ? 2 : 1));
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };
/** A picture for the documentation: a part of the page, at most `w` × `h`, in web/platform/docs/content/img. */
const picture = async (page, name, selector, w, h, at = { x: 0, y: 0 }) => {
  if (!IMG) return;
  await page.mouse.move(700, 820); await page.waitForTimeout(400);
  const b = await page.locator(selector).first().boundingBox(), png = `/tmp/${name}-${process.pid}.png`;
  await page.screenshot({ path: png, clip: { x: b.x + at.x, y: b.y + at.y, width: Math.min(w, b.width - at.x), height: Math.min(h, b.height - at.y) } });
  execFileSync('python3', ['-c', 'import sys; from PIL import Image; Image.open(sys.argv[1]).convert("RGB").save(sys.argv[2], "WEBP", quality=82, method=6)', png, new URL(`../web/platform/docs/content/img/${name}.webp`, import.meta.url).pathname]);
  fs.unlinkSync(png);
};
const shot = async (page, name) => { if (SHOTS) { await page.waitForTimeout(250); await page.screenshot({ path: `${SHOTS}/${name}.png` }); } };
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
const near = (a, b, eps = 1e-3) => Math.abs(a - b) <= eps;
const r2 = (v) => Math.round(v * 100) / 100;

// ---------------------------------------------------------------- the board: 60 × 40 mm, its middle at 130, 80
let n = 0;
const uu = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const fp = (lib, ref, x, y, rot, w, h, pads, extra = '') => `  (footprint "${lib}" (layer "F.Cu") (uuid "${uu()}") (at ${x} ${y}${rot ? ' ' + rot : ''})
    (property "Reference" "${ref}" (at 0 ${-h / 2 - 1} ${rot}) (layer "F.SilkS") (uuid "${uu()}") (effects (font (size 1 1) (thickness 0.15))))
    (property "Value" "${lib.split(':')[1]}" (at 0 ${h / 2 + 1} ${rot}) (layer "F.Fab") (uuid "${uu()}") (effects (font (size 1 1) (thickness 0.15))))
    ${extra}(attr smd)
    (fp_rect (start ${-w / 2} ${-h / 2}) (end ${w / 2} ${h / 2}) (stroke (width 0.05) (type default)) (fill no) (layer "F.CrtYd") (uuid "${uu()}"))
    (fp_rect (start ${-w / 2 + 0.25} ${-h / 2 + 0.25}) (end ${w / 2 - 0.25} ${h / 2 - 0.25}) (stroke (width 0.12) (type default)) (fill no) (layer "F.SilkS") (uuid "${uu()}"))
    ${pads.join('\n    ')}
  )`;
const smd = (num, x, y, w, h, net) => `(pad "${num}" smd rect (at ${x} ${y}) (size ${w} ${h}) (layers "F.Cu" "F.Mask" "F.Paste") (net ${net} "${net === 1 ? 'GND' : 'VBUS'}") (uuid "${uu()}"))`;
const edge = (a, b) => `  (gr_line (start ${a[0]} ${a[1]}) (end ${b[0]} ${b[1]}) (stroke (width 0.1) (type default)) (layer "Edge.Cuts") (uuid "${uu()}"))`;
const C = [[100, 60], [160, 60], [160, 100], [100, 100]];
const board = `(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "9.0")
  (general (thickness 1.6) (legacy_teardrops no))
  (paper "A4")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (13 "F.Paste" user) (15 "B.Paste" user) (5 "F.SilkS" user "F.Silkscreen") (7 "B.SilkS" user "B.Silkscreen") (1 "F.Mask" user) (3 "B.Mask" user) (25 "Edge.Cuts" user) (31 "F.CrtYd" user "F.Courtyard") (29 "B.CrtYd" user "B.Courtyard") (35 "F.Fab" user) (33 "B.Fab" user))
  (setup (pad_to_mask_clearance 0))
  (net 0 "") (net 1 "GND") (net 2 "VBUS")
${C.map((p, i) => edge(p, C[(i + 1) % 4])).join('\n')}
${fp('Connector_USB:USB_C_Receptacle', 'J1', 106, 88, 90, 9, 7.4, [smd(1, -3, -3, 0.6, 1.2, 1), smd(2, -1, -3, 0.6, 1.2, 2), smd(3, 1, -3, 0.6, 1.2, 2), smd(4, 3, -3, 0.6, 1.2, 1)])}
${fp('Capacitor_SMD:CP_Elec_8x10', 'C1', 122, 90, 0, 9, 9, [smd(1, -3, 0, 3, 1.6, 2), smd(2, 3, 0, 3, 1.6, 1)])}
${fp('LED_SMD:LED_D5.0mm', 'D1', 150, 90, 0, 5.4, 5.4, [smd(1, -1.6, 0, 1.4, 1.6, 2), smd(2, 1.6, 0, 1.4, 1.6, 1)])}
${fp('Package_SO:SOIC-8', 'U1', 132, 72, 0, 7, 5.4, [0, 1, 2, 3].flatMap((i) => [smd(i + 1, -2.7, -1.9 + i * 1.27, 1.5, 0.6, 1), smd(8 - i, 2.7, -1.9 + i * 1.27, 1.5, 0.6, 2)]), '(locked yes) ')}
${fp('Resistor_SMD:R_0603', 'R1', 116, 68, 0, 3, 1.6, [smd(1, -0.8, 0, 0.9, 0.95, 1), smd(2, 0.8, 0, 0.9, 0.95, 2)])}
  (segment (start 103 91) (end 103 96) (width 0.3) (layer "F.Cu") (net 1) (uuid "${uu()}"))
)
`;

// ---------------------------------------------------------------- the enclosure: 2 mm walls 1 mm clear of the board
const rect = (x0, y0, x1, y1, p) => ({
  [`${p}1`]: { type: 'point', x: x0, y: y0 }, [`${p}2`]: { type: 'point', x: x1, y: y0 }, [`${p}3`]: { type: 'point', x: x1, y: y1 }, [`${p}4`]: { type: 'point', x: x0, y: y1 },
  [`${p}a`]: { type: 'line', a: `${p}1`, b: `${p}2` }, [`${p}b`]: { type: 'line', a: `${p}2`, b: `${p}3` }, [`${p}c`]: { type: 'line', a: `${p}3`, b: `${p}4` }, [`${p}d`]: { type: 'line', a: `${p}4`, b: `${p}1` },
});
const circle = (id, x, y, r) => ({ [`${id}c`]: { type: 'point', x, y }, [id]: { type: 'circle', center: `${id}c`, r } });
const sketch = (id, name, order, entities, plane = 'top') => ({ id, type: 'feature', featureType: 'sketch', name, order, params: { plane: { kind: 'plane', plane }, sketch: { version: 1, entities, constraints: {} } } });
const extrude = (id, name, order, sk, depth, o = {}) => ({ id, type: 'feature', featureType: 'extrude', name, order, params: { profile: { sketch: sk, regions: null }, operation: 'new', endType: 'blind', depth, flip: false, targets: [], ...o } });
/** the hole in the left wall at y = 4, z = 3.2; the lid's over the right half at x = 14, y = 6 */
const HOLE = { y: 4, z: 3.2, r: 1.6 }, LIGHT = { x: 14, y: 6, r: 2 };
const enclosure = () => [
  sketch('wallsk', 'Wall sketch', 'F', { ...rect(-33, -23, 33, 23, 'o'), ...rect(-31, -21, 31, 21, 'i') }), extrude('wall', 'Wall', 'H', 'wallsk', 14, {}),
  sketch('holesk', 'Hole sketch', 'J', circle('h', HOLE.y, HOLE.z, HOLE.r), 'right'), extrude('hole', 'Cable hole', 'L', 'holesk', 40, { operation: 'remove', flip: true, targets: ['wall'] }),
  sketch('lidsk', 'Lid sketch', 'N', { ...rect(4, -23, 33, 23, 'l'), ...circle('p', LIGHT.x, LIGHT.y, LIGHT.r) }), extrude('lid', 'Lid', 'P', 'lidsk', 2, { startType: 'offset', startOffset: 14 }),
];
const studioText = (features) => JSON.stringify({ junction: 'part-studio', version: 1, items: [{ id: 'studio', type: 'studio', units: 'mm', rollback: null }, ...features] });

const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const errors = [];
async function open(uid, login) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 860 }, deviceScaleFactor: SCALE });
  const page = await ctx.newPage(); page.setDefaultTimeout(30000);
  page.on('pageerror', (e) => errors.push(`${login}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource/.test(m.text())) errors.push(`${login} console: ${m.text()}`); });
  await setCad(BASE, jwt(uid, login));   // Mechanical CAD is off for a new account
  await page.goto(`${BASE}/auth/dev?jwt=${jwt(uid, login)}&next=/`);
  await page.waitForLoadState('networkidle');
  return page;
}

// ---------------------------------------------------------------- what both editors have in common
/** The move that is going on: what its dialog holds (read off the page, not off the program). */
const pane = (page) => page.evaluate(() => {
  const d = document.querySelector('.cad-dialog[data-board-move]'); if (!d) return null;
  const field = (p) => { const i = d.querySelector(`input[data-param=${p}]`); return i ? Number(i.value) : null; };
  return {
    title: d.innerText.split('\n').map((x) => x.trim()).find(Boolean), x: field('x'), y: field('y'), angle: field('angle'),
    side: d.querySelector('[data-param=side] [aria-pressed=true]')?.getAttribute('data-side') || null, held: d.querySelector('[data-held]')?.getAttribute('data-held') || null,
    mode: d.querySelector('[data-param=mode] [aria-pressed=true]')?.getAttribute('data-mode') || null, armed: !!d.querySelector('[data-pick-field=target][data-armed]'),
    far: d.querySelector('[data-move-far]')?.getAttribute('data-move-far') || '', warnings: Array.from(d.querySelectorAll('[data-move-warning]')).map((e) => e.textContent), tracks: d.querySelector('[data-move-tracks]')?.textContent || '',
    locked: d.querySelector('[data-move-locked]')?.innerText || '', readonly: d.querySelector('[data-move-readonly]')?.textContent || '', off: d.querySelector('[data-accept]')?.getAttribute('aria-disabled') === 'true' || d.querySelector('[data-accept]')?.disabled === true,
    text: d.innerText,
  };
});
/** The part's screen place: a board point (X, Y) at a height over the board's back, in the editor `w` ("JunctionPartStudio" or "JunctionAssembly"). */
const onScreen = (page, w, p) => page.evaluate(({ w, p }) => {
  const v = window[w].viewport, q = v.project(v.camera.position.clone().set(p[0], p[1], p[2])), r = v.canvas.getBoundingClientRect();
  return { x: r.left + q.x, y: r.top + q.y };
}, { w, p });
const model = (X, Y, z) => [X - 130, 80 - Y, z];   // the board's middle is the model's origin
const mark = async (page, name) => { const b = await page.locator(`[data-move-${name}]`).first().boundingBox(); return b && { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
const click = async (page, p) => { await page.mouse.move(p.x, p.y, { steps: 3 }); await page.waitForTimeout(60); await page.mouse.down(); await page.mouse.up(); };
const drag = async (page, from, to, steps = 10) => { await page.mouse.move(from.x, from.y, { steps: 3 }); await page.waitForTimeout(60); await page.mouse.down(); await page.mouse.move(to.x, to.y, { steps }); await page.waitForTimeout(60); await page.mouse.up(); };
const setNumber = async (page, param, value) => { const i = page.locator(`.cad-dialog[data-board-move] input[data-param=${param}]`); await i.fill(String(value)); await i.press('Tab'); };
/** Choose a part from the dialog's list, as one that is hidden in the view is. */
const fromList = async (page, ref) => { await page.click('.cad-dialog[data-board-move] [data-param=part]'); await page.keyboard.type(ref); await page.keyboard.press('Enter'); };
const gone = (page) => page.waitForSelector('.cad-dialog[data-board-move]', { state: 'detached' });
const toastText = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#toast, .toast, [role=status]')).map((e) => e.textContent.trim()).filter(Boolean).join(' | '));

/** The footprint as Bob's board editor has it. */
const partOn = (page, ref) => page.evaluate((ref) => {
  const doc = window.JunctionBoardMech.mech.board(), K = window.KiCadCanvas; if (!doc) return null;
  for (const i of doc.items.values()) if (i.kind === 'footprint' && i.ref === ref) { const at = K.kid(i.node, 'at'), l = K.kid(i.node, 'locked'); return { x: at[1], y: at[2], rot: at[3] || 0, layer: K.str(K.kid(i.node, 'layer')[1]), locked: !!l && K.str(l[1]) !== 'no', pads: K.kids(i.node, 'pad').length }; }
  return null;
}, ref);
const partIs = async (page, ref, want, what) => {
  const ok = await page.waitForFunction(([ref, want]) => {
    const doc = window.JunctionBoardMech.mech.board(), K = window.KiCadCanvas; if (!doc) return false;
    for (const i of doc.items.values()) if (i.kind === 'footprint' && i.ref === ref) {
      const at = K.kid(i.node, 'at'), rot = (((at[3] || 0) - (want.rot ?? (at[3] || 0))) % 360 + 540) % 360 - 180;
      return Math.abs(at[1] - want.x) < 2e-3 && Math.abs(at[2] - want.y) < 2e-3 && Math.abs(rot) < 1e-3 && (!want.layer || K.str(K.kid(i.node, 'layer')[1]) === want.layer);
    }
    return false;
  }, [ref, want], { timeout: 10000 }).then(() => true, () => false);
  const p = await partOn(page, ref);
  check(what, ok, p ? `${ref} at ${r2(p.x)}, ${r2(p.y)}, ${r2(p.rot)}° on ${p.layer}` : `${ref} is not there`);
};
/** Move a footprint on the board as another page of the board editor would send it. */
const bobMoves = (page, ref, x, y) => page.evaluate(([ref, x, y]) => {
  const doc = window.JunctionBoardMech.mech.board(), K = window.KiCadCanvas;
  for (const i of doc.items.values()) if (i.kind === 'footprint' && i.ref === ref) { const c = window.JunctionBoardMech.clientOf(i.x, i.y), d = window.JunctionBoardMech.clientOf(x, y); return { from: c, to: d }; }
  return null;
}, [ref, x, y]);

const run = Date.now() % 400000000, ALICE = `move-alice-${run}`, BOB = `move-bob-${run}`, CAROL = `move-carol-${run}`;
const aliceId = user(ALICE, 1100000000 + run * 3), bobId = user(BOB, 1100000001 + run * 3), carolId = user(CAROL, 1100000002 + run * 3);
try {
  const [alice, bob] = await Promise.all([open(aliceId, ALICE), open(bobId, BOB)]);
  const made = await alice.evaluate(async ({ text }) => {
    const form = new FormData();
    form.append('name', 'Move board part test');
    form.append('file', new Blob([text]), 'gadget/gadget.kicad_pcb');
    form.append('file', new Blob([JSON.stringify({ meta: { filename: 'gadget.kicad_pro', version: 3 } })]), 'gadget/gadget.kicad_pro');
    const r = await fetch('/api/projects', { method: 'POST', body: form });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, { text: board });
  check('a board made for this test is uploaded', made.status === 200 && !!made.body?.projectId, `status ${made.status}`);
  const pid = made.body.projectId, pcb = made.body.docs.find((d) => d.path.endsWith('.kicad_pcb')).docId;
  const newDoc = (page, name, text) => page.evaluate(async ({ pid, name, text }) => {
    const d = await (await fetch(`/api/projects/${pid}/docs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: name }) })).json();
    const r = await fetch(`/api/docs/${d.docId}/snapshots?seq=0`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: text });
    return { docId: d.docId, status: r.status };
  }, { pid, name, text });
  const invite = (login, role) => alice.evaluate(async ({ pid, login, role }) => (await fetch(`/api/projects/${pid}/invites`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login, role }) })).status, { pid, login, role });
  await invite(BOB, 'editor'); await invite(CAROL, 'viewer');
  const boardFeature = { id: 'brd', type: 'feature', featureType: 'board-reference', name: 'Board', order: 'C', params: { board: pcb, plane: { kind: 'plane', plane: 'top' }, x: 0, y: 0, z: 0, angle: 0, flip: false, origin: [130, 80], minHole: 1.5, minHeight: 1.5, marks: false } };
  const studio = await newDoc(alice, 'Enclosure.jpart', studioText([boardFeature, ...enclosure()]));
  check('a part studio with the board and an enclosure is stored', !!studio.docId && studio.status < 300, `status ${studio.status}`);

  await bob.goto(`${BASE}/p/${pid}/edit?doc=${pcb}`);
  await bob.waitForFunction(() => window.JunctionBoardMech && window.JunctionBoardMech.mech.board() && window.CollabApp.getState().connection.status === 'live', null, { timeout: 60000 });
  await bob.evaluate(() => window.CollabApp.dispatch({ type: 'action', id: 'zoomFitScreen' }));

  // ================================================================ in the part studio
  const S = 'JunctionPartStudio';
  const settled = (page, count) => page.waitForFunction((count) => {
    const s = window.JunctionPartStudio && window.JunctionPartStudio.getState(), l = window.JunctionBoardLink;
    return s && s.loaded && s.kernel.state === 'ready' && s.features.length === count && !s.editing && s.features.every((f) => s.reports[f.id]) && l && l.movable().length === 1 && !l.busy;
  }, count, { timeout: 120000 });
  const openStudio = async (page) => {
    await page.goto(`${BASE}/p/${pid}/edit?doc=${studio.docId}`);
    await settled(page, 7);
    await page.evaluate(() => { const st = window.JunctionPartStudio; st.setPlanesVisible(false); st.viewport.lookAlong(st.viewport.target.clone().set(0.45, 0.5, -0.74), st.viewport.target.clone().set(0, 0, 1), false); st.viewport.fit(); });
    await page.waitForTimeout(500);
  };
  await openStudio(alice);
  const built = await alice.evaluate(() => { const s = window.JunctionPartStudio.getState(); return s.features.map((f) => `${f.name}:${s.reports[f.id].status}`).join(' '); });
  check('everything in the part studio is built', !/error|warning/.test(built), built);
  if (ONLY !== 'assembly') {
    check('the toolbar has Move board part', (await toolTitles(alice)).includes('Move board part'));
    await shot(alice, '01-part-studio');
    await tool(alice, 'Move board part');
    await alice.waitForSelector('.cad-dialog[data-board-move]');
    let p = await pane(alice);
    check('the dialog asks for a part', /Click a part/.test(p.text) && p.x === null, p.text.replace(/\n+/g, ' / '));

    // ---- the part under the pointer, and a click on it
    const J1 = { x: 106, y: 88, rot: 90 };
    const over = await onScreen(alice, S, model(J1.x, J1.y, 4));
    await alice.mouse.move(over.x, over.y, { steps: 4 }); await alice.waitForTimeout(150);
    check('the part under the pointer is named', (await alice.locator('[data-move-over] text').textContent()) === 'J1');
    await shot(alice, '02-choose');
    await click(alice, over);
    p = await pane(alice);
    check('a click chooses it: its place is the board editor\'s', p.title === 'Move J1' && near(p.x, 106) && near(p.y, 88) && near(p.angle, 90) && p.side === 'front', JSON.stringify({ ...p, text: undefined }));
    check('it listens for something to line up with', p.armed && p.off);

    // ---- dragged by its body
    const to = await onScreen(alice, S, model(110, 80, 4));
    await drag(alice, over, to);
    p = await pane(alice);
    check('dragged by its body it goes along the board, by round steps', Math.abs(p.x - 110) < 1.2 && Math.abs(p.y - 80) < 1.2 && near(p.x * 10, Math.round(p.x * 10)) && !p.off, `${p.x}, ${p.y}: ${p.far}`);
    await shot(alice, '03-dragged');
    await partIs(bob, 'J1', { x: 106, y: 88, rot: 90 }, 'nothing has changed on the board yet');

    // ---- by an arrow, by the ring
    let h = await mark(alice, 'x');
    const x0 = p.x, y0 = p.y;
    let a = await onScreen(alice, S, model(x0, y0, 1.6)), b = await onScreen(alice, S, model(x0 + 5, y0, 1.6));
    await drag(alice, h, { x: h.x + b.x - a.x, y: h.y + b.y - a.y });
    p = await pane(alice);
    check('the red arrow moves it along X only', Math.abs(p.x - x0 - 5) < 0.6 && near(p.y, y0), `${x0} → ${p.x}, y ${p.y}`);
    h = await mark(alice, 'knob');
    const c = await onScreen(alice, S, model(p.x, p.y, 1.6)), east = await onScreen(alice, S, model(p.x + 9, p.y, 1.6));
    await drag(alice, h, { x: c.x + (east.x - c.x) * 1.4, y: c.y + (east.y - c.y) * 1.4 }, 16);
    p = await pane(alice);
    check('the ring turns it by round angles', near(p.angle, 0), `${p.angle}°`);
    await shot(alice, '04-turned');
    await alice.keyboard.press('r');
    p = await pane(alice);
    check('R turns it a quarter turn', near(p.angle, 90), `${p.angle}°`);

    // ---- typed, with a sum and another unit
    await setNumber(alice, 'x', '106 + 1.5'); await setNumber(alice, 'y', '3.2 in');
    p = await pane(alice);
    check('a place can be typed, as a sum or in inches', near(p.x, 107.5) && near(p.y, 81.28), `${p.x}, ${p.y}`);

    // ---- lined up with the hole in the wall
    if (!p.armed) await alice.click('[data-pick-field=target]');
    // the rim of the hole on the outside of the wall
    await click(alice, await onScreen(alice, S, [-33, HOLE.y, HOLE.z + HOLE.r]));
    await alice.waitForSelector('[data-held]', { timeout: 8000 }).catch(() => {});
    p = await pane(alice);
    check('a click on the hole in the wall takes its axis', /Round/.test(p.held || ''), String(p.held));
    check('the connector goes in line with the hole and keeps its distance', p.mode === 'line' && near(p.y, 80 - HOLE.y) && near(p.x, 107.5), `${p.x}, ${p.y}, ${p.mode}`);
    await shot(alice, '05-in-line-with-hole');
    // along the line by dragging: it stays on it
    a = await onScreen(alice, S, model(p.x, p.y, 4)); b = await onScreen(alice, S, model(p.x - 3, p.y + 2, 4));
    await drag(alice, a, b);
    p = await pane(alice);
    check('dragged now, it stays on that line', near(p.y, 76) && p.x < 107 && p.x > 102 && p.held, `${p.x}, ${p.y}`);
    await setNumber(alice, 'x', 104.5);
    p = await pane(alice);
    check('and a typed X keeps it there', near(p.y, 76) && near(p.x, 104.5) && !!p.held && !p.warnings.length, `${p.x}, ${p.y} ${p.warnings.join()}`);
    check('the tracks it leaves behind are said', /routing again/.test(p.tracks), p.tracks);
    await shot(alice, '06-before-ok');

    // ---- OK: one change, at once on Bob's board
    const ops0 = await bob.evaluate(() => window.JunctionBoardMech.mech.board().items.size);
    await alice.click('.cad-dialog[data-board-move] [data-accept]');
    await gone(alice);
    await partIs(bob, 'J1', { x: 104.5, y: 76, rot: 90, layer: 'F.Cu' }, 'OK: the connector is there on Bob\'s board');
    check('nothing else came or went on the board', (await bob.evaluate(() => window.JunctionBoardMech.mech.board().items.size)) === ops0);
    await shot(bob, '07-bob');
    await shot(alice, '08-after-ok');

    // ---- undo and redo from the part studio
    await alice.keyboard.press('Control+z');
    await partIs(bob, 'J1', { x: 106, y: 88, rot: 90 }, 'Undo in the part studio puts it back on the board');
    await alice.keyboard.press('Control+Shift+z');
    await partIs(bob, 'J1', { x: 104.5, y: 76, rot: 90 }, 'and Redo moves it again');

    // ---- Bob moves it meanwhile
    await tool(alice, 'Move board part');
    await click(alice, await onScreen(alice, S, model(104.5, 76, 4)));
    p = await pane(alice);
    check('a part behind the wall is not chosen through it', p.x === null, p.title);
    await fromList(alice, 'J1');
    const way = await bobMoves(bob, 'J1', 106.5, 78);
    if (way) { await bob.mouse.move(way.from.x, way.from.y); await bob.waitForTimeout(120); await bob.mouse.down(); await bob.mouse.up(); await bob.waitForTimeout(200); await bob.mouse.down(); await bob.mouse.move(way.to.x, way.to.y, { steps: 8 }); await bob.waitForTimeout(80); await bob.mouse.up(); }
    await bob.waitForTimeout(700);
    const his = await partOn(bob, 'J1');
    p = await pane(alice);
    check('Bob drags the part while Alice\'s dialog is open: her dialog follows', !!his && !near(his.x, 104.5, 0.2) && near(p.x, his.x, 2e-3) && near(p.y, his.y, 2e-3) && p.off, `his ${his && r2(his.x)}, ${his && r2(his.y)}; hers ${p.x}, ${p.y}`);
    await alice.keyboard.press('Escape'); await alice.keyboard.press('Escape');
    await gone(alice);
    check('Esc closes it', true);
    await alice.keyboard.press('Control+z');
    await alice.waitForTimeout(500);
    const kept = await partOn(bob, 'J1');
    check('Undo now leaves the part where Bob put it, and says so', near(kept.x, his.x) && near(kept.y, his.y) && /moved again since/.test(await toastText(alice)), await toastText(alice));

    // ---- a locked part
    await tool(alice, 'Move board part');
    await click(alice, await onScreen(alice, S, model(132, 72, 3)));
    p = await pane(alice);
    check('a locked part says so', p.title === 'Move U1' && /locked/i.test(p.locked), p.locked.replace(/\n/g, ' / '));
    await setNumber(alice, 'x', 134);
    p = await pane(alice);
    check('and is not moved without a word', p.off);
    await alice.click('[data-param=anyway]');
    // ---- turned over
    await alice.click('[data-param=side] [data-side=back]');
    p = await pane(alice);
    check('it can be turned over', p.side === 'back' && !p.off, p.far);
    await shot(alice, '09-turned-over');
    await alice.click('.cad-dialog[data-board-move] [data-accept]');
    await gone(alice);
    await partIs(bob, 'U1', { x: 134, y: 72, layer: 'B.Cu' }, 'it is on the back of Bob\'s board');
    check('and still locked', (await partOn(bob, 'U1')).locked);

    // ---- the light pipe: under the hole of the lid, on it
    await tool(alice, 'Move board part');
    await alice.evaluate(() => window.JunctionPartStudio.viewport.setView('top', false)); await alice.waitForTimeout(300);
    // the lid hides the LED: it is chosen from the list
    await fromList(alice, 'D1');
    p = await pane(alice);
    check('a part under the lid is chosen from the list', p && p.title === 'Move D1', p && p.title);
    await click(alice, await onScreen(alice, S, [LIGHT.x + LIGHT.r, LIGHT.y, 16]));
    await alice.waitForSelector('[data-held]', { timeout: 8000 }).catch(() => {});
    p = await pane(alice);
    check('it goes right under the hole in the lid', /Round edge of/.test(p.held || '') && near(p.x, 130 + LIGHT.x) && near(p.y, 80 - LIGHT.y), `${p.held}: ${p.x}, ${p.y}`);
    await shot(alice, '10-under-the-lid');
    await alice.keyboard.press('Enter');
    await gone(alice);
    await partIs(bob, 'D1', { x: 144, y: 74, layer: 'F.Cu' }, 'Enter: it is there on Bob\'s board');

    // ---- what is wrong with a place
    await tool(alice, 'Move board part');
    await fromList(alice, 'C1');
    await setNumber(alice, 'x', 144); await setNumber(alice, 'y', 76); await alice.waitForTimeout(200);
    p = await pane(alice);
    check('it says what the part would overlap', p.warnings.some((w) => /overlap D1/.test(w)), p.warnings.join(' '));
    await setNumber(alice, 'x', 158); await setNumber(alice, 'y', 101); await alice.waitForTimeout(200);
    p = await pane(alice);
    check('and that pads would be off the board', p.warnings.some((w) => /off the board/.test(w)), p.warnings.join(' '));
    await shot(alice, '11-warnings');
    await alice.click('[data-move-reset]');
    p = await pane(alice);
    check('Put it back', near(p.x, 122) && near(p.y, 90) && p.off);
    await alice.click('.cad-dialog[data-board-move] [data-cancel]');
    await gone(alice);
    await partIs(bob, 'C1', { x: 122, y: 90 }, 'Cancel changes nothing');

    // ---- the right-click menu
    await alice.evaluate(() => { const st = window.JunctionPartStudio; st.viewport.lookAlong(st.viewport.target.clone().set(0.45, 0.5, -0.74), st.viewport.target.clone().set(0, 0, 1), false); st.viewport.fit(); });
    await alice.waitForTimeout(300);
    const cap = await onScreen(alice, S, model(122, 90, 5));
    await alice.mouse.move(cap.x, cap.y); await alice.mouse.click(cap.x, cap.y, { button: 'right' });
    await alice.waitForSelector('.cad-context-menu');
    const items = await alice.$$eval('.cad-context-menu [data-menu-item]', (els) => els.map((e) => e.getAttribute('data-menu-item')));
    check('the right-click menu of a part offers to move it', items.includes('Move C1 on the board…'), items.join(', '));
    if (items.includes('Move C1 on the board…')) {
      await alice.click('[data-menu-item="Move C1 on the board…"]');
      p = await pane(alice);
      check('and starts with that part', p && p.title === 'Move C1');
      await alice.keyboard.press('ArrowRight');
      p = await pane(alice);
      check('an arrow key moves it a step', !near(p.x, 122) || !near(p.y, 90), `${p.x}, ${p.y}`);
      await alice.click('.cad-dialog[data-board-move] [data-cancel]');
      await gone(alice);
    }

    // ---- who may only look
    const carol = await open(carolId, CAROL);
    await openStudio(carol);
    const has = (await toolTitles(carol)).includes('Move board part');
    if (has) {
      await tool(carol, 'Move board part');
      await click(carol, await onScreen(carol, S, model(122, 90, 5)));
      const q = await pane(carol);
      check('a viewer is told that the board cannot be changed', q && /view-only/.test(q.readonly) && q.off, q && q.readonly);
    } else check('a viewer has no Move board part', true);
    await carol.context().close();
  }

  // ================================================================ in an assembly
  if (ONLY !== 'studio') {
    const A = 'JunctionAssembly';
    const box = await newDoc(alice, 'Box.jpart', studioText(enclosure()));
    const asm = await newDoc(alice, 'Gadget.jasm', JSON.stringify({ junction: 'assembly', version: 1, items: [
      { id: 'assembly', type: 'assembly' },
      { id: 'ib', type: 'instance', name: 'Gadget board', order: 'C', source: { kind: 'board', docId: pcb }, transform: [1, 0, 0, -130, 0, 1, 0, 80, 0, 0, 1, 0], fixed: true },
      { id: 'iw', type: 'instance', name: 'Wall', order: 'F', source: { kind: 'part', docId: box.docId, body: 'wall' }, transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], fixed: true },
      { id: 'il', type: 'instance', name: 'Lid', order: 'J', source: { kind: 'part', docId: box.docId, body: 'lid' }, transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], fixed: true },
    ] }));
    await alice.goto(`${BASE}/p/${pid}/edit?doc=${asm.docId}`);
    await alice.waitForFunction(() => {
      const a = window.JunctionAssembly, s = a && a.getState();
      return !!s && s.loaded && !s.building && s.instances.length === 3 && s.instances.every((i) => s.instanceInfo[i.id]?.status === 'ready') && a.boards.movable(() => '').length === 1;
    }, null, { timeout: 120000 }).catch(async () => { console.log(await alice.evaluate(() => { const s = window.JunctionAssembly && window.JunctionAssembly.getState(); return JSON.stringify(s && { loaded: s.loaded, building: s.building, info: s.instanceInfo, status: s.status }); })); throw new Error('the assembly did not settle'); });
    await alice.evaluate(() => { const v = window.JunctionAssembly.viewport; v.lookAlong(v.target.clone().set(0.45, 0.5, -0.74), v.target.clone().set(0, 0, 1), false); window.JunctionAssembly.fit(); });
    await alice.waitForTimeout(700);
    await shot(alice, '20-assembly');
    const at = await partOn(bob, 'J1');
    // by the right-click menu
    const spot = await onScreen(alice, A, model(at.x, at.y, 4));
    await alice.mouse.move(spot.x, spot.y); await alice.mouse.click(spot.x, spot.y, { button: 'right' });
    await alice.waitForSelector('[data-view-menu]');
    const items = await alice.$$eval('[data-view-menu] [data-menu-item]', (els) => els.map((e) => e.getAttribute('data-menu-item')));
    check('in an assembly the right-click menu of a board part offers to move it', items.includes('Move J1 on the board…'), items.join(', '));
    await alice.click('[data-menu-item="Move J1 on the board…"]');
    let p = await pane(alice);
    check('the same dialog opens, with the part', p && p.title === 'Move J1' && near(p.x, at.x, 2e-3) && p.armed, p && `${p.title} ${p.x}, ${p.y}`);
    // in line with the hole of the wall
    await click(alice, await onScreen(alice, A, [-33, HOLE.y, HOLE.z + HOLE.r]));
    await alice.waitForSelector('[data-held]', { timeout: 8000 }).catch(() => {});
    p = await pane(alice);
    check('it goes in line with the hole of the wall', /of Wall/.test(p.held || '') && p.mode === 'line' && near(p.y, 80 - HOLE.y), `${p.held}: ${p.x}, ${p.y}`);
    await setNumber(alice, 'x', 105);
    await shot(alice, '21-assembly-in-line');
    await alice.evaluate(() => window.JunctionAssembly.viewport.canvas.focus());
    await picture(alice, 'cad-move-board-part', '.cad-stage', 862, 660);
    await alice.click('.cad-dialog[data-board-move] [data-accept]');
    await gone(alice);
    await partIs(bob, 'J1', { x: 105, y: 76, rot: 90 }, 'OK: it is there on Bob\'s board');
    await picture(bob, 'cad-move-board-part-pcb', '#stage', 732, 560);
    await alice.evaluate(() => window.JunctionAssembly.viewport.canvas.focus());
    await alice.keyboard.press('Control+z');
    await partIs(bob, 'J1', { x: at.x, y: at.y }, 'Undo in the assembly puts it back');
    await alice.keyboard.press('Control+Shift+z');
    await partIs(bob, 'J1', { x: 105, y: 76 }, 'Redo moves it again');
    // from the toolbar, chosen by a click, dragged, given up
    await tool(alice, 'Move board part');
    await alice.waitForSelector('.cad-dialog[data-board-move]');
    await click(alice, await onScreen(alice, A, model(122, 90, 4)));
    p = await pane(alice);
    check('from the toolbar: a click chooses the part', p.title === 'Move C1', p.title);
    await drag(alice, await onScreen(alice, A, model(122, 90, 4)), await onScreen(alice, A, model(126, 86, 4)));
    p = await pane(alice);
    check('and it is dragged by its body', Math.abs(p.x - 126) < 1.2 && Math.abs(p.y - 86) < 1.2, `${p.x}, ${p.y}`);
    await shot(alice, '22-assembly-drag');
    await alice.keyboard.press('Escape'); await alice.keyboard.press('Escape');
    await gone(alice);
    await partIs(bob, 'C1', { x: 122, y: 90 }, 'Esc leaves the board as it was');
    const left = await alice.evaluate(() => { const a = window.JunctionAssembly; return { pane: a.getState().pane, picking: a.getState().picking, keys: !!a.keyHandler, through: !!a.scene.pickThrough }; });
    check('and nothing of it is left behind', !left.pane && !left.picking && !left.keys && !left.through, JSON.stringify(left));
  }
  check('no errors in either browser', errors.length === 0, errors.slice(0, 4).join(' | '));
} catch (e) {
  check('the run finished', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' ') : String(e));
  if (errors.length) console.log('page errors:', errors.slice(0, 6).join('\n'));
  if (SHOTS) for (const [i, c] of browser.contexts().entries()) for (const pg of c.pages()) await pg.screenshot({ path: `${SHOTS}/failed-${i}.png` }).catch(() => {});
} finally {
  await browser.close();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
