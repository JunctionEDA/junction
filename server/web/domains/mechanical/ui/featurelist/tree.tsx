// tree.tsx — the rows of the CAD trees (feature list, parts list, the assembly's instances and mates) drawn as the
// board editor's trees are: KiCad's wxTreeCtrl (shared/components/panes/Hierarchy.tsx): 22px rows of 12px text,
// the drawn expander (TreeExpander), a 16px icon in KiCad's icon language (CadIcon), the name, then what the row
// says about itself in muted mono (a key parameter, a count, a material), and the row's marks at its right.
// Selected rows take --sel, the row under the pointer --sel-soft.  Nothing here knows a part studio.
import type { ReactNode } from "react";
import { TreeExpander } from "../../../../shared/components/Icon";
import { cx } from "../../../../shared/util";
import { CadIcon } from "../CadIcon";
import { tipHandlers } from "../Tip";

/** The pixels each level of a tree is indented by (wxTreeCtrl's default indent, near enough). */
export const TREE_INDENT = 14;

/** A tree row's classes: 22px, 12px text, the selection and hover fills.  `soft`: lit from elsewhere (the model). */
export function treeRow(o: { on?: boolean; soft?: boolean; dim?: boolean; className?: string } = {}): string {
  return cx("group relative flex items-center gap-1 h-[22px] pr-1 text-sm leading-none whitespace-nowrap cursor-default select-none outline-none",
    o.on ? "bg-sel" : o.soft ? "bg-sel-soft" : "hover:bg-sel-soft", o.dim && "text-ink-3", o.className);
}

/** A section heading inside a tree (Parts, Surfaces …; Default geometry): a row of its own with the expander. */
export function treeHeading(o: { className?: string } = {}): string {
  return cx("group relative flex items-center gap-1 h-[22px] pr-1 text-sm leading-none whitespace-nowrap cursor-default select-none hover:bg-sel-soft", o.className);
}

/** The expander of a row that has children, or the empty slot that keeps a leaf's icon in line. */
export function Twist({ open, onToggle, leaf, label, disabled, attrs }: { open?: boolean; onToggle?(): void; leaf?: boolean; label?: string; disabled?: boolean; attrs?: { [k: string]: string | boolean | undefined } }) {
  if (leaf) return <span className="inline-block flex-none w-3" aria-hidden="true" />;
  return (
    <button type="button" className="appearance-none bg-transparent border-0 m-0 p-0 flex-none grid place-items-center w-3 h-[22px] cursor-pointer disabled:cursor-default" aria-label={label} aria-expanded={!!open} disabled={disabled} {...attrs}
      onClick={(ev) => { ev.stopPropagation(); if (onToggle) onToggle(); }} onDoubleClick={(ev) => ev.stopPropagation()}>
      <TreeExpander open={!!open} />
    </button>
  );
}

/** The 16px icon of a row: a command id for CadIcon ("f:extrude", "ui:folder", "ui:part"), or a fallback glyph. */
export function RowIcon({ id, fallback, dim }: { id: string | null | undefined; fallback?: string; dim?: boolean }) {
  return <span className={cx("flex-none inline-flex", dim && "opacity-50")}><CadIcon id={id} size={16} fallback={fallback} /></span>;
}

/** What a row says about itself, after its name: muted mono, never wider than it needs. */
export function RowMeta({ children, title, attrs, tone }: { children: ReactNode; title?: string; attrs?: { [k: string]: string | number | boolean | undefined }; tone?: "err" | "warn" | "ok" }) {
  return <span className={cx("flex-none pl-1 mono text-xs", tone === "err" ? "text-err" : tone === "warn" ? "text-warn" : tone === "ok" ? "text-wire" : "text-ink-3")} title={title} {...attrs}>{children}</span>;
}

/** The eye at the right of a row: shown while the pointer is over the row, and always while the thing is hidden. */
export function RowEye({ shown, label, hint, onToggle, always, disabled }: { shown: boolean; label: string; hint?: string; onToggle(): void; always?: boolean; disabled?: boolean }) {
  return (
    <button type="button" className={cx("appearance-none bg-transparent border border-transparent m-0 p-0 flex-none grid place-items-center w-5 h-5 rounded-none cursor-pointer hover:border-accent hover:bg-tb-hover disabled:cursor-default disabled:opacity-40",
      shown ? cx(!always && "opacity-0 group-hover:opacity-100 focus-visible:opacity-100") : "")} aria-pressed={shown} aria-label={`${shown ? "Hide" : "Show"} ${label}`} data-eye={shown ? "shown" : "hidden"} disabled={disabled}
      {...tipHandlers({ title: shown ? "Hide" : "Show", hint: hint || "Only in your view: nobody else's changes." })} onClick={(ev) => { ev.stopPropagation(); onToggle(); }} onDoubleClick={(ev) => ev.stopPropagation()}>
      <CadIcon id={shown ? "ui:eye" : "ui:eye-off"} size={16} />
    </button>
  );
}

/** A small square icon button for a pane's own bar (KiCad's bitmap buttons): 22px, a 1px accent box on hover. */
export function PaneButton({ icon, label, onClick, disabled, on, attrs, tip, fallback }: { icon: string; label: string; onClick(ev: React.MouseEvent): void; disabled?: boolean; on?: boolean; attrs?: { [k: string]: string | number | boolean | undefined }; tip?: Parameters<typeof tipHandlers>[0]; fallback?: string }) {
  return (
    <button type="button" className={cx("appearance-none m-0 p-0 flex-none grid place-items-center w-[22px] h-[22px] border rounded-none text-ink-2 cursor-pointer disabled:cursor-default disabled:opacity-40",
      on ? "border-accent bg-tb-on-hover" : "border-transparent bg-transparent hover:border-accent hover:bg-tb-hover")} aria-label={label} aria-pressed={on === undefined ? undefined : on} disabled={disabled} {...attrs}
      {...tipHandlers(tip || { title: label })} onClick={onClick}>
      <CadIcon id={icon} size={16} fallback={fallback} />
    </button>
  );
}

/** A pane's one-line empty state: what is missing, and the action that fills it. */
export function EmptyLine({ children, attrs }: { children: ReactNode; attrs?: { [k: string]: string | number | boolean | undefined } }) {
  return <p className="m-0 px-2 py-1 text-sm leading-snug text-ink-3" {...attrs}>{children}</p>;
}
