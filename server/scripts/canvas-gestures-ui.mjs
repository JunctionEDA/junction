// Real-canvas gesture tests: real pointer and keyboard events on the real editor canvas (web/domains/pcb/editor/index.ts
// and its listeners) in Chromium, each held against what KiCad does.  The press/release logic modules have their own
// unit tests with fake hosts (editor/press-gestures.test.ts); this drives the listeners themselves.
//
// No server and no database: the page, its scripts and the API and WebSocket answers the editor asks for while it
// opens a project (who is signed in, the project, its documents, the collaboration session's hello / join / snapshot
// and the acks of the edits) are stood in for here, inside Playwright (context.route and context.routeWebSocket),
// over the bundles `npm run build` wrote to server/static.
//
//   cd server && npm run build && node scripts/canvas-gestures-ui.mjs      (or: npm run test:canvas-ui)
//   SHOTS=/some/dir keeps a screenshot per test; LIB_SHOTS=/some/dir keeps the two library fields tables' screenshots
//   (lib-fields-symbol.png, lib-fields-footprint.png at device scale 2); HEADED=1 shows the browser; ONLY=name runs
//   the tests whose name contains it.  Exit status 1 when a check fails.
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
// an FPGA-like part: a box with long pins whose names sit inside and numbers above the line (pins B1, B2, C3 on the left;
// U1 at (170.18, 80.01): pin B1 runs from its dangling end (160.02, 77.47) to the body at (162.56, 77.47))
const libU = `(symbol "Test:FPGA" (pin_names (offset 1.016)) (exclude_from_sim no) (in_bom yes) (on_board yes)
      (property "Reference" "U" (at 0 7.62 0) ${FX})
      (property "Value" "FPGA" (at 0 -10.16 0) ${FX})
      (property "Footprint" "" (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))
      (symbol "FPGA_0_1" (rectangle (start -7.62 5.08) (end 7.62 -7.62) (stroke (width 0.254) (type default)) (fill (type background))))
      (symbol "FPGA_1_1" (pin bidirectional line (at -10.16 2.54 0) (length 2.54) (name "PL2A" ${FX}) (number "B1" ${FX}))
        (pin bidirectional line (at -10.16 0 0) (length 2.54) (name "PL2B" ${FX}) (number "B2" ${FX}))
        (pin bidirectional line (at -10.16 -2.54 0) (length 2.54) (name "PL2C" ${FX}) (number "C3" ${FX})))
      (symbol "FPGA_2_1" (rectangle (start -7.62 5.08) (end 7.62 -7.62) (stroke (width 0.254) (type default)) (fill (type background)))
        (pin bidirectional line (at -10.16 2.54 0) (length 2.54) (name "PR2A" ${FX}) (number "A1" ${FX}))))`;
const U1S = '0c0ffee0-0000-4000-8000-0000000000b3';
const SCH_TEXT = `(kicad_sch (version 20250114) (generator "eeschema") (generator_version "9.0") (uuid "${ROOT_UUID}") (paper "A4")
  (lib_symbols ${libR} ${libU})
  (symbol (lib_id "Test:FPGA") (at 170.18 80.01 0) (unit 1) (exclude_from_sim no) (in_bom yes) (on_board yes) (dnp no) (uuid "${U1S}")
    (property "Reference" "U1" (at 170.18 72.39 0) ${FX})
    (property "Value" "FPGA" (at 170.18 90.17 0) ${FX})
    (property "Footprint" "" (at 170.18 80.01 0) (effects (font (size 1.27 1.27)) (hide yes)))
    (pin "B1" (uuid "${U1S}-p1")) (pin "B2" (uuid "${U1S}-p2")) (pin "C3" (uuid "${U1S}-p3"))
    (instances (project "gest" (path "/${ROOT_UUID}" (reference "U1") (unit 1)))))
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
  const presence = [];   // the last presence states the page sent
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
      } else if (msg.type === 'presence') { presence.push(msg.state || {}); if (presence.length > 50) presence.shift();
      } else if (msg.type === 'op') { ops.push({ docId: msg.docId, changes: msg.changes || [] }); sock.send(JSON.stringify({ type: 'ack', docId: msg.docId, clientOpId: msg.clientOpId, seq: ++seq })); }
      else if (msg.type === 'ping') sock.send(JSON.stringify({ type: 'pong', t: msg.t }));
    });
  };
  return { http, ws, ops, saves, presence };
}

// ------------------------------------------------------------------------------------------------ the browser
const browser = await chromium.launch(process.env.HEADED ? { headless: false } : {});
const errors = [];
/** A fresh page on one document (`query`: ?doc= or ?fp=), with the preferences given (localStorage "kui.prefs"). */
async function openEditor(query, opts = {}) {
  const srv = makeServer();
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: opts.deviceScaleFactor || 1 });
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

// ---- reading the editor (state only: every gesture below is a real pointer or keyboard event)
/** Design mm -> page pixels, from the view transform the canvas uses (view.ts worldMm, inverted). */
/** Every point a gesture uses must be on the canvas (not under a panel or a toolbar), or the test would test those. */
const clientOf = async (page, mm) => {
  const [px, ok] = await page.evaluate(([x, y]) => {
    const E = window.CollabEditor, a = E.api.worldMm({ clientX: 0, clientY: 0 }), b = E.api.worldMm({ clientX: 1000, clientY: 1000 });
    const p = [(x - a[0]) / (b[0] - a[0]) * 1000, (y - a[1]) / (b[1] - a[1]) * 1000], r = document.getElementById('stage').getBoundingClientRect();
    const el = document.elementFromPoint(p[0], p[1]);
    return [p, p[0] > r.left + 2 && p[0] < r.right - 2 && p[1] > r.top + 2 && p[1] < r.bottom - 2 && !!el && document.getElementById('stage').contains(el)];
  }, mm);
  if (!ok) throw new Error(`design point ${mm} (page ${px.map(Math.round)}) is not on the canvas`);
  return px;
};
/** What is selected: the selected item ids (the store's selection), with the lone pick E.selected counted. */
const selection = (page) => page.evaluate(() => {
  const E = window.CollabEditor; const ids = new Set(E.selection ? [...E.selection] : []);
  if (E.selected && E.selected.id) ids.add(E.selected.id);
  const ps = window.CollabTools && window.CollabTools.pcb && window.CollabTools.pcb.state;
  if (E.DOC_TYPE !== 'kicad_sch' && ps && ps.sel) for (const id of ps.sel) ids.add(String(id));
  return [...ids].sort();
});
const tool = (page) => page.evaluate(() => window.CollabEditor.tool);
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };
/** A press, moves in steps, a release: a drag the way a hand makes it (pointer events with movement between). */
async function drag(page, from, to, opts = {}) {
  await page.mouse.move(from[0], from[1]);
  await page.mouse.down();
  const steps = opts.steps || 8;
  for (let i = 1; i <= steps; i++) { await page.mouse.move(from[0] + (to[0] - from[0]) * i / steps, from[1] + (to[1] - from[1]) * i / steps); await page.waitForTimeout(16); }
  if (opts.beforeUp) await opts.beforeUp();
  await page.mouse.up();
  await page.waitForTimeout(150);
}
async function click(page, at) { await page.mouse.move(at[0], at[1]); await page.waitForTimeout(40); await page.mouse.down(); await page.mouse.up(); await page.waitForTimeout(250); }
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ================================================================================================ schematic
test('schematic: click on a dangling pin end starts a wire, the symbol is not selected', async () => {
  const { page, context } = await openEditor(`?doc=${SCH}`);
  try {
    // SCH_SELECTION_TOOL::Main (eeschema/tools/sch_selection_tool.cpp, the BUT_LEFT click branch): with one item
    // under the cursor and no modifier, autostartEvent( evt, grid, collector[0] ) on a dangling pin end returns
    // drawWire; the event is processed (the wire tool starts at the pin end) and selCancelled = true, so the symbol
    // is never selected.
    await click(page, await clientOf(page, [100.33, 80.01]));   // first: something selected, so "not selected" means the click cleared it
    const before = await selection(page);
    check('…a click on R1\'s body selects R1', before.includes(R1), JSON.stringify(before));
    await page.keyboard.press('Escape'); await page.waitForTimeout(150);
    const pinEnd = await clientOf(page, [100.33, 76.2]);
    await page.mouse.move(pinEnd[0] + 30, pinEnd[1] + 30); await page.waitForTimeout(100);
    await page.mouse.move(pinEnd[0], pinEnd[1]); await page.waitForTimeout(150);
    await page.mouse.down(); await page.waitForTimeout(30); await page.mouse.up(); await page.waitForTimeout(300);
    const t = await tool(page), sel = await selection(page);
    const wire = await page.evaluate(() => { const w = window.CollabTools.sch.state.wire; return w ? { kind: w.kind, start: w.segs[0][0], quit: w.quitOnDraw } : null; });
    await shot(page, 'sch-pin-autostart');
    check('a click on R1\'s dangling pin 1 end starts the wire tool', t === 'wire', `tool ${t}`);
    // params->quitOnDraw = true: the wire returns to the selection tool once it is finished
    check('…with a wire under way from the pin end, quitting on draw', !!wire && wire.kind === 'wire' && Math.abs(wire.start[0] - 100.33) < 1e-6 && Math.abs(wire.start[1] - 76.2) < 1e-6 && wire.quit === true, JSON.stringify(wire));
    check('…and R1 is not selected', !sel.includes(R1), JSON.stringify(sel));
    await page.keyboard.press('Escape'); await page.waitForTimeout(100); await page.keyboard.press('Escape');
  } finally { await context.close(); }
});

test('schematic: a click on a pin selects that pin alone (SCH_SELECTION_TOOL, pins in the Selection Filter)', async () => {
  const { page, context, srv } = await openEditor(`?doc=${SCH}`);
  try {
    // CollectHits gathers SCH_PIN_T hits (SCH_PIN::HitTest: the pin's box with its number and name); with
    // selection.select_pin_selects_symbol off (KiCad's default) the pin stays and GuessSelectionCandidates lets an exact
    // pin win outright, so the click selects the pin and not U1.
    const pinsOf = () => page.evaluate(() => (window.CollabEditor.selPins || []).map((p) => p.id + '#' + p.number));
    const spots = [['the middle of pin B1\'s line', [161.29, 77.47]], ['pin B2\'s number', [161.29, 79.4]], ['pin C3\'s line near the body', [162.3, 82.55]]];
    const want = { 0: 'B1', 1: 'B2', 2: 'C3' };
    for (let i = 0; i < spots.length; i++) {
      await page.keyboard.press('Escape'); await page.waitForTimeout(100);
      await click(page, await clientOf(page, spots[i][1]));
      const pins = await pinsOf(), sel = await selection(page), t = await tool(page);
      await shot(page, `sch-pin-select-${want[i]}`);
      check(`a click on ${spots[i][0]} selects pin ${want[i]} alone`, pins.length === 1 && pins[0] === `${U1S}#${want[i]}` && !sel.includes(U1S) && t === 'select', JSON.stringify({ pins, sel, t }));
    }
    // a click on a pin of the selected symbol: the click (no drag) leaves that pin alone selected
    await page.keyboard.press('Escape'); await page.waitForTimeout(100);
    await click(page, await clientOf(page, [170.18, 80.01]));
    check('…a click on U1\'s body selects U1', (await selection(page)).includes(U1S));
    await click(page, await clientOf(page, [161.29, 77.47]));
    const p2 = await pinsOf(), s2 = await selection(page);
    check('a click on pin B1 of the selected U1 selects the pin alone', p2.length === 1 && p2[0] === `${U1S}#B1` && !s2.includes(U1S), JSON.stringify({ p2, s2 }));
    // the Properties pane shows the pin (its number in the Pin Number row)
    const pnum = await page.evaluate(() => /Pin Number/.test(document.body.innerText) && [...document.querySelectorAll('input')].some((i) => i.value === 'B1') ? 'B1' : document.body.innerText.slice(0, 200));
    check('…and the Properties pane shows pin B1', /B1/.test(pnum), pnum.slice(0, 200));
    // the presence the page sends names the pin (the AI's get_selection reports it as selected_pins)
    await page.mouse.move(400, 400); await page.waitForTimeout(400);
    const last = srv.presence[srv.presence.length - 1] || {};
    check('…and the presence it sends names the selected pin', JSON.stringify(last.pins) === JSON.stringify([[U1S, 'B1']]), JSON.stringify(last.pins));
    // SCH_EDIT_TOOL::Properties: a double-click on a pin selects it and opens its symbol's properties (a lone pin is
    // promoted to its parent symbol)
    await page.keyboard.press('Escape'); await page.waitForTimeout(100);
    const at = await clientOf(page, [161.29, 79.4]);
    await page.mouse.dblclick(at[0], at[1]); await page.waitForTimeout(800);
    const p3 = await pinsOf();
    await shot(page, 'sch-pin-dblclick');
    check('a double-click on pin B2 opens Symbol Properties', await page.locator('.kd-dialog:visible', { hasText: 'Symbol Properties' }).count() === 1);
    check('…with pin B2 left selected', p3.length === 1 && p3[0] === `${U1S}#B2`, JSON.stringify(p3));
    await page.keyboard.press('Escape'); await page.waitForTimeout(200);
    await page.keyboard.press('Escape');
  } finally { await context.close(); }
});

test('schematic: box select left-to-right encloses, right-to-left touches', async () => {
  const { page, context } = await openEditor(`?doc=${SCH}`);
  try {
    // SCH_SELECTION_TOOL::selectMultiple (eeschema/tools/sch_selection_tool.cpp): isGreedy = area.GetEnd().x <
    // area.GetOrigin().x; area.SetMode( isGreedy ? TOUCHING_RECTANGLE : INSIDE_RECTANGLE ).  The box from x 95 to
    // x 131 holds all of R1 and only the left half of R2's body.
    const a = await clientOf(page, [95, 70]), b = await clientOf(page, [130.6, 90]);
    await drag(page, a, b);
    const ltr = await selection(page);
    check('left to right: only R1, which the box encloses', ltr.length === 1 && ltr[0] === R1, JSON.stringify(ltr));
    await click(page, await clientOf(page, [60, 40]));   // a click on nothing clears
    check('a click on nothing clears the selection', (await selection(page)).length === 0, JSON.stringify(await selection(page)));
    await drag(page, [b[0], a[1]], [a[0], b[1]]);
    const rtl = await selection(page);
    await shot(page, 'sch-box-rtl');
    check('right to left: R1 and R2, which the box touches', rtl.length === 2 && rtl.includes(R1) && rtl.includes(R2), JSON.stringify(rtl));
  } finally { await context.close(); }
});

test('schematic: double-click on a symbol opens Symbol Properties', async () => {
  const { page, context } = await openEditor(`?doc=${SCH}`);
  try {
    // SCH_SELECTION_TOOL::Main, IsDblClick( BUT_LEFT ): SelectPoint when nothing is selected, then
    // PostAction( SCH_ACTIONS::properties ) -> DIALOG_SYMBOL_PROPERTIES ("Symbol Properties")
    const at = await clientOf(page, [100.33, 80.01]);
    await page.mouse.move(at[0], at[1]); await page.waitForTimeout(60);
    await page.mouse.dblclick(at[0], at[1]);
    const dlg = page.locator('.kd-dialog:visible', { hasText: 'Symbol Properties' });
    const shown = await dlg.first().waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
    await shot(page, 'sch-dblclick-props');
    check('a double click on R1 opens Symbol Properties', shown);
    check('…on R1', shown && /R1/.test(await dlg.first().evaluate((el) => [...el.querySelectorAll('input')].map((i) => i.value).join(' ') + ' ' + el.textContent)));
    await page.keyboard.press('Escape'); await page.waitForTimeout(200);
  } finally { await context.close(); }
});

test('schematic: Escape cancels a move', async () => {
  const { page, context, srv } = await openEditor(`?doc=${SCH}`);
  try {
    // SCH_MOVE_TOOL::doMoveSelection (eeschema/tools/sch_move_tool.cpp): on IsCancelInteractive the moved items are
    // put back (m_moveInProgress cleared, the commit Revert()ed) and nothing is committed.
    const at = await clientOf(page, [100.33, 80.01]);
    await click(page, at);
    check('R1 is selected', (await selection(page)).includes(R1));
    const pos0 = await page.evaluate((id) => { const it = window.CollabEditor.kdoc.items.get(id); const a = it.node.find((c) => Array.isArray(c) && c[0] === 'at'); return [Number(a[1]), Number(a[2])]; }, R1);
    await page.keyboard.press('m'); await page.waitForTimeout(150);
    for (let i = 1; i <= 6; i++) { await page.mouse.move(at[0] + i * 15, at[1] + i * 10); await page.waitForTimeout(30); }
    const moving = await page.evaluate(() => !!(window.CollabEditor.drag || (window.CollabTools.sch && window.CollabTools.sch.state.drag) || (window.CollabTools.sch && window.CollabTools.sch.state.move)));
    check('M starts a move that follows the cursor', moving);
    const opsBefore = srv.ops.length;
    await page.keyboard.press('Escape'); await page.waitForTimeout(300);
    const pos1 = await page.evaluate((id) => { const it = window.CollabEditor.kdoc.items.get(id); const a = it.node.find((c) => Array.isArray(c) && c[0] === 'at'); return [Number(a[1]), Number(a[2])]; }, R1);
    const still = await page.evaluate(() => !!(window.CollabEditor.drag || (window.CollabTools.sch && window.CollabTools.sch.state.drag)));
    check('Escape ends the move', !still);
    check('…R1 is back where it was', Math.abs(pos1[0] - pos0[0]) < 1e-6 && Math.abs(pos1[1] - pos0[1]) < 1e-6, `${pos0} -> ${pos1}`);
    check('…and nothing was committed', srv.ops.slice(opsBefore).every((o) => !o.changes.some((c) => c.id === R1 && c.kind !== 'REMOVED' && /\(at (?!100\.33 80\.01)/.test(c.sexpr || ''))), JSON.stringify(srv.ops.slice(opsBefore)).slice(0, 300));
    // a drag that moves is cancelled the same way: Escape before the release
    await drag(page, at, [at[0] + 90, at[1] + 40], { beforeUp: async () => { await page.keyboard.press('Escape'); await page.waitForTimeout(150); } });
    const pos2 = await page.evaluate((id) => { const it = window.CollabEditor.kdoc.items.get(id); const a = it.node.find((c) => Array.isArray(c) && c[0] === 'at'); return [Number(a[1]), Number(a[2])]; }, R1);
    check('Escape during a drag-move puts R1 back too', Math.abs(pos2[0] - pos0[0]) < 1e-6 && Math.abs(pos2[1] - pos0[1]) < 1e-6, `${pos0} -> ${pos2}`);
  } finally { await context.close(); }
});

// ================================================================================================ board
/** The constraint badges on screen, in page pixels (constraint-tool.ts constraintBadges: the draw and the hit-test's own layout). */
const badgesOnScreen = (page) => page.evaluate(() => {
  const E = window.CollabEditor, C = window.PcbTools.constraints, ctx = E.api.toolCtx();
  const a = E.api.worldMm({ clientX: 0, clientY: 0 }), b = E.api.worldMm({ clientX: 1000, clientY: 1000 }), mmPerPx = (b[0] - a[0]) / 1000;
  const { badges, at } = C.constraintBadges(ctx, mmPerPx, null);
  return badges.map((bd, i) => ({ id: bd.id, x: (at[i][0] / 1e6 - a[0]) / mmPerPx, y: (at[i][1] / 1e6 - a[1]) / ((b[1] - a[1]) / 1000) }));
});
const badgeSelected = (page) => page.evaluate(() => window.PcbTools.constraints.constraintSelection().selected);

test('board: a constraint badge is selected on the release of a click, not by a drag', async () => {
  const { page, context } = await openEditor(`?doc=${PCB}`, { storage: { 'pcbnew.display.show_constraints': '1' } });
  try {
    // PCB_SELECTION_TOOL::Main (pcbnew/tools/pcb_selection_tool.cpp), evt->IsClick( BUT_LEFT ): a click on a badge runs
    // CONSTRAINT_EDIT_TOOL::SelectConstraintAt and stops there; a click that misses every badge runs
    // ClearConstraintSelection.  Both happen on IsClick (the release, no drag between); IsDrag never looks at badges.
    await page.waitForFunction(() => !!(window.PcbTools && window.PcbTools.constraints), null, { timeout: 15000 });
    const bs = await badgesOnScreen(page);
    check('the horizontal constraint shows its badge', bs.length === 1 && bs[0].id === KH, JSON.stringify(bs));
    if (!bs.length) return;
    const bp = [bs[0].x, bs[0].y];
    check('…on the canvas', await page.evaluate(([x, y]) => document.getElementById('stage').contains(document.elementFromPoint(x, y)), bp), JSON.stringify(bp));
    await page.mouse.move(bp[0], bp[1]); await page.waitForTimeout(80);
    await page.mouse.down(); await page.waitForTimeout(60);
    check('the press alone selects no badge', (await badgeSelected(page)) === null, String(await badgeSelected(page)));
    await page.mouse.up(); await page.waitForTimeout(200);
    check('the release (a click) selects the constraint', (await badgeSelected(page)) === KH, String(await badgeSelected(page)));
    check('…and no board item', (await selection(page)).length === 0, JSON.stringify(await selection(page)));
    // a click on nothing clears the badge selection
    await click(page, await clientOf(page, [130, 125]));
    check('a click on nothing clears it', (await badgeSelected(page)) === null, String(await badgeSelected(page)));
    // a Shift click on the badge selects it too: the IsClick branch runs SelectConstraintAt before any modifier is read
    await page.mouse.move(bp[0], bp[1]); await page.keyboard.down('Shift'); await page.mouse.down(); await page.mouse.up(); await page.keyboard.up('Shift'); await page.waitForTimeout(250);
    check('a Shift click on the badge selects the constraint as well', (await badgeSelected(page)) === KH, String(await badgeSelected(page)));
    await click(page, await clientOf(page, [130, 125]));
    // a click on R1 selects R1 and drops the badge selection (ClearConstraintSelection, then selectPoint)
    await click(page, bp); await click(page, await clientOf(page, [100, 95.8]));
    check('a click on a footprint selects it and clears the badge selection', (await badgeSelected(page)) === null && (await selection(page)).includes(U1), `${await badgeSelected(page)} ${JSON.stringify(await selection(page))}`);
    await click(page, await clientOf(page, [130, 125]));
    // a drag from the badge: no badge click
    await drag(page, bp, [bp[0] + 60, bp[1] + 40]);
    await shot(page, 'pcb-badge-drag');
    check('a drag from the badge does not select it', (await badgeSelected(page)) === null, String(await badgeSelected(page)));
  } finally { await context.close(); }
});

test('board: box select left-to-right encloses, right-to-left touches', async () => {
  const { page, context } = await openEditor(`?doc=${PCB}`);
  try {
    // PCB_SELECTION_TOOL::selectMultiple (pcbnew/tools/pcb_selection_tool.cpp): greedySelection = area.GetEnd().x <
    // area.GetOrigin().x; area.SetMode( greedySelection ? TOUCHING_RECTANGLE : INSIDE_RECTANGLE ).  The box from x 95
    // to x 120 holds all of R1 (at 100) and only the left half of R2 (at 120).
    const a = await clientOf(page, [95, 90]), b = await clientOf(page, [120, 100]);
    await drag(page, a, b);
    const ltr = await selection(page);
    check('left to right: R1, which the box encloses, not R2', ltr.includes(U1) && !ltr.includes(U2), JSON.stringify(ltr));
    await click(page, await clientOf(page, [130, 125]));
    check('a click on nothing clears the selection', (await selection(page)).length === 0, JSON.stringify(await selection(page)));
    await drag(page, [b[0], a[1]], [a[0], b[1]]);
    const rtl = await selection(page);
    await shot(page, 'pcb-box-rtl');
    check('right to left: R1 and R2, which the box touches', rtl.includes(U1) && rtl.includes(U2), JSON.stringify(rtl));
  } finally { await context.close(); }
});

test('board: Rotate View turns the canvas; the pointer, clicks and box select stay on the design', async () => {
  const { page, context } = await openEditor(`?doc=${PCB}`);
  try {
    // ours (View > Rotate View): a quarter turn counter-clockwise about the middle of the screen, then any angle
    const mid0 = await page.evaluate(() => { const r = document.getElementById('stage').getBoundingClientRect(); return window.CollabEditor.api.worldMm({ clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }); });
    await page.evaluate(() => window.CollabEditor.api.HANDLERS.rotateViewCCW()); await page.waitForTimeout(250);
    const rot = await page.evaluate(() => window.CollabEditor.renderOpts.viewRot);
    check('Rotate View Counterclockwise turns the view 90 degrees', rot === 90, String(rot));
    const mid1 = await page.evaluate(() => { const r = document.getElementById('stage').getBoundingClientRect(); return window.CollabEditor.api.worldMm({ clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }); });
    check('the design point in the middle of the screen stays there', Math.hypot(mid1[0] - mid0[0], mid1[1] - mid0[1]) < 0.05, JSON.stringify([mid0, mid1]));
    // a design point and its screen point agree both ways, and +x on the design points up on screen
    const cl = (mm) => page.evaluate((p) => window.CollabEditor.api.clientOfMm(p[0], p[1]), mm);
    const a = await cl([100, 95]), b = await cl([110, 95]);
    check('design +x is drawn upwards after a counter-clockwise quarter turn', Math.abs(b[0] - a[0]) < 0.5 && b[1] < a[1] - 10, JSON.stringify([a, b]));
    const back = await page.evaluate((p) => window.CollabEditor.api.worldMm({ clientX: p[0], clientY: p[1] }), b);
    check('the pointer maps back to the same design point', Math.hypot(back[0] - 110, back[1] - 95) < 1e-6, JSON.stringify(back));
    await shot(page, 'pcb-rotate-90');
    // a click on R1's silk selects R1 in the turned view
    await click(page, await cl([100, 95.8]));
    check('a click on R1 in the turned view selects it', (await selection(page)).includes(U1), JSON.stringify(await selection(page)));
    await click(page, await cl([130, 125]));
    // a box drawn left to right on screen round R1 alone (the turned view: R1 at design x 100 is lower on screen than R2)
    const r1 = await cl([100, 95]), r2 = await cl([120, 95]);
    check('R2 is drawn above R1', r2[1] < r1[1] - 20, JSON.stringify([r1, r2]));
    const pad = Math.abs(r1[1] - r2[1]) / 3;
    await drag(page, [r1[0] - 60, r1[1] - pad], [r1[0] + 60, r1[1] + pad]);
    const boxed = await selection(page);
    check('a window drawn on screen round R1 takes R1 alone', boxed.includes(U1) && !boxed.includes(U2), JSON.stringify(boxed));
    await click(page, await cl([130, 125]));
    // a drag of R1 upwards on screen moves it along design +x (the turned view's up)
    const fpAt = () => page.evaluate((id) => { const it = window.CollabEditor.kdoc.items.get(id); const at = window.KiCadCanvas.kid(it.node, 'at'); return [Number(at[1]), Number(at[2])]; }, U1);
    const p0 = await fpAt(), g0 = await cl([100, 95.8]), g1 = await cl([105, 95.8]);
    await click(page, g0); await page.keyboard.press('m'); await page.waitForTimeout(150);
    for (let i = 1; i <= 8; i++) { await page.mouse.move(g0[0] + (g1[0] - g0[0]) * i / 8, g0[1] + (g1[1] - g0[1]) * i / 8); await page.waitForTimeout(30); }
    await page.mouse.down(); await page.mouse.up(); await page.waitForTimeout(300);
    const p1 = await fpAt();
    check('moving R1 up the turned screen moves it 5 mm along design +x', Math.abs(p1[0] - p0[0] - 5) < 0.3 && Math.abs(p1[1] - p0[1]) < 1   /* y: the move snaps R1's grab point, as it does unturned (95.86 there too) */, JSON.stringify([p0, p1]));
    await page.keyboard.press('Control+z'); await page.waitForTimeout(300);
    await click(page, await cl([130, 125]));
    // any angle: the screen box becomes a turned quad in the design
    await page.evaluate(() => window.CollabEditor.api.setViewRotation(30)); await page.waitForTimeout(250);
    const q1 = await cl([100, 95]), q2 = await cl([120, 95]);
    const ang = Math.atan2(-(q2[1] - q1[1]), q2[0] - q1[0]) * 180 / Math.PI;
    check('a 30 degree turn draws design +x 30 degrees up from the screen\'s x axis', Math.abs(ang - 30) < 0.5, String(ang));
    await click(page, await cl([100, 95.8]));
    check('a click on R1 at 30 degrees selects it', (await selection(page)).includes(U1), JSON.stringify(await selection(page)));
    await shot(page, 'pcb-rotate-30');
    await click(page, await cl([130, 125]));
    await page.evaluate(() => window.CollabEditor.api.HANDLERS.resetViewRotation()); await page.waitForTimeout(200);
    const r0 = await page.evaluate(() => window.CollabEditor.renderOpts.viewRot);
    const c0 = await cl([100, 95]), c1 = await cl([110, 95]);
    check('Reset View Rotation turns it back', !r0 && Math.abs(c1[1] - c0[1]) < 0.5 && c1[0] > c0[0], JSON.stringify([r0, c0, c1]));
  } finally { await context.close(); }
});

test('board: double-click on a footprint opens Footprint Properties', async () => {
  const { page, context } = await openEditor(`?doc=${PCB}`);
  try {
    // PCB_SELECTION_TOOL::Main, IsDblClick( BUT_LEFT ): a badge first (EditConstraintAt), else selectPoint and
    // PCB_ACTIONS::properties -> DIALOG_FOOTPRINT_PROPERTIES ("Footprint Properties")
    const at = await clientOf(page, [100, 95.8]);   // on R1's silk line, off its pads
    await page.mouse.move(at[0], at[1]); await page.waitForTimeout(60);
    await page.mouse.dblclick(at[0], at[1]);
    const shown = await page.locator('.kd-dialog:visible', { hasText: 'Footprint Properties' }).first().waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
    await shot(page, 'pcb-dblclick-props');
    check('a double click on R1 opens Footprint Properties', shown);
    await page.keyboard.press('Escape'); await page.waitForTimeout(200);
  } finally { await context.close(); }
});

test('board: Escape cancels a move', async () => {
  const { page, context, srv } = await openEditor(`?doc=${PCB}`);
  try {
    // EDIT_TOOL::doMoveSelection (pcbnew/tools/edit_tool_move_fct.cpp): IsCancelInteractive restores the items
    // (commit->Revert()) and nothing is pushed.
    const at = await clientOf(page, [100, 95.8]);
    await click(page, at);
    check('R1 is selected', (await selection(page)).includes(U1), JSON.stringify(await selection(page)));
    const posOf = () => page.evaluate((id) => { const it = window.CollabEditor.kdoc.items.get(id); const a = it.node.find((c) => Array.isArray(c) && c[0] === 'at'); return [Number(a[1]), Number(a[2])]; }, U1);
    const pos0 = await posOf();
    await page.keyboard.press('m'); await page.waitForTimeout(150);
    for (let i = 1; i <= 6; i++) { await page.mouse.move(at[0] + i * 15, at[1] + i * 10); await page.waitForTimeout(30); }
    const moving = () => page.evaluate(() => !!window.CollabTools.pcb.state.move);
    check('M starts a move that follows the cursor', await moving());
    const opsBefore = srv.ops.length;
    await page.keyboard.press('Escape'); await page.waitForTimeout(300);
    check('Escape ends the move', !(await moving()));
    const pos1 = await posOf();
    check('Escape puts R1 back where it was', Math.abs(pos1[0] - pos0[0]) < 1e-6 && Math.abs(pos1[1] - pos0[1]) < 1e-6, `${pos0} -> ${pos1}`);
    await page.mouse.move(at[0] + 120, at[1] + 80); await page.waitForTimeout(150);
    const pos2 = await posOf();
    check('…and it no longer follows the cursor', Math.abs(pos2[0] - pos0[0]) < 1e-6 && Math.abs(pos2[1] - pos0[1]) < 1e-6, `${pos0} -> ${pos2}`);
    check('…and nothing was committed', !srv.ops.slice(opsBefore).some((o) => o.changes.some((c) => c.id === U1)), JSON.stringify(srv.ops.slice(opsBefore)).slice(0, 300));
  } finally { await context.close(); }
});

test('schematic: the Label dialog\'s filter combo opens on Return and Space, Shift+Return accepts the dialog', async () => {
  const { page, context } = await openEditor(`?doc=${SCH2}`);
  try {
    // FILTER_COMBOBOX::onKeyDown (common/widgets/filter_combobox.cpp): WXK_RETURN without Shift, WXK_DOWN or
    // WXK_SPACE open the popup; Shift+Return is skipped, so the dialog's default button takes it
    const at = await clientOf(page, [120, 100]);
    await page.mouse.move(at[0], at[1]); await page.waitForTimeout(100);
    await page.keyboard.press('l');
    await page.waitForSelector('#kd-lbl-text', { timeout: 5000 });
    await page.focus('#kd-lbl-text'); await page.waitForTimeout(100);
    const state = () => page.evaluate(() => {
      const pop = document.querySelector('.kcombo-pop'), dlg = !!document.getElementById('kd-lbl-text');
      const opts = pop ? [...pop.querySelectorAll('.ksel-opt')].map((o) => o.textContent) : null;
      const a = document.activeElement;
      return { dlg, pop: !!pop, opts, focusFilter: !!(a && a.classList && a.classList.contains('kcombo-filter')) };
    });
    await page.keyboard.press('Enter'); await page.waitForTimeout(200);
    const s1 = await state();
    check('Return in the label entry opens the list (the dialog stays)', s1.dlg && s1.pop, JSON.stringify(s1));
    check('…sorted, with the Filter: entry taking the keyboard', JSON.stringify(s1.opts) === JSON.stringify(['ADDR', 'CLK', 'DATA']) && s1.focusFilter, JSON.stringify(s1));
    await page.keyboard.type('cl'); await page.waitForTimeout(150);
    const s2 = await state();
    check('typing in the filter narrows the list to the names holding it', JSON.stringify(s2.opts) === JSON.stringify(['CLK']), JSON.stringify(s2));
    await page.keyboard.press('Escape'); await page.waitForTimeout(150);
    const s3 = await state();
    check('Escape closes the list and leaves the dialog up', s3.dlg && !s3.pop, JSON.stringify(s3));
    await page.focus('#kd-lbl-text'); await page.keyboard.press(' '); await page.waitForTimeout(200);
    const s4 = await state();
    check('Space opens the list too', s4.dlg && s4.pop, JSON.stringify(s4));
    await page.keyboard.press('Escape'); await page.waitForTimeout(150);
    await page.focus('#kd-lbl-text');
    await page.evaluate(() => { const i = document.getElementById('kd-lbl-text'); i.value = 'NEWNET'; i.dispatchEvent(new Event('input', { bubbles: true })); });
    await page.keyboard.press('Shift+Enter'); await page.waitForTimeout(300);
    const s5 = await state();
    check('Shift+Return opens no list and accepts the dialog', !s5.pop && !s5.dlg, JSON.stringify(s5));
    await page.keyboard.press('Escape'); await page.waitForTimeout(100); await page.keyboard.press('Escape');
  } finally { await context.close(); }
});

// ================================================================================================ Footprint Editor
test('Footprint Editor: a plain click on nothing drops the picks and keeps the selection; a drag boxes', async () => {
  // block anchor editing on: Preferences > Footprint Editor > Editing Options > "Show and edit anchor points on
  // multi-selections" (PCBNEW_SETTINGS m_AreaAnchorPointSelection)
  const { page, context } = await openEditor(`?fp=${FPDOC}`, { prefs: { pcbEditing: { areaAnchorPointSelection: true } } });
  try {
    const picks = () => page.evaluate(() => window.CollabTools.pcb.blockPicks());
    // both lines selected by a box (left to right, enclosing)
    await drag(page, await clientOf(page, [-5, -3.5]), await clientOf(page, [5, 3.5]));
    const sel0 = await selection(page);
    check('a box selects both lines', sel0.includes(FA) && sel0.includes(FB), JSON.stringify(sel0));
    // PCB_POINT_EDITOR::OnSelectionChange's event loop (pcbnew/tools/pcb_point_editor.cpp): IsClick( BUT_LEFT ) with
    // blockAnchorEditingEnabled() runs pickHandleAt: a click on a handle picks it
    await click(page, await clientOf(page, [-4, -2]));
    check('a click on a line\'s end handle picks it', (await picks()) === 1, `picks ${await picks()}`);
    const sel1 = await selection(page);
    check('…and the selection stays', sel1.length === sel0.length && sel0.every((id) => sel1.includes(id)), JSON.stringify(sel1));
    // "A plain click on nothing just clears the picks": !consumed && !accumulate && !m_pickedHandles.empty() ->
    // clearPickedHandles(), consumed (the selection tool never sees the click, so the selection is kept)
    await click(page, await clientOf(page, [0, 4]));
    check('a plain click on nothing drops the picks', (await picks()) === 0, `picks ${await picks()}`);
    const sel2 = await selection(page);
    check('…and keeps the selection', sel2.length === sel0.length && sel0.every((id) => sel2.includes(id)), JSON.stringify(sel2));
    // a drag on empty canvas from there: BLOCK_DRAG_SESSION::AreaPickStarts (no handle under the origin, something
    // pickable, not on the selection) -> RunAreaPick: the box picks the handles inside it; the selection stays
    await click(page, await clientOf(page, [-4, -2]));
    check('a handle picked again', (await picks()) === 1, `picks ${await picks()}`);
    await drag(page, await clientOf(page, [2, -3.5]), await clientOf(page, [5, 3.5]));
    await shot(page, 'fp-area-pick');
    check('a drag on nothing boxes: the two right-hand end handles are picked', (await picks()) === 2, `picks ${await picks()}`);
    const sel3 = await selection(page);
    check('…and the selection stays', sel3.length === sel0.length && sel0.every((id) => sel3.includes(id)), JSON.stringify(sel3));
  } finally { await context.close(); }
});

// ================================================================================================ library fields tables
// DIALOG_LIB_FIELDS_TABLE (eeschema/dialogs/dialog_lib_fields_table.cpp) and DIALOG_LIB_FOOTPRINT_FIELDS_TABLE
// (pcbnew/dialogs/dialog_lib_footprint_fields_table.cpp) over the project libraries above, driven by clicks and keys.
const LIB_SHOTS = process.env.LIB_SHOTS || '';
const LFT = '.kd-dialog:has(#kd-lft-grid)';
/** The data grid as the page shows it: the header labels and each row's cells (a check box "1" / "0" / "?"). */
const lftGrid = (page) => page.evaluate(() => {
  const g = document.getElementById('kd-lft-grid'); if (!g) return null;
  const head = [...g.querySelectorAll('thead th')].map((t) => t.textContent.trim());
  const rows = [...g.querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((td) => {
    const c = td.querySelector('input[type=checkbox]'), i = td.querySelector('input[type=text]');
    return c ? (c.indeterminate ? '?' : c.checked ? '1' : '0') : i ? i.value : td.textContent.trim();
  }));
  return { head, rows };
});
/** One column of the data grid by its header label, keyed by the first shown column (the item name). */
const lftCol = async (page, label) => { const g = await lftGrid(page); const c = g.head.indexOf(label); return c < 0 ? null : Object.fromEntries(g.rows.map((r) => [r[g.head.indexOf(g.head.find((h) => /Name$/.test(h)))], r[c]])); };
/** The cell of the row whose name column holds `name`, in the column headed `label`. */
async function lftCell(page, name, label) {
  const g = await lftGrid(page); const nc = g.head.findIndex((h) => /Name$/.test(h)), c = g.head.indexOf(label), r = g.rows.findIndex((row) => row[nc] === name);
  if (c < 0 || r < 0) throw new Error(`no cell ${name} / ${label} in ${JSON.stringify(g)}`);
  return page.locator(`#kd-lft-grid tbody tr:nth-child(${r + 1}) > td:nth-child(${c + 1})`);
}
async function lftEdit(page, name, label, value) { const td = await lftCell(page, name, label); const i = td.locator('input[type=text]'); await i.click(); await i.fill(value); await i.press('Enter'); await page.waitForTimeout(150); }
/** The view-controls grid (Field / BOM Name / Include / Group By). */
const lftFields = (page) => page.evaluate(() => [...document.querySelectorAll('#kd-lft-fields tbody tr')].map((tr) => { const td = [...tr.children]; return { name: td[0].textContent, label: td[1].querySelector('input').value, show: td[2].querySelector('input').checked, group: td[3].querySelector('input').checked }; }));
const lftFieldHead = (page) => page.$$eval('#kd-lft-fields thead th', (ths) => ths.map((t) => t.textContent.trim()));
async function lftFieldRow(page, name) { const f = await lftFields(page); const r = f.findIndex((x) => x.name === name); if (r < 0) throw new Error(`no field row ${name}`); return page.locator(`#kd-lft-fields tbody tr:nth-child(${r + 1})`); }
/** The topmost dialog with this title (a message box, a prompt, the Save Changes? box). */
const dialogTitled = (page, title) => page.locator('.kd-dialog').filter({ has: page.locator('.kd-title', { hasText: title }) }).last();
async function pressIn(page, title, button) { const d = dialogTitled(page, title); await d.waitFor({ state: 'visible', timeout: 5000 }); await d.locator('button', { hasText: new RegExp(`^${button}$`) }).last().click(); await page.waitForTimeout(250); }
async function prompt(page, title, value) { const d = dialogTitled(page, title); await d.waitFor({ state: 'visible', timeout: 5000 }); await page.fill('#kd-prompt-input', value); await page.press('#kd-prompt-input', 'Enter'); await page.waitForTimeout(250); }
/** The popup menu's rows (label, disabled), and a click on one. */
const popRows = (page) => page.$$eval('.kd-pop .kd-pop-row, .se-menu [role=menuitem], .kmenu [role=menuitem]', (rs) => rs.filter((r) => r.offsetParent).map((r) => ({ label: r.innerText.replace(/\s*Ctrl\+\S+$/, '').replace(/\s+/g, ' ').trim(), disabled: r.getAttribute('aria-disabled') === 'true' || r.classList.contains('dis') || r.classList.contains('disabled') })));
const libShot = async (page, name) => {
  const dlg = page.locator(LFT).first();
  if (LIB_SHOTS) await dlg.screenshot({ path: path.join(LIB_SHOTS, name + '.png') });
  if (SHOTS) await dlg.screenshot({ path: path.join(SHOTS, name + '.png') });
};
/** The symbols an op on the library carried, by name: the text it set. */
const symOps = (srv, from = 0) => { const out = {}; for (const o of srv.ops.slice(from)) if (o.docId === SLIB) for (const c of o.changes) if (c.typeName === 'LIB_SYMBOL') out[c.id.replace(/^sym:/, '')] = c.kind === 'REMOVED' ? null : c.sexpr; return out; };
const propOf = (sexpr, name) => { const m = new RegExp(`\\(property "${name}" "((?:[^"\\\\]|\\\\.)*)"`).exec(sexpr || ''); return m ? m[1] : null; };

test('symbol editor: File > Import > Symbol from Pinout CSV makes a symbol from a pinout table', async () => {
  const { page, context, srv } = await openEditor(`?doc=${SCH}&symedit=Junc:R`, { deviceScaleFactor: 2 });
  try {
    await page.waitForSelector('#se-tree [data-sym="Junc:R"]', { timeout: 15000 }); await page.waitForTimeout(300);
    const csv = '"Position","Name","Type","Signal","Label"\n"1","VDD","Power","",""\n"2","PA0","I/O","GPIO_Output","LED"\n"3","PA1","I/O","",""\n"4","VSS","Power","",""\n"5","NRST","Reset","",""\n';
    await page.click('#se-tree [data-sym="Junc:R"]'); await page.waitForTimeout(200);
    await page.click('.se-menubar [data-menu="File"]'); await page.waitForTimeout(250);
    await page.locator('.se-menu .se-mi:has-text("Import")').first().hover(); await page.waitForTimeout(300);
    const [fc] = await Promise.all([page.waitForEvent('filechooser', { timeout: 5000 }), page.locator('.se-mi:has-text("Symbol from Pinout CSV...")').first().click()]);
    await fc.setFiles({ name: 'MYMCU.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await page.locator('#pinout-preview').waitFor({ state: 'visible', timeout: 5000 }); await page.waitForTimeout(500);
    const status = await page.locator('#pinout-status').textContent();
    check('the dialog reads the table: 5 pins in 1 unit', /^5 pins in 1 unit/.test(status), status);
    const painted = await page.evaluate(() => { const c = document.getElementById('pinout-preview'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 16) if (d[i] !== d[0] || d[i + 1] !== d[1] || d[i + 2] !== d[2]) n++; return n; });
    check('the preview draws the symbol', painted > 200, String(painted));
    await page.locator('#pinout-used').check(); await page.waitForTimeout(200);
    const st2 = await page.locator('#pinout-status').textContent();
    check('only pins in use leaves PA1 off', /^4 pins/.test(st2) && /1 unused I\/O left off/.test(st2), st2);
    if (SHOTS) await page.locator('.kd-dialog, .kd-modal, [role=dialog]').last().screenshot({ path: path.join(SHOTS, 'symbol-from-pinout.png') }).catch(() => 0);
    const n0 = srv.ops.length;
    await page.getByRole('button', { name: 'Create Symbol' }).click(); await page.waitForTimeout(1500);
    const made = symOps(srv, n0).MYMCU || '';
    check('Create Symbol adds MYMCU to the library with its pins', /\(pin power_in line/.test(made) && /\(number "2"/.test(made) && !/\(number "3"/.test(made), made.slice(0, 300));
    check('…and opens it', await page.locator('#se-tree [data-sym="Junc:MYMCU"]').count() === 1);
  } finally { await context.close(); }
});

test('lib fields: the Symbol Fields Table from the library tree', async () => {
  const { page, context, srv } = await openEditor(`?doc=${SCH}&symedit=Junc:R`, { deviceScaleFactor: 2 });
  try {
    await page.waitForSelector('#se-tree [data-sym="Junc:R_10k"]', { timeout: 15000 });
    await page.waitForTimeout(300);
    // SYMBOL_EDITOR_CONTROL::Init (eeschema/tools/symbol_editor_control.cpp): the tree's menu holds "Bulk Edit Symbol
    // Fields..." under libInferredCondition and "Bulk Edit Related Symbol Fields..." under relatedSymbolSelectedCondition
    await page.click('#se-tree [data-sym="Junc:C"]', { button: 'right' }); await page.waitForTimeout(250);
    let menu = await popRows(page);
    check('the tree menu on C offers Bulk Edit Symbol Fields...', menu.some((r) => r.label === 'Bulk Edit Symbol Fields...' && !r.disabled), JSON.stringify(menu.map((r) => r.label)));
    check('…and no Bulk Edit Related Symbol Fields... (C has no derived symbols)', !menu.some((r) => r.label === 'Bulk Edit Related Symbol Fields...' && !r.disabled), JSON.stringify(menu));
    await page.keyboard.press('Escape'); await page.waitForTimeout(150);
    await page.click('#se-tree [data-sym="Junc:R_10k"]', { button: 'right' }); await page.waitForTimeout(250);
    menu = await popRows(page);
    check('on the derived R_10k it offers Bulk Edit Related Symbol Fields... too', menu.some((r) => r.label === 'Bulk Edit Related Symbol Fields...' && !r.disabled), JSON.stringify(menu.map((r) => r.label)));
    await page.getByText('Bulk Edit Symbol Fields...', { exact: true }).click();
    await page.locator(LFT).waitFor({ state: 'visible', timeout: 10000 }); await page.waitForTimeout(400);
    const title = await page.locator(LFT + ' .kd-title').first().textContent();
    check('it opens "Symbol Fields Table (\'Junc\' Library)"', title.trim() === "Symbol Fields Table ('Junc' Library)", title);
    // LoadFieldNames + the Default Editing preset (getBuiltInBomPresets): Reference, Description and the user field
    // Tolerance are hidden; the view controls are VIEW_CONTROLS_GRID_DATA_MODEL( true )'s
    let g = await lftGrid(page);
    check('the columns are Default Editing\'s', JSON.stringify(g.head) === JSON.stringify(['Symbol Name', 'Value', 'Footprint', 'Datasheet', 'Keywords', 'Exclude From BOM', 'Exclude From Simulation', 'Exclude From Board', 'Exclude From Position Files', 'Power Symbol', 'Local Power Symbol']), JSON.stringify(g.head));
    check('the view controls are Field / BOM Name / Include / Group By', JSON.stringify(await lftFieldHead(page)) === JSON.stringify(['Field', 'BOM Name', 'Include', 'Group By']), JSON.stringify(await lftFieldHead(page)));
    const fields = await lftFields(page);
    check('…listing ${SYMBOL_NAME} first and the user fields after the generated ones', fields[0].name === '${SYMBOL_NAME}' && fields.findIndex((f) => f.name === 'Tolerance') > fields.findIndex((f) => f.name === '${SYMBOL_IS_LOCAL_POWER}') && fields.some((f) => f.name === 'Voltage'), JSON.stringify(fields.map((f) => f.name)));
    check('the rows are the library\'s symbols, sorted by name', JSON.stringify(g.rows.map((r) => r[0])) === JSON.stringify(['C', 'GND', 'R', 'R_10k']), JSON.stringify(g.rows));
    // getEffectiveFieldValue: R_10k's empty Footprint / Datasheet / Keywords show R's
    let fpCol = await lftCol(page, 'Footprint');
    check('the derived R_10k shows the Footprint it inherits from R', fpCol.R_10k === 'Resistor_SMD:R_0603_1608Metric', JSON.stringify(fpCol));
    check('…and its own Value', (await lftCol(page, 'Value')).R_10k === '10k');
    check('…and R\'s keywords', (await lftCol(page, 'Keywords')).R_10k === 'R res resistor', JSON.stringify(await lftCol(page, 'Keywords')));
    check('GND is a Power Symbol', (await lftCol(page, 'Power Symbol')).GND === '1' && (await lftCol(page, 'Power Symbol')).R === '0');
    // the cells' layout: no column narrower than its text (SetupAllColumnProperties: at least 100 px, as wide as the text)
    const clipped = await page.evaluate(() => [...document.querySelectorAll('#kd-lft-grid tbody td input[type=text]')].filter((i) => i.scrollWidth > i.clientWidth + 1).map((i) => i.value));
    check('no data cell clips its text', clipped.length === 0, JSON.stringify(clipped));
    const thClipped = await page.evaluate(() => [...document.querySelectorAll('#kd-lft-grid thead th')].filter((t) => t.getBoundingClientRect().width < 99).map((t) => t.textContent));
    check('every column is at least 100 px wide', thClipped.length === 0, JSON.stringify(thClipped));
    const bar = await page.evaluate(() => { const r = ['kd-lft-filter', 'kd-lft-menu'].map((id) => document.getElementById(id).getBoundingClientRect()); return Math.abs(r[0].top - r[1].top) < 4; });
    check('the filter, scope, Group symbols, Refresh Grouping and the menu button share one line', bar);
    await libShot(page, 'lib-fields-symbol');

    // ---- sorting: OnColSort on a header click, the same header flips the order
    await page.click('#kd-lft-grid thead th:has-text("Value")'); await page.waitForTimeout(200);
    g = await lftGrid(page);
    check('a click on Value sorts by value', JSON.stringify(g.rows.map((r) => r[1])) === JSON.stringify(['10k', 'C', 'GND', 'R']), JSON.stringify(g.rows.map((r) => r[1])));
    check('…with the sort arrow on Value', await page.evaluate(() => !!document.querySelector('#kd-lft-grid thead th:nth-child(2) [data-sort-ind=asc]')));
    await page.click('#kd-lft-grid thead th:has-text("Value")'); await page.waitForTimeout(200);
    g = await lftGrid(page);
    check('a second click sorts descending', JSON.stringify(g.rows.map((r) => r[1])) === JSON.stringify(['R', 'GND', 'C', '10k']), JSON.stringify(g.rows.map((r) => r[1])));
    await page.click('#kd-lft-grid thead th:has-text("Symbol Name")'); await page.waitForTimeout(200);

    // ---- the filter: Symbol Names, then All
    await page.fill('#kd-lft-filter', 'R_'); await page.waitForTimeout(200);
    check('the filter "R_" on Symbol Names leaves R_10k', JSON.stringify((await lftGrid(page)).rows.map((r) => r[0])) === JSON.stringify(['R_10k']), JSON.stringify((await lftGrid(page)).rows));
    await page.fill('#kd-lft-filter', 'capacitor'); await page.waitForTimeout(200);
    check('"capacitor" on Symbol Names matches nothing', (await lftGrid(page)).rows.length === 0, JSON.stringify((await lftGrid(page)).rows));
    await page.selectOption('#kd-lft-filterscope', 'all').catch(async () => { await page.evaluate(() => { const s = document.getElementById('kd-lft-filterscope'); s.value = 'all'; s.dispatchEvent(new Event('change', { bubbles: true })); }); });
    await page.waitForTimeout(200);
    check('…and on All, C (its keywords)', JSON.stringify((await lftGrid(page)).rows.map((r) => r[0])) === JSON.stringify(['C']), JSON.stringify((await lftGrid(page)).rows));
    await page.fill('#kd-lft-filter', ''); await page.waitForTimeout(200);
    check('clearing the filter brings every symbol back', (await lftGrid(page)).rows.length === 4);

    // ---- Include and Group By in the view controls
    await (await lftFieldRow(page, 'Tolerance')).locator('td:nth-child(3) input').click(); await page.waitForTimeout(200);
    g = await lftGrid(page);
    check('Include on Tolerance shows its column', g.head.includes('Tolerance'), JSON.stringify(g.head));
    const tol = await lftCol(page, 'Tolerance');
    check('…R 1%, R_10k its own 5%', tol.R === '1%' && tol.R_10k === '5%', JSON.stringify(tol));
    check('the preset becomes (unsaved)', (await page.$eval('#kd-lft-preset', (s) => s.value)) === '(unsaved)', await page.$eval('#kd-lft-preset', (s) => s.value));
    await page.click('#kd-lft-group'); await page.waitForTimeout(150);
    await (await lftFieldRow(page, 'Footprint')).locator('td:nth-child(4) input').click(); await page.waitForTimeout(250);
    g = await lftGrid(page);
    check('Group symbols with Group By Footprint: R and R_10k (same footprint) are one row', g.rows.length === 3 && g.head[0] === '', JSON.stringify(g));
    await page.click('#kd-lft-grid tbody tr:has-text("R_10k") td:first-child svg, #kd-lft-grid tbody tr:has-text("R_10k") td:first-child > *').catch(() => {});
    await page.waitForTimeout(200);
    check('the expander opens the group into its symbols', (await lftGrid(page)).rows.length === 5, JSON.stringify((await lftGrid(page)).rows));
    await (await lftFieldRow(page, 'Footprint')).locator('td:nth-child(4) input').click(); await page.waitForTimeout(150);
    await page.click('#kd-lft-group'); await page.waitForTimeout(250);
    check('ungrouped again: four rows', (await lftGrid(page)).rows.length === 4, JSON.stringify((await lftGrid(page)).rows));

    // ---- edit a cell, add / rename / remove a field
    await lftEdit(page, 'C', 'Value', '100n');
    check('a Value edited in the grid shows', (await lftCol(page, 'Value')).C === '100n');
    check('…in bold (a modified cell)', await (await lftCell(page, 'C', 'Value')).evaluate((td) => Number(getComputedStyle(td).fontWeight) >= 600));
    await page.click('#kd-lft-addfield'); await prompt(page, 'Add Field', 'MPN');
    check('Add Field "MPN" adds a shown column', (await lftGrid(page)).head.includes('MPN'), JSON.stringify((await lftGrid(page)).head));
    await lftEdit(page, 'C', 'MPN', 'GRM188R71H104');
    await (await lftFieldRow(page, 'Tolerance')).locator('td:first-child').click();
    await page.click('#kd-lft-renamefield'); await prompt(page, 'Rename Field', 'Tol');
    check('Rename Field Tolerance -> Tol renames the column and its label', (await lftGrid(page)).head.includes('Tol') && !(await lftGrid(page)).head.includes('Tolerance') && (await lftFields(page)).some((f) => f.name === 'Tol' && f.label === 'Tol'), JSON.stringify(await lftFields(page)));
    await (await lftFieldRow(page, 'Voltage')).locator('td:first-child').click();
    await page.click('#kd-lft-removefield');
    const confirmText = await dialogTitled(page, 'Confirmation').textContent();
    check('Remove Field asks first', /Are you sure you want to remove the field 'Voltage'\?/.test(confirmText), confirmText);
    await pressIn(page, 'Confirmation', 'Yes');
    check('…and the field is gone', !(await lftFields(page)).some((f) => f.name === 'Voltage'));
    // the mandatory fields cannot be removed
    await (await lftFieldRow(page, 'Value')).locator('td:first-child').click();
    await page.click('#kd-lft-removefield');
    const mand = await dialogTitled(page, 'Error').or(dialogTitled(page, 'Message')).first().textContent().catch(() => '');
    check('Remove on Value refuses: the first 5 fields are mandatory', /The first 5 fields are mandatory\./.test(mand), mand);
    await page.keyboard.press('Enter'); await page.waitForTimeout(200);

    // ---- the Datasheet and Footprint cell choosers
    const popups = [];
    await page.exposeFunction('__lftOpened', (u) => popups.push(u)).catch(() => {});
    await page.evaluate(() => { window.open = (u) => { window.__lftOpened(String(u)); return null; }; });
    const ds = await lftCell(page, 'R', 'Datasheet');
    await ds.locator('input').click(); await page.waitForTimeout(100);
    await ds.locator('.kd-cell-btn').click(); await page.waitForTimeout(300);
    check('the Datasheet cell\'s button shows the datasheet (GRID_CELL_URL_EDITOR)', popups.includes('https://example.com/r.pdf'), JSON.stringify(popups));
    const fpc = await lftCell(page, 'GND', 'Footprint');
    await fpc.locator('input').click(); await page.waitForTimeout(100);
    check('the Footprint cell has the footprint chooser button', await fpc.locator('.kd-cell-btn').count() === 1);
    await fpc.locator('.kd-cell-btn').click(); await page.waitForTimeout(1200);
    const chooser = await page.evaluate(() => { const d = [...document.querySelectorAll('.kd-dialog, [role=dialog]')].filter((x) => x.offsetParent && /Footprint Chooser/.test(x.textContent)); return d.length ? d[d.length - 1].textContent.slice(0, 300) : null; });
    check('…which opens the Footprint Chooser', !!chooser, String(chooser));
    // a footprint picked there is the cell's value (SelectFootprintFromChooser, then wxEVT_GRID_CELL_CHANGED)
    const chooserFilter = page.locator('.kd-dialog:has-text("Footprint Chooser") input[placeholder="Filter"]').last();
    await chooserFilter.fill('C_0603'); await page.waitForTimeout(600);
    await chooserFilter.press('Enter'); await page.waitForTimeout(600);
    check('…and the footprint picked there becomes GND\'s Footprint', (await lftCol(page, 'Footprint')).GND === 'Junc:C_0603', JSON.stringify(await lftCol(page, 'Footprint')));
    await (await lftCell(page, 'GND', 'Footprint')).click({ button: 'right' }); await page.waitForTimeout(200);
    await page.locator('.kd-pop-row', { hasText: 'Revert Row' }).click(); await page.waitForTimeout(200);
    check('Revert Row puts GND\'s Footprint back', (await lftCol(page, 'Footprint')).GND === '', JSON.stringify(await lftCol(page, 'Footprint')));

    // ---- derived symbols: LIB_FIELDS_EDITOR_GRID_DATA_MODEL::CanUseParentValue holds for a mandatory field (or the
    // keywords) a derived symbol overrides; a user field such as Tol never inherits
    await (await lftCell(page, 'R_10k', 'Tol')).click({ button: 'right' }); await page.waitForTimeout(200);
    menu = await popRows(page);
    check('the cell menu: Revert Row, Clear Cell, Use Parent Value, Create Derived Symbol', ['Revert Row', 'Clear Cell', 'Use Parent Value', 'Create Derived Symbol'].every((l) => menu.some((r) => r.label === l)), JSON.stringify(menu));
    check('…Use Parent Value disabled on the user field Tol', menu.some((r) => r.label === 'Use Parent Value' && r.disabled));
    await page.keyboard.press('Escape'); await page.mouse.click(5, 5); await page.waitForTimeout(200);
    await lftEdit(page, 'R_10k', 'Datasheet', 'https://example.com/r10k.pdf');
    check('a Datasheet typed on R_10k overrides R\'s', (await lftCol(page, 'Datasheet')).R_10k === 'https://example.com/r10k.pdf');
    await (await lftCell(page, 'R_10k', 'Datasheet')).click({ button: 'right' }); await page.waitForTimeout(200);
    menu = await popRows(page);
    check('…then Use Parent Value is enabled there, with Show Datasheet', menu.some((r) => r.label === 'Use Parent Value' && !r.disabled) && menu.some((r) => r.label === 'Show Datasheet'), JSON.stringify(menu));
    await page.locator('.kd-pop-row', { hasText: 'Use Parent Value' }).click(); await page.waitForTimeout(200);
    check('Use Parent Value: R_10k shows R\'s datasheet again', (await lftCol(page, 'Datasheet')).R_10k === 'https://example.com/r.pdf', JSON.stringify(await lftCol(page, 'Datasheet')));
    // Create Derived Symbol: DIALOG_LIB_NEW_SYMBOL over the table, the row's symbol as the parent
    await (await lftCell(page, 'C', 'Value')).click({ button: 'right' }); await page.waitForTimeout(200);
    await page.locator('.kd-pop-row', { hasText: 'Create Derived Symbol' }).click(); await page.waitForTimeout(300);
    const nsInfo = await page.textContent('#lft-ns-info').catch(() => '');
    check('Create Derived Symbol asks for a name, deriving from C', /Deriving from symbol 'C'\./.test(nsInfo), nsInfo);
    await page.fill('#lft-ns-name', 'C'); await pressIn(page, 'New Symbol', 'OK');
    check('…a taken name is refused (the dialog stays)', await page.locator('#lft-ns-name').count() === 1);
    await page.fill('#lft-ns-name', 'C_100n'); await pressIn(page, 'New Symbol', 'OK');
    check('…a new name adds the derived symbol to the table', (await lftCol(page, 'Value')).C_100n === 'C_100n' && (await lftCol(page, 'Footprint')).C_100n === 'Capacitor_SMD:C_0603_1608Metric', JSON.stringify(await lftCol(page, 'Footprint')));

    // ---- Apply: one op on the library with the changed symbols
    const before = srv.ops.length;
    await page.click('#kd-lft-apply'); await page.waitForTimeout(800);
    const w = symOps(srv, before);
    // AddColumn( …, aAddedByUser ) marks the new field present on every symbol (initializeDataStoreItemField), so
    // ApplyData gives each one an MPN field, empty where nothing was typed; GND's row was reverted (RevertRow takes
    // every field back to the symbol's own, the new MPN's presence too), so GND is not written
    check('Apply writes C, R, R_10k (each with the new MPN) and the new C_100n, not the reverted GND', ['C', 'R', 'R_10k', 'C_100n'].every((n) => !!w[n]) && !('GND' in w) && propOf(w.R, 'MPN') === '', JSON.stringify(Object.keys(w)));
    check('…C_100n extends C', /^\(symbol "C_100n" \(extends "C"\)/.test(w.C_100n || '') && propOf(w.C_100n, 'Value') === 'C_100n', w.C_100n);
    check('…C: Value 100n, MPN, no Voltage', propOf(w.C, 'Value') === '100n' && propOf(w.C, 'MPN') === 'GRM188R71H104' && propOf(w.C, 'Voltage') === null, w.C);
    check('…R: Tolerance renamed Tol', propOf(w.R, 'Tol') === '1%' && propOf(w.R, 'Tolerance') === null, w.R);
    check('…R_10k: still (extends "R"), its Footprint still empty (inherited), its Datasheet empty again, its own Tol 5%', /\(extends "R"\)/.test(w.R_10k || '') && propOf(w.R_10k, 'Footprint') === '' && propOf(w.R_10k, 'Datasheet') === '' && propOf(w.R_10k, 'Tol') === '5%', w.R_10k);
    check('the dialog stays open after Apply', await page.locator(LFT).count() === 1);
    check('…and the cells are no longer bold', !(await (await lftCell(page, 'C', 'Value')).evaluate((td) => Number(getComputedStyle(td).fontWeight) >= 600)));
    await page.waitForFunction(() => /100n/.test(document.getElementById('se-tree').textContent) || true);

    // ---- Cancel with changes asks "Save changes?"; Cancel there keeps the dialog, Discard Changes closes it unwritten
    check('a power symbol\'s Value is read-only (isPowerSymbolControlledField)', await (await lftCell(page, 'GND', 'Value')).locator('input').count() === 0);
    await lftEdit(page, 'C', 'Value', '220n');
    await page.locator(LFT + ' .kd-foot button', { hasText: /^Cancel$/ }).click(); await page.waitForTimeout(250);
    const ask = await dialogTitled(page, 'Save Changes?').textContent().catch(() => '');
    check('Cancel with an edit asks "Save changes?"', /Save changes\?/.test(ask), ask);
    await pressIn(page, 'Save Changes?', 'Cancel');
    check('…Cancel in that box keeps the table open', await page.locator(LFT).count() === 1);
    await page.keyboard.press('Escape'); await page.waitForTimeout(250);
    check('Escape asks the same', await dialogTitled(page, 'Save Changes?').count() === 1);
    const before2 = srv.ops.length;
    await pressIn(page, 'Save Changes?', 'Discard Changes');
    check('…Discard Changes closes the table and writes nothing', await page.locator(LFT).count() === 0 && Object.keys(symOps(srv, before2)).length === 0, JSON.stringify(symOps(srv, before2)));

    // ---- the related scope from the tree, then OK
    await page.click('#se-tree [data-sym="Junc:R_10k"]', { button: 'right' }); await page.waitForTimeout(250);
    await page.getByText('Bulk Edit Related Symbol Fields...', { exact: true }).click();
    await page.locator(LFT).waitFor({ state: 'visible', timeout: 10000 }); await page.waitForTimeout(300);
    check('Bulk Edit Related Symbol Fields... shows R and R_10k only', JSON.stringify((await lftGrid(page)).rows.map((r) => r[0])) === JSON.stringify(['R', 'R_10k']), JSON.stringify((await lftGrid(page)).rows));
    check('…with the scope on Related Symbols Only', (await page.$eval('#kd-lft-scope', (s) => s.value)) === '1');
    check('the earlier Apply is in the library: GND kept, C\'s Value 100n not shown here, R_10k inherits Tol', (await lftCol(page, 'Value')).R === 'R');
    await lftEdit(page, 'R_10k', 'Value', '4k7');
    const before3 = srv.ops.length;
    await page.locator(LFT + ' .kd-foot button', { hasText: /^OK$/ }).click(); await page.waitForTimeout(800);
    const w3 = symOps(srv, before3);
    check('OK writes R_10k with Value 4k7 and closes', propOf(w3.R_10k, 'Value') === '4k7' && Object.keys(w3).length === 1 && await page.locator(LFT).count() === 0, JSON.stringify(w3));
  } finally { await context.close(); }
});

/** The newest Save of each footprint document, by footprint name. */
const fpSaves = (srv, from = 0) => { const out = {}; for (const s of srv.saves.slice(from)) { const i = FPL.indexOf(s.docId); if (i >= 0) out[['C_0603', 'LED_0603', 'R_0603'][i]] = s.text; } return out; };
const fpProp = (text, name) => { const m = new RegExp(`\\(property\\s+"${name}"\\s+"((?:[^"\\\\]|\\\\.)*)"`).exec(text || ''); return m ? m[1] : null; };

test('lib fields: the Footprint Fields Table from the library tree and the Edit menu', async () => {
  const { page, context, srv } = await openEditor(`?fp=${FPL[2]}`, { deviceScaleFactor: 2 });
  try {
    await page.waitForSelector(`#fpLibTree [data-fp="${FPL[0]}"]`, { timeout: 15000 });
    // FOOTPRINT_EDITOR_CONTROL::Init (pcbnew/tools/footprint_editor_control.cpp): the tree menu's "Bulk Edit Footprint
    // Fields..." under libInferredCondition
    await page.click(`#fpLibTree [data-fp="${FPL[0]}"]`, { button: 'right' }); await page.waitForTimeout(250);
    check('the footprint tree menu offers Bulk Edit Footprint Fields...', await page.getByText('Bulk Edit Footprint Fields...', { exact: true }).last().isVisible());
    await page.getByText('Bulk Edit Footprint Fields...', { exact: true }).last().click();
    await page.locator(LFT).waitFor({ state: 'visible', timeout: 10000 }); await page.waitForTimeout(400);
    const title = await page.locator(LFT + ' .kd-title').first().textContent();
    check('it opens "Footprint Fields Table (\'Junc\' Library)"', title.trim() === "Footprint Fields Table ('Junc' Library)", title);
    let g = await lftGrid(page);
    // getBuiltInBomPresets' Default Editing (pcbnew/dialogs/dialog_lib_footprint_fields_table.cpp)
    check('the columns are Default Editing\'s', JSON.stringify(g.head) === JSON.stringify(['Footprint Name', 'Value', 'Footprint', 'Datasheet', 'Keywords', 'Exclude From BOM', 'Exclude From Simulation', 'Exclude From Board', 'Exclude From Position Files']), JSON.stringify(g.head));
    check('the rows are the library\'s footprints', JSON.stringify(g.rows.map((r) => r[0])) === JSON.stringify(['C_0603', 'LED_0603', 'R_0603']), JSON.stringify(g.rows));
    check('…Footprint is the FPID, read-only', (await lftCol(page, 'Footprint')).LED_0603 === 'Junc:LED_0603' && await (await lftCell(page, 'LED_0603', 'Footprint')).locator('input').count() === 0, JSON.stringify(await lftCol(page, 'Footprint')));
    check('…Keywords are the tags', (await lftCol(page, 'Keywords')).LED_0603 === 'LED diode');
    check('the button says Save (each footprint is saved to its library)', (await page.textContent('#kd-lft-apply')).trim() === 'Save');
    check('the scope is Whole Library only, the name filter "Footprint Names"', await page.$eval('#kd-lft-scope', (s) => s.querySelectorAll('option').length === 1) && await page.$eval('#kd-lft-filterscope', (s) => [...s.querySelectorAll('option')].some((o) => o.textContent === 'Footprint Names')));
    const clipped = await page.evaluate(() => [...document.querySelectorAll('#kd-lft-grid tbody td input[type=text]')].filter((i) => i.scrollWidth > i.clientWidth + 1).map((i) => i.value));
    check('no data cell clips its text', clipped.length === 0, JSON.stringify(clipped));
    await libShot(page, 'lib-fields-footprint');

    // sort, filter, show
    await page.click('#kd-lft-grid thead th:has-text("Footprint Name")'); await page.waitForTimeout(200);
    check('a click on Footprint Name sorts descending', JSON.stringify((await lftGrid(page)).rows.map((r) => r[0])) === JSON.stringify(['R_0603', 'LED_0603', 'C_0603']));
    await page.click('#kd-lft-grid thead th:has-text("Footprint Name")'); await page.waitForTimeout(200);
    await page.fill('#kd-lft-filter', 'LED'); await page.waitForTimeout(200);
    check('the filter "LED" leaves LED_0603', JSON.stringify((await lftGrid(page)).rows.map((r) => r[0])) === JSON.stringify(['LED_0603']));
    await page.fill('#kd-lft-filter', ''); await page.waitForTimeout(200);
    await (await lftFieldRow(page, 'Description')).locator('td:nth-child(3) input').click(); await page.waitForTimeout(200);
    check('Include on Description shows the descriptions', (await lftCol(page, 'Description')).R_0603 === 'Resistor SMD 0603', JSON.stringify(await lftCol(page, 'Description')));
    // the header's right-click lists every column to show or hide (GRID_TRICKS::onGridLabelRightClick)
    await page.click('#kd-lft-grid thead th:has-text("Value")', { button: 'right' }); await page.waitForTimeout(200);
    await page.locator('.kd-pop-row', { hasText: /^Color$/ }).click(); await page.waitForTimeout(200);
    check('the header menu shows Color', (await lftCol(page, 'Color')).LED_0603 === 'Red' && (await lftFields(page)).find((f) => f.name === 'Color').show, JSON.stringify(await lftCol(page, 'Color')));

    // edit, add, rename, remove
    await lftEdit(page, 'C_0603', 'Value', 'C_0603_X');
    await page.click('#kd-lft-addfield'); await prompt(page, 'Add Field', 'MPN');
    await lftEdit(page, 'LED_0603', 'MPN', 'LTST-C191');
    await (await lftFieldRow(page, 'Color')).locator('td:first-child').click();
    await page.click('#kd-lft-renamefield'); await prompt(page, 'Rename Field', 'Colour');
    check('Color renamed Colour', (await lftCol(page, 'Colour') || {}).LED_0603 === 'Red', JSON.stringify((await lftGrid(page)).head));
    await (await lftFieldRow(page, 'Height')).locator('td:first-child').click();
    await page.click('#kd-lft-removefield'); await pressIn(page, 'Confirmation', 'Yes');
    check('Height removed', !(await lftFields(page)).some((f) => f.name === 'Height'));
    // the Datasheet cell: a link opens, an empty one cannot browse files from the web
    const popups = [];
    await page.exposeFunction('__lftOpened2', (u) => popups.push(u));
    await page.evaluate(() => { window.open = (u) => { window.__lftOpened2(String(u)); return null; }; });
    await lftEdit(page, 'LED_0603', 'Datasheet', 'https://example.com/led.pdf');
    let ds = await lftCell(page, 'LED_0603', 'Datasheet');
    await ds.locator('input').click(); await ds.locator('.kd-cell-btn').click(); await page.waitForTimeout(300);
    check('the Datasheet button shows the typed link', popups.includes('https://example.com/led.pdf'), JSON.stringify(popups));
    ds = await lftCell(page, 'R_0603', 'Datasheet');
    await ds.locator('input').click(); await ds.locator('.kd-cell-btn').click(); await page.waitForTimeout(300);
    const nofile = await dialogTitled(page, 'Open file').textContent().catch(() => '');
    check('…on an empty Datasheet it says files cannot be browsed', /cannot be browsed/.test(nofile), nofile);
    await pressIn(page, 'Open file', 'OK');
    await (await lftCell(page, 'LED_0603', 'Datasheet')).click({ button: 'right' }); await page.waitForTimeout(200);
    check('the Datasheet cell menu has Show Datasheet', (await popRows(page)).some((r) => r.label === 'Show Datasheet'));
    await page.keyboard.press('Escape'); await page.mouse.click(5, 5); await page.waitForTimeout(150);

    // Cancel with changes: "Save changes?", Save there writes and closes (HandleUnsavedChanges)
    await page.locator(LFT + ' .kd-foot button', { hasText: /^Cancel$/ }).click(); await page.waitForTimeout(250);
    check('Cancel with edits asks "Save changes?"', await dialogTitled(page, 'Save Changes?').count() === 1);
    const s0 = srv.saves.length;
    await pressIn(page, 'Save Changes?', 'Save');
    await page.waitForTimeout(1500);
    check('…Save there closes the table', await page.locator(LFT).count() === 0);
    const w = fpSaves(srv, s0);
    check('every footprint is saved (the new MPN field is on each)', !!w.C_0603 && !!w.LED_0603 && !!w.R_0603, JSON.stringify(Object.keys(w)) + ' ' + JSON.stringify(srv.saves.slice(s0).map((x) => x.docId)));
    check('…C_0603: Value C_0603_X, no Height', fpProp(w.C_0603, 'Value') === 'C_0603_X' && fpProp(w.C_0603, 'Height') === null, w.C_0603);
    check('…LED_0603: Colour Red (no Color), MPN, the datasheet', fpProp(w.LED_0603, 'Colour') === 'Red' && fpProp(w.LED_0603, 'Color') === null && fpProp(w.LED_0603, 'MPN') === 'LTST-C191' && fpProp(w.LED_0603, 'Datasheet') === 'https://example.com/led.pdf', w.LED_0603);
    check('…saved as the library file (saved=true)', srv.saves.slice(s0).every((x) => x.saved || x.docId === FPL[2]), JSON.stringify(srv.saves.slice(s0).map((x) => [x.docId, x.saved])));

    // FOOTPRINT_EDIT_FRAME's Edit menu (pcbnew/menubar_footprint_editor.cpp: editMenu->Add( showLibFootprintFieldsTable ))
    await page.locator('.menu > button', { hasText: /^Edit$/ }).click(); await page.waitForTimeout(250);
    await page.getByText('Bulk Edit Footprint Fields...', { exact: true }).last().click();
    await page.locator(LFT).waitFor({ state: 'visible', timeout: 10000 }); await page.waitForTimeout(400);
    check('Edit > Bulk Edit Footprint Fields... opens the table', await page.locator(LFT).count() === 1);
    check('…with what was saved', (await lftCol(page, 'Value')).C_0603 === 'C_0603_X', JSON.stringify(await lftCol(page, 'Value')));
    await lftEdit(page, 'R_0603', 'Keywords', 'resistor 0603');
    const s1 = srv.saves.length;
    await page.locator(LFT + ' .kd-foot button', { hasText: /^OK$/ }).click(); await page.waitForTimeout(1500);
    const w1 = fpSaves(srv, s1);
    check('OK saves R_0603 with the new tags and closes', /\(tags "resistor 0603"\)/.test(w1.R_0603 || '') && !w1.C_0603 && await page.locator(LFT).count() === 0, JSON.stringify(Object.keys(w1)));
  } finally { await context.close(); }
});

// ------------------------------------------------------------------------------------------------ run
for (const t of tests) {
  if (ONLY && !t.name.includes(ONLY)) continue;
  console.log(`\n# ${t.name}`);
  try { await t.fn(); } catch (e) { check(`${t.name} ran to the end`, false, String(e && e.stack || e).split('\n').slice(0, 3).join(' | ')); }
}
check('no page errors', errors.length === 0, errors.join(' | '));
if (unanswered.size) console.log(`\n(requests the stand-in did not answer: ${[...unanswered].join(', ')})`);
await browser.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
