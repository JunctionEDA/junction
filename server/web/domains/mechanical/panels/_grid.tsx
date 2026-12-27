// _grid.tsx — the pieces the CAD panes' bodies are made of, drawn as KiCad's Properties pane draws its
// wxPropertyGrid (shared/components/panes/Properties.tsx): category rows on the bench with the drawn expander,
// 21px rows of a label and a value split by a hairline, values in mono; a row of small buttons at the foot; and
// an empty pane as one muted line with its action.  No cards inside panes.  (Not a panel: the leading underscore
// keeps it out of the generated registry.)
import { useState, type ReactNode } from "react";
import { TreeExpander } from "../../../shared/components/Icon";
import { cx } from "../../../shared/util";

import { Glyph } from "../ui/Glyph";

/** An empty pane: one muted line, with its action. */
export function EmptyLine({ children, attrs }: { children: ReactNode; attrs?: { [k: string]: string | number | boolean | undefined } }) {
  return <p className="note m-0 px-2 py-1 text-xs" {...attrs}>{children}</p>;
}
/** A row's icon: a stroke glyph (`fallback`); `id` names the command it stands for. */
export function RowIcon({ id, fallback, dim }: { id: string | null | undefined; fallback?: string; dim?: boolean }) {
  return <span className={cx("flex-none inline-flex", dim && "opacity-50")} data-icon={id || undefined}>{fallback ? <Glyph svg={fallback} size={16} /> : null}</span>;
}

type Attrs = { [k: string]: string | number | boolean | undefined };

/** A pane body: paper, 12px, scrolls with the pane. */
export function PaneBody({ children, className, attrs }: { children: ReactNode; className?: string; attrs?: Attrs }) {
  return <div className={cx("cad-pane-body flex flex-col min-w-0 bg-paper text-sm text-ink", className)} {...attrs}>{children}</div>;
}

const openKey = (id: string) => `junction.cad.grid.${id}`;
/** A category of the grid: a bench row with its expander and title (and what it counts, or buttons, at its right). */
export function PropGroup({ id, title, right, children, defaultOpen = true, attrs }: { id?: string; title: ReactNode; right?: ReactNode; children?: ReactNode; defaultOpen?: boolean; attrs?: Attrs }) {
  const [open, setOpenState] = useState(() => { if (!id) return defaultOpen; try { const v = localStorage.getItem(openKey(id)); return v === null ? defaultOpen : v === "1"; } catch (e) { return defaultOpen; } });
  const setOpen = (v: boolean) => { setOpenState(v); if (id) { try { localStorage.setItem(openKey(id), v ? "1" : "0"); } catch (e) { /* private mode */ } } };
  return (
    <div data-prop-group={id} {...attrs}>
      <div className="flex items-center gap-1 h-[20px] pl-1 pr-1 bg-bench border-b border-line font-semibold cursor-default select-none" onClick={() => setOpen(!open)} aria-expanded={open}>
        <TreeExpander open={open} /><span className="flex-1 min-w-0 truncate">{title}</span>
        {right ? <span className="flex-none flex items-center gap-1 font-normal" onClick={(ev) => ev.stopPropagation()}>{right}</span> : null}
      </div>
      {open ? children : null}
    </div>
  );
}

/** One row of the grid: the label (left column) and the value (right), the value in mono unless `sans`. */
export function PropRow({ label, children, title, sans, dim, minor, onClick, attrs, labelAttrs }: { label: ReactNode; children?: ReactNode; title?: string; sans?: boolean; dim?: boolean; minor?: boolean; onClick?(): void; attrs?: Attrs; labelAttrs?: Attrs }) {
  return (
    <div className={cx("grid grid-cols-[minmax(0,42%)_minmax(0,1fr)] min-h-[21px] border-b border-line-soft", onClick && "cursor-copy hover:bg-sel-soft")} title={title} onClick={onClick} {...attrs}>
      <span className={cx("pr-1 leading-[20px] truncate border-r border-line-soft", minor ? "pl-[30px] text-ink-2" : "pl-[18px]", dim && "text-ink-3")} {...labelAttrs}>{label}</span>
      <span className={cx("flex items-center gap-1 min-w-0 px-1 leading-[20px]", !sans && "mono", dim && "text-ink-3")}>{children}</span>
    </div>
  );
}

/** A sub-heading row across both columns ("Centre of mass" above its X, Y, Z). */
export function PropCaption({ children }: { children: ReactNode }) {
  return <div className="h-[21px] pl-[18px] pr-1 leading-[20px] truncate border-b border-line-soft text-ink-2">{children}</div>;
}

/** The buttons at the foot of a pane (or of a group): small, on the left, wrapping when the pane is narrow. */
export function PaneActions({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx("flex flex-wrap items-center gap-1 px-1.5 py-1", className)}>{children}</div>;
}

/** A dot of state (ok, warn, err, off) before a word: never the colour alone. */
export function StateDot({ tone }: { tone: "ok" | "warn" | "err" | "off" }) {
  return <span className={cx("inline-block flex-none w-2 h-2 rounded-full", tone === "ok" ? "bg-wire" : tone === "warn" ? "bg-warn" : tone === "err" ? "bg-err" : "bg-line-2")} aria-hidden="true" />;
}

/** A value cell's editor: a borderless input that takes the whole cell, as the property grid's are. */
export const CELL_INPUT = "w-full h-[20px] min-w-0 m-0 px-1 py-0 border-0 outline-none bg-transparent text-ink text-sm mono focus:bg-panel focus:shadow-[inset_0_0_0_1px_var(--color-blue)] disabled:text-ink-3";
