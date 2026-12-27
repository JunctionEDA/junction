// panels.ts — which docked panes are shown, and which tab of a group is in front.  A pane's × closes it, View >
// Panels brings it back; what a person chose is remembered in this browser (not in the document: it is a way of
// looking).  A pane the person has not touched follows its definition's `open` (core/tool.ts), which may depend
// on the studio: the Board pane opens when the part studio has a board.
//
// The docks (ui/Dock.tsx, mounted by PartStudioView.tsx): the "left" panels down the left dock (Features over
// Parts); on the right the Properties pane, then the "right" panels as the tabs of one group; "overlay" panels
// are drawn over the viewport with no frame.
import { useSyncExternalStore } from "react";
import type { PanelDefinition } from "../core/tool";
import { PANELS } from "../generated/page";
import type { PartStudio } from "./studio";

const KEY = "junction.cad.panels";
type Stored = { [id: string]: boolean | string };

function read(): Stored {
  try { const v = JSON.parse(localStorage.getItem(KEY) || "{}"); return v && typeof v === "object" ? v as Stored : {}; } catch { return {}; }
}
let chosen: Stored = read();
let version = 0;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
function set(id: string, value: boolean | string): void {
  if (chosen[id] === value) return;
  chosen = { ...chosen, [id]: value };
  try { localStorage.setItem(KEY, JSON.stringify(chosen)); } catch { /* private mode: the choice lasts as long as the page */ }
  version++;
  for (const fn of Array.from(listeners)) fn();
}

const dockKey = (side: string): string => "dock:" + side;
const frontKey = (group: string): string => "front:" + group;
/** The tab group a panel is in: every right panel shares the spot under Properties. */
export const groupOfPanel = (p: PanelDefinition): string | null => (p.side === "right" ? "right" : null);
/** The Properties pane at the top of the right dock (not a panel file: the frame's own). */
export const PROPERTIES = "properties";

/** Is this panel shown (not closed)? */
export function panelOpen(studio: PartStudio, p: PanelDefinition): boolean {
  const mine = chosen[p.id];
  if (typeof mine === "boolean") return mine;
  return typeof p.open === "function" ? p.open(studio) : p.open !== false;
}
export function setPanelOpen(id: string, open: boolean): void { set(id, open); }
/** Is the frame's own Properties pane shown? */
export const propertiesOpen = (): boolean => chosen[PROPERTIES] !== false;

/** The tab in front in a group, as chosen (null: none chosen yet, the first shown is). */
export function frontPanel(group: string): string | null { const v = chosen[frontKey(group)]; return typeof v === "string" ? v : null; }
export function setFrontPanel(group: string, id: string): void { set(frontKey(group), id); }

/** Is the dock on this side hidden as a whole? */
export function dockFolded(side: "left" | "right"): boolean { return chosen[dockKey(side)] === true; }
export function setDockFolded(side: "left" | "right", folded: boolean): void { set(dockKey(side), folded); }

/** Show a panel, its dock, and bring its tab to the front: what a tool calls when what it does shows up there (Comment → Comments). */
export function showPanel(id: string): void {
  const p = PANELS.find((x) => x.id === id); if (!p) return;
  if (p.side === "left" || p.side === "right") setDockFolded(p.side, false);
  set(id, true);
  const g = groupOfPanel(p); if (g) setFrontPanel(g, id);
}

/** Redraw when a panel is shown, closed or brought to the front. */
export function usePanels(): number { return useSyncExternalStore(subscribe, () => version); }

/** The tab a group shows: the chosen one when it is shown, else the first shown (in the panels' order). */
export function frontOf(studio: PartStudio, group: string): PanelDefinition | undefined {
  const members = PANELS.filter((p) => groupOfPanel(p) === group && (!p.visible || p.visible(studio)) && panelOpen(studio, p)).sort((a, b) => (a.order ?? 1e6) - (b.order ?? 1e6));
  const want = frontPanel(group);
  return members.find((p) => p.id === want) || members[0];
}

/** For a panel whose content costs something to keep current: true while it can be seen (shown, in front, its dock there). */
export function usePanelOpen(studio: PartStudio, id: string): boolean {
  usePanels();
  const p = PANELS.find((x) => x.id === id);
  if (!p || !panelOpen(studio, p) || (p.visible && !p.visible(studio))) return false;
  if (p.side !== "overlay" && dockFolded(p.side)) return false;
  const g = groupOfPanel(p);
  return !g || frontOf(studio, g)?.id === p.id;
}
