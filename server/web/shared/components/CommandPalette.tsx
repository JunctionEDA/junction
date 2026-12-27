// CommandPalette.tsx — Ctrl/Cmd+K, site-wide.  In the schematic and board editors it is a command palette: every
// entry of the editor's menus (MenuBar's own tree, so plugin entries and the greyed-out reasons come with it),
// found by name, menu path or the docs page that explains it, run as if picked from the menu; the docs pages that
// match come after the commands and open in a new tab.  Anywhere else in the app (the projects, a part studio's
// project Home) it searches the docs only.  The docs are fetched once, on first open (/docs/pages.json, built by
// scripts/build-docs.mjs), and searched with the docs site's own index (web/platform/docs/search.ts).
import { useEffect, useMemo, useRef, useState } from "react";
import { DocsIndex, hitHref, norm, words, type DocHit } from "../../platform/docs/search";
import { loadDocsData } from "../../platform/docs/load";
import { KIcon } from "./Icon";
import { menuKey } from "../keys";
import { cx } from "../util";

export interface PaletteCommand {
  id: string;
  label: string;
  /** the menus it sits in ("Inspect"), shown after the label */
  path: string;
  key: string;
  icon: string | null;
  /** an icon as SVG markup instead (a part studio's or an assembly's commands: shared/docmenus.ts) */
  svg?: string;
  /** why it cannot run right now; null when it can */
  why: string | null;
  run(el: Element | null): void;
}

let docsLoad: Promise<DocsIndex | null> | null = null;
function loadDocs(): Promise<DocsIndex | null> {
  if (!docsLoad) docsLoad = loadDocsData().then((d) => { if (!d) docsLoad = null; return d ? new DocsIndex(d) : null; });
  return docsLoad;
}

/** Other words people use for a command (the query word, then words of the label it should find). */
const ALIASES: Record<string, string> = {
  drc: "design rules checker", erc: "electrical rules checker", bom: "bill of materials", gerber: "gerbers", gerbers: "gerbers",
  "3d": "3d viewer", pour: "filled zones", polygon: "filled zones", copper: "filled zones", autoroute: "autoroute", autorouter: "autoroute",
  netlist: "update pcb from schematic", sync: "update pcb from schematic", trace: "route single track", track: "route single track",
  hotkeys: "list hotkeys", shortcuts: "list hotkeys", settings: "preferences", dark: "dark theme", theme: "theme", docs: "junction documentation", help: "junction documentation",
};

const RECENT_KEY = "junction.palette.recent";
function recent(): string[] { try { const v = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); return Array.isArray(v) ? v.slice(0, 6) : []; } catch (e) { return []; } }
function remember(id: string): void { try { localStorage.setItem(RECENT_KEY, JSON.stringify([id, ...recent().filter((x) => x !== id)].slice(0, 6))); } catch (e) { /* no storage */ } }

function startsWord(hay: string, w: string): boolean {
  let at = hay.indexOf(w);
  while (at >= 0) { if (at === 0 || !/[a-z0-9]/.test(hay[at - 1])) return true; at = hay.indexOf(w, at + 1); }
  return false;
}
function scoreCommand(c: PaletteCommand, ws: string[], q: string): number {
  const label = norm(c.label), path = norm(c.path);
  let s = 0;
  for (const w of ws) {
    const alias = ALIASES[w];
    if (startsWord(label, w)) s += label.startsWith(w) ? 12 : 8;
    else if (alias && label.includes(alias)) s += 9;
    else if (startsWord(path, w)) s += 2;
    else if (w.length >= 3 && label.includes(w)) s += 3;
    else return 0;
  }
  if (label.replace(/\.+$/, "") === q) s += 20;
  return s - label.length * 0.01;
}

type Row = { kind: "cmd"; cmd: PaletteCommand } | { kind: "doc"; hit: DocHit };

export function CommandPalette({ open, onClose, commands, editorName }: { open: boolean; onClose: () => void; commands: PaletteCommand[]; editorName: string | null }) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const [docs, setDocs] = useState<DocsIndex | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const back = useRef<Element | null>(null);
  useEffect(() => {
    if (!open) return;
    back.current = document.activeElement;
    setQ(""); setSel(0);
    void loadDocs().then(setDocs);
    requestAnimationFrame(() => input.current?.focus());
  }, [open]);

  const rows = useMemo<Row[]>(() => {
    if (!open) return [];
    const query = norm(q.trim());
    const ws = words(q);
    if (!ws.length) {
      const byId = new Map(commands.map((c) => [c.id, c]));
      const rec = recent().map((id) => byId.get(id)).filter((c): c is PaletteCommand => !!c && !c.why);
      return rec.map((cmd) => ({ kind: "cmd" as const, cmd }));
    }
    const hits = docs ? docs.search(q, 8) : [];
    const scored = commands.map((c) => ({ c, s: scoreCommand(c, ws, query) })).filter((x) => x.s > 0);
    // a docs page that matches names where its feature is in the app: the command there is found too
    const have = new Set(scored.map((x) => x.c.id));
    for (const h of hits.slice(0, 4)) {
      const where = norm(h.page.where);
      if (!where) continue;
      for (const c of commands) {
        if (have.has(c.id)) continue;
        const l = norm(c.label).replace(/\.+$/, "");
        if (l.length > 3 && where.includes(l)) { scored.push({ c, s: 4 + h.score * 0.01 }); have.add(c.id); }
      }
    }
    scored.sort((a, b) => (a.c.why ? 1 : 0) - (b.c.why ? 1 : 0) || b.s - a.s);
    const seenDoc = new Set<string>();
    const docRows = hits.filter((h) => { const k = h.page.slug + "#" + h.anchor; if (seenDoc.has(k)) return false; seenDoc.add(k); return true; }).slice(0, commands.length ? 6 : 12);
    return [...scored.slice(0, 12).map(({ c }) => ({ kind: "cmd" as const, cmd: c })), ...docRows.map((hit) => ({ kind: "doc" as const, hit }))];
  }, [open, q, commands, docs]);

  if (!open) return null;
  const close = () => { onClose(); const b = back.current as HTMLElement | null; if (b && typeof b.focus === "function") b.focus(); };
  const pick = (r: Row | undefined, el: Element | null) => {
    if (!r) return;
    if (r.kind === "cmd") { if (r.cmd.why) return; remember(r.cmd.id); onClose(); r.cmd.run(el); }
    else { onClose(); window.open(hitHref(r.hit), "_blank", "noopener"); }
  };
  const firstDoc = rows.findIndex((r) => r.kind === "doc");
  const placeholder = editorName ? `Search ${editorName} commands and docs…` : "Search the docs…";
  return (
    <div className="fixed inset-0 z-[70]" style={{ background: "var(--scrim)" }} onPointerDown={close} data-palette-scrim>
      <div className="absolute left-1/2 top-[12vh] -translate-x-1/2 w-[min(620px,calc(100vw-24px))] max-h-[70vh] flex flex-col rounded-md border border-line-2 bg-panel shadow-panel text-base text-ink overflow-hidden"
        role="dialog" aria-label="Command search" id="commandPalette" onPointerDown={(ev) => ev.stopPropagation()}>
        <label className="flex flex-none items-center gap-2 h-10 pl-3 pr-2 border-b border-line text-ink-2">
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.6" /><path d="m16 16 4.5 4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
          <input ref={input} className="appearance-none flex-1 min-w-0 h-full bg-transparent border-0 outline-none p-0 text-lg text-ink [font-family:inherit] placeholder:text-ink-3" type="text" role="combobox" aria-expanded="true" aria-controls="palette-list"
            placeholder={placeholder} aria-label={placeholder} value={q} spellCheck={false} autoComplete="off" data-palette-input
            onChange={(ev) => { setQ(ev.target.value); setSel(0); }}
            onKeyDown={(ev) => {
              ev.stopPropagation();
              if (ev.key === "Escape") { ev.preventDefault(); close(); }
              else if (ev.key === "Enter") { ev.preventDefault(); pick(rows[sel], document.querySelector(`#palette-list [data-i="${sel}"]`)); }
              else if (ev.key === "ArrowDown") { ev.preventDefault(); setSel(Math.min(rows.length - 1, sel + 1)); }
              else if (ev.key === "ArrowUp") { ev.preventDefault(); setSel(Math.max(0, sel - 1)); }
              else if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") { ev.preventDefault(); close(); }
            }} />
          <span className="kbd flex-none">Esc</span>
        </label>
        <div id="palette-list" className="overflow-y-auto py-1" role="listbox">
          {!rows.length ? (
            <p className="m-0 px-3 py-2 text-ink-3">{q.trim() ? `Nothing matches “${q.trim()}”.` : editorName ? "Type a command or a question. Commands come first, then the docs." : "Type to search the docs."}</p>
          ) : null}
          {!q.trim() && rows.length ? <div className="px-3 pt-1.5 pb-0.5 text-2xs font-mono uppercase tracking-wider text-ink-3">Recent</div> : null}
          {rows.map((r, i) => (
            <div key={r.kind === "cmd" ? "c:" + r.cmd.id + i : "d:" + hitHref(r.hit)}>
              {i === 0 && r.kind === "cmd" && q.trim() ? <div className="px-3 pt-1.5 pb-0.5 text-2xs font-mono uppercase tracking-wider text-ink-3">Commands</div> : null}
              {i === firstDoc ? <div className="px-3 pt-2 pb-0.5 text-2xs font-mono uppercase tracking-wider text-ink-3">Documentation</div> : null}
              {r.kind === "cmd" ? (
                <button type="button" role="option" aria-selected={i === sel} aria-disabled={r.cmd.why ? true : undefined} data-i={i} data-command-id={r.cmd.id} title={r.cmd.why || undefined}
                  ref={i === sel ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
                  className={cx("appearance-none border-0 m-0 text-inherit [font-family:inherit] [font-size:inherit] flex w-full items-center gap-2.5 px-3 h-8 text-left cursor-pointer", i === sel ? "bg-sel" : "bg-transparent hover:bg-sel-soft", r.cmd.why && "opacity-45")}
                  onPointerMove={() => { if (i !== sel) setSel(i); }} onClick={(ev) => pick(r, ev.currentTarget)}>
                  <span className="w-4 h-4 flex-none flex items-center justify-center">{r.cmd.svg ? <span className="flex [&>svg]:w-4 [&>svg]:h-4" dangerouslySetInnerHTML={{ __html: r.cmd.svg }} /> : r.cmd.icon ? <KIcon name={r.cmd.icon} size={16} /> : null}</span>
                  <span className="flex-1 min-w-0 truncate">{r.cmd.label.replace(/\.\.\.$/, "…")}<span className="text-ink-3"> · {r.cmd.path}</span>{r.cmd.why ? <span className="text-ink-3"> · {r.cmd.why}</span> : null}</span>
                  {r.cmd.key ? <span className="kbd flex-none">{menuKey(r.cmd.key)}</span> : null}
                </button>
              ) : (
                <a role="option" aria-selected={i === sel} data-i={i} href={hitHref(r.hit)} target="_blank" rel="noopener"
                  ref={i === sel ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
                  className={cx("grid grid-cols-[16px_1fr] gap-x-2.5 px-3 py-1.5 no-underline hover:no-underline text-inherit", i === sel ? "bg-sel" : "hover:bg-sel-soft")}
                  onPointerMove={() => { if (i !== sel) setSel(i); }} onClick={(ev) => { ev.preventDefault(); pick(r, ev.currentTarget); }}>
                  <svg viewBox="0 0 16 16" width="14" height="14" className="mt-[3px] text-ink-3" aria-hidden="true"><path d="M4 1.5h5.5L13 5v9.5H4z M9.5 1.5V5H13" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" /></svg>
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{r.hit.page.title}{r.hit.heading ? <span className="font-normal text-ink-2"> › {r.hit.heading}</span> : null}</span>
                    <span className="block truncate text-sm text-ink-2">{r.hit.snippet}</span>
                  </span>
                </a>
              )}
            </div>
          ))}
        </div>
        <div className="flex flex-none items-center gap-3 h-7 px-3 border-t border-line text-xs text-ink-3">
          <span><span className="kbd">↑</span> <span className="kbd">↓</span> choose</span><span><span className="kbd">Enter</span> run</span><span className="flex-1" />
          <a className="text-ink-3" href="/docs" target="_blank" rel="noopener">All docs</a>
        </div>
      </div>
    </div>
  );
}
