// marking-ring.tsx — the marking menu's ring for any editor (the part studio's MarkingMenu.tsx, the assembly's
// context menu), with no part studio in it.
import { cx } from "../../../shared/util";
import type { Entry } from "./commands";
import { CadIcon } from "./CadIcon";
import { ACCEPT, CANCEL, DEAD, DIRECTIONS, FINISH, NEXT_FIELD, RADIUS, REPEAT, wedgeAt, wedgePlace } from "./marking";

/** How far from the middle a click still counts as a click in a direction: out to the inner ends of the rows. */
const HIT = RADIUS - 8;

/**
 * The ring itself, flat in the menus' vocabulary: a 1px hairline circle round the pointer, eight rows at fixed
 * directions (each a small menu row: CadIcon, label, key), the one the hand is moving towards filled with the
 * accent as the row under the pointer in a menu, a 1px accent line from the middle towards it.  At most eight,
 * and each always in the same direction (R8): a tool is a direction of the hand.
 */
export function MarkingRing({ at, entries, hot, run }: { at: { cx: number; cy: number }; entries: readonly (Entry | null)[]; hot: number; run(e: Entry | null): void }) {
  return (
    <div className="cad-marking fixed z-[56] w-0 h-0" style={{ left: at.cx, top: at.cy }} role="menu" aria-label="Marking menu" data-marking data-hot={hot >= 0 ? DIRECTIONS[hot] : undefined} onContextMenu={(ev) => ev.preventDefault()}>
      {/* a click in a direction is a click on that direction's tool, anywhere out to the rows: the drawn ring is
          only the dead middle, where a click chooses nothing */}
      <div className="absolute rounded-full" style={{ left: -HIT, top: -HIT, width: HIT * 2, height: HIT * 2 }} data-marking-hit
        onPointerDown={(ev) => { if (ev.button !== 0) return; const i = wedgeAt(ev.clientX - at.cx, ev.clientY - at.cy); if (i >= 0 && entries[i] && !entries[i]!.why) { ev.stopPropagation(); run(entries[i]); } }} />
      <div className="absolute rounded-full border border-line-2 bg-panel shadow-panel pointer-events-none" style={{ left: -DEAD, top: -DEAD, width: DEAD * 2, height: DEAD * 2 }} data-marking-ring>
        {hot >= 0 && entries[hot] ? <span className="absolute left-1/2 top-1/2 w-px -ml-px origin-top bg-accent" style={{ height: DEAD + 10, transform: `rotate(${hot * 45 + 180}deg)` }} aria-hidden="true" /> : null}
        <span className="absolute left-1/2 top-1/2 w-1 h-1 -ml-0.5 -mt-0.5 bg-ink-2" aria-hidden="true" />
      </div>
      {entries.map((e, i) => {
        if (!e) return null;
        const p = wedgePlace(i);
        // a row hangs from the side of it that faces the middle
        const anchor = p.x > 8 ? "translate(0,-50%)" : p.x < -8 ? "translate(-100%,-50%)" : "translate(-50%,-50%)";
        const on = hot === i && !e.why;
        return (
          <button key={DIRECTIONS[i]} type="button" role="menuitem" aria-disabled={e.why ? true : undefined} title={e.why || e.hint} data-marking-item={DIRECTIONS[i]} data-marking-id={e.id} data-marking-title={e.title}
            className={cx("appearance-none m-0 [font-family:inherit] absolute flex items-center gap-2 h-7 pl-1.5 pr-2 whitespace-nowrap rounded-sm border text-sm shadow-panel cursor-pointer", on ? "border-accent bg-accent text-on-accent" : e.why ? "border-line bg-panel text-ink-3 cursor-default" : "border-line bg-panel text-ink hover:bg-sel-soft")}
            style={{ left: p.x, top: p.y, transform: anchor }} onPointerDown={(ev) => ev.stopPropagation()} onClick={() => run(e)}>
            <span className={cx("flex", e.why && "opacity-40")}><CadIcon id={e.id.startsWith("@") ? MARK_ICONS[e.id] : e.id} size={16} fallback={e.icon} /></span><span>{e.title}</span>{e.shortcut ? <kbd className={cx("ml-2 text-xs font-mono", on ? "text-on-accent" : "text-ink-3")}>{e.shortcut}</kbd> : null}
          </button>
        );
      })}
    </div>
  );
}

/** The icons of what is not a command. */
const MARK_ICONS: { [id: string]: string } = { [ACCEPT]: "ui:accept", [CANCEL]: "ui:cancel", [FINISH]: "ui:accept", [NEXT_FIELD]: "ui:next", [REPEAT]: "ui:again" };

