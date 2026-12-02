// Touch gestures on the real editor canvas (web/domains/pcb/editor/touch.ts) in Chromium with a phone's touch screen:
// one finger dragged pans (no selection box, nothing moves), two fingers pinch-zoom, a tap selects, a held finger opens
// the context menu, and the mouse keeps KiCad's model (a left drag still draws a selection box).
//
// No server and no database: the same stand-ins as canvas-gestures-ui.mjs (context.route / routeWebSocket) over the
// bundles `npm run build` wrote to server/static.
//
//   cd server && npm run build && node scripts/touch-ui.mjs        SHOTS=/some/dir keeps a screenshot per step
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(SERVER, 'static');
const SHOTS = process.env.SHOTS || '', ONLY = process.env.ONLY || '';
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
for (const f of ['app.html', 'dist/boot.js', 'dist/editor.js', 'kicad-canvas.js', 'sch-tools.js', 'pcb-tools.js']) {
  if (!fs.existsSync(path.join(STATIC, f))) { console.error(`static/${f} is missing: run \`npm run build\` in server/ first`); process.exit(2); }
}

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };

// ------------------------------------------------------------------------------------------------ the project
const BASE = 'http://junction.test';
const PID = '0c0ffee0-0000-4000-8000-000000000001';
const PRO = '0c0ffee0-0000-4000-8000-0000000000a0', SCH = '0c0ffee0-0000-4000-8000-0000000000a1', PCB = '0c0ffee0-0000-4000-8000-0000000000a2', FPDOC = '0c0ffee0-0000-4000-8000-0000000000a3';
const ROOT_UUID = '0c0ffee0-0000-4000-8000-0000000000f0';
const FX = '(effects (font (size 1.27 1.27)))';
const libR = `(symbol "Device:R" (pin_numbers (hide yes)) (pin_names (offset 0)) (exclude_from_sim no) (in_bom yes) (on_board yes)
      (property "Reference" "R" (at 2.032 0 90) ${FX})
      (property "Value" "R" (at 0 0 90) ${FX})
      (property "Footprint" "" (at -1.778 0 90) (effects (font (size 1.27 1.27)) (hide yes)))
      (symbol "R_0_1" (rectangle (start -1.016 -2.54) (end 1.016 2.54) (stroke (width 0.254) (type default)) (fill (type none))))
      (symbol "R_1_1" (pin passive line (at 0 3.81 270) (length 1.27) (name "~" ${FX}) (number "1" ${FX}))
        (pin passive line (at 0 -3.81 90) (length 1.27) (name "~" ${FX}) (number "2" ${FX}))))`;
// R1 at (100, 80) and R2 at (130, 80): pin 1 ends (dangling) at y 76.19, pin 2 at y 83.81; the fields sit beside the body
const sym = (ref, uuid, x, y) => `(symbol (lib_id "Device:R") (at ${x} ${y} 0) (unit 1) (exclude_from_sim no) (in_bom yes) (on_board yes) (dnp no) (uuid "${uuid}")
    (property "Reference" "${ref}" (at ${x + 2.54} ${y - 1.27} 0) (effects (font (size 1.27 1.27)) (justify left)))
    (property "Value" "10k" (at ${x + 2.54} ${y + 1.27} 0) (effects (font (size 1.27 1.27)) (justify left)))
    (property "Footprint" "" (at ${x} ${y} 0) (effects (font (size 1.27 1.27)) (hide yes)))
    (pin "1" (uuid "${uuid}-p1")) (pin "2" (uuid "${uuid}-p2"))
    (instances (project "gest" (path "/${ROOT_UUID}" (reference "${ref}") (unit 1)))))`;
const R1 = '0c0ffee0-0000-4000-8000-0000000000b1', R2 = '0c0ffee0-0000-4000-8000-0000000000b2';
const SCH_TEXT = `(kicad_sch (version 20250114) (generator "eeschema") (generator_version "9.0") (uuid "${ROOT_UUID}") (paper "A4")
  (lib_symbols ${libR})
  ${sym('R1', R1, 100.33, 80.01)}
  ${sym('R2', R2, 130.81, 80.01)}
  (sheet_instances (path "/" (page "1")))
)`;
// a second sheet with three local labels: the names the Label dialog's filter combo offers
const SCH2 = '0c0ffee0-0000-4000-8000-0000000000a4', SCH2_UUID = '0c0ffee0-0000-4000-8000-0000000000f5';
const lbl = (name, x, n) => `(label "${name}" (at ${x} 60 0) (fields_autoplaced yes) (effects (font (size 1.27 1.27)) (justify left bottom)) (uuid "0c0ffee0-0000-4000-8000-00000000016${n}"))`;
const SCH2_TEXT = `(kicad_sch (version 20250114) (generator "eeschema") (generator_version "9.0") (uuid "${SCH2_UUID}") (paper "A4")
  (lib_symbols)
  ${lbl('DATA', 60.96, 1)}
  ${lbl('CLK', 81.28, 2)}
  ${lbl('ADDR', 101.6, 3)}
  (sheet_instances (path "/" (page "1")))
)`;
// a board with two footprints and a horizontal line carrying a geometric constraint (its badge)
const fp = (ref, uuid, x, y) => `(footprint "Test:R_0603" (layer "F.Cu") (uuid "${uuid}") (at ${x} ${y})
    (property "Reference" "${ref}" (at 0 -1.5 0) (layer "F.SilkS") (uuid "${uuid}-ref") (effects (font (size 1 1) (thickness 0.15))))
    (property "Value" "10k" (at 0 1.5 0) (layer "F.Fab") (uuid "${uuid}-val") (effects (font (size 1 1) (thickness 0.15))))
    (fp_line (start -1.5 -0.8) (end 1.5 -0.8) (stroke (width 0.12) (type solid)) (layer "F.SilkS") (uuid "${uuid}-l1"))
    (fp_line (start -1.5 0.8) (end 1.5 0.8) (stroke (width 0.12) (type solid)) (layer "F.SilkS") (uuid "${uuid}-l2"))
    (pad "1" smd roundrect (at -0.8 0) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (uuid "${uuid}-p1"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (uuid "${uuid}-p2")))`;
const U1 = '0c0ffee0-0000-4000-8000-0000000000c1', U2 = '0c0ffee0-0000-4000-8000-0000000000c2', GL = '0c0ffee0-0000-4000-8000-0000000000d1', KH = '0c0ffee0-0000-4000-8000-0000000000e1';
const PCB_TEXT = `(kicad_pcb (version 20260728) (generator "pcbnew") (generator_version "10.0")
  (general (thickness 1.6) (legacy_teardrops no))
  (paper "A4")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (9 "F.Adhes" user "F.Adhesive") (13 "F.Paste" user) (5 "F.SilkS" user "F.Silkscreen") (1 "F.Mask" user) (25 "Edge.Cuts" user) (35 "F.Fab" user) (31 "F.CrtYd" user "F.Courtyard"))
  (setup (pad_to_mask_clearance 0))
  (net 0 "")
  (gr_rect (start 80 80) (end 140 130) (stroke (width 0.05) (type default)) (fill no) (layer "Edge.Cuts") (uuid "0c0ffee0-0000-4000-8000-0000000000d0"))
  ${fp('R1', U1, 100, 95)}
  ${fp('R2', U2, 120, 95)}
  (gr_line (start 95 115) (end 125 115) (stroke (width 0.2) (type default)) (layer "F.SilkS") (uuid "${GL}"))
  (constraint (type horizontal) (uuid "${KH}") (members (member "${GL}" whole)))
)`;
// the Footprint Editor's footprint: two lines (their end points are the anchor handles block anchor editing picks)
const FA = '0c0ffee0-0000-4000-8000-0000000000f1', FB = '0c0ffee0-0000-4000-8000-0000000000f2';
const FP_TEXT = `(footprint "Gest" (version 20260728) (generator "pcbnew") (layer "F.Cu")
  (property "Reference" "REF**" (at 0 -6 0) (layer "F.SilkS") (uuid "0c0ffee0-0000-4000-8000-0000000000f3") (effects (font (size 1 1) (thickness 0.15))))
  (property "Value" "Gest" (at 0 6 0) (layer "F.Fab") (uuid "0c0ffee0-0000-4000-8000-0000000000f4") (effects (font (size 1 1) (thickness 0.15))))
  (fp_line (start -4 -2) (end 4 -2) (stroke (width 0.12) (type solid)) (layer "F.SilkS") (uuid "${FA}"))
  (fp_line (start -4 2) (end 4 2) (stroke (width 0.12) (type solid)) (layer "F.SilkS") (uuid "${FB}"))
)`;
// a project symbol library for the Symbol Fields Table: two root symbols (R with a user field), a symbol derived
// from R with an empty Footprint and Description (inherited) and its own Value, and a global power symbol
const SLIB = '0c0ffee0-0000-4000-8000-0000000000a5';
const HFX = '(effects (font (size 1.27 1.27)) (hide yes))';
const PROP_Y = { Reference: 3.81, Value: -3.81, Footprint: -6.35, Datasheet: -8.89, Description: -11.43 };
const prop = (n, v, hide = false) => `(property "${n}" "${v}" (at 2.54 ${PROP_Y[n] ?? -13.97} 0) ${hide ? HFX : FX})`;
const body = (n) => `(symbol "${n}_0_1" (rectangle (start -1.016 -2.54) (end 1.016 2.54) (stroke (width 0.254) (type default)) (fill (type none))))
    (symbol "${n}_1_1" (pin passive line (at 0 3.81 270) (length 1.27) (name "~" ${FX}) (number "1" ${FX}))
      (pin passive line (at 0 -3.81 90) (length 1.27) (name "~" ${FX}) (number "2" ${FX})))`;
// C carries a user field Voltage (the table removes it), R a user field Tolerance (the table renames it)
const SLIB_TEXT = `(kicad_symbol_lib (version 20241209) (generator "kicad_symbol_editor") (generator_version "9.0")
  (symbol "C" (pin_numbers (hide yes)) (pin_names (offset 0.254)) (exclude_from_sim no) (in_bom yes) (on_board yes)
    ${prop('Reference', 'C')} ${prop('Value', 'C')} ${prop('Footprint', 'Capacitor_SMD:C_0603_1608Metric', true)} ${prop('Datasheet', '~', true)} ${prop('Description', 'Unpolarized capacitor', true)}
    ${prop('Voltage', '50V', true)}
    (property "ki_keywords" "cap capacitor" ${HFX})
    ${body('C')})
  (symbol "GND" (power global) (pin_numbers (hide yes)) (pin_names (offset 0) (hide yes)) (exclude_from_sim no) (in_bom yes) (on_board yes)
    ${prop('Reference', '#PWR', true)} ${prop('Value', 'GND')} ${prop('Footprint', '', true)} ${prop('Datasheet', '', true)} ${prop('Description', 'Power symbol creates a global label with name \\"GND\\"', true)}
    (property "ki_keywords" "global power" ${HFX})
    (symbol "GND_0_1" (polyline (pts (xy 0 0) (xy 0 -1.27) (xy 1.27 -1.27) (xy 0 -2.54) (xy -1.27 -1.27) (xy 0 -1.27)) (stroke (width 0) (type default)) (fill (type none))))
    (symbol "GND_1_1" (pin power_in line (at 0 0 270) (length 0) (hide yes) (name "~" ${FX}) (number "1" ${FX}))))
  (symbol "R" (pin_numbers (hide yes)) (pin_names (offset 0)) (exclude_from_sim no) (in_bom yes) (on_board yes)
    ${prop('Reference', 'R')} ${prop('Value', 'R')} ${prop('Footprint', 'Resistor_SMD:R_0603_1608Metric', true)} ${prop('Datasheet', 'https://example.com/r.pdf', true)} ${prop('Description', 'Resistor', true)}
    ${prop('Tolerance', '1%', true)}
    (property "ki_keywords" "R res resistor" ${HFX})
    ${body('R')})
  (symbol "R_10k" (extends "R")
    ${prop('Reference', 'R')} ${prop('Value', '10k')} ${prop('Footprint', '', true)} ${prop('Datasheet', '', true)} ${prop('Description', '', true)}
    ${prop('Tolerance', '5%', true)})
)`;
// a project footprint library for the Footprint Fields Table: three footprints, one with a user field
const fpLibDoc = (n) => `0c0ffee0-0000-4000-8000-0000000001${n}`;
const FPL = [fpLibDoc('a1'), fpLibDoc('a2'), fpLibDoc('a3')];
let fpu = 0x200;
const fu = () => `0c0ffee0-0000-4000-8000-000000000${(fpu++).toString(16)}`;
const libFp = (name, descr, tags, extra = '', attr = 'smd') => `(footprint "${name}" (version 20260728) (generator "pcbnew") (layer "F.Cu")
  (descr "${descr}") (tags "${tags}")
  (property "Reference" "REF**" (at 0 -1.5 0) (layer "F.SilkS") (uuid "${fu()}") (effects (font (size 1 1) (thickness 0.15))))
  (property "Value" "${name}" (at 0 1.5 0) (layer "F.Fab") (uuid "${fu()}") (effects (font (size 1 1) (thickness 0.15))))
  (property "Datasheet" "" (at 0 0 0) (layer "F.Fab") (hide yes) (uuid "${fu()}") (effects (font (size 1 1) (thickness 0.15))))
  (property "Description" "${descr}" (at 0 0 0) (layer "F.Fab") (hide yes) (uuid "${fu()}") (effects (font (size 1 1) (thickness 0.15))))
  ${extra}(attr ${attr})
  (fp_line (start -1.5 -0.8) (end 1.5 -0.8) (stroke (width 0.12) (type solid)) (layer "F.SilkS") (uuid "${fu()}"))
  (pad "1" smd roundrect (at -0.8 0) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (uuid "${fu()}"))
  (pad "2" smd roundrect (at 0.8 0) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (uuid "${fu()}"))
)`;
const FPL_TEXT = [
  libFp('C_0603', 'Capacitor SMD 0603', 'capacitor', `(property "Height" "0.8mm" (at 0 0 0) (layer "F.Fab") (hide yes) (uuid "${fu()}") (effects (font (size 1 1) (thickness 0.15))))\n  `),
  libFp('LED_0603', 'LED SMD 0603', 'LED diode', `(property "Color" "Red" (at 0 0 0) (layer "F.Fab") (hide yes) (uuid "${fu()}") (effects (font (size 1 1) (thickness 0.15))))\n  `),
  libFp('R_0603', 'Resistor SMD 0603', 'resistor'),
];
const DOCS = [
  { docId: PRO, path: 'gest.kicad_pro', docType: 'kicad_pro', text: '{"meta":{"filename":"gest.kicad_pro","version":3}}' },
  { docId: SLIB, path: 'Junc.kicad_sym', docType: 'symbol_lib', text: SLIB_TEXT },
  ...['C_0603', 'LED_0603', 'R_0603'].map((n, i) => ({ docId: FPL[i], path: `Junc.pretty/${n}.kicad_mod`, docType: 'footprint', text: FPL_TEXT[i] })),
  { docId: SCH, path: 'gest.kicad_sch', docType: 'kicad_sch', text: SCH_TEXT },
  { docId: PCB, path: 'gest.kicad_pcb', docType: 'kicad_pcb', text: PCB_TEXT },
  { docId: FPDOC, path: 'Gest.pretty/Gest.kicad_mod', docType: 'footprint', text: FP_TEXT },
  { docId: SCH2, path: 'labels.kicad_sch', docType: 'kicad_sch', text: SCH2_TEXT },
];
const ME = { id: 1, login: 'gest', name: 'Gesture Test', email: null, avatarUrl: null, admin: false, cad: false };
const INFO = {
  projectId: PID, name: 'gest', description: '', public: false, ownerId: 1, ownerLogin: 'gest', role: 'editor',
  docs: DOCS.map(({ docId, path: p, docType }) => ({ docId, path: p, docType, hasPreview: false })),
  can: { edit: true, comment: true, copy: true, share: true, manage: true, join: null },
  isOwner: true, isMember: true, permissions: {}, viewer: { id: 1, login: 'gest' },
};

// ------------------------------------------------------------------------------------------------ the stand-in server
/** What src/pages.rs app_page serves: app.html with the early loader inlined. */
const appPage = () => fs.readFileSync(path.join(STATIC, 'app.html'), 'utf8')
  .replace('/*BOOT*/', `window.__kcAssetV="dom-harness";${fs.readFileSync(path.join(STATIC, 'dist/boot.js'), 'utf8').trim()}`);
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.map': 'application/json', '.html': 'text/html' };
const unanswered = new Set();
const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

function makeServer() {
  const ops = [];   // every edit a page sent ({ docId, changes }), in order
  const saves = [];   // every whole-file upload a page made ({ docId, seq, saved, text }): a library Save
  const texts = new Map(DOCS.map((d) => [d.docId, d.text]));   // each document's newest snapshot
  let seq = 0;
  const http = async (route) => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== BASE) return route.abort();   // fonts and anything else outside: nothing leaves the machine
    const p = url.pathname;
    if (p.startsWith('/static/')) {
      const f = path.normalize(path.join(SERVER, p));
      if (!f.startsWith(STATIC + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return route.fulfill({ status: 404, body: '' });
      return route.fulfill({ status: 200, contentType: TYPES[path.extname(f)] || 'application/octet-stream', body: fs.readFileSync(f) });
    }
    if (p === `/p/${PID}/edit` || p === `/p/${PID}`) return route.fulfill({ status: 200, contentType: 'text/html', body: appPage() });
    if (p === '/api/me') return json(route, ME);
    if (p === '/api/ws-ticket') return json(route, { token: 'ticket' });
    if (p === `/api/projects/${PID}/info`) return json(route, INFO);
    if (p === `/api/projects/${PID}/first-doc`) {   // http.rs first_doc_content: the root schematic unless ?doc= names one
      const want = url.searchParams.get('doc'); const d = DOCS.find((x) => x.docId === want && (x.docType === 'kicad_sch' || x.docType === 'kicad_pcb')) || DOCS.find((x) => x.docType === 'kicad_sch');
      return route.fulfill({ status: 200, contentType: 'text/plain', headers: { 'x-doc-id': d.docId, 'x-doc-type': d.docType, 'x-snapshot-seq': '0', 'x-head-seq': '0' }, body: d.text });
    }
    let m = /^\/api\/docs\/([0-9a-f-]{36})\/content$/.exec(p);
    if (m) { const d = DOCS.find((x) => x.docId === m[1]); return d ? route.fulfill({ status: 200, contentType: 'text/plain', headers: { 'x-snapshot-seq': '0', 'x-head-seq': '0' }, body: texts.get(d.docId) }) : json(route, { error: 'not_found' }, 404); }
    if ((m = /^\/api\/docs\/([0-9a-f-]{36})\/ops$/.exec(p))) return json(route, { ops: [], head: 0 });
    // http.rs upload_snapshot: the file at that sequence number becomes the document's content
    if ((m = /^\/api\/docs\/([0-9a-f-]{36})\/snapshots$/.exec(p)) && req.method() === 'POST') {
      const text = req.postData() || ''; saves.push({ docId: m[1], seq: Number(url.searchParams.get('seq')), saved: url.searchParams.get('saved') === 'true', text }); texts.set(m[1], text);
      return json(route, { ok: true, seq: Number(url.searchParams.get('seq')) });
    }
    if (/^\/api\/docs\/[0-9a-f-]{36}\/preview$/.test(p) && req.method() === 'POST') return route.fulfill({ status: 204, body: '' });   // the thumbnail the page pushes
    // the rest of what the editor asks for on the way (comments, chat, versions, peers, libraries, …): an empty answer
    if (/\/(comments|chat|proposals|threads)(\/|$)/.test(p)) return json(route, []);
    if (/\/versions|\/checkpoints|\/history/.test(p)) return json(route, { versions: [], checkpoints: [], items: [] });
    if (/\/peers$/.test(p)) return json(route, { peers: [] });
    if (/^\/api\/libs\//.test(p)) return json(route, { libraries: [], footprints: [], symbols: [] });
    if (/\/github/.test(p)) return json(route, { linked: false, updated: [], skipped: [] });
    if (p.startsWith('/api/')) { unanswered.add(`${req.method()} ${p}`); return json(route, {}, 404); }
    if (p.startsWith('/brand/')) return route.fulfill({ status: 404, body: '' });
    unanswered.add(`${req.method()} ${p}`); return route.fulfill({ status: 404, body: '' });
  };
  // src/ws.rs + doc_actor.rs: hello -> hello_ok, join_doc -> doc_info then the snapshot catch-up, op -> ack
  const ws = (sock) => {
    sock.onMessage((raw) => {
      let msg; try { msg = JSON.parse(String(raw)); } catch { return; }
      if (msg.type === 'hello') sock.send(JSON.stringify({ type: 'hello_ok', proto: 1, clientId: `1:${msg.clientId}`, userId: 1, login: ME.login, name: ME.name, color: '#3b82f6', guest: false, caps: ['ping'] }));
      else if (msg.type === 'join_doc') {
        const d = DOCS.find((x) => x.docId === msg.docId);
        sock.send(JSON.stringify({ type: 'doc_info', docId: msg.docId, path: d ? d.path : '', docType: d ? d.docType : '', role: 'editor', headSeq: seq, peers: [] }));
        if (d) sock.send(JSON.stringify({ type: 'snapshot', docId: msg.docId, seq: 0, file: texts.get(d.docId), thenOps: [] }));
      } else if (msg.type === 'op') { ops.push({ docId: msg.docId, changes: msg.changes || [] }); sock.send(JSON.stringify({ type: 'ack', docId: msg.docId, clientOpId: msg.clientOpId, seq: ++seq })); }
      else if (msg.type === 'ping') sock.send(JSON.stringify({ type: 'pong', t: msg.t }));
    });
  };
  return { http, ws, ops, saves };
}

// ------------------------------------------------------------------------------------------------ the browser
const browser = await chromium.launch(process.env.HEADED ? { headless: false } : {});
const errors = [];
/** A fresh page on one document (`query`: ?doc= or ?fp=), with the preferences given (localStorage "kui.prefs"). */
async function openEditor(query, opts = {}) {
  const srv = makeServer();
  const context = await browser.newContext(opts.phone ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true } : { viewport: { width: 1400, height: 900 }, deviceScaleFactor: 1 });
  await context.route('**/*', srv.http);
  await context.routeWebSocket(/\/ws$/, srv.ws);
  await context.addInitScript(([prefs, extra]) => {
    try {
      localStorage.setItem('kui.prefs', JSON.stringify(prefs));
      localStorage.setItem('kui.tutorial.done', '1');
      for (const [k, v] of Object.entries(extra)) localStorage.setItem(k, v);
    } catch (e) { /* no storage */ }
  }, [opts.prefs || {}, opts.storage || {}]);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(`${query}: ${e.message}`));
  await page.goto(`${BASE}/p/${PID}/edit${query}`);
  // the document is drawn, the session joined (doc_info's role), and the editor can edit
  await page.waitForFunction(() => { const E = window.CollabEditor; return !!(E && E.kdoc && E.ws && E.ws.readyState === 1 && E.joinedDocId && !E.viewOnly); }, null, { timeout: 30000 });
  await page.waitForTimeout(500);
  // dismiss whatever greets a first visit (a tutorial, an info bar) so the canvas takes the events
  await page.keyboard.press('Escape').catch(() => {});
  return { page, context, srv };
}

// ------------------------------------------------------------------------------------------------ touch helpers
const view = (page) => page.evaluate(() => { const E = window.CollabEditor; return { x: E.panX, y: E.panY, zoom: E.zoom }; });
const selection = (page) => page.evaluate(() => {
  const E = window.CollabEditor; const ids = new Set(E.selection ? [...E.selection] : []);
  if (E.selected && E.selected.id) ids.add(E.selected.id);
  const ps = window.CollabTools && window.CollabTools.pcb && window.CollabTools.pcb.state;
  if (E.DOC_TYPE !== 'kicad_sch' && ps && ps.sel) for (const id of ps.sel) ids.add(String(id));
  return [...ids].sort();
});
const boxSel = (page) => page.evaluate(() => !!window.CollabEditor.boxSel);
const textSelected = (page) => page.evaluate(() => String(window.getSelection() || '').length);
/** Design mm -> page pixels (view.ts worldMm, inverted). */
const clientOf = (page, mm) => page.evaluate(([x, y]) => {
  const E = window.CollabEditor, a = E.api.worldMm({ clientX: 0, clientY: 0 }), b = E.api.worldMm({ clientX: 1000, clientY: 1000 });
  return [(x - a[0]) / (b[0] - a[0]) * 1000, (y - a[1]) / (b[1] - a[1]) * 1000];
}, mm);
const stageBox = (page) => page.evaluate(() => { const r = document.getElementById('stage').getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height }; });
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };
/** Raw touch points through CDP (Input.dispatchTouchEvent): the browser makes the touch pointer events from them. */
async function touchCdp(page) { const s = await page.context().newCDPSession(page); return (type, pts) => s.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], i) => ({ x, y, id: i })) }); }
/** Fingers moving from `from` to `to` (one array of points per finger), in steps, then lifted. */
async function fingers(page, from, to, opts = {}) {
  const t = await touchCdp(page), steps = opts.steps || 10;
  await t('touchStart', from); await page.waitForTimeout(30);
  for (let i = 1; i <= steps; i++) { await t('touchMove', from.map((f, k) => [f[0] + (to[k][0] - f[0]) * i / steps, f[1] + (to[k][1] - f[1]) * i / steps])); await page.waitForTimeout(16); }
  if (opts.beforeUp) await opts.beforeUp();
  await t('touchEnd', []); await page.waitForTimeout(200);
}
async function tap(page, at) { const t = await touchCdp(page); await t('touchStart', [at]); await page.waitForTimeout(60); await t('touchEnd', []); await page.waitForTimeout(300); }
async function hold(page, at, ms = 800) { const t = await touchCdp(page); await t('touchStart', [at]); await page.waitForTimeout(ms); await t('touchEnd', []); await page.waitForTimeout(300); }

// ------------------------------------------------------------------------------------------------ the tests
for (const [name, query] of [['board', `?doc=${PCB}`], ['schematic', `?doc=${SCH}`]]) {
  const { page, context } = await openEditor(query, { phone: true });
  const sb = await stageBox(page);
  const mid = [sb.l + sb.w / 2, sb.t + sb.h / 2];
  check(`${name}: the canvas is on screen (${Math.round(sb.w)}x${Math.round(sb.h)})`, sb.w > 100 && sb.h > 100);
  await shot(page, `${name}-01-open`);

  // one finger dragged pans; no selection box, nothing selected or moved, no text selected
  const v0 = await view(page), sel0 = await selection(page);
  let sawBox = false;
  await fingers(page, [[mid[0] - 60, mid[1] - 60]], [[mid[0] + 40, mid[1] + 20]], { beforeUp: async () => { sawBox = await boxSel(page); await shot(page, `${name}-02-one-finger-drag`); } });
  const v1 = await view(page);
  check(`${name}: one-finger drag pans the view`, Math.abs(v1.x - v0.x - 100) < 3 && Math.abs(v1.y - v0.y - 80) < 3, JSON.stringify({ v0, v1 }));
  check(`${name}: one-finger drag draws no selection box`, !sawBox);
  check(`${name}: one-finger drag selects nothing`, JSON.stringify(await selection(page)) === JSON.stringify(sel0));
  check(`${name}: no page text is selected`, (await textSelected(page)) === 0);

  // a drag that starts on an item pans too, the item stays put
  const itemMm = name === 'board' ? [100, 95] : [100.33, 80.01];
  const at = await clientOf(page, itemMm);
  const docBefore = await page.evaluate(() => window.CollabEditor.kdoc.items.size + ':' + JSON.stringify([...window.CollabEditor.kdoc.items.values()].map((i) => i.x ?? 0)));
  const v2 = await view(page);
  await fingers(page, [at], [[at[0] - 50, at[1] + 30]]);
  const v3 = await view(page);
  check(`${name}: a drag starting on a part pans`, Math.abs(v3.x - v2.x + 50) < 3 && Math.abs(v3.y - v2.y - 30) < 3, JSON.stringify({ v2, v3 }));
  check(`${name}: and does not move the part`, docBefore === await page.evaluate(() => window.CollabEditor.kdoc.items.size + ':' + JSON.stringify([...window.CollabEditor.kdoc.items.values()].map((i) => i.x ?? 0))));

  // two fingers pinch-zoom about their midpoint
  const z0 = (await view(page)).zoom;
  await fingers(page, [[mid[0] - 40, mid[1]], [mid[0] + 40, mid[1]]], [[mid[0] - 100, mid[1]], [mid[0] + 100, mid[1]]], { beforeUp: () => shot(page, `${name}-03-pinch`) });
  const z1 = (await view(page)).zoom;
  check(`${name}: pinch out zooms in (x${(z1 / z0).toFixed(2)})`, z1 / z0 > 2.2 && z1 / z0 < 2.8, `${z0} -> ${z1}`);
  await fingers(page, [[mid[0] - 100, mid[1]], [mid[0] + 100, mid[1]]], [[mid[0] - 50, mid[1]], [mid[0] + 50, mid[1]]]);
  const z2 = (await view(page)).zoom;
  check(`${name}: pinch in zooms out`, z2 < z1 * 0.6, `${z1} -> ${z2}`);

  // a tap on a part selects it, a tap on empty canvas clears it
  const at2 = await clientOf(page, itemMm);
  await tap(page, at2);
  const sel1 = await selection(page);
  check(`${name}: a tap selects the part under the finger`, sel1.length >= 1, JSON.stringify(sel1));
  await shot(page, `${name}-04-tap-select`);
  // an empty spot on the canvas, well clear of the parts: the stage's lower left corner
  const empty = [sb.l + 30, sb.t + sb.h - 30];
  await tap(page, empty);
  check(`${name}: a tap on empty canvas clears the selection`, (await selection(page)).length === 0, JSON.stringify(await selection(page)));

  // a held finger opens the context menu
  await hold(page, mid);
  const menu = await page.evaluate(() => !!document.querySelector('.kc-ctxmenu, [role=menu], .ctxmenu, .kmenu'));
  check(`${name}: a held finger opens the context menu`, menu);
  await shot(page, `${name}-05-long-press-menu`);
  await page.keyboard.press('Escape');
  await context.close();
}

// the mouse keeps KiCad's model: a left drag on empty canvas still draws a selection box
{
  const { page, context } = await openEditor(`?doc=${PCB}`);
  const a = await clientOf(page, [85, 85]), b = await clientOf(page, [130, 105]);
  const v0 = await view(page);
  let sawBox = false;
  await page.mouse.move(a[0], a[1]); await page.mouse.down();
  for (let i = 1; i <= 8; i++) { await page.mouse.move(a[0] + (b[0] - a[0]) * i / 8, a[1] + (b[1] - a[1]) * i / 8); await page.waitForTimeout(16); }
  sawBox = await boxSel(page); await page.mouse.up(); await page.waitForTimeout(200);
  const v1 = await view(page);
  check('mouse: a left drag still draws a selection box', sawBox);
  check('mouse: and does not pan', v0.x === v1.x && v0.y === v1.y);
  check('mouse: the box selects the parts inside', (await selection(page)).length >= 2, JSON.stringify(await selection(page)));
  await context.close();
}

await browser.close();
if (errors.length) { for (const e of errors) console.log('page error: ' + e); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
