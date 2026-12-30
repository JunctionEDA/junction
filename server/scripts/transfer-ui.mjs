// Browser test of "Copy or move to another project" (web/platform/doctabs/TransferDialog.tsx), driven as a person
// would drive it, on the Home tab and on the tab bar:
//
//   copy        an assembly brings its parts: the list says so before anything happens; into a folder of a project
//               found by typing; Open in the note shows the copy, built from the copied parts
//   move        what something else here still uses is said first and has to be meant; into a new project; the tab
//               leaves this project and the document keeps its address
//   a PCB, a folder, a file          each from its own row
//   a viewer    may copy into a project of their own, and is not offered Move
//   refused     the server's words are shown, and no empty project is left behind
//
// A server with KC_DEV_LOGIN=1 on a throwaway database, Playwright, psql:
//   E2E_PG_URL=postgres://… E2E_JWT_SECRET=testsecret [E2E_BASE=http://127.0.0.1:8099] [SHOTS=/some/dir] [LOCAL_DIST=static/dist] node scripts/transfer-ui.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { setCad } from './cad-setting.mjs';
import { pickOption } from './kselect-pick.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL, SHOTS = process.env.SHOTS || '';
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 700) : ''}`); ok ? pass++ : fail++; return ok; };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(sub, login) {
  const now = Math.floor(Date.now() / 1000), head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64({ sub, login, iat: now, exp: now + 3600 });
  return `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`;
}
const sql = (text) => execFileSync('psql', [PG_URL, '-qAtc', text], { encoding: 'utf8' }).trim();
const user = (login, githubId) => Number(sql(`INSERT INTO users (github_id, login, name) VALUES (${githubId}, '${login}', '${login}') ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`));
const ada = user('move-ada', 9671), bob = user('move-bob', 9672);
sql(`DELETE FROM projects WHERE owner_id IN (${ada}, ${bob})`);
const token = { ada: jwt(ada, 'move-ada'), bob: jwt(bob, 'move-bob') };
for (const t of Object.values(token)) await setCad(BASE, t);
const api = async (who, path, body, method = 'POST') => {
  const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token[who]}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch { /* not JSON */ }
  if (!r.ok) throw new Error(`${path}: ${r.status} ${text}`);
  return j;
};
const project = async (who, name, isPrivate = true) => (await api(who, '/api/projects/blank', { name, private: isPrivate, template: 'empty' })).projectId;
const add = async (who, p, path, content) => {
  const d = await api(who, `/api/projects/${p}/docs`, { path });
  const up = await fetch(`${BASE}/api/docs/${d.docId}/snapshots?seq=0`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', authorization: `Bearer ${token[who]}` }, body: content });
  if (!up.ok) throw new Error(`${path}: ${up.status}`);
  return d.docId;
};
const paths = (p) => sql(`SELECT path FROM documents WHERE project_id = '${p}' AND path NOT LIKE '.trash.collab/%' AND doc_type <> 'project_shell' ORDER BY path`).split('\n').filter(Boolean);
const projectOf = (doc) => sql(`SELECT project_id FROM documents WHERE id = '${doc}'`);

// ---- the designs: a case of two plates, a spare part, a PCB, a folder with a model file in it
const poly = (pts) => { const e = {}; pts.forEach(([x, y], i) => { e['p' + i] = { type: 'point', x, y }; }); pts.forEach((_, i) => { e['l' + i] = { type: 'line', a: 'p' + i, b: 'p' + ((i + 1) % pts.length) }; }); return e; };
const studio = (name, w, d, h) => JSON.stringify({ junction: 'part-studio', version: 1, items: [{ id: 'studio', type: 'studio', units: 'mm', rollback: null },
  { id: 's1', type: 'feature', featureType: 'sketch', name: 'Sketch', order: 'V', params: { plane: { kind: 'plane', plane: 'top' }, sketch: { version: 1, entities: poly([[0, 0], [w, 0], [w, d], [0, d]]), constraints: {} } } },
  { id: 'body', type: 'feature', featureType: 'extrude', name, order: 'h', params: { profile: { sketch: 's1', regions: null }, operation: 'new', endType: 'blind', depth: h, flip: false, targets: [] } }] });
const instance = (id, order, name, docId, z) => ({ id, type: 'instance', name, order, source: { kind: 'part', docId, body: 'body' }, transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, z] });
const A = await project('ada', 'Drill press'), B = await project('ada', 'Speaker box'), C = await project('ada', 'Old lamp');
for (let i = 1; i <= 9; i++) await project('ada', `Sketch pad ${i}`);
const base = await add('ada', A, 'Base.jpart', studio('Base', 80, 50, 20)), lid = await add('ada', A, 'Lid.jpart', studio('Lid', 80, 50, 4)), spare = await add('ada', A, 'Spare.jpart', studio('Spare', 30, 30, 30));
const caseDoc = await add('ada', A, 'Motor mount.jasm', JSON.stringify({ junction: 'assembly', version: 1, items: [{ id: 'assembly', type: 'assembly', units: 'mm' }, { ...instance('i1', 'V', 'Base', base, 0), fixed: true }, { ...instance('i2', 'h', 'Lid', lid, 20), fixed: true }] }));
await api('ada', `/api/projects/${A}/pcbs`, { name: 'Controller', folder: '' });
await add('ada', A, 'Reference/bracket.step', 'ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n');
await add('ada', B, 'Jigs/Old jig.jpart', studio('Old jig', 10, 10, 10));
sql(`INSERT INTO permissions (project_id, user_id, role, created_by) VALUES ('${A}', ${bob}, 'viewer', ${ada})`);
const D = await project('bob', 'Bob\'s bench');

const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const errors = [];
async function open(who, theme) {
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1 });
  await ctx.addInitScript((t) => { try { localStorage.setItem('kui.theme', t); } catch (e) { /* no storage */ } }, theme);
  if (process.env.LOCAL_DIST) await ctx.route(/\/static\/dist\/[\w.-]+\.(js|css)(\?|$)/, (r) => { const f = `${process.env.LOCAL_DIST}/${new URL(r.request().url()).pathname.split('/').pop()}`; return fs.existsSync(f) ? r.fulfill({ path: f, contentType: f.endsWith('.css') ? 'text/css' : 'text/javascript' }) : r.continue(); });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource/.test(m.text())) errors.push('console: ' + m.text()); });
  await page.goto(`${BASE}/auth/dev?jwt=${token[who]}&next=/`); await page.waitForLoadState('networkidle');
  return page;
}
const shot = async (page, name) => { if (SHOTS) { await page.waitForTimeout(350); await page.screenshot({ path: `${SHOTS}/transfer-${name}.png` }); } };
const home = async (page, p) => { await page.goto(`${BASE}/p/${p}/edit?doc=@home`); await page.waitForSelector('[data-row-id]'); };
const rowMenu = async (page, name) => { await page.click(`[data-row-name="${name}"]`, { button: 'right' }); await page.waitForSelector('[role=menu]'); };
const choose = (page) => page.click('[role=menu] >> text=/to another project…$/');
const ready = (page) => page.waitForFunction(() => { const l = document.querySelector('[data-transfer-plan]'); return l && l.getAttribute('aria-busy') === 'false' && l.querySelector('[data-transfer-line]'); });
const lines = (page) => page.$$eval('[data-transfer-line]', (l) => l.map((x) => x.innerText.replace(/\s*\n\s*/g, ' | ')));
const listed = (page) => page.$$eval('[data-transfer-projects] [data-project]', (l) => l.map((x) => x.querySelector('.truncate').textContent));
const gone = (page) => page.waitForSelector('[data-transfer]', { state: 'detached' });
const note = async (page, re) => (await page.waitForSelector(`.hp-toast >> text=${re}`)).innerText();
const okText = (page) => page.innerText('[data-transfer-ok]');

const page = await open('ada', 'light');

// ---- copy an assembly from its row on the Home tab
await home(page, A);
await rowMenu(page, 'Motor mount');
await shot(page, 'menu');
await choose(page); await ready(page);
check('the list says what an assembly brings, before a project is chosen', JSON.stringify(await lines(page)) === JSON.stringify(['Motor mount', 'Base | used by Motor mount', 'Lid | used by Motor mount']), await lines(page));
check('and how many files that is', (await page.innerText('[data-transfer-count]')) === 'What goes: 3 files', await page.innerText('[data-transfer-count]'));
check('nothing can be done before a project is chosen', await page.isDisabled('[data-transfer-ok]') && (await okText(page)) === 'Copy');
check('this project is not in the list, a new one is first', (await listed(page))[0] === 'New project' && !(await listed(page)).includes('Drill press') && (await listed(page)).includes('Speaker box'), await listed(page));
await page.fill('[data-transfer-search]', 'speak');
check('typing finds a project', JSON.stringify(await listed(page)) === JSON.stringify(['New project', 'Speaker box']), await listed(page));
await page.press('[data-transfer-search]', 'Enter');
await page.waitForSelector('[data-transfer-folder]'); await ready(page);
await page.waitForFunction(() => document.querySelector('[data-transfer-folder]').options.length === 2);
await pickOption(page, '[data-transfer-folder]', 'Jigs'); await ready(page);
check('the search is one line', (await (await page.$('[data-transfer] .hp-search')).boundingBox()).height < 40);
await shot(page, 'copy-light');
await page.click('[data-transfer-ok]'); await gone(page);
check('the note says what went where', /^Copied Motor mount and 2 files it needs to Speaker box/.test(await note(page, '/^Copied/')), await note(page, '/^Copied/'));
check('it is in the folder chosen, with its parts', JSON.stringify(paths(B)) === JSON.stringify(['Jigs/Base.jpart', 'Jigs/Lid.jpart', 'Jigs/Motor mount.jasm', 'Jigs/Old jig.jpart']), paths(B));
check('and still here', paths(A).includes('Motor mount.jasm'));
await page.click('.hp-toast >> text=Open');
const drawn = await page.waitForFunction(() => { const a = window.JunctionAssembly, s = a && a.getState(); return s && s.loaded && !s.building && s.instances.length === 2 && s.instances.every((i) => s.instanceInfo[i.id]?.status === 'ready') ? { url: location.pathname + location.search, sources: s.instances.map((i) => i.source.docId) } : null; }, null, { timeout: 90000 }).then((h) => h.jsonValue()).catch((e) => String(e));
check('Open shows the copy, built from the copied parts', drawn.url && drawn.url.startsWith(`/p/${B}/edit?doc=`) && drawn.sources.every((d) => projectOf(d) === B), drawn);
await shot(page, 'opened');

// ---- the same again: what is there already is used
await home(page, A); await rowMenu(page, 'Lid'); await choose(page); await ready(page);
await page.click(`[data-project="${B}"]`); await ready(page);
check('a second copy of a name says the name it gets', (await lines(page))[0].startsWith('Lid'), await lines(page));
await page.keyboard.press('Escape'); await gone(page);
check('Escape closes it', !(await page.$('[data-transfer]')));

// ---- move from the tab bar: a part the assembly still uses
await page.click(`[data-el-tab="${lid}"]`, { button: 'right' }); await page.waitForSelector('[role=menu]'); await choose(page); await ready(page);
await page.click('[data-transfer-mode=move]'); await page.click(`[data-project="${C}"]`);
await page.waitForSelector('[data-transfer-blocked]');
check('a move that takes something away says from what', /Motor mount\.jasm uses Lid\.jpart/.test(await page.innerText('[data-transfer-blocked]')) && (await okText(page)) === 'Move anyway', await page.innerText('[data-transfer-blocked]'));
await shot(page, 'blocked-light');
await page.click('[data-transfer-mode=copy]'); await ready(page);
check('as a copy nothing is in the way', !(await page.$('[data-transfer-blocked]')) && (await okText(page)) === 'Copy');
await page.click('[data-transfer-cancel]'); await gone(page);

// ---- move the open document into a new project
await page.click(`[data-el-tab="${spare}"]`);
await page.waitForFunction((d) => location.search.includes(d), spare);
await page.click(`[data-el-tab="${spare}"]`, { button: 'right' }); await page.waitForSelector('[role=menu]'); await choose(page); await ready(page);
await page.click('[data-transfer-mode=move]'); await page.click('[data-project=new]'); await ready(page);
await page.fill('[data-transfer-name]', 'Spares bin');
await shot(page, 'new-light');
await page.click('[data-transfer-ok]'); await gone(page);
check('the note says it moved', /^Moved Spare to Spares bin/.test(await note(page, '/^Moved/')), await note(page, '/^Moved/'));
const S = sql(`SELECT id FROM projects WHERE owner_id = ${ada} AND name = 'Spares bin'`);
check('the document itself is in the new project', !!S && projectOf(spare) === S && JSON.stringify(paths(S)) === JSON.stringify(['Spare.jpart']), { S, now: S ? paths(S) : null });
check('which is private, as this one is', sql(`SELECT public FROM projects WHERE id = '${S}'`) === 'f');
check('its tab is gone here, and another one is open', await page.waitForFunction((d) => !document.querySelector(`[data-el-tab="${d}"]`) && !location.search.includes(d), spare, { timeout: 15000 }).then(() => true, () => false), await page.evaluate(() => location.search));
await shot(page, 'after-move');
await page.click('.hp-toast >> text=Open');
check('Open shows it where it is now, at the same address', await page.waitForFunction(({ S, spare }) => { const s = window.JunctionPartStudio?.getState(); return location.pathname.includes(S) && location.search.includes(spare) && s && s.loaded && s.bodies.length === 1; }, { S, spare }, { timeout: 90000 }).then(() => true, () => false), await page.evaluate(() => location.href));

// ---- a PCB, a folder and a file
await home(page, A); await rowMenu(page, 'Controller'); await choose(page); await ready(page);
check('a PCB is one line with all its files', /^Controller \| PCB, \d+ files$/.test((await lines(page)).join()), await lines(page));
await page.click(`[data-project="${C}"]`); await ready(page); await page.click('[data-transfer-ok]'); await gone(page); await note(page, '/^Copied Controller/');
check('and arrives whole', ['Controller/Controller.kicad_pcb', 'Controller/Controller.kicad_pro', 'Controller/Controller.kicad_sch'].every((p) => paths(C).includes(p)), paths(C));
await page.click('.hp-toast >> text=Open');
check('Open shows its schematic', await page.waitForFunction((C) => location.pathname.includes(C) && document.body.dataset.editor === 'sch' || location.pathname.includes(C) && !!document.querySelector('[data-pcb-view=schematic][aria-selected=true]'), C, { timeout: 60000 }).then(() => true, () => false), await page.evaluate(() => location.href + ' ' + document.body.dataset.editor));
await home(page, A); await rowMenu(page, 'Reference'); await choose(page); await ready(page);
check('a folder brings what is in it', JSON.stringify(await lines(page)) === JSON.stringify(['bracket.step']), await lines(page));
await page.click(`[data-project="${C}"]`); await ready(page); await page.click('[data-transfer-ok]'); await gone(page); await note(page, '/^Copied Reference/');
check('under its own name', paths(C).includes('Reference/bracket.step'), paths(C));

// ---- refused: the server's words, and nothing left behind
await rowMenu(page, 'Base'); await choose(page); await ready(page);
await page.click('[data-project=new]'); await ready(page); await page.fill('[data-transfer-name]', 'Never made');
await page.route('**/docs/transfer', (r) => (/"dry_run":true/.test(r.request().postData() || '') ? r.continue() : r.fulfill({ status: 402, contentType: 'application/json', body: JSON.stringify({ error: 'storage_full', message: 'This project has no room for it.' }) })));
await page.click('[data-transfer-ok]');
await page.waitForSelector('[data-transfer-error]');
check('what the server says is shown as it says it', (await page.innerText('[data-transfer-error]')) === 'This project has no room for it.', await page.innerText('[data-transfer-error]'));
check('no empty project is left behind', sql(`SELECT count(*) FROM projects WHERE owner_id = ${ada} AND name = 'Never made'`) === '0');
await page.unroute('**/docs/transfer');
await page.keyboard.press('Escape'); await gone(page);

// ---- the dark theme, and a move into a public project
sql(`UPDATE projects SET public = true WHERE id = '${B}'`);
const dark = await open('ada', 'dark');
await home(dark, A); await rowMenu(dark, 'Lid'); await choose(dark); await ready(dark);
await dark.click('[data-transfer-mode=move]'); await dark.click(`[data-project="${B}"]`); await dark.waitForSelector('[data-transfer-blocked]'); await dark.waitForSelector('[data-transfer-warning]');
check('a public project is said to be one', /“Speaker box” is public/.test(await dark.innerText('[data-transfer-warning]')), await dark.innerText('[data-transfer-warning]'));
await shot(dark, 'blocked-dark');
const fits = await dark.evaluate(() => { const b = document.querySelector('[data-transfer] .kd-body'), d = document.querySelector('[data-transfer] .kd-dialog').getBoundingClientRect(); return { sideways: b.scrollWidth > b.clientWidth, in: d.top >= 0 && d.bottom <= innerHeight }; });
check('the dialog fits the window', !fits.sideways && fits.in, fits);
await dark.context().close();

// ---- a viewer
const guest = await open('bob', 'light');
await home(guest, A); await rowMenu(guest, 'Motor mount');
check('a viewer is offered a copy only', (await guest.innerText('[role=menu]')).includes('Copy to another project…'), await guest.innerText('[role=menu]'));
await choose(guest); await ready(guest);
check('with nothing about moving or history', !(await guest.$('[data-transfer-mode]')) && !(await guest.$('[data-transfer-history]')));
await guest.click(`[data-project="${D}"]`); await ready(guest); await guest.click('[data-transfer-ok]'); await gone(guest);
check('the copy is in their own project', paths(D).length === 3, paths(D));
sql(`UPDATE projects SET viewers_can_copy = false WHERE id = '${A}'`);
await home(guest, A); await rowMenu(guest, 'Motor mount');
check('where the owner lets nobody copy it is not offered', !(await guest.innerText('[role=menu]')).includes('another project'), await guest.innerText('[role=menu]'));
await guest.context().close();

check('no errors on the page', !errors.length, errors);
await browser.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
