// sim-live-ui.mjs — a screenshot tour of the schematic editor's Simulate mode (web/domains/pcb/sim/live), in
// Chromium, with no server and no database (the stand-in of canvas-gestures-ui.mjs: the page and bundles from
// static/, the API and collaboration socket answered here).  ngspice is the real one (static/dist/pyodide/ngspice.mjs).
//
// The schematic engine's jx_sim (model estimates and wire currents, eeschema/sim) is not in this build yet, so the
// tour's second half stands in for its answers (FAKE_ENGINE below, test rig only): the estimate names D1 as an
// estimated LED, and the wire currents are worked out here by KCL over this one schematic's wire tree from the pin
// currents ngspice gave.  The first half runs without it and shows the pane's fallback.
//
//   cd server && npm run build && node scripts/sim-live-ui.mjs        OUT=dir (default /mnt/project-files/sim-modernize/web)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(SERVER, 'static');
const REAL = process.env.REAL_ENGINE === '1';   // REAL_ENGINE=1: the rebuilt schematic engine's own jx_sim, no stand-in
const OUT = process.env.OUT || '/mnt/project-files/sim-modernize/web';
fs.mkdirSync(OUT, { recursive: true });
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };

// ------------------------------------------------------------------------------------------------ the project
const BASE = 'http://junction.test';
const PID = '0c0ffee0-0000-4000-8000-000000000001';
const PRO = '0c0ffee0-0000-4000-8000-0000000000a0', SCH = '0c0ffee0-0000-4000-8000-0000000000a1';
const ROOT = '0c0ffee0-0000-4000-8000-0000000000f0';
const FX = '(effects (font (size 1.27 1.27)))', HIDE = '(effects (font (size 1.27 1.27)) (hide yes))';
const twoPin = (name, ref, body, p1 = '1', p2 = '2', l = 1.27, half = 3.81) => `(symbol "${name}" (pin_numbers (hide yes)) (pin_names (offset 0) (hide yes)) (exclude_from_sim no) (in_bom yes) (on_board yes)
      (property "Reference" "${ref}" (at 2.032 0 90) ${FX}) (property "Value" "${ref}" (at 0 0 90) ${FX})
      (symbol "${name.split(':')[1]}_0_1" ${body})
      (symbol "${name.split(':')[1]}_1_1" (pin passive line (at 0 ${half} 270) (length ${l}) (name "~" ${FX}) (number "${p1}" ${FX}))
        (pin passive line (at 0 ${-half} 90) (length ${l}) (name "~" ${FX}) (number "${p2}" ${FX}))))`;
const LIB = [
  twoPin('Device:R', 'R', '(rectangle (start -1.016 -2.54) (end 1.016 2.54) (stroke (width 0.254) (type default)) (fill (type none)))'),
  twoPin('Simulation_SPICE:VDC', 'V', '(circle (center 0 0) (radius 2.54) (stroke (width 0.254) (type default)) (fill (type background))) (polyline (pts (xy 0 1.905) (xy 0 0.635)) (stroke (width 0.2) (type default)) (fill (type none))) (polyline (pts (xy -0.635 1.27) (xy 0.635 1.27)) (stroke (width 0.2) (type default)) (fill (type none)))', '1', '2', 2.54, 5.08),
  // an LED drawn upright: anode (2) on top, cathode (1) below
  twoPin('Device:LED', 'D', '(polyline (pts (xy -1.27 1.27) (xy 1.27 1.27) (xy 0 -1.27) (xy -1.27 1.27)) (stroke (width 0.254) (type default)) (fill (type none))) (polyline (pts (xy -1.27 -1.27) (xy 1.27 -1.27)) (stroke (width 0.254) (type default)) (fill (type none))) (polyline (pts (xy 1.9 0.4) (xy 3 1.5)) (stroke (width 0.15) (type default)) (fill (type none))) (polyline (pts (xy 1.9 -0.6) (xy 3 0.5)) (stroke (width 0.15) (type default)) (fill (type none)))', '2', '1'),
  `(symbol "power:GND" (power global) (pin_numbers (hide yes)) (pin_names (offset 0) (hide yes)) (exclude_from_sim no) (in_bom yes) (on_board yes)
      (property "Reference" "#PWR" (at 0 -6.35 0) ${HIDE}) (property "Value" "GND" (at 0 -3.81 0) ${FX})
      (symbol "GND_0_1" (polyline (pts (xy 0 0) (xy 0 -1.27) (xy 1.27 -1.27) (xy 0 -2.54) (xy -1.27 -1.27) (xy 0 -1.27)) (stroke (width 0) (type default)) (fill (type none))))
      (symbol "GND_1_1" (pin power_in line (at 0 0 270) (length 0) (hide yes) (name "~" ${FX}) (number "1" ${FX}))))`,
].join('\n  ');
let uid = 0x100;
const u = () => `0c0ffee0-0000-4000-8000-000000000${(uid++).toString(16)}`;
const sym = (lib, ref, value, x, y, extra = '', pins = ['1', '2']) => { const id = u(); return `(symbol (lib_id "${lib}") (at ${x} ${y} 0) (unit 1) (exclude_from_sim no) (in_bom yes) (on_board yes) (dnp no) (uuid "${id}")
    (property "Reference" "${ref}" (at ${x + 3.3} ${y - 1.27} 0) (effects (font (size 1.27 1.27)) (justify left)))
    (property "Value" "${value}" (at ${x + 3.3} ${y + 1.27} 0) (effects (font (size 1.27 1.27)) (justify left)))
    (property "Footprint" "" (at ${x} ${y} 0) ${HIDE}) ${extra}
    ${pins.map((p) => `(pin "${p}" (uuid "${id}-p${p}"))`).join(' ')}
    (instances (project "simlive" (path "/${ROOT}" (reference "${ref}") (unit 1)))))`; };
// the wires [start, end] (mm), the wire tree the stand-in solves over
const WIRES = [
  [[101.6, 96.52], [101.6, 80.01]], [[101.6, 80.01], [127, 80.01]], [[127, 80.01], [152.4, 80.01]], [[127, 80.01], [127, 85.09]], [[152.4, 80.01], [152.4, 85.09]],
  [[127, 92.71], [127, 100.33]], [[152.4, 92.71], [152.4, 100.33]],
  [[101.6, 106.68], [101.6, 114.3]], [[101.6, 114.3], [127, 114.3]], [[127, 114.3], [152.4, 114.3]], [[127, 107.95], [127, 114.3]], [[152.4, 107.95], [152.4, 114.3]],
].map(([a, b]) => ({ uuid: u(), a, b }));
// each pin's connection point (the stand-in's KCL needs them)
const PINS = { 'V1:1': [101.6, 96.52], 'V1:2': [101.6, 106.68], 'R1:1': [127, 85.09], 'R1:2': [127, 92.71], 'R2:1': [127, 100.33], 'R2:2': [127, 107.95], 'R3:1': [152.4, 85.09], 'R3:2': [152.4, 92.71], 'D1:2': [152.4, 100.33], 'D1:1': [152.4, 107.95] };
const SIMV = `(property "Sim.Device" "V" (at 0 0 0) ${HIDE}) (property "Sim.Type" "SIN" (at 0 0 0) ${HIDE}) (property "Sim.Params" "dc=2.5 ampl=2.5 f=1k" (at 0 0 0) ${HIDE}) (property "Sim.Pins" "1=+ 2=-" (at 0 0 0) ${HIDE})`;
const SCH_TEXT = `(kicad_sch (version 20250114) (generator "eeschema") (generator_version "9.0") (uuid "${ROOT}") (paper "A4")
  (lib_symbols ${LIB})
  ${sym('Simulation_SPICE:VDC', 'V1', 'SIN 1kHz', 101.6, 101.6, SIMV)}
  ${sym('Device:R', 'R1', '1k', 127, 88.9)}
  ${sym('Device:R', 'R2', '2k', 127, 104.14)}
  ${sym('Device:R', 'R3', '150', 152.4, 88.9)}
  ${sym('Device:LED', 'D1', 'LED_Red', 152.4, 104.14, `(property "Datasheet" "https://example.com/led-red.pdf" (at 0 0 0) ${HIDE})`, ['1', '2'])}
  ${sym('power:GND', '#PWR01', 'GND', 101.6, 114.3, '', ['1'])}
  ${WIRES.map((w) => `(wire (pts (xy ${w.a[0]} ${w.a[1]}) (xy ${w.b[0]} ${w.b[1]})) (stroke (width 0) (type default)) (uuid "${w.uuid}"))`).join('\n  ')}
  (junction (at 127 80.01) (diameter 0) (color 0 0 0 0) (uuid "${u()}"))
  (junction (at 127 114.3) (diameter 0) (color 0 0 0 0) (uuid "${u()}"))
  (label "VIN" (at 111.76 80.01 0) (fields_autoplaced yes) (effects (font (size 1.27 1.27)) (justify left bottom)) (uuid "${u()}"))
  (label "OUT" (at 127 96.52 90) (fields_autoplaced yes) (effects (font (size 1.27 1.27)) (justify left bottom)) (uuid "${u()}"))
  (label "LED_A" (at 152.4 96.52 90) (fields_autoplaced yes) (effects (font (size 1.27 1.27)) (justify left bottom)) (uuid "${u()}"))
  (text ".tran 10u 2m" (exclude_from_sim no) (at 101.6 124.46 0) (effects (font (size 1.27 1.27)) (justify left bottom)) (uuid "${u()}"))
  (sheet_instances (path "/" (page "1")))
)`;
const DOCS = [
  { docId: PRO, path: 'simlive.kicad_pro', docType: 'kicad_pro', text: '{"meta":{"filename":"simlive.kicad_pro","version":3}}' },
  { docId: SCH, path: 'simlive.kicad_sch', docType: 'kicad_sch', text: SCH_TEXT },
];
const ME = { id: 1, login: 'nathan', name: 'Nathan', email: null, avatarUrl: null, admin: false, cad: false };
const INFO = { projectId: PID, name: 'simlive', description: '', public: false, ownerId: 1, ownerLogin: 'nathan', role: 'editor',
  docs: DOCS.map(({ docId, path: p, docType }) => ({ docId, path: p, docType, hasPreview: false })),
  can: { edit: true, comment: true, copy: true, share: true, manage: true, join: null }, isOwner: true, isMember: true, permissions: {}, viewer: { id: 1, login: 'nathan' } };

// ------------------------------------------------------------------------------------------------ the stand-in server
const appPage = () => fs.readFileSync(path.join(STATIC, 'app.html'), 'utf8').replace('/*BOOT*/', `window.__kcAssetV="sim-live";${fs.readFileSync(path.join(STATIC, 'dist/boot.js'), 'utf8').trim()}`);
const TYPES = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.map': 'application/json', '.html': 'text/html' };
const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
async function http(route) {
  const req = route.request(), url = new URL(req.url());
  if (url.origin !== BASE) return route.abort();
  let p = url.pathname;
  if (p.startsWith('/static/pyodide/')) p = '/static/dist/pyodide/' + p.slice('/static/pyodide/'.length);   // src/pcm.rs runtime()
  if (p.startsWith('/static/')) {
    const f = path.normalize(path.join(SERVER, p));
    if (!f.startsWith(STATIC + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ status: 200, contentType: TYPES[path.extname(f)] || 'application/octet-stream', body: fs.readFileSync(f) });
  }
  if (p === `/p/${PID}/edit` || p === `/p/${PID}`) return route.fulfill({ status: 200, contentType: 'text/html', body: appPage() });
  if (p === `/api/projects/${PID}/engine-files`) { const files = {}; for (const d of DOCS) files[d.path] = d.text; return json(route, { root: (DOCS.find((d) => d.path.endsWith('.kicad_sch')) || {}).path || null, files }); }   // src/kicad_jobs.rs engine_files
  if (p === '/api/me') return json(route, ME);
  if (p === '/api/ws-ticket') return json(route, { token: 'ticket' });
  if (p === `/api/projects/${PID}/info`) return json(route, INFO);
  if (p === `/api/projects/${PID}/first-doc`) { const d = DOCS[1]; return route.fulfill({ status: 200, contentType: 'text/plain', headers: { 'x-doc-id': d.docId, 'x-doc-type': d.docType, 'x-snapshot-seq': '0', 'x-head-seq': '0' }, body: d.text }); }
  let m = /^\/api\/docs\/([0-9a-f-]{36})\/content$/.exec(p);
  if (m) { const d = DOCS.find((x) => x.docId === m[1]); return d ? route.fulfill({ status: 200, contentType: 'text/plain', headers: { 'x-snapshot-seq': '0', 'x-head-seq': '0' }, body: d.text }) : json(route, { error: 'not_found' }, 404); }
  if ((m = /^\/api\/docs\/([0-9a-f-]{36})\/ops$/.exec(p))) return json(route, { ops: [], head: 0 });
  if (/^\/api\/docs\/[0-9a-f-]{36}\/preview$/.test(p)) return route.fulfill({ status: 204, body: '' });
  if (/\/(comments|chat|proposals|threads)(\/|$)/.test(p)) return json(route, []);
  if (/\/versions|\/checkpoints|\/history/.test(p)) return json(route, { versions: [], checkpoints: [], items: [] });
  if (/\/peers$/.test(p)) return json(route, { peers: [] });
  if (/^\/api\/libs\//.test(p)) return json(route, { libraries: [], footprints: [], symbols: [] });
  if (/\/github/.test(p)) return json(route, { linked: false, updated: [], skipped: [] });
  return p.startsWith('/api/') ? json(route, {}, 404) : route.fulfill({ status: 404, body: '' });
}
const ws = (sock) => {
  let seq = 0;
  sock.onMessage((raw) => {
    let msg; try { msg = JSON.parse(String(raw)); } catch { return; }
    if (msg.type === 'hello') sock.send(JSON.stringify({ type: 'hello_ok', proto: 1, clientId: `1:${msg.clientId}`, userId: 1, login: ME.login, name: ME.name, color: '#3b82f6', guest: false, caps: ['ping'] }));
    else if (msg.type === 'join_doc') { const d = DOCS.find((x) => x.docId === msg.docId); sock.send(JSON.stringify({ type: 'doc_info', docId: msg.docId, path: d ? d.path : '', docType: d ? d.docType : '', role: 'editor', headSeq: 0, peers: [] })); if (d) sock.send(JSON.stringify({ type: 'snapshot', docId: msg.docId, seq: 0, file: d.text, thenOps: [] })); }
    else if (msg.type === 'op') sock.send(JSON.stringify({ type: 'ack', docId: msg.docId, clientOpId: msg.clientOpId, seq: ++seq }));
    else if (msg.type === 'ping') sock.send(JSON.stringify({ type: 'pong', t: msg.t }));
  });
};

// ------------------------------------------------------------------------------------------------ the engine stand-in
// Runs in the page (its source is handed to addInitScript).  TEST RIG ONLY: jx_sim is the C++'s job.
function FAKE_ENGINE(wires, pinsAt) {
  const key = (p) => p[0].toFixed(2) + ',' + p[1].toFixed(2);
  const answer = (req) => {
    const L = window.__simLive;
    if (req.op === 'estimate') {
      // D1 has no model: an LED's diode with the "datasheet's" forward voltage, inserted into the project's netlist
      const net = (L && L.netlist) || '';
      const nodes = /^R3\s.*$/m.exec(net); const a = nodes ? nodes[0].split(/\s+/)[2] : 'LED_A';
      const r2 = /^R2\s.*$/m.exec(net); const k = r2 ? r2[0].split(/\s+/)[2] : '0';
      const text = net.replace(/^D1\b.*$/m, '').replace(/^\.end\s*$/m, `.probe p(D1)\nD1 ${a} ${k} __D1\n.model __D1 D(Is=1e-18 N=2 Rs=2 BV=5)\n.end`);
      return { parts: [{ ref: 'D1', kind: 'led', estimated: true, source: 'datasheet p.3', params: [{ name: 'Vf', value: 2.0, unit: 'V', from: 'datasheet p.3' }, { name: 'If', value: 0.02, unit: 'A', from: 'datasheet p.3' }] }], netlist: text,
        items: { D1: { name: 'D1', currents: ['I(D1)'], pins: [{ symbolPin: '2', modelPin: '1' }, { symbolPin: '1', modelPin: '2' }] } } };
    }
    if (req.op === 'netlist') return { netlist: (L && L.netlist) || '', items: {} };
    if (req.op === 'wire_currents') {
      // KCL over the wire tree: an edge carries what flows out of the parts on its far side
      const inj = new Map();   // node -> current leaving the parts into the wires there
      for (const [pin, at] of Object.entries(pinsAt)) { const i = req.pins[pin]; if (typeof i === 'number') inj.set(key(at), (inj.get(key(at)) || 0) - i); }
      const adj = new Map(); for (const w of wires) { for (const [p, q] of [[w.a, w.b], [w.b, w.a]]) { const k = key(p); if (!adj.has(k)) adj.set(k, []); adj.get(k).push({ w, to: key(q) }); } }
      const flowOut = (node, via, seen) => { seen.add(node); let s = inj.get(node) || 0; for (const e of adj.get(node) || []) if (e.w !== via && !seen.has(e.to)) s += flowOut(e.to, e.w, seen); return s; };
      const segments = wires.map((w) => { const c = flowOut(key(w.a), w, new Set([key(w.b)])); return { uuid: w.uuid, start: w.a, end: w.b, net: '', current: Math.abs(c), dir: c >= 0 ? 1 : -1 }; });
      return { segments };
    }
    return { error: 'unknown op' };
  };
  window.__fakeSimEngine = async (req) => answer(req);
}
// the D1 line goes between LED_A and ground: the stand-in reads the nets from the netlist (R3's second node, R2's second)

// ------------------------------------------------------------------------------------------------ the tour
const browser = await chromium.launch();
async function openEditor(scheme) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: scheme });
  await context.route((u) => u.protocol !== 'blob:', http);   // not blob: (the ngspice worker's script): a routed blob: fetch fails once spice.ts has revoked it
  await context.routeWebSocket(/\/ws$/, ws);
  await context.addInitScript(([theme]) => { try { localStorage.setItem('kui.tutorial.done', '1'); localStorage.setItem('kui.theme', theme); localStorage.setItem('kui.dock.sch', JSON.stringify({ bottom: 300, panes: {} })); } catch { /* none */ } }, [scheme]);
  if (!REAL) await context.addInitScript(`(${FAKE_ENGINE.toString()})(${JSON.stringify(WIRES)}, ${JSON.stringify(PINS)})`);
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log('pageerror:', e.message));
  await page.goto(`${BASE}/p/${PID}/edit?doc=${SCH}`);
  await page.waitForFunction(() => { const E = window.CollabEditor; return !!(E && E.kdoc && E.ws && E.ws.readyState === 1 && E.joinedDocId); }, null, { timeout: 30000 });
  await page.waitForTimeout(800);
  await page.keyboard.press('Escape').catch(() => {});
  return { page, context };
}
const clientOf = (page, mm) => page.evaluate(([x, y]) => {
  const E = window.CollabEditor, a = E.api.worldMm({ clientX: 0, clientY: 0 }), b = E.api.worldMm({ clientX: 1000, clientY: 1000 });
  return [(x - a[0]) / (b[0] - a[0]) * 1000, (y - a[1]) / (b[1] - a[1]) * 1000];
}, mm);
const hover = async (page, mm) => { const p = await clientOf(page, mm); await page.mouse.move(p[0] - 6, p[1] - 6); await page.waitForTimeout(60); await page.mouse.move(p[0], p[1]); await page.waitForTimeout(400); return p; };
const clickAt = async (page, mm, mods = []) => { const p = await clientOf(page, mm); await page.mouse.move(p[0], p[1]); for (const k of mods) await page.keyboard.down(k); await page.mouse.down(); await page.mouse.up(); for (const k of mods) await page.keyboard.up(k); await page.waitForTimeout(400); };
const shot = (page, name) => page.screenshot({ path: path.join(OUT, name + '.png') });
const L = (page) => page.evaluate(() => { const s = window.__simLive; return s ? { on: s.on, ran: s.ranType, probes: s.probes.map((p) => p.label), status: s.status, engine: s.engine, segs: s.segments ? s.segments.length : null, est: [...s.estimates.keys()], netlist: s.netlist } : null; });
const run = async (page) => { await page.click('[data-k="sl-run"]'); await page.waitForFunction(() => { const s = window.__simLive; return s && !s.running && (s.plot || /Error|no results|no simulation/.test(s.status)); }, null, { timeout: 90000 }); await page.waitForTimeout(800); };
const fit = (page) => page.evaluate(() => { window.CollabEditor.api.fitBox([92, 72, 80, 58], 1); window.CollabEditor.api.requestRender(); });

for (const scheme of ['light', 'dark']) {
  const { page, context } = await openEditor(scheme);
  // Inspect > Simulate
  await page.click('#kmenus [data-menu="inspect"] > button'); await page.waitForTimeout(250);
  if (scheme === 'light') await page.screenshot({ path: path.join(OUT, '00-inspect-menu.png'), clip: { x: 0, y: 0, width: 860, height: 440 } });
  await page.locator('#kmenus [data-menu="inspect"] [data-uiact="showSimulator"]').first().click();
  await page.waitForSelector('#simLive', { timeout: 10000 }); await page.waitForTimeout(1500);
  await fit(page); await page.waitForTimeout(500);
  const s0 = await L(page);
  check(`${scheme}: the mode is on and the pane is docked`, !!s0 && s0.on, JSON.stringify(s0));
  check(`${scheme}: the schematic's .tran fills the strip`, await page.evaluate(() => window.__simLive.form.type) === 'TRAN');
  await shot(page, `${scheme}-01-pane-open`);

  if (scheme === 'light' && !REAL) {
    // ---- without the engine's jx_sim: voltages and pin currents only
    await run(page);
    let s = await L(page);
    if (process.env.PEEK) console.log(JSON.stringify(await page.evaluate(() => window.__simLive.items.map((i) => ({ ref: i.ref, name: i.name, enabled: i.enabled, currents: i.currents, pins: i.pins, device: i.device, type: i.typeField })))));
    check('without a model for D1 and no estimator the pane says which part', /D1/.test(s.status) && !s.ran, s.status);
    await clickAt(page, [127, 96.52]);       // the OUT wire: V(OUT)
    await clickAt(page, [127, 86.4]);        // R1's pin 1: I(R1:1)
    await hover(page, [114.3, 80.01]);       // the VIN rail
    s = await L(page);
    check('a wire click plots its voltage and a pin click its current', s.probes.includes('V(/OUT)') || s.probes.some((p) => /^V\(.*OUT\)/.test(p)), JSON.stringify(s.probes));
    check('without jx_sim the engine is marked unavailable and no arrows are drawn', s.engine === false && s.segs === null, JSON.stringify(s));
    await shot(page, 'light-02-no-engine-fallback');
  }

  // ---- with the engine stand-in
  if (!REAL) await page.evaluate(() => window.__junctionSimEngine(window.__fakeSimEngine));
  await page.evaluate(() => { const s = window.__simLive; s.probes = []; s.engine = null; });
  await run(page);
  let s = await L(page);
  if (process.env.PEEK) console.log(await page.evaluate(() => { const s = window.__simLive; return s.deck + '\nvectors: ' + s.plot.vectors.map((v) => v.name + '[' + v.re.length + ']=' + v.re[v.re.length - 1]).join(' '); }));
  check(`${scheme}: estimated D1 and ran`, s.est.includes('D1') && s.ran === 'TRAN', JSON.stringify({ est: s.est, status: s.status }));
  check(`${scheme}: wire currents came back`, (s.segs || 0) > 0, JSON.stringify(s));
  await clickAt(page, [127, 96.52]);
  await clickAt(page, [152.4, 96.52]);
  await clickAt(page, [152.4, 101.3]);       // D1's anode pin
  await clickAt(page, [152.4, 82.5], ['Alt']);   // the LED branch's top wire segment
  await page.waitForTimeout(1500);
  s = await L(page);
  check(`${scheme}: probes V, V, I(D1:2) and a segment`, s.probes.length >= 4, JSON.stringify(s.probes));
  await hover(page, [139.7, 80.01]);       // the VIN rail between R1 and R3: arrows along the net
  await shot(page, `${scheme}-03-hover-rail-currents`);
  // scrub
  await page.evaluate(() => { const i = document.querySelector('.simlive .sl-scrub input'); i.value = '100'; i.dispatchEvent(new Event('input', { bubbles: true })); });
  await page.waitForTimeout(600);
  await hover(page, [152.4, 104.14]);      // D1's body: ~P(D1), estimated from the datasheet
  await shot(page, `${scheme}-04-estimated-part-hover`);
  await hover(page, [152.4, 101.3]);       // the pin
  await shot(page, `${scheme}-05-pin-hover`);
  if (scheme === 'light') {
    await page.locator('#dockB').screenshot({ path: path.join(OUT, 'light-06-pane-closeup.png') });
    // an operating point and an AC sweep
    await page.evaluate(() => { const t = document.getElementById('slType'); t.value = 'OP'; t.dispatchEvent(new Event('change', { bubbles: true })); });
    await run(page);
    await hover(page, [127, 96.52]);
    await shot(page, 'light-07-operating-point');
  }
  await context.close();
}
await browser.close();
console.log(`\n${pass} passed, ${fail} failed; screenshots in ${OUT}`);
process.exit(fail ? 1 : 0);
