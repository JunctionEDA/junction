#!/usr/bin/env node
// build-docs.mjs — gathers the documentation pages (web/platform/docs/content/**/*.md) into
// web/platform/docs/generated/pages.json, which the docs site (/docs, web/platform/docs) bundles and the
// editor's command search (Ctrl/Cmd+K) fetches as /docs/pages.json, and writes src/docs_assets.rs, the
// screenshots the pages show (content/img/*), compiled into the server.
//
// Adding a page is adding a file: front matter between "---" lines, then Markdown (see
// web/platform/docs/README.md).  Nothing else needs editing; the sidebar, "What's new over KiCad",
// search and the editor's command search pick it up.
import { readFileSync, writeFileSync, readdirSync, statSync, mkdirSync, existsSync } from "node:fs";
import { join, relative, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const content = join(root, "web/platform/docs/content");
const outDir = join(root, "web/platform/docs/generated");

const TRACKS = new Set(["all", "basics", "kicad"]);
const sections = JSON.parse(readFileSync(join(content, "sections.json"), "utf8"));
const sectionIds = new Set(sections.map((s) => s.id));

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== "img") out.push(...walk(p)); }
    else if (name.endsWith(".md")) out.push(p);
  }
  return out;
}

function frontMatter(text, file) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) throw new Error(`${file}: no front matter`);
  const meta = {};
  for (const line of m[1].split("\n")) {
    if (!line.trim()) continue;
    const i = line.indexOf(":");
    if (i < 0) throw new Error(`${file}: bad front matter line "${line}"`);
    const k = line.slice(0, i).trim();
    let v = line.slice(i + 1).trim();
    if (v === "true") v = true; else if (v === "false") v = false;
    else if (/^-?\d+(\.\d+)?$/.test(v)) v = Number(v);
    else if (/^\[.*\]$/.test(v)) v = v.slice(1, -1).split(",").map((s) => s.trim()).filter(Boolean);
    meta[k] = v;
  }
  return { meta, body: text.slice(m[0].length) };
}

const pages = [];
const errors = [];
for (const file of walk(content)) {
  const slug = relative(content, file).replace(/\\/g, "/").replace(/\.md$/, "").replace(/(^|\/)index$/, "");
  const { meta, body } = frontMatter(readFileSync(file, "utf8"), file);
  const where = relative(root, file);
  if (!meta.title) errors.push(`${where}: no title`);
  if (!meta.summary) errors.push(`${where}: no summary`);
  if (!sectionIds.has(meta.section)) errors.push(`${where}: unknown section "${meta.section}" (sections.json)`);
  const track = meta.track || "all";
  if (!TRACKS.has(track)) errors.push(`${where}: track must be all, basics or kicad`);
  for (const m of body.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) {
    if (/^https?:/.test(m[1])) continue;
    if (!existsSync(join(content, "img", m[1]))) errors.push(`${where}: missing image img/${m[1]}`);
  }
  pages.push({
    slug, title: meta.title, summary: meta.summary, section: meta.section, order: meta.order ?? 100, track,
    new: !!meta.new, keywords: meta.keywords || [], where: meta.where || "", body: body.trim(),
  });
}
// links between pages: /docs/<slug> must exist
const slugs = new Set(pages.map((p) => p.slug));
for (const p of pages) for (const m of p.body.matchAll(/\]\(\/docs\/([^)#\s]*)/g)) {
  if (!slugs.has(m[1].replace(/\/$/, ""))) errors.push(`${p.slug}: link to missing page /docs/${m[1]}`);
}
if (errors.length) { console.error("docs:\n  " + errors.join("\n  ")); process.exit(1); }

// the changelog the "What's new" note and the What's changed page read: newest first, each item linking to a page
const changelog = JSON.parse(readFileSync(join(content, "changelog.json"), "utf8"));
{
  const ids = new Set();
  let last = "9999";
  for (const e of changelog) {
    if (!e.id || !e.date || !Array.isArray(e.items) || !e.items.length) errors.push(`changelog.json: an entry needs id, date and items`);
    if (ids.has(e.id)) errors.push(`changelog.json: id ${e.id} twice`);
    if (e.id > last) errors.push(`changelog.json: ${e.id} is out of order (newest first)`);
    ids.add(e.id); last = e.id;
    for (const it of e.items || []) {
      if (!it.title || !it.summary) errors.push(`changelog.json ${e.id}: an item needs title and summary`);
      if (it.doc && !slugs.has(it.doc)) errors.push(`changelog.json ${e.id}: "${it.title}" links to missing page ${it.doc}`);
    }
  }
  if (errors.length) { console.error("docs:\n  " + errors.join("\n  ")); process.exit(1); }
}

const secOrder = new Map(sections.map((s, i) => [s.id, i]));
pages.sort((a, b) => secOrder.get(a.section) - secOrder.get(b.section) || a.order - b.order || a.title.localeCompare(b.title));
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "pages.json"), JSON.stringify({ sections, pages, changelog }) + "\n");

// the screenshots, compiled into the server (src/pages.rs docs_image)
const imgDir = join(content, "img");
const TYPES = { ".webp": "image/webp", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".gif": "image/gif" };
const imgs = existsSync(imgDir) ? readdirSync(imgDir).filter((n) => TYPES[extname(n)]).sort() : [];
let rs = "// GENERATED by 'npm run build:docs' (scripts/build-docs.mjs) from web/platform/docs/content/img - add a picture there, not here.\n";
rs += "/// A documentation picture by file name: its bytes and media type.\npub fn image(name: &str) -> Option<(&'static [u8], &'static str)> {\n    Some(match name {\n";
for (const n of imgs) rs += `        ${JSON.stringify(n)} => (include_bytes!("../web/platform/docs/content/img/${n}"), ${JSON.stringify(TYPES[extname(n)])}),\n`;
rs += "        _ => return None,\n    })\n}\n";
// the Docker web stage has no src/ (the server is built in a later stage from the committed copy)
mkdirSync(join(root, "src"), { recursive: true });
writeFileSync(join(root, "src/docs_assets.rs"), rs);
console.log(`docs: ${pages.length} pages, ${imgs.length} pictures`);
