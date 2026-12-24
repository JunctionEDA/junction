// DesignBlocks.tsx — the Design Blocks pane (DESIGN_BLOCK_PANE with PANEL_DESIGN_BLOCK_CHOOSER, common/widgets;
// SCH_DESIGN_BLOCK_PANE / PCB_DESIGN_BLOCK_PANE): the library tree's filter row, the tree with "-- Recently Used --"
// first, the selected block's details (DESIGN_BLOCK_TREE_MODEL_ADAPTER::GenerateInfo) over its preview, and the
// placement checkboxes ("Place repeated copies", "Place as group", "Place as sheet" on the schematic, "Keep
// annotations").  A double-click or Enter on a block places it (placeDesignBlock); the right-click menu is the
// pane's CONDITIONAL_MENU (library/design-blocks.ts designBlockTreeMenu).  The model is
// web/domains/pcb/editor/design-blocks.ts (window.KcDesignBlocks).
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useApp } from "../../store";
import { cx } from "../../util";
import { menuMeta } from "../../../domains/pcb/menuspec";

/** Junction's own entries of the tree menu, which KiCad's action table has no label for. */
const JUNCTION_LABELS: Record<string, string> = { designBlockRevisions: "Revision History...", shareDesignBlockPublicly: "Add to My Library...", browsePublicDesignBlocks: "Browse Public Design Blocks...", saveAsBlock: "Save Selection as Block..." };
import { ContextMenu, Twist, type MenuAt, type MenuItem } from "./widgets";
import { libTreeFilter, loadSortMode, type LibTreeFilter } from "../libtree-filter";
import { filterItems, libraryScore, sortLibraries, type SortMode } from "../../../domains/pcb/library/libtree";
import { designBlockTreeMenu, parseDbLibId } from "../../../domains/pcb/library/design-blocks";
import { renderDesignBlockPreview } from "../../../domains/pcb/library/preview";
import type { DesignBlocksApi, DbPaneState } from "../../../domains/pcb/editor/design-blocks";

const RECENT = "-- Recently Used --";
const EMPTY: DbPaneState = { editor: "sch", libs: [], history: [], current: null, opts: { repeated: false, group: true, sheet: false, keep: false }, loading: false, info: "", version: 0 };
const api = (): DesignBlocksApi | null => (window as unknown as { KcDesignBlocks?: DesignBlocksApi }).KcDesignBlocks || null;
function subscribe(fn: () => void): () => void {
  const a = api(); if (a) return a.subscribe(fn);
  const ready = (): void => fn(); window.addEventListener("kc-designblocks-ready", ready);
  return () => window.removeEventListener("kc-designblocks-ready", ready);
}
const snapshot = (): DbPaneState => { const a = api(); return a ? a.get() : EMPTY; };

const TIPS = {
  repeated: "Place copies of the design block on subsequent clicks.",
  group: "Place the design block as a group.",
  sheet: "Place the design block as a new sheet.",
  keepSch: "Preserve reference designators in the source schematic. Otherwise, clear then reannotate according to settings.",
  keepPcb: "Preserve reference designators in the source layout. Otherwise, clear them.",
};

interface Row { lib: string; name?: string; id: string; desc: string; recent?: boolean }
function ProjectBlocks() {
  const m = useSyncExternalStore(subscribe, snapshot);
  const hasSelection = useApp((s) => s.selection.ids.length > 0);
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<SortMode>(() => loadSortMode("designblocks"));
  const [flipped, setFlipped] = useState<Set<string>>(() => new Set());
  const [forced, setForced] = useState<boolean | null>(null);
  const q = filter.trim().toLowerCase();
  useEffect(() => { const a = api(); if (a) a.refresh(); }, []);
  // the history list first, then the libraries (pinned first, LIB_TREE_NODE::Compare), each filtered by the search
  const shown = useMemo(() => {
    const libs = m.libs.map((l) => ({ name: l.nick, descr: l.descr, pinned: l.pinned, items: l.blocks.map((b) => ({ name: b.name, desc: b.desc, keywords: b.keywords, lib: l.nick })) }));
    const rows = libs.map((l) => ({ ...l, items: filterItems(l.items, q, sort), ...libraryScore(l.items, q), rank: 0 })).filter((l) => !q || l.items.length || l.name.toLowerCase().includes(q));
    const sorted = sortLibraries(rows, q, sort);
    const all = new Map(m.libs.flatMap((l) => l.blocks.map((b) => [l.nick + ":" + b.name, b] as const)));
    const hist = m.history.map((id) => { const b = all.get(id); const p = parseDbLibId(id); return b ? { name: b.name, desc: b.desc, keywords: b.keywords, lib: p.lib } : null; }).filter(Boolean) as { name: string; desc: string; keywords: string; lib: string }[];
    const recent = q ? filterItems(hist, q, "best") : hist;
    return { recent, libs: sorted };
  }, [m.libs, m.history, q, sort]);
  const isOpen = (name: string, hasCurrent: boolean): boolean => { const base = forced !== null ? forced : (hasCurrent || !!q || name === RECENT); return base ? !flipped.has(name) : flipped.has(name); };
  const toggle = (name: string): void => { const n = new Set(flipped); if (n.has(name)) n.delete(name); else n.add(name); setFlipped(n); };
  const filterHost = useRef<HTMLDivElement | null>(null), filterApi = useRef<LibTreeFilter | null>(null), keyRef = useRef<(ev: KeyboardEvent) => void>(() => undefined);
  useEffect(() => {
    const host = filterHost.current; if (!host || filterApi.current) return;
    const f = libTreeFilter({ key: "designblocks", id: "dbFilter", onText: (t) => { setFilter(t); setFlipped(new Set()); setForced(null); }, onSort: (s) => setSort(s),
      expandAll: () => { setFlipped(new Set()); setForced(true); }, collapseAll: () => { setFlipped(new Set()); setForced(false); }, onKey: (ev) => keyRef.current(ev) });
    filterApi.current = f; host.replaceChildren(f.el);
  }, []);
  // the rows as the keyboard walks them
  const visible: Row[] = [];
  const curLib = m.current ? parseDbLibId(m.current).lib : "";
  if (shown.recent.length) { visible.push({ lib: RECENT, id: "", desc: "" }); if (isOpen(RECENT, false)) for (const b of shown.recent) visible.push({ lib: b.lib, name: b.name, id: b.lib + ":" + b.name, desc: b.desc, recent: true }); }
  for (const l of shown.libs) { visible.push({ lib: l.name, id: l.name + ":", desc: l.descr }); if (isOpen(l.name, curLib === l.name)) for (const b of l.items) visible.push({ lib: l.name, name: b.name, id: l.name + ":" + b.name, desc: b.desc || "" }); }
  const select = (id: string | null): void => { const a = api(); if (a) a.select(id); };
  const choose = (id: string): void => { const a = api(); if (a) a.choose(id); };
  const onKey = (ev: React.KeyboardEvent | KeyboardEvent, fromFilter = false): void => {
    if (!visible.length) return;
    const i = visible.findIndex((r) => r.id && r.id === m.current), row = i >= 0 ? visible[i] : null;
    const go = (j: number): void => { const r = visible[Math.max(0, Math.min(visible.length - 1, j))]; select(r.id || null); };
    if (ev.key === "ArrowDown") go(i + 1);
    else if (ev.key === "ArrowUp") go(i < 0 ? 0 : i - 1);
    else if ((ev.code === "NumpadAdd" || (!fromFilter && ev.key === "ArrowRight")) && row && !row.name) { if (!isOpen(row.lib, curLib === row.lib)) toggle(row.lib); }
    else if ((ev.code === "NumpadSubtract" || (!fromFilter && ev.key === "ArrowLeft")) && row && !row.name) { if (isOpen(row.lib, curLib === row.lib)) toggle(row.lib); }
    else if (ev.key === "Enter" && row) { if (row.name) choose(row.id); else toggle(row.lib); }
    else return;
    ev.preventDefault();
  };
  keyRef.current = (ev: KeyboardEvent) => onKey(ev, true);
  // the preview of the current block (PANEL_DESIGN_BLOCK_CHOOSER::displaySelectedDesignBlock)
  const canvas = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const c = canvas.current, a = api(); if (!c || !a) return;
    let live = true;
    const ctx = c.getContext("2d"); if (ctx) ctx.clearRect(0, 0, c.width, c.height);
    if (m.current && parseDbLibId(m.current).name) void a.text(m.current).then((t) => { if (live && t && canvas.current) renderDesignBlockPreview(canvas.current, t.kind, t.text); });
    return () => { live = false; };
  }, [m.current, m.version]);
  const [menu, setMenu] = useState<MenuAt | null>(null);
  const showMenu = (ev: React.MouseEvent, row: Row | null): void => {
    ev.preventDefault(); ev.stopPropagation();
    if (row && row.id) select(row.id);
    const isLib = !!row && !row.name && row.lib !== RECENT, isDb = !!row && !!row.name;
    const lib = isLib ? m.libs.find((l) => l.nick === row!.lib) : null;
    const ids = designBlockTreeMenu(m.editor, { isLibrary: isLib, isDesignBlock: isDb, pinned: !!(lib && lib.pinned), hasSelection, revisions: !!(m as { online?: boolean }).online });
    const a = api();
    const items: MenuItem[] = ids.map((id): MenuItem => (id === "-" ? "-" : { label: (menuMeta(m.editor, id) || { label: JUNCTION_LABELS[id] || id }).label, icon: (menuMeta(m.editor, id) || { icon: undefined }).icon || undefined, run: () => { if (a) a.run(id); } }));
    setMenu({ x: ev.clientX, y: ev.clientY, items });
  };
  const opt = (k: "repeated" | "group" | "sheet" | "keep", label: string, tip: string) => (
    <label className="flex items-center gap-1.5 whitespace-nowrap" title={tip}>
      <input type="checkbox" data-k={"db-" + k} checked={m.opts[k]} onChange={(ev) => { const a = api(); if (a) a.setOpt(k, ev.target.checked); }} />{label}
    </label>
  );
  const nodeCls = "node flex items-center h-[20px] pr-1.5 cursor-default whitespace-nowrap hover:bg-panel cur:bg-sel";
  return (
    <div className="kbody flex flex-col min-h-0 flex-auto bg-paper text-sm" id="designBlocksPane">
      <div className="flex-none" ref={filterHost} />
      <div className="ktree overflow-auto min-h-0 flex-auto py-1 outline-none" id="dbTree" tabIndex={0} onKeyDown={onKey} onContextMenu={(ev) => showMenu(ev, null)}>
        {visible.length ? null : <div className="px-2 py-1 text-ink-3">{m.loading ? "Loading…" : m.libs.length ? "No matches" : "No design block libraries. Preferences > Manage Design Block Libraries... adds one."}</div>}
        {visible.map((r) => {
          const lib = !r.name;
          return (
            <div key={(r.recent ? "r:" : "") + (r.id || r.lib)} className={cx(nodeCls, !!r.id && m.current === r.id && !(r.recent && lib) && "cur")} style={{ paddingLeft: lib ? 4 : 18 }}
              data-db={r.name ? r.id : undefined} data-dblib={lib ? r.lib : undefined} title={r.name ? r.id : r.desc || r.lib}
              onClick={() => (r.id ? select(r.id) : undefined)} onDoubleClick={() => (r.name ? choose(r.id) : toggle(r.lib))} onContextMenu={(ev) => showMenu(ev, r)}>
              {lib ? <Twist open={isOpen(r.lib, curLib === r.lib)} leaf={false} onToggle={() => toggle(r.lib)} /> : <Twist open={false} leaf onToggle={() => undefined} />}
              <span className="flex-none">{lib ? ((m.libs.find((l) => l.nick === r.lib)?.pinned ? "☆ " : "") + r.lib) : r.name}</span>
              {r.desc ? <span className="ml-2 min-w-0 overflow-hidden text-ellipsis text-ink-3">{r.desc}</span> : null}
            </div>
          );
        })}
      </div>
      <div className="flex-none border-t border-line max-h-[120px] overflow-auto px-2 py-1 text-xs" id="dbDetails" dangerouslySetInnerHTML={{ __html: m.info }} />
      <div className="flex-none h-[160px] border-t border-line bg-paper"><canvas ref={canvas} id="dbPreview" className="block w-full h-full" /></div>
      <div className="flex-none flex flex-wrap gap-x-3 gap-y-1 px-2 py-1.5 border-t border-line" id="dbOptions">
        {opt("repeated", "Place repeated copies", TIPS.repeated)}
        {opt("group", "Place as group", TIPS.group)}
        {m.editor === "sch" ? opt("sheet", "Place as sheet", TIPS.sheet) : null}
        {opt("keep", "Keep annotations", m.editor === "sch" ? TIPS.keepSch : TIPS.keepPcb)}
      </div>
      <ContextMenu at={menu} onClose={() => setMenu(null)} />
    </div>
  );
}

// ---------------------------------------------------------------- Junction: the Library tab
// The person's own blocks (and their teams') and the Community's (everybody's public ones and Junction's starter
// blocks), from /api/library (src/library.rs).  Select to preview, double-click or Use to add the block to this
// project's library and place it: in the schematic it carries its board layout to Update PCB.
interface LibRow { id: string; name: string; description: string; owner: string; official?: boolean; has_sch: boolean; has_pcb: boolean; parts: number; mine: boolean }
async function getJson<T>(url: string): Promise<T> { const r = await fetch(url, { credentials: "same-origin" }); if (!r.ok) throw new Error(String(r.status)); return r.json() as Promise<T>; }
function LibraryTab({ editor }: { editor: "sch" | "pcb" }) {
  const signedIn = useApp((s) => !!s.me);
  const [q, setQ] = useState(""), [mine, setMine] = useState<LibRow[]>([]), [community, setCommunity] = useState<LibRow[]>([]);
  const [cur, setCur] = useState<LibRow | null>(null), [busy, setBusy] = useState(true), [err, setErr] = useState("");
  useEffect(() => {
    let live = true; setBusy(true);
    const t = setTimeout(() => {
      const qs = (scope: string) => `/api/library?scope=${scope}&kind=blocks&limit=200${q.trim() ? "&q=" + encodeURIComponent(q.trim()) : ""}`;
      Promise.all([signedIn ? getJson<{ items: LibRow[] }>(qs("mine")).catch(() => ({ items: [] })) : Promise.resolve({ items: [] as LibRow[] }), getJson<{ items: LibRow[] }>(qs("community"))])
        .then(([a, b]) => { if (!live) return; const own = new Set(a.items.map((x) => x.id)); setMine(a.items); setCommunity(b.items.filter((x) => !own.has(x.id))); setErr(""); setBusy(false); },
          () => { if (live) { setErr("The Library could not be reached."); setBusy(false); } });
    }, q ? 200 : 0);
    return () => { live = false; clearTimeout(t); };
  }, [q, signedIn]);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const c = canvas.current; if (!c) return; let live = true;
    const g = c.getContext("2d"); if (g) g.clearRect(0, 0, c.width, c.height);
    if (cur) void getJson<{ sch: string | null; pcb: string | null }>(`/api/public/design-blocks/${cur.id}`).then((b) => {
      const kind = editor === "pcb" && b.pcb ? "pcb" : b.sch ? "sch" : "pcb", text = kind === "sch" ? b.sch : b.pcb;
      if (live && text && canvas.current) renderDesignBlockPreview(canvas.current, kind, text);
    }, () => undefined);
    return () => { live = false; };
  }, [cur, editor]);
  const use = (r: LibRow): void => { const a = api(); if (a) a.useLibraryBlock(r.id); };
  const row = (r: LibRow) => (
    <div key={r.id} className={cx("node flex items-center h-[20px] px-2 cursor-default whitespace-nowrap hover:bg-panel cur:bg-sel", cur && cur.id === r.id && "cur")} data-libblock={r.id}
      title={r.description || r.name} onClick={() => setCur(r)} onDoubleClick={() => use(r)}>
      <span className="flex-none">{r.name}</span>
      <span className="ml-2 min-w-0 overflow-hidden text-ellipsis text-ink-3">{r.has_sch && r.has_pcb ? "schematic + layout" : r.has_pcb ? "layout" : "schematic"}{r.official ? " · Junction" : r.mine ? "" : " · " + r.owner}</span>
    </div>
  );
  const head = (t: string) => <div className="px-2 pt-1.5 pb-0.5 text-xs font-semibold text-ink-3 uppercase tracking-wide">{t}</div>;
  return (
    <div className="flex flex-col min-h-0 flex-auto" id="dbLibraryTab">
      <div className="flex-none p-1.5"><input type="search" className="w-full" placeholder="Search blocks" aria-label="Search the Library" value={q} onChange={(e) => setQ(e.target.value)} id="dbLibrarySearch" /></div>
      <div className="ktree overflow-auto min-h-0 flex-auto pb-1 outline-none" tabIndex={0}
        onKeyDown={(ev) => { const all = mine.concat(community); const i = cur ? all.findIndex((x) => x.id === cur.id) : -1;
          if (ev.key === "ArrowDown") { setCur(all[Math.min(all.length - 1, i + 1)] || null); ev.preventDefault(); }
          else if (ev.key === "ArrowUp") { setCur(all[Math.max(0, i - 1)] || null); ev.preventDefault(); }
          else if (ev.key === "Enter" && cur) { use(cur); ev.preventDefault(); } }}>
        {err ? <div className="px-2 py-1 text-ink-3">{err}</div> : null}
        {signedIn && mine.length ? <>{head("My Library")}{mine.map(row)}</> : null}
        {community.length ? <>{head("Community")}{community.map(row)}</> : null}
        {!busy && !err && !mine.length && !community.length ? <div className="px-2 py-1 text-ink-3">{q ? "No blocks match." : "No blocks yet."}</div> : null}
        {busy && !mine.length && !community.length ? <div className="px-2 py-1 text-ink-3">Loading…</div> : null}
      </div>
      <div className="flex-none border-t border-line max-h-[90px] overflow-auto px-2 py-1 text-xs">{cur ? <><b>{cur.name}</b>{cur.parts ? ` · ${cur.parts} parts` : ""}<div className="text-ink-3 whitespace-pre-wrap">{cur.description || "No description."}</div></> : <span className="text-ink-3">Select a block to preview it. Double-click places it{editor === "sch" ? "; its board layout follows on Update PCB." : "."}</span>}</div>
      <div className="flex-none h-[160px] border-t border-line bg-paper"><canvas ref={canvas} className="block w-full h-full" id="dbLibraryPreview" /></div>
      <div className="flex-none flex gap-2 px-2 py-1.5 border-t border-line">
        <button type="button" className="btn sm primary" disabled={!cur} onClick={() => cur && use(cur)} id="dbLibraryUse">Use in This Project</button>
        <a className="btn sm ml-auto" href="/library" target="_blank" rel="noreferrer">Open Library</a>
      </div>
    </div>
  );
}

/** The Design Blocks pane: the project's own libraries (KiCad's chooser) and, ours, the Library. */
export function DesignBlocksPane() {
  const m = useSyncExternalStore(subscribe, snapshot);
  const [tab, setTab] = useState<"project" | "library">(() => (localStorage.getItem("kui.designBlocks.tab") === "library" ? "library" : "project"));
  const pick = (t: "project" | "library"): void => { setTab(t); try { localStorage.setItem("kui.designBlocks.tab", t); } catch { /* private window */ } };
  const tabCls = (on: boolean) => cx("flex-1 h-[24px] border-0 border-b-2 bg-transparent text-sm", on ? "border-ink text-ink font-semibold" : "border-transparent text-ink-3 hover:text-ink");
  return (
    <div className="flex flex-col min-h-0 flex-auto bg-paper">
      <div className="flex-none flex border-b border-line" role="tablist" aria-label="Design blocks">
        <button type="button" role="tab" aria-selected={tab === "project"} className={tabCls(tab === "project")} onClick={() => pick("project")} id="dbTabProject">This Project</button>
        <button type="button" role="tab" aria-selected={tab === "library"} className={tabCls(tab === "library")} onClick={() => pick("library")} id="dbTabLibrary">Library</button>
      </div>
      {tab === "project" ? <ProjectBlocks /> : <LibraryTab editor={m.editor} />}
    </div>
  );
}
