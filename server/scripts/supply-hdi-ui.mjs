// UI test of live BOM pricing, the ERP / PLM export and the HDI setup, in a real browser against a running
// server and the stand-in vendors (fake-vendors.mjs).  A stand-in Arena is started here on 127.0.0.1:8096.
//
//   node server/scripts/fake-vendors.mjs &
//   (server as in parts-e2e.mjs, plus FARNELL_API_URL=$V MOUSER_API_KEY=test-mouser-key DIGIKEY_CLIENT_ID=test-digikey-id
//    DIGIKEY_CLIENT_SECRET=test-digikey-secret FARNELL_API_KEY=test-farnell-key KC_WEBHOOK_ALLOW_LOCAL=1)
//   E2E_PG_URL=postgres://postgres@127.0.0.1:55432/collabtest E2E_JWT_SECRET=testsecret SHOTS=/tmp/shots node server/scripts/supply-hdi-ui.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import pg from 'pg';

const { chromium } = createRequire(import.meta.url)('playwright');
const BASE = (process.env.E2E_BASE || 'http://127.0.0.1:8099').replace(/\/$/, '');
const SECRET = process.env.E2E_JWT_SECRET, PG_URL = process.env.E2E_PG_URL, SHOTS = process.env.SHOTS || '';
if (!SECRET || !PG_URL) { console.error('E2E_JWT_SECRET and E2E_PG_URL are required.'); process.exit(2); }
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function mintJwt(sub, login) { const now = Math.floor(Date.now() / 1000); const head = b64({ alg: 'HS256', typ: 'JWT' }), body = b64({ sub, login, iat: now, exp: now + 3600 }); return `${head}.${body}.${crypto.createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url')}`; }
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

// ---------------------------------------------------------------- a stand-in Arena
const arenaLog = [];
const arena = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c); const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
  const u = new URL(req.url, 'http://x'); const p = u.pathname.replace(/^\/v1/, '');
  const send = (s, j) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
  arenaLog.push(`${req.method} ${p}`);
  if (p === '/login') return body.email === 'buyer@example.com' && body.password === 'pw' ? send(200, { arenaSessionId: 'S' }) : send(401, { errors: [{ message: 'bad' }] });
  if (req.headers.arena_session_id !== 'S') return send(401, {});
  if (p === '/logout') return send(200, {});
  if (p === '/items' && req.method === 'GET') { const n = u.searchParams.get('number'); return send(200, { results: n === '100-0010' ? [{ guid: 'G10K', number: n }] : n === 'PCBA-7' ? [{ guid: 'GASM', number: n }] : [] }); }
  if (p === '/items' && req.method === 'POST') return send(200, { guid: 'GNEW' + arenaLog.length, number: body.number || 'AUTO' });
  if (p === '/items/GASM/revisions') return send(200, { results: [{ guid: 'GASM-W', status: 0 }] });
  if (/\/bom$/.test(p) && req.method === 'GET') return send(200, { results: [] });
  if (/\/bom$/.test(p) && req.method === 'POST') return send(200, { guid: 'L' + arenaLog.length });
  send(404, { errors: [{ message: 'not here' }] });
});
await new Promise((r) => arena.listen(8096, '127.0.0.1', r));

pg.types.setTypeParser(20, (v) => parseInt(v, 10));
const db = new pg.Client({ connectionString: PG_URL, ssl: false }); await db.connect();
const uid = (await db.query(`INSERT INTO users (github_id, login, name) VALUES (9401, 'ui-buyer', 'Robin') ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login RETURNING id`)).rows[0].id;
await db.query('DELETE FROM projects WHERE owner_id = $1', [uid]);
await db.query('UPDATE users SET cad_enabled = true WHERE id = $1', [uid]);   // the BOM tab is part of the project shell
const jwt = mintJwt(uid, 'ui-buyer');
const api = async (method, p, body) => { const r = await fetch(BASE + p, { method, headers: { Authorization: `Bearer ${jwt}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, j: await r.json().catch(() => null) }; };

// the PIC programmer demo, with manufacturer part numbers and company part numbers on some of its parts
const demo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'demos', 'pic_programmer');
const files = Object.fromEntries(['pic_programmer.kicad_pro', 'pic_programmer.kicad_sch', 'pic_sockets.kicad_sch', 'pic_programmer.kicad_pcb'].map((f) => [f, fs.readFileSync(path.join(demo, f), 'utf8')]));
const prop = (n, v) => `(property "${n}" "${v}" (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))`;
const tag = (text, value, fields) => text.replace(new RegExp(`^(\\t\\t)(\\(property "Value" "${value}")`, 'gm'), (_, ind, rest) => `${ind}${fields.map(([n, v]) => prop(n, v)).join(' ')}\n${ind}${rest}`);
for (const f of ['pic_programmer.kicad_sch', 'pic_sockets.kicad_sch']) {
  files[f] = tag(files[f], '10K', [['MPN', 'CRCW060310K0FKEA'], ['Manufacturer', 'Vishay'], ['Part Number', '100-0010']]);
  files[f] = tag(files[f], 'LT1373', [['MPN', 'LT8640SEV#PBF'], ['Manufacturer', 'Analog Devices'], ['Part Number', '300-0001']]);
  files[f] = tag(files[f], '74HC125', [['MPN', 'SN74HC125DR'], ['Manufacturer', 'Texas Instruments']]);
}
const fd = new FormData(); fd.append('name', 'PIC programmer'); fd.append('archive', new Blob([zip(files)]), 'p.zip');
const proj = await (await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${jwt}` }, body: fd })).json();
const SCH = proj.docs.find((d) => d.path === 'pic_programmer.kicad_sch').docId;

// ---------------------------------------------------------------- the quote endpoint
const q = await api('POST', '/api/parts/quote', { items: [{ key: 'a', mpn: 'CRCW060310K0FKEA', manufacturer: 'Vishay' }, { key: 'b', mpn: 'LT8640SEV#PBF' }, { key: 'c', vendor: 'mouser', id: '926-AMS1117-3.3' }] });
const ln = (k) => q.j.lines.find((x) => x.key === k);
check('quote: an MPN is found at every distributor that lists it', q.status === 200 && ['digikey', 'mouser'].every((v) => ln('a').offers.some((o) => o.vendor === v)), JSON.stringify(q.j).slice(0, 300));
check('quote: lead times come through (Mouser days, DigiKey weeks)', ln('b').offers.some((o) => o.vendor === 'mouser' && o.lead_weeks === 20) && ln('b').offers.some((o) => o.vendor === 'digikey' && o.lead_weeks === 20), JSON.stringify(ln('b').offers.map((o) => [o.vendor, o.lead_weeks])));
check('quote: a named vendor part gives its MPN to look up elsewhere', ln('c').mpn === 'AMS1117-3.3' && ln('c').offers.some((o) => o.vendor === 'digikey'));

// ---------------------------------------------------------------- the BOM tab
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1500, height: 920 }, deviceScaleFactor: 2, acceptDownloads: true });
await ctx.addCookies([{ name: 'kc_session', value: jwt, url: BASE }]);
const page = await ctx.newPage();
page.on('pageerror', (e) => { console.log('PAGE ERROR:', e.message.slice(0, 300)); fail++; });
await page.goto(`${BASE}/p/${proj.projectId}/edit?doc=${SCH}`);
await page.waitForFunction(() => window.CollabApp && window.CollabApp.getState().document.hasDoc, null, { timeout: 30000 });
// a PCB's key is its project file's document; its BOM tab is bom:<key>
const key = proj.docs.find((d) => d.path === 'pic_programmer.kicad_pro').docId;
await page.goto(`${BASE}/p/${proj.projectId}/edit?doc=bom:${encodeURIComponent(key)}`);
await page.waitForSelector('[data-bom-table]', { timeout: 30000 }).catch(() => {});
check('the BOM tab lists the schematic', await page.locator('[data-bom-line]').count() > 5);
await page.click('#bomv-quote');
await page.waitForSelector('[data-bom-supply]', { timeout: 30000 }).catch(() => {});
await page.waitForTimeout(500);
const supply = await page.locator('[data-bom-supply]').innerText().catch(() => '');
check('live pricing shows the best mix, each distributor alone and the risk spread', /Best mix \$/.test(supply) && /Mouser alone/.test(supply) && /critical/.test(supply), supply);
const tenK = page.locator('tr[data-bom-line]', { hasText: 'CRCW060310K0FKEA' }).first();
check('a line gets its best offer and a risk score', /\$/.test(await tenK.locator('[data-bom-best]').innerText()) && /^\d+$/.test((await tenK.locator('[data-bom-risk]').innerText()).trim()));
const hc = page.locator('tr[data-bom-line]', { hasText: 'SN74HC125DR' }).first();
check('a part no distributor lists is critical', (await hc.locator('[data-bom-risk]').getAttribute('data-bom-risk')) === 'critical');
await page.evaluate(() => { const d = document.querySelector('[data-bom-checks]'); if (d) d.open = false; });   // fold the BOM checks to see the table
await shot(page, '01-bom-live-pricing');
await tenK.locator('[data-bom-best]').evaluate((e) => e.click()); await page.waitForSelector('[data-bom-offers]');
const offerRows = await page.locator('[data-bom-offers] tbody tr').count();
check('clicking the best offer shows every distributor that lists it', offerRows >= 2, String(offerRows));
await page.evaluate(() => { const d = document.querySelector('[data-bom-checks]'); if (d) d.open = false; });
await page.locator('[data-bom-offers]').scrollIntoViewIfNeeded();
await shot(page, '02-bom-offers');
const lt = page.locator('tr[data-bom-line]', { hasText: 'LT8640SEV#PBF' }).first();

check('the lead time column reads 20 wk for the switcher', /20 wk/.test(await lt.innerText()));

// ---------------------------------------------------------------- ERP / PLM
await page.click('#bomv-export-toggle'); await page.waitForSelector('[data-bom-export]');
await page.selectOption('#bomv-template', 'sap-cs01').catch(async () => { await page.evaluate(() => { const s = document.querySelector('#bomv-template'); s.value = 'sap-cs01'; s.dispatchEvent(new Event('change', { bubbles: true })); }); });
const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#bomv-template-download')]);
const sap = fs.readFileSync(await dl.path(), 'utf8');
check('the SAP template downloads tab separated with item numbers in tens and the company part numbers', sap.startsWith('POSNR\tPOSTP\tIDNRK') && /\n0010\tL\t/.test(sap) && sap.includes('100-0010'), sap.slice(0, 200));
for (const [n, v] of [['ARENA_EMAIL', 'buyer@example.com'], ['ARENA_PASSWORD', 'pw'], ['ARENA_WORKSPACE_ID', '42'], ['ARENA_CATEGORY_GUID', 'CAT'], ['ARENA_API_URL', 'http://127.0.0.1:8096/v1']]) await api('PUT', `/api/projects/${proj.projectId}/secrets/${n}`, { value: v });
await page.fill('#bomv-plm-number', 'PCBA-7');
await page.click('#bomv-plm-preview'); await page.waitForSelector('[data-plm-result="preview"], [data-plm-error]', { timeout: 20000 });
const prev = await page.locator('[data-bom-export]').innerText();
check('Preview signs in to Arena and plans the push without writing', /Preview \(nothing written yet\)/.test(prev) && /1 found/.test(prev) && !arenaLog.some((l) => l.startsWith('POST /items')), prev.slice(0, 400));
await shot(page, '03-erp-plm-preview');
await page.click('#bomv-plm-push'); await page.waitForSelector('[data-plm-result="pushed"], [data-plm-error]', { timeout: 20000 });
check('Push creates the missing parts and writes the BOM lines on the working revision', arenaLog.some((l) => l === 'POST /items') && arenaLog.some((l) => l === 'POST /items/GASM-W/bom'), arenaLog.join(' | '));
await shot(page, '04-erp-plm-pushed');

// ---------------------------------------------------------------- HDI
const cu = (n) => `(layer "${n}" (type "copper") (thickness 0.018))`;
const di = (i, t, th) => `(layer "dielectric ${i}" (type "${t}") (thickness ${th}) (material "FR4") (epsilon_r 4.4))`;
const via = (id, type, x, y, a, b, drill = 0.1) => `(via ${type} (at ${x} ${y}) (size ${drill + 0.15}) (drill ${drill}) (layers "${a}" "${b}") (net 1) (uuid "${crypto.randomUUID()}"))`;
const pcb = `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.2))
  (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (8 "In3.Cu" signal) (10 "In4.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user) (25 "Edge.Cuts" user))
  (setup (stackup ${cu('F.Cu')} ${di(1, 'prepreg', 0.07)} ${cu('In1.Cu')} ${di(2, 'prepreg', 0.07)} ${cu('In2.Cu')} ${di(3, 'core', 0.8)} ${cu('In3.Cu')} ${di(4, 'prepreg', 0.07)} ${cu('In4.Cu')} ${di(5, 'prepreg', 0.07)} ${cu('B.Cu')}))
  (net 0 "") (net 1 "SIG")
  (gr_rect (start 0 0) (end 40 25) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "${crypto.randomUUID()}"))
  (footprint "R_0402" (layer "F.Cu") (at 30 12) (uuid "${crypto.randomUUID()}") (property "Reference" "R1" (at 0 -1 0) (layer "F.SilkS") (uuid "${crypto.randomUUID()}") (effects (font (size 0.5 0.5) (thickness 0.1))))
    (pad "1" smd roundrect (at -0.5 0) (size 0.6 0.6) (layers "F.Cu" "F.Mask" "F.Paste") (roundrect_rratio 0.25) (net 1 "SIG") (uuid "${crypto.randomUUID()}"))
    (pad "2" smd roundrect (at 0.5 0) (size 0.6 0.6) (layers "F.Cu" "F.Mask" "F.Paste") (roundrect_rratio 0.25) (net 0 "") (uuid "${crypto.randomUUID()}")))
  ${via('', 'micro', 8, 8, 'F.Cu', 'In1.Cu')} ${via('', 'micro', 8, 8, 'In1.Cu', 'In2.Cu')} ${via('', 'blind', 14, 8, 'In2.Cu', 'In3.Cu', 0.2)} ${via('', 'blind', 20, 8, 'F.Cu', 'In2.Cu', 0.2)}
  ${via('', 'micro', 14, 16, 'In2.Cu', 'In3.Cu')} ${via('', '', 29.5, 12, 'F.Cu', 'B.Cu', 0.2)}
)`;
const pro = JSON.stringify({ board: { design_settings: { rules: {} } }, meta: { filename: 'hdi.kicad_pro', version: 3 }, junction: { hdi: { build_up: 2, stacked: 'staggered', via_in_pad: 'filled_capped', max_cycles: 3 } } }, null, 2);
const fd2 = new FormData(); fd2.append('name', 'HDI test'); fd2.append('archive', new Blob([zip({ 'hdi.kicad_pcb': pcb, 'hdi.kicad_pro': pro })]), 'h.zip');
const p2 = await (await fetch(`${BASE}/api/projects`, { method: 'POST', headers: { Authorization: `Bearer ${jwt}` }, body: fd2 })).json();
const PCB = p2.docs.find((d) => d.path === 'hdi.kicad_pcb').docId;
await page.goto(`${BASE}/p/${p2.projectId}/edit?doc=${PCB}`);
await page.waitForFunction(() => window.CollabApp && window.CollabApp.getState().document.hasDoc && window.CollabApp.getState().document.items.length > 0, null, { timeout: 30000 });
await page.waitForTimeout(1500);
await page.click('[data-menu="place"] > button'); await page.getByText('HDI Setup...', { exact: true }).click();
await page.waitForSelector('[data-k="report"]', { timeout: 15000 }); await page.waitForTimeout(500);
const rep = await page.locator('[data-k="report"]').innerText(), probs = await page.locator('[data-k="problems"]').innerText();
check('HDI Setup shows the 2+2+2 structure, its presses and IPC type', /2\+2\+2/.test(rep) && /Type III/.test(rep) && /In1\.Cu – In4\.Cu/.test(rep), rep.slice(0, 300));
check('… and the problems: the span no press can drill, the core microvia, the stack, the via in pad', ['hdi_span_not_laminable', 'hdi_microvia_outside_buildup', 'hdi_stacked_microvia', 'hdi_via_in_pad'].every((c) => probs.includes(c)), probs.slice(0, 400));
await shot(page, '05-hdi-setup');
await page.click('[data-k="fixVip"]'); await page.waitForTimeout(800);
check('Fill and cap vias in pads clears the via-in-pad problem', !(await page.locator('[data-k="problems"]').innerText()).includes('hdi_via_in_pad'));
await shot(page, '06-hdi-after-fix');

await browser.close(); arena.close(); await db.end();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
