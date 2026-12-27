// coach-overlay.tsx — what coach.ts shows on the page:
//
//   useCoachTip()    the tip for the status bar's message ("Tip: press E for Extrude"), or null
//   KeyOverlay       hold Alt (Option on a Mac) half a second: every visible toolbar button ([data-tool-id]) shows
//                    its key in a .kbd at its corner (ExposeHK, R11); any other key, a click or letting go hides them
//   SketchToolChip   in a sketch, the active tool's name (and key) in a small chip beside the pointer, below and to
//                    the right of it so it is never under the next click (DESIGN 3.7), and the viewport's 2px accent
//                    frame that says a sketch is open
import { useEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { coachTip, subscribeCoach, type CoachTip } from "./coach";
import { useStudio } from "./hooks";
import { shortcutOf } from "./keymap-store";
import type { PartStudio } from "./studio";

/** React: the coach's tip for the status bar, or null. */
export const useCoachTip = (): CoachTip | null => useSyncExternalStore(subscribeCoach, coachTip);

/** How long Alt must be held before the keys show (ms). */
export const EXPOSE_MS = 500;

interface Badge { x: number; y: number; key: string; id: string }

/**
 * The keys over the toolbar buttons while Alt is held.  `root` finds the editor's frame (only its buttons are
 * marked, and only while it is on screen); `keyOf` says a command's key.
 */
export function KeyOverlay({ root, keyOf }: { root(): Element | null; keyOf(id: string): string | undefined }) {
  const [badges, setBadges] = useState<Badge[] | null>(null);
  useEffect(() => {
    let timer = 0, on = false;
    const hide = () => { clearTimeout(timer); timer = 0; if (on) { on = false; setBadges(null); } };
    const show = () => {
      timer = 0;
      const r = root();
      if (!r || !(r as HTMLElement).isConnected || (r as HTMLElement).offsetParent === null) return;
      const out: Badge[] = [];
      for (const el of Array.from(r.querySelectorAll<HTMLElement>("[data-tool-id]"))) {
        const id = el.dataset.toolId || "";
        const key = keyOf(id) || el.getAttribute("aria-keyshortcuts") || "";
        if (!key) continue;
        const b = el.getBoundingClientRect();
        if (b.width < 4 || b.height < 4 || b.bottom < 0 || b.top > window.innerHeight || b.right < 0 || b.left > window.innerWidth) continue;
        if (out.some((o) => o.id === id && Math.abs(o.x - b.right) < 2 && Math.abs(o.y - b.bottom) < 2)) continue;
        out.push({ x: b.left + b.width / 2, y: b.bottom, key, id });
      }
      on = true; setBadges(out);
    };
    const down = (ev: KeyboardEvent) => {
      if (ev.key === "Alt" && !ev.repeat && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey) { clearTimeout(timer); timer = window.setTimeout(show, EXPOSE_MS); return; }
      if (ev.key !== "Alt") hide();
    };
    const up = (ev: KeyboardEvent) => {
      if (ev.key !== "Alt") return;
      // the overlay was the point of holding it: the browser must not take the Alt to its menu bar
      if (on) ev.preventDefault();
      hide();
    };
    document.addEventListener("keydown", down, true); document.addEventListener("keyup", up, true);
    window.addEventListener("blur", hide); document.addEventListener("pointerdown", hide, true);
    return () => { hide(); document.removeEventListener("keydown", down, true); document.removeEventListener("keyup", up, true); window.removeEventListener("blur", hide); document.removeEventListener("pointerdown", hide, true); };
  }, [root, keyOf]);
  if (!badges) return null;
  return createPortal(
    <div className="cad-key-overlay fixed inset-0 z-[90] pointer-events-none" data-key-overlay={badges.length} aria-hidden="true">
      {badges.map((b) => <span key={b.id + b.x + "," + b.y} className="kbd absolute -translate-x-1/2 min-w-0 px-1 text-xs leading-4 font-medium shadow-panel text-ink" style={{ left: Math.max(4 + b.key.length * 3.5, b.x), top: b.y - 14 }} data-key-badge={b.id} data-key={b.key}>{compactKey(b.key)}</span>)}
    </div>,
    document.body,
  );
}

/** A key as short as it reads at a toolbar button's foot: Shift is ⇧ ("⇧E"), as on the key itself. */
export const compactKey = (key: string): string => key.replace(/Shift\+/g, "⇧");

/** The part studio's key overlay. */
export function StudioKeyOverlay({ studio }: { studio: PartStudio }) {
  const [root] = useState(() => () => studio.viewport.canvas.closest(".cad-root") || studio.viewport.host.parentElement);
  return <KeyOverlay root={root} keyOf={studioKeyOf} />;
}
/** The keys the part studio's own commands have besides the ones a person can change. */
const FIXED: { [id: string]: string } = { "view:fit": "F", "view:zoom-selection": "Z", "view:normal": "N", "view:shortcuts": "?" };
const studioKeyOf = (id: string): string | undefined => shortcutOf(id) || FIXED[id];

/** Where the chip stands from the pointer: below and to the right, clear of the cursor's own arrow. */
const CHIP = { dx: 18, dy: 22 };

/** The active sketch tool beside the pointer, and the sketch's accent frame round the viewport. */
export function SketchToolChip({ studio }: { studio: PartStudio }) {
  const tool = useStudio(studio, (s) => (s.sketch ? s.sketch.tool : null));
  // `hud`: the bottom of the drawing tool's size readout (.cad-hud, sketch/draw.ts), which also stands below and to
  // the right of the pointer; the chip goes under it so the sizes being typed stay readable
  const [at, setAt] = useState<{ x: number; y: number; hud: number | null } | null>(null);
  const host = studio.viewport.host;
  useEffect(() => {
    if (!tool) { setAt(null); return; }
    // the canvas's own pointermove (the tool, which places its readout) runs before this one on the host
    const move = (ev: PointerEvent) => {
      const r = host.getBoundingClientRect();
      const hud = Array.from(host.querySelectorAll<HTMLElement>(".cad-hud")).find((e) => e.style.display !== "none" && e.offsetHeight > 0);
      setAt({ x: ev.clientX - r.left, y: ev.clientY - r.top, hud: hud ? hud.getBoundingClientRect().bottom - r.top : null });
    };
    const leave = () => setAt(null);
    host.addEventListener("pointermove", move); host.addEventListener("pointerleave", leave);
    return () => { host.removeEventListener("pointermove", move); host.removeEventListener("pointerleave", leave); };
  }, [tool, host]);
  if (!tool) return null;
  const def = tool !== "select" ? studio.tools().find((t) => t.id === tool) : undefined;
  const key = def ? shortcutOf(def.id) : undefined;
  const w = host.clientWidth, h = host.clientHeight;
  // flipped to the other side of the pointer near the viewport's right or bottom edge, never onto the pointer
  const flipX = !!at && at.x + CHIP.dx + 160 > w;
  // flipped left of the pointer it is clear of the readout, which stays on the right
  const below = at ? Math.max(at.y + CHIP.dy, !flipX && at.hud != null && at.hud > at.y ? at.hud + 3 : 0) : 0;
  const left = at ? (flipX ? at.x - CHIP.dx - 4 : at.x + CHIP.dx) : 0, top = at ? (below + 26 > h ? at.y - CHIP.dy - 12 : below) : 0;
  return createPortal(
    <>
      <div className="cad-sketch-frame absolute inset-0 pointer-events-none z-[1] border-2 border-accent" aria-hidden="true" data-sketch-frame />
      {def && at ? (
        <div className="cad-tool-chip absolute z-[3] pointer-events-none flex items-center gap-1.5 h-5 px-1.5 rounded-[3px] border border-line bg-panel text-xs text-ink-2 whitespace-nowrap shadow-panel"
          style={{ left, top, transform: flipX ? "translateX(-100%)" : undefined }} data-tool-chip={def.id} aria-hidden="true">
          <span>{def.title}</span>{key ? <span className="font-mono text-ink-3">{key}</span> : null}
        </div>
      ) : null}
    </>,
    host,
  );
}
