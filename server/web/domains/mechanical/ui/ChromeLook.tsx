// ChromeLook.tsx — how the chrome of a part studio and an assembly looks, in one place, so that both sit in
// Junction as the schematic and the board editors do.  Only class names and a position: no React components and no
// imports of the studio (the assembly bundle takes these through api-ui.ts).
import type { CSSProperties } from "react";

// The look of the board editor's chrome (web/shared/components/Toolbar.tsx KB, MenuBar.tsx PANEL / ROW), so a part
// studio and an assembly sit in Junction like the schematic and the board do: square 30 px buttons with no fill
// until hovered, an ink rim when hovered or on; drop-downs with dense rows that fill with ink when highlighted.
// No .btn here: theme.css is unlayered and its .btn rules would win over these utilities.
/** a toolbar button: the KiCad frame's tool button */
export const TB = "cad-tb relative flex flex-none items-center justify-center h-7.5 min-h-0 m-0 p-0 appearance-none border border-transparent rounded-none bg-transparent text-ink [font-family:inherit] cursor-pointer"
  + " hover:bg-tb-hover hover:border-accent on:bg-tb-hover on:border-accent on:hover:bg-tb-on-hover active:bg-tb-press active:border-accent";
/** a drop-down of the toolbar (or any menu of the part studio): the menu bar's panel */
export const MENU = "fixed z-[50] max-h-[78vh] overflow-y-auto p-1 rounded-md border border-line bg-panel shadow-panel text-sm text-ink";
/** a row of such a menu */
export const MENU_ROW = "appearance-none bg-transparent border-0 m-0 text-inherit [font-family:inherit] [font-size:inherit] flex w-full items-center gap-2 py-[5px] pl-1.5 pr-2.5 rounded-xs text-left cursor-default whitespace-nowrap hover:bg-accent hover:text-on-accent";
/** the title of a group of rows in a menu */
export const MENU_GROUP = "px-1.5 pt-1 pb-0.5 text-2xs uppercase tracking-wider text-ink-3 mono";

// The part studio's pieces of the status bar are drawn in the app's own status bar (web/shared/components/
// StatusBar.tsx #sbDomain), beside the connection, as KiCad's frames draw theirs: cells with a rule on their left,
// small mono text, buttons with no fill until hovered.

/** one field of the status bar */
export const SB_CELL = "flex flex-none items-center gap-1.5 px-2.5 border-l border-line whitespace-nowrap";
/** a button that fills a field of the status bar */
export const SB_BTN = "appearance-none m-0 flex flex-none items-center gap-1 h-full px-2.5 border-0 border-l border-line rounded-none bg-transparent text-inherit [font-family:inherit] [font-size:inherit] cursor-pointer hover:bg-paper hover:text-ink on:bg-paper on:text-ink";

/** Where a popover of the status bar goes: above the button that opened it, kept inside the window.  It is fixed,
 *  not absolute: the status bar clips what overflows it. */
export function above(button: HTMLElement | null, width: number): CSSProperties {
  if (!button) return { position: "fixed", right: 8, bottom: 32 };
  const r = button.getBoundingClientRect();
  return { position: "fixed", left: Math.max(4, Math.min(r.right - width, window.innerWidth - width - 4)), bottom: Math.max(4, window.innerHeight - r.top + 4), width };
}
