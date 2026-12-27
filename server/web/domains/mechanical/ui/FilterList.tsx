// FilterList.tsx — a long list to choose from, with a filter box over it and its entries under group captions:
// KiCad's FILTER_COMBOBOX (shared/components/kcombo.ts) drawn with the same classes (.ksel-pop.kcombo-pop, a
// "Filter:" entry, .ksel-head captions, .ksel-opt rows with the check mark on the one chosen now).  The popup is
// on <body>, so no pane clips it, and placed as every drop-down is (shared/menufit.ts placeMenu).
//
//   FilterSelect   the closed control (a <k-select> look-alike showing the chosen entry) that opens the list:
//                  the feature dialog's long enums (a frame profile's sizes, grouped metric / inch and by series)
//   FilterPopup    the list alone, opened under any button: the Configurations panel's "Add column"
//
// Typing narrows the list to the entries that hold every word typed (in the label, the group or the hint);
// ↑ ↓ move, Enter takes, Esc closes, a click elsewhere closes.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cx } from "../../../shared/util";
import { menuSize, placeMenu } from "../../../shared/menufit";

export interface ListOption { value: string; label: string; group?: string; hint?: string; disabled?: boolean }
type Rect = { left: number; top: number; right: number; bottom: number };

/** The entries that hold every word of `q` (in their label, value, group or hint). */
export function filterOptions(options: readonly ListOption[], q: string): ListOption[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return options.slice();
  return options.filter((o) => { const t = `${o.label} ${o.value} ${o.group || ""} ${o.hint || ""}`.toLowerCase().replace(/×/g, "x"); return words.every((w) => t.includes(w.replace(/×/g, "x"))); });
}

export function FilterPopup({ options, value, anchor, onPick, onClose, label, empty = "Nothing matches", attrs }: {
  options: readonly ListOption[]; value?: string; anchor: Rect; onPick(value: string): void; onClose(): void;
  label: string; empty?: string; attrs?: { [k: string]: string | undefined };
}) {
  const [q, setQ] = useState("");
  const shown = useMemo(() => filterOptions(options, q), [options, q]);
  const usable = shown.filter((o) => !o.disabled);
  const [hi, setHi] = useState(() => Math.max(0, usable.findIndex((o) => o.value === value)));
  const pop = useRef<HTMLDivElement>(null), input = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null);
  // placed once, from the whole list's size; a list that opened above its button keeps its foot on the button
  // as the filter shortens it (style `bottom`), so it never jumps away from where it was opened
  const [place, setPlace] = useState<{ left: number; top?: number; bottom?: number; maxHeight: number } | null>(null);
  useLayoutEffect(() => {
    const el = pop.current; if (!el || place) return;
    const p = placeMenu(menuSize(el), { below: anchor });
    setPlace(p.top < anchor.top ? { left: p.left, bottom: window.innerHeight - (anchor.top - 2), maxHeight: p.maxHeight } : p);
  }, [anchor, place]);
  // the box takes the keyboard once it is placed (a hidden element cannot be focused)
  useEffect(() => { if (place) input.current?.focus(); }, [place]);
  const first = useRef(true);
  useEffect(() => { if (first.current) { first.current = false; return; } setHi(0); }, [q]);
  useEffect(() => {
    // the highlighted row in view
    const row = list.current?.querySelector<HTMLElement>(".ksel-opt.hi");
    if (row && list.current) { const b = list.current; if (row.offsetTop < b.scrollTop) b.scrollTop = row.offsetTop; else if (row.offsetTop + row.offsetHeight > b.scrollTop + b.clientHeight) b.scrollTop = row.offsetTop + row.offsetHeight - b.clientHeight; }
  }, [hi, shown.length]);
  useEffect(() => {
    const away = (ev: PointerEvent) => { if (pop.current && !pop.current.contains(ev.target as Node)) onClose(); };
    const t = setTimeout(() => document.addEventListener("pointerdown", away, true), 0);
    return () => { clearTimeout(t); document.removeEventListener("pointerdown", away, true); };
  }, [onClose]);
  const take = (o: ListOption | undefined) => { if (!o || o.disabled) return; onClose(); onPick(o.value); };
  const keys = (ev: React.KeyboardEvent) => {
    if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); onClose(); }
    else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") { ev.preventDefault(); ev.stopPropagation(); if (usable.length) setHi((h) => (ev.key === "ArrowDown" ? (h + 1) % usable.length : (h + usable.length - 1) % usable.length)); }
    else if (ev.key === "Enter") { ev.preventDefault(); ev.stopPropagation(); take(usable[hi]); }
    else ev.stopPropagation();   // the part studio's own keys stay out of the filter box
  };
  const rows: JSX.Element[] = [];
  let group: string | undefined;
  shown.forEach((o, i) => {
    if (o.group && o.group !== group) rows.push(<div key={`g:${o.group}:${i}`} className="ksel-head" role="presentation" data-list-group={o.group}>{o.group}</div>);
    group = o.group;
    const at = usable.indexOf(o);
    rows.push(
      <div key={o.value} role="option" aria-selected={o.value === value} className={cx("ksel-opt", o.group && "ind", o.value === value && "on", at === hi && at >= 0 && "hi", o.disabled && "dis")} title={o.hint} data-list-option={o.value}
        onPointerMove={() => { if (at >= 0 && at !== hi) setHi(at); }} onClick={() => take(o)}>
        <span className="flex items-baseline gap-3 min-w-0"><span className="flex-1 truncate">{o.label}</span>{o.hint ? <span className="flex-none max-w-[45%] truncate text-xs opacity-60">{o.hint}</span> : null}</span>
      </div>,
    );
  });
  return createPortal(
    <div ref={pop} className="ksel-pop kcombo-pop text-sm" role="dialog" aria-label={label} onKeyDown={keys}
      style={place ? { left: place.left, top: place.top, bottom: place.bottom, maxHeight: place.maxHeight, minWidth: Math.max(200, anchor.right - anchor.left), maxWidth: 420 } : { left: anchor.left, top: anchor.bottom, visibility: "hidden", minWidth: 200 }} {...attrs}>
      <span className="kcombo-flabel">Filter:</span>
      <input ref={input} className="kcombo-filter input" value={q} aria-label={`Filter ${label}`} data-list-filter onChange={(ev) => setQ(ev.target.value)} />
      <div ref={list} className="kcombo-list" role="listbox" aria-label={label}>
        {rows.length ? rows : <div className="ksel-opt dis" data-list-empty>{empty}</div>}
      </div>
    </div>,
    document.body,
  );
}

/** The closed control: the chosen entry and the drop-down caret; a click (or Alt+↓, F4, Space) opens the list. */
export function FilterSelect({ options, value, onChange, label, className, data, disabled }: {
  options: readonly ListOption[]; value: string; onChange(value: string): void; label: string; className?: string; data?: { [k: string]: string }; disabled?: boolean;
}) {
  const [open, setOpen] = useState<Rect | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const now = options.find((o) => o.value === value);
  const attrs: { [k: string]: string } = {};
  if (data) for (const [k, v] of Object.entries(data)) attrs[`data-${k}`] = v;
  const show = () => { if (!disabled && btn.current) setOpen(btn.current.getBoundingClientRect()); };
  return (
    <>
      <button ref={btn} type="button" disabled={disabled} aria-haspopup="listbox" aria-expanded={!!open} aria-label={label} title={now ? (now.group ? `${now.label} (${now.group})` : now.label) : undefined}
        className={cx("appearance-none m-0 [font-family:inherit] flex items-center gap-1 min-w-0 text-left bg-panel border border-line rounded-sm text-ink cursor-default hover:border-line-2 focus-visible:border-blue outline-none disabled:opacity-55", open && "border-blue", className)}
        data-filter-select {...attrs} onClick={() => (open ? setOpen(null) : show())}
        onKeyDown={(ev) => { if ((ev.altKey && ev.key === "ArrowDown") || ev.key === "F4" || ev.key === " " || ev.key === "Enter") { ev.preventDefault(); ev.stopPropagation(); show(); } }}>
        <span className="flex-1 min-w-0 truncate">{now ? now.label : value}</span>
        <svg viewBox="0 0 8 8" width="8" height="8" aria-hidden="true" className="flex-none text-ink-2"><path d="M1 2.5h6L4 6z" fill="currentColor" /></svg>
      </button>
      {open ? <FilterPopup options={options} value={value} anchor={open} label={label} onPick={onChange} onClose={() => { setOpen(null); btn.current?.focus(); }} /> : null}
    </>
  );
}
