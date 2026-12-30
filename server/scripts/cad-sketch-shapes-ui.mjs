// Browser test of the sketch's circles, slots and chamfers in the real app, with a real pointer and real keys:
//
//   bar        the Circle, Slot and Chamfer families on the toolbar, and in the tool search
//   circles    2-point circle (click and click, press and drag, on points, typed), circles that touch two or three
//              curves (the picks light up, the size follows the pointer or is typed, X shows the next one)
//   slots      centre to centre, overall, about a centre, through three points, round a line and an arc
//   chamfers   one distance, two distances, a distance and an angle; which side comes first; two sides picked;
//              corners selected before the tool is taken; a corner at an arc
//   people     somebody else deletes or moves what a half-drawn shape is tied to; a view that is read-only
//   looks      every tool half way and done in the dark theme, and in a narrow window
//
// Every tool is also taken back with Esc, step by step, and every shape is one undo step.
//
// Setup as scripts/cad-ui.mjs: a local server with KC_DEV_LOGIN=1 on a throwaway database, Playwright, psql.
//
//   E2E_PG_URL=postgres://… E2E_JWT_SECRET=dev E2E_BASE=http://127.0.0.1:8201 \
//     [SHOTS=/some/dir] [PARTS=circles,slots] node scripts/cad-sketch-shapes-ui.mjs
import fs from 'node:fs';
import { launch, newPartStudio, signedIn, user } from './cad-ux-lib.mjs';
import { sketchOn, tool as chromeTool, toolTitles } from './cad-chrome.mjs';

const SHOTS = process.env.SHOTS || '', PARTS = (process.env.PARTS || 'bar,circles,slots,chamfers,people,looks').split(',');
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ': ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`); ok ? pass++ : fail++; };
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps * Math.max(1, Math.abs(b));

const ME = 'sketch-shapes-ui', BOB = 'sketch-shapes-bob', EVE = 'sketch-shapes-eve';
const ids = { [ME]: user(ME, 995300), [BOB]: user(BOB, 995301), [EVE]: user(EVE, 995302) };
const browser = await launch();
const pages = [];
/** Somebody's page, and what a hand does on it.  Coordinates are the sketch's, in millimetres. */
async function person(login, o = {}) {
  const page = await signedIn(browser, ids[login], login, o); pages.push(page);
  const at = (x, y) => page.evaluate(([x, y]) => {
    const st = window.JunctionPartStudio, f = window.JunctionSketch.frame, r = st.viewport.canvas.getBoundingClientRect();
    const p = st.viewport.project(st.viewport.target.clone().set(f.origin[0] + x * f.x[0] + y * f.y[0], f.origin[1] + x * f.x[1] + y * f.y[1], f.origin[2] + x * f.x[2] + y * f.y[2]));
    return { x: r.left + p.x, y: r.top + p.y };
  }, [x, y]);
  const pause = (ms = 50) => page.waitForTimeout(ms);
  const move = async (x, y) => { const p = await at(x, y); await page.mouse.move(p.x, p.y, { steps: 5 }); await pause(); };
  const click = async (x, y, k = '') => { await move(x, y); if (k) await page.keyboard.down(k); await page.mouse.down(); await page.mouse.up(); if (k) await page.keyboard.up(k); await pause(); };
  const drag = async (x0, y0, x1, y1) => { await move(x0, y0); await page.mouse.down(); await move((x0 + x1) / 2, (y0 + y1) / 2); await move(x1, y1); await page.mouse.up(); await pause(120); };
  const key = async (...keys) => { for (const k of keys) { await page.keyboard.press(k); await pause(); } };
  const type = async (text) => { await page.keyboard.type(text); await pause(); };
  const tool = async (title) => { await chromeTool(page, title); await pause(80); };
  const state = () => page.evaluate(() => { const s = window.JunctionSketch.getState(); return { dof: s.dof, health: s.health, redundant: s.redundant.length, tool: s.tool, hint: s.hint, hover: s.hover, selection: s.selection }; });
  const data = () => page.evaluate(() => JSON.parse(JSON.stringify(window.JunctionSketch.getState().data)));
  /** the sketch as it is shown just now, with what a tool is about to do to it */
  const shown = () => page.evaluate(() => JSON.parse(JSON.stringify(window.JunctionSketch.shown)));
  /** the measures at the pointer */
  const hud = () => page.evaluate(() => { const e = document.querySelector('.cad-hud'); return e && e.style.display !== 'none' ? Array.from(e.children).map((c) => c.textContent).join(' | ') : ''; });
  const said = () => page.evaluate(() => Array.from(document.querySelectorAll('[role=status], [role=alert], .toast')).map((e) => e.textContent).filter(Boolean).join(' / '));
  /** Put the view on a part of the sketch. */
  const look = async (x0, y0, x1, y1) => {
    await page.evaluate(([x0, y0, x1, y1]) => {
      const st = window.JunctionPartStudio, f = window.JunctionSketch.frame, V = st.viewport.target.constructor, w = (x, y) => new V(f.origin[0] + x * f.x[0] + y * f.y[0], f.origin[1] + x * f.x[1] + y * f.y[1], f.origin[2] + x * f.x[2] + y * f.y[2]), lo = w(x0, y0), hi = w(x1, y1);
      st.viewport.fit({ isEmpty: () => false, getBoundingSphere: (s) => { s.center.copy(lo).add(hi).multiplyScalar(0.5); s.radius = lo.distanceTo(hi) / 2; return s; } });
    }, [x0, y0, x1, y1]);
    await pause(60); await page.waitForFunction(() => !window.JunctionPartStudio.viewport.anim); await pause(60);
  };
  /** Put the tool down and give the sketch this geometry, as a starting point. */
  const setup = async (entities = {}, constraints = {}, box = null) => {
    for (let i = 0; i < 6 && (await state()).tool !== 'select'; i++) await key('Escape');
    await page.evaluate(([entities, constraints]) => { const ed = window.JunctionSketch; ed.select([]); ed.edit((d) => { for (const o of [d.data.entities, d.data.constraints]) for (const k of Object.keys(o)) delete o[k]; Object.assign(d.data.entities, entities); Object.assign(d.data.constraints, constraints); }); }, [entities, constraints]);
    if (box) await look(...box);
    await pause(80);
  };
  const shot = async (name, clip) => { if (!SHOTS) return; await pause(150); await page.screenshot({ path: `${SHOTS}/${name}.png`, ...(clip ? { clip } : {}) }); };
  /** Do something that has to be one undo step: Ctrl+Z gives the sketch of before back, and Ctrl+Y the one after it.  Returns the latter. */
  const once = async (name, act) => {
    const was = text(await data()); await act(); const now = await data();
    await key('Control+z'); const back = text(await data()); await key('Control+y'); const again = text(await data());
    check(`${name}: one undo step`, text(now) !== was && back === was && again === text(now), { changed: text(now) !== was, back: back === was, again: again === text(now) });
    return now;
  };
  return { page, at, pause, move, click, drag, key, type, tool, state, data, shown, hud, said, look, setup, shot, once };
}
const text = (d) => JSON.stringify(d, (_, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

// ---------------------------------------------------------------- what a sketch holds, measured from its coordinates
const pt = (x, y) => ({ type: 'point', x, y }), line = (a, b, o = {}) => ({ type: 'line', a, b, ...o }), con = (type, refs, o = {}) => ({ type, refs: refs.map((entity) => ({ entity })), ...o });
const P = (d, id) => (id === '$origin' ? [0, 0] : [d.entities[id].x, d.entities[id].y]), dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const all = (d, type, thin) => Object.keys(d.entities).filter((id) => d.entities[id].type === type && (thin === undefined || !!d.entities[id].construction === thin));
const count = (d, type) => Object.values(d.constraints).filter((c) => c.type === type).length;
/** The dimensions, as "type value" or with what was typed; (ref) for one that only measures. */
const dims = (d) => Object.values(d.constraints).filter((c) => typeof c.value === 'number').map((c) => `${c.type} ${c.expr || Math.round(c.value * 1e4) / 1e4}${c.driving === false ? ' (ref)' : ''}`).sort().join(', ');
const off = (d, l, p) => { const [a, b] = [P(d, d.entities[l].a), P(d, d.entities[l].b)]; return Math.abs((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) / dist(a, b); };
const circle = (d, id = all(d, 'circle')[0]) => (id ? { c: P(d, d.entities[id].center), r: d.entities[id].r } : { c: [NaN, NaN], r: NaN });
const arcOf = (d, id) => { const e = d.entities[id], c = P(d, e.center), s = P(d, e.start), en = P(d, e.end); let turn = Math.atan2(en[1] - c[1], en[0] - c[0]) - Math.atan2(s[1] - c[1], s[0] - c[0]); if (turn <= 0) turn += 2 * Math.PI; return { c, r: dist(c, s), turn: (turn * 180) / Math.PI, s, en }; };
/** A straight slot: its width, the distance between the centres of its ends, and the length over all; null when the outline is none. */
function slotOf(d, ids = Object.keys(d.entities)) {
  const lines = all(d, 'line', false).filter((id) => ids.includes(id)), arcs = all(d, 'arc', false).filter((id) => ids.includes(id)).map((id) => arcOf(d, id)); if (lines.length !== 2 || arcs.length !== 2) return null;
  const [p, q] = arcs; if (!near(p.r, q.r, 1e-5) || !lines.every((l) => near(off(d, l, p.c), p.r, 1e-5) && near(off(d, l, q.c), q.r, 1e-5))) return null;
  return { width: 2 * p.r, length: dist(p.c, q.c), overall: dist(p.c, q.c) + 2 * p.r, angle: ((Math.atan2(q.c[1] - p.c[1], q.c[0] - p.c[0]) * 180) / Math.PI + 360) % 180 };
}
/** A slot along an arc: its width, the radius of its centre line and how far it goes round. */
function bentOf(d) {
  const arcs = all(d, 'arc', false).map((id) => arcOf(d, id)); if (arcs.length !== 4) return null;
  const sides = arcs.filter((a) => arcs.some((b) => b !== a && dist(a.c, b.c) < 1e-6)).sort((a, b) => a.r - b.r), ends = arcs.filter((a) => !sides.includes(a)); if (sides.length !== 2) return null;
  const w = sides[1].r - sides[0].r, r = (sides[0].r + sides[1].r) / 2; if (!ends.every((e) => near(2 * e.r, w, 1e-5) && near(dist(e.c, sides[0].c), r, 1e-5))) return null;
  return { width: w, radius: r, turn: sides[1].turn, centre: sides[0].c };
}
/** The straight cut across a corner that a chamfer added: how far back along each side, and its angle to the first of them. */
function cutOf(d, before, corner, first) {
  const id = all(d, 'line').find((l) => !(l in before.entities) && d.entities[l].a !== corner && d.entities[l].b !== corner && !(d.entities[l].a in before.entities) && !(d.entities[l].b in before.entities)); if (!id) return null;
  const p = P(d, corner), e = d.entities[first], on = new Set(e.type === 'line' ? [e.a, e.b] : [e.start, e.end]), k = d.entities[id], [q, r] = on.has(k.a) ? [k.a, k.b] : [k.b, k.a], a = P(d, q), b = P(d, r);
  const angle = (Math.acos(((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / (dist(p, a) * dist(a, b))) * 180) / Math.PI;
  return { first: dist(p, a), second: dist(p, b), angle };
}
const fine = async (me) => { const s = await me.state(); return s.health === 'ok' && s.redundant === 0; };

const L_SHAPE = { p: pt(6, 6), q: pt(66, 6), r: pt(6, 46), pq: line('p', 'q'), pr: line('p', 'r') };
const PLATE = { a: pt(5, 5), b: pt(65, 5), c: pt(65, 40), d: pt(5, 40), ab: line('a', 'b'), bc: line('b', 'c'), cd: line('c', 'd'), da: line('d', 'a') };
const SQUARE_UP = { h1: con('horizontal', ['ab']), v1: con('vertical', ['bc']), h2: con('horizontal', ['cd']), v2: con('vertical', ['da']) };

const me = await person(ME), { page } = me;
let pid = '', width = '';
try {
  pid = await newPartStudio(page, 'Circles, slots and chamfers');
  for (const [login, role] of [[BOB, 'editor'], [EVE, 'viewer']]) await page.evaluate(async ({ pid, login, role }) => (await fetch(`/api/projects/${pid}/invites`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login, role }) })).status, { pid, login, role });
  width = await page.evaluate(() => { const v = crypto.randomUUID(); window.JunctionPartStudio.commit([{ id: v, kind: 'ADDED', typeName: 'variable', item: { id: v, type: 'variable', name: 'width', expr: '24 mm', order: 'V' } }]); return v; });
  await sketchOn(page, 'top');
  await page.click('.cad-sketch-dialog [data-dialog-fold]');
  await me.pause(900);

  // ================================================================ the toolbar
  if (PARTS.includes('bar')) {
    const menus = await page.evaluate(() => { const out = {}; for (const t of window.JunctionPartStudio.tools().slice().sort((a, b) => a.order - b.order)) if (t.group === 'sketch' && t.menu) (out[t.menu] = out[t.menu] || []).push(t.title); return out; });
    check('Circle, Slot and Chamfer are families', JSON.stringify([menus.Circle, menus.Slot, menus.Chamfer]) === JSON.stringify([['Circle', '2-point circle', '3-point circle', '2-tangent circle', '3-tangent circle'], ['Slot', 'Overall slot', 'Centre arc slot', '3-point arc slot', 'Slot from curve'], ['Sketch chamfer', 'Two-distance chamfer', 'Distance and angle chamfer']]), [menus.Circle, menus.Slot, menus.Chamfer]);
    const titles = await toolTitles(page, 'sketch');
    check('the toolbar offers every one of them', [...menus.Circle, ...menus.Slot, ...menus.Chamfer].every((t) => titles.includes(t)), titles.join());
    await page.click('.cad-toolbar [data-menu="Slot"]'); await page.waitForSelector('.cad-tb-menu[data-menu-of="Slot"]'); await me.shot('01-slot-menu'); await me.key('Escape');
    for (const [words, id] of [['obround', 'sketch-slot'], ['kidney', 'sketch-slot-arc-center'], ['tangent circle', 'sketch-circle-tangent'], ['incircle', 'sketch-circle-tangent3'], ['bevel', 'sketch-chamfer'], ['uneven', 'sketch-chamfer-distances']]) {
      await page.click('.cad-toolbar [data-tool-search]'); await page.waitForFunction(() => document.activeElement && document.activeElement.matches('.cad-palette [data-palette-input]'));
      await page.keyboard.type(words); await me.pause(100); await page.keyboard.press('Enter'); await me.pause(100);
      check(`the tool search finds “${words}”`, (await me.state()).tool.startsWith(id), (await me.state()).tool);
      await me.key('Escape');
    }
  }

  // ================================================================ circles
  if (PARTS.includes('circles')) {
    // ---- on a diameter
    await me.setup({}, {}, [0, 0, 80, 50]);
    await me.tool('2-point circle');
    check('2-point circle asks for one end of a diameter', /one end of a diameter/.test((await me.state()).hint));
    let d = await me.once('2-point circle', async () => {
      await me.click(20, 20); await me.move(46, 20);
      check('it shows the diameter at the pointer, and says it can be typed', (await me.hud()) === 'Ø 26 mm' && /or type the diameter/.test((await me.state()).hint), await me.hud());
      await me.shot('02-circle-2point'); await me.click(50, 20);
    });
    check('two clicks make the circle between them, and leave no other points', all(d, 'circle').length === 1 && near(circle(d).r, 15) && dist(circle(d).c, [35, 20]) < 1e-6 && all(d, 'point').length === 1 && (await me.state()).dof === 3, { ...circle(d), points: all(d, 'point').length });
    await me.setup(); await me.tool('2-point circle'); await me.drag(20, 30, 40, 30); d = await me.data();
    check('press, drag and let go draws it in one stroke', near(circle(d).r, 10), circle(d));
    // typed: a number, a length with a unit, a formula with a variable
    for (const [typed, r, dim] of [['10', 5, 'diameter 10'], ['0.5 in', 6.35, 'diameter 0.5 in'], ['#width/2', 6, 'diameter #width/2'], ['(width - 4 mm) * 2', 20, 'diameter (width - 4 mm) * 2']]) {
      await me.setup(); await me.tool('2-point circle'); await me.click(20, 20); await me.move(50, 20); await me.type(typed);
      if (typed === '0.5 in') { check('what is typed stands at the pointer', (await me.hud()) === 'Ø 0.5 in', await me.hud()); await me.shot('03-circle-typed'); }
      await me.key('Enter'); d = await me.data();
      check(`typed ${typed} and Enter: a diameter dimension that keeps it`, near(circle(d).r, r) && dims(d) === dim && (await me.state()).dof === 2, [circle(d).r, dims(d)]);
    }
    // a formula follows its variable
    await me.setup(); await me.tool('2-point circle'); await me.click(20, 20); await me.move(50, 20); await me.type('#width/2'); await me.key('Enter');
    const set = (value) => page.evaluate(([id, value]) => window.JunctionPartStudio.commit([{ id, kind: 'MODIFIED', typeName: 'variable', props: [{ path: ['expr'], value }] }]), [width, value]);
    await set('30 mm'); await me.pause(400); check('a changed variable changes the circle that was typed with it', near(circle(await me.data()).r, 7.5), circle(await me.data())); await set('24 mm'); await me.pause(400);
    // between two points that are there: they stay the ends of its diameter
    await me.setup(); await me.tool('Point'); await me.click(20, 12); await me.click(50, 24); await me.tool('2-point circle'); await me.click(20, 12); await me.click(50, 24); await me.key('Escape'); d = await me.data();
    const [a, b] = all(d, 'point').filter((id) => id !== d.entities[all(d, 'circle')[0]].center);
    check('clicked on two points it is tied to both, and nothing is said twice', (await me.state()).dof === 4 && await fine(me) && count(d, 'symmetric') === 1, await me.state());
    const far = dist(P(d, a), [50, 24]) < 1e-6 ? a : b, other = far === a ? b : a;
    await me.drag(50, 24, 58, 40); d = await me.data();
    check('one of them dragged, the two are still the ends of its diameter', dist(P(d, far), [58, 40]) < 1 && near(circle(d).r, dist(P(d, a), P(d, b)) / 2, 1e-6) && dist(circle(d).c, [(P(d, a)[0] + P(d, b)[0]) / 2, (P(d, a)[1] + P(d, b)[1]) / 2]) < 1e-6 && dist(P(d, other), [20, 12]) < 5, [P(d, a), P(d, b), circle(d)]);
    // Esc, one step at a time
    await me.setup(); await me.tool('2-point circle'); await me.click(20, 20); await me.move(40, 20); await me.type('12');
    await me.key('Escape'); const e1 = [await me.hud(), (await me.state()).hint]; await me.key('Escape'); const e2 = [await me.hud(), (await me.state()).hint, (await me.state()).tool]; await me.key('Escape'); const e3 = (await me.state()).tool;
    check('Esc drops what is typed, then the first end, then the tool', e1[0] === 'Ø 20 mm' && /other end/.test(e1[1]) && e2[0] === '' && /one end/.test(e2[1]) && e2[2] === 'sketch-circle-2point' && e3 === 'select' && all(await me.data(), 'circle').length === 0, [e1, e2, e3]);
    await me.tool('2-point circle'); await me.click(30, 20); await me.click(30, 20);
    check('two clicks in one place: it says what is wrong and waits for another', /Both ends of the diameter are in the same place/.test(await me.said()) && /other end/.test((await me.state()).hint), await me.said());
    await me.type('0'); await me.key('Enter'); check('a diameter of nothing is refused', /above zero/.test(await me.said()), await me.said()); await me.key('Escape');
    await me.click(40, 20); await me.key('Escape'); await me.tool('Construction'); await me.tool('2-point circle'); await me.click(20, 34); await me.click(30, 34); d = await me.data();
    check('in construction mode the circle is construction', all(d, 'circle', true).length === 1 && all(d, 'circle', false).length === 1); await me.tool('Construction');

    // ---- tangent to two curves
    await me.setup(L_SHAPE, {}, [0, 0, 80, 50]); await me.tool('2-tangent circle');
    await me.move(40, 6); const h1 = await me.state(); await me.shot('04-tangent-pick'); await me.move(50, 30); const h2 = await me.state();
    check('2-tangent circle: the curve under the pointer lights up', h1.hover === 'pq' && h2.hover === null && /near where it should touch/.test(h1.hint), [h1.hover, h2.hover, h1.hint]);
    d = await me.once('2-tangent circle', async () => {
      await me.click(30, 6); const s = await me.state(); check('and stays lit once it is picked', s.selection.join() === 'pq' && /second/.test(s.hint), s);
      await me.click(6, 26); await me.move(31, 31); await me.shot('05-tangent-2'); check('its size follows the pointer and is shown', /^R \d+ mm$/.test(await me.hud()), await me.hud());
      await me.click(31, 31);
    });
    let k = circle(d); check('it touches both lines, held by two tangent constraints', near(off(d, 'pq', k.c), k.r) && near(off(d, 'pr', k.c), k.r) && count(d, 'tangent') === 2 && dims(d) === '' && near(k.r, Math.round(k.r)) && await fine(me), [k, dims(d)]);
    await me.setup(L_SHAPE); await me.tool('2-tangent circle'); await me.click(30, 6); await me.click(6, 26); await me.move(30, 30); await me.type('0.25in'); await me.key('Enter'); d = await me.data(); k = circle(d);
    check('with the radius typed it is that size, and a dimension', near(k.r, 6.35) && dist(k.c, [12.35, 12.35]) < 1e-5 && dims(d) === 'radius 0.25in' && await fine(me), [k, dims(d)]);
    // on the other side of the lines, and through a point
    await me.setup({ ...L_SHAPE, z: pt(40, 30) }); await me.tool('2-tangent circle'); await me.click(30, 6); await me.click(6, 26); await me.click(40, 30); d = await me.data(); k = circle(d);
    check('clicked on a point it passes through it, and stays on it', near(dist(k.c, [40, 30]), k.r) && near(off(d, 'pq', k.c), k.r) && near(off(d, 'pr', k.c), k.r) && (await me.state()).dof === 8 && await fine(me), [k, await me.state()]);
    await me.setup(L_SHAPE); await me.tool('2-tangent circle'); await me.click(30, 6); await me.click(6, 26); await me.key('Backspace'); const back = await me.state(); await me.key('Escape'); const none = await me.state(); await me.key('Escape');
    check('Backspace takes the last pick back, Esc all of them, and Esc again the tool', back.selection.join() === 'pq' && /second/.test(back.hint) && none.selection.length === 0 && none.tool === 'sketch-circle-tangent2' && (await me.state()).tool === 'select' && Object.keys((await me.data()).entities).length === 5, [back, none]);
    await me.tool('2-tangent circle'); await me.click(30, 6); await me.click(45, 6); check('the same line twice is refused in words', /picked already/.test(await me.said()) && (await me.state()).selection.join() === 'pq', await me.said());
    await me.setup({ ...L_SHAPE, s: pt(6, 30), t: pt(66, 30), st: line('s', 't') }); await me.tool('2-tangent circle'); await me.click(30, 6); await me.click(40, 30); await me.move(50, 20);
    check('between parallel lines there is no size to set, which the hint says', /parallel, so they set the size/.test((await me.state()).hint) && (await me.hud()) === '', [await me.state(), await me.hud()]); await me.shot('06-tangent-parallel');
    await me.click(50, 20); d = await me.data(); k = circle(d); check('… and a click puts the circle between them', near(k.r, 12) && dims(d) === '' && await fine(me), k);
    // a line and a circle, with the only radius that fits between them: the dimension would say it twice
    await me.setup({ u: pt(5, 5), v: pt(75, 5), uv: line('u', 'v'), o: pt(40, 35), k: { type: 'circle', center: 'o', r: 10 } }, { r: con('radius', ['k'], { value: 10 }), fu: con('fix', ['u']), fv: con('fix', ['v']), fo: con('fix', ['o']) }); await me.tool('2-tangent circle'); await me.click(40, 5); await me.click(40, 25); await me.move(48, 15); await me.type('10'); await me.key('Enter'); d = await me.data();
    check('a typed radius that just fits is kept as a reference dimension, not said twice', near(circle(d, all(d, 'circle').find((id) => id !== 'k')).r, 10) && dims(d) === 'radius 10, radius 10 (ref)' && await fine(me), [dims(d), await me.state()]);

    // ---- tangent to three
    const TRI = { p: pt(8, 6), q: pt(68, 6), r: pt(8, 51), pq: line('p', 'q'), qr: line('q', 'r'), rp: line('r', 'p') };
    await me.setup(TRI, {}, [-20, -20, 100, 60]); await me.tool('3-tangent circle');
    d = await me.once('3-tangent circle', async () => { await me.click(23, 6); await me.click(8, 21); await me.move(32, 33); await me.shot('07-tangent-3'); check('3-tangent circle: the circle shows on the third curve, before the click', (await me.state()).hover === 'qr' && /X shows the next/.test((await me.state()).hint), await me.state()); await me.click(32, 33); });
    k = circle(d); check('picked on its sides, a triangle has its inscribed circle', near(k.r, 15, 1e-5) && dist(k.c, [23, 21]) < 1e-4 && count(d, 'tangent') === 3 && dims(d) === '' && await fine(me), k);
    await me.setup(TRI); await me.tool('3-tangent circle'); await me.click(23, 6); await me.click(8, 21); await me.move(32, 33); await me.key('x'); await me.shot('08-tangent-3-next'); await me.click(32, 33); d = await me.data(); const k2 = circle(d);
    check('X shows another of the circles that touch all three, and the click takes that one', !near(k2.r, 15, 1e-3) && ['pq', 'qr', 'rp'].every((l) => near(off(d, l, k2.c), k2.r, 1e-5)) && await fine(me), k2);
    const COINS = { o1: pt(20, 15), o2: pt(56, 15), o3: pt(38, 46), k1: { type: 'circle', center: 'o1', r: 10 }, k2: { type: 'circle', center: 'o2', r: 10 }, k3: { type: 'circle', center: 'o3', r: 10 } };
    await me.setup(COINS); await me.tool('3-tangent circle'); await me.click(28.7, 20); await me.click(47.3, 20); await me.click(38, 36); d = await me.data(); k = circle(d, all(d, 'circle').find((id) => !(id in COINS)));
    check('between three circles it touches each from outside', ['o1', 'o2', 'o3'].every((o) => near(dist(k.c, P(d, o)), k.r + 10, 1e-5)) && await fine(me), k); await me.key('Escape'); await me.shot('09-tangent-circles');
    await me.setup({ ...TRI, s: pt(8, 60), t: pt(68, 60), st: line('s', 't'), u: pt(8, -8), v: pt(68, -8), uv: line('u', 'v') }); await me.tool('3-tangent circle'); await me.click(40, 6); await me.click(40, 60); await me.move(40, -8);
    check('where no circle can touch all three it says so', /No circle touches all three/.test((await me.state()).hint), (await me.state()).hint); await me.click(40, -8); check('… and a click there is refused', /No circle touches all three/.test(await me.said()) && all(await me.data(), 'circle').length === 0, await me.said());
  }

  // ================================================================ slots
  if (PARTS.includes('slots')) {
    await me.setup({}, {}, [0, 0, 80, 50]); await me.tool('Slot');
    let d = await me.once('Slot', async () => { await me.click(15, 15); await me.move(45, 32); await me.shot('10-slot-length'); check('Slot shows its length and its direction', /^L \d+(\.\d+)? mm \| ∠ \d+(\.\d+)?°$/.test(await me.hud()), await me.hud()); await me.click(55, 15); await me.move(40, 21.3); await me.shot('11-slot-width'); await me.click(40, 21.3); }), s = slotOf(d);
    check('three clicks: centre to centre, level, and a round width', !!s && near(s.length, 40) && near(s.width, Math.round(s.width)) && near(s.angle % 180, 0) && count(d, 'horizontal') === 1 && dims(d) === '' && await fine(me), s);
    await me.setup(); await me.tool('Slot'); await me.click(15, 12); await me.move(45, 30); await me.type('#width'); await me.key('Tab'); await me.type('30'); check('Tab goes from the length to the angle, and the length stays typed', /^L \d+ mm \| ∠ 30$/.test(await me.hud()), await me.hud()); await me.key('Enter'); await me.move(30, 32); await me.type('6'); await me.key('Enter'); d = await me.data(); s = slotOf(d);
    check('typed length, angle and width are all dimensions', !!s && near(s.width, 6) && near(s.angle, 30, 1e-5) && near(s.length, 24, 1e-5) && dims(d) === 'angle 30, distance #width, distance 6' && (await me.state()).dof === 2 && await fine(me), [s, dims(d)]);
    await me.setup(); await me.tool('Overall slot'); d = await me.once('Overall slot', async () => { await me.click(15, 20); await me.move(50, 20); await me.type('45'); await me.key('Enter'); await me.move(35, 26); await me.shot('12-slot-overall'); await me.type('10'); await me.key('Enter'); }); s = slotOf(d);
    check('Overall slot: the length typed is from tip to tip', !!s && near(s.overall, 45) && near(s.width, 10) && dims(d) === 'distance 10, distance 45' && await fine(me), [s, dims(d)]);
    await me.setup(); await me.tool('Overall slot'); await me.click(15, 20); await me.click(35, 20); await me.click(25, 38); check('wider than it is long: refused with its length', /longer than it is wide: this one is 20 mm long/.test(await me.said()) && all(await me.data(), 'line').length === 0, await me.said());
    await me.key('Escape'); const again = await me.state(); check('Esc drops both ends', /one end of the slot/i.test(again.hint) && again.tool === 'sketch-slot-overall', again); await me.key('Escape');

    await me.setup({}, {}, [-10, -10, 80, 50]); await me.tool('Centre arc slot'); d = await me.once('Centre arc slot', async () => {
      await me.click(20, 5); await me.move(50, 5); check('Centre arc slot shows its radius', /^R 30 mm$/.test(await me.hud()), await me.hud()); await me.click(50, 5); await me.move(45, 25); await me.move(25, 40); await me.shot('13-arc-slot-end'); check('… then its angle', /^∠ \d+(\.\d+)?°$/.test(await me.hud()), await me.hud());
      await me.type('75'); await me.key('Enter'); await me.move(50, 26); await me.shot('14-arc-slot-width'); await me.type('8'); await me.key('Enter');
    }); let r = bentOf(d);
    check('it goes round the centre by the angle typed, as wide as typed', !!r && near(r.radius, 30) && near(r.turn, 75, 1e-5) && near(r.width, 8) && dims(d) === 'angle 75, distance 8' && await fine(me), [r, dims(d)]);
    // the far way round: past half a turn, the way the pointer went
    await me.setup(); await me.tool('Centre arc slot'); await me.click(30, 20); await me.click(46, 20); for (const t of [40, 90, 140, 190, 230]) await me.move(30 + 16 * Math.cos((t * Math.PI) / 180), 20 + 16 * Math.sin((t * Math.PI) / 180)); await me.click(30 + 16 * Math.cos((230 * Math.PI) / 180), 20 + 16 * Math.sin((230 * Math.PI) / 180)); await me.move(30, 39); await me.shot('15-arc-slot-long'); await me.click(30, 39); d = await me.data(); r = bentOf(d);
    check('past half a turn it goes the way the pointer went', !!r && r.turn > 225 && r.turn < 235 && near(r.turn, Math.round(r.turn), 1e-4) && await fine(me), r);
    await me.setup(); await me.tool('3-point arc slot'); d = await me.once('3-point arc slot', async () => { await me.click(10, 10); await me.click(60, 10); await me.move(35, 28); await me.shot('16-arc-slot-3point'); check('3-point arc slot shows the radius its third click gives', /^R \d+(\.\d+)? mm$/.test(await me.hud()), await me.hud()); await me.type('32'); await me.key('Enter'); await me.move(35, 27); await me.type('(width/4)'); await me.key('Enter'); }); r = bentOf(d);
    check('ends, radius and width as given, on the pointer\'s side', !!r && near(r.radius, 32) && r.centre[1] < 10 && dims(d) === 'distance (width/4), radius 32' && await fine(me), [r, dims(d)]);
    await me.setup(); await me.tool('3-point arc slot'); await me.click(10, 10); await me.click(60, 10); await me.move(35, 20); await me.type('12'); await me.key('Enter'); check('a radius that cannot reach both ends is refused with what it needs', /50 mm apart, so the radius has to be at least 25 mm/.test(await me.said()), await me.said());
    await me.key('Escape'); await me.click(35, 10); check('three places in one line: it says to use the Slot tool', /in one line/.test(await me.said()), await me.said());

    // round what is there, with the width typed before
    await me.setup({ p: pt(10, 8), q: pt(50, 8), l: line('p', 'q'), o: pt(30, 20), s: pt(50, 20), e: pt(30, 40), k: { type: 'arc', center: 'o', start: 's', end: 'e' } }); await me.tool('Slot from curve'); await me.type('#width/4'); await me.key('Enter'); await me.move(30, 8); await me.shot('17-slot-from-curve'); await me.click(30, 8); await me.click(44.14, 34.14); d = await me.data();
    check('Slot from curve: round a line and round an arc, each held by its width as typed', all(d, 'line', false).length === 2 && all(d, 'arc', false).length === 6 && dims(d) === 'distance #width/4, distance #width/4' && d.entities.l.construction && d.entities.k.construction && await fine(me), [dims(d), await me.state()]); await me.shot('18-slots-round');
    // pulled about, a slot stays a slot
    await me.setup(); await me.tool('Slot'); await me.click(20, 14); await me.click(50, 21); await me.move(33, 27); await me.type('10'); await me.key('Enter'); await me.key('Escape'); await me.drag(50, 21, 52, 38); d = await me.data(); s = slotOf(d);
    check('an end dragged with the pointer turns and stretches the slot, and its width stays', !!s && near(s.width, 10, 1e-5) && s.angle > 25 && s.length > 34, s); await me.shot('19-slot-dragged');
  }

  // ================================================================ chamfers
  if (PARTS.includes('chamfers')) {
    const box = [-5, -5, 75, 50];
    await me.setup(PLATE, SQUARE_UP, box); let was = await me.data();
    await me.tool('Sketch chamfer'); await me.move(63, 40);
    let seen = await me.shown(), s = await me.state();
    check('Sketch chamfer shows the corner as it will be cut, with its number', (await me.hud()) === 'D 2 mm' && all(seen, 'line').length === 5 && text(await me.data()) === text(was) && /Click a corner to cut it straight/.test(s.hint), [await me.hud(), all(seen, 'line').length, s.hint]);
    await me.type('5'); const cut5 = cutOf(await me.shown(), was, 'c', 'bc'); await me.shot('20-chamfer-typing'); check('… and what is typed stands at the pointer', (await me.hud()) === 'D 5', [await me.hud(), cut5]);
    let d = await me.once('Sketch chamfer', () => me.click(63, 40)), c = cutOf(d, was, 'c', 'bc');
    check('a click takes the number and cuts the corner', !!c && near(c.first, 5) && near(c.second, 5) && dims(d) === 'distance 5, distance 5' && (await me.state()).dof === 4 && await fine(me), [c, dims(d)]);
    await me.type('0.25 in'); await me.key('Enter'); await me.click(5.4, 5.4); await me.click(5.4, 39.6); d = await me.data();
    check('a length with a unit, for the corners that follow', dims(d) === 'distance 0.25 in, distance 0.25 in, distance 0.25 in, distance 0.25 in, distance 5, distance 5' && await fine(me), dims(d)); await me.shot('21-chamfers');
    await me.type('50'); await me.key('Enter'); await me.move(64, 5.5); s = await me.state(); check('too large for the corner: the hint says so and the corner stays as it is', /too large for this corner/.test(s.hint) && all(await me.shown(), 'line').length === all(d, 'line').length, s.hint); await me.shot('22-chamfer-too-large');
    await me.click(64.5, 5.5); check('… and a click cuts nothing', /too large/.test(await me.said()) && text(await me.data()) === text(d), await me.said());
    await me.type('3'); await me.key('Enter'); await me.type('7'); await me.key('Escape'); const e1 = await me.state(), h1 = await me.hud(); await me.key('Escape'); check('Esc drops what is typed, then the tool', e1.tool === 'sketch-chamfer' && h1 === 'D 3 mm' && (await me.state()).tool === 'select', [e1.tool, h1]);

    // two distances: the side pointed at has the first
    await me.setup(PLATE, SQUARE_UP); was = await me.data(); await me.tool('Two-distance chamfer'); await me.move(61, 40); let h = await me.hud(), over = cutOf(await me.shown(), was, 'c', 'cd'); await me.shot('23-chamfer-two');
    check('Two-distance chamfer: the first number goes along the side pointed at', h === 'D1 4 mm | D2 2 mm' && !!over && near(over.first, 4) && near(over.second, 2), [h, over]);
    await me.move(65, 36); over = cutOf(await me.shown(), was, 'c', 'bc'); check('… and over to the other side when that one is pointed at', !!over && near(over.first, 4) && near(over.second, 2), over);
    await me.key('x'); over = cutOf(await me.shown(), was, 'c', 'bc'); check('X swaps the sides', !!over && near(over.first, 2) && near(over.second, 4), over); await me.shot('24-chamfer-swapped');
    await me.key('x'); await me.type('8'); await me.key('Tab'); await me.type('#width/8'); check('Tab goes to the second number', (await me.hud()) === 'D1 8 mm | D2 #width/8', await me.hud()); await me.shot('25-chamfer-two-typing');
    d = await me.once('Two-distance chamfer', () => me.click(65, 36)); c = cutOf(d, was, 'c', 'bc'); check('both numbers are dimensions, each on its side', !!c && near(c.first, 8) && /^distance #width\/8, distance 8$/.test(dims(d)) && await fine(me), [c, dims(d)]);
    // a corner named by its two sides, far from it: the first one clicked has the first number
    await me.click(30, 5); s = await me.state(); check('a side clicked far from its corners waits for the other one', s.selection.join() === 'ab' && /other side of that corner/.test(s.hint), s); await me.key('Escape'); check('Esc lets go of it, and keeps the tool', (await me.state()).selection.length === 0 && (await me.state()).tool === 'sketch-chamfer-distances');
    await me.click(30, 5); await me.key('Delete'); const kept = (await me.state()).selection.join(); await me.key('Backspace'); check('Delete does not delete the side that was clicked, and Backspace lets go of it', kept === 'ab' && (await me.state()).selection.length === 0 && 'ab' in (await me.data()).entities, kept);
    const two = await me.data(); await me.click(30, 5); await me.click(5, 25); d = await me.data(); c = cutOf(d, two, 'a', 'ab'); check('… and with both the corner between them is cut', !!c && near(c.first, 8) && !near(c.second, 8) && (await me.state()).selection.length === 0 && await fine(me), c);

    // a distance and an angle
    await me.setup(PLATE, SQUARE_UP); was = await me.data(); await me.tool('Distance and angle chamfer'); await me.move(60, 40); h = await me.hud(); check('Distance and angle chamfer shows both', h === 'D 3 mm | ∠ 30°', h); await me.type('6'); await me.key('Tab'); await me.type('40'); await me.shot('26-chamfer-angle');
    d = await me.once('Distance and angle chamfer', () => me.click(60, 40)); c = cutOf(d, was, 'c', 'cd'); check('it is held by a distance and an angle', !!c && near(c.first, 6) && near(c.angle, 40) && dims(d) === 'angle 40, distance 6' && await fine(me), [c, dims(d)]); await me.shot('27-chamfer-angle-made');
    await me.key('Tab'); await me.type('200'); await me.key('Enter'); check('an angle of 200 is refused', /between 0 and 180/.test(await me.said()), await me.said());

    // corners, or the two sides of one, selected before the tool is taken
    await me.setup(PLATE, SQUARE_UP); was = await me.data(); await me.click(65, 40); await me.click(5, 5, 'Shift'); check('(two corners are selected)', (await me.state()).selection.join() === 'c,a', (await me.state()).selection);
    d = await me.once('Sketch chamfer on two selected corners', async () => { await me.tool('Sketch chamfer'); }); check('both are cut at once', !!cutOf(d, was, 'c', 'bc') && all(d, 'line').length === 6 && await fine(me), all(d, 'line').length);
    await me.setup(PLATE, SQUARE_UP); was = await me.data(); await me.click(35, 40); await me.click(65, 20, 'Shift'); await me.tool('Two-distance chamfer'); d = await me.data(); c = cutOf(d, was, 'c', 'cd'); check('two selected lines have their corner cut, the first of them first', !!c && near(c.first, 8) && !near(c.second, 8), c);

    // a corner of a line and an arc: the angle is measured from the line, whichever side is pointed at
    await me.setup({ o: pt(35, 5), a: pt(65, 5), b: pt(5, 5), ab: line('b', 'a'), k: { type: 'arc', center: 'o', start: 'a', end: 'b' } }); was = await me.data(); await me.tool('Distance and angle chamfer'); await me.move(64.4, 11); await me.shot('28-chamfer-arc'); await me.click(64.4, 11); d = await me.data(); c = cutOf(d, was, 'a', 'ab'); check('a corner at an arc is cut too, the angle from its straight side', !!c && near(c.first, 6) && near(c.angle, 40) && await fine(me), [c, await me.state()]);
    // a corner that a tangent arc makes is none
    await me.setup({ o: pt(35, 25), s: pt(35, 5), e: pt(55, 25), p: pt(5, 5), l: line('p', 's'), k: { type: 'arc', center: 'o', start: 's', end: 'e' } }); await me.tool('Sketch chamfer'); await me.click(35, 5); check('where a line runs on smoothly into an arc there is no corner to cut', /no corner to cut/.test(await me.said()) && all(await me.data(), 'line').length === 1, await me.said()); await me.key('Escape');
    // the fillet's radius is typed the same way
    await me.setup(PLATE, SQUARE_UP); await me.tool('Sketch fillet'); await me.type('#width/4'); await me.key('Enter'); await me.click(65, 40); d = await me.data(); check('a fillet keeps a typed formula too', dims(d) === 'radius #width/4' && await fine(me), dims(d)); await me.key('Escape');
  }

  // ================================================================ other people
  if (PARTS.includes('people')) {
    await me.setup(L_SHAPE, {}, [0, 0, 80, 50]);
    const bob = await person(BOB); await bob.page.goto(page.url()); await bob.page.waitForFunction(() => window.JunctionPartStudio && window.JunctionPartStudio.getState().loaded, null, { timeout: 30000 });
    await bob.page.dblclick('[data-feature-row][data-feature-type=sketch]'); await bob.page.waitForFunction(() => window.JunctionSketch && window.JunctionSketch.getState().ready, null, { timeout: 30000 }); await bob.pause(700); await bob.look(0, 0, 80, 50);
    const both = async (fn, arg) => { for (const p of [page, bob.page]) await p.waitForFunction(fn, arg, { timeout: 15000 }); };
    // Bob deletes a line that was picked for a tangent circle
    await me.tool('2-tangent circle'); await me.click(30, 6); await me.click(6, 26); await me.move(30, 30);
    await bob.click(50, 6); await bob.key('Delete'); await both(() => !('pq' in window.JunctionSketch.getState().data.entities)); await me.move(31, 30); let s = await me.state();
    check('a picked line that somebody else deletes has to be picked again', /first line, circle or arc/.test(s.hint) && s.selection.length === 0 && s.tool === 'sketch-circle-tangent2', s); await me.key('Escape');
    // Bob moves the point a half-drawn circle starts on
    await me.setup({ p: pt(20, 15), q: pt(60, 15) }); await both(() => Object.keys(window.JunctionSketch.getState().data.entities).length === 2); await me.tool('2-point circle'); await me.click(20, 15); await me.move(50, 30);
    await bob.drag(20, 15, 24, 27); await page.waitForFunction(() => window.JunctionSketch.getState().data.entities.p.y > 20, null, { timeout: 15000 }); await me.move(50, 31); await me.shot('30-moved-meanwhile'); await me.click(60, 15); let d = await me.data(), k = circle(d);
    check('a point that somebody else moves takes the half-drawn circle along', near(dist(k.c, P(d, 'p')), k.r, 1e-5) && near(dist(k.c, P(d, 'q')), k.r, 1e-5) && dist(k.c, [(P(d, 'p')[0] + P(d, 'q')[0]) / 2, (P(d, 'p')[1] + P(d, 'q')[1]) / 2]) < 1e-5 && await fine(me), [P(d, 'p'), P(d, 'q'), k]);
    await both((n) => Object.values(window.JunctionSketch.getState().data.entities).filter((e) => e.type === 'circle').length === n, 1); check('the other person sees it at once', near(circle(await bob.data()).r, k.r)); await me.key('Escape');
    // Bob deletes the point a slot starts on: the slot starts where it was clicked
    await me.setup({ p: pt(20, 15), q: pt(60, 15) }); await both(() => Object.keys(window.JunctionSketch.getState().data.entities).length === 2); await me.tool('Slot'); await me.click(20, 15); await me.click(60, 15); await me.move(40, 20); await bob.click(20, 15); await bob.key('Delete'); await page.waitForFunction(() => !('p' in window.JunctionSketch.getState().data.entities), null, { timeout: 15000 }); await me.click(40, 20); d = await me.data(); const sl = slotOf(d);
    check('a point that is gone leaves the slot where it was clicked', !!sl && near(sl.length, 40, 1e-5) && await fine(me), [sl, await me.state()]); await me.key('Escape');
    // Bob cuts the corner that is under the pointer
    await me.setup(PLATE, SQUARE_UP); await both(() => 'cd' in window.JunctionSketch.getState().data.entities); await me.tool('Two-distance chamfer'); await me.move(62, 40); await bob.tool('Sketch chamfer'); await bob.click(64, 40); await page.waitForFunction(() => Object.values(window.JunctionSketch.getState().data.entities).filter((e) => e.type === 'line').length === 5, null, { timeout: 15000 });
    await me.click(64.8, 39.8); check('a corner that somebody else has cut is no longer one', all(await me.data(), 'line').length === 5 && (await me.state()).tool === 'sketch-chamfer-distances' && await fine(me), all(await me.data(), 'line').length); await me.key('Escape');
    // an undo while a shape is half drawn
    await me.setup(); await me.tool('Point'); await me.click(20, 20); await me.tool('2-point circle'); await me.click(20, 20); await me.key('Control+z'); await me.move(50, 20); await me.click(50, 20); d = await me.data();
    check('undo while a circle is half drawn takes back the point it starts on, and the circle goes on without it', all(d, 'circle').length === 1 && all(d, 'point').length === 1 && near(circle(d).r, 15), d); await me.key('Escape');

    // somebody who may only look: no sketch tools, and the keys and the palette do nothing
    const eve = await person(EVE); await eve.page.goto(page.url()); await eve.page.waitForFunction(() => window.JunctionPartStudio && window.JunctionPartStudio.getState().loaded, null, { timeout: 30000 }); await eve.pause(600);
    const before = text(await me.data()); await eve.page.dblclick('[data-feature-row][data-feature-type=sketch]').catch(() => null); await eve.pause(900);
    const inside = await eve.page.evaluate(() => !!window.JunctionSketch), offered = (await toolTitles(eve.page, 'sketch').catch(() => [])).filter((t) => /circle|slot|chamfer/i.test(t));
    check('with view-only access the toolbar offers none of these tools', offered.length === 0, offered);
    if (inside) { await eve.page.evaluate(() => { const st = window.JunctionPartStudio; for (const t of st.tools()) if (/^sketch-(circle|slot|chamfer)/.test(t.id)) { t.run(st); window.JunctionSketch.useSelect(); } }); }
    await eve.shot('31-view-only'); check('… and the sketch is as it was', text(await me.data()) === before && eve.page.errors.length === 0, eve.page.errors.join());
    await bob.page.context().close(); await eve.page.context().close();
  }

  // ================================================================ how they look: dark, and in a narrow window
  if (PARTS.includes('looks')) {
    for (const [name, o] of [['dark', { dark: true }], ['narrow', { width: 900, height: 620 }]]) {
      const p = await person(ME, o); await p.page.goto(page.url()); await p.page.waitForFunction(() => window.JunctionPartStudio && window.JunctionPartStudio.getState().loaded, null, { timeout: 30000 });
      await p.page.dblclick('[data-feature-row][data-feature-type=sketch]'); await p.page.waitForFunction(() => window.JunctionSketch && window.JunctionSketch.getState().ready, null, { timeout: 30000 }); await p.pause(700);
      const fold = p.page.locator('.cad-sketch-dialog [data-dialog-fold]'); if (await fold.count()) await fold.click();
      const titles = await toolTitles(p.page, 'sketch'); check(`${name}: every tool is there`, ['2-tangent circle', 'Overall slot', 'Two-distance chamfer'].every((t) => titles.includes(t)));
      await p.setup({ ...L_SHAPE, o: pt(56, 34), k: { type: 'circle', center: 'o', r: 8 } }, {}, [0, 0, 80, 50]); await p.tool('2-tangent circle'); await p.click(30, 6); await p.move(48.2, 32.3); await p.shot(`40-${name}-tangent-pick`); await p.click(48.2, 32.3); await p.move(30, 34); await p.shot(`41-${name}-tangent`); await p.click(30, 34); await p.key('Escape');
      await p.setup(); await p.tool('Overall slot'); await p.click(12, 12); await p.click(60, 12); await p.move(40, 18); await p.shot(`42-${name}-slot`); await p.type('10'); await p.key('Enter'); await p.tool('Centre arc slot'); await p.click(35, 22); await p.click(60, 22); await p.move(50, 42); await p.type('100'); await p.key('Enter'); await p.move(52, 44); await p.shot(`43-${name}-arc-slot`); await p.type('6'); await p.key('Enter'); await p.key('Escape'); await p.shot(`44-${name}-slots`);
      await p.setup(PLATE, SQUARE_UP); await p.tool('Distance and angle chamfer'); await p.move(60, 40); await p.shot(`45-${name}-chamfer`); await p.click(60, 40); await p.tool('Two-distance chamfer'); await p.move(5, 11); await p.type('9'); await p.key('Tab'); await p.shot(`46-${name}-chamfer-two`); await p.click(5, 11); await p.move(66, 1);
      // the panel at the pointer never leaves the view
      const inView = []; for (const [x, y] of [[65, 5], [64, 5]]) { await p.move(x, y); inView.push(await p.page.evaluate(() => { const e = document.querySelector('.cad-hud'), h = window.JunctionPartStudio.viewport.host.getBoundingClientRect(), r = e.getBoundingClientRect(); return e.style.display === 'none' || (r.left >= h.left && r.right <= h.right && r.top >= h.top && r.bottom <= h.bottom); })); }
      await p.shot(`47-${name}-chamfers`); check(`${name}: the numbers at the pointer stay inside the view`, inView.every(Boolean)); await p.key('Escape');
      const st = await p.state(); check(`${name}: the sketch is healthy`, st.health === 'ok' && st.redundant === 0, st);
      if (name === 'narrow') { await p.page.context().close(); }
    }
  }
} catch (e) { check('the script ran to the end', false, e.stack || String(e)); await me.shot('zz-failure').catch(() => null); }

const errors = pages.flatMap((p) => p.errors); check('no page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
await browser.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
