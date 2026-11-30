// docs-ui.mjs — browser test of the documentation site (/docs), the Ctrl/Cmd+K command search in the editors and
// on the projects page, and the What's new note; with SHOTS=<dir> it also takes the docs' screenshots
// (web/platform/docs/content/img, written as .webp by `IMG=1`).
//
//   server as in the README test rig (KC_DEV_LOGIN=1), then
//   E2E_PG_URL=postgres://… E2E_JWT_SECRET=… [BASE=http://127.0.0.1:8099] [SHOTS=dir] [IMG=1] node scripts/docs-ui.mjs
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT || '/opt/node-tools/node_modules/playwright');
const pg = require(process.env.PG_MODULE || 'pg');

const here = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE || 'http://127.0.0.1:8099';
const SECRET = process.env.E2E_JWT_SECRET || 'testsecret';
const SHOTS = process.env.SHOTS || '';
const IMG = process.env.IMG ? path.join(here, '../web/platform/docs/content/img') : '';
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

let failed = 0, passed = 0;
const check = (name, ok, info = '') => { if (ok) { passed++; console.log('ok   ' + name); } else { failed++; console.log('FAIL ' + name + (info ? '  — ' + info : '')); } };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const mintJwt = (sub, login) => { const head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64({ sub, login, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 }); return `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`; };
const db = new pg.Client({ connectionString: process.env.E2E_PG_URL || 'postgres://postgres:test@127.0.0.1:5432/docstest' });
await db.connect();
const mkUser = async (ghId, login, name) => (await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login, name = EXCLUDED.name RETURNING id`, [ghId, login, name])).rows[0].id && Number((await db.query("SELECT id FROM users WHERE github_id = $1", [ghId])).rows[0].id);
const adaId = await mkUser(9801, 'docs-ada', 'Ada'), benId = await mkUser(9802, 'docs-ben', 'Ben');
await db.query('DELETE FROM projects WHERE owner_id = ANY($1)', [[adaId, benId]]);
const ada = mintJwt(adaId, 'docs-ada'), ben = mintJwt(benId, 'docs-ben');
const api = async (tok, url, o = {}) => {
  const r = await fetch(BASE + url, { method: o.method || (o.json ? 'POST' : 'GET'), headers: { Authorization: `Bearer ${tok}`, ...(o.json ? { 'Content-Type': 'application/json' } : {}) }, body: o.json ? JSON.stringify(o.json) : o.body });
  const t = await r.text(); let j = t; try { j = JSON.parse(t); } catch { /* text */ }
  return { status: r.status, j, text: t };
};

// ---------------------------------------------------------------- server side
{
  const r = await fetch(BASE + '/docs');
  const t = await r.text();
  check('/docs is served with the theme inlined', r.status === 200 && t.includes('--ink') && !t.includes('{{MARK}}') && t.includes('/static/dist/docs.js?v='));
  const deep = await fetch(BASE + '/docs/analysis/thermal-map');
  check('a deep docs address serves the page', deep.status === 200);
  const pj = await (await fetch(BASE + '/docs/pages.json')).json();
  check('/docs/pages.json has pages and the changelog', pj.pages.length > 40 && Array.isArray(pj.changelog) && pj.changelog.length > 0, pj.pages.length);
  const img = await fetch(BASE + '/docs/img/editor-pcb.webp');
  check('a docs picture is served', img.status === 200 && img.headers.get('content-type') === 'image/webp');
  check('a missing picture is 404', (await fetch(BASE + '/docs/img/nope.webp')).status === 404);
}

// ---------------------------------------------------------------- the project
const zip = path.join(fs.mkdtempSync('/tmp/docs-ui-'), 'p.zip');
fs.copyFileSync(path.join(here, '../seed/devboard-demo.zip'), zip);
// (curl: undici's streamed multipart body of a 5 MB archive is cut off by the server's upload reader)
const upText = execSync(`curl -s -H "Authorization: Bearer ${ada}" -F name=Devboard -F private=1 -F archive=@${zip} ${BASE}/api/projects`, { maxBuffer: 64 << 20 }).toString();
const created = { status: 200, j: JSON.parse(upText), text: upText };
const pid = created.j.projectId;
const pcb = created.j.docs?.find((d) => d.docType === 'kicad_pcb'), sch = created.j.docs?.find((d) => d.docType === 'kicad_sch');
check('project uploaded', created.status === 200 && !!pcb && !!sch, created.text.slice(0, 200));
// the sheet's fonts (fonts/<face>/<file> in the seed, as a new account's demo gets them: src/demo.rs)
const fontDir = path.join(path.dirname(zip), 'fonts');
execSync(`rm -rf "${fontDir}" && mkdir -p "${fontDir}" && cd "${fontDir}" && unzip -q -o "${zip}" 'fonts/*'`);
for (const face of fs.readdirSync(path.join(fontDir, 'fonts'))) {
  for (const file of fs.readdirSync(path.join(fontDir, 'fonts', face))) {
    const r = execSync(`curl -s -X PUT -H "Authorization: Bearer ${ada}" --data-binary @"${path.join(fontDir, 'fonts', face, file)}" "${BASE}/api/projects/${pid}/fonts/file?family=${encodeURIComponent(face)}"`).toString();
    check(`font ${face} kept with the project`, /"stored":true|"family"/.test(r), r.slice(0, 200));
  }
}
const link = await api(ada, `/api/projects/${pid}/links`, { json: { role: 'editor' } });
await api(ben, `/api/join/${link.j.token}`, { method: 'POST' });

const browser = await chromium.launch();
const errors = [];
async function ctxFor(jwt, scheme = 'light', vp = { width: 1440, height: 900 }) {
  const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: SHOTS ? 2 : 1, colorScheme: scheme });
  const page = await ctx.newPage(); page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|WebSocket/.test(m.text())) errors.push('console: ' + m.text()); });
  if (jwt) await page.goto(`${BASE}/auth/dev?jwt=${jwt}&next=/`);
  return page;
}
const ready = async (page) => {
  await page.waitForFunction(() => { const E = window.CollabEditor; return E && E.kdoc && E.kdoc.items.size > 1 && E.ws && E.ws.readyState === 1; }, null, { timeout: 90000 });
  await page.waitForTimeout(1500);
};
async function shot(page, name, opts = {}) {
  if (!SHOTS) return;
  const png = path.join(SHOTS, name + '.png');
  await page.screenshot({ path: png, ...opts });
  // only the pictures a page uses are written to content/img
  if (IMG && fs.existsSync(path.join(IMG, name + '.webp'))) execSync(`python3 -c "from PIL import Image; im=Image.open('${png}'); im.thumbnail((1800,1800)); im.save('${path.join(IMG, name + '.webp')}', 'WEBP', quality=82, method=6)"`);
}

// ---------------------------------------------------------------- the docs site
{
  const page = await ctxFor(null);
  await page.goto(BASE + '/docs');
  await page.waitForSelector('.doc-paths');
  check('docs home asks for a path', await page.locator('.doc-path').count() === 2);
  await page.click('.doc-path[data-track="kicad"]');
  await page.waitForURL(/\/docs\/whats-new/);
  check('the KiCad path starts at What\'s new', await page.locator('h1').innerText() === "What's new over KiCad");
  const cards = await page.locator('.doc-card').count();
  check('What\'s new lists the new features', cards >= 20, cards);
  check('the sidebar has no path toggle and lists Junction basics', await page.evaluate(() => !document.querySelector('.doc-track') && [...document.querySelectorAll('.doc-nav-s')].some((d) => d.open && /Junction basics/.test(d.textContent) && !/refresher/.test(d.textContent))));
  await shot(page, 'docs-whats-new');
  await page.keyboard.press('Control+k');
  await page.waitForSelector('.doc-pal input');
  await page.keyboard.type('thermal');
  await page.waitForTimeout(200);
  const first = await page.locator('.doc-pal-list a').first().innerText();
  check('docs search finds the thermal map', /Thermal map/i.test(first), first);
  await shot(page, 'docs-search');
  await page.keyboard.press('Enter');
  await page.waitForURL(/thermal-map/);
  check('Enter opens the page', await page.locator('h1').innerText() === 'Thermal map');
  await page.goto(BASE + '/docs/basics/concepts');
  check('Previous/Next walk the basics', /Next/.test(await page.locator('.doc-pn').innerText()) && await page.locator('.doc-steps li').count() >= 10);
  await page.goto(BASE + '/docs/nothing-here');
  check('a missing page says so', /No page here/.test(await page.locator('h1').innerText()));
  await page.context().close();
}

// ---------------------------------------------------------------- the editor: command search, What's new
{
  // Ada has been here before an update: one item already seen, so the rest is new to her
  const page = await ctxFor(ada);
  await page.evaluate(() => localStorage.setItem('junction.whatsnew.seen:docs-ada', JSON.stringify(['2026-11-29|Constraint Manager and match-group tuning'])));
  await page.goto(`${BASE}/p/${pid}/edit?doc=${pcb.docId}`);
  await ready(page);
  await page.waitForSelector('#whatsNew', { timeout: 8000 }).catch(() => {});
  const wn = await page.locator('#whatsNew').count();
  check('What\'s new shows after an update', wn === 1);
  if (wn) {
    const txt = await page.locator('#whatsNew').innerText();
    check('What\'s new leaves out what was seen', !/Constraint Manager and match-group tuning/.test(txt) && /things were added since/.test(txt), txt.slice(0, 120));
    await shot(page, 'whats-new-note', { clip: await page.locator('#whatsNew').boundingBox().then((b) => ({ x: b.x - 16, y: b.y - 16, width: b.width + 32, height: b.height + 32 })) });
    await page.click('#whatsNew .btn.primary');
    check('Got it dismisses it', await page.locator('#whatsNew').count() === 0);
  }
  await page.keyboard.press('Escape');
  await page.mouse.move(700, 450);
  await shot(page, 'editor-pcb');

  // Ben joins: his cursor and selection show on Ada's board
  const bpage = await ctxFor(ben);
  await bpage.evaluate(() => localStorage.setItem('junction.whatsnew.seen:docs-ben', '[]'));
  await bpage.goto(`${BASE}/p/${pid}/edit?doc=${pcb.docId}`);
  await ready(bpage);
  await bpage.locator('#whatsNew .btn.primary').click({ timeout: 4000 }).catch(() => {});
  for (let i = 0; i < 12; i++) { await bpage.mouse.move(620 + i * 18, 380 + i * 9); await bpage.waitForTimeout(60); }
  await page.waitForTimeout(800);
  const cursors = await page.locator('#peerCursorG .peer-cursor, .peer-cursor').count();
  check('Ben\'s cursor shows on Ada\'s board', cursors >= 1, cursors);
  await shot(page, 'collab-cursors');

  // Ctrl+K in the board editor: commands first, then the docs
  await page.keyboard.press('Control+k');
  await page.waitForSelector('#commandPalette input');
  await page.keyboard.type('thermal');
  await page.waitForTimeout(600);
  const rows = await page.evaluate(() => [...document.querySelectorAll('#palette-list [data-i]')].map((e) => (e.dataset.commandId ? 'cmd:' : 'doc:') + e.textContent.trim().slice(0, 60)));
  check('the palette lists the Thermal Map command first', /^cmd:Thermal Map/.test(rows[0] || ''), rows.slice(0, 3).join(' | '));
  check('docs pages follow the commands', rows.some((r) => r.startsWith('doc:')) && rows.findIndex((r) => r.startsWith('doc:')) > rows.findIndex((r) => r.startsWith('cmd:')));
  await shot(page, 'command-palette');
  await page.keyboard.press('Control+a'); await page.keyboard.type('drc');
  await page.waitForTimeout(300);
  check('an alias finds the command (drc)', /Design Rules Checker/.test(await page.locator('#palette-list [data-command-id]').first().innerText()));
  await page.keyboard.press('Control+a'); await page.keyboard.type('lifecycle');
  await page.waitForTimeout(300);
  const life = await page.evaluate(() => [...document.querySelectorAll('#palette-list [data-command-id]')].map((e) => e.dataset.commandId));
  check('a docs page\'s "where" finds its command (lifecycle → vendor parts)', life.some((id) => /vendorparts|togglepartmarks/i.test(id)), life.join(','));
  await page.keyboard.press('Control+a'); await page.keyboard.type('board setup');
  await page.waitForTimeout(300);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(800);
  check('Enter runs the command (Board Setup opens)', await page.evaluate(() => /Board Setup/.test(document.body.innerText)) && await page.locator('#commandPalette').count() === 0);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  // the Help menu entry opens it too
  await page.click('text=Help');
  await page.click('text=Search Commands and Docs...');
  check('Help → Search Commands and Docs opens the palette', await page.locator('#commandPalette').count() === 1);
  await page.keyboard.press('Escape');
  // the schematic
  await page.goto(`${BASE}/p/${pid}/edit?doc=${sch.docId}`);
  await ready(page);
  // the sheet's own fonts drawn before the picture is taken
  await page.waitForFunction(() => document.fonts.check('20px "Cynatar"') && document.fonts.check('20px "Blender Pro Bold"'), null, { timeout: 20000 }).catch(() => {});
  check('the sheet fonts are loaded', await page.evaluate(() => document.fonts.check('20px "Cynatar"') && document.fonts.check('20px "Blender Pro Bold"')));
  await page.waitForTimeout(800);
  await page.mouse.move(700, 450);
  await shot(page, 'editor-sch');
  await page.keyboard.press('Control+k');
  await page.keyboard.type('wire');
  await page.waitForTimeout(400);
  check('the schematic palette has schematic commands', /Draw Wires/.test(await page.locator('#palette-list [data-command-id]').first().innerText()));
  await page.keyboard.press('Escape');
  // the projects page: docs only
  await page.goto(BASE + '/');
  await page.waitForTimeout(1500);
  await page.keyboard.press('Control+k');
  await page.waitForSelector('#commandPalette input');
  await page.keyboard.type('sharing');
  await page.waitForTimeout(600);
  const homeRows = await page.evaluate(() => [...document.querySelectorAll('#palette-list [data-i]')].map((e) => !!e.dataset.commandId));
  check('on the projects page it searches the docs only', homeRows.length > 0 && homeRows.every((x) => !x), homeRows.length);
  await bpage.context().close();
  await page.context().close();
}

await browser.close();
await db.query('DELETE FROM projects WHERE owner_id = ANY($1)', [[adaId, benId]]);
await db.end();
const real = errors.filter((e) => !/favicon|ResizeObserver/.test(e));
check('no page errors', !real.length, real.slice(0, 5).join(' | '));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
