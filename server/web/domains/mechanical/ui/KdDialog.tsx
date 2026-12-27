// KdDialog.tsx — a window over an editor in Junction's dialog frame (.kd-*, theme.css): a paper title bar you drag
// to move, with × at its right, a bench body, buttons at the foot, a dotted grip; the window behind is not dimmed
// (KiCad does not dim it) and a click beside the dialog closes it.  Esc closes it.  The CAD's sheets of keys use it.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { cx } from "../../../shared/util";

export function KdDialog({ title, onClose, children, foot, className, width = "min(760px, 94vw)", attrs, bodyClass }: {
  title: string; onClose(): void; children: ReactNode; foot?: ReactNode; className?: string; width?: string;
  attrs?: { [key: string]: string | undefined }; bodyClass?: string;
}) {
  const [off, setOff] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  useEffect(() => {
    const key = (ev: KeyboardEvent) => { if (ev.key === "Escape" && !ev.defaultPrevented) { ev.stopPropagation(); ev.preventDefault(); onClose(); } };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [onClose]);
  return (
    <div className="kd-overlay z-[65]" onPointerDown={(ev) => { if (ev.target === ev.currentTarget) onClose(); }} {...attrs}>
      <div className={cx("kd-dialog", className)} role="dialog" aria-label={title} style={{ width, maxWidth: "94vw", transform: `translate(${off.x}px, ${off.y}px)` }}
        onPointerDown={(ev) => ev.stopPropagation()} onKeyDown={(ev) => { if (ev.key !== "Escape") ev.stopPropagation(); }}>
        <div className="kd-title" onPointerDown={(ev) => { if ((ev.target as Element).closest("button")) return; drag.current = { x: ev.clientX, y: ev.clientY, ox: off.x, oy: off.y }; (ev.currentTarget as Element).setPointerCapture(ev.pointerId); }}
          onPointerMove={(ev) => { const d = drag.current; if (d) setOff({ x: d.ox + ev.clientX - d.x, y: d.oy + ev.clientY - d.y }); }} onPointerUp={() => { drag.current = null; }}>
          <span className="truncate">{title}</span>
          <button type="button" className="kd-x appearance-none bg-transparent border-0" aria-label="Close" data-sheet-close onClick={onClose}>
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.400" /></svg>
          </button>
        </div>
        <div className={cx("kd-body", bodyClass)}>{children}</div>
        {foot ? <div className="kd-foot">{foot}</div> : null}
      </div>
    </div>
  );
}
