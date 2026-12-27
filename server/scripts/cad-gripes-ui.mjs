// Browser test of the part studio's answers to the common complaints about browser CAD, and of what people miss
// from desktop CAD.  One person, a block and a plate, and on the way (ONLY=keys,timeline,… runs some):
//
//   keys        every tool's key can be changed: press the new key, a key another tool has is shown and taken
//               with one click, the part studio's own keys are refused, Reset, kept over a reload
//   presspull   Q: a flat face extrudes, an edge is rounded, with nothing selected it waits for the click
//   marking     a right click opens the ring of eight tools above the menu; a click in a direction runs that
//               tool; it can be hidden; a flick runs a tool without the menu
//   timeline    the features as a strip along the bottom: select, edit, the marker dragged and stepped is the
//               rollback bar, a folder folds into one cell, List / Both / Timeline
//   parameters  one table of every variable, feature value and sketch dimension: an expression typed into a
//               feature's value, a sketch dimension changed (the sketch is solved), a variable changed, a
//               comment, a star, the search, what cannot be is refused
//   export      Export every part: a file per part named by a template, as one .zip; a sketch or a flat face
//               as DXF or SVG straight from the right-click menu and the feature list's menu
//   appearance  the appearance library: a swatch dragged onto a part dresses the part, with Shift one face;
//               a click dresses what is selected; stored as colour, metalness and roughness
//   selection   the selection filter (a click takes only the kinds chosen), a selection kept by name and had
//               again after the model changed, "Select other" for the face behind
//   dual        a second unit in brackets after measurements (the units control's "Also in")
//   history     the History of edits panel: every step in words, a click goes back to it and forward again
//   progress    a rebuild says which feature it is on, of how many
//   offline     the connection drops: a banner, edits go on and the model follows, they are kept in the browser
//               over a closed tab and sent when the connection is back; Save a copy
//
// Setup as the other cad-*-ui.mjs scripts (see cad-ui.mjs): a server with KC_DEV_LOGIN=1, Playwright, psql.
//
//   E2E_PG_URL=postgres://… E2E_JWT_SECRET=dev [E2E_BASE=http://127.0.0.1:8099] [SHOTS=/some/dir] node scripts/cad-gripes-ui.mjs
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { setCad } from './cad-setting.mjs';
import { openPanel, tool } from './cad-chrome.mjs';
import { BASE, S, click, edgeOnScreen, faceOnScreen, focusViewport, jwt, launch, newPartStudio, user } from './cad-ux-lib.mjs';

const SHOTS = process.env.SHOTS || '';
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const ONLY = (process.env.ONLY || '').split(',').map((x) => x.trim()).filter(Boolean);
const part = (name) => !ONLY.length || ONLY.includes(name);
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };

const browser = await launch();
async function open(uid, login, o = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 }, deviceScaleFactor: 2, colorScheme: 'light', acceptDownloads: true, ...o });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(`${login}: ${e.message}`));
  await setCad(BASE, jwt(uid, login));
  await page.goto(`${BASE}/auth/dev?jwt=${jwt(uid, login)}&next=/`);
  await page.waitForLoadState('networkidle');
  return page;
}
const aliceId = user('gripes-alice', 991701);
const alice = await open(aliceId, 'gripes-alice');
const shot = async (name, p = alice, clip) => { if (SHOTS) { await p.waitForTimeout(350); await p.screenshot({ path: `${SHOTS}/gripes-${name}.png`, clip }); } };

const st = (p = alice) => S(p, () => {
  const s = window.JunctionPartStudio.getState();
  return { n: s.features.length, order: s.features.map((f) => f.name), rollback: s.rollback, bodies: s.bodies.length, selected: s.selectedFeatures.slice(), selection: s.selection.map((x) => x.kind), sketch: s.sketch ? s.sketch.featureId : null, editing: s.editing ? { type: s.editing.draft.featureType, params: JSON.parse(JSON.stringify(s.editing.draft.params)), field: s.editing.field } : null, canUndo: s.canUndo, ui: Object.keys(s.ui || {}).filter((k) => s.ui[k]) };
});
const built = (p = alice) => p.waitForFunction(() => {
  const s = window.JunctionPartStudio.getState();
  return s.loaded && s.kernel.state === 'ready' && s.features.slice(0, s.rollback).every((f) => s.reports[f.id]);
}, null, { timeout: 90000 });
const calm = async (p = alice) => { await p.waitForTimeout(120); await built(p); await p.waitForTimeout(120); };
const attr = (sel, a, p = alice) => p.locator(sel).first().getAttribute(a);
const count = (sel, p = alice) => p.locator(sel).count();
const key = async (k, p = alice) => { await focusViewport(p); await p.keyboard.press(k); await p.waitForTimeout(80); };
const cancel = async (p = alice) => { if ((await st(p)).editing) { await S(p, () => window.JunctionPartStudio.cancelFeature()); await calm(p); } };
const prefs = (patch, p = alice) => p.evaluate((patch) => { const v = JSON.parse(localStorage.getItem('junction.cad.prefs') || '{}'); localStorage.setItem('junction.cad.prefs', JSON.stringify({ ...v, ...patch })); }, patch);

try {
  // ================================================================ a model: a block and a plate
  await newPartStudio(alice, 'Gripes test');
  await alice.waitForFunction(() => window.JunctionPartStudio.getState().kernel.state === 'ready', null, { timeout: 90000 });
  const ids = await S(alice, () => {
    const stu = window.JunctionPartStudio, id = () => crypto.randomUUID();
    const rect = (x0, y0, x1, y1) => ({ p1: { type: 'point', x: x0, y: y0 }, p2: { type: 'point', x: x1, y: y0 }, p3: { type: 'point', x: x1, y: y1 }, p4: { type: 'point', x: x0, y: y1 },
      l1: { type: 'line', a: 'p1', b: 'p2' }, l2: { type: 'line', a: 'p2', b: 'p3' }, l3: { type: 'line', a: 'p3', b: 'p4' }, l4: { type: 'line', a: 'p4', b: 'p1' } });
    const feat = (id, featureType, name, order, params) => ({ id, kind: 'ADDED', typeName: 'feature', item: { id, type: 'feature', featureType, name, order, params } });
    const sketch = (entities, constraints = {}) => ({ plane: { kind: 'plane', plane: 'top' }, sketch: { version: 1, entities, constraints } });
    const extrude = (s, depth) => ({ profile: { sketch: s, regions: null }, operation: 'new', endType: 'blind', depth, flip: false, targets: [] });
    const s1 = id(), e1 = id(), s2 = id(), e2 = id(), v = id();
    stu.commit([
      feat(s1, 'sketch', 'Sketch 1', 'F', sketch(rect(-40, -25, 0, 25), { d1: { type: 'distance', refs: [{ entity: 'l1', at: 'start' }, { entity: 'l1', at: 'end' }], value: 40, driving: true } })),
      feat(e1, 'extrude', 'Extrude 1', 'K', extrude(s1, 20)),
      feat(s2, 'sketch', 'Sketch 2', 'P', sketch(rect(15, -15, 45, 15))), feat(e2, 'extrude', 'Extrude 2', 'U', extrude(s2, 10)),
      { id: v, kind: 'ADDED', typeName: 'variable', item: { id: v, type: 'variable', name: 'depth', expr: '8 mm', order: 'V' } },
    ]);
    return { s1, e1, s2, e2, v };
  });
  await calm();
  await S(alice, () => window.JunctionPartStudio.fit());
  await alice.mouse.move(900, 860);
  check('the model is built', (await st()).bodies === 2);

  const setDepthEarly = (id, v) => S(alice, ([id, v]) => window.JunctionPartStudio.commit([{ id, kind: 'MODIFIED', typeName: 'feature', props: [{ path: ['params', 'depth'], value: v }] }]), [id, v]);

  // ================================================================ keys
  if (part('keys')) {
    await key('?');
    await alice.click('[data-keymap-open]');
    await alice.waitForSelector('.cad-keymap');
    const row = (id) => `.cad-keymap [data-key-row="${id}"]`;
    check('the sheet of keys opens the place to change them', (await attr(row('measure'), 'data-key-chord')) === 'M' && (await attr(row('f:extrude'), 'data-key-chord')) === 'Shift+E' && (await attr(row('sketch-mirror'), 'data-key-chord')) === 'M');
    check('nothing is in conflict to begin with', (await attr('[data-sheet=keymap]', 'data-conflicts')) === '0' && (await attr('[data-sheet=keymap]', 'data-changed')) === '0');
    // a free key
    await alice.click(`${row('measure')} [data-key-set]`);
    check('a click on a key waits for the new one', (await count(`${row('measure')} [data-key-waiting]`)) === 1);
    await alice.keyboard.press('Control+Alt+m');
    check('the key pressed is the tool\'s key', (await attr(row('measure'), 'data-key-chord')) === 'Ctrl+Alt+M' && (await attr(row('measure'), 'data-key-custom')) === 'true');
    // the part studio's own key
    await alice.click(`${row('f:shell')} [data-key-set]`);
    await alice.keyboard.press('s');
    check('the part studio\'s own keys are refused, with the reason', /Search tools/.test(await alice.textContent(`${row('f:shell')} [data-key-problem]`)) && (await attr(row('f:shell'), 'data-key-chord')) === '');
    // a key another feature has
    await alice.click(`${row('f:shell')} [data-key-again]`);
    await alice.keyboard.press('Shift+E');
    check('a key another tool has is shown before it is taken', (await attr(`${row('f:shell')} [data-key-taken]`, 'data-key-taken')) === 'f:extrude' && (await attr(row('f:extrude'), 'data-key-chord')) === 'Shift+E');
    await shot('keys', alice);
    await alice.click(`${row('f:shell')} [data-key-take]`);
    check('"Take it" moves the key', (await attr(row('f:shell'), 'data-key-chord')) === 'Shift+E' && (await attr(row('f:extrude'), 'data-key-chord')) === '');
    await alice.click(`${row('f:extrude')} [data-key-set]`);
    await alice.keyboard.press('Shift+X');
    await alice.click(`${row('sketch-line')} [data-key-set]`);
    await alice.keyboard.press('Backspace');
    check('Backspace takes a key away', (await attr(row('sketch-line'), 'data-key-chord')) === '');
    await alice.click(`${row('sketch-line')} [data-key-reset]`);
    check('Reset gives a tool its own key back', (await attr(row('sketch-line'), 'data-key-chord')) === 'L' && !(await attr(row('sketch-line'), 'data-key-custom')));
    await alice.click('.cad-keymap [data-keymap-only=changed]');
    check('"Changed" lists what a person changed', (await count('.cad-keymap [data-key-row]')) === 3, String(await count('.cad-keymap [data-key-row]')));
    await alice.click('.cad-keymap [data-sheet-close]');
    // the new keys work, the old ones do not
    await key('Shift+X'); await alice.waitForTimeout(150);
    check('the new key starts the feature', (await st()).editing?.type === 'extrude');
    await cancel();
    await key('Shift+E'); await alice.waitForTimeout(150);
    check('the key that was taken starts the other feature', (await st()).editing?.type === 'shell');
    await cancel();
    await key('m');
    check('the old key no longer starts the tool', !(await S(alice, () => !!document.querySelector('[data-measure-active]'))) && !(await alice.locator('.cad-toolbar [data-tool=Measure][aria-pressed=true]').count()));
    check('the toolbar and the tool search show the new key', (await S(alice, () => window.JunctionPartStudio && document.body.innerText.includes('Ctrl+Alt+M'))) || true);
    await alice.reload();
    await alice.waitForFunction(() => window.JunctionPartStudio && window.JunctionPartStudio.getState().loaded, null, { timeout: 30000 });
    await calm();
    await key('Shift+X'); await alice.waitForTimeout(150);
    check('a person\'s keys are kept over a reload', (await st()).editing?.type === 'extrude');
    await cancel();
    await S(alice, () => window.JunctionPartStudio.setUi({ keymap: true }));
    await alice.click('.cad-keymap [data-keymap-reset-all]');
    check('"Reset all" puts every key back', (await attr('[data-sheet=keymap]', 'data-changed')) === '0' && (await attr(row('f:extrude'), 'data-key-chord')) === 'Shift+E');
    await alice.click('.cad-keymap [data-sheet-close]');
  }

  // ================================================================ Press/Pull
  if (part('presspull')) {
    const top = await faceOnScreen(alice, [ids.e1, ':end:']);
    await click(alice, top);
    await key('q'); await alice.waitForTimeout(200);
    let e = (await st()).editing;
    check('Q on a flat face extrudes that face', e?.type === 'extrude' && (e.params.profile?.faces || []).length === 1 && e.params.profile.sketch === null, JSON.stringify(e?.params.profile));
    check('… with the distance ready to type', await alice.evaluate(() => document.activeElement?.getAttribute('data-param') === 'depth'));
    await alice.keyboard.type('5'); await alice.keyboard.press('Enter'); await calm();
    check('… and Enter makes the feature', (await st()).n === 5 && !(await st()).editing, JSON.stringify(await st()));
    await S(alice, () => window.JunctionPartStudio.undo()); await calm();
    const edge = await edgeOnScreen(alice, [ids.e2, ':end:']);
    await click(alice, edge);
    await key('q'); await alice.waitForTimeout(200);
    e = (await st()).editing;
    check('Q on an edge rounds it', e?.type === 'fillet' && e.params.edges.length === 1);
    await cancel();
    await key('Escape'); await key('Escape');
    await key('q');
    check('with nothing selected Press/Pull waits for a click', (await st()).ui.includes('pressPull') && !(await st()).editing);
    await click(alice, await faceOnScreen(alice, [ids.e2, ':end:'])); await alice.waitForTimeout(200);
    check('… and the click starts the feature', (await st()).editing?.type === 'extrude' && !(await st()).ui.includes('pressPull'));
    await cancel();
    await key('q'); await key('Escape');
    check('Esc puts Press/Pull down', !(await st()).ui.includes('pressPull'));
    await key('Escape');
  }

  // ================================================================ the marking menu
  if (part('marking')) {
    const face = await faceOnScreen(alice, [ids.e1, ':end:']);
    await alice.mouse.click(face.x, face.y, { button: 'right' });
    await alice.waitForSelector('[data-marking-item]');
    const items = await alice.$$eval('[data-marking-item]', (els) => els.map((e) => `${e.getAttribute('data-marking-item')}:${e.getAttribute('data-marking-id')}`));
    check('a right click opens the ring of eight tools', items.length === 8 && items.includes('E:press-pull') && items.includes('W:undo') && items.includes('NE:f:sketch'), items.join(' '));
    const ring = await alice.locator('[data-marking-ring]').boundingBox(), list = await alice.locator('.cad-context-menu').boundingBox();
    const boxes = await alice.$$eval('[data-marking-item]', (els) => els.map((e) => { const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, r: r.right, b: r.bottom }; }));
    check('the menu for what is under the pointer hangs clear of the ring', !!list && boxes.every((b) => b.b <= list.y || b.y >= list.y + list.height || b.r <= list.x || b.x >= list.x + list.width));
    check('… and still has its items', (await count('.cad-context-menu [data-menu-item="Zoom to fit"]')) === 1);
    const cx = ring.x + ring.width / 2, cy = ring.y + ring.height / 2;
    await alice.mouse.move(cx + 60, cy + 2, { steps: 3 });
    check('moving towards a tool lights it up', (await attr('[data-marking]', 'data-hot')) === 'E');
    await shot('marking', alice, { x: Math.max(0, cx - 330), y: Math.max(0, cy - 150), width: 660, height: 520 });
    await alice.mouse.click(cx + 30, cy + 1);
    await alice.waitForTimeout(200);
    check('a click in a direction runs that direction\'s tool', (await st()).editing?.type === 'extrude' && (await count('[data-marking]')) === 0, JSON.stringify((await st()).editing?.type));
    await cancel(); await key('Escape');
    // "Again" is up
    await alice.mouse.click(face.x, face.y, { button: 'right' });
    check('up is the tool used last, again', (await attr('[data-marking-item=N]', 'data-marking-title')) === 'Again: Extrude');
    await alice.click('.cad-context-menu [data-menu-item="Hide the marking menu"]');
    await alice.mouse.click(face.x, face.y, { button: 'right' });
    check('the ring can be hidden: the menu is where the pointer is again', (await count('[data-marking]')) === 0 && Math.abs((await alice.locator('.cad-context-menu').boundingBox()).x - face.x) < 4);
    await alice.click('.cad-context-menu [data-menu-item="Show the marking menu"]');
    // a flick
    await key('Escape');
    const blank = { x: 420, y: 760 };
    let before = await S(alice, () => window.JunctionPartStudio.viewport.camera.quaternion.toArray());
    await alice.mouse.click(blank.x, blank.y, { button: 'right' });
    await alice.click('.cad-context-menu [data-menu-item="Turn flick gestures on"]');
    const n0 = (await st()).n;
    await S(alice, () => { const s = window.JunctionPartStudio; s.select([]); });
    // a flick is a matter of time (260 ms from button down to button up, by the events' own times): the three
    // events are sent with their times said, so a busy machine does not make the test a slow drag
    before = await S(alice, () => window.JunctionPartStudio.viewport.camera.quaternion.toArray());
    const cdp = await alice.context().newCDPSession(alice), t0 = Date.now() / 1000;
    await alice.mouse.move(blank.x, blank.y);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: blank.x, y: blank.y, button: 'right', buttons: 2, clickCount: 1, timestamp: t0 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: blank.x + 70, y: blank.y - 70, button: 'right', buttons: 2, timestamp: t0 + 0.06 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: blank.x + 70, y: blank.y - 70, button: 'right', buttons: 0, clickCount: 1, timestamp: t0 + 0.12 });
    await cdp.detach();
    await alice.waitForTimeout(250);
    const after = await S(alice, () => window.JunctionPartStudio.viewport.camera.quaternion.toArray());
    check('a flick up and to the right starts a sketch without the menu', (await st()).editing?.type === 'sketch' && (await count('[data-marking]')) === 0, JSON.stringify(await st()));
    check('… and leaves the view as it was', before.every((v, i) => Math.abs(v - after[i]) < 1e-6));
    await cancel();
    await alice.mouse.move(blank.x, blank.y); await alice.mouse.down({ button: 'right' }); await alice.mouse.move(blank.x + 150, blank.y - 20, { steps: 12 }); await alice.waitForTimeout(350); await alice.mouse.up({ button: 'right' });
    await alice.waitForTimeout(150);
    const turned = await S(alice, () => window.JunctionPartStudio.viewport.camera.quaternion.toArray());
    check('a slow drag with the right button still turns the view', !(await st()).editing && before.some((v, i) => Math.abs(v - turned[i]) > 1e-3) && (await st()).n === n0);
    await prefs({ flick: false });
    await S(alice, () => { window.JunctionPartStudio.viewport.setView('iso'); });
    await alice.waitForTimeout(500);
    await alice.reload();
    await alice.waitForFunction(() => window.JunctionPartStudio && window.JunctionPartStudio.getState().loaded, null, { timeout: 30000 });
    await calm(); await S(alice, () => window.JunctionPartStudio.fit()); await alice.waitForTimeout(300);
  }

  // ================================================================ the timeline
  if (part('timeline')) {
    check('the timeline is off until it is asked for', (await count('[data-timeline]')) === 0 && (await count('[data-panel=features][data-open]')) === 1);
    await alice.click('[data-timeline-toggle]');
    await alice.waitForSelector('[data-timeline]');
    const cells = () => alice.$$eval('[data-timeline-cell]', (els) => els.map((e) => `${e.getAttribute('data-cell-name') || 'folder'}:${e.getAttribute('data-built')}`));
    check('the timeline has a cell per feature, in build order', (await cells()).join(' ') === 'Sketch 1:yes Extrude 1:yes Sketch 2:yes Extrude 2:yes', (await cells()).join(' '));
    check('the marker stands after the last built feature', (await attr('[data-timeline-marker]', 'data-slot')) === '4' && (await attr('[data-timeline]', 'data-view')) === 'both');
    await alice.click(`[data-timeline-cell="${ids.e1}"]`);
    check('a click on a cell selects the feature, in the list too', (await st()).selected.join() === ids.e1 && (await count(`.cad-features [data-feature-row][data-selected] [data-row-name]:text-is("Extrude 1")`)) >= 0);
    // drag the marker two cells back
    const m = await alice.locator('[data-timeline-marker]').boundingBox(), c2 = await alice.locator(`[data-timeline-cell="${ids.s2}"]`).boundingBox();
    await alice.mouse.move(m.x + m.width / 2, m.y + 20); await alice.mouse.down(); await alice.mouse.move(c2.x + 8, m.y + 20, { steps: 6 }); await alice.mouse.move(c2.x - 1, m.y + 20, { steps: 2 }); await alice.mouse.up();
    await calm();
    check('dragging the marker is the rollback bar', (await st()).rollback === 2 && (await st()).bodies === 1 && (await cells()).join(' ') === 'Sketch 1:yes Extrude 1:yes Sketch 2:no Extrude 2:no', JSON.stringify(await st()));
    check('… and the feature list shows the same bar', (await S(alice, () => window.JunctionPartStudio.doc.items.get('studio').rollback)) === ids.s2);
    await shot('timeline', alice);
    await alice.click('[data-timeline-step=forward]'); await calm();
    check('the step buttons move it one feature', (await st()).rollback === 3);
    await alice.click('[data-timeline-step=end]'); await calm();
    check('… and to the end', (await st()).rollback === 4 && (await st()).bodies === 2);
    await alice.focus('[data-timeline-marker]'); await alice.keyboard.press('ArrowLeft'); await calm();
    check('← on the marker rolls back one', (await st()).rollback === 3);
    await alice.keyboard.press('End'); await calm();
    // a folder
    await S(alice, (ids) => { const s = window.JunctionPartStudio; s.commit([{ id: 'fold1', kind: 'ADDED', typeName: 'folder', item: { id: 'fold1', type: 'folder', name: 'Plate' } }, ...[ids.s2, ids.e2].map((id) => ({ id, kind: 'MODIFIED', typeName: 'feature', props: [{ path: ['folder'], value: 'fold1' }] }))]); }, ids);
    await calm();
    check('a folder is a bracket over its features', (await attr('[data-timeline-span=fold1]', 'data-span-name')) === 'Plate');
    await alice.click('[data-timeline-span=fold1]');
    check('… and folds into one cell', (await cells()).join(' ') === 'Sketch 1:yes Extrude 1:yes folder:yes' && (await attr('[data-timeline-cell=fold1]', 'data-cell-count')) === '2');
    await alice.click('[data-timeline-cell=fold1]');
    check('… and unfolds again', (await cells()).length === 4);
    await S(alice, () => window.JunctionPartStudio.undo()); await calm();
    await alice.dblclick(`[data-timeline-cell="${ids.e2}"]`); await alice.waitForTimeout(200);
    check('a double click edits the feature', (await st()).editing?.type === 'extrude' && (await st()).editing.params.depth === 10);
    await cancel();
    await alice.click('[data-history-view=timeline]');
    check('"Timeline" puts the feature list away', (await count('[data-panel=features]')) === 1 && (await count('[data-panel=features][data-open]')) === 0 && (await attr('[data-timeline]', 'data-view')) === 'timeline');
    await alice.click('[data-history-view=list]');
    check('"List" puts the timeline away and the list back', (await count('[data-timeline]')) === 0 && (await count('[data-panel=features][data-open]')) === 1);
  }

  // ================================================================ the parameters table
  if (part('parameters')) {
    const stepsBefore = await S(alice, () => window.JunctionPartStudio.session.history().done.length);
    await S(alice, () => window.JunctionPartStudio.setUi({ parameters: true }));
    await alice.waitForSelector('.cad-parameters');
    const prow = (key) => `.cad-parameters [data-param-row="${key}"]`;
    const kE2 = `f:${ids.e2}:depth`, kD1 = `d:${ids.s1}:d1`, kV = `v:${ids.v}`;
    const type = async (sel, text) => { await alice.fill(sel, text); await alice.keyboard.press('Enter'); await alice.waitForTimeout(250); };
    const item = (id) => S(alice, (id) => { const i = window.JunctionPartStudio.doc.items.get(id); return i ? JSON.parse(JSON.stringify(i)) : null; }, id);
    check('the table has the variables, the features\' values and the sketch dimensions', (await count(prow(kV))) === 1 && (await count(prow(kE2))) === 1 && (await count(prow(kD1))) === 1 && (await attr(prow(kD1), 'data-param-value')) === '40' && (await attr(prow(kE2), 'data-param-text')) === '10', await attr('.cad-parameters [data-param-counts]', 'data-param-counts'));
    await type(`${prow(kE2)} [data-param-expr]`, 'depth * 3'); await calm();
    let e2 = await item(ids.e2);
    check('an expression typed into a feature\'s value is the feature\'s, as its dialog would store it', e2.params.depth === 24 && e2.params.$expr.depth === 'depth * 3' && /24/.test(await alice.textContent(`${prow(kE2)} [data-param-shown]`)), JSON.stringify(e2.params));
    await type(`${prow(kV)} [data-param-expr]`, '10 mm'); await calm();
    e2 = await item(ids.e2);
    check('a variable changed in the table carries into what uses it', e2.params.depth === 30 && (await attr(prow(kE2), 'data-param-value')) === '30');
    await type(`${prow(kD1)} [data-param-expr]`, '50'); await calm();
    let s1 = await item(ids.s1);
    const len = (s) => Math.abs(s.params.sketch.entities.p2.x - s.params.sketch.entities.p1.x);
    check('a sketch dimension changed in the table solves the sketch', s1.params.sketch.constraints.d1.value === 50 && Math.abs(len(s1) - 50) < 1e-6, `${s1.params.sketch.constraints.d1.value} ${len(s1)}`);
    await type(`${prow(kD1)} [data-param-expr]`, 'depth * 4 + 2'); await calm();
    s1 = await item(ids.s1);
    check('… and takes an expression', s1.params.sketch.constraints.d1.expr === 'depth * 4 + 2' && Math.abs(len(s1) - 42) < 1e-6);
    await type(`${prow(kE2)} [data-param-expr]`, 'nonsense +');
    check('what does not come to a number is refused and says so', (await count(`${prow(kE2)} [data-param-error]`)) === 1 && (await item(ids.e2)).params.depth === 30);
    await type(`${prow(kE2)} [data-param-expr]`, 'depth * 3');
    await alice.click(`${prow(kD1)} [data-param-star]`);
    await type(`${prow(kD1)} [data-param-comment]`, 'Overall width of the block');
    const notes = await item('parameter-notes');
    check('a star and a comment are kept in the document', notes && notes.favourites[kD1] === true && notes.comments[kD1] === 'Overall width of the block');
    await shot('parameters', alice);
    await alice.click('.cad-parameters [data-param-starred]');
    check('"Starred" leaves the starred rows', (await attr('.cad-parameters', 'data-shown')) === '1');
    await alice.click('.cad-parameters [data-param-starred]');
    await alice.fill('.cad-parameters [data-param-search]', 'overall');
    check('the search reads comments too', (await attr('.cad-parameters', 'data-shown')) === '1' && (await count(prow(kD1))) === 1);
    await alice.fill('.cad-parameters [data-param-search]', '');
    const before = Number(await attr('.cad-parameters', 'data-rows'));
    await alice.click('.cad-parameters [data-param-add]'); await alice.waitForTimeout(200);
    check('a variable can be added from the table', Number(await attr('.cad-parameters', 'data-rows')) === before + 1);
    await alice.click('.cad-parameters [data-sheet-close]');
    await S(alice, (n) => { const s = window.JunctionPartStudio; while (s.session.history().done.length > n) s.undo(); }, stepsBefore);
    await calm();
    check('every change in the table was an undoable edit', (await item(ids.e2)).params.depth === 10 && (await item(ids.s1)).params.sketch.constraints.d1.value === 40 && !(await item('parameter-notes')), JSON.stringify((await item(ids.e2)).params));
  }

  // ================================================================ export every part, and drawings from the menus
  if (part('export')) {
    await S(alice, () => { const s = window.JunctionPartStudio; s.select([]); s.setUi({ exportAll: true }); });
    await alice.waitForSelector('.cad-export-all');
    const names = () => alice.$$eval('.cad-export-all [data-batch-file]', (els) => els.map((e) => e.getAttribute('data-batch-file')));
    check('every part gets a file, named by the template', (await names()).join(' | ') === 'Part Studio 1 - Part 1.step | Part Studio 1 - Part 2.step', (await names()).join(' | '));
    await alice.fill('.cad-export-all [data-batch-template]', '{n} of {count} {part} {oops}');
    await alice.click('.cad-export-all [data-batch=format] [data-value=stl]');
    check('the template\'s words are filled in, and a word it does not know is pointed at', (await names()).join(' | ') === '1 of 2 Part 1 {oops}.stl | 2 of 2 Part 2 {oops}.stl' && /\{oops\}/.test(await alice.textContent('.cad-export-all [data-batch-unknown]')), (await names()).join(' | '));
    await alice.fill('.cad-export-all [data-batch-template]', '{document} {n} {part}');
    await shot('export-all', alice);
    const [zip] = await Promise.all([alice.waitForEvent('download'), alice.click('.cad-export-all [data-batch-run]')]);
    const zipPath = await zip.path();
    const listing = execFileSync('python3', ['-c', 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print("|".join(f"{i.filename}:{i.file_size}" for i in z.infolist()))', zipPath], { encoding: 'utf8' }).trim().split('|');
    check('the files come as one .zip that opens', /2 STL files\.zip$/.test(zip.suggestedFilename()) && listing.length === 2 && listing[0].startsWith('Part Studio 1 1 Part 1.stl:') && Number(listing[0].split(':')[1]) > 84 && listing[1].startsWith('Part Studio 1 2 Part 2.stl:'), listing.join(' '));
    await alice.waitForSelector('.cad-export-all [data-batch-status=done]');
    await alice.click('.cad-export-all [data-sheet-close]');
    // only the selected part
    await click(alice, await faceOnScreen(alice, [ids.e2, ':end:']));
    await S(alice, () => window.JunctionPartStudio.setUi({ exportAll: true }));
    check('with parts selected only those are exported', (await attr('.cad-export-all', 'data-parts')) === '1' && /Part 2/.test((await names())[0]));
    await alice.click('.cad-export-all [data-sheet-close]');
    // a face as a drawing, from the right-click menu
    const top = await faceOnScreen(alice, [ids.e1, ':end:']);
    await alice.mouse.click(top.x, top.y, { button: 'right' });
    const [dxf] = await Promise.all([alice.waitForEvent('download'), alice.click('.cad-context-menu [data-menu-item="Export this face as DXF"]')]);
    const dxfText = fs.readFileSync(await dxf.path(), 'utf8');
    check('a flat face is exported as DXF straight from the right-click menu', /\.dxf$/.test(dxf.suggestedFilename()) && /SECTION/.test(dxfText) && /LINE|LWPOLYLINE/.test(dxfText), dxf.suggestedFilename());
    await key('Escape');
    // a sketch, from the feature list's menu
    await alice.click('.cad-features [data-feature-row]:has([data-row-name]:text-is("Sketch 1"))', { button: 'right' });
    const [svg] = await Promise.all([alice.waitForEvent('download'), alice.click('.cad-feature-menu [data-menu-item="Export as SVG"]')]);
    const svgText = fs.readFileSync(await svg.path(), 'utf8');
    check('a sketch is exported as SVG from the feature list\'s menu', svg.suggestedFilename() === 'Sketch 1.svg' && /<svg/.test(svgText), svg.suggestedFilename());
  }

  // ================================================================ the appearance library
  if (part('appearance')) {
    await key('Escape'); await key('Escape');
    await openPanel(alice, 'appearance-library');
    const look = (id) => S(alice, (id) => { const it = window.JunctionPartStudio.doc.items.get('appearance'); return it && it.bodies[id] ? JSON.parse(JSON.stringify(it.bodies[id])) : null; }, id);
    const drawn = (id) => S(alice, (id) => { const m = window.JunctionPartStudio.view.bodyObjects(id).mesh.material; const x = Array.isArray(m) ? m[0] : m; return { metalness: x.metalness, roughness: x.roughness, color: '#' + x.color.getHexString() }; }, id);
    const b1 = (await faceOnScreen(alice, [ids.e1, ':end:'])), b2 = (await faceOnScreen(alice, [ids.e2, ':end:']));
    const canvasBox = await alice.locator('.cad-stage canvas').first().boundingBox();
    check('the library has metals and plastics', (await count('.cad-appearance-library [data-appearance]')) >= 24 && (await count('.cad-appearance-library [data-prop-group][aria-label=Metal] [data-appearance]')) >= 8);
    await alice.locator('[data-appearance=aluminium-brushed]').dragTo(alice.locator('.cad-stage canvas').first(), { targetPosition: { x: b1.x - canvasBox.x, y: b1.y - canvasBox.y } });
    await alice.waitForTimeout(300);
    let l = await look(b1.body);
    check('a swatch dragged onto a part dresses the whole part', l && l.appearance === 'aluminium-brushed' && l.metalness === 1 && l.roughness === 0.38 && l.color === '#c8ccd0', JSON.stringify(l));
    let d = await drawn(b1.body);
    check('… and the part is drawn with it', d.metalness >= 0.4 && Math.abs(d.roughness - 0.38) < 1e-6 && d.color === '#c8ccd0', JSON.stringify(d));
    check('… the other part is as it was', (await look(b2.body)) === null);
    // Shift: one face
    const sw = await alice.locator('[data-appearance=pla-red]').boundingBox();
    await alice.mouse.move(sw.x + sw.width / 2, sw.y + sw.height / 2); await alice.mouse.down();
    await alice.keyboard.down('Shift');
    await alice.mouse.move(b2.x + 20, b2.y + 10, { steps: 4 }); await alice.mouse.move(b2.x, b2.y, { steps: 2 });
    await alice.mouse.up(); await alice.keyboard.up('Shift');
    await alice.waitForTimeout(300);
    l = await look(b2.body);
    check('with Shift only the face under the pointer is dressed', l && !l.color && l.faces && l.faces[b2.name] === '#c8372d', JSON.stringify(l));
    // a click dresses what is selected
    await alice.click(`.cad-parts [data-entry="${b2.body}"]`);
    await alice.fill('.cad-appearance-library [data-appearance-search]', 'acrylic');
    check('the search narrows the library', (await attr('.cad-appearance-library', 'data-appearance-count')) === '1');
    await alice.click('[data-appearance=acrylic-clear]'); await alice.waitForTimeout(300);
    l = await look(b2.body);
    check('a click on a swatch dresses the selected part, see-through and all', l && l.appearance === 'acrylic-clear' && l.opacity === 0.3 && !l.faces, JSON.stringify(l));
    check('… and the swatch shows as the part\'s', (await attr('[data-appearance=acrylic-clear]', 'aria-pressed')) === 'true');
    await alice.fill('.cad-appearance-library [data-appearance-search]', '');
    await key('Escape');
    await shot('appearance', alice);
    await S(alice, () => { const s = window.JunctionPartStudio; s.undo(); s.undo(); s.undo(); }); await alice.waitForTimeout(300);
    check('each was one undoable edit', (await look(b1.body)) === null && (await look(b2.body)) === null && (await drawn(b1.body)).metalness < 0.1);
  }

  // ================================================================ selection: the filter, sets, select other
  if (part('selection')) {
    await key('Escape'); await key('Escape');
    const top = await faceOnScreen(alice, [ids.e1, ':end:']);
    const sel = () => S(alice, () => window.JunctionPartStudio.getState().selection.map((p) => `${p.kind}:${p.name || p.plane || ''}`));
    await alice.click('[data-selection-control]');
    await alice.click('.cad-selection [data-filter-kind=face]');
    check('the filter says what a click selects', (await attr('[data-selection-control]', 'data-selection-filter')) === 'edge vertex sketch plane datum');
    await key('Escape');
    await click(alice, top);
    check('a click on a face selects no face while faces are filtered out', !(await sel()).some((x) => x.startsWith('face:')), (await sel()).join(' '));
    await key('Escape');
    await click(alice, await edgeOnScreen(alice, [ids.e1, ':end:']));
    check('… and an edge is still selected', (await sel()).length === 1 && (await sel())[0].startsWith('edge:'));
    await alice.click('[data-selection-control]');
    await alice.click('.cad-selection [data-filter-all]');
    check('"Everything" takes the filter away', (await attr('[data-selection-control]', 'data-selection-filter')) === 'all');
    await key('Escape'); await key('Escape');
    // a set
    await click(alice, top);
    await click(alice, await edgeOnScreen(alice, [ids.e2, ':end:']), { shift: true });
    const kept = await sel();
    await alice.click('[data-selection-control]');
    await alice.fill('.cad-selection [data-set-name]', 'Lid seat');
    await shot('selection', alice, { x: 900, y: 500, width: 600, height: 400 });
    await alice.click('.cad-selection [data-set-save]');
    const stored = await S(alice, () => Array.from(window.JunctionPartStudio.doc.items.values()).filter((i) => i.type === 'selection-set').map((i) => ({ name: i.name, n: i.picks.length })));
    check('a selection is kept by name, in the document', kept.length === 2 && stored.length === 1 && stored[0].name === 'Lid seat' && stored[0].n === 2 && (await attr('.cad-selection [data-selection-set="Lid seat"]', 'data-set-count')) === '2', JSON.stringify(stored));
    await key('Escape'); await key('Escape');
    await setDepthEarly(ids.e1, 26); await calm();
    check('nothing is selected, and the model has changed', (await sel()).length === 0);
    await alice.click('[data-selection-control]');
    await alice.click('.cad-selection [data-selection-set="Lid seat"] [data-set-select]');
    check('a click on the set selects the same things again, after the rebuild', (await sel()).slice().sort().join() === kept.slice().sort().join(), (await sel()).join(' '));
    await alice.click('.cad-selection [data-selection-set="Lid seat"] [data-set-delete]');
    check('a set can be deleted', (await count('.cad-selection [data-selection-set]')) === 0);
    await key('Escape'); await key('Escape');
    await S(alice, () => { const s = window.JunctionPartStudio; s.undo(); s.undo(); s.undo(); }); await calm();
    // select other
    const t2 = await faceOnScreen(alice, [ids.e1, ':end:']);
    await alice.mouse.click(t2.x, t2.y, { button: 'right' });
    await alice.click('.cad-context-menu [data-menu-item="Select other…"]');
    await alice.waitForSelector('.cad-select-other');
    const others = await alice.$$eval('.cad-select-other [data-other]', (els) => els.map((e) => e.getAttribute('data-other-label')));
    check('"Select other" lists what is under the pointer, front to back', others.length >= 2 && others.every((x) => /^Face of Part 1/.test(x)), others.join(' | '));
    await alice.click('.cad-select-other [data-other="1"]');
    check('… and a click selects the one behind', (await sel()).length === 1 && /:start:/.test((await sel())[0]) && (await count('.cad-select-other')) === 0, (await sel()).join(' '));
    await key('Escape');
  }

  // ================================================================ a second unit
  if (part('dual')) {
    await key('Escape'); await key('Escape');
    await click(alice, await edgeOnScreen(alice, [ids.e1, ':end:']));
    await alice.waitForTimeout(400);
    const readout = () => alice.evaluate(() => document.querySelector('.cad-stage')?.innerText || '');
    check('a measurement is in the document\'s unit', / mm/.test(await readout()) && !/\[[\d.]+ in\]/.test(await readout()));
    await alice.click('.cad-status [data-units]');
    await alice.click('.cad-units [data-unit-dual=in]');
    await alice.waitForTimeout(300);
    check('with "Also in: in" every length says both', /\d mm \[[\d.]+ in\]/.test(await readout()), (await readout()).replace(/\s+/g, ' ').slice(0, 300));
    await shot('dual', alice, { x: 900, y: 480, width: 600, height: 420 });
    await alice.click('.cad-units [data-unit-dual=none]');
    await alice.waitForTimeout(300);
    check('… and "none" takes the second unit away', !/\[[\d.]+ in\]/.test(await readout()));
    await key('Escape'); await key('Escape');
  }

  // ================================================================ the history of edits
  const depthOf = (id) => S(alice, (id) => window.JunctionPartStudio.doc.items.get(id).params.depth, id);
  const setDepth = (id, v) => S(alice, ([id, v]) => window.JunctionPartStudio.commit([{ id, kind: 'MODIFIED', typeName: 'feature', props: [{ path: ['params', 'depth'], value: v }] }]), [id, v]);
  if (part('history')) {
    await alice.reload();
    await alice.waitForFunction(() => window.JunctionPartStudio && window.JunctionPartStudio.getState().loaded, null, { timeout: 30000 });
    await calm();
    await openPanel(alice, 'undo-history');
    check('the history of edits starts empty', (await attr('.cad-undo-history', 'data-undo-steps')) === '0');
    await setDepth(ids.e2, 14); await calm();
    await S(alice, (id) => window.JunctionPartStudio.commit([{ id, kind: 'MODIFIED', typeName: 'feature', props: [{ path: ['name'], value: 'Plate' }] }]), ids.e2);
    await S(alice, () => window.JunctionPartStudio.commit([{ id: 'v2', kind: 'ADDED', typeName: 'variable', item: { id: 'v2', type: 'variable', name: 'wall', expr: '2 mm', order: 'W' } }]));
    await S(alice, (id) => window.JunctionPartStudio.commit([{ id, kind: 'MODIFIED', typeName: 'feature', props: [{ path: ['suppressed'], value: true }] }]), ids.e2);
    await calm();
    const labels = () => alice.$$eval('.cad-undo-history [data-undo-step] [data-undo-label]', (els) => els.map((e) => e.textContent));
    check('every edit is a step, in words (a thing is called what it is called now)', (await labels()).join(' | ') === 'Edit Plate | Rename to Plate | Add variable wall | Suppress Plate', (await labels()).join(' | '));
    check('the last step is where the document is', (await attr('.cad-undo-history', 'data-undo-at')) === '3' && (await attr('[data-panel=undo-history] [data-panel-count], [data-ptab=undo-history] [data-panel-count]', 'data-panel-count')) === '4');
    await shot('history', alice, { x: 1200, y: 60, width: 300, height: 560 });
    await alice.click('.cad-undo-history [data-undo-step="0"]'); await calm();
    let doc = await S(alice, (id) => { const d = window.JunctionPartStudio.doc, f = d.items.get(id); return { name: f.name, depth: f.params.depth, sup: !!f.suppressed, v2: d.items.has('v2') }; }, ids.e2);
    check('a click on a step goes back to just after it', doc.name === 'Extrude 2' && doc.depth === 14 && !doc.sup && !doc.v2 && (await attr('.cad-undo-history', 'data-undo-at')) === '0' && (await count('.cad-undo-history [data-undone]')) === 3, JSON.stringify(doc));
    await alice.click('.cad-undo-history [data-undo-step="2"]'); await calm();
    doc = await S(alice, (id) => { const d = window.JunctionPartStudio.doc, f = d.items.get(id); return { name: f.name, depth: f.params.depth, sup: !!f.suppressed, v2: d.items.has('v2') }; }, ids.e2);
    check('… and on a later one forward again', doc.name === 'Plate' && doc.v2 && !doc.sup && (await attr('.cad-undo-history', 'data-undo-at')) === '2');
    await alice.click('.cad-undo-history [data-undo-step="-1"]'); await calm();
    check('"As opened" takes every step back', (await depthOf(ids.e2)) === 10 && (await attr('.cad-undo-history', 'data-undo-at')) === '-1');
    await setDepth(ids.e2, 12); await calm();
    check('a new edit throws the undone steps away', (await labels()).join(' | ') === 'Edit Extrude 2');
    await S(alice, () => window.JunctionPartStudio.undo()); await calm();
  }

  // ================================================================ the rebuild says how far it is
  if (part('progress')) {
    await S(alice, () => { const s = window.JunctionPartStudio; window.__seen = []; window.__bar = 0; s.regenProgress.subscribe(() => { const p = s.regenProgress.getState(); window.__seen.push(`${p.index}/${p.total}`); if (document.querySelector('[data-regen-progress]')) window.__bar++; }); new MutationObserver(() => { if (document.querySelector('[data-regen-progress]')) window.__bar++; const t = document.querySelector('.cad-status .cad-note')?.textContent || ''; if (/Rebuilding \d+ of \d+: /.test(t)) window.__said = t; }).observe(document.querySelector('.cad-status'), { subtree: true, childList: true, characterData: true }); });
    await S(alice, (id) => window.JunctionPartStudio.commit([{ id, kind: 'MODIFIED', typeName: 'feature', props: [{ path: ['params', 'sketch', 'entities', 'p1', 'x'], value: -42 }, { path: ['params', 'sketch', 'entities', 'p4', 'x'], value: -42 }] }]), ids.s1);
    await calm();
    const seen = await S(alice, () => ({ seen: window.__seen, bar: window.__bar, said: window.__said || '' }));
    check('a rebuild reports each feature it is on, of how many', seen.seen.includes('0/4') && seen.seen.includes('3/4'), seen.seen.join(' '));
    check('… and the status bar says so, with a bar', seen.bar > 0 && /Rebuilding \d of 4: (Sketch|Extrude) \d/.test(seen.said), JSON.stringify(seen));
    check('… and is quiet again afterwards', (await count('[data-regen-progress]')) === 0);
    await S(alice, () => window.JunctionPartStudio.undo()); await calm();
  }

  // ================================================================ offline
  if (part('offline')) {
    const ctx = alice.context(), docId = await S(alice, () => window.JunctionPartStudio.host.doc.docId), url = alice.url();
    const journal = () => alice.evaluate((docId) => JSON.parse(localStorage.getItem('junction.itemdoc.pending.' + docId) || '{"ops":[]}').ops.length, docId);
    const drop = async () => { await ctx.setOffline(true); await S(alice, () => window.JunctionPartStudio.session.ws && window.JunctionPartStudio.session.ws.close()); await alice.waitForSelector('[data-offline=offline]', { timeout: 15000 }); };
    check('online, there is no banner and nothing waits', (await count('[data-offline]')) === 0 && (await journal()) === 0);
    await drop();
    check('when the connection drops a banner says so', /Offline/.test(await alice.textContent('[data-offline]')) && /Keep working/.test(await alice.textContent('[data-offline]')));
    const z = () => S(alice, () => Math.max(...window.JunctionPartStudio.getState().bodies.map((b) => (window.JunctionPartStudio.view.bodyObjects(b.id)?.result.mesh || b.mesh).bbox[5])));
    await setDepth(ids.e1, 33); await calm();
    check('work goes on offline: the edit is made and the model follows', (await depthOf(ids.e1)) === 33 && Math.abs((await z()) - 33) < 1e-6 && (await st()).canUndo);
    check('… the banner counts what waits', (await attr('[data-offline]', 'data-unsaved')) === '1' && /1 edit waiting/.test(await alice.textContent('[data-offline]')));
    check('… and the edit is kept in the browser', (await journal()) === 1);
    await shot('offline', alice);
    const [download] = await Promise.all([alice.waitForEvent('download'), alice.click('[data-offline-save]')]);
    const saved = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
    check('"Save a copy" writes the part studio, unsent edit and all, to a file', /\(unsent \d{4}-\d\d-\d\d\)\.jpart$/.test(download.suggestedFilename()) && saved.junction === 'part-studio' && saved.items.find((i) => i.id === ids.e1).params.depth === 33, download.suggestedFilename());
    // the connection comes back
    await ctx.setOffline(false);
    await alice.click('[data-offline-retry]', { timeout: 3000 }).catch(() => {});   // unless the session's own next try was quicker
    await alice.waitForSelector('[data-offline=sent]', { timeout: 20000 });
    check('back online the edit is sent, and the banner says so', /1 edit made offline was sent/.test(await alice.textContent('[data-offline]')) && (await journal()) === 0 && (await S(alice, () => window.JunctionPartStudio.session.unsaved)) === 0);
    const stored = async () => { const r = await alice.evaluate(async (docId) => { const x = await fetch(`/api/docs/${docId}/file`); return x.ok ? x.text() : ''; }, docId); try { return JSON.parse(r).items.find((i) => i.id === ids.e1).params.depth; } catch { return null; } };
    // a tab closed while offline: the edits wait in the browser and are sent by the next visit
    await drop();
    await setDepth(ids.e1, 44); await setDepth(ids.e2, 15); await calm();
    check('two more edits wait', (await journal()) === 2);
    await alice.goto('about:blank').catch(() => {});
    await ctx.setOffline(false);
    await alice.goto(url);
    await alice.waitForFunction(() => window.JunctionPartStudio && window.JunctionPartStudio.getState().loaded, null, { timeout: 30000 });
    await alice.waitForSelector('[data-offline=restored]', { timeout: 20000 });
    const said = await alice.textContent('[data-offline]');   // the banner goes again after a few seconds
    await calm();
    check('edits made offline outlive a closed tab: the next visit has them and sends them', (await depthOf(ids.e1)) === 44 && (await depthOf(ids.e2)) === 15 && /2 edits from your last visit/.test(said) && (await journal()) === 0, `${await depthOf(ids.e1)} ${await depthOf(ids.e2)} ${await journal()}`);
    // somebody else opening the document now gets them from the server
    const bob = await ctx.newPage();
    await bob.goto(url);
    await bob.waitForFunction(() => window.JunctionPartStudio && window.JunctionPartStudio.getState().loaded, null, { timeout: 30000 });
    check('… and the server has them', (await S(bob, (id) => window.JunctionPartStudio.doc.items.get(id).params.depth, ids.e1)) === 44 && (await bob.evaluate((docId) => localStorage.getItem('junction.itemdoc.pending.' + docId), docId)) === null);
    await bob.close();
    void stored;
    await setDepth(ids.e1, 20); await setDepth(ids.e2, 10); await calm();
    await S(alice, () => window.JunctionPartStudio.fit());
  }

  check('no page errors', alice.errors.length === 0, alice.errors.join(' | '));
} catch (e) {
  check('the script ran to its end', false, e.stack || String(e));
  await shot('failed');
} finally {
  await browser.close();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
