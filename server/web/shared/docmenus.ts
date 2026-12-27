// docmenus.ts — the menus of a document that is not KiCad's (a part studio, an assembly), for the menu bar.
//
// The menu bar (shared/components/MenuBar.tsx) is drawn by the app bundle; a part studio or an assembly is drawn by
// a bundle of its own (web/platform/documents/host.ts), with its own copy of every module.  So the open document
// hands its menus over on `window`, not through a module both import: `setDocMenus(provider)` as it opens,
// `setDocMenus(null)` as it closes.  The menu bar draws them in KiCad's places with KiCad's look (icon column,
// label, hotkey, check marks, sub-menus, Alt mnemonics), and Cmd/Ctrl+K lists every entry.
//
// The provider is asked for its menus whenever one opens (as KiCad evaluates its conditions when a menu opens),
// so labels, check marks and reasons are always current.  Everything in an entry is plain data or a closure from the
// document's bundle: icons are SVG markup, never React elements (two copies of React do not mix).

/** One entry.  `icon` is a whole <svg> as markup (drawn 16 px); `why`, when set, greys it out and says why. */
export interface DocMenuItem {
  kind?: "item";
  id: string;
  label: string;
  /** as shown: "Ctrl+Z", "Shift+E", "F" */
  key?: string;
  icon?: string;
  /** a checkable entry: its check mark */
  checked?: boolean;
  why?: string | null;
  /** a line for the tooltip and the command search */
  hint?: string;
  run(): void;
}
/** A sub-menu: its title is plain text (no "&" mnemonic marker). */
export interface DocMenuSub { kind: "sub"; title: string; items: DocMenuNode[]; icon?: string }
export type DocMenuNode = DocMenuItem | DocMenuSub | "-";
/** A menu of the bar: its title with KiCad's "&" before the mnemonic ("I&nspect"), and its entries. */
export interface DocMenu { title: string; items: DocMenuNode[] }

export interface DocMenuProvider {
  /** which document: "part studio", "assembly" (the command search says where its commands come from) */
  editorName: string;
  menus(): DocMenu[];
}

interface Registry { provider: DocMenuProvider | null; version: number; listeners: Set<() => void> }
declare global { interface Window { JunctionDocMenus?: Registry } }

function registry(): Registry {
  if (typeof window === "undefined") return { provider: null, version: 0, listeners: new Set() };
  return (window.JunctionDocMenus = window.JunctionDocMenus || { provider: null, version: 0, listeners: new Set() });
}

/** The open document publishes its menus (null as it closes; a provider that is no longer current is not cleared). */
export function setDocMenus(provider: DocMenuProvider | null, replacing?: DocMenuProvider): void {
  const r = registry();
  if (provider === null && replacing && r.provider !== replacing) return;
  r.provider = provider; r.version++;
  for (const fn of Array.from(r.listeners)) fn();
}
/** Tell the menu bar to ask again (the document's state changed in a way the menu titles show). */
export function docMenusChanged(): void { const r = registry(); r.version++; for (const fn of Array.from(r.listeners)) fn(); }
export function getDocMenus(): DocMenuProvider | null { return registry().provider; }
export function docMenusVersion(): number { return registry().version; }
export function subscribeDocMenus(fn: () => void): () => void { const r = registry(); r.listeners.add(fn); return () => { r.listeners.delete(fn); }; }
