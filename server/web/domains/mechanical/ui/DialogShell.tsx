// DialogShell.tsx — the frame of every editing form in the Properties pane (a feature's, the open sketch's), and
// of the forms that still sit over a viewport (the assembly's mate): the form fills the pane's width.
//
//   head   the command's icon, the name (an input when it can be renamed) and the type under it, then any
//          buttons of the form's own (Final), and a chevron that folds the body away to the head
//   top    what must be seen first (the error of a failed feature), above the fields, not scrolled away
//   body   the fields, in KiCad's two-column label | value grid (PaneGrid, PaneBox), scrolling
//   foot   Cancel at the left edge, the one primary (Accept) at the right edge: far apart, so a slip of the
//          pointer never takes one for the other
//
// Enter accepts and Esc cancels (onKeyDown, then the part studio's own keys when the keyboard is elsewhere);
// Tab goes through the fields top to bottom.
import { useState, type ReactNode } from "react";
import { cx } from "../../../shared/util";
import { CadIcon } from "./CadIcon";
import { scrubber } from "./fields";
import { tipHandlers } from "./Tip";

export interface ShellProps {
  className: string;
  /** remember, for the next form of this kind, that this one was folded to its head */
  keepFold?: boolean;
  /** the command id of the icon (CadIcon: "f:extrude", "m:revolute"), and the stroke glyph to fall back on */
  iconId?: string;
  icon?: string;
  name: string;
  /** what it is ("Extrude", "Revolute mate"), under the name */
  type?: string;
  /** given: the name is an input */
  onName?(name: string): void;
  onAccept(): void;
  onCancel(): void;
  acceptTip: { title: string; shortcut?: string; hint?: string; /** why Accept cannot be pressed yet */ why?: string | null };
  cancelTip: { title: string; shortcut?: string; hint?: string };
  /** the words on the buttons: "Accept" and "Cancel" when not given */
  acceptLabel?: string;
  /** no Accept in the foot: the view's one primary is elsewhere (a sketch's Finish sketch is on the top bar) */
  noAccept?: boolean;
  cancelLabel?: string;
  /** buttons in the head, before the fold chevron (a preview toggle) */
  extra?: ReactNode;
  /** above the scrolling body: an error that must be seen */
  top?: ReactNode;
  /** in the foot between Cancel and Accept: a count, a note */
  footNote?: ReactNode;
  /** attributes for the form (data-feature, …) and for Accept and Cancel, so tests and styles can tell forms apart */
  attrs?: { [key: string]: string | undefined };
  acceptAttrs?: { [key: string]: string | boolean | undefined };
  cancelAttrs?: { [key: string]: string | boolean | undefined };
  onKeyDown?(ev: React.KeyboardEvent): void;
  /** false: Esc is left to the editor's own keys (a sketch puts its tool down first) */
  escCancels?: boolean;
  /** the form sits over a viewport (the assembly), not in a pane: it gets a border and a shadow of its own */
  floating?: boolean;
  children: ReactNode;
}

const folded: { [kind: string]: boolean } = {};

/** Enter in this element accepts the form; in the others (a button, a list, a text area) it is the element's own. */
function entersAccept(t: HTMLElement): boolean {
  if (t.closest("textarea, select, k-select, [role=combobox], [role=listbox], .kcombo")) return false;
  if (t instanceof HTMLButtonElement || t.closest("button, a, summary")) return false;
  if (t instanceof HTMLInputElement) return true;
  return !!t.closest("[data-pick-field], [data-pane-body], [data-dialog-title]");
}

export function DialogShell(p: ShellProps) {
  const [shut, setShut] = useState(!!p.keepFold && !!folded[p.className]);
  const fold = (v: boolean) => { setShut(v); if (p.keepFold) folded[p.className] = v; };
  const why = p.acceptTip.why;
  return (
    <form className={cx(p.className, "cad-pane-form flex flex-col min-h-0 text-sm text-ink bg-paper", p.floating ? "absolute left-2 top-2 z-[4] w-[320px] max-h-[calc(100%-16px)] rounded-md border border-line-2 shadow-panel overflow-hidden" : "w-full h-full")}
      {...p.attrs} data-pane-form data-folded={shut || undefined}
      onSubmit={(ev) => { ev.preventDefault(); if (!why) p.onAccept(); }}
      onKeyDown={(ev) => {
        p.onKeyDown?.(ev);
        if (ev.defaultPrevented || ev.isPropagationStopped()) return;
        if (ev.key === "Enter" && !ev.shiftKey && !ev.nativeEvent.isComposing && entersAccept(ev.target as HTMLElement)) {
          ev.preventDefault(); ev.stopPropagation(); if (!why) p.onAccept();
        } else if (ev.key === "Escape" && p.escCancels !== false) { ev.preventDefault(); ev.stopPropagation(); p.onCancel(); }
      }}>
      <header className="flex flex-none items-center gap-2 min-h-11 pl-2 pr-1 py-1 border-b border-line bg-bench" data-dialog-title>
        <span className="flex-none text-ink" data-pane-icon={p.iconId || undefined}><CadIcon id={p.iconId} fallback={p.icon} size={24} /></span>
        <span className="flex flex-col flex-1 min-w-0">
          {p.onName
            ? <input className="w-full min-w-0 h-5 px-1 -mx-1 bg-transparent border border-transparent rounded-sm outline-none font-semibold text-base text-ink cursor-text hover:border-line-2 focus:border-blue focus:bg-panel" value={p.name} aria-label="Name" data-pane-name onChange={(ev) => p.onName!(ev.target.value)} />
            : <span className="truncate font-semibold text-base text-ink leading-5" data-pane-name>{p.name}</span>}
          {p.type ? <span className="truncate text-xs text-ink-3 leading-4" data-pane-type>{p.type}</span> : null}
        </span>
        {p.extra}
        <button type="button" className="btn sm ghost flex-none p-0 w-6 h-6 min-h-0 justify-center text-ink-2" aria-expanded={!shut} aria-label={shut ? "Show the fields" : "Fold the fields away"} data-dialog-fold
          {...tipHandlers({ title: shut ? "Show the fields" : "Fold the fields away" })} onClick={() => fold(!shut)}>
          <span className={cx("ktw", shut && "shut")} aria-hidden="true" />
        </button>
      </header>
      {p.top && !shut ? <div className="flex-none flex flex-col gap-1.5 px-2 pt-2" data-pane-top>{p.top}</div> : null}
      <div className={cx("flex flex-col gap-2 px-2 py-2 overflow-y-auto min-h-0", p.floating ? "flex-[0_1_auto]" : "flex-1", shut && "hidden")} data-pane-body>{p.children}</div>
      <footer className={cx("flex flex-none items-center gap-2 px-2 py-1.5 border-t border-line bg-bench", shut && "hidden")} data-pane-foot>
        <button type="button" className="btn sm" {...p.cancelAttrs} {...tipHandlers(p.cancelTip)} onClick={p.onCancel}>{p.cancelLabel || "Cancel"}</button>
        <span className="flex-1 min-w-0 truncate text-xs text-ink-3 text-center">{p.footNote}</span>
        {p.noAccept ? null : <button type="submit" className={cx("btn sm primary", why && "opacity-50")} aria-disabled={why ? true : undefined} {...p.acceptAttrs} {...tipHandlers({ ...p.acceptTip, hint: why || p.acceptTip.hint })}>{p.acceptLabel || "Accept"}</button>}
      </footer>
    </form>
  );
}

// ---------------------------------------------------------------- KiCad's label | value grid, and its boxes

/** The two columns of a property grid: the label, and the control.  12px, labels in --ink-2. */
export const GRID_ROW = "grid grid-cols-[minmax(64px,34%)_minmax(0,1fr)] items-start gap-x-2 min-h-6";
export const GRID_LABEL = "text-ink-2 truncate leading-6 select-none";

/**
 * wxStaticBox: a titled frame round a group of fields, its title on the frame's top line.  `check` makes the
 * title a check box (a box of options that are there while it is on); `badge` sits at the title's right.
 */
export function PaneBox({ title, check, children, attrs, badge }: {
  title: string; check?: { on: boolean; set(on: boolean): void; key: string; hint?: string }; children?: ReactNode; attrs?: { [key: string]: string | undefined }; badge?: ReactNode;
}) {
  const empty = !children || (Array.isArray(children) && !children.length);
  return (
    <fieldset className={cx("m-0 min-w-0 rounded-sm border px-2", empty ? "border-transparent pb-0 pt-0" : "border-line pb-1.5", !empty && (title ? "pt-0.5" : "pt-1.5"))} {...attrs} data-box={attrs?.["data-box"] ?? (check ? check.key : title || "fields")}>
      {title ? (
        <legend className="flex items-center gap-1.5 px-1 -ml-1 text-sm text-ink-2 leading-5">
          {check ? (
            <label className="flex items-center gap-1.5 cursor-pointer text-ink" {...(check.hint ? tipHandlers({ title, hint: check.hint }) : {})}>
              <input type="checkbox" className="m-0" checked={check.on} data-param={check.key} aria-label={title} onChange={(ev) => check.set(ev.target.checked)} />
              <span>{title}</span>
            </label>
          ) : <span>{title}</span>}
          {badge}
        </legend>
      ) : null}
      {empty ? null : <div className="flex flex-col gap-1">{children}</div>}
    </fieldset>
  );
}

/**
 * Pointer handlers that scrub a number by dragging a label: a step per few pixels, Shift a tenth of a step,
 * Ctrl ten (ui/fields.ts scrubber).  `set` gets each new value, kept between `min` and `max`.
 */
export function scrubHandlers(o: { value: number | null; step: number; set(v: number): void; min?: number; max?: number }): { onPointerDown(ev: React.PointerEvent<HTMLElement>): void } {
  return {
    onPointerDown(ev) {
      if (ev.button !== 0 || o.value === null || !Number.isFinite(o.value)) return;
      ev.preventDefault();
      const move = scrubber(o.value, o.step);
      let last = ev.clientX;
      const onMove = (e: PointerEvent) => {
        const v = Math.min(o.max ?? Infinity, Math.max(o.min ?? -Infinity, move(e.clientX - last, e)));
        last = e.clientX; o.set(v);
      };
      const up = () => { window.removeEventListener("pointermove", onMove); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", up); document.body.style.cursor = ""; };
      document.body.style.cursor = "ew-resize";
      window.addEventListener("pointermove", onMove); window.addEventListener("pointerup", up); window.addEventListener("pointercancel", up);
    },
  };
}
