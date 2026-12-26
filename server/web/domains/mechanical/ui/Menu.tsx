// Menu.tsx — a menu panel drawn exactly as the board editor's (shared/components/ContextMenu.tsx, KiCad's menus):
// the panel (--panel, 1px line, 6px radius, 4px inset, shadow), rows with KiCad's icon column (a CadIcon or a
// check mark), the label and the key at the right, the row under the pointer filled with the accent, greyed rows
// that say why, rules between groups and small mono captions.  The CAD's right-click menu, the view cube's menu
// and the assembly's menus are this panel.  It owns the keyboard while it is open: ↑ ↓ choose, Enter runs, Esc
// closes.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { cx } from "../../../shared/util";
import { menuScroller, menuSize, placeMenu } from "../../../shared/menufit";
import { CadIcon, hasCadIcon } from "./CadIcon";

export interface MenuItem {
  label: string;
  /** the key that runs it, as shown ("E", "Shift+1") */
  key?: string;
  /** why it cannot run now (greyed, the reason in its tooltip) */
  why?: string | null;
  /** a command id whose CadIcon stands in the icon column */
  icon?: string | null;
  /** a check box row: ticked or not */
  checked?: boolean;
  /** the value of the panel's item attribute (default: the label) */
  attr?: string;
  run(): void;
}
/** A row: an item, a rule (null), or a caption. */
export type MenuRow = MenuItem | null | { head: string };
const isItem = (r: MenuRow): r is MenuItem => !!r && !("head" in r);

export const MENU_PANEL = "min-w-[210px] overflow-y-auto bg-panel border border-line rounded-md p-1 shadow-panel text-ink text-sm select-none";
export const MENU_ROW = "group/row relative flex items-center gap-2 w-full text-left border-0 py-1 pl-1.5 pr-2 rounded-xs whitespace-nowrap appearance-none m-0 [font-family:inherit] [font-size:inherit]";
export const MENU_KBD = "ml-6 text-xs font-mono font-normal leading-[normal]";

/** Rules only between items: none first, last or twice. */
export function tidyRows(rows: readonly MenuRow[]): MenuRow[] {
  const out: MenuRow[] = [];
  for (const r of rows) {
    if (r === null) { if (out.length && out[out.length - 1] !== null) out.push(null); }
    else out.push(r);
  }
  while (out.length && out[out.length - 1] === null) out.pop();
  return out;
}

const CHECK = <svg viewBox="0 0 16 16" width="16" height="16"><path d="M3 8.5l3.2 3L13 4.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>;

export function MenuPanel({ rows, at, className, style, itemAttr = "data-menu-item", onClose, onRun, label, attrs }: {
  rows: readonly MenuRow[];
  /** a context menu: its corner at the pointer, kept inside the window (flipped as a native menu is) */
  at?: { x: number; y: number };
  className?: string; style?: CSSProperties;
  /** the attribute each item carries, for the browser scripts */
  itemAttr?: string;
  onClose(): void;
  /** after an item ran */
  onRun?(): void;
  label?: string;
  attrs?: { [key: string]: string | undefined };
}) {
  const ref = useRef<HTMLDivElement>(null);
  const shown = tidyRows(rows);
  const [active, setActive] = useState(-1);
  const [placed, setPlaced] = useState<CSSProperties | null>(null);
  const lead = shown.some((r) => isItem(r) && (r.checked !== undefined || hasCadIcon(r.icon)));
  useLayoutEffect(() => {
    const el = ref.current; if (!el || !at) return;
    setPlaced(placeMenu(menuSize(el), { at }));
    menuScroller(el);
  }, [at?.x, at?.y, shown.length]);   // eslint-disable-line react-hooks/exhaustive-deps
  const run = (r: MenuItem) => { if (r.why) return; onClose(); r.run(); onRun?.(); };
  useEffect(() => {
    const usable = shown.map((r, i) => (isItem(r) && !r.why ? i : -1)).filter((i) => i >= 0);
    const key = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); onClose(); return; }
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault(); ev.stopPropagation();
        if (!usable.length) return;
        const at = usable.indexOf(active), next = ev.key === "ArrowDown" ? (at < 0 ? 0 : (at + 1) % usable.length) : (at <= 0 ? usable.length - 1 : at - 1);
        setActive(usable[next]);
      } else if (ev.key === "Enter" && active >= 0) {
        const r = shown[active]; if (isItem(r)) { ev.preventDefault(); ev.stopPropagation(); run(r); }
      }
    };
    document.addEventListener("keydown", key, true);
    return () => document.removeEventListener("keydown", key, true);
  });
  return (
    <div ref={ref} className={cx(MENU_PANEL, at && "fixed", className)} role="menu" aria-label={label} style={at ? { left: at.x, top: at.y, ...(placed || { visibility: "hidden" }), ...style } : style}
      onPointerDown={(ev) => ev.stopPropagation()} onContextMenu={(ev) => ev.preventDefault()} onPointerLeave={() => setActive(-1)} {...attrs}>
      {shown.map((r, i) => {
        if (r === null) return <div key={"s" + i} className="sep h-px bg-line my-1 mx-0.5" role="separator" />;
        if (!isItem(r)) return <div key={"h" + r.head} className="px-1.5 pt-1.5 pb-0.5 text-2xs font-mono uppercase tracking-wider text-ink-3">{r.head}</div>;
        const on = i === active, dim = !!r.why;
        const attr = { [itemAttr]: r.attr || r.label };
        return (
          <button key={(r.attr || r.label) + i} type="button" role={r.checked !== undefined ? "menuitemcheckbox" : "menuitem"} aria-checked={r.checked !== undefined ? r.checked : undefined} aria-disabled={dim || undefined}
            className={cx(MENU_ROW, on ? (dim ? "bg-sel-soft text-ink" : "bg-accent text-on-accent") : "bg-transparent text-ink", dim ? "opacity-50 cursor-default" : "cursor-pointer")}
            title={r.why ? `${r.label}: ${r.why}` : undefined} data-dim={dim ? "1" : undefined} {...attr}
            onPointerEnter={() => setActive(i)} onClick={(ev) => { ev.stopPropagation(); run(r); }}>
            {lead ? (
              <span className="flex-none w-4 h-4 inline-flex items-center justify-center" aria-hidden="true">
                {r.checked !== undefined ? (r.checked ? CHECK : null) : hasCadIcon(r.icon) ? <CadIcon id={r.icon} size={16} /> : null}
              </span>
            ) : null}
            <span className="flex-1">{r.label}</span>
            {r.key ? <kbd className={cx(MENU_KBD, on && !dim ? "text-on-accent" : "text-ink-3")}>{r.key}</kbd> : null}
          </button>
        );
      })}
    </div>
  );
}
