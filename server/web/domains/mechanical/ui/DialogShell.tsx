// DialogShell.tsx — the frame every dialog over the viewport shares (a feature's, the open sketch's): a title
// that can be edited, ✓ and ✗ at its right, a body.  It stays where it is put: drag it by its title, fold it to
// its title with the chevron.  The place is kept for the next dialog, so a dialog never jumps; the fold is kept
// only where `keepFold` asks (the sketch's dialog, which a person folds to draw under it): a feature's dialog
// always opens showing its fields.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cx } from "../../../shared/util";
import { Glyph } from "./Glyph";
import { CHECK, CROSS } from "./Toolbar";
import { tipHandlers } from "./Tip";

// where the person last left a dialog (pixels from the stage's top left), and whether it was folded
let place = { x: 8, y: 8 };
const folded: { [kind: string]: boolean } = {};

export interface ShellProps {
  className: string;
  /** remember, for the next dialog of this kind, that this one was folded to its title */
  keepFold?: boolean;
  icon?: string;
  /** a command id (f:extrude): unused by this frame, kept so callers can name the command */
  iconId?: string;
  name: string;
  /** what it is ("Extrude"): shown as the title's tooltip */
  type?: string;
  /** given: the name is an input */
  onName?(name: string): void;
  onAccept(): void;
  onCancel(): void;
  acceptTip: { title: string; shortcut?: string; hint?: string; /** why ✓ cannot be pressed yet */ why?: string | null };
  cancelTip: { title: string; shortcut?: string; hint?: string };
  /** buttons between the name and ✓ (a preview toggle) */
  extra?: ReactNode;
  /** attributes for the form (data-feature, …) and for ✓ and ✗, so tests and styles can tell dialogs apart */
  attrs?: { [key: string]: string | undefined };
  acceptAttrs?: { [key: string]: string | boolean | undefined };
  cancelAttrs?: { [key: string]: string | boolean | undefined };
  onKeyDown?(ev: React.KeyboardEvent): void;
  /** above the fields: an error that must be seen */
  top?: ReactNode;
  /** under the fields: a count, a note */
  footNote?: ReactNode;
  /** the words for ✓ and ✗ (their tooltips already carry them) */
  acceptLabel?: string;
  cancelLabel?: string;
  /** no ✓: the view's own button finishes (a sketch's Finish sketch) */
  noAccept?: boolean;
  /** false: Esc is left to the editor's own keys */
  escCancels?: boolean;
  /** every dialog here floats over the viewport; kept for callers that say so */
  floating?: boolean;
  children: ReactNode;
}

export function DialogShell(p: ShellProps) {
  const form = useRef<HTMLFormElement>(null);
  const [at, setAt] = useState(place);
  const [shut, setShut] = useState(!!p.keepFold && !!folded[p.className]);
  // inside the stage, whatever its size is now
  const clamp = (x: number, y: number) => {
    const el = form.current, host = el?.offsetParent;   // the stage, also through a wrapper that has no box of its own
    if (!el || !host) return { x, y };
    return { x: Math.max(4, Math.min(x, host.clientWidth - el.offsetWidth - 4)), y: Math.max(4, Math.min(y, host.clientHeight - 40)) };
  };
  useLayoutEffect(() => { const c = clamp(at.x, at.y); if (c.x !== at.x || c.y !== at.y) setAt(c); });   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { place = at; }, [at]);
  useEffect(() => { if (p.keepFold) folded[p.className] = shut; }, [shut, p.keepFold, p.className]);

  const drag = (ev: React.PointerEvent) => {
    const target = ev.target as HTMLElement;
    if (ev.button !== 0 || target.closest("button")) return;
    // the name is most of the title: a drag that starts on it moves the dialog, a click edits the name
    const name = target.closest("input");
    if (!name) ev.preventDefault();
    const sx = ev.clientX - at.x, sy = ev.clientY - at.y, x0 = ev.clientX, y0 = ev.clientY;
    let moving = false;
    const move = (e: PointerEvent) => {
      if (!moving && Math.hypot(e.clientX - x0, e.clientY - y0) < 4) return;
      if (!moving) { moving = true; if (name) { name.blur(); window.getSelection()?.removeAllRanges(); } }
      setAt(clamp(e.clientX - sx, e.clientY - sy));
    };
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  };
  const icon = (title: string, svg: string, primary: boolean, attrs: ShellProps["acceptAttrs"], tip: ShellProps["acceptTip"], submit: boolean, run?: () => void) => (
    <button type={submit ? "submit" : "button"} className={cx("btn sm flex-none p-0 w-7 h-7 min-h-0 justify-center", primary ? "primary" : "ghost text-ink", (tip as ShellProps["acceptTip"]).why && "opacity-40")} aria-label={title} aria-disabled={(tip as ShellProps["acceptTip"]).why ? true : undefined} {...attrs} {...tipHandlers(tip)} onClick={run}>
      <Glyph svg={svg} size={18} />
    </button>
  );
  return (
    <form ref={form} className={cx(p.className, "absolute z-[4] w-[320px] max-h-[calc(100%-16px)] flex flex-col rounded-md border border-line-2 bg-panel shadow-panel text-base text-ink")} style={{ left: at.x, top: at.y }} {...p.attrs} data-folded={shut || undefined}
      onSubmit={(ev) => { ev.preventDefault(); if (!p.acceptTip.why) p.onAccept(); }} onKeyDown={(ev) => {
        p.onKeyDown?.(ev);
        if (ev.defaultPrevented || ev.isPropagationStopped() || p.onKeyDown) return;
        if (ev.key === "Escape" && p.escCancels !== false) { ev.preventDefault(); ev.stopPropagation(); p.onCancel(); }
      }}>
      <header className={cx("flex flex-none items-center gap-1.5 h-9 pl-1 pr-1.5 bg-bench rounded-t-md cursor-move", shut ? "rounded-b-md" : "border-b border-line")} onPointerDown={drag} data-dialog-title>
        <button type="button" className="btn sm ghost flex-none p-0 w-5 h-6 min-h-0 justify-center text-ink-3" aria-expanded={!shut} aria-label={shut ? "Unfold the dialog" : "Fold the dialog to its title"} data-dialog-fold {...tipHandlers({ title: shut ? "Unfold" : "Fold to the title", hint: "Drag the title to move the dialog." })} onClick={() => setShut(!shut)}>
          <span className={cx("transition-transform", !shut && "rotate-90")}><Glyph svg='<path d="M9 6l6 6-6 6"/>' size={12} /></span>
        </button>
        {p.icon ? <span className="flex-none text-ink"><Glyph svg={p.icon} size={20} /></span> : null}
        {p.onName
          ? <input className="flex-1 min-w-0 bg-transparent border-0 outline-none font-semibold text-ink text-md cursor-text" value={p.name} aria-label="Feature name" onChange={(ev) => p.onName!(ev.target.value)} />
          : <span className="flex-1 min-w-0 truncate font-semibold text-ink text-md" title={p.type}>{p.name}</span>}
        {p.extra}
        {p.noAccept ? null : icon(p.acceptTip.title, CHECK, true, p.acceptAttrs, p.acceptTip, true)}
        {icon(p.cancelTip.title, CROSS, false, p.cancelAttrs, p.cancelTip, false, p.onCancel)}
      </header>
      <div className={cx("flex flex-col gap-2 p-3 overflow-y-auto", shut && "hidden")} data-pane-body>{p.top}{p.children}{p.footNote ? <div className="text-xs text-ink-3">{p.footNote}</div> : null}</div>
    </form>
  );
}

// ---------------------------------------------------------------- a label | value row, and a titled group

/** The two columns of a form row: the label, and the control. */
export const GRID_ROW = "grid grid-cols-[112px_minmax(0,1fr)] items-start gap-x-2 min-h-7";
export const GRID_LABEL = "text-ink-2 truncate leading-7 select-none";

/** A titled group of fields; `check` makes the title a check box, `badge` sits at its right. */
export function PaneBox({ title, check, children, attrs, badge }: {
  title: string; check?: { on: boolean; set(on: boolean): void; key: string; hint?: string }; children?: ReactNode; attrs?: { [key: string]: string | undefined }; badge?: ReactNode;
}) {
  const empty = !children || (Array.isArray(children) && !children.length);
  return (
    <section className="flex flex-col gap-1.5 min-w-0" {...attrs} data-box={attrs?.["data-box"] ?? (check ? check.key : title || "fields")}>
      {title ? (
        <div className="flex items-center gap-1.5 text-xs font-semibold text-ink-2 uppercase tracking-wide">
          {check ? (
            <label className="flex items-center gap-1.5 cursor-pointer" {...(check.hint ? tipHandlers({ title, hint: check.hint }) : {})}>
              <input type="checkbox" className="m-0" checked={check.on} data-param={check.key} aria-label={title} onChange={(ev) => check.set(ev.target.checked)} />
              <span>{title}</span>
            </label>
          ) : <span>{title}</span>}
          {badge}
        </div>
      ) : null}
      {empty ? null : children}
    </section>
  );
}

/** Pointer handlers that scrub a number by dragging a label: a step per 4 pixels, Shift a tenth, Ctrl ten. */
export function scrubHandlers(o: { value: number | null; step: number; set(v: number): void; min?: number; max?: number }): { onPointerDown(ev: React.PointerEvent<HTMLElement>): void } {
  return {
    onPointerDown(ev) {
      if (ev.button !== 0 || o.value === null || !Number.isFinite(o.value)) return;
      ev.preventDefault();
      let value = o.value, carry = 0, last = ev.clientX;
      const onMove = (e: PointerEvent) => {
        carry += e.clientX - last; last = e.clientX;
        const n = Math.trunc(carry / 4); if (!n) return;
        carry -= n * 4;
        const s = o.step * (e.shiftKey ? 0.1 : e.ctrlKey || e.metaKey ? 10 : 1);
        value = Math.min(o.max ?? Infinity, Math.max(o.min ?? -Infinity, Number((value + n * s).toFixed(9))));
        o.set(value);
      };
      const up = () => { window.removeEventListener("pointermove", onMove); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", up); document.body.style.cursor = ""; };
      document.body.style.cursor = "ew-resize";
      window.addEventListener("pointermove", onMove); window.addEventListener("pointerup", up); window.addEventListener("pointercancel", up);
    },
  };
}
