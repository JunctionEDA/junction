// docs-shots/run.mjs — takes the documentation's step-by-step pictures from the real app
// (web/platform/docs/content/img/<name>.webp; recipes in ./recipes.mjs, one per picture).
//
//   server as in the README test rig (KC_DEV_LOGIN=1), then from server/:
//   [E2E_PG_URL=…] [E2E_JWT_SECRET=…] [BASE=…] [ONLY=name,name|prefix*] [OUT=dir] node scripts/docs-shots/run.mjs
// Without OUT the pictures go straight into content/img.  `npm run build:docs` then checks every page's
// pictures exist.
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RECIPES } from './recipes.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT || '/opt/node-tools/node_modules/playwright');
const pg = require(process.env.PG_MODULE || 'pg');

const here = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE || 'http://127.0.0.1:8099';
const SECRET = process.env.E2E_JWT_SECRET || 'testsecret';
const IMG = process.env.OUT || path.join(here, '../../web/platform/docs/content/img');
const PNG = fs.mkdtempSync('/tmp/docs-shots-');
fs.mkdirSync(IMG, { recursive: true });
const only = (process.env.ONLY || '').split(',').filter(Boolean);
const wanted = (n) => !only.length || only.some((o) => (o.endsWith('*') ? n.startsWith(o.slice(0, -1)) : n === o));

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const mintJwt = (sub, login) => { const head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64({ sub, login, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 7200 }); return `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`; };
const db = new pg.Client({ connectionString: process.env.E2E_PG_URL || 'postgres://postgres:test@127.0.0.1:5432/docstest' });
await db.connect();
const mkUser = async (ghId, login, name) => { await db.query(`INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login, name = EXCLUDED.name`, [ghId, login, name]); return Number((await db.query('SELECT id FROM users WHERE github_id = $1', [ghId])).rows[0].id); };
const adaId = await mkUser(9811, 'ada', 'Ada Lovelace'), benId = await mkUser(9812, 'ben', 'Ben Okafor');
await db.query('DELETE FROM projects WHERE owner_id = ANY($1)', [[adaId, benId]]);
const ada = mintJwt(adaId, 'ada'), ben = mintJwt(benId, 'ben');
const api = async (tok, url, o = {}) => {
  const r = await fetch(BASE + url, { method: o.method || (o.json ? 'POST' : 'GET'), headers: { Authorization: `Bearer ${tok}`, ...(o.json ? { 'Content-Type': 'application/json' } : {}) }, body: o.json ? JSON.stringify(o.json) : o.body });
  const t = await r.text(); let j = t; try { j = JSON.parse(t); } catch { /* text */ }
  return { status: r.status, j, text: t };
};

// ---------------------------------------------------------------- the project: the Devboard demo with its fonts
const tmp = fs.mkdtempSync('/tmp/docs-shots-zip-');
const zip = path.join(tmp, 'p.zip');
fs.copyFileSync(path.join(here, '../../seed/devboard-demo.zip'), zip);
const created = JSON.parse(execSync(`curl -s -H "Authorization: Bearer ${ada}" -F name=Devboard -F private=1 -F archive=@${zip} ${BASE}/api/projects`, { maxBuffer: 64 << 20 }).toString());
const pid = created.projectId;
const docOf = (t) => created.docs.find((d) => d.docType === t).docId;
const P = { pid, pcb: docOf('kicad_pcb'), sch: docOf('kicad_sch') };
execSync(`cd "${tmp}" && unzip -q -o p.zip 'fonts/*'`);
for (const face of fs.readdirSync(path.join(tmp, 'fonts'))) for (const file of fs.readdirSync(path.join(tmp, 'fonts', face)))
  execSync(`curl -s -X PUT -H "Authorization: Bearer ${ada}" --data-binary @"${path.join(tmp, 'fonts', face, file)}" "${BASE}/api/projects/${pid}/fonts/file?family=${encodeURIComponent(face)}"`);
const link = await api(ada, `/api/projects/${pid}/links`, { json: { role: 'editor' } });
await api(ben, `/api/join/${link.j.token}`, { method: 'POST' });

// ---------------------------------------------------------------- browser and helpers
const browser = await chromium.launch();
const contexts = {};
async function pageFor(who = 'ada', scheme = 'light') {
  const k = who + scheme;
  if (contexts[k]) return contexts[k];
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: scheme });
  const page = await ctx.newPage(); page.setDefaultTimeout(15000);
  const jwt = who === 'ben' ? ben : ada;
  await page.goto(`${BASE}/auth/dev?jwt=${jwt}&next=/`);
  // a first visit marks every What's new item seen, so the card stays away from the pictures
  contexts[k] = page;
  return page;
}
const ready = async (page) => {
  await page.waitForFunction(() => { const E = window.CollabEditor; return E && E.kdoc && E.kdoc.items.size > 1 && E.ws && E.ws.readyState === 1; }, null, { timeout: 90000 });
  await page.waitForFunction(() => !document.fonts || (document.fonts.check('20px "Cynatar"') && document.fonts.check('20px "Blender Pro Bold"')), null, { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(1200);
};
let current = {};
async function open(page, where) {
  const url = where === 'sch' ? `${BASE}/p/${pid}/edit?doc=${P.sch}` : where === 'pcb' ? `${BASE}/p/${pid}/edit?doc=${P.pcb}` : BASE + where.replace('{pid}', pid);
  await page.goto(url);
  if (where === 'sch' || where === 'pcb') await ready(page); else await page.waitForTimeout(1500);
  await page.evaluate(() => { const w = document.getElementById('whatsNew'); if (w) w.remove(); });
}

function helpers(page) {
  const h = {
    page, P, BASE,
    wait: (ms) => page.waitForTimeout(ms),
    key: (k) => page.keyboard.press(k),
    type: (t) => page.keyboard.type(t, { delay: 20 }),
    click: (sel) => page.locator(sel).first().click(),
    hover: (sel) => page.locator(sel).first().hover(),
    esc: async (n = 3) => { for (let i = 0; i < n; i++) { await page.keyboard.press('Escape'); await page.waitForTimeout(80); } },
    /** open a menu (and its submenus) and point at an entry, leaving it open for the picture */
    menu: async (name, ...path) => {
      name = name.toLowerCase();
      await page.click(`#kmenus [data-menu="${name}"] > button`);
      for (const s of path.slice(0, -1)) { await page.locator(`#kmenus [data-menu="${name}"] [data-sub="${s}"]`).first().hover(); await page.waitForTimeout(250); }
      const last = path[path.length - 1];
      if (last) await page.locator(`#kmenus [data-menu="${name}"] [data-uiact="${last}"]`).first().hover();
      await page.waitForTimeout(250);
    },
    /** run a menu entry the way a person does */
    run: async (name, ...path) => { await h.menu(name, ...path); await page.locator(`#kmenus [data-menu="${name.toLowerCase()}"] [data-uiact="${path[path.length - 1]}"]`).first().click(); await page.waitForTimeout(900); },
    /** zoom the canvas onto some parts (by reference), with a margin in mm */
    focus: (refs, pad = 4) => page.evaluate(([refs, pad]) => {
      const E = window.CollabEditor; let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const it of E.kdoc.items.values()) {
        if (!refs.includes(it.ref)) continue;
        const b = it.bbox && it.bbox[2] >= it.bbox[0] ? it.bbox : [it.x - 2, it.y - 2, it.x + 2, it.y + 2];
        x0 = Math.min(x0, b[0]); y0 = Math.min(y0, b[1]); x1 = Math.max(x1, b[2]); y1 = Math.max(y1, b[3]);
      }
      if (x0 === Infinity) return false;
      E.api.fitBox([x0 - pad, y0 - pad, x1 - x0 + 2 * pad, y1 - y0 + 2 * pad], 1); E.api.requestRender(); return true;
    }, [refs, pad]),
    /** zoom to a box in mm [x, y, w, h] */
    box: (b) => page.evaluate((b) => { window.CollabEditor.api.fitBox(b, 1); window.CollabEditor.api.requestRender(); }, b),
    fit: () => page.evaluate(() => { window.CollabEditor.api.fitView(); }),
    select: (refs) => page.evaluate((refs) => { const E = window.CollabEditor; const ids = []; for (const [id, it] of E.kdoc.items) if (refs.includes(it.ref)) ids.push(id); E.api.toolCtx().setSelection(ids); return ids.length; }, refs),
    mouse: (x, y) => page.mouse.move(x, y),
    /** a place on the canvas in mm, as a point on the screen (CSS px) */
    screen: (x, y) => page.evaluate(([x, y]) => {
      const W = window.CollabEditor.api.worldMm, a = W({ clientX: 0, clientY: 0 }), b = W({ clientX: 1000, clientY: 1000 });
      return [(x - a[0]) * 1000 / (b[0] - a[0]), (y - a[1]) * 1000 / (b[1] - a[1])];
    }, [x, y]),
    /** move the pointer to a place in mm (and optionally click there) */
    moveMm: async (x, y, click = false) => { const [sx, sy] = await h.screen(x, y); await page.mouse.move(sx, sy, { steps: 6 }); if (click) await page.mouse.click(sx, sy); },
    /** a part's centre in mm */
    centre: (ref) => page.evaluate((ref) => { for (const it of window.CollabEditor.kdoc.items.values()) if (it.ref === ref) { const b = it.bbox; return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]; } return null; }, ref),
    /** press a button by its text (in the top dialog when there is one) */
    btn: async (name) => { const d = page.locator('.kd-dialog:not([hidden])').last(); const scope = (await d.count()) ? d : page; await scope.getByRole('button', { name, exact: false }).first().click(); await page.waitForTimeout(600); },
    /** a tree or list entry by its text */
    /** pick a value in a dialog's drop-down (k-select by its data-k key) */
    pick: async (key, value) => { await page.evaluate(([k, v]) => { const el = document.querySelector(`k-select[data-k="${k}"]`); el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); el.dispatchEvent(new Event('input', { bubbles: true })); }, [key, value]); await page.waitForTimeout(300); },
    /** a step that may not apply (a button that is not there) */
    maybe: async (fn) => { try { await fn(); } catch { /* */ } },
    text: async (t) => { await page.getByText(t, { exact: true }).first().click(); await page.waitForTimeout(400); },
  };
  return h;
}

const box = async (page, sel, margin) => {
  const bs = await page.evaluate((sel) => [...document.querySelectorAll(sel)].filter((e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 4 && r.height > 4 && s.visibility !== 'hidden' && s.display !== 'none'; }).map((e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; }), sel);
  if (!bs.length) return null;
  const x0 = Math.min(...bs.map((b) => b[0])), y0 = Math.min(...bs.map((b) => b[1])), x1 = Math.max(...bs.map((b) => b[2])), y1 = Math.max(...bs.map((b) => b[3]));
  const vw = 1440, vh = 900;
  const x = Math.max(0, x0 - margin), y = Math.max(0, y0 - margin);
  return { x, y, width: Math.min(vw, x1 + margin) - x, height: Math.min(vh, y1 + margin) - y };
};
const CLIPS = {
  dialog: '.kd-dialog:not([hidden])',
  canvas: '#stage',
  menu: '#kmenus .menu.open, #kmenus .menu.open .sub, #kmenus [data-depth]',
};

// ---------------------------------------------------------------- run
const done = [], missed = [];
for (const r of RECIPES) {
  if (!wanted(r.name)) continue;
  const page = await pageFor(r.who || 'ada', r.scheme || 'light');
  try {
    if (r.open !== false && (r.fresh !== false || current[r.who || 'ada'] !== (r.open || 'pcb') || await page.locator('.kd-dialog').count())) {
      await open(page, r.open || 'pcb'); current[r.who || 'ada'] = r.open || 'pcb';
    }
    const h = helpers(page);
    await h.esc(2); await page.mouse.move(r.mouseAt?.[0] ?? 760, r.mouseAt?.[1] ?? 520);
    if (r.steps) await r.steps(h);
    await page.waitForTimeout(r.settle ?? 500);
    const clipSel = typeof r.clip === 'string' ? (CLIPS[r.clip] || r.clip) : null;
    let clip = r.clip && typeof r.clip === 'object' ? r.clip : clipSel ? await box(page, clipSel, r.margin ?? (r.clip === 'canvas' ? -34 : 14)) : undefined;
    if (clipSel && !clip) throw new Error('nothing to capture for ' + clipSel);
    if (clip && r.maxH && clip.height > r.maxH) {
      // keep the entry the picture is about (r.focus) inside the window: slide it down so the entry sits near the bottom
      const f = r.focus ? await box(page, r.focus, 0) : null;
      const top = f ? Math.min(clip.y + clip.height - r.maxH, Math.max(clip.y, f.y + f.height + 60 - r.maxH)) : clip.y;
      clip = { ...clip, y: top, height: r.maxH };
    }
    if (clip && r.maxW && clip.width > r.maxW) clip = { ...clip, width: r.maxW };
    const png = path.join(PNG, r.name + '.png');
    await page.screenshot({ path: png, clip });
    execSync(`python3 -c "from PIL import Image; im=Image.open('${png}'); im.thumbnail((1800,1800)); im.save('${path.join(IMG, r.name + '.webp')}', 'WEBP', quality=80, method=6)"`);
    done.push(r.name); console.log('shot ' + r.name);
  } catch (e) {
    missed.push(r.name); console.log('MISS ' + r.name + ': ' + String(e.message || e).split('\n')[0]);
    current = {};
  }
  if (r.after) { try { await r.after(helpers(page)); } catch { /* */ } }
  await page.keyboard.press('Escape').catch(() => {}); await page.keyboard.press('Escape').catch(() => {});
}
console.log(`\n${done.length} pictures, ${missed.length} missed${missed.length ? ': ' + missed.join(', ') : ''} (png copies in ${PNG})`);
await browser.close(); await db.end();
process.exit(missed.length ? 1 : 0);
