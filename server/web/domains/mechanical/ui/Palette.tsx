// Palette.tsx — the tool search and the sheet of keys, for any editor (the part studio's Overlays.tsx and the
// assembly's): pure React, with no part studio in it, so the assembly's bundle takes them without the studio.
import { useEffect, useMemo, useRef, useState } from "react";
import { cx } from "../../../shared/util";
import type { Entry } from "./commands";
import { CadIcon } from "./CadIcon";
import { KdDialog } from "./KdDialog";
import { searchCommands } from "./search";

const RECENT_KEY = "junction.cad.palette.recent";
function recentIds(): string[] { try { const v = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); return Array.isArray(v) ? v.slice(0, 5) : []; } catch { return []; } }
function remember(id: string): void { try { localStorage.setItem(RECENT_KEY, JSON.stringify([id, ...recentIds().filter((x) => x !== id)].slice(0, 5))); } catch { /* no storage */ } }

/** Where the tool search opens: at the pointer (S), in the middle (Ctrl/Cmd+K), or over the toolbar's search field. */
export interface PaletteAt { x: number | null; y: number | null; /** opened from the toolbar's search field: drawn in its place */ under?: { left: number; top: number; width: number; right: number } }

/**
 * The tool search, styled as Junction's Cmd/Ctrl+K (shared/components/CommandPalette.tsx): a field, then rows with
 * the command's icon, its name, its menu path in --ink-3 ("Extrude · Insert ▸ Create"), why it cannot run, and
 * its key at the right; the recent commands when nothing is typed yet.  The part studio's and the assembly's.
 */
export function ToolPalette({ at, entries, pathOf, onClose, placeholder, note, mode, listId }: {
  at: PaletteAt; entries: readonly Entry[]; pathOf(e: Entry): string; onClose(): void; placeholder: string; note: string; mode: string; listId: string;
}) {
  const [q, setQ] = useState("");
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { setQ(""); setIndex(0); input.current?.focus(); }, [at]);
  const typed = q.trim();
  const rows = useMemo(() => {
    const found = searchCommands(entries, q);
    if (typed) return found.map((f) => ({ ...f, recent: false }));
    // nothing typed: what was run last first, then everything in toolbar order
    const byId = new Map(entries.map((e) => [e.id, e]));
    const rec = recentIds().map((id) => byId.get(id)).filter((e): e is Entry => !!e && !e.why);
    const seen = new Set(rec.map((e) => e.id));
    return [...rec.map((entry) => ({ entry, by: null, recent: true })), ...found.filter((f) => !seen.has(f.entry.id)).map((f) => ({ ...f, recent: false }))];
  }, [entries, q, typed]);
  const run = (e: Entry | undefined) => { if (!e || e.why) return; remember(e.id); onClose(); e.run(); };
  const middle = at.x === null && !at.under;
  const w = at.under ? Math.max(380, at.under.width) : middle ? Math.min(620, window.innerWidth - 24) : 420, h = middle ? Math.round(window.innerHeight * 0.7) : 440;
  const left = at.under ? Math.max(8, Math.min(at.under.right - w, window.innerWidth - w - 8)) : middle ? Math.round(window.innerWidth / 2 - w / 2) : Math.max(8, Math.min(at.x! - 20, window.innerWidth - w - 8));
  const top = at.under ? at.under.top - 1 : middle ? Math.round(window.innerHeight * 0.12) : Math.max(8, Math.min(at.y! - 18, window.innerHeight - h - 8));
  const firstAll = rows.findIndex((r) => !r.recent);
  const caption = (text: string) => <div className="px-3 pt-1.5 pb-0.5 text-2xs font-mono uppercase tracking-wider text-ink-3">{text}</div>;
  return (
    // in the middle it is Junction's Cmd/Ctrl+K, and dims as that does; at the pointer it is a quick pop-up and does not
    <div className="fixed inset-0 z-[60]" style={middle ? { background: "var(--scrim)" } : undefined} onPointerDown={onClose} data-palette-scrim>
      <div className="cad-palette absolute flex flex-col rounded-md border border-line-2 bg-panel shadow-panel text-base text-ink overflow-hidden" style={{ left, top, width: w, maxHeight: h }} role="dialog" aria-label="Search tools" data-palette-mode={mode} onPointerDown={(ev) => ev.stopPropagation()}>
        <label className="flex flex-none items-center gap-2 h-10 pl-3 pr-2 border-b border-line text-ink-2">
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.6" /><path d="m16 16 4.5 4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
          <input ref={input} autoFocus className="appearance-none flex-1 min-w-0 h-full bg-transparent border-0 outline-none p-0 text-lg text-ink [font-family:inherit] placeholder:text-ink-3" type="text" role="combobox" aria-expanded="true" aria-controls={listId} placeholder={placeholder} aria-label="Search tools" value={q} spellCheck={false} autoComplete="off" data-palette-input
            onChange={(ev) => { setQ(ev.target.value); setIndex(0); }}
            onKeyDown={(ev) => {
              ev.stopPropagation();
              if (ev.key === "Escape") { ev.preventDefault(); onClose(); }
              else if (ev.key === "Enter") { ev.preventDefault(); run(rows[index]?.entry); }
              else if (ev.key === "ArrowDown") { ev.preventDefault(); setIndex(Math.min(rows.length - 1, index + 1)); }
              else if (ev.key === "ArrowUp") { ev.preventDefault(); setIndex(Math.max(0, index - 1)); }
              else if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") { ev.preventDefault(); onClose(); }
            }} />
          <span className="kbd flex-none">Esc</span>
        </label>
        <div id={listId} className="overflow-y-auto py-1" role="listbox">
          {!rows.length ? <p className="m-0 px-3 py-2 text-ink-3">Nothing matches “{typed}”.</p> : null}
          {rows.map(({ entry: e, by, recent }, i) => (
            <div key={(recent ? "r:" : "") + e.id}>
              {i === 0 && recent ? caption("Recent") : null}
              {i === firstAll ? caption(typed ? "Commands" : "All commands") : null}
              <button type="button" role="option" aria-selected={i === index} aria-disabled={e.why ? true : undefined} data-command={e.title} data-command-id={e.id} data-command-path={pathOf(e)} ref={i === index ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
                className={cx("appearance-none border-0 m-0 text-inherit [font-family:inherit] [font-size:inherit] flex w-full items-center gap-2.5 px-3 h-8 text-left cursor-pointer", i === index ? "bg-sel" : "bg-transparent hover:bg-sel-soft", e.why && "opacity-45")} title={e.why || e.hint}
                onPointerMove={() => { if (i !== index) setIndex(i); }} onClick={() => run(e)}>
                <span className="w-4 h-4 flex-none flex items-center justify-center"><CadIcon id={e.id.replace(/^(f:[a-z0-9-]+):[a-z]+$/, "$1")} size={16} fallback={e.icon} /></span>
                <span className="flex-1 min-w-0 truncate">{e.title}{by ? <span className="text-ink-3" data-command-by={by}> · {by}</span> : null}<span className="text-ink-3"> · {pathOf(e)}</span>{e.why ? <span className="text-ink-3"> · {e.why}</span> : null}</span>
                {e.shortcut ? <span className="kbd flex-none">{e.shortcut}</span> : null}
              </button>
            </div>
          ))}
        </div>
        <div className="flex flex-none items-center gap-3 h-7 px-3 border-t border-line text-xs text-ink-3"><span><span className="kbd">↑</span> <span className="kbd">↓</span> choose</span><span><span className="kbd">Enter</span> run</span><span className="flex-1" /><span>{note}</span></div>
      </div>
    </div>
  );
}

/** One group of the sheet of keys: a caption and rows of key and what it does. */
export interface KeyGroup { title: string; rows: [string, string][] }

/**
 * The sheet of every key and mouse gesture, as a Junction dialog (.kd-*: paper title bar you drag, bench body,
 * buttons at the foot, the window behind not dimmed), in KiCad's List Hotkeys layout: columns of groups, the key
 * in .kbd, what it does in --ink-2.  The part studio's and the assembly's.
 */
export function KeysSheet({ groups, onClose, onChangeKeys, title = "Keys and mouse" }: { groups: readonly KeyGroup[]; onClose(): void; onChangeKeys(): void; title?: string }) {
  return (
    <KdDialog title={title} onClose={onClose} className="cad-shortcuts" width="min(900px, 94vw)" attrs={{ "data-shortcuts": "" }} bodyClass="columns-1 sm:columns-2 lg:columns-3 gap-6"
      foot={<><button type="button" className="btn" data-keymap-open onClick={onChangeKeys}>Change keys…</button><span className="spacer" /><button type="button" className="btn primary" onClick={onClose}>Close</button></>}>
      {groups.map((g) => (
        <section key={g.title} className="break-inside-avoid mb-3">
          <h3>{g.title}</h3>
          {g.rows.map(([key, what]) => <div key={key + what} className="flex items-baseline gap-2 py-0.5"><span className="flex-none min-w-20"><span className="kbd">{key}</span></span><span className="text-ink-2">{what}</span></div>)}
        </section>
      ))}
    </KdDialog>
  );
}
