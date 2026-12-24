// node run-drc.cjs <board.kicad_pcb> <out-report.json> [--refill] [--all-track-errors]      JX_FONT_FILES=a.ttf:b.ttf gives it fonts
// KiCad's DRC from the wasm engine on a board file, as kicad-cli `pcb drc --format json --severity-all` writes it.
"use strict";
const fs = require("fs"), E = require("./engine.cjs");
(async () => {
  const [file, out] = process.argv.slice(2), refill = process.argv.includes("--refill");
  const e = await E.open(); let t = performance.now();
  if (process.env.JX_FONT_FILES) e.fonts(process.env.JX_FONT_FILES.split(":"));
  e.loadPath(file); const load = performance.now() - t;
  let fill = 0; if (refill) { t = performance.now(); e.fill(); fill = performance.now() - t; }
  t = performance.now(); const r = e.drc({ allTrackErrors: process.argv.includes("--all-track-errors") }); const drc = performance.now() - t;
  fs.writeFileSync(out, JSON.stringify(r.report));
  console.log(JSON.stringify({ load_ms: Math.round(load), fill_ms: Math.round(fill), drc_ms: Math.round(drc), ...r.summary }));
  process.exit(0);
})().catch((e) => { console.error(String(e && e.stack || e)); process.exit(1); });
