// The editor ships this page, so it can show a local BOM even without a server connection.
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { buildSync } from "esbuild";

const entry = "web/domains/pcb/parts/desktop.ts";
const js = buildSync({
  entryPoints: [entry], bundle: true, write: false, target: "es2020", format: "iife",
  minify: true, legalComments: "none", define: { "process.env.NODE_ENV": '"production"' },
}).outputFiles[0].text;
const pack = JSON.parse(readFileSync("static/dist/kicad-icons.json", "utf8")).icons;
const icons = Object.fromEntries(["datasheet", "www", "import"].map(id => [id, pack[id]]));
const script = [
  "const partIcons=" + JSON.stringify(icons).replace(/</g, "\\u003c") + "; window.KiCadIconFor = name => partIcons[name];",
  js.replace(/<\/script/gi, "<\\/script"),
].join("\n");
const hash = createHash("sha256").update("\n" + script + "\n").digest("base64");
const html = [
  '<!doctype html><html lang="en" data-theme="dark"><head><meta charset="UTF-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'sha256-' + hash + '\'; style-src \'unsafe-inline\'; img-src data:; font-src data:; base-uri \'none\'; form-action \'none\'">',
  '<title>Vendor Parts</title><style>',
  readFileSync("static/theme.css", "utf8"),
  readFileSync("web/domains/pcb/parts/desktop.css", "utf8"),
  '</style></head><body><div id="notice" role="status"></div><script>',
  script,
  "</script></body></html>\n",
].join("\n");
writeFileSync("static/dist/desktop-parts.html", html);
