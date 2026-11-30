// WhatsNew.tsx — the "What's new" note: after an update, the features added since this person last opened Junction,
// from the changelog (web/platform/docs/content/changelog.json, gathered with the docs by scripts/build-docs.mjs),
// each linking to its docs page.  It opens as a centred KiCad-style dialog (kd-* frame) that moves by its title bar,
// and is gone for good once dismissed (Got it, the close mark, or Escape).  What was seen is kept per person in this browser (by item, so an item added to a day already seen
// still shows); a first visit marks everything seen and shows nothing.
import { useEffect, useRef, useState } from "react";
import type { PointerEvent as RPointerEvent } from "react";
import { CloseMark } from "../../shared/components/Icon";
import { useApp } from "../../shared/store";
import { loadDocsData } from "./load";
import type { ChangeEntry, ChangeItem } from "./search";

const KEY = "junction.whatsnew.seen";
const itemKey = (e: ChangeEntry, it: ChangeItem) => e.id + "|" + it.title;
function storeKey(login: string | null): string { return KEY + (login ? ":" + login : ""); }
function readSeen(k: string): Set<string> | null {
  try { const v = localStorage.getItem(k); if (v === null) return null; const a = JSON.parse(v); return new Set(Array.isArray(a) ? a : []); } catch (e) { return new Set(); }
}
function writeSeen(k: string, keys: string[]): void { try { localStorage.setItem(k, JSON.stringify(keys.slice(0, 400))); } catch (e) { /* no storage */ } }

export function WhatsNew() {
  const me = useApp((s) => s.me);
  const view = useApp((s) => s.view);
  const [show, setShow] = useState<{ entry: ChangeEntry; items: ChangeItem[] }[] | null>(null);
  const [all, setAll] = useState<string[]>([]);
  const [off, setOff] = useState({ x: 0, y: 0 });
  const box = useRef<HTMLDivElement>(null);
  const login = me ? (me as { login?: string }).login || null : null;
  useEffect(() => {
    if (!me) return;
    let gone = false;
    const t = window.setTimeout(() => {
      void loadDocsData().then((d) => {
        if (gone || !d || !d.changelog) return;
        const keys = d.changelog.flatMap((e) => e.items.map((it) => itemKey(e, it)));
        setAll(keys);
        const k = storeKey(login), seen = readSeen(k);
        if (!seen) { writeSeen(k, keys); return; }   // first visit: nothing is "new" yet
        const fresh = d.changelog.map((entry) => ({ entry, items: entry.items.filter((it) => !seen.has(itemKey(entry, it))) })).filter((g) => g.items.length);
        if (fresh.length) setShow(fresh);
      });
    }, 1500);
    return () => { gone = true; window.clearTimeout(t); };
  }, [me, login]);
  const open = !!show && view !== "cad";
  useEffect(() => { if (open && box.current) box.current.focus(); }, [open]);
  if (!open || !show) return null;
  const dismiss = () => { writeSeen(storeKey(login), all); setShow(null); };
  const count = show.reduce((n, g) => n + g.items.length, 0);
  const rows = show.flatMap((g) => g.items.map((it) => ({ it, entry: g.entry }))).slice(0, 8);
  // drag by the title bar, like every kd-* window; it stays on screen by at least its title bar
  const startDrag = (ev: RPointerEvent) => {
    if (ev.button !== 0 || (ev.target as HTMLElement).closest(".kd-x")) return;
    ev.preventDefault(); const x0 = ev.clientX - off.x, y0 = ev.clientY - off.y;
    const move = (e: PointerEvent) => setOff({
      x: Math.max(-window.innerWidth / 2 + 80, Math.min(window.innerWidth / 2 - 80, e.clientX - x0)),
      y: Math.max(-window.innerHeight / 2 + 40, Math.min(window.innerHeight / 2 - 40, e.clientY - y0)) });
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  };
  return (
    <div className="kd-overlay" style={{ zIndex: 65 }} onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape") dismiss(); }}>
      <div id="whatsNew" ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label="What's new in Junction" className="kd-dialog outline-none"
        style={{ width: "min(440px, calc(100vw - 32px))", minWidth: 0, maxHeight: "70vh", transform: `translate(${off.x}px, ${off.y}px)` }}>
        <div className="kd-title" onPointerDown={startDrag}>
          <span className="w-2 h-2 rounded-full bg-teal flex-none" aria-hidden="true" />
          <span>What's new in Junction</span>
          <span className="kd-x" role="button" aria-label="Dismiss" title="Close (Esc)" onClick={dismiss}><CloseMark /></span>
        </div>
        <div className="kd-body text-base">
          <p className="m-0 mb-2 text-sm text-ink-2">{count === 1 ? "One thing was added" : `${count} things were added`} since you were last here.</p>
          {rows.map(({ it, entry }) => (
            <a key={itemKey(entry, it)} className="block no-underline hover:no-underline text-inherit py-1.5 border-b border-line last:border-b-0 hover:bg-sel-soft -mx-1 px-1 rounded-sm"
              href={it.doc ? "/docs/" + it.doc : "/docs/reference/changelog"} target="_blank" rel="noopener">
              <span className="block font-medium">{it.title}</span>
              <span className="block text-sm text-ink-2">{it.summary}</span>
            </a>
          ))}
        </div>
        <div className="kd-foot">
          <a className="self-center text-sm text-ink-2" href="/docs/reference/changelog" target="_blank" rel="noopener">Everything that changed</a>
          <span className="flex-1" />
          <button type="button" className="btn primary" onClick={dismiss}>Got it</button>
        </div>
      </div>
    </div>
  );
}
