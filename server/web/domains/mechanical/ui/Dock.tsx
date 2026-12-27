// Dock.tsx — the part studio's and the assembly's docked panes, in wxAUI's style as the board editor draws them
// (shared/components/Dock.tsx, whose classes these copy): a caption with the paper-to-bench gradient, the title,
// a count, × to close; sashes between panes and at the dock's inner edge to resize; the sizes remembered in this
// browser; panes that share a spot are the tabs of one group.  A closed pane comes back from View > Panels.
//
// Every pane stays mounted while it is closed or behind another tab (some keep a part of the editor alive:
// collaboration, the sketch palette); it is only hidden.
//
// Hooks: aside.cad-dock[data-side]; a pane's element [data-panel=<id>] with [data-open] while it shows; a group's
// tabs [data-ptab=<id>]; × [data-pane-close=<id>]; the count [data-panel-count] (in the caption, or in the tab when the pane shares a spot); sashes [data-dock-sash], [data-sash].
import { useSyncExternalStore, type PointerEvent as RPointerEvent, type ReactNode } from "react";
import { cx } from "../../../shared/util";

// ---------------------------------------------------------------- remembered sizes
interface Layout { left?: number; right?: number; bottom?: number; panes: { [id: string]: number } }
const layouts: { [key: string]: Layout } = {};
const subs = new Set<() => void>();
const storeKey = (k: string) => "junction.cad.dock." + k;
function layoutOf(k: string): Layout {
  if (!layouts[k]) {
    let saved: Partial<Layout> = {};
    try { saved = JSON.parse(localStorage.getItem(storeKey(k)) || "{}") as Partial<Layout>; } catch { /* no storage */ }
    layouts[k] = { left: saved.left, right: saved.right, bottom: saved.bottom, panes: { ...(saved.panes || {}) } };
  }
  return layouts[k];
}
function setLayout(k: string, patch: Partial<Layout>, save: boolean): void {
  layouts[k] = { ...layoutOf(k), ...patch };
  if (save) { try { localStorage.setItem(storeKey(k), JSON.stringify(layouts[k])); } catch { /* no storage */ } }
  for (const fn of Array.from(subs)) fn();
}
const useLayout = (k: string): Layout => useSyncExternalStore((fn) => { subs.add(fn); return () => { subs.delete(fn); }; }, () => layoutOf(k));

function dragSash(ev: RPointerEvent, move: (dx: number, dy: number) => void, done: () => void): void {
  if (ev.button !== 0) return;
  ev.preventDefault();
  const x0 = ev.clientX, y0 = ev.clientY, el = ev.currentTarget as HTMLElement;
  try { el.setPointerCapture(ev.pointerId); } catch { /* not capturable */ }
  const onMove = (m: PointerEvent) => move(m.clientX - x0, m.clientY - y0);
  const onUp = () => { el.removeEventListener("pointermove", onMove); el.removeEventListener("pointerup", onUp); el.removeEventListener("pointercancel", onUp); done(); };
  el.addEventListener("pointermove", onMove); el.addEventListener("pointerup", onUp); el.addEventListener("pointercancel", onUp);
}
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

// ---------------------------------------------------------------- the look (shared/components/Dock.tsx)
export const CAPTION = "kcap flex flex-none items-center h-5.5 px-1.5 text-sm font-semibold text-ink bg-[linear-gradient(var(--color-paper),var(--color-bench))] border-b border-line select-none";
const CLOSE = "kx ml-auto w-4 h-4 p-0 m-0 inline-flex items-center justify-center border-0 rounded-xs bg-transparent text-ink-2 hover:bg-err hover:text-on-accent";
const TAB = "ptab relative h-full min-w-0 inline-flex flex-[0_1_auto] items-center justify-center gap-1 px-2 m-0 bg-transparent border-0 border-b-2 border-b-transparent text-sm font-normal text-ink-2 [font-family:inherit] cursor-default hover:text-ink on:text-ink on:font-semibold on:border-b-blue on:bg-paper";
const MIN_PANE = 60;

function CloseMark() {
  return <svg viewBox="0 0 10 10" width="8" height="8" aria-hidden="true"><path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>;
}

// ---------------------------------------------------------------- what a dock holds
export interface PaneDef {
  id: string; title: string;
  /** a number after the title (how many features there are) */
  count?: number | null;
  /** shown: closed panes stay mounted and hidden */
  shown: boolean;
  body: ReactNode;
  /** × closes it (absent: no ×) */
  onClose?(): void;
  /** no caption: the body draws its own (a list with its own header) */
  bare?: boolean;
  /** how it shares the dock's height until a sash is dragged (2: twice its neighbours) */
  weight?: number;
  /** keeps the height of what it holds rather than a share of the dock */
  natural?: boolean;
}
export interface PaneGroup { group: string; panes: PaneDef[]; front: string | null; onFront(id: string): void; weight?: number }
export type DockSlot = PaneDef | PaneGroup;
const isGroup = (s: DockSlot): s is PaneGroup => "group" in s;
const slotId = (s: DockSlot) => (isGroup(s) ? "group:" + s.group : s.id);
const slotShown = (s: DockSlot) => (isGroup(s) ? s.panes.some((p) => p.shown) : s.shown);

function Caption({ pane }: { pane: PaneDef }) {
  return (
    <header className={CAPTION}>
      <span className="truncate">{pane.title}</span>
      {pane.count !== undefined && pane.count !== null ? <span className="ml-1.5 font-normal text-ink-3 mono text-xs" data-panel-count={pane.count}>{pane.count}</span> : null}
      {pane.onClose ? <button type="button" className={CLOSE} data-pane-close={pane.id} title={`Close ${pane.title}`} aria-label={`Close ${pane.title}`} onClick={pane.onClose}><CloseMark /></button> : null}
    </header>
  );
}

function PaneBody({ pane, shown }: { pane: PaneDef; shown: boolean }) {
  return <div className={cx("flex-1 min-h-0 overflow-y-auto overflow-x-hidden bg-paper text-sm", !shown && "hidden")}>{pane.body}</div>;
}

/** The sash above a slot: drags the boundary with the shown slot before it. */
function Sash({ k, id }: { k: string; id: string }) {
  const down = (ev: RPointerEvent) => {
    const me = (ev.currentTarget as HTMLElement).closest<HTMLElement>(".kpane"); const dock = me?.parentElement; if (!me || !dock) return;
    const vis = Array.from(dock.querySelectorAll<HTMLElement>(":scope > .kpane")).filter((p) => !p.hidden && !p.dataset.natural);
    const i = vis.indexOf(me); if (i < 1) return;
    const prev = vis[i - 1], prevId = prev.dataset.slot || "";
    const sizes: { [id: string]: number } = { ...layoutOf(k).panes };
    for (const p of vis) sizes[p.dataset.slot || ""] = p.getBoundingClientRect().height;
    const a0 = sizes[prevId], b0 = sizes[id], total = a0 + b0;
    dragSash(ev, (_dx, dy) => {
      const a = clamp(a0 + dy, Math.min(MIN_PANE, total / 2), Math.max(total - MIN_PANE, total / 2));
      setLayout(k, { panes: { ...sizes, [prevId]: a, [id]: total - a } }, false);
    }, () => setLayout(k, {}, true));
  };
  return <div className="ksash-h flex-none h-[4px] -mt-[2px] -mb-[2px] relative z-[2] cursor-row-resize hover:bg-line-2" data-sash={id} onPointerDown={down} />;
}

function Slot({ slot, k, first }: { slot: DockSlot; k: string; first: boolean }) {
  const saved = useLayout(k).panes[slotId(slot)];
  const shown = slotShown(slot);
  const natural = !isGroup(slot) && slot.natural;
  const weight = (isGroup(slot) ? slot.weight : slot.weight) ?? 1;
  const style = natural ? undefined : { flex: saved ? `${Math.round(saved)} 1 0px` : `${weight * 100} 1 0px`, minHeight: MIN_PANE };
  const body = (() => {
    if (!isGroup(slot)) {
      return (
        <div className="flex flex-col flex-1 min-h-0" data-panel={slot.id} data-open={slot.shown || undefined}>
          {slot.bare ? null : <Caption pane={slot} />}
          {slot.bare ? <div className="flex flex-col flex-1 min-h-0">{slot.body}</div> : <PaneBody pane={slot} shown={slot.shown} />}
        </div>
      );
    }
    const on = slot.panes.filter((p) => p.shown);
    const front = on.find((p) => p.id === slot.front) || on[0] || null;
    const tabs = on.length > 1;
    return (
      <>
        {tabs ? (
          <header className={cx(CAPTION, "px-0 h-6.5 bg-bench bg-none gap-0 overflow-hidden")} role="tablist" data-tabs={slot.group}>
            <span className="flex flex-1 min-w-0 h-full overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {on.map((p) => (
                <button type="button" key={p.id} role="tab" className={cx(TAB, p === front && "on")} data-ptab={p.id} aria-selected={p === front} onClick={() => slot.onFront(p.id)}>
                  <span className="truncate">{p.title}</span>{p.count !== undefined && p.count !== null ? <span className="text-ink-3 font-normal mono text-xs" data-panel-count={p.count}>{p.count}</span> : null}
                </button>
              ))}
            </span>
            {front && front.onClose ? <button type="button" className={cx(CLOSE, "ml-0 mx-1.5 flex-none")} data-pane-close={front.id} title={`Close ${front.title}`} aria-label={`Close ${front.title}`} onClick={front.onClose}><CloseMark /></button> : null}
          </header>
        ) : front ? <Caption pane={front} /> : null}
        {slot.panes.map((p) => (
          <div key={p.id} className={cx("flex flex-col flex-1 min-h-0", p !== front && "hidden")} data-panel={p.id} data-open={p === front || undefined}>
            <PaneBody pane={p} shown={p === front} />
          </div>
        ))}
      </>
    );
  })();
  return (
    <section className={cx("kpane flex flex-col [&[hidden]]:hidden min-h-0 min-w-0 overflow-hidden border-b border-line last:border-b-0", natural && "flex-[0_1_auto]")} style={style} hidden={!shown} data-slot={slotId(slot)} data-natural={natural || undefined}>
      {first || natural ? null : <Sash k={k} id={slotId(slot)} />}
      {body}
    </section>
  );
}

/** A side or bottom dock.  `k` names the editor whose sizes these are ("part", "assembly"). */
export function CadDock({ side, k, slots, width = 260, className }: { side: "left" | "right" | "bottom"; k: string; slots: DockSlot[]; width?: number; className?: string }) {
  const layout = useLayout(k);
  const any = slots.some(slotShown);
  const firstShown = slots.find(slotShown);
  if (side === "bottom") {
    const h = layout.bottom || 220;
    const down = (ev: RPointerEvent) => {
      const h0 = (ev.currentTarget as HTMLElement).parentElement!.getBoundingClientRect().height;
      dragSash(ev, (_dx, dy) => setLayout(k, { bottom: clamp(h0 - dy, 90, Math.max(120, window.innerHeight - 300)) }, false), () => setLayout(k, {}, true));
    };
    return (
      <aside className={cx("cad-dock kdock relative flex flex-col [&[hidden]]:hidden flex-none min-w-0 overflow-hidden bg-bench border-t border-line", className)} style={{ height: h }} hidden={!any} data-side="bottom">
        <div className="ksash absolute left-0 right-0 top-0 h-[4px] z-[3] cursor-row-resize hover:bg-line-2" data-dock-sash="bottom" onPointerDown={down} />
        {slots.map((s) => <Slot key={slotId(s)} slot={s} k={k} first={s === firstShown} />)}
      </aside>
    );
  }
  const w = (side === "left" ? layout.left : layout.right) || width;
  const down = (ev: RPointerEvent) => {
    const w0 = (ev.currentTarget as HTMLElement).parentElement!.getBoundingClientRect().width;
    dragSash(ev, (dx) => setLayout(k, { [side]: clamp(w0 + (side === "left" ? dx : -dx), 180, Math.max(240, window.innerWidth * 0.45)) }, false), () => setLayout(k, {}, true));
  };
  return (
    <aside className={cx("cad-dock kdock relative flex flex-col [&[hidden]]:hidden flex-none min-h-0 overflow-hidden bg-bench border-line", side === "left" ? "border-r" : "border-l", className)}
      style={{ width: `min(${Math.round(w)}px, 22vw)` }} hidden={!any} data-side={side}>
      <div className={cx("ksash absolute top-0 bottom-0 w-[4px] z-[3] cursor-col-resize hover:bg-line-2", side === "left" ? "right-0" : "left-0")} data-dock-sash={side} onPointerDown={down} />
      {slots.map((s) => <Slot key={slotId(s)} slot={s} k={k} first={s === firstShown} />)}
    </aside>
  );
}
