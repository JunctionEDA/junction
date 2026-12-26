// Tip.tsx — the tooltip of a tool: its name, its key and one line on what it does, and why it cannot run now.
// Drawn as Junction's toolbar tooltips are (shared/tooltip.ts, .ktip): a panel with a 1px line, a 3px radius and
// the menu shadow, 12px text, shown after a 400 ms rest and at once while moving along a bar; below a
// button, or beside it on a vertical bar.
//
// A browser's own `title` shows late, in one grey line, and cannot set a key apart; an icon-only toolbar leans on
// its tooltips, so they are drawn here.  One tooltip for the whole page: `tipHandlers(tip)` on anything that has
// one, `<TipHost />` once in the frame.
import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

export interface TipContent { title: string; shortcut?: string; hint?: string; why?: string | null }
interface Shown { tip: TipContent; at: DOMRect; side: "below" | "left" | "right" }

let shown: Shown | null = null;
let timer = 0;
let lastHidden = 0;
const listeners = new Set<() => void>();
const tell = () => { for (const fn of Array.from(listeners)) fn(); };

function show(tip: TipContent, el: Element): void {
  clearTimeout(timer);
  // moving along a toolbar, the next tooltip comes at once; the first one waits only long enough not to flash
  // at a pointer that is passing through
  const wait = performance.now() - lastHidden < 600 || shown ? 60 : 400;
  timer = window.setTimeout(() => {
    if (!el.isConnected) return;
    const at = el.getBoundingClientRect();
    // a vertical toolbar's tips stand beside it, on the side towards the middle of the window
    const bar = el.closest('[aria-orientation="vertical"], [data-bar-vertical]');
    shown = { tip, at, side: bar ? (at.left > window.innerWidth / 2 ? "left" : "right") : "below" }; tell();
  }, wait);
}
export function hideTip(): void {
  clearTimeout(timer);
  if (shown) { shown = null; lastHidden = performance.now(); tell(); }
}

/** Spread on an element that has a tooltip. */
export function tipHandlers(tip: TipContent): { onPointerEnter(ev: React.PointerEvent): void; onPointerLeave(): void; onPointerDown(): void; onFocus(ev: React.FocusEvent): void; onBlur(): void } {
  return {
    onPointerEnter: (ev) => { if (ev.pointerType !== "touch") show(tip, ev.currentTarget); },
    onPointerLeave: hideTip, onPointerDown: hideTip,
    onFocus: (ev) => { if ((ev.target as Element).matches(":focus-visible")) show(tip, ev.currentTarget); },
    onBlur: hideTip,
  };
}

/** The tooltip as plain text, for `aria-description` and for tests. */
export const tipText = (t: TipContent): string => `${t.title}${t.shortcut ? ` (${t.shortcut})` : ""}${t.why ? `: ${t.why}` : t.hint ? `. ${t.hint}` : ""}`;

export function TipHost() {
  const s = useSyncExternalStore((fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; }, () => shown);
  if (!s) return null;
  const W = 280;
  let style: React.CSSProperties;
  if (s.side !== "below") {
    const top = Math.max(4, Math.min(s.at.top + s.at.height / 2 - 14, window.innerHeight - 80));
    style = s.side === "left" ? { right: window.innerWidth - s.at.left + 6, top } : { left: s.at.right + 6, top };
  } else {
    const below = s.at.bottom + 6, left = Math.max(4, Math.min(s.at.left + s.at.width / 2 - 60, window.innerWidth - W - 4));
    // under the element, or above it when there is no room below
    style = below + 70 < window.innerHeight ? { left, top: below } : { left, bottom: window.innerHeight - s.at.top + 6 };
  }
  const t = s.tip;
  return createPortal(
    <div className="cad-tip fixed z-[1000] w-max px-[7px] py-1 rounded-[3px] border border-line-2 bg-panel shadow-panel text-sm leading-[1.35] text-ink pointer-events-none" style={{ ...style, maxWidth: W }} role="tooltip" data-tip-title={t.title}>
      <div className="flex items-center gap-3">
        <span className="font-medium">{t.title}</span>
        {t.shortcut ? <span className="kbd ml-auto" data-tip-key>{t.shortcut}</span> : null}
      </div>
      {t.hint ? <div className="text-ink-2 mt-0.5">{t.hint}</div> : null}
      {t.why ? <div className="flex items-start gap-1 text-ink mt-0.5" data-tip-why><svg className="flex-none mt-[2px] text-warn" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.500L15 14H1z" fill="none" stroke="currentColor" strokeWidth="1.400" strokeLinejoin="round" /><path d="M8 6v4M8 11.500v1" stroke="currentColor" strokeWidth="1.400" /></svg><span>{t.why}</span></div> : null}
    </div>,
    document.body,
  );
}
