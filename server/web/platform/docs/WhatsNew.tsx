// WhatsNew.tsx — the "What's new" note: after an update, the features added since this person last opened Junction,
// from the changelog (web/platform/docs/content/changelog.json, gathered with the docs by scripts/build-docs.mjs),
// each linking to its docs page.  It sits in the corner, never over a dialog's buttons, and is gone for good once
// dismissed.  What was seen is kept per person in this browser (by item, so an item added to a day already seen
// still shows); a first visit marks everything seen and shows nothing.
import { useEffect, useState } from "react";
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
  if (!show || view === "cad") return null;
  const dismiss = () => { writeSeen(storeKey(login), all); setShow(null); };
  const count = show.reduce((n, g) => n + g.items.length, 0);
  const rows = show.flatMap((g) => g.items.map((it) => ({ it, entry: g.entry }))).slice(0, 8);
  return (
    <div id="whatsNew" role="dialog" aria-label="What's new in Junction"
      className="fixed right-4 bottom-10 z-[65] w-[min(380px,calc(100vw-32px))] max-h-[60vh] flex flex-col rounded-md border border-line-2 bg-panel shadow-window text-base text-ink overflow-hidden">
      <div className="flex items-center gap-2 px-3 h-9 border-b border-line flex-none">
        <span className="w-2 h-2 rounded-full bg-teal flex-none" aria-hidden="true" />
        <b className="flex-1 font-semibold">What's new in Junction</b>
        <button type="button" className="btn ghost sm" aria-label="Dismiss" onClick={dismiss}>✕</button>
      </div>
      <div className="overflow-y-auto px-3 py-2">
        <p className="m-0 mb-2 text-sm text-ink-2">{count === 1 ? "One thing was added" : `${count} things were added`} since you were last here.</p>
        {rows.map(({ it, entry }) => (
          <a key={itemKey(entry, it)} className="block no-underline hover:no-underline text-inherit py-1.5 border-b border-line last:border-b-0 hover:bg-sel-soft -mx-1 px-1 rounded-sm"
            href={it.doc ? "/docs/" + it.doc : "/docs/reference/changelog"} target="_blank" rel="noopener">
            <span className="block font-medium">{it.title}</span>
            <span className="block text-sm text-ink-2">{it.summary}</span>
          </a>
        ))}
      </div>
      <div className="flex items-center gap-2 px-3 h-10 border-t border-line flex-none">
        <a className="text-sm text-ink-2" href="/docs/reference/changelog" target="_blank" rel="noopener">Everything that changed</a>
        <span className="flex-1" />
        <button type="button" className="btn sm primary" onClick={dismiss}>Got it</button>
      </div>
    </div>
  );
}
