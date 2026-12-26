// Sheet.tsx — a window over the part studio for something with rows to read and change (the keys, the
// parameters, a batch export), in KiCad's dialog frame (.kd-*): a title bar with ×, a body that scrolls, the
// buttons at the foot (the sheet's own at the left, Close at the right).  Like every Junction dialog it does not
// dim the window behind it (the overlay only takes the clicks); Esc and a click beside it close it.
import { useEffect, type ReactNode } from "react";
import { cx } from "../../../shared/util";

export function Sheet({ title, name, onClose, children, actions, wide, attrs }: { title: string; /** the class and aria name: "keymap" → .cad-keymap */ name: string; onClose(): void; children: ReactNode; /** buttons left of Close */ actions?: ReactNode; wide?: boolean; attrs?: { [key: string]: string | undefined } }) {
  useEffect(() => {
    const key = (ev: KeyboardEvent) => { if (ev.key === "Escape" && !ev.defaultPrevented) { ev.stopPropagation(); ev.preventDefault(); onClose(); } };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [onClose]);
  return (
    <div className="kd-overlay !z-[65]" onPointerDown={onClose} data-sheet={name}>
      <div className={cx(`cad-${name}`, "kd-dialog !max-w-none", wide ? "w-[min(1040px,96vw)]" : "w-[min(720px,94vw)]", "!max-h-[86vh]")} role="dialog" aria-label={title} {...attrs} onPointerDown={(ev) => ev.stopPropagation()} onKeyDown={(ev) => { if (ev.key !== "Escape") ev.stopPropagation(); }}>
        <header className="kd-title !cursor-default"><span className="flex-1 truncate">{title}</span><button type="button" className="kd-x bg-transparent border-0 text-lg" aria-label="Close" onClick={onClose}>×</button></header>
        <div className="flex flex-col flex-1 min-h-0 bg-paper">{children}</div>
        <footer className="kd-foot !px-3 !py-2">{actions ? <span className="flex items-center gap-1.5">{actions}</span> : null}<span className="spacer" /><button type="button" className="btn sm" data-sheet-close onClick={onClose}>Close</button></footer>
      </div>
    </div>
  );
}
