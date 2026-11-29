// The web 3D viewer's board layers in a real WebGL context (web/domains/pcb/viewer3d/layers3d.ts and scene.ts, ported
// from KiCad's 3d-viewer: board_adapter.cpp, create_layer_items.cpp, create_scene.cpp, render_3d_opengl.cpp).
// Headless Chromium with SwiftShader draws a small board with a pad, a via, a zone and silkscreen through the bare
// viewer (KiCadViewer3D.embed) and the screenshot's pixels are held against the layer colours KiCad uses.
//
// No server: the page and the two bundles `npm run build` writes (static/kicad-canvas.js, static/dist/viewer3d.js) are
// served by Playwright's router.
//
//   cd server && npm run build && node scripts/viewer3d-layers-ui.mjs      [SHOTS=/some/dir keeps the screenshots]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(SERVER, 'static');
const SHOTS = process.env.SHOTS || '';
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
for (const f of ['kicad-canvas.js', 'dist/viewer3d.js']) {
  if (!fs.existsSync(path.join(STATIC, f))) { console.error(`static/${f} is missing: run \`npm run build\` in server/ first`); process.exit(2); }
}
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? ' — ' + detail : ''}`); ok ? pass++ : fail++; };

const BOARD = `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6))
 (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user) (7 "B.SilkS" user) (1 "F.Mask" user) (3 "B.Mask" user) (13 "F.Paste" user) (15 "B.Paste" user) (25 "Edge.Cuts" user))
 (setup (pad_to_mask_clearance 0))
 (net 0 "")
 (gr_rect (start 0 0) (end 40 30) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts"))
 (footprint "L:P" (layer "F.Cu") (at 10 15) (pad "1" thru_hole circle (at 0 0) (size 8 8) (drill 3) (layers "*.Cu" "*.Mask")))
 (zone (net 0) (net_name "") (layer "F.Cu") (uuid "aaaaaaaa-0000-0000-0000-00000000000a") (hatch edge 0.5) (connect_pads (clearance 0.5)) (min_thickness 0.25) (fill yes)
   (polygon (pts (xy 22 4) (xy 36 4) (xy 36 26) (xy 22 26))) (filled_polygon (layer "F.Cu") (pts (xy 22 4) (xy 36 4) (xy 36 26) (xy 22 26))))
 (gr_rect (start 24 20) (end 34 24) (stroke (width 0.1) (type default)) (fill yes) (layer "F.SilkS"))
)`;

const HTML = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#000}#v{width:600px;height:450px}</style></head>
<body><div id="v"></div><script src="/kicad-canvas.js"></script><script src="/dist/viewer3d.js"></script></body></html>`;

const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 600, height: 450 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.route('http://v3d.test/**', (route) => {
  const u = new URL(route.request().url());
  if (u.pathname === '/') return route.fulfill({ status: 200, contentType: 'text/html', body: HTML });
  const f = path.join(STATIC, u.pathname);
  if (!f.startsWith(STATIC) || !fs.existsSync(f)) return route.fulfill({ status: 404, body: '' });
  return route.fulfill({ status: 200, contentType: 'application/javascript', body: fs.readFileSync(f) });
});
await page.goto('http://v3d.test/');

/** Draw the board with these render options; returns the meshes built and the colour at board points (mm). */
async function draw(opts, probes) {
  return page.evaluate(async ({ text, opts, probes }) => {
    const host = document.getElementById('v');
    if (!window.__v) { window.__v = window.KiCadViewer3D.embed(host); window.__v.useModels(false); }
    const v = window.__v;
    v.setRenderOptions(opts);
    const doc = window.KiCadCanvas.parseDoc(text, 'kicad_pcb');
    const st = v.setDoc(doc, true);
    v.view('top');
    await new Promise((r) => setTimeout(r, 400));
    v.renderNow();
    // read the pixels the way the snapshot does: draw and copy in one task
    const c = host.querySelector('canvas');
    const g = document.createElement('canvas'); g.width = c.width; g.height = c.height; const x = g.getContext('2d'); x.drawImage(c, 0, 0);
    // the board (40 × 30 mm) fitted, centred: map board millimetres to canvas pixels from the board's projected corners
    const out = {};
    for (const [name, [bx, by]] of Object.entries(probes)) {
      const p = v.project ? v.project(bx, by) : null;
      out[name] = p ? Array.from(x.getImageData(Math.round(p[0]), Math.round(p[1]), 1, 1).data) : null;
    }
    return { st, out, w: c.width, h: c.height };
  }, { text: BOARD, opts, probes });
}

const probes = { pad: [10 + 3.2, 15], hole: [10, 15], zone: [29, 10], silk: [29, 22], bare: [18, 6] };
const r = await draw({}, probes);
if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'layers.png') });
check('the board is built as layer meshes', r.st && r.st.layers >= 6 && r.st.triangles > 100, JSON.stringify(r.st));
check('no page errors', errors.length === 0, errors.join('; '));
const lum = (c) => (c ? (c[0] + c[1] + c[2]) / 3 : -1);
const isCopperish = (c) => !!c && c[0] > c[2] + 25 && c[0] > 70;            // the surface finish under clear mask
const isGreen = (c) => !!c && c[1] >= c[0] && c[1] >= c[2];                // solder mask over the laminate
check('the pad is copper (a mask opening)', isCopperish(r.out.pad), JSON.stringify(r.out.pad));
check('the zone shows copper through the mask, tinted by it', !!r.out.zone && lum(r.out.zone) > 0, JSON.stringify(r.out.zone));
check('the silkscreen is near white', lum(r.out.silk) > 170, JSON.stringify(r.out.silk));
check('bare laminate under the mask is green', isGreen(r.out.bare), JSON.stringify(r.out.bare));
check('the drilled hole is not copper', !isCopperish(r.out.hole), JSON.stringify(r.out.hole));
// "Clip silkscreen at solder mask edges" does not change this board's silk (no opening under it); the option rebuilds the board
const r2 = await draw({ subtractMaskFromSilk: true, copperThickness: true }, probes);
check('the render options rebuild the board', r2.st.triangles > r.st.triangles, `${r.st.triangles} → ${r2.st.triangles}`);
if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'layers-thickness.png') });

await browser.close();
console.log(`viewer3d-layers-ui: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
