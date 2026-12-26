// Bar.tsx — KiCad's toolbars for the part studio and the assembly (Toolbar.tsx and assembly/ui/Toolbar.tsx lay
// them out), KiCad's (DESIGN.md §1-2; shared/components/Toolbar.tsx is the
// board editor's, whose look these copy exactly):
//
//   top    (horizontal, KiCad's main toolbar)   file │ undo redo history │ zoom, views │ inspect      Search tools… S
//   left   (vertical, KiCad's options bar)      planes │ display modes │ projection │ timeline │ units
//   right  (vertical, KiCad's drawing tools)    the modelling tools; in a sketch the sketch tools
//
// The buttons are KiCad's: 30 px square, a 24 px CadIcon, no radius; hovered or checked, a 1px accent rectangle over
// a tint; pressed darker; disabled greyed.  A family is KiCad's group button: its face runs the tool used last, the
// small triangle in its corner (or a press-and-hold, or a drag off the face) opens its palette, a list of the
// family with names and keys.  Sections are between KiCad's separators.  A bar never wraps or scrolls: the tools
// that do not fit go behind the overflow chevron at its end, always the same ones first (the tail of the bar).
//
// Hooks the browser scripts use (scripts/cad-chrome.mjs): every button has data-tool (its title) and
// data-tool-id; a group's face has data-variant and its triangle data-menu + data-items; a palette is
// .cad-tb-menu[data-menu-of]; every slot's wrapper has data-group (the tool group) and data-section; a bar is
// .cad-toolbar[data-bar][data-mode]; what overflowed is [data-overflowed] and listed by the chevron (data-group=more).
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cx } from "../../../shared/util";
import type { Entry, Section, Slot } from "./commands";
import { CadIcon } from "./CadIcon";
import { tipOnce } from "./coach";
import { hideTip, tipHandlers, tipText } from "./Tip";

export const CHECK = '<path d="M5 12.5l4.5 4.5L19 7.5"/>';
export const CROSS = '<path d="M6 6l12 12M18 6L6 18"/>';
export const SEARCH = '<circle cx="10.5" cy="10.5" r="6"/><path d="M20 20l-5-5"/>';

// ---------------------------------------------------------------- the look (shared/components/Toolbar.tsx KB)
/** WX_AUI_TOOLBAR_ART::DrawButton: square; a 1px accent rectangle over a tint when hovered or checked; darker pressed. */
export const KB = "kb cad-tb relative w-7.5 h-7.5 p-0.5 m-0 border border-transparent rounded-none bg-transparent text-ink inline-flex items-center justify-center flex-none cursor-default [font-family:inherit]"
  + " hover:bg-tb-hover hover:border-accent on:bg-tb-hover on:border-accent on:hover:bg-tb-on-hover active:bg-tb-press active:border-accent"
  + " desk:hover:bg-transparent desk:hover:border-transparent desk:active:bg-transparent desk:active:border-transparent desk:[&>*]:grayscale desk:[&>*]:opacity-45"
  + " desk:on:bg-transparent desk:on:border-transparent";
/** the overflow chevron: KB's look without its `relative` */
const KMORE = "kb kmore flex-none w-7.5 h-7.5 p-0.5 m-0 border border-transparent rounded-sm bg-transparent text-ink-2 inline-flex items-center justify-center hover:bg-paper hover:border-line hover:text-ink";
/** the palette and the overflow menu: the menu bar's panel and rows */
const PANEL = "cad-tb-menu fixed z-[70] min-w-[220px] max-h-[80vh] overflow-y-auto overflow-x-hidden bg-panel border border-line rounded-md p-1 shadow-panel text-base text-ink";
const ROW = "mi flex items-center w-full text-left border-0 m-0 py-[5px] pl-1.5 pr-2.5 rounded-xs text-ink bg-transparent cursor-default whitespace-nowrap [font-family:inherit] [font-size:inherit] hover:bg-accent hover:text-on-accent group";
const PALETTE_OPEN_DELAY = 400;   // ms, ACTION_TOOLBAR's press-and-hold

export type Dock = "top" | "left" | "right";

/** A button's face: its CadIcon, or the few letters it is (the units). */
function Face({ e, size = 24 }: { e: Entry; size?: number }) {
  if (e.text) return <span className="mono text-xs font-semibold leading-none" style={{ width: size, textAlign: "center" }}>{e.text}</span>;
  return <CadIcon id={e.iconId || e.id} size={size} fallback={e.icon} />;
}

/** After a mouse run of a tool that has a key, the status bar may say the key once (ui/coach.ts, when there is one). */
function ran(e: Entry): void { e.run(); if (e.shortcut) tipOnce(e.id, { key: e.shortcut, title: e.title }); }

/** Which variant a group's face shows (the one used last) and how a pick is remembered: each editor its own. */
export interface Variants { last(key: string, entries: readonly Entry[]): Entry; remember(key: string, e: Entry): void }
export const VariantsContext = createContext<Variants>({ last: (_k, entries) => entries[0], remember: () => undefined });

export function BarButton({ e, variant, main, attr }: { e: Entry; variant?: boolean; main?: boolean; /** a data attribute that carries the tool's id (data-rail-tool) */ attr?: string }) {
  return (
    <button type="button" className={cx(KB, main && "kmain", e.why && "desk", e.on && "on")} aria-pressed={e.on || undefined} aria-disabled={e.why ? true : undefined}
      aria-label={e.title} aria-description={tipText(e)} data-tool={e.title} data-tool-id={e.id} data-variant={variant || undefined} data-mate-tool={e.id.startsWith("m:") ? e.id.slice(2) : undefined} {...(attr ? { [attr]: e.id } : null)}
      {...tipHandlers(e)} onClick={() => { hideTip(); if (!e.why) ran(e); }}>
      <Face e={e} />
    </button>
  );
}

// ---------------------------------------------------------------- the palette of a group, and the overflow menu
interface MenuGroup { title: string | null; group?: string; entries: Entry[] }

function placeBeside(r: DOMRect, dock: Dock, w: number, h: number): { left: number; top: number } {
  const W = window.innerWidth, H = window.innerHeight;
  let left: number, top: number;
  if (dock === "right") { left = r.left - w - 2; top = r.top; }
  else if (dock === "left") { left = r.right + 2; top = r.top; }
  else { left = r.left; top = r.bottom + 2; }
  return { left: Math.max(4, Math.min(left, W - w - 4)), top: Math.max(4, Math.min(top, H - h - 4)) };
}

/** A family's palette or the overflow chevron's menu: icon, name, key; headed parts between rules; long lists in columns. */
export function BarMenu({ title, groups, anchor, dock, onPick, onClose, armed, more }: { title: string; groups: MenuGroup[]; anchor: HTMLElement; dock: Dock; onPick(e: Entry): void; onClose(): void; armed?: { current: boolean }; more?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const rows = groups.reduce((n, g) => n + g.entries.length + (g.title ? 1 : 0), 0);
  const cols = rows > 24 ? Math.max(1, Math.min(Math.floor((window.innerWidth - 80) / 232), Math.ceil((rows * 28) / (window.innerHeight * 0.7)))) : 1;
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden", left: 0, top: 0 });
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    const p = placeBeside(anchor.getBoundingClientRect(), more && dock === "top" ? "top" : dock, el.offsetWidth, el.offsetHeight);
    setStyle({ left: p.left, top: p.top, visibility: "visible" });
  }, [anchor, dock, rows, more]);
  useEffect(() => {
    const away = (ev: PointerEvent) => { const t = ev.target as Node; if (ref.current?.contains(t) || anchor.contains(t)) return; onClose(); };
    const key = (ev: KeyboardEvent) => { if (ev.key === "Escape") { ev.stopPropagation(); ev.preventDefault(); onClose(); } };
    const t = window.setTimeout(() => document.addEventListener("pointerdown", away, true), 0);
    document.addEventListener("keydown", key, true);
    window.addEventListener("resize", onClose); window.addEventListener("blur", onClose);
    return () => { window.clearTimeout(t); document.removeEventListener("pointerdown", away, true); document.removeEventListener("keydown", key, true); window.removeEventListener("resize", onClose); window.removeEventListener("blur", onClose); };
  }, [anchor, onClose]);
  const pick = (e: Entry) => { hideTip(); if (e.why) return; onClose(); onPick(e); };
  return createPortal(
    <div ref={ref} className={PANEL} role="menu" aria-label={title} data-menu-of={title} data-columns={cols}
      style={{ ...style, ...(cols > 1 ? { columnCount: cols, columnGap: 4, width: cols * 232 + 8 } : null) }}>
      {groups.map((g, gi) => (
        <div key={(g.title || "") + gi} role="group" aria-label={g.title || undefined} className={cx("break-inside-avoid-column", gi > 0 && cols === 1 && "mt-1 pt-1 border-t border-line", cols > 1 && "pb-1")}>
          {g.title ? <div className="px-1.5 pt-1 pb-0.5 text-xs font-semibold text-ink-3">{g.title}</div> : null}
          {g.entries.map((e) => (
            <button key={e.id} type="button" role={e.on ? "menuitemcheckbox" : "menuitem"} aria-checked={e.on ? true : undefined} aria-disabled={e.why ? true : undefined}
              className={cx(ROW, e.why && "opacity-40 hover:bg-transparent hover:text-ink", e.on && "font-semibold")} data-tool={e.title} data-tool-id={e.id} data-group-of={g.group}
              title={e.why || e.hint || undefined} onClick={() => pick(e)}
              // BITMAP_BUTTON::AcceptDragInAsClick: a press that began on the bar and is released here is a click
              onPointerUp={() => { if (armed && armed.current) { armed.current = false; pick(e); } }}>
              <span className="w-5 h-4 mr-1.5 shrink-0 flex items-center justify-center"><Face e={e} size={16} /></span>
              <span className="flex-1">{e.title}</span>
              {e.shortcut ? <kbd className="ml-6 text-xs font-mono font-normal leading-[normal] text-ink-3 group-hover:text-on-accent">{e.shortcut}</kbd> : null}
            </button>
          ))}
        </div>
      ))}
    </div>, document.body);
}

/** KiCad's group button: the face runs the tool used last; the corner triangle, a press-and-hold or a drag off it opens the palette. */
export function BarGroup({ slot, group, dock }: { slot: Slot; group: string; dock: Dock }) {
  const wrap = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const hold = useRef(0), press = useRef<[number, number] | null>(null), armed = useRef(false), swallow = useRef(false);
  useEffect(() => {
    const up = () => { press.current = null; window.clearTimeout(hold.current); window.setTimeout(() => { armed.current = false; }, 0); };
    window.addEventListener("pointerup", up); return () => window.removeEventListener("pointerup", up);
  }, []);
  const variants = useContext(VariantsContext);
  const face = variants.last(slot.key, slot.entries);
  const all = slot.entries.every((e) => e.why);
  const popup = () => { window.clearTimeout(hold.current); hideTip(); if (press.current) { armed.current = true; swallow.current = true; } setOpen(true); };
  const close = useCallback(() => setOpen(false), []);
  const groups: MenuGroup[] = (slot.parts || [slot.entries]).map((entries, i) => ({ title: slot.partTitles?.[i] ?? null, entries }));
  return (
    <span ref={wrap} className={cx("kgroup relative flex flex-none", all && "desk")}
      onPointerDown={(ev) => {
        if (ev.button !== 0 || (ev.target as Element).closest(".karrow")) return;
        press.current = [ev.clientX, ev.clientY]; swallow.current = false;
        hold.current = window.setTimeout(popup, PALETTE_OPEN_DELAY);
      }}
      onPointerMove={(ev) => { const p = press.current; if (p && (ev.buttons & 1) && !open && Math.hypot(ev.clientX - p[0], ev.clientY - p[1]) > 4) popup(); }}
      onClickCapture={(ev) => { if (swallow.current) { swallow.current = false; ev.stopPropagation(); ev.preventDefault(); } }}>
      <BarButton e={{ ...face, on: face.on || open, hint: `${face.hint ? face.hint + " " : ""}Hold, or click the corner, for ${slot.menu}.` }} variant main />
      {/* ACTION_TOOLBAR::OnCustomRender: the corner triangle, 1/5 of the button high, marks a group */}
      <button type="button" className="karrow absolute right-px bottom-px w-1.5 h-1.5 p-0 m-0 border-0 bg-transparent text-ink [.kgroup.desk_&]:text-ink-3" tabIndex={-1}
        aria-haspopup="menu" aria-expanded={open} aria-label={`${slot.menu}: more`} data-menu={slot.menu || undefined} data-items={slot.entries.map((e) => e.title).join("|")}
        title={slot.menu || undefined} onPointerDown={(ev) => ev.stopPropagation()} onClick={(ev) => { ev.stopPropagation(); hideTip(); setOpen((o) => !o); }}>
        <svg className="block w-full h-full" viewBox="0 0 6 6" aria-hidden="true"><path d="M6 0V6H0z" fill="currentColor" /></svg>
      </button>
      {open && wrap.current ? <BarMenu title={slot.menu || ""} groups={groups.map((g) => ({ ...g, group }))} anchor={wrap.current} dock={dock} armed={armed} onClose={close}
        onPick={(e) => { variants.remember(slot.key, e); ran(e); }} /> : null}
    </span>
  );
}

/** A 1px rule: 22 px tall in a horizontal bar, 22 px wide in a vertical one. */
export function BarSep({ v }: { v?: boolean }) {
  return <span className={cx("ksep flex-none bg-line", v ? "w-5.5 h-px my-[3px]" : "w-px h-5.5 mx-[3px]")} aria-hidden="true" />;
}

// ---------------------------------------------------------------- a bar, with wxAuiToolBar's overflow chevron
interface Item { key: string; sep?: boolean; sec?: Section; slot?: Slot }

/**
 * A bar of sections.  The tools that do not fit stay laid out (so the measurement never flip-flops) but are made
 * invisible, and the chevron at the end, over where they would be, lists them.
 */
export function Bar({ dock, sections, mode, label, className, tail, lead, attrs, buttonAttr }: { dock: Dock; sections: Section[]; mode: string; label: string; className?: string; tail?: ReactNode; lead?: ReactNode; attrs?: { [k: string]: string | undefined }; buttonAttr?: string }) {
  const v = dock !== "top";
  const track = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const [cut, setCut] = useState(-1);
  const [open, setOpen] = useState(false);
  const items: Item[] = [];
  sections.forEach((sec, si) => {
    if (si > 0) items.push({ key: "sep:" + sec.id, sep: true });
    for (const slot of sec.slots) items.push({ key: slot.key, sec, slot });
  });
  const sig = items.map((x) => x.key).join(",");
  const fit = useCallback(() => {
    const el = track.current; if (!el) return;
    const size = v ? el.clientHeight : el.clientWidth;
    const kids = Array.from(el.children) as HTMLElement[];
    const end = (k: HTMLElement) => (v ? k.offsetTop - el.offsetTop + k.offsetHeight : k.offsetLeft - el.offsetLeft + k.offsetWidth);
    let c = -1;
    if (kids.length && end(kids[kids.length - 1]) > size + 0.5) {
      const room = size - 32;   // the chevron's place
      c = kids.findIndex((k) => end(k) > room);
      // a separator never ends the bar
      while (c > 0 && items[c - 1]?.sep) c--;
    }
    setCut((old) => (old === c ? old : c));
  }, [v, sig]);   // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    fit();
    const el = track.current; if (!el) return;
    const ro = new ResizeObserver(() => fit()); ro.observe(el);
    return () => ro.disconnect();
  }, [fit]);
  useEffect(() => { setOpen(false); }, [mode]);
  const over = cut >= 0 ? items.slice(cut).filter((x) => x.slot) : [];
  const overGroups: MenuGroup[] = [];
  for (const x of over) {
    const last = overGroups[overGroups.length - 1];
    const entries = x.slot!.parts ? x.slot!.parts.flat() : x.slot!.entries;
    if (last && last.title === x.sec!.title) last.entries.push(...entries); else overGroups.push({ title: x.sec!.title, group: x.sec!.group, entries: entries.slice() });
  }
  const close = useCallback(() => setOpen(false), []);
  return (
    <div className={cx("cad-toolbar ktb relative flex min-w-0 min-h-0 bg-bench select-none", v ? "ktb-v flex-col items-center w-8.5" : "items-stretch", className)} role="toolbar" aria-orientation={v ? "vertical" : "horizontal"} aria-label={label}
      data-bar={dock} data-mode={mode} data-moved={over.length} {...attrs}>
      {lead}
      <div className={cx("relative flex min-w-0 min-h-0 flex-1", v ? "flex-col w-full" : "flex-row")}>
      <div ref={track} className={cx("relative flex flex-nowrap min-w-0 min-h-0 overflow-hidden gap-px", v ? "flex-col items-center w-full flex-1 px-0.5 py-1" : "flex-row items-center flex-1 px-1 py-0.5")}>
        {items.map((x, i) => {
          const hidden = cut >= 0 && i >= cut;
          if (x.sep) return <span key={x.key} className={cx("flex flex-none", hidden && "invisible")} data-overflowed={hidden || undefined}><BarSep v={v} /></span>;
          const sl = x.slot!, sec = x.sec!;
          return (
            <span key={x.key} className={cx("flex flex-none", hidden && "invisible")} aria-hidden={hidden || undefined} data-group={hidden ? undefined : sec.group} data-section={sec.id} data-slot={sl.key} data-overflowed={hidden || undefined}>
              {sl.menu === null ? <BarButton e={sl.entries[0]} attr={buttonAttr} /> : <BarGroup slot={sl} group={sec.group} dock={dock} />}
            </span>
          );
        })}
      </div>
      {over.length ? (
        <span className={cx("absolute flex bg-bench", v ? "left-0 right-0 bottom-0 justify-center py-0.5" : "right-0 top-0 bottom-0 items-center px-0.5")} data-group="more">
          <button ref={more} type="button" className={KMORE} aria-haspopup="menu" aria-expanded={open} aria-label="More tools" data-menu="More"
            data-items={overGroups.flatMap((g) => g.entries.map((e) => e.title)).join("|")} data-item-groups={overGroups.flatMap((g) => g.entries.map(() => g.group)).join("|")}
            {...tipHandlers({ title: "More tools", hint: overGroups.map((g) => g.title).join(", ") + "." })} onClick={() => { hideTip(); setOpen((o) => !o); }}>
            <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {v ? <path d="M4 5l4 4 4-4M4 9l4 4 4-4" /> : <path d="M5 4l4 4-4 4M9 4l4 4-4 4" />}
            </svg>
          </button>
          {open && more.current ? <BarMenu title="More" more groups={overGroups} anchor={more.current} dock={dock} onClose={close} onPick={(e) => ran(e)} /> : null}
        </span>
      ) : null}
      </div>
      {tail}
    </div>
  );
}


// ---------------------------------------------------------------- the strips under the viewport
/** One field of a status bar: a vertically centred cell with a 1px rule on its left (KiCad's status panes). */
export const CELL = "sbcell flex flex-none items-center h-full px-2.5 border-l border-line whitespace-pre";

export interface MsgItem { title: string; value: string }
/** KiCad's message panel (shared/components/MsgPanel.tsx's classes): columns of an upper and a lower text, two lines high. */
export function MsgPanel({ items, label = "Message panel" }: { items: MsgItem[]; label?: string }) {
  return (
    <div className="cad-msgpanel flex flex-none items-stretch overflow-hidden whitespace-pre bg-bench border-t border-line text-xs text-ink leading-[1.35] font-sans pl-[1em] py-0.5 min-h-[calc(2.7em+4px)] select-text" aria-label={label} data-msgpanel>
      {items.map((it, i) => (
        <div key={i} className="msgitem flex flex-col flex-none pr-[calc(6ch+1em)]" data-msg={it.title}>
          <span className="msgup">{it.title || " "}</span>
          <span className="msglow">{it.value || " "}</span>
        </div>
      ))}
    </div>
  );
}
