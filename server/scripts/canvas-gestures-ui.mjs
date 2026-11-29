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
//   SHOTS=/some/dir keeps a screenshot per test; HEADED=1 shows the browser; ONLY=name runs the tests whose name
//   contains it.  Exit status 1 when a check fails.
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
const DOCS = [
  { docId: PRO, path: 'gest.kicad_pro', docType: 'kicad_pro', text: '{"meta":{"filename":"gest.kicad_pro","version":3}}' },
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
    if (m) { const d = DOCS.find((x) => x.docId === m[1]); return d ? route.fulfill({ status: 200, contentType: 'text/plain', headers: { 'x-snapshot-seq': '0', 'x-head-seq': '0' }, body: d.text }) : json(route, { error: 'not_found' }, 404); }
    if ((m = /^\/api\/docs\/([0-9a-f-]{36})\/ops$/.exec(p))) return json(route, { ops: [], head: 0 });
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
        if (d) sock.send(JSON.stringify({ type: 'snapshot', docId: msg.docId, seq: 0, file: d.text, thenOps: [] }));
      } else if (msg.type === 'op') { ops.push({ docId: msg.docId, changes: msg.changes || [] }); sock.send(JSON.stringify({ type: 'ack', docId: msg.docId, clientOpId: msg.clientOpId, seq: ++seq })); }
      else if (msg.type === 'ping') sock.send(JSON.stringify({ type: 'pong', t: msg.t }));
    });
  };
  return { http, ws, ops };
}

// ------------------------------------------------------------------------------------------------ the browser
const browser = await chromium.launch(process.env.HEADED ? { headless: false } : {});
const errors = [];
/** A fresh page on one document (`query`: ?doc= or ?fp=), with the preferences given (localStorage "kui.prefs"). */
async function openEditor(query, opts = {}) {
  const srv = makeServer();
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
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
