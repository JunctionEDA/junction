// search.ts — the documentation search, shared by the docs site (/docs) and the editor's command search
// (Ctrl/Cmd+K, shared/components/CommandPalette.tsx).  Every page is cut at its headings; a query's words
// must all be found (as word starts) in one piece of a page, its title, its keywords or its summary, and
// a match in a title counts for more than one in the text.
import { plainSections } from "./markdown";

export interface DocSection { id: string; title: string; blurb?: string }
export interface DocPage {
  slug: string; title: string; summary: string; section: string; order: number;
  /** "all": every reader; "basics": KiCad's own basics (the new-to-KiCad path); "kicad": for people who know KiCad */
  track: "all" | "basics" | "kicad";
  /** a Junction feature KiCad does not have: listed on "What's new over KiCad" */
  new: boolean;
  keywords: string[];
  /** where it is in the app ("Inspect > Thermal Map"), when it is one place */
  where: string;
  body: string;
}
export interface ChangeItem { title: string; summary: string; doc?: string }
export interface ChangeEntry { id: string; date: string; title?: string; items: ChangeItem[] }
export interface DocsData { sections: DocSection[]; pages: DocPage[]; changelog: ChangeEntry[] }

export interface DocHit { page: DocPage; heading: string; anchor: string; snippet: string; score: number }

interface Piece { page: DocPage; heading: string; anchor: string; text: string; low: string; head: string }

export function norm(s: string): string { return s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, ""); }
export function words(q: string): string[] { return norm(q).split(/[^a-z0-9+#.]+/).filter(Boolean); }

/** Does `w` start a word of `hay`? (hay is lower case) */
function startsWord(hay: string, w: string): number {
  let at = hay.indexOf(w);
  while (at >= 0) {
    if (at === 0 || !/[a-z0-9]/.test(hay[at - 1])) return at;
    at = hay.indexOf(w, at + 1);
  }
  return -1;
}

export class DocsIndex {
  private pieces: Piece[] = [];
  constructor(readonly data: DocsData) {
    for (const page of data.pages) {
      const head = norm([page.title, page.keywords.join(" "), page.summary].join(" "));
      for (const s of plainSections(page.body)) {
        this.pieces.push({ page, heading: s.heading, anchor: s.id, text: s.text, low: norm(s.heading + " " + s.text), head });
      }
      if (!page.body.trim()) this.pieces.push({ page, heading: "", anchor: "", text: page.summary, low: norm(page.summary), head });
    }
  }

  search(q: string, limit = 20): DocHit[] {
    const ws = words(q);
    if (!ws.length) return [];
    const best = new Map<string, DocHit>();
    const all: DocHit[] = [];
    for (const p of this.pieces) {
      let score = 0, first = -1, ok = true;
      const title = norm(p.page.title), heading = norm(p.heading);
      for (const w of ws) {
        let s = 0;
        if (startsWord(title, w) >= 0) s += title.startsWith(w) ? 14 : 10;
        if (heading && startsWord(heading, w) >= 0) s += 7;
        if (startsWord(p.head, w) >= 0) s += 4;
        const at = startsWord(p.low, w);
        if (at >= 0) { s += 1 + Math.min(3, p.low.split(w).length - 1) * 0.5; if (first < 0 || at < first) first = at; }
        if (!s) { ok = false; break; }
        score += s;
      }
      if (!ok) continue;
      if (norm(p.page.title) === norm(q.trim())) score += 20;
      if (!p.heading) score += 2;   // the top of a page, for a match in its title
      const hit: DocHit = { page: p.page, heading: p.heading, anchor: p.anchor, snippet: snippet(p, first), score };
      all.push(hit);
      const k = p.page.slug;
      const was = best.get(k);
      if (!was || was.score < score) best.set(k, hit);
    }
    // one row per page first (its best piece), then the page's other good pieces
    const rows = [...best.values()].sort((a, b) => b.score - a.score);
    const extra = all.filter((h) => best.get(h.page.slug) !== h && h.heading && h.score >= (best.get(h.page.slug)!.score * 0.8)).sort((a, b) => b.score - a.score);
    const out: DocHit[] = [];
    for (const r of rows) {
      out.push(r);
      for (const e of extra) if (e.page === r.page && out.length < limit && out.filter((o) => o.page === r.page).length < 3) out.push(e);
      if (out.length >= limit) break;
    }
    return out.slice(0, limit);
  }
}

function snippet(p: Piece, at: number): string {
  const t = p.text || p.page.summary;
  if (at < 0) return t.slice(0, 140);
  // `at` is in heading + " " + text; move it into the text
  const off = Math.max(0, at - (p.heading ? p.heading.length + 1 : 0));
  const start = Math.max(0, off - 50);
  const cut = t.slice(start, start + 150);
  return (start > 0 ? "…" : "") + cut.replace(/^\S*\s/, start > 0 ? "" : "$&") + (start + 150 < t.length ? "…" : "");
}

/** The address of a hit. */
export function hitHref(h: DocHit): string { return "/docs/" + h.page.slug + (h.anchor ? "#" + h.anchor : ""); }
