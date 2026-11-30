// The documentation site (/docs, static/docs.html).  The pages are Markdown files in ./content, gathered by
// scripts/build-docs.mjs into generated/pages.json and bundled here; the page is drawn in the browser:
// the sidebar, the page, its table of contents, the reader's path and the search (Ctrl/Cmd+K).
//
// Two paths through the same pages.  "New to KiCad" walks the KiCad basics first (schematic to fabrication
// files), then what Junction adds.  "I know KiCad" folds the basics away and starts at "What's new over
// KiCad", a list made from every page marked `new: true`, so a feature page added by any thread shows up
// there, in the sidebar and in both searches without touching this file.
import data from "./generated/pages.json";
import { render, keyLabel } from "./markdown";
import { DocsIndex, hitHref, type DocHit, type DocPage, type DocsData } from "./search";
import { toggleTheme } from "../../shared/theme";

const DOCS = data as unknown as DocsData;
const INDEX = new DocsIndex(DOCS);
const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const EDIT_BASE = "https://github.com/JunctionEDA/junction/edit/master/server/web/platform/docs/content/";

// ---------------------------------------------------------------- the reader's path
export type Track = "new" | "kicad";
const TRACK_KEY = "junction.docs.track";
function getTrack(): Track | null {
  try { const t = localStorage.getItem(TRACK_KEY); return t === "new" || t === "kicad" ? t : null; } catch (e) { return null; }
}
function setTrack(t: Track): void {
  try { localStorage.setItem(TRACK_KEY, t); } catch (e) { /* no storage: the choice lasts for this page */ }
  track = t;
  draw();
}
let track: Track | null = getTrack();
// ?path=kicad or ?path=new (links from the app) chooses the path too
{ const p = new URLSearchParams(location.search).get("path"); if (p === "kicad" || p === "new") { track = p; try { localStorage.setItem(TRACK_KEY, p); } catch (e) { /* */ } } }

/** The pages in reading order for a path: the KiCad basics are left out of the "I know KiCad" walk. */
function walk(t: Track | null): DocPage[] {
  return DOCS.pages.filter((p) => (t === "kicad" ? p.track !== "basics" : true));
}

// ---------------------------------------------------------------- helpers
const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function slugOf(path: string): string { return decodeURIComponent(path.replace(/^\/docs\/?/, "").replace(/\/$/, "")); }
function pageOf(slug: string): DocPage | undefined { return DOCS.pages.find((p) => p.slug === slug); }
function href(p: DocPage): string { return "/docs" + (p.slug ? "/" + p.slug : ""); }
const sectionTitle = (id: string) => DOCS.sections.find((s) => s.id === id)?.title || id;
const BADGE_NEW = '<span class="doc-badge new" title="A Junction feature KiCad does not have">New</span>';
const BADGE_BASICS = '<span class="doc-badge" title="KiCad basics">Basics</span>';

// ---------------------------------------------------------------- blocks a page can ask for
function pathChoice(): string {
  const b = (t: Track, title: string, text: string) =>
    `<button type="button" class="doc-path${track === t ? " on" : ""}" data-track="${t}"><b>${title}</b><span>${text}</span></button>`;
  return `<div class="doc-paths" role="group" aria-label="Choose your path">${
    b("new", "I'm new to KiCad", "Start from the beginning: what a schematic and a board are, drawing one, laying it out and making fabrication files, then everything Junction adds.")}${
    b("kicad", "I already know KiCad", "Skip the basics. See what Junction adds over KiCad: live collaboration, the web editor, AI, simulation and the new design tools.")}</div>`;
}
function whatsNew(): string {
  const groups = new Map<string, DocPage[]>();
  for (const p of DOCS.pages) if (p.new) { const g = groups.get(p.section) || []; g.push(p); groups.set(p.section, g); }
  let h = "";
  for (const s of DOCS.sections) {
    const g = groups.get(s.id); if (!g) continue;
    h += `<h3 class="doc-group">${esc(s.title)}</h3><div class="doc-cards">${g.map(card).join("")}</div>`;
  }
  return h;
}
function card(p: DocPage): string {
  return `<a class="doc-card" href="${href(p)}"><b>${esc(p.title)}</b><span>${esc(p.summary)}</span>${p.where ? `<i>${esc(p.where)}</i>` : ""}</a>`;
}
function learningPath(): string {
  const basics = DOCS.pages.filter((p) => p.track === "basics");
  return `<ol class="doc-steps">${basics.map((p) => `<li><a href="${href(p)}"><b>${esc(p.title)}</b></a><span>${esc(p.summary)}</span></li>`).join("")}</ol>`;
}
function sectionList(id: string): string {
  return `<div class="doc-cards">${DOCS.pages.filter((p) => p.section === id && p.slug !== "").map(card).join("")}</div>`;
}
function allSections(): string {
  return DOCS.sections.filter((s) => s.blurb).map((s) => {
    const first = DOCS.pages.find((p) => p.section === s.id && (track !== "kicad" || p.track !== "basics"));
    return first ? `<a class="doc-card" href="${href(first)}"><b>${esc(s.title)}</b><span>${esc(s.blurb || "")}</span></a>` : "";
  }).join("");
}
function changelog(): string {
  const fmt = (d: string) => { const t = new Date(d + "T12:00:00Z"); return isNaN(+t) ? d : t.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" }); };
  return DOCS.changelog.map((e) => `<h3 class="doc-group">${esc(fmt(e.date))}${e.title ? " · " + esc(e.title) : ""}</h3><div class="doc-cards">${e.items.map((it) =>
    it.doc ? `<a class="doc-card" href="/docs/${esc(it.doc)}"><b>${esc(it.title)}</b><span>${esc(it.summary)}</span></a>` : `<div class="doc-card"><b>${esc(it.title)}</b><span>${esc(it.summary)}</span></div>`).join("")}</div>`).join("");
}
function blocks(html: string): string {
  return html
    .replace(/<p>::changelog<\/p>/g, changelog)
    .replace(/<p>::path-choice<\/p>/g, pathChoice)
    .replace(/<p>::whats-new<\/p>/g, whatsNew)
    .replace(/<p>::learning-path<\/p>/g, learningPath)
    .replace(/<p>::sections<\/p>/g, () => `<div class="doc-cards">${allSections()}</div>`)
    .replace(/<p>::section-pages ([\w-]+)<\/p>/g, (_m, id: string) => sectionList(id));
}

// ---------------------------------------------------------------- drawing
function sidebar(current: DocPage | undefined): string {
  let h = `<div class="doc-track seg" role="group" aria-label="Your path">
    <button type="button" data-track="new" class="${track === "new" ? "on" : ""}" aria-pressed="${track === "new"}">New to KiCad</button>
    <button type="button" data-track="kicad" class="${track === "kicad" ? "on" : ""}" aria-pressed="${track === "kicad"}">I know KiCad</button></div>`;
  for (const s of DOCS.sections) {
    const pages = DOCS.pages.filter((p) => p.section === s.id);
    if (!pages.length) continue;
    const allBasics = pages.every((p) => p.track === "basics");
    const folded = track === "kicad" && allBasics && !(current && pages.includes(current));
    const items = pages.map((p) => `<a href="${href(p)}" class="${p === current ? "cur" : ""}"${p === current ? ' aria-current="page"' : ""}>${esc(p.title)}${p.new ? '<i class="dot" title="New in Junction"></i>' : ""}</a>`).join("");
    h += `<details class="doc-nav-s"${folded ? "" : " open"}><summary>${esc(s.title)}${track === "kicad" && allBasics ? ' <span class="muted">refresher</span>' : ""}</summary>${items}</details>`;
  }
  return h;
}

function toc(headings: { level: number; text: string; id: string }[]): string {
  const hs = headings.filter((x) => x.level <= 3);
  if (hs.length < 2) return "";
  return `<div class="doc-toc-t">On this page</div>${hs.map((x) => `<a href="#${x.id}" class="l${x.level}">${esc(x.text)}</a>`).join("")}`;
}

function prevNext(p: DocPage): string {
  const list = walk(track);
  const i = list.indexOf(p);
  if (i < 0) return "";
  const prev = list[i - 1], next = list[i + 1];
  return `<nav class="doc-pn" aria-label="Previous and next">${prev ? `<a href="${href(prev)}"><span>Previous</span><b>${esc(prev.title)}</b></a>` : "<span></span>"}${next ? `<a class="nx" href="${href(next)}"><span>Next</span><b>${esc(next.title)}</b></a>` : ""}</nav>`;
}

function draw(): void {
  const slug = slugOf(location.pathname);
  const p = pageOf(slug);
  const main = $("#doc-main"), nav = $("#doc-nav"), side = $("#doc-toc");
  nav.innerHTML = sidebar(p);
  if (!p) {
    document.title = "Not found — Junction Docs";
    main.innerHTML = `<article class="doc"><h1>No page here</h1><p>There is no page at <code>${esc(location.pathname)}</code>. Try the search (${keyHint()}) or the <a href="/docs">docs home</a>.</p></article>`;
    side.innerHTML = "";
    return;
  }
  document.title = (p.slug ? p.title + " — " : "") + "Junction Docs";
  const { html, headings } = render(p.body, MAC);
  const crumbs = p.slug ? `<div class="doc-crumbs">${esc(sectionTitle(p.section))}${p.new ? BADGE_NEW : p.track === "basics" ? BADGE_BASICS : ""}</div>` : "";
  const where = p.where ? `<p class="doc-where">In the app: <b>${esc(p.where)}</b></p>` : "";
  const hint = !p.slug && !track ? "" : "";
  main.innerHTML = `<article class="doc">${crumbs}<h1>${esc(p.title)}</h1>${p.slug ? `<p class="doc-lead">${esc(p.summary)}</p>` : ""}${where}${hint}${blocks(html)}</article>${p.slug ? prevNext(p) : ""}
    <footer class="doc-foot"><a href="${EDIT_BASE}${p.slug || "index"}.md" target="_blank" rel="noopener">Edit this page on GitHub</a></footer>`;
  side.innerHTML = toc(headings);
  // a picture opens full size
  main.querySelectorAll<HTMLImageElement>("article img").forEach((img) => { img.addEventListener("click", () => window.open(img.src, "_blank")); });
  if (location.hash) { const el = document.getElementById(decodeURIComponent(location.hash.slice(1))); if (el) el.scrollIntoView(); }
  document.body.classList.remove("nav-open");
}

function keyHint(): string { return `<span class="kbd">${keyLabel("Ctrl+K", MAC)}</span>`; }

function go(url: string, push = true): void {
  const u = new URL(url, location.href);
  if (u.origin !== location.origin || !u.pathname.startsWith("/docs") || u.pathname.startsWith("/docs/img/")) { location.href = url; return; }
  const samePage = u.pathname === location.pathname;
  if (push) history.pushState(null, "", u.pathname + u.search + u.hash);
  if (!samePage) { draw(); if (!u.hash) window.scrollTo(0, 0); }
  else if (u.hash) document.getElementById(decodeURIComponent(u.hash.slice(1)))?.scrollIntoView();
  else window.scrollTo(0, 0);
}

// ---------------------------------------------------------------- search (Ctrl/Cmd+K)
let pal: HTMLElement | null = null;
function openSearch(initial = ""): void {
  if (pal) { pal.querySelector<HTMLInputElement>("input")!.focus(); return; }
  const scrim = document.createElement("div");
  scrim.className = "doc-scrim";
  scrim.innerHTML = `<div class="doc-pal" role="dialog" aria-label="Search the docs">
    <label class="doc-pal-in"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="m16 16 4.5 4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
      <input type="text" role="combobox" aria-expanded="true" aria-controls="doc-pal-list" placeholder="Search the docs…" aria-label="Search the docs" autocomplete="off" spellcheck="false"><span class="kbd">Esc</span></label>
    <div class="doc-pal-list" id="doc-pal-list" role="listbox"></div>
    <div class="doc-pal-foot"><span><span class="kbd">↑</span> <span class="kbd">↓</span> choose</span><span><span class="kbd">Enter</span> open</span><span class="sp"></span><span>In the editor, ${keyHint()} also runs commands</span></div></div>`;
  document.body.appendChild(scrim);
  pal = scrim;
  const input = scrim.querySelector<HTMLInputElement>("input")!, list = scrim.querySelector<HTMLElement>(".doc-pal-list")!;
  let hits: DocHit[] = [], sel = 0;
  const close = () => { scrim.remove(); pal = null; };
  const suggestions = (): DocPage[] => {
    const start = track === "kicad" ? ["whats-new", "collaboration/live-editing", "ai/mcp", "getting-started/command-search"] : ["getting-started/first-project", "basics/concepts", "basics/schematic", "basics/board-layout"];
    return start.map(pageOf).filter((x): x is DocPage => !!x);
  };
  const paint = () => {
    const q = input.value.trim();
    if (!q) {
      const s = suggestions();
      hits = s.map((page) => ({ page, heading: "", anchor: "", snippet: page.summary, score: 0 }));
    } else hits = INDEX.search(q, 30);
    sel = Math.min(sel, Math.max(0, hits.length - 1));
    list.innerHTML = (q ? "" : '<div class="doc-pal-h">Suggested</div>') + (hits.length ? hits.map((h, i) =>
      `<a role="option" href="${hitHref(h)}" class="${i === sel ? "cur" : ""}" aria-selected="${i === sel}" data-i="${i}">
        <span class="t">${esc(h.page.title)}${h.heading ? `<span class="h"> › ${esc(h.heading)}</span>` : ""}${h.page.new ? '<i class="dot"></i>' : ""}</span>
        <span class="s">${mark(esc(h.snippet), q)}</span><span class="sec">${esc(sectionTitle(h.page.section))}</span></a>`).join("") : `<p class="doc-pal-none">Nothing matches “${esc(q)}”.</p>`);
    list.querySelector(".cur")?.scrollIntoView({ block: "nearest" });
  };
  input.addEventListener("input", () => { sel = 0; paint(); });
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") { ev.preventDefault(); close(); }
    else if (ev.key === "ArrowDown") { ev.preventDefault(); sel = Math.min(hits.length - 1, sel + 1); paint(); }
    else if (ev.key === "ArrowUp") { ev.preventDefault(); sel = Math.max(0, sel - 1); paint(); }
    else if (ev.key === "Enter") { ev.preventDefault(); const h = hits[sel]; if (h) { close(); go(hitHref(h)); } }
  });
  list.addEventListener("pointermove", (ev) => { const a = (ev.target as HTMLElement).closest<HTMLElement>("[data-i]"); if (a && Number(a.dataset.i) !== sel) { sel = Number(a.dataset.i); list.querySelectorAll(".cur").forEach((x) => x.classList.remove("cur")); a.classList.add("cur"); } });
  list.addEventListener("click", (ev) => { const a = (ev.target as HTMLElement).closest<HTMLAnchorElement>("a[href]"); if (a && !ev.metaKey && !ev.ctrlKey) { ev.preventDefault(); close(); go(a.href); } });
  scrim.addEventListener("pointerdown", (ev) => { if (ev.target === scrim) close(); });
  input.value = initial;
  paint();
  input.focus();
}
function mark(html: string, q: string): string {
  const ws = q.toLowerCase().split(/\s+/).filter((w) => w.length > 1).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!ws.length) return html;
  return html.replace(new RegExp(`\\b(${ws.join("|")})`, "gi"), "<mark>$1</mark>");
}

// ---------------------------------------------------------------- wiring
document.addEventListener("click", (ev) => {
  const t = ev.target as HTMLElement;
  const tr = t.closest<HTMLElement>("[data-track]");
  if (tr) { ev.preventDefault(); const v = tr.dataset.track as Track; setTrack(v); if (!slugOf(location.pathname)) go(v === "kicad" ? "/docs/whats-new" : "/docs/getting-started/first-project"); return; }
  if (t.closest("#doc-search")) { ev.preventDefault(); openSearch(); return; }
  if (t.closest("#doc-theme")) { toggleTheme(); return; }
  if (t.closest("#doc-menu")) { document.body.classList.toggle("nav-open"); return; }
  const a = t.closest<HTMLAnchorElement>("a[href]");
  if (a && !a.target && !ev.metaKey && !ev.ctrlKey && !ev.shiftKey && a.origin === location.origin && a.pathname.startsWith("/docs") && !a.pathname.startsWith("/docs/img/")) { ev.preventDefault(); go(a.href); }
});
document.addEventListener("keydown", (ev) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((ev.target as HTMLElement).tagName);
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") { ev.preventDefault(); openSearch(); }
  else if (!typing && ev.key === "/" && !pal) { ev.preventDefault(); openSearch(); }
});
window.addEventListener("popstate", () => draw());
$("#doc-search .kh").innerHTML = keyLabel("Ctrl+K", MAC);
{ const q = new URLSearchParams(location.search).get("q"); draw(); if (q) openSearch(q); }
