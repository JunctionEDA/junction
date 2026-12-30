// Browser test of vendor parts in the web editor: two signed-in people on the same
// project, one of them searching vendors, placing a symbol and a footprint and saving
// parts to a library, the other watching the placements arrive.  Drives the real pages
// in Chromium and saves a screenshot of each step.
//
// Same setup as parts-e2e.mjs (local server with KC_DEV_LOGIN=1, throwaway database,
// fake-vendors.mjs replaying real LCSC / EasyEDA answers), plus Playwright.
//
//   E2E_PG_URL=… E2E_JWT_SECRET=… [SHOTS=/some/dir] node parts-ui.mjs
//   CHOOSER_ONLY=1 runs the A-key tests with local browser fixtures and no vendor service.
//   MATCH_ONLY=1 tests BOM matching with two chip parts in the imported copy of the demo.
//
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import pg from 'pg';

const { chromium } = createRequire(import.meta.url)('playwright');

const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL;
const SHOTS = process.env.SHOTS || '';
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function mintJwt(sub, login) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64({ sub, login, iat: now, exp: now + 3600 });
  return `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`;
}
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL, ssl: false });
await db.connect();

// ---------------------------------------------------------------- a project to work in
/** A stored zip of name → text files. */
function zip(files) {
  const parts = [], central = []; let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text), nameB = Buffer.from(name), crc = zlib.crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nameB.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nameB.length, 28); ch.writeUInt32LE(off, 42);
    parts.push(lh, nameB, data); central.push(ch, nameB); off += 30 + nameB.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, end]);
}
const demo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'demos', 'pic_programmer');
const files = Object.fromEntries(['pic_programmer.kicad_pro', 'pic_programmer.kicad_sch', 'pic_sockets.kicad_sch', 'pic_programmer.kicad_pcb'].map((f) => [f, fs.readFileSync(path.join(demo, f), 'utf8')]));
const matchOnly = process.env.MATCH_ONLY === '1';
if (matchOnly) {
  const parts = { R1: ['10K', 'Resistor_SMD:R_0603_1608Metric'], C1: ['100nF', 'Capacitor_SMD:C_0402_1005Metric'] };
  const sheet = 'pic_programmer.kicad_sch';
  files[sheet] = files[sheet].replace(/^\t\(symbol\s.*?^\t\)/gms, symbol => {
    const part = parts[symbol.match(/\(property "Reference" "([^"]+)"/)?.[1]];
    if (!part) return symbol;
    return symbol.replace(/\(property "Value" "[^"]*"/, '(property "Value" "' + part[0] + '"')
      .replace(/\(property "Footprint" "[^"]*"/, '(property "Footprint" "' + part[1] + '"');
  });
}

const mkUser = async (ghId, login, name) => (await db.query(
  `INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3) ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`, [ghId, login, name])).rows[0].id;
const danaId = await mkUser(9301, 'ui-dana', 'Dana'), samId = await mkUser(9302, 'ui-sam', 'Sam');
if (!matchOnly) {
  for (const id of [danaId, samId]) { await db.query('DELETE FROM part_libraries WHERE owner_id = $1', [id]); await db.query('DELETE FROM vendor_keys WHERE user_id = $1', [id]); }
  await db.query('DELETE FROM projects WHERE owner_id = $1', [danaId]);
}
const dana = mintJwt(danaId, 'ui-dana'), sam = mintJwt(samId, 'ui-sam');
const fd = new FormData(); fd.append('name', 'PIC programmer'); fd.append('archive', new Blob([zip(files)]), 'p.zip');
const proj = await (await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${dana}` }, body: fd })).json();
const docId = (p) => proj.docs.find((d) => d.path === p).docId;
const SCH = docId('pic_programmer.kicad_sch'), PCB = docId('pic_programmer.kicad_pcb');
await db.query(`INSERT INTO permissions (project_id, user_id, role) VALUES ($1, $2, 'editor')`, [proj.projectId, samId]);

const browser = await chromium.launch();
const open = async (jwt, scale) => {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: scale, acceptDownloads: true });
  await ctx.addCookies([{ name: 'kc_session', value: jwt, url: BASE }]);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { console.log('PAGE ERROR:', e.message.slice(0, 300)); fail++; });
  return page;
};
const A = await open(dana, 2), B = await open(sam, 1);
const items = (page) => page.evaluate(() => window.CollabApp.getState().document.items.map((i) => ({ ref: i.ref, value: i.value, lib: i.lib, id: i.id })));
const goDoc = async (page, doc) => { await page.goto(`${BASE}/p/${proj.projectId}/edit?doc=${doc}`); await page.waitForFunction(() => window.CollabApp && window.CollabApp.getState().document.hasDoc && window.CollabApp.getState().document.items.length > 0); await page.waitForTimeout(800); };
const openDialog = async (page, entry = 'Add Part from Vendor...') => { await page.click('[data-menu="tools"] > button'); await page.getByText(entry, { exact: true }).click(); await page.waitForSelector('#kp-dialog .kp-tab.on'); await page.waitForTimeout(300); };
const search = async (page, q) => { await page.fill('#kp-q', q); await page.keyboard.press('Enter'); await page.waitForFunction(() => document.querySelector('#kp-results tr.kp-row') || document.querySelector('#kp-results .kp-empty b')); };
const pick = async (page, vendorId) => { await page.click(`#kp-results tr.kp-row[data-id="${vendorId}"], #kp-items tr.kp-row[data-id="${vendorId}"]`); await page.waitForFunction((id) => { const t = document.querySelector('#kp-side .kp-mono'); return t && t.textContent === id && !document.querySelector('#kp-side .kp-spin'); }, vendorId); await page.waitForTimeout(250); };
/** Choose an option of a select, which the editor shows as its themed <k-select>. */
const choose = (page, sel, value) => page.evaluate(([s, v]) => { const el = document.querySelector(s); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }, [sel, value]);
/** Does a canvas hold more than its background? */
const drawn = (page, sel) => page.evaluate((s) => { const c = document.querySelector(s); if (!c) return false; const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; const seen = new Set(); for (let i = 0; i < d.length; i += 16) seen.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]); return seen.size > 2; }, sel);

// Cold chooser on the second client. Hold LCSC until the other two rows are on screen,
// so their position is checked across real separate paints, independent of network timing.
async function chooserChecks(page) {
  const query = 'testpart';
  const symbol = '(symbol "TESTPART" (property "Reference" "U") (property "Value" "TESTPART") (symbol "TESTPART_0_1" (rectangle (start -4 3) (end 4 -3) (stroke (width 0.25) (type default)) (fill (type background)))))';
  const libraries = /\/api\/libs\/symbols(?:\/.*)?$/;
  await page.route(libraries, route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/symbols')) return route.fulfill({ json: { ref: 'fixture', libraries: [{ name: 'Test', description: 'Chooser test' }] } });
    if (path.endsWith('/Test')) return route.fulfill({ json: { symbols: [{ n: 'TESTPART', r: 'U', u: 1, d: 'Local match', k: '' }] } });
    return route.fulfill({ json: { libId: 'Test:TESTPART', symbol, parents: [] } });
  });
  const offers = [
    { vendor: 'digikey', vendor_name: 'DigiKey', vendor_id: 'T-ND', mpn: 'TESTPART-DK', assembly: '' },
    { vendor: 'lcsc', vendor_name: 'LCSC', vendor_id: 'C1', mpn: 'TESTPART-B', assembly: 'basic' },
    { vendor: 'lcsc', vendor_name: 'LCSC', vendor_id: 'C2', mpn: 'TESTPART-E', assembly: 'extended' },
  ].map(p => ({ ...p, prices: [], stock: 100, manufacturer: 'Fixture', package: '0603', description: 'Fixture part' }));
  const partUrl = '**/api/parts/part?*', searchUrl = '**/api/parts/search?*', vendorsUrl = '**/api/parts/vendors';
  const settingsUrl = '**/api/parts/sources';
  let hidden = [], writes = 0;
  await page.route(settingsUrl, route => {
    if (route.request().method() === 'PUT') {
      hidden = route.request().postDataJSON().hidden;
      writes++;
    }
    return route.fulfill({ json: { hidden } });
  });
  const vendors = ['lcsc', 'digikey', 'mouser', 'farnell'].map(id => ({ id, configured: true }));
  await page.route(vendorsUrl, route => route.fulfill({ json: { vendors } }));
  await page.route(partUrl, route => {
    const id = new URL(route.request().url()).searchParams.get('id');
    const part = offers.find(p => p.vendor_id === id);
    if (!part) return route.continue();
    return route.fulfill({ json: { ...part, fields: {}, cad: { symbol: { name: part.mpn, lib_id: 'Test:TESTPART', sexpr: symbol } } } });
  });
  const requests = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(searchUrl, async route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get('chooser') !== '1') return route.continue();
    const vendor = params.get('vendor'), assembly = params.get('assembly');
    requests.push(vendor + (assembly ? '/' + assembly : ''));
    if (vendor === 'lcsc') await gate;
    // Deliberately include both classes so a stale/broader reply cannot sneak past the UI filter.
    const results = offers.filter(p => (vendor === 'all' || p.vendor === vendor) && params.get('q') === query);
    await route.fulfill({ json: { results, errors: [] } });
  });
  const dialog = page.locator('.klib-dialog[data-kind="symbol"]'), input = dialog.locator('.klib-filter input');
  const row = vendor => dialog.locator(`.klib-row:has([data-origin="${vendor}"])`);
  const filters = dialog.locator('.klib-source-filters');
  const disclosure = filters.locator('button[aria-expanded]');
  const visibleFilters = async expanded => await disclosure.getAttribute('aria-expanded') === String(expanded) &&
    await filters.locator('input[type=checkbox]:visible').count() === (expanded ? 8 : 0);
  const inline = id => filters.locator(`input[value="${id}"]`);
  async function setShown(id, shown) {
    if (await inline(id).isChecked() === shown) return;
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/parts/sources') && r.request().method() === 'PUT'),
      inline(id).setChecked(shown),
    ]);
    check('inline filter saves ' + id + ' ' + (shown ? 'on' : 'off'), hidden.includes(id) !== shown);
  }
  const fits = () => filters.evaluate(el => {
    const rect = el.getBoundingClientRect(), left = el.closest('.klib-left');
    return left.querySelector('.klib-search').getBoundingClientRect().bottom <= rect.top + 1 &&
      left.querySelector('.klib-head').getBoundingClientRect().top >= rect.bottom - 1 &&
      el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1 &&
      [...el.querySelectorAll('label')].every(label => {
        const box = label.getBoundingClientRect();
        return box.width > 0 && box.left >= rect.left - 1 && box.right <= rect.right + 1;
      });
  });
  const position = async locator => locator.evaluate(el => [el.dataset.i, el.getBoundingClientRect().y].join('/'));
  try {
    await page.keyboard.press('Escape');
    await page.mouse.move(700, 450);
    await page.keyboard.press('a');
    await page.keyboard.type(query);
    check('A followed immediately by typing keeps every character in Choose Symbol', await input.inputValue() === query && await input.evaluate(el => el === document.activeElement));
    await row('official').waitFor();
    await row('digikey').waitFor();
    const local = await position(row('official')), dk = await position(row('digikey'));
    check('all source and assembly filters are visible between search and the column headings',
      await visibleFilters(true) && await fits());
    for (const shown of [false, true]) await setShown('lcsc', shown);
    release();
    await row('lcsc').nth(1).waitFor();
    check('toggling a pending supplier reuses the in-flight search and cached empty replies',
      requests.sort().join() === 'digikey,farnell,lcsc,mouser', requests.join());
    check('late LCSC hits leave the selected library item and earlier DigiKey hit in place',
      await position(row('official')) === local && await position(row('digikey')) === dk && await row('official').evaluate(el => el.classList.contains('sel')));
    await page.waitForFunction(() => {
      const c = document.querySelector('.klib-pane-main canvas');
      const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      return new Uint32Array(data.buffer).some((p, _, colors) => p !== colors[0]);
    });
    await shot(page, '00-chooser-arrivals');

    const split = dialog.locator('.klib-split');
    const start = await split.boundingBox(), pane = await dialog.locator('.klib-main').boundingBox();
    for (const x of [pane.x + 300, start.x]) {
      const r = await split.boundingBox();
      await page.mouse.move(r.x + 2, r.y + 20);
      await page.mouse.down();
      await page.mouse.move(x, r.y + 20);
      await page.mouse.up();
      if (x !== start.x) {
        check('all filters fit at the minimum tree width', (await filters.boundingBox()).width <= 321 && await fits());
        await shot(page, '00-chooser-narrow');
      }
    }

    requests.length = 0;
    for (const shown of [false, true]) {
      await dialog.locator('.klib-row.lib').filter({ hasText: 'Vendors (' }).click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Show in Search' }).hover();
      await page.getByRole('menuitem', { name: 'LCSC', exact: true }).click();
      await row('lcsc').first().waitFor({ state: shown ? 'visible' : 'hidden' });
      check('Show in Search updates the inline LCSC checkbox', await inline('lcsc').isChecked() === shown);
    }
    check('Show in Search updates the vendor source without fetching again', !requests.length, requests.join());

    async function sources(ids, assembly) {
      requests.length = 0;
      // Enable replacements before hiding the last vendor or assembly class.
      for (const id of ids) await setShown(id, true);
      for (const id of ['kicad', 'lcsc', 'digikey', 'mouser', 'farnell']) if (!ids.includes(id)) await setShown(id, false);
      if (ids.length === 1) check('the last selected supplier cannot be unchecked', await inline(ids[0]).isDisabled() && await inline(ids[0]).isChecked());
      if (ids.includes('lcsc')) {
        const before = writes;
        await inline(assembly).check();
        for (const id of ['basic', 'preferred', 'extended']) if (id !== assembly) await inline(id).uncheck();
        check('assembly class changes stay local and keep at least one class', writes === before && await inline(assembly).isDisabled());
      } else check('DigiKey alone disables the LCSC assembly filters', await inline('basic').isDisabled());
      const wanted = offers.filter(p => ids.includes(p.vendor) && (p.vendor !== 'lcsc' || p.assembly === assembly)).map(p => p.mpn).sort();
      await page.waitForFunction(names => {
        const rows = document.querySelectorAll('.klib-rows .klib-row:not(.lib)');
        return rows.length === names.length && names.every(name => [...rows].some(r => r.textContent.includes(name)));
      }, wanted);
      check('chooser filters existing results locally for ' + ids.join(', ') + (assembly ? ' / ' + assembly : ''),
        !requests.length && await input.inputValue() === query, requests.join());
      if (assembly) await shot(page, '00-chooser-' + ids.join('-') + '-' + assembly);
    }
    await sources(['digikey']);
    await sources(['lcsc'], 'basic');
    await sources(['lcsc', 'digikey'], 'extended');
    await sources(['lcsc', 'digikey'], 'basic');
    const before = writes, top = (await dialog.locator('.klib-head').boundingBox()).y;
    await disclosure.click();
    check('collapsing filters gives space back to the tree', await visibleFilters(false) &&
      (await dialog.locator('.klib-head').boundingBox()).y < top);
    check('collapsed summary shows the active suppliers and LCSC class',
      await filters.locator('.klib-source-summary').innerText() === 'LCSC, DigiKey · Basic');
    await shot(page, '00-chooser-collapsed');
    await disclosure.press('Space');
    check('Space reopens filters with the same choices', await visibleFilters(true) &&
      await inline('lcsc').isChecked() && await inline('digikey').isChecked() && !await inline('mouser').isChecked() &&
      await inline('basic').isChecked() && !await inline('extended').isChecked());
    check('toggling the section preserves the query and matches without saving or searching again',
      await input.inputValue() === query && await row('digikey').count() === 1 && await row('lcsc').count() === 1 &&
      (await row('lcsc').innerText()).includes('TESTPART-B') && writes === before && !requests.length, requests.join());
    await sources(['digikey']);
    await input.fill('otherpart');
    await page.waitForRequest(req => req.url().includes('/api/parts/search?') && new URL(req.url()).searchParams.get('q') === 'otherpart');
    await row('digikey').waitFor({ state: 'hidden' });
    check('a new chooser query searches only enabled suppliers', requests.join() === 'digikey', requests.join());
    await input.fill('');
    for (const id of ['kicad', 'lcsc', 'mouser', 'farnell']) await setShown(id, true);
    await disclosure.press('Enter');
    check('Enter collapses filters without accepting the dialog', await visibleFilters(false));
    await dialog.locator('.klib-cancel').click();
    const farnell = vendors.find(v => v.id === 'farnell');
    farnell.configured = false;
    await page.keyboard.press('a');
    check('filters stay collapsed when reopening Choose Symbol', await visibleFilters(false));
    await disclosure.click();
    await filters.locator('input[value="farnell"]:disabled').waitFor();
    check('an unconfigured supplier is disabled and unchecked', !await inline('farnell').isChecked());
    await dialog.locator('.klib-cancel').click();
    farnell.configured = true;
    await page.keyboard.press('a');
    check('filters stay expanded after reopening again', await visibleFilters(true));
    await dialog.locator('.klib-cancel').click();
    await page.keyboard.press('Escape');
    await openDialog(page);
    await page.fill('#kp-q', query);
    await page.click('#kp-vendor');
    const panel = page.locator('dialog.part-filters[open]');
    const box = id => panel.locator(`input[value="${id}"]`);
    await box('all').uncheck();
    check('Vendor Parts requires at least one source', await panel.locator('.primary').isDisabled());
    await box('digikey').check();
    await box('lcsc').check();
    await box('preferred').uncheck();
    await box('extended').uncheck();
    requests.length = 0;
    await panel.locator('.primary').click();
    await page.waitForSelector('#kp-results tr[data-id="C1"]');
    check('Vendor Parts requests DigiKey and Basic LCSC together',
      requests.sort().join() === 'digikey,lcsc/basic' && await page.locator('#kp-results tr.kp-row').count() === 2 &&
      await page.locator('#kp-results tr[data-id="T-ND"]').count() === 1, requests.join());
    await shot(page, '00-vendor-parts-filtered');
    async function toggleVendor(id, shown, count) {
      await page.click('#kp-vendor');
      await box(id).setChecked(shown);
      await panel.locator('.primary').click();
      await page.waitForFunction(n => document.querySelectorAll('#kp-results tr.kp-row').length === n, count);
    }
    requests.length = 0;
    await toggleVendor('digikey', false, 1);
    await toggleVendor('digikey', true, 2);
    check('Vendor Parts hides and restores cached suppliers without searching', !requests.length, requests.join());
    await toggleVendor('extended', true, 3);
    await toggleVendor('basic', false, 2);
    check('widening a restricted assembly search asks LCSC once, subsequent narrowing is local',
      requests.join() === 'lcsc' && await page.locator('#kp-results tr[data-id="C2"]').count() === 1, requests.join());
    requests.length = 0;
    await page.click('#kp-vendor');
    await panel.locator('.ghost').click();
    await panel.locator('.primary').click();
    await page.waitForSelector('#kp-results tr[data-id="C1"]');
    check('enabling more vendors fetches only missing suppliers',
      requests.sort().join() === 'farnell,mouser', requests.join());
    requests.length = 0;
    await page.click('#kp-go');
    await page.waitForSelector('#kp-results tr[data-id="C2"]');
    await toggleVendor('lcsc', false, 1);
    await toggleVendor('lcsc', true, 3);
    check('a combined search is reused across supplier toggles', requests.join() === 'all', requests.join());
    await page.click('.kp-x');
  } finally {
    release();
    await page.unroute(libraries); await page.unroute(partUrl); await page.unroute(searchUrl); await page.unroute(vendorsUrl); await page.unroute(settingsUrl);
  }
}
async function matchChecks(page) {
  // Both searches get the same mixed reply. A cheaper Extended part, unrelated
  // parts and insufficient stock must not displace the in-stock Basic part.
  const resistor = { vendor: 'lcsc', vendor_name: 'LCSC', manufacturer: 'Fixture', assembly: 'basic', stock: 250, lifecycle: 'Active',
    package: '0603', description: '10KΩ 1% chip resistor', prices: [{ qty: 1, price: 0.02, currency: 'USD' }] };
  const offers = [
    { ...resistor, vendor_id: 'C900001', mpn: 'R0805', package: '0805' },
    { ...resistor, vendor_id: 'C900002', mpn: 'R1K', description: '1KΩ chip resistor' },
    { ...resistor, vendor_id: 'C900003', mpn: 'R-SHORT', stock: 1 },
    { ...resistor, vendor_id: 'C900004', mpn: 'R-DK', vendor: 'digikey', vendor_name: 'DigiKey' },
    { ...resistor, vendor_id: 'C900005', mpn: 'R0603-10K-E', assembly: 'extended', prices: [{ qty: 1, price: 0.01, currency: 'USD' }] },
    { ...resistor, vendor_id: 'C900006', mpn: 'R0603-10K-B' },
    { ...resistor, vendor_id: 'C900007', mpn: 'C0402-100N', package: '0402', description: '100nF 16V ceramic capacitor' },
  ];
  const requests = [];
  await page.route('**/api/parts/search?*', route => {
    const params = new URL(route.request().url()).searchParams;
    requests.push(params);
    const q = params.get('q');
    return route.fulfill({ json: { results: ['10KΩ 0603', '100nF 0402'].includes(q) ? offers : [], errors: [] } });
  });
  await page.route('**/api/parts/part?*', route => {
    const id = new URL(route.request().url()).searchParams.get('id');
    return route.fulfill({ json: { ...offers.find(p => p.vendor_id === id), fields: {} } });
  });
  const symbols = () => page.evaluate(() => {
    const K = window.KiCadCanvas, rows = [...window.CollabEditor.kdoc.items.values()].filter(i => i.kind === 'symbol' && ['C1', 'R1'].includes(i.ref));
    return Object.fromEntries(rows.map(i => [i.ref, Object.fromEntries(K.kids(i.node, 'property').map(p => [K.str(p[1]), K.str(p[2])]))]));
  });
  const depth = () => page.evaluate(() => window.CollabApp.getState().undo.undo);
  const edits = async () => (await db.query('SELECT count(*) AS n FROM ops WHERE doc_id = $1', [SCH])).rows[0].n;
  await goDoc(page, SCH);
  const initial = await symbols(), undo = await depth(), writes = await edits();
  await openDialog(page, 'Bill of Materials with Vendor Prices...');
  await page.fill('#kp-boards', '2');
  check('BOM offers Auto Match LCSC', await page.locator('#kp-bom-match').innerText() === 'Auto Match LCSC');
  const review = async () => { await page.click('#kp-bom-match'); await page.waitForSelector('#kp-match-apply'); };
  await review();
  check('BOM matching searches only LCSC for the chip values and sizes',
    requests.every(p => p.get('vendor') === 'lcsc' && !/^220uF|^22uF/.test(p.get('q'))) &&
    ['10KΩ 0603', '100nF 0402'].every(q => requests.some(p => p.get('q') === q)));
  const apply = page.locator('#kp-match-apply'), picker = 'k-select[aria-label="Part for R1"]';
  const choices = await page.locator(picker + ' option').allTextContents();
  check('only eligible alternatives remain, with Basic first', choices.length === 2 && choices[0].includes('C900006') && choices[1].includes('C900005') &&
    await page.locator('#kp-matches tbody input:checked').count() === 2 && await apply.innerText() === 'Apply 2 matches', choices.join(', '));
  await page.click('#kp-match-cancel');
  await page.waitForSelector('#kp-bom-match:enabled');
  check('cancel leaves both symbols, undo stack and saved operations unchanged',
    isDeepStrictEqual(await symbols(), initial) && await depth() === undo && await edits() === writes);
  await review();
  const all = page.getByLabel('Select all matches'), cap = page.getByLabel('Assign C1', { exact: true });
  await cap.uncheck();
  check('a single line can be excluded', await apply.innerText() === 'Apply 1 match' && await all.evaluate(el => el.indeterminate));
  await all.click(); await all.uncheck();
  check('selecting no matches disables Apply', await apply.isDisabled());
  await all.check();
  await choose(page, picker, '1');
  const row = page.locator('#kp-matches tr').filter({ has: page.locator(picker) });
  check('choosing the Extended resistor updates assembly and price', /extended/i.test(await row.innerText()) && (await row.innerText()).includes('$0.01'));
  await shot(page, 'match-review');
  await apply.click();
  await page.waitForSelector('#kp-bom tr[data-id="C900005"]');
  await page.waitForSelector('#kp-bom tr[data-id="C900007"]');
  const saved = await symbols();
  check('one edit assigns both reviewed choices and their manufacturer fields', await depth() === undo + 1 &&
    saved.R1.LCSC === 'C900005' && saved.R1.MPN === 'R0603-10K-E' && saved.C1.LCSC === 'C900007' && saved.C1.MPN === 'C0402-100N' &&
    saved.R1.Manufacturer === 'Fixture' && saved.C1.Manufacturer === 'Fixture');
  await shot(page, 'match-applied');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#kp-bom-jlc')]);
  const csv = fs.readFileSync(await download.path(), 'utf8').split(/\r?\n/);
  check('the JLCPCB CSV uses the selected LCSC numbers and original footprints', csv[0] === 'Comment,Designator,Footprint,LCSC Part #' &&
    csv.includes('10K,R1,R_0603_1608Metric,C900005') && csv.includes('100nF,C1,C_0402_1005Metric,C900007') && !csv.some(l => l.includes('C900006')));
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.CollabEditor.api.undoLast());
  const restored = await symbols(), restoredDepth = await depth();
  check('one undo restores both original sets of symbol fields', restoredDepth === undo && isDeepStrictEqual(restored, initial), JSON.stringify({ restoredDepth, undo, restored, initial }));
}

if (matchOnly) {
  try { await matchChecks(A); }
  catch (e) { await shot(A, 'match-error'); throw e; }
} else {
  await goDoc(B, SCH);
  await chooserChecks(B);
}
if (matchOnly || process.env.CHOOSER_ONLY === '1') {
  await browser.close(); await db.end();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

// ---------------------------------------------------------------- schematic: search, look, place
await goDoc(A, SCH);
const before = (await items(A)).length;
await A.click('[data-menu="tools"] > button');
check('the Tools menu offers vendor parts and part libraries', await A.getByText('Add Part from Vendor...', { exact: true }).isVisible() && await A.getByText('Part Libraries...', { exact: true }).isVisible());
await shot(A, '01-tools-menu');
await A.getByText('Add Part from Vendor...', { exact: true }).click(); await A.waitForSelector('#kp-dialog');
// the dialog takes the keyboard: typing straight away goes to the search field, not to the editor's hotkeys
await A.waitForTimeout(150); await A.keyboard.type('pa');
check('typing right after it opens lands in the search field and runs no editor hotkey', await A.inputValue('#kp-q') === 'pa' && await A.evaluate(() => window.CollabApp.getState().tool.current === 'select' && !document.querySelector('.klib-dialog')), await A.inputValue('#kp-q'));
await search(A, 'STM32F103C8T6');
const firstRow = await A.locator('#kp-results tr.kp-row').first().innerText();
check('searching finds the part at LCSC with stock and price', /STM32F103C8T6/.test(firstRow) && /C8734/.test(firstRow) && /\$\d/.test(firstRow) && /LQFP-48/.test(firstRow), firstRow.replace(/\s+/g, ' '));
await pick(A, 'C8734');
check('the part opens with its symbol and footprint drawn', await drawn(A, '#kp-sym') && await drawn(A, '#kp-fp'));
check('… and says what they are', /48 pins/.test(await A.locator('.kp-views').innerText()) && /48 pads/.test(await A.locator('.kp-views').innerText()));
await shot(A, '02-search-part');
await A.click('#kp-sym'); await A.waitForSelector('#kp-zoom-canvas'); await A.waitForTimeout(200);
check('a preview enlarges to read the pin names', await drawn(A, '#kp-zoom-canvas'));
await shot(A, '03-symbol-enlarged');
await A.click('.kp-zoom');
check('the button places a symbol in the schematic editor', (await A.locator('#kp-place').innerText()) === 'Place Symbol' && await A.locator('#kp-place').isEnabled());
await A.click('#kp-place');
check('placing closes the dialog', await A.locator('#kp-dialog').count() === 0);
await A.mouse.move(1180, 250); await A.waitForTimeout(150); await A.mouse.move(1215, 262); await A.waitForTimeout(300);
await shot(A, '04-symbol-on-cursor');
await A.mouse.click(1215, 262); await A.waitForTimeout(600); await A.keyboard.press('Escape'); await A.waitForTimeout(400);
const mine = (await items(A)).filter((i) => i.lib === 'LCSC:STM32F103C8T6');
check('the symbol is in the schematic', (await items(A)).length === before + 1 && mine.length === 1 && mine[0].value === 'STM32F103C8T6', JSON.stringify(mine));
await shot(A, '05-symbol-placed');
await B.waitForFunction(() => window.CollabApp.getState().document.items.some((i) => i.lib === 'LCSC:STM32F103C8T6'), null, { timeout: 8000 }).catch(() => {});
const theirs = (await items(B)).filter((i) => i.lib === 'LCSC:STM32F103C8T6');
check('the other person sees it arrive, with the same id', theirs.length === 1 && theirs[0].id === mine[0]?.id, JSON.stringify(theirs));
await shot(B, '06-symbol-on-the-other-client');
const op = (await db.query(`SELECT changes::text AS c FROM ops WHERE doc_id = $1 ORDER BY seq DESC LIMIT 1`, [SCH])).rows[0].c;
check('the op carries the library symbol and the vendor fields', op.includes('LCSC:STM32F103C8T6') && op.includes('lib_symbols') && op.includes('\\"LCSC\\" \\"C8734\\"') && op.includes('\\"MPN\\" \\"STM32F103C8T6\\"') && op.includes('LCSC:LQFP-48_L7.0-W7.0-P0.50-LS9.0-BL'));

// ---------------------------------------------------------------- recently used parts
await openDialog(A);
await A.waitForSelector('#kp-recent tr.kp-row', { timeout: 8000 }).catch(() => {});
check('the dialog lists the part just placed under Recently used', await A.locator('#kp-recent tr.kp-row[data-id="C8734"]').count() === 1, await A.locator('#kp-results').innerText().catch(() => ''));
await shot(A, '06a-recently-used');
await A.click('#kp-recent tr.kp-row[data-id="C8734"]').catch(() => {});
await A.waitForFunction(() => { const t = document.querySelector('#kp-side .kp-mono'); return t && t.textContent === 'C8734'; }, null, { timeout: 8000 }).catch(() => {});
check('a recent part opens like a search hit', (await A.locator('#kp-place').count()) === 1);
await A.keyboard.press('Escape'); await A.waitForTimeout(300);
// Place Symbols with an empty search box: the Vendors group lists the recent parts
await A.evaluate(() => window.KiCadLibrary && window.KiCadLibrary.chooseSymbol ? void window.KiCadLibrary.chooseSymbol({}) : null).catch(() => {});
if (!(await A.locator('.klib-dialog').count())) { await A.mouse.move(700, 450); await A.keyboard.press('a'); }
await A.waitForSelector('.klib-dialog', { timeout: 8000 }).catch(() => {});
await A.fill('.klib-dialog input[type=search], .klib-dialog .klib-filter input', '').catch(() => {});
await A.waitForFunction(() => [...document.querySelectorAll('.klib-dialog .klib-row')].some((r) => /^Vendors \(LCSC/.test(r.textContent || '')), null, { timeout: 10000 }).catch(() => {});
const vendorRow = A.locator('.klib-dialog .klib-row', { hasText: 'Vendors (LCSC' }).first();
check('with an empty search the chooser shows the Vendors group', await vendorRow.count() === 1);
await vendorRow.click().catch(() => {}); await A.keyboard.press('ArrowRight').catch(() => {}); await A.waitForTimeout(400);
if (!(await A.locator('.klib-dialog .klib-row', { hasText: 'STM32F103C8T6' }).count())) { await vendorRow.dblclick().catch(() => {}); await A.waitForTimeout(400); }
check('… holding the part placed lately', await A.locator('.klib-dialog .klib-row', { hasText: 'STM32F103C8T6' }).count() >= 1, await A.locator('.klib-dialog .klib-rows').innerText().catch(() => ''));
await shot(A, '06b-chooser-recent');
await A.keyboard.press('Escape'); await A.waitForTimeout(300);

// ---------------------------------------------------------------- save to a library
await openDialog(A); await search(A, 'C25804');
await A.waitForFunction(() => { const t = document.querySelector('#kp-side .kp-mono'); return t && t.textContent === 'C25804'; });
check('searching an LCSC number opens that part straight away', /0603WAF1002T5E/.test(await A.locator('#kp-part-title').innerText()));
await choose(A, '#kp-add', '+'); await A.waitForSelector('#kp-ask-input'); await shot(A, '06b-new-library'); await A.fill('#kp-ask-input', 'Motor Board'); await A.click('#kp-ask-ok'); await A.waitForFunction(() => [...document.querySelectorAll('#kp-add option')].some((o) => o.textContent === 'Motor Board'));
check('the part is saved to a new library', (await db.query(`SELECT i.vendor, i.vendor_id, i.mpn FROM part_library_items i JOIN part_libraries l ON l.id = i.library_id WHERE l.owner_id = $1`, [danaId])).rows.map((r) => `${r.vendor}:${r.vendor_id}:${r.mpn}`).join() === 'lcsc:C25804:0603WAF1002T5E');
await search(A, 'C165948'); await A.waitForFunction(() => { const t = document.querySelector('#kp-side .kp-mono'); return t && t.textContent === 'C165948' && !document.querySelector('#kp-side .kp-spin'); });
const libId = (await db.query(`SELECT id FROM part_libraries WHERE owner_id = $1`, [danaId])).rows[0].id;
await choose(A, '#kp-add', libId); await A.waitForTimeout(500);
await search(A, 'STM32F103C8T6'); await pick(A, 'C8734'); await choose(A, '#kp-add', libId); await A.waitForTimeout(500);
await A.click('.kp-tab[data-tab="libraries"]'); await A.waitForSelector('#kp-items tr.kp-row');
check('My Libraries lists the three saved parts', await A.locator('#kp-items tr.kp-row').count() === 3 && /Motor Board/.test(await A.locator('#kp-libname').innerText()));
await pick(A, 'C165948');
check('a saved part opens with its drawings', await drawn(A, '#kp-sym') && await drawn(A, '#kp-fp'));
await shot(A, '07-library');
await A.click('#kp-share'); await A.waitForSelector('#kp-unshare');
check('the library is shared with the project', /shared with PIC programmer/.test(await A.locator('#kp-libname').innerText()));
const [download] = await Promise.all([A.waitForEvent('download'), A.click('#kp-export')]);
const zipPath = await download.path(); const zipBytes = fs.readFileSync(zipPath);
check('the library downloads as a KiCad library zip', download.suggestedFilename() === 'Motor_Board.zip' && zipBytes.includes(Buffer.from('Motor_Board.kicad_sym')) && zipBytes.includes(Buffer.from('Motor_Board.pretty/R0603.kicad_mod')) && zipBytes.includes(Buffer.from('Motor_Board.3dshapes/R0603.step')), download.suggestedFilename());
await A.keyboard.press('Escape');

// ---------------------------------------------------------------- bill of materials
await openDialog(A, 'Bill of Materials with Vendor Prices...'); await A.waitForSelector('#kp-bom tr.kp-row');
await A.waitForFunction(() => !document.querySelector('#kp-bom .kp-spin'));
const stmRow = await A.locator('#kp-bom tr.kp-row[data-id="C8734"]').innerText();
check('the BOM lists the placed vendor part with its stock and price', /STM32F103C8T6/.test(stmRow) && /212,539/.test(stmRow) && /\$1\.41/.test(stmRow), stmRow.replace(/\s+/g, ' '));
const sum1 = await A.locator('#kp-bom-sum').innerText();
check('… and totals the whole design, both sheets', /\d+ parts in \d+ lines on 2 sheets · 1 with a vendor part · \$1\.41 for one board/.test(sum1), sum1);
await A.fill('#kp-boards', '100'); await A.waitForFunction(() => /100 boards/.test(document.querySelector('#kp-bom-sum').textContent));
const stm100 = await A.locator('#kp-bom tr.kp-row[data-id="C8734"]').innerText();
check('100 boards use the price break for 100', /\$1\.09/.test(stm100) && /\$108\.54/.test(stm100), stm100.replace(/\s+/g, ' '));
await A.fill('#kp-boards', '1'); await A.waitForFunction(() => /one board/.test(document.querySelector('#kp-bom-sum').textContent));
// a line without a vendor part: find one and assign it
const line = A.locator('#kp-bom tr.kp-nopart').first(); const lineRefs = await line.locator('td').first().getAttribute('title');
await line.locator('.kp-find').click(); await A.waitForSelector('#kp-q');
await search(A, 'C25804'); await A.waitForFunction(() => { const t = document.querySelector('#kp-side .kp-mono'); return t && t.textContent === 'C25804' && !document.querySelector('#kp-side .kp-spin'); });
check('finding a part for a line offers to assign it', /^Assign to /.test(await A.locator('#kp-assign').innerText()));
await shot(A, '07b-assign');
await A.click('#kp-assign'); await A.waitForSelector('#kp-bom tr.kp-row[data-id="C25804"]'); await A.waitForFunction(() => !document.querySelector('#kp-bom .kp-spin'));
const rRow = await A.locator('#kp-bom tr.kp-row[data-id="C25804"]');
check('the assigned line now has the part', (await rRow.locator('td').first().getAttribute('title')) === lineRefs && /0603WAF1002T5E/.test(await rRow.innerText()), await rRow.innerText());
const asgOp = (await db.query(`SELECT changes::text AS c FROM ops WHERE doc_id = $1 ORDER BY seq DESC LIMIT 1`, [SCH])).rows[0].c;
check('the op writes quoted, hidden fields onto each symbol', asgOp.includes('"MODIFIED"') && asgOp.includes('(property \\"LCSC\\" \\"C25804\\"') && asgOp.includes('(property \\"MPN\\" \\"0603WAF1002T5E\\"') && asgOp.includes('(hide yes)') && (asgOp.match(/"MODIFIED"/g) || []).length === lineRefs.split(', ').length);
await B.waitForTimeout(800);
const bFields = await B.evaluate((ref) => { const K = window.KiCadCanvas, it = [...window.CollabApp.getState().document.items].find((i) => i.ref === ref); return it ? 1 : 0; }, lineRefs.split(', ')[0]);
check('the other person still has those symbols', bFields === 1);
await shot(A, '07c-bom');
const [jlc] = await Promise.all([A.waitForEvent('download'), A.click('#kp-bom-jlc')]);
const jlcText = fs.readFileSync(await jlc.path(), 'utf8');
check('the JLCPCB BOM downloads with the LCSC numbers', /-jlcpcb-bom\.csv$/.test(jlc.suggestedFilename()) && jlcText.startsWith('Comment,Designator,Footprint,LCSC Part #') && /STM32F103C8T6,U[?\d]+,[^,]*,C8734/.test(jlcText) && jlcText.includes(',C25804'), jlcText.slice(0, 200));
const [full] = await Promise.all([A.waitForEvent('download'), A.click('#kp-bom-csv')]);
check('the full BOM downloads with prices', fs.readFileSync(await full.path(), 'utf8').includes('LCSC,C8734,STM32F103C8T6'));
await A.keyboard.press('Escape');

// ---------------------------------------------------------------- board: place a footprint from the library
await goDoc(A, PCB); await goDoc(B, PCB);
const fpBefore = (await items(A)).length;
await openDialog(A, 'Part Libraries...'); await A.waitForSelector('#kp-items tr.kp-row', { timeout: 6000 }).catch(async (e) => { await A.screenshot({ path: '/tmp/uitest/dbg.png' }); console.log(await A.locator('#kp-dialog').innerText()); throw e; }); await pick(A, 'C165948');
check('on a board the button places a footprint', (await A.locator('#kp-place').innerText()) === 'Place Footprint' && await A.locator('#kp-place').isEnabled());
await A.click('#kp-fp'); await A.waitForSelector('#kp-zoom-canvas'); await A.waitForTimeout(200); await shot(A, '08-footprint-enlarged'); await A.click('.kp-zoom');
await A.click('#kp-place');
await A.mouse.move(600, 300); await A.waitForTimeout(100); await A.mouse.move(640, 330); await A.waitForTimeout(250);
check('the footprint rides on the cursor before the click', (await items(A)).length === fpBefore);
await shot(A, '09-footprint-on-cursor');
await A.mouse.click(640, 330); await A.waitForTimeout(700);
const fpMine = (await items(A)).filter((i) => i.lib === 'Motor_Board:USB-C_SMD-TYPE-C-31-M-12_1');
check('the footprint is on the board, named from the library, with KiCad\'s placeholder reference', (await items(A)).length === fpBefore + 1 && fpMine.length === 1 && fpMine[0].ref === 'REF**', JSON.stringify(fpMine));
await shot(A, '10-footprint-placed');
await B.waitForFunction(() => window.CollabApp.getState().document.items.some((i) => (i.lib || '').startsWith('Motor_Board:')), null, { timeout: 8000 }).catch(() => {});
const fpTheirs = (await items(B)).filter((i) => i.lib === 'Motor_Board:USB-C_SMD-TYPE-C-31-M-12_1');
check('the other person sees the footprint arrive', fpTheirs.length === 1 && fpTheirs[0].id === fpMine[0]?.id && fpTheirs[0].ref === fpMine[0]?.ref, JSON.stringify(fpTheirs));
await shot(B, '11-footprint-on-the-other-client');
const pcbOp = (await db.query(`SELECT changes::text AS c FROM ops WHERE doc_id = $1 ORDER BY seq DESC LIMIT 1`, [PCB])).rows[0].c;
check('the board op is a footprint with pads, slots and the vendor fields', pcbOp.includes('"ADDED"') && pcbOp.includes('(footprint \\"Motor_Board:USB-C_SMD-TYPE-C-31-M-12_1\\"') && pcbOp.includes('drill oval') && pcbOp.includes('\\"LCSC\\" \\"C165948\\"') && pcbOp.includes('(property \\"Reference\\" \\"REF**\\"'));
// escape cancels a placement
await openDialog(A, 'Part Libraries...'); await A.waitForSelector('#kp-items tr.kp-row'); await pick(A, 'C25804'); await A.click('#kp-place');
await A.mouse.move(500, 400); await A.keyboard.press('Escape'); await A.waitForTimeout(300);
check('Escape cancels a placement', await A.locator('.kp-ghost').count() === 0 && (await items(A)).length === fpBefore + 1);

// the other person, an editor of the project, finds the shared library
await openDialog(B, 'Part Libraries...'); await B.waitForSelector('#kp-items tr.kp-row');
check('the shared library shows up for the other project member', /Motor Board/.test(await B.locator('.kp-lib').first().innerText()) && /by ui-dana/.test(await B.locator('.kp-lib').first().innerText()) && await B.locator('#kp-items tr.kp-row').count() === 3);
await shot(B, '12-shared-library-other-client');
await B.keyboard.press('Escape');

// ---------------------------------------------------------------- vendor keys: no tab in the dialog; the API still takes them
await openDialog(A);
check('the dialog has no API Keys tab', await A.locator('.kp-tab[data-tab="keys"]').count() === 0);
const putKey = (vendor, body) => A.evaluate(async ([vendor, body]) => { const r = await fetch(`/api/parts/keys/${vendor}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return r.status; }, [vendor, body]);
check('a wrong key is refused', await putKey('mouser', { api_key: 'wrong-key' }) >= 400);
const saved = [await putKey('mouser', { api_key: 'test-mouser-key' }), await putKey('digikey', { client_id: 'test-digikey-id', client_secret: 'test-digikey-secret' }), await putKey('farnell', { api_key: 'test-farnell-key' })];
check('the right keys are saved', saved.every((c) => c === 200), saved.join());
await A.keyboard.press('Escape'); await openDialog(A);
await A.click('.kp-tab[data-tab="search"]'); await search(A, 'STM32F103C8T6');
const vendorsSeen = await A.evaluate(() => [...new Set([...document.querySelectorAll('#kp-results tr.kp-row')].map((r) => r.dataset.vendor))].sort().join());
check('a search now covers all four vendors', vendorsSeen === 'digikey,farnell,lcsc,mouser', vendorsSeen);
await pick(A, '511-STM32F103C8T6');
check('a Mouser part shows LCSC\'s drawings for the same manufacturer part number', await drawn(A, '#kp-sym') && /from LCSC\s*C8734/.test(await A.locator('#kp-side').innerText()));
await shot(A, '14-mouser-part');
await search(A, 'LMV321IDBVR'); await pick(A, '595-LMV321IDBVR');
const side = await A.locator('#kp-side').innerText();
check('a part LCSC lacks shows a KiCad standard footprint matched by package, and says the symbol is generic', await drawn(A, '#kp-sym') && await drawn(A, '#kp-fp') && /KiCad standard library, matched by package/.test(side) && /numbered pins/.test(side) && /5 pins/.test(side) && /5 pads/.test(side), side.replace(/\s+/g, ' ').slice(0, 400));
await shot(A, '14b-standard-library-part');
await A.keyboard.press('Escape');

// ---------------------------------------------------------------- links that open the dialog (what the desktop app's menu entry opens)
await A.goto(`${BASE}/p/${proj.projectId}/edit?parts=bom&doc=${SCH}`); await A.waitForSelector('#kp-bom tr.kp-row', { timeout: 20000 });
check('a link opens the editor with the BOM showing', await A.locator('.kp-tab.on').innerText() === 'BOM');
await A.goto(`${BASE}/p/${proj.projectId}/edit?parts=search&doc=${PCB}`); await A.waitForSelector('#kp-q', { timeout: 20000 });
await search(A, 'C25804'); await A.waitForFunction(() => document.querySelector('#kp-place') && !document.querySelector('#kp-side .kp-spin'));
check('… and on the board with the search ready to place a footprint', (await A.locator('#kp-place').innerText()) === 'Place Footprint' && await A.locator('#kp-place').isEnabled());
await A.goto(`${BASE}/?parts=libraries`); await A.waitForSelector('#kp-items tr.kp-row', { timeout: 20000 });
check('… and the project manager with the libraries', /Motor Board/.test(await A.locator('#kp-libname').innerText()));

// ---------------------------------------------------------------- the project manager page
await A.goto(BASE + '/'); await A.click('#homeLibrary');
await A.getByRole('button', { name: 'New part library', exact: true }).click();
await A.waitForSelector('#kp-items tr.kp-row'); await pick(A, 'C8734');
check('libraries open from the project manager too, where there is nothing to place into', await A.locator('#kp-place').isDisabled());
await shot(A, '15-libraries-from-home');
await A.evaluate(() => { document.documentElement.dataset.theme = 'dark'; }); await A.waitForTimeout(200);
await shot(A, '16-libraries-dark');
await A.click('.kp-tab[data-tab="search"]'); await search(A, 'STM32F103C8T6'); await pick(A, 'C8734');
const bg = await A.evaluate(() => getComputedStyle(document.querySelector('#kp-dialog')).backgroundColor.match(/\d+/g).slice(0, 3).map(Number));
check('the dialog follows the dark theme', bg.every((c) => c < 90), bg.join());
await shot(A, '17-search-dark');

await browser.close(); await db.end();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
