// MenuBar.tsx — the project manager's bar on the home view and KiCad's editor menus (tables.ts MENUS, from
// eeschema/menubar.cpp / pcbnew/menubar_pcb_editor.cpp) in the editor, behaving like a native menu bar:
//
//   • a click opens a menu, hovering another title while one is open switches to it, Esc / a click elsewhere closes;
//   • sub-menus open after a short hover delay (or at once with → / Enter), and every panel is placed with
//     position: fixed inside the viewport — a sub-menu flips to the left of its parent when it would leave the
//     window, shifts up when it would run off the bottom, and a menu taller than the window scrolls;
//   • ↑ ↓ Home End move, → opens a sub-menu or goes to the next menu, ← closes it or goes to the previous menu,
//     Enter / Space run the entry, a letter jumps to the entry starting with it (a "&" mnemonic first);
//     Alt+letter opens the menu with that mnemonic, a tap on Alt focuses the bar;
//   • entries show KiCad's icon (KIcon), a checkmark when a checkable entry is on, the hotkey right-aligned;
//   • an entry the web editor lacks stays in place, dimmed, and explains that it runs in the desktop app; an
//     entry that cannot apply right now (nothing selected, nothing to undo, a view-only visitor) is greyed out.
//
// A tool-module action KiCad's menus do not place (CollabTools.<m>.actions) keeps its hotkey and context menu only.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { FPEDIT_MENUS, HOME_MENUS, LINKS, MENUS, MENU_CHECKS, READ_ONLY_OK, SCH_ATTRIBUTE_CHECKS, SUBMENU_ICONS, CONDITION_FIRST, conditionWhy, type ActionState, type MenuEntry, NEEDS_SELECTION } from "../../domains/pcb/tables";
import { dispatch, useApp, type AppState, type Editor, type ModuleAction } from "../store";
import { iconFor, isOn, keyFor, labelFor, runUiAction, unavailable, useAvail, type Avail } from "../../domains/pcb/actions";
import { menuKey } from "../keys";
import { fitMenu, menuScroller, menuSize, placeMenu } from "../menufit";
import { cx } from "../util";
import { usePluginMenus } from "../../domains/pcb/plugins/PluginUi";
import { PRODUCT_VERSION } from "../../domains/pcb/generated/product-version";
import { ComboArrow, KIcon, MenuArrow, MenuCheck } from "./Icon";
import { ICON_URL } from "../brand";
import { CAD_SETTING_LABEL, CAD_SETTING_NOTE, setCadEnabled } from "../cad";
import { behindTab, frontTabs, subscribeFront } from "../../domains/pcb/editor/pane-tabs";
import { CommandPalette, type PaletteCommand } from "./CommandPalette";
import { IS_MAC } from "../keys";
import { docMenusVersion, getDocMenus, subscribeDocMenus, type DocMenuItem, type DocMenuNode, type DocMenu } from "../docmenus";

// ---------------------------------------------------------------- the menu tree
interface ItemNode { kind: "item"; id: string; label?: string; /** an entry of a document's own menus (docmenus.ts), which carries its state */ doc?: DocMenuItem }
interface SubNode { kind: "sub"; title: string; mnemonic: string; nodes: MenuNode[]; /** a document menu's icon, as SVG markup */ svg?: string }
interface SepNode { kind: "sep" }
type MenuNode = ItemNode | SubNode | SepNode;
interface TopMenu { title: string; mnemonic: string; nodes: MenuNode[] }

/** "&File" → ["File", "f"]; without a marker the first letter is the mnemonic. */
function splitTitle(raw: string): [string, string] {
  const i = raw.indexOf("&");
  if (i < 0 || i === raw.length - 1) return [raw, raw.charAt(0).toLowerCase()];
  return [raw.slice(0, i) + raw.slice(i + 1), raw.charAt(i + 1).toLowerCase()];
}
function build(entries: MenuEntry[]): MenuNode[] {
  const out: MenuNode[] = [];
  for (const e of entries) {
    if (e === "-") { if (out.length && out[out.length - 1].kind !== "sep") out.push({ kind: "sep" }); continue; }
    if (Array.isArray(e)) { const [title, mnemonic] = splitTitle(e[0]); const nodes = build(e[1]); if (nodes.length) out.push({ kind: "sub", title, mnemonic, nodes }); continue; }
    const bar = e.indexOf("|");
    out.push(bar < 0 ? { kind: "item", id: e } : { kind: "item", id: e.slice(0, bar), label: e.slice(bar + 1) });
  }
  while (out.length && out[out.length - 1].kind === "sep") out.pop();
  return out;
}
/** A document's own menus (a part studio's, an assembly's: docmenus.ts) as the bar's menu tree. */
function buildDoc(items: DocMenuNode[]): MenuNode[] {
  const out: MenuNode[] = [];
  for (const e of items) {
    if (e === "-") { if (out.length && out[out.length - 1].kind !== "sep") out.push({ kind: "sep" }); continue; }
    // a sub-menu's title is plain text ("Geometry & utilities"): its mnemonic is its first letter
    if (e.kind === "sub") { const nodes = buildDoc(e.items); if (nodes.length) out.push({ kind: "sub", title: e.title, mnemonic: e.title.charAt(0).toLowerCase(), nodes, svg: e.icon }); continue; }
    out.push({ kind: "item", id: "doc:" + e.id, label: e.label, doc: e });
  }
  while (out.length && out[out.length - 1].kind === "sep") out.pop();
  while (out.length && out[0].kind === "sep") out.shift();
  return out;
}
function docMenus(menus: DocMenu[]): TopMenu[] { return menus.map((m) => { const [title, mnemonic] = splitTitle(m.title); return { title, mnemonic, nodes: buildDoc(m.items) }; }); }
/** A document menu entry's SVG icon, drawn in the menus' icon column. */
function DocIcon({ svg }: { svg?: string }) { return svg ? <span className={cx(MENU_ICON, "w-4 h-4 [&>svg]:w-4 [&>svg]:h-4")} dangerouslySetInnerHTML={{ __html: svg }} /> : null; }

function listedIds(nodes: MenuNode[], out: Set<string>): Set<string> {
  for (const n of nodes) { if (n.kind === "sub") listedIds(n.nodes, out); else if (n.kind === "item") out.add(n.id); }
  return out;
}
/** The editor's menus: KiCad's tree as tables.ts has it.  A tool-module command no menu lists stays on its hotkey,
 *  the toolbars and the context menus, as KiCad's own context-menu commands do: there is no catch-all sub-menu. */
export function editorMenus(editor: Editor, _moduleActions: ModuleAction[], source?: [string, MenuEntry[]][]): TopMenu[] {
  return (source || MENUS[editor]).map(([raw, entries]) => { const [title, mnemonic] = splitTitle(raw); return { title, mnemonic, nodes: build(entries) }; });
}

// ---------------------------------------------------------------- entry state
interface Ctx { a: Avail; toggles: AppState["toggles"]; panes: AppState["panes"]; viewOnly: boolean; canCopy: boolean; canComment: boolean; canShare: boolean; guest: boolean; undo: AppState["undo"]; selCount: number; act: ActionState | null; editing: boolean; inEditor: boolean }

/** Why an available entry cannot run right now (KiCad greys these out); null when it can. */
function disabledWhy(c: Ctx, id: string): string | null {
  if (!c.inEditor) return c.viewOnly && (id === "share" || id === "checkpoint") ? "View-only access" : null;
  // The owner's permission settings (server/src/access.rs): the server refuses these too.
  if ((id === "archive" || id === "clone") && !c.canCopy) return "The owner does not let viewers download or copy this project";
  if (id === "clone" && c.guest) return "Sign in to make your own copy";
  if (id === "share" && c.guest) return "Sign in to see who has access";
  if (id === "checkpoint" && c.viewOnly) return c.canComment ? "Comment-only access" : "View-only access";
  // the action's enable condition (tables.ts conditionWhy), read as the menu opened
  const st: ActionState = c.act ? { ...c.act, undo: c.undo.undo, redo: c.undo.redo } : { selCount: c.selCount, selKinds: [], itemCount: 1, idle: true, drawingWire: false, undo: c.undo.undo, redo: c.undo.redo, legacyLibIds: false, checks: {} };
  if (id === "undo" || id === "redo") return conditionWhy(c.a.editor, id, st);
  // Plugin entries stay open to viewers: reading and exporting are theirs to do, and the plugin host refuses a viewer's writes itself.
  if (c.viewOnly && c.editing && !READ_ONLY_OK.has(id) && !id.startsWith("plugin")) return c.canComment ? "Comment-only access" : "View-only access";
  return conditionWhy(c.a.editor, id, st);
}
const isCheckable = (id: string) => MENU_CHECKS.has(id);

// ---------------------------------------------------------------- the app menu
/* The "Junction" title opens the application menu, like the application menu of a desktop program:
   the places outside the current editor (projects, public projects, the part libraries, plugins, GitHub, AI assistants)
   and the account.  Each entry is an editor action (web/domains/pcb/editor/actions.ts HANDLERS). */
/** The Mechanical CAD switch (web/shared/cad.ts): the person's own setting, toggled here rather than run as an action. */
const CAD_ENTRY = "cadSetting";
interface AppEntry {
  id: string; label: string; icon: string; key?: string; why?: string | null;
  /** a setting of the person's, on or off: drawn with a switch (.switch), toggled in place rather than dispatched */
  checked?: boolean;
  /** a line under the label saying what the entry does */
  note?: string;
}
/** Who may copy the open project: the owner's setting (server/src/access.rs), which the server enforces too. */
interface CopyRights { canCopy: boolean; guest: boolean }
function appEntries(me: AppState["me"], project: AppState["project"], inEditor: boolean, r: CopyRights): (AppEntry | "-")[] {
  const out: (AppEntry | "-")[] = [
    { id: "home", label: "Projects", icon: "directory_open" },
    { id: "explore", label: "Explore Public Projects", icon: "search_tree" },
  ];
  if (me) out.push({ id: "newProject", label: "New Project...", icon: "add_board" }, { id: "openTrash", label: "Trash", icon: "trash" });
  // the open project's web-only commands, which KiCad's menu bars have no place for: who is here, a copy of it, the
  // .zip and the hand-off to the desktop app
  if (inEditor && project) {
    const noCopy = r.canCopy ? null : "The owner does not let viewers download or copy this project";
    out.push("-",
      { id: "tab-peers", label: "Collaborators", icon: "" },
      { id: "tab-chat", label: "Project Chat", icon: "" },
      { id: "clone", label: "Clone to My Account", icon: "duplicate", why: noCopy || (r.guest || !me ? "Sign in to make your own copy" : null) },
      { id: "archive", label: "Download Project (.zip)", icon: "library_archive", why: noCopy || (!me ? "Sign in to download the project" : null) },
      { id: "openInKicad", label: "Open in Junction...", icon: "icon_kicad" });
  }
  out.push("-",
    { id: "symbolLibrary", label: "Symbol Library Browser", icon: "library_browser" },
    { id: "footprintLibrary", label: "Footprint Library Browser", icon: "library" },
    { id: "pluginManager", label: "Plugin and Content Manager", icon: "puzzle_piece" },
    "-",
    { id: "github", label: inEditor && project ? "GitHub Sync for This Project..." : "GitHub Sync...", icon: "import" },
    ...(inEditor && project ? [{ id: "gitRemote", label: "Git Sync (SSH / Any Host)...", icon: "", why: !me ? "Sign in to sync with a git repository" : null }] : []),
    { id: "connectAI", label: "Connect an AI Assistant...", icon: "special_tools" },
    "-",
    ...(me ? [{ id: CAD_ENTRY, label: CAD_SETTING_LABEL, note: CAD_SETTING_NOTE, icon: "", checked: !!me.cad }, "-" as const] : []),
    { id: "about", label: "About Junction", icon: "about" });
  if (me) out.push({ id: "signOut", label: "Log Out", icon: "" });
  return out;
}
/** The project chat's button, beside AI: toggles the Chat pane and counts what has come in since you last looked. */
function ChatButton() {
  const unread = useApp((s) => (s.chat ? s.chat.unread : 0));
  const panes = useApp((s) => s.panes);
  useSyncExternalStore(subscribeFront, frontTabs);
  // shown behind the History tab counts as closed: a press brings it to the front (panes.ts showPane)
  const open = !!panes.chat && !behindTab("chat", panes);
  return (
    <button type="button" className="chat-btn" id="chatBtn" aria-pressed={open} title={unread ? `Project chat: ${unread} new` : "Project chat: talk with everyone on this project"}
      onClick={() => dispatch({ type: "showPane", pane: "chat", show: open ? false : undefined })}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" /></svg>
      Chat
      {unread ? <span className="badge" data-chat-unread="">{unread > 99 ? "99+" : unread}</span> : null}
    </button>
  );
}
/** Share, beside Chat: the Share dialog (people, roles, links, access), the same as File → Add Collaborators. */
function ShareButton() {
  const btn = useRef<HTMLButtonElement | null>(null);
  return (
    <button type="button" className="chat-btn" id="shareBtn" ref={btn} title="Share: invite people, make share links and choose who can see this project"
      onClick={() => { const app = window.CollabApp; if (app) app.dispatch({ type: "action", id: "share", anchor: btn.current ? btn.current.getBoundingClientRect() : null }); }}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="6" cy="5.5" r="2.5" /><path d="M1.5 13.5a4.5 4.5 0 019 0" /><path d="M12.5 5v5M10 7.5h5" /></svg>
      Share
    </button>
  );
}
function AppMenu({ inEditor }: { inEditor: boolean }) {
  const me = useApp((s) => s.me), project = useApp((s) => s.project), can = useApp((s) => s.can), guest = useApp((s) => s.guest);
  const [open, setOpen] = useState(false), [sel, setSel] = useState(-1);
  const btn = useRef<HTMLButtonElement | null>(null), panel = useRef<HTMLDivElement | null>(null);
  const canCopy = !can || can.copy;
  const entries = useMemo(() => appEntries(me, project, inEditor, { canCopy, guest }), [me, project, inEditor, canCopy, guest]);
  const items = entries.map((e, i) => (e === "-" || e.why ? -1 : i)).filter((i) => i >= 0);
  const close = useCallback((refocus?: boolean) => { setOpen(false); setSel(-1); if (refocus && btn.current) btn.current.focus(); }, []);
  const run = useCallback((e: AppEntry) => {
    close();
    if (e.id === CAD_ENTRY) { setCadEnabled(!e.checked); return; }
    const app = window.CollabApp;
    if (app) app.dispatch({ type: "action", id: e.id, anchor: btn.current ? btn.current.getBoundingClientRect() : null });
  }, [close]);
  useEffect(() => {
    if (!open) return;
    const away = (ev: PointerEvent) => { const t = ev.target as Node; if (panel.current && panel.current.contains(t)) return; if (btn.current && btn.current.contains(t)) return; close(); };
    const key = (ev: KeyboardEvent) => {
      const k = ev.key, eat = () => { ev.preventDefault(); ev.stopPropagation(); };
      if (k === "Escape") { eat(); close(true); return; }
      if (k === "ArrowDown" || k === "ArrowUp") {
        eat(); const at = items.indexOf(sel), n = items.length;
        setSel(items[at < 0 ? (k === "ArrowDown" ? 0 : n - 1) : (at + (k === "ArrowDown" ? 1 : n - 1)) % n]); return;
      }
      if (k === "Enter" || k === " ") { eat(); const e = entries[sel]; if (e && e !== "-" && !e.why) run(e); return; }
      if (k === "Tab") { eat(); return; }
    };
    document.addEventListener("pointerdown", away, true); window.addEventListener("keydown", key, true); window.addEventListener("resize", () => close());
    return () => { document.removeEventListener("pointerdown", away, true); window.removeEventListener("keydown", key, true); };
  }, [open, sel, items, entries, run, close]);
  const r = open && btn.current ? btn.current.getBoundingClientRect() : null;
  useLayoutEffect(() => { if (open && panel.current && btn.current) fitMenu(panel.current, { below: btn.current.getBoundingClientRect(), noFlip: true }); }, [open, entries]);
  return (
    <div className="brand relative flex flex-none items-center mr-3 max-[1100px]:mr-1.5">
      <button type="button" id="appMenuBtn" ref={btn} aria-haspopup="menu" aria-expanded={open} title="Junction menu"
        className={cx("flex items-center gap-2 font-semibold border-0 py-1 px-1.5 -ml-1.5 rounded-sm text-ink hover:bg-paper hover:shadow-[inset_0_0_0_1px_var(--line)]", open ? "bg-paper shadow-[inset_0_0_0_1px_var(--line)]" : "bg-transparent")}
        onPointerDown={(ev) => { if (ev.button !== 0) return; ev.preventDefault(); if (open) close(); else { setOpen(true); setSel(-1); } }}
        onKeyDown={(ev) => { if (!open && (ev.key === "Enter" || ev.key === " " || ev.key === "ArrowDown")) { ev.preventDefault(); setOpen(true); setSel(items[0] ?? -1); } }}>
        <img className="logo w-4.5 h-4.5 block" src={ICON_URL} alt="" />
        <span className="max-[1100px]:hidden">Junction</span> <span className="ver max-[1100px]:hidden text-xs font-mono font-normal leading-[normal] text-ink-3">{PRODUCT_VERSION}</span>
        <ComboArrow className="text-ink-3" />
      </button>
      {open && r ? (
        <div id="appMenu" role="menu" ref={panel} className={PANEL} style={{ left: r.left, top: r.bottom + 2 }}>
          {entries.map((e, i) => e === "-"
            ? <div key={"sep" + i} className="h-px bg-line my-1 mx-1" role="separator" />
            : (
              <button type="button" key={e.id} role={e.checked === undefined ? "menuitem" : "menuitemcheckbox"} aria-checked={e.checked} data-appmenu={e.id}
                aria-disabled={e.why ? "true" : undefined} title={e.why || undefined}
                className={cx(ROW, e.why ? "bg-transparent text-ink-3" : sel === i ? "bg-accent text-on-accent" : "bg-transparent")}
                onMouseMove={() => setSel(e.why ? -1 : i)} onClick={() => { if (!e.why) run(e); }}>
                <span className="w-5 h-4 mr-1.5 shrink-0 flex items-center justify-center">{e.icon ? <span className={MENU_ICON}><KIcon name={e.icon} size={16} /></span> : null}</span>
                {e.note
                  ? <span className="flex-1 flex flex-col min-w-0"><span>{e.label}</span>
                      <span className={cx("text-xs whitespace-normal max-w-[250px] leading-snug", sel === i ? "text-on-accent opacity-80" : "text-ink-3")}>{e.note}</span></span>
                  : <span className="flex-1">{e.label}</span>}
                {e.checked !== undefined ? <span className={cx("switch ml-4", e.checked && "on", sel === i && "inv")} aria-hidden="true" /> : null}
              </button>
            ))}
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- panels
const PANEL = "dd fixed min-w-[230px] bg-panel border border-line rounded-md p-1 z-50 shadow-panel overflow-y-auto overflow-x-hidden";
const ROW = "mi flex items-center w-full text-left border-0 py-[5px] pl-1.5 pr-2.5 rounded-xs text-ink no-underline hover:no-underline cursor-default whitespace-nowrap";
const KBD = "ml-6 text-xs font-mono font-normal leading-[normal] text-ink-3";
/** COMMON_SETTINGS appearance.use_icons_in_menus off (Preferences > Common, the root's k-no-menu-icons): no entry icons */
const MENU_ICON = "flex [.k-no-menu-icons_&]:hidden";

interface PanelProps {
  nodes: MenuNode[]; depth: number; anchor: () => DOMRect | null; parentPanel: () => DOMRect | null;
  sel: number[]; open: number; c: Ctx;
  onHover: (depth: number, idx: number) => void; onEnterPanel: (depth: number) => void; onRun: (node: ItemNode, el: Element) => void; onOpenSub: (depth: number, idx: number) => void;
}

function Panel({ nodes, depth, anchor, parentPanel, sel, open, c, onHover, onEnterPanel, onRun, onOpenSub }: PanelProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden", left: 0, top: 0 });
  // Place the panel inside the viewport: below the title for a top-level menu, beside its row for a sub-menu
  // (flipped to the left of the parent panel when it would leave the window), never past the bottom edge.
  const anchorRef = useRef(anchor); anchorRef.current = anchor;
  const parentRef = useRef(parentPanel); parentRef.current = parentPanel;
  useLayoutEffect(() => {
    const el = ref.current, r = anchorRef.current(); if (!el || !r) return;
    const place = depth === 0 ? placeMenu(menuSize(el), { below: r, noFlip: true }) : placeMenu(menuSize(el), { row: r, parent: parentRef.current() || r });
    setStyle({ ...place, visibility: "visible" });
    menuScroller(el);
  }, [nodes, depth]);
  // keep the highlighted row in view while the keyboard walks a scrolling menu
  const hi = sel.length > depth ? sel[depth] : -1;
  useEffect(() => {
    const el = ref.current; if (!el || hi < 0) return;
    const row = el.querySelector<HTMLElement>(`:scope > [data-idx="${hi}"]`); if (row && row.scrollIntoView) row.scrollIntoView({ block: "nearest" });
  }, [hi]);
  const rectOf = useCallback((idx: number) => () => { const el = ref.current; const row = el && el.querySelector(`:scope > [data-idx="${idx}"]`); return row ? row.getBoundingClientRect() : null; }, []);
  const ownRect = useCallback(() => (ref.current ? ref.current.getBoundingClientRect() : null), []);
  const openIdx = open > depth ? sel[depth] : -1;
  return (
    <div className={PANEL} ref={ref} style={style} role="menu" data-depth={depth} onMouseEnter={() => onEnterPanel(depth)} onMouseMove={(ev) => ev.stopPropagation()} onClick={(ev) => ev.stopPropagation()}>
      {nodes.map((n, i) => {
        if (n.kind === "sep") return <div className="sep h-px bg-line my-1 mx-0.5" key={"sep" + i} role="separator" />;
        const active = hi === i;
        if (n.kind === "sub") {
          const icon = n.svg ? null : SUBMENU_ICONS[n.title];
          return (
            <div key={"sub" + n.title} data-idx={i} data-sub={n.title} role="menuitem" aria-haspopup="true" aria-expanded={openIdx === i}
              className={cx(ROW, "sub", active ? "bg-accent text-on-accent" : "bg-transparent")} onMouseMove={() => onHover(depth, i)} onClick={() => onOpenSub(depth, i)}>
              <span className="w-5 h-4 mr-1.5 shrink-0 flex items-center justify-center">{n.svg ? <DocIcon svg={n.svg} /> : icon ? <span className={MENU_ICON}><KIcon name={icon} size={16} /></span> : null}</span>
              <span className="flex-1">{n.title}</span><MenuArrow className="ml-6" />
              {openIdx === i ? <Panel nodes={n.nodes} depth={depth + 1} anchor={rectOf(i)} parentPanel={ownRect} sel={sel} open={open} c={c} onHover={onHover} onEnterPanel={onEnterPanel} onRun={onRun} onOpenSub={onOpenSub} /> : null}
            </div>
          );
        }
        if (n.doc) {
          const d = n.doc, off = d.why || null, checkable = d.checked !== undefined;
          return (
            <button type="button" className={cx(ROW, active && !off ? "bg-accent text-on-accent" : "bg-transparent", off && "off opacity-40", d.checked && "on")} key={n.id + i} role={checkable ? "menuitemcheckbox" : "menuitem"} aria-checked={checkable ? !!d.checked : undefined} aria-disabled={off ? true : undefined}
              data-idx={i} data-docact={d.id} title={off || d.hint || undefined} tabIndex={-1} onMouseMove={() => onHover(depth, i)} onClick={(ev) => { if (!off) onRun(n, ev.currentTarget); }}>
              <span className="w-5 h-4 mr-1.5 shrink-0 flex items-center justify-center text-base leading-none" data-check={checkable ? (d.checked ? "on" : "off") : undefined}>{checkable ? <MenuCheck on={!!d.checked} /> : <DocIcon svg={d.icon} />}</span>
              <span className="flex-1">{d.label}</span>{d.key ? <kbd className={cx(KBD, active && !off && "text-on-accent")}>{d.key}</kbd> : null}
            </button>
          );
        }
        // an action KiCad greys by its own condition is greyed that way first (Remap Legacy Library Symbols)
        const cond = c.a.editor === "sch" && c.act && CONDITION_FIRST.has(n.id) ? conditionWhy(c.a.editor, n.id, { ...c.act, undo: c.undo.undo, redo: c.undo.redo }) : null;
        const id = n.id, why = cond ? null : unavailable(c.a, id), off = cond || (why ? null : disabledWhy(c, id));
        // Edit > Attributes: the mark follows the selection (SCH_EDIT_TOOL's attribDNPCond …), not a stored toggle
        const checkable = isCheckable(id), on = checkable && (c.a.editor === "sch" && SCH_ATTRIBUTE_CHECKS.has(id) ? !!(c.act && c.act.checks[id]) : isOn(id, c.toggles, c.panes));
        const k = keyFor(c.a, id), icon = checkable ? null : iconFor(c.a, id);
        const label = n.label || labelFor(c.a, id);
        const title = id === "undo" && c.undo.undo ? `${c.undo.undo} step${c.undo.undo === 1 ? "" : "s"}` : id === "redo" && c.undo.redo ? `${c.undo.redo} step${c.undo.redo === 1 ? "" : "s"}` : why || off || undefined;
        const body: ReactNode = (
          <>
            <span className="w-5 h-4 mr-1.5 shrink-0 flex items-center justify-center text-base leading-none" data-check={checkable ? (on ? "on" : "off") : undefined}>{checkable ? <MenuCheck on={on} /> : icon ? <span className={MENU_ICON}><KIcon name={icon} size={16} /></span> : null}</span>
            <span className="flex-1">{label}</span>{k ? <kbd className={cx(KBD, active && !off && "text-on-accent")}>{menuKey(k)}</kbd> : null}
          </>
        );
        // (bg-transparent only when not highlighted: in the stylesheet it comes after bg-accent and would win)
        const cls = cx(ROW, active && !off ? "bg-accent text-on-accent" : "bg-transparent", why && "desk opacity-50", off && "off opacity-40", on && "on");
        if (LINKS[id]) return <a className={cls} key={id + i} href={LINKS[id]} target="_blank" rel="noreferrer" role="menuitem" data-idx={i} data-uiact={id} onMouseMove={() => onHover(depth, i)} onClick={(ev) => { ev.preventDefault(); onRun(n, ev.currentTarget); }}>{body}</a>;
        return (
          <button type="button" className={cls} key={id + i} role={checkable ? "menuitemcheckbox" : "menuitem"} aria-checked={checkable ? on : undefined} aria-disabled={off ? true : undefined}
            data-idx={i} data-uiact={id} title={title} tabIndex={-1} onMouseMove={() => onHover(depth, i)} onClick={(ev) => { if (!off) onRun(n, ev.currentTarget); }}>{body}</button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- the bar
const SUB_DELAY = 220;   // ms a row is hovered before its sub-menu opens (or a sibling's closes)
interface Open { menu: number; sel: number[]; open: number }

export function MenuBar() {
  const a = useAvail();
  const view = useApp((s) => s.view);
  const editor = useApp((s) => s.document.editor);
  const me = useApp((s) => s.me);
  const project = useApp((s) => s.project);
  const role = useApp((s) => s.role);
  const branch = useApp((s) => s.versions.branchName);
  const moduleActions = useApp((s) => s.tool.moduleActions);
  const toggles = useApp((s) => s.toggles);
  const panes = useApp((s) => s.panes);
  const viewOnly = useApp((s) => s.viewOnly);
  const can = useApp((s) => s.can);
  const canComment = useApp((s) => s.canComment);
  const guest = useApp((s) => s.guest);
  const undo = useApp((s) => s.undo);
  const inEditor = view === "editor" && !!editor;
  // a project is open, in KiCad's frame or in a domain's own editor ("cad": a part studio, an assembly), which
  // brings its own toolbar and has no KiCad menus
  const inProject = inEditor || view === "cad";
  // a part studio's or an assembly's own menus (docmenus.ts), asked for again whenever a menu opens
  const docRev = useSyncExternalStore(subscribeDocMenus, docMenusVersion);
  const [openRev, setOpenRev] = useState(0);
  const docProvider = view === "cad" ? getDocMenus() : null;
  const inDoc = !!docProvider;
  const fpEdit = useApp((s) => s.document.docType === "footprint");
  const withPlugins = usePluginMenus(inEditor && editor ? (fpEdit ? FPEDIT_MENUS : MENUS[editor]) : HOME_MENUS, inEditor && editor ? editor : null);   // plugin actions, importers and exporters join KiCad's menus
  // the Footprint Editor's menus are KiCad's exactly: the board module's own commands do not join them
  const menus = useMemo<TopMenu[]>(() => (docProvider ? docMenus(docProvider.menus()) : inEditor && editor ? editorMenus(editor, fpEdit ? [] : moduleActions, withPlugins)
    : HOME_MENUS.map(([raw, entries]) => { const [title, mnemonic] = splitTitle(raw); return { title, mnemonic, nodes: build(entries) }; })), [inEditor, editor, moduleActions, withPlugins, fpEdit, docProvider, docRev, openRev]);   // eslint-disable-line react-hooks/exhaustive-deps

  const [st, setSt] = useState<Open | null>(null);       // the open menu, the highlighted index per depth, how many sub-menus are open
  const [focus, setFocus] = useState<number | null>(null); // a title focused from the keyboard without its menu open (Alt)
  const [selCount, setSelCount] = useState(0);
  const [act, setAct] = useState<ActionState | null>(null);
  const stRef = useRef<Open | null>(null); stRef.current = st;
  const focusRef = useRef<number | null>(null); focusRef.current = focus;
  const menusRef = useRef(menus); menusRef.current = menus;
  const barRef = useRef<HTMLDivElement>(null);
  const timer = useRef<number>(0);
  const hoverRef = useRef("");
  const cancelTimer = () => { if (timer.current) { window.clearTimeout(timer.current); timer.current = 0; } };

  const close = useCallback(() => { cancelTimer(); setSt(null); setFocus(null); }, []);
  const openMenu = useCallback((menu: number, first?: boolean) => {
    cancelTimer(); setFocus(null); hoverRef.current = "";
    setSelCount(window.CollabApp && window.CollabApp.selectionCount ? window.CollabApp.selectionCount() : 0);   // read as the menu opens, as KiCad evaluates its conditions
    setAct(window.CollabApp && window.CollabApp.actionState ? window.CollabApp.actionState() : null);
    if (getDocMenus()) { setOpenRev((r) => r + 1); }
    setSt({ menu, sel: first ? [firstIdx(menusRef.current[menu].nodes, 1, -1)] : [], open: 0 });
  }, []);
  useEffect(() => { close(); }, [view, editor, close, docProvider]);
  // while a menu is open (or the bar is focused) the editor's hotkeys stand down (editor/hotkeys.ts typingTarget)
  useEffect(() => { if (st || focus !== null) document.body.dataset.menuOpen = "1"; else delete document.body.dataset.menuOpen; }, [st, focus]);

  const c: Ctx = { a, toggles, panes, viewOnly, canCopy: !can || can.copy, canComment, canShare: !!can?.share, guest, undo, selCount, act, editing: false, inEditor };
  const ctxFor = (menu: number): Ctx => ({ ...c, editing: inEditor && !/^(View|Preferences|Help)$/.test(menus[menu].title) });
  const cRef = useRef(c); cRef.current = c;

  /** The nodes of the panel at `depth` for an open state. */
  const nodesAt = (s: Open, depth: number): MenuNode[] => {
    let nodes = menusRef.current[s.menu].nodes;
    for (let d = 0; d < depth; d++) { const n = nodes[s.sel[d]]; if (!n || n.kind !== "sub") return []; nodes = n.nodes; }
    return nodes;
  };
  const selectable = (s: Open, depth: number, n: MenuNode | undefined): boolean => {
    if (!n || n.kind === "sep") return false;
    if (n.kind === "sub") return true;
    if (n.doc) return !n.doc.why;
    const cc = { ...cRef.current, editing: cRef.current.inEditor && !/^(View|Preferences|Help)$/.test(menusRef.current[s.menu].title) };
    return !!unavailable(cc.a, n.id) || !disabledWhy(cc, n.id);
  };
  function firstIdx(nodes: MenuNode[], dir: number, from: number, s?: Open, depth?: number): number {
    const n = nodes.length; if (!n) return -1;
    for (let step = 1; step <= n; step++) {
      const i = (((from + dir * step) % n) + n) % n;
      const node = nodes[i];
      if (node.kind === "sep") continue;
      if (s && depth !== undefined && !selectable(s, depth, node)) continue;
      return i;
    }
    return -1;
  }

  const run = useCallback((node: ItemNode, el: Element) => { close(); if (node.doc) node.doc.run(); else runUiAction(cRef.current.a, node.id, el); }, [close]);
  // ---- Ctrl/Cmd+K: the command search (CommandPalette.tsx).  In an editor its commands are these menus' entries.
  const [palette, setPalette] = useState(false);
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (!(ev.metaKey || ev.ctrlKey) || ev.altKey || ev.shiftKey || ev.key.toLowerCase() !== "k" || ev.defaultPrevented) return;
      if (view === "cad" && !getDocMenus()) return;   // a document with no menus of its own keeps the keys for its tool search
      ev.preventDefault(); ev.stopPropagation();
      close(); setPalette((p) => !p);
    };
    const onOpen = () => { close(); setPalette(true); };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("junction:palette", onOpen);
    return () => { window.removeEventListener("keydown", onKey, true); window.removeEventListener("junction:palette", onOpen); };
  }, [view, close]);
  useEffect(() => { if (palette && getDocMenus()) setOpenRev((r) => r + 1); }, [palette]);
  useEffect(() => { if (palette) { setSelCount(window.CollabApp && window.CollabApp.selectionCount ? window.CollabApp.selectionCount() : 0); setAct(window.CollabApp && window.CollabApp.actionState ? window.CollabApp.actionState() : null); } }, [palette]);
  const commands = useMemo<PaletteCommand[]>(() => {
    if (!palette || (!inEditor && !inDoc)) return [];
    const out: PaletteCommand[] = [], seen = new Set<string>();
    if (inDoc) {
      const walk = (nodes: MenuNode[], path: string) => {
        for (const n of nodes) {
          if (n.kind === "sub") { walk(n.nodes, path + " › " + n.title); continue; }
          if (n.kind !== "item" || !n.doc || seen.has(n.id)) continue;
          seen.add(n.id);
          const d = n.doc;
          out.push({ id: n.id, label: d.label, path, key: d.key || "", icon: null, svg: d.icon, why: d.why || null, run: () => d.run() });
        }
      };
      menus.forEach((m) => walk(m.nodes, m.title));
      return out;
    }
    menus.forEach((m, mi) => {
      const cc = ctxFor(mi);
      const walk = (nodes: MenuNode[], path: string) => {
        for (const n of nodes) {
          if (n.kind === "sub") { walk(n.nodes, path + " › " + n.title); continue; }
          if (n.kind !== "item" || seen.has(n.id) || n.id === "commandSearch") continue;
          seen.add(n.id);
          const why = unavailable(cc.a, n.id) || disabledWhy(cc, n.id);
          const id = n.id;
          out.push({ id, label: n.label || labelFor(cc.a, id), path, key: keyFor(cc.a, id), icon: iconFor(cc.a, id), why, run: (el) => runUiAction(cRef.current.a, id, el) });
        }
      };
      walk(m.nodes, m.title);
    });
    return out;
  }, [palette, inEditor, inDoc, menus, selCount, act]);   // eslint-disable-line react-hooks/exhaustive-deps

  const onHover = useCallback((depth: number, idx: number) => {
    const s = stRef.current; if (!s) return;
    const hk = `${s.menu}:${depth}:${idx}`; if (hoverRef.current === hk) return; hoverRef.current = hk;   // once per row entered, however much the pointer moves inside it
    const node = nodesAt(s, depth)[idx];
    if (s.open > depth && s.sel[depth] === idx) { cancelTimer(); if (s.sel.length !== depth + 1 || s.open !== depth + 1) setSt({ ...s, sel: s.sel.slice(0, depth + 1), open: depth + 1 }); return; }   // back on the open sub-menu's own row
    if (s.open <= depth) setSt({ ...s, sel: [...s.sel.slice(0, depth), idx], open: Math.min(s.open, depth) });
    cancelTimer();
    timer.current = window.setTimeout(() => {
      timer.current = 0; const cur = stRef.current; if (!cur || cur.menu !== s.menu) return;
      setSt({ ...cur, sel: [...cur.sel.slice(0, depth), idx], open: node && node.kind === "sub" ? depth + 1 : depth });
    }, SUB_DELAY);
  }, []);
  // the pointer reached a sub-menu before the delay ran out: keep it and its parent row
  const onEnterPanel = useCallback((depth: number) => { const s = stRef.current; if (!s) return; if (depth > 0 && s.open >= depth) cancelTimer(); }, []);
  const onOpenSub = useCallback((depth: number, idx: number) => { const s = stRef.current; if (!s) return; cancelTimer(); setSt({ ...s, sel: [...s.sel.slice(0, depth), idx], open: depth + 1 }); }, []);

  // click-away and the keyboard
  useEffect(() => {
    const away = (ev: PointerEvent) => { altAlone = false; /* Alt+click (Clarify Selection) is not a menu-bar Alt */ if ((stRef.current || focusRef.current !== null) && barRef.current && !barRef.current.contains(ev.target as Node)) close(); };
    let altAlone = false;
    const typing = (ev: KeyboardEvent) => { const t = ev.target as HTMLElement | null; return !!t && !!t.tagName && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.tagName === "K-SELECT" || t.isContentEditable || !!(t.closest && t.closest(".kd-overlay"))); };
    const key = (ev: KeyboardEvent) => {
      const s = stRef.current, f = focusRef.current, ms = menusRef.current, k = ev.key;
      if (k === "Alt") { altAlone = !ev.repeat && !ev.ctrlKey && !ev.shiftKey && !ev.metaKey; return; }
      altAlone = false; hoverRef.current = "";
      const eat = () => { ev.preventDefault(); ev.stopPropagation(); ev.stopImmediatePropagation(); };
      if (!s && f === null) {
        // Alt+letter opens the menu with that mnemonic (the Alt+C comment tool is not one of them)
        if (ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey && !typing(ev)) {
          const m = /^Key([A-Z])$/.exec(ev.code || ""); const letter = m ? m[1].toLowerCase() : "";
          const i = letter ? ms.findIndex((t) => t.mnemonic === letter) : -1;
          if (i >= 0) { eat(); openMenu(i, true); }
        }
        return;
      }
      if (ev.ctrlKey || ev.metaKey) return;
      if (s) {
        const depth = s.open, nodes = nodesAt(s, depth), cur = s.sel.length > depth ? s.sel[depth] : -1;
        if (k === "Escape") { eat(); if (depth > 0) setSt({ ...s, sel: s.sel.slice(0, depth), open: depth - 1 }); else close(); return; }
        if (k === "ArrowDown" || k === "ArrowUp") { eat(); cancelTimer(); const i = firstIdx(nodes, k === "ArrowDown" ? 1 : -1, cur < 0 ? (k === "ArrowDown" ? -1 : 0) : cur, s, depth); if (i >= 0) setSt({ ...s, sel: [...s.sel.slice(0, depth), i] }); return; }
        if (k === "Home" || k === "End") { eat(); const i = firstIdx(nodes, k === "Home" ? 1 : -1, k === "Home" ? -1 : 0, s, depth); if (i >= 0) setSt({ ...s, sel: [...s.sel.slice(0, depth), i] }); return; }
        const node = cur >= 0 ? nodes[cur] : undefined;
        if (k === "ArrowRight") {
          eat(); cancelTimer();
          if (node && node.kind === "sub") setSt({ ...s, sel: [...s.sel.slice(0, depth + 1), firstIdx(node.nodes, 1, -1)], open: depth + 1 });
          else openMenu((s.menu + 1) % ms.length, true);
          return;
        }
        if (k === "ArrowLeft") { eat(); cancelTimer(); if (depth > 0) setSt({ ...s, sel: s.sel.slice(0, depth), open: depth - 1 }); else openMenu((s.menu - 1 + ms.length) % ms.length, true); return; }
        if (k === "Enter" || k === " ") {
          eat(); if (!node) return;
          if (node.kind === "sub") { setSt({ ...s, sel: [...s.sel.slice(0, depth + 1), firstIdx(node.nodes, 1, -1)], open: depth + 1 }); return; }
          if (node.kind === "item" && selectable(s, depth, node)) { const el = barRef.current && barRef.current.querySelector(`[data-depth="${depth}"] > [data-idx="${cur}"]`); run(node, el || barRef.current!); }
          return;
        }
        if (k === "Tab") { eat(); return; }
        if (k.length === 1 && /\S/.test(k)) {
          // a letter: a sub-menu's "&" mnemonic, else the entries starting with it — run a single match, cycle through several
          eat(); const ch = k.toLowerCase();
          const cc = { ...cRef.current };
          const text = (n: MenuNode) => (n.kind === "sub" ? n.title : n.kind === "item" ? (n.label || (n.doc ? n.doc.label : labelFor(cc.a, n.id))) : "").toLowerCase();
          const hits = nodes.map((n, i) => i).filter((i) => selectable(s, depth, nodes[i]) && (text(nodes[i]).startsWith(ch) || (nodes[i].kind === "sub" && (nodes[i] as SubNode).mnemonic === ch)));
          if (!hits.length) return;
          const next = hits.find((i) => i > cur) ?? hits[0], target = nodes[next];
          if (hits.length === 1 && target.kind === "sub") setSt({ ...s, sel: [...s.sel.slice(0, depth), next, firstIdx(target.nodes, 1, -1)], open: depth + 1 });
          else if (hits.length === 1 && target.kind === "item") { const el = barRef.current && barRef.current.querySelector(`[data-depth="${depth}"] > [data-idx="${next}"]`); run(target, el || barRef.current!); }
          else setSt({ ...s, sel: [...s.sel.slice(0, depth), next] });
          return;
        }
        return;
      }
      // the bar is focused (Alt), no menu open
      if (f === null) return;
      if (k === "Escape") { eat(); close(); return; }
      if (k === "ArrowRight" || k === "ArrowLeft") { eat(); setFocus((f + (k === "ArrowRight" ? 1 : -1) + ms.length) % ms.length); return; }
      if (k === "ArrowDown" || k === "ArrowUp" || k === "Enter" || k === " ") { eat(); openMenu(f, true); return; }
      if (k.length === 1) { const i = ms.findIndex((t) => t.mnemonic === k.toLowerCase()); eat(); if (i >= 0) openMenu(i, true); else close(); return; }
      close();
    };
    const keyup = (ev: KeyboardEvent) => {
      if (ev.key !== "Alt") return;
      if (altAlone && !typing(ev)) { ev.preventDefault(); if (stRef.current || focusRef.current !== null) close(); else setFocus(0); }
      altAlone = false;
    };
    const blur = () => { altAlone = false; close(); };
    document.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("keyup", keyup, true);
    window.addEventListener("blur", blur);
    window.addEventListener("resize", close);
    return () => { document.removeEventListener("pointerdown", away, true); window.removeEventListener("keydown", key, true); window.removeEventListener("keyup", keyup, true); window.removeEventListener("blur", blur); window.removeEventListener("resize", close); };
  }, [close, openMenu, run]);

  const titleRect = useCallback((i: number) => () => { const el = barRef.current && barRef.current.querySelector(`[data-menu-idx="${i}"] > button`); return el ? el.getBoundingClientRect() : null; }, []);
  const none = useCallback(() => null, []);
  const next = encodeURIComponent(location.pathname);
  const showKeys = !!st || focus !== null;
  return (
    <div id="menubar" className="flex items-center gap-0.5 px-2 min-w-0 overflow-hidden bg-bench border-b border-line select-none">
      <AppMenu inEditor={inEditor} />
      <div id={inEditor || inDoc ? "kmenus" : "homeMenus"} data-doc-menus={inDoc ? docProvider!.editorName : undefined} className="flex gap-0.5 min-w-0 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" role="menubar" ref={barRef}>
        {menus.map((m, i) => {
          const isOpen = !!st && st.menu === i, at = m.title.toLowerCase().indexOf(m.mnemonic);
          return (
            <div className={cx("menu relative flex-none", isOpen && "open")} data-menu={m.title.toLowerCase()} data-menu-idx={i} key={m.title}>
              <button type="button" role="menuitem" aria-haspopup="true" aria-expanded={isOpen} tabIndex={-1}
                className={cx("border-0 py-1 px-2.5 rounded-sm text-ink hover:bg-paper hover:shadow-[inset_0_0_0_1px_var(--line)]", (isOpen || focus === i) ? "bg-paper shadow-[inset_0_0_0_1px_var(--line)]" : "bg-transparent")}
                onPointerDown={(ev) => { if (ev.button !== 0) return; ev.preventDefault(); if (isOpen) close(); else openMenu(i); }}
                onMouseEnter={() => { if (st && !isOpen) openMenu(i); else if (focus !== null && !st) setFocus(i); }}>
                {showKeys && at >= 0 ? <>{m.title.slice(0, at)}<u>{m.title.charAt(at)}</u>{m.title.slice(at + 1)}</> : m.title}
              </button>
              {isOpen && st ? <Panel nodes={m.nodes} depth={0} anchor={titleRect(i)} parentPanel={none} sel={st.sel} open={st.open} c={ctxFor(i)} onHover={onHover} onEnterPanel={onEnterPanel} onRun={run} onOpenSub={onOpenSub} /> : null}
            </div>
          );
        })}
      </div>
      {inProject && project ? (
        <>
          <span className="name ml-3.5 font-semibold min-w-0 truncate max-[700px]:hidden" id="projName" title={project.name}>{project.name}</span>
          <span className={cx("pill", role, "ml-1.5 flex-none max-[700px]:hidden")} id="roleChip">{role || "guest"}</span>
          {branch ? <button type="button" className="pill info ml-1.5 flex-none max-w-48 truncate bg-transparent cursor-pointer max-[700px]:hidden" id="branchChip" title={`You are on the branch "${branch}", not the main line. Click for branches.`}
            onClick={() => dispatch({ type: "versions", cmd: "dialog", dialog: { kind: "branches" } })}>branch: {branch}</button> : null}
        </>
      ) : null}
      <div className="spacer flex-1" />
      <button type="button" id="paletteBtn" className="mr-2 flex-none inline-flex items-center gap-1.5 h-5 pl-1.5 pr-1 rounded-sm border border-line bg-panel text-ink-3 text-xs cursor-pointer hover:border-line-2 hover:text-ink max-[700px]:hidden"
        title={inEditor || inDoc ? "Search commands and docs" : "Search the docs"} onClick={() => { close(); setPalette(true); }}>
        <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" strokeWidth="2" /><path d="m16 16 4.5 4.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
        <span>Search</span><span className="kbd">{IS_MAC ? "⌘K" : "Ctrl+K"}</span>
      </button>
      <CommandPalette open={palette} onClose={() => setPalette(false)} commands={commands} editorName={inDoc ? docProvider!.editorName : inEditor ? (fpEdit ? "footprint editor" : editor === "sch" ? "schematic" : "board") : null} />
      {inEditor && project ? <AttentionPills /> : null}
      {(inEditor || inDoc) && project ? <ShareButton /> : null}
      {inEditor && project ? <ChatButton /> : null}
      {inProject ? (
        <a id="aiConnect" className="ai-connect" href="/connect" target="_blank" rel="noopener" title="Design with AI: connect any AI model or service that speaks MCP (Claude, ChatGPT, Gemini, Copilot, Cursor, your own) to this project. It edits here live, with its own cursor.">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" /><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" /></svg>
          AI
        </a>
      ) : null}
      <div className="user flex flex-none items-center gap-2 text-ink-2 min-w-0" id="userBox">
        {me ? (
          <>
            {me.avatarUrl ? <img className="w-5 h-5 rounded-full" src={me.avatarUrl} alt="" /> : null}
            <span className="max-[800px]:hidden">{me.name || me.login}</span>
            {!inProject ? <button type="button" className="btn sm" id="logoutBtn" onClick={() => window.CollabHome?.signOut()}>Log out</button> : null}
          </>
        ) : <a className="btn sm" id="signinBtn" href={`/signin?next=${next}`}>Sign in</a>}
      </div>
    </div>
  );
}

/* Things waiting on the person (editor/attention.ts): the schematic is ahead of the board, or GitHub has changes the
   editor could not pull by itself.  A red pill that pulses until it is dealt with; a click runs what clears it. */
const ATTENTION_PILLS: { id: string; label: string; action: string }[] = [
  { id: "githubPull", label: "Changes to pull", action: "github" },
];
function AttentionPills() {
  const attention = useApp((s) => s.attention);
  if (!attention) return null;
  const shown = ATTENTION_PILLS.filter((p) => attention[p.id]);
  if (!shown.length) return null;
  return (
    <>
      {shown.map((p) => (
        <button key={p.id} type="button" id={"attn-" + p.id} title={attention[p.id]} onClick={() => dispatch({ type: "action", id: p.action })}
          className="attn-pill mr-2 flex-none inline-flex items-center gap-1.5 h-5 px-2 rounded-full border border-err text-err bg-transparent text-xs font-semibold cursor-pointer max-[700px]:px-1.5">
          <span className="w-2 h-2 rounded-full bg-err animate-pulse" aria-hidden="true" />
          <span className="max-[900px]:hidden">{p.label}</span>
        </button>
      ))}
    </>
  );
}
