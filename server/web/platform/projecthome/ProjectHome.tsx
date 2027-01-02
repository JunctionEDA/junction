// ProjectHome.tsx — the Home tab of an open project: everything the project holds, in one place.
//
//   · what you can make (a PCB, a part studio, an assembly), large while the project is empty and a row of
//     buttons afterwards;
//   · the file tree: every element and every file in its folder, with its kind, picture, when it last changed and
//     who changed it.  A PCB opens to show its own files (sheets, board, libraries);
//   · search, sort, new folder, import; drag a row onto a folder to move it; drop files to import them
//     (a STEP file becomes a part studio, KiCad files become a PCB or join the one they are dropped on);
//   · who else is in the project, and on which tab.
//
// It is laid out as the projects window is (web/platform/home, home.css `hp-`): the sheet with its grid dots, a
// card for each element (picture, name, kind, who changed it last) and under them the file tree in one bordered
// list.  The layout switch shows the cards and the files, or the files alone; the choice is this browser's.
//
// The rows are built by elements.ts treeRows (pure, tested); every action is one of actions.ts, the same ones the
// tab bar runs.  The shell opens this like any tab: it registers itself as the editor of the "@home" view
// (web/platform/documents/host.ts) and reads the project from the app's store, so it follows the list live.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { DOCUMENT_KINDS, KIND_SUMMARY, PCB_ELEMENT, documentKind, isCadDocType, type ElementTint } from "../../domains/registry";
import { CAD_OFF_NOTE, cadEnabled } from "../../shared/cad";
import { askConfirm } from "../../shared/components/msgbox";
import { Select } from "../../shared/components/Select";
import { dispatch, useApp, type DocEntry } from "../../shared/store";
import { cx } from "../../shared/util";
import { registerDocumentEditor } from "../documents/host";
import { Avatar, Ic, Menu, ago, toast, type MenuAt, type MenuEntry } from "../home/ui";
import { filesFromDrop } from "../home/UploadDialog";
import {
  createElement, creatables, deleteElement, deleteFile, duplicateElement, duplicateFile, fileIsLoose, importFiles, moveElement, moveFile, newFolder,
  pickFiles, relocateFolder, removeFolder, renameElement, renameFile, TRASH_NOTE, type IncomingFile, type ShellContext,
} from "../doctabs/actions";
import { askName } from "../doctabs/askname";
import { fetchFiles, type ProjectFile } from "../doctabs/api";
import { Attention, Glyph, TAB_PEOPLE_MAX, folderMenu } from "../doctabs/DocTabs";
import { boardLinks, boardsUsedBy, builtOf, relationsOf, staleBoards, usesText } from "../doctabs/boardlinks";
import { FOLDER_ICON, elementOfTab, fileKind, foldersOf, nameProblem, pcbViewOf, treeRows, type ProjectElement, type TreeRow } from "../doctabs/elements";
import { baseOf, dirOf, inDir, pcbOfDoc, pcbsOf } from "../doctabs/pcbs";
import { initialOf, namesOf, type RoomMember } from "../doctabs/roomapi";
import { TransferDialog } from "../doctabs/TransferDialog";
import { elementSubject, fileSubject, folderSubject, type TransferSubject } from "../doctabs/transfer";
import { useProjectShell } from "../doctabs/useshell";
import { TrashDialog } from "./TrashDialog";

type El = ProjectElement<DocEntry>;
type Row = TreeRow<DocEntry>;
type Sort = "name" | "kind" | "modified";
/** "cards": the elements as cards, then the files; "list": the files alone (every element is in them too). */
type Layout = "cards" | "list";
const LAYOUT_KEY = "kui.home.layout";
const readLayout = (): Layout => { try { return localStorage.getItem(LAYOUT_KEY) === "list" ? "list" : "cards"; } catch (e) { return "cards"; } };
const TINT: Record<ElementTint, string> = { wire: "text-wire", teal: "text-teal", copper: "text-copper", warn: "text-warn" };
const BTN0 = "appearance-none border-0 bg-transparent p-0 m-0 ";
const size = (n: number | null | undefined): string => (n == null ? "" : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} kB` : `${(n / 1048576).toFixed(1)} MB`);
const OPEN_KEY = (projectId: string): string => "kui.home.open." + projectId;

/** Where somebody is, in words: "Home", "Motor driver · Board", "Lid". */
function whereabouts(m: RoomMember, elements: readonly El[]): string {
  if (!m.tab) return "in the project";
  if (m.tab === "home") return "Home";
  const e = elementOfTab(elements, m.tab);
  if (!e) return "in the project";
  const v = e.pcb ? pcbViewOf(e.pcb, m.tab) : null;
  return v ? `${e.name} · ${v === "bom" ? "BOM" : v === "board" ? "Board" : "Schematic"}` : e.name;
}

export function ProjectHome() {
  const shell = useProjectShell();
  const { projectId, name, docs, elements, room, canEdit, canCopy, ctx, tick } = shell;
  const me = useApp((s) => s.me);
  const history = useApp(s => s.versions.view);
  const saved = useApp(s => s.versions.list.find(v => v.id === s.versions.view?.versionId));
  const cad = useApp(cadEnabled);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<Sort>("name");
  const [desc, setDesc] = useState(false);
  const [layout, setLayout] = useState<Layout>(readLayout);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [sel, setSel] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ at: MenuAt; items: MenuEntry[]; title?: string } | null>(null);
  const [trash, setTrash] = useState(false);
  const [transfer, setTransfer] = useState<TransferSubject | null>(null);   // what the "to another project" dialog is open for
  const [files, setFiles] = useState<Map<string, ProjectFile>>(new Map());
  const [note, setNote] = useState<string | null>(null);
  const [dropOn, setDropOn] = useState<string | null>(null);     // a row id, or "" for the whole page
  const [drag, setDrag] = useState<{ id: string; over: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const body = useRef<HTMLDivElement>(null);

  // which folders and PCBs are open is this browser's own, per project; a small project starts with everything open
  useEffect(() => {
    if (!projectId) return;
    try { const saved = localStorage.getItem(OPEN_KEY(projectId)); if (saved) { setOpen(new Set(JSON.parse(saved) as string[])); return; } } catch (e) { /* private window */ }
    setOpen(new Set(foldersOf(docs, elements, shell.emptyFolders).map((f) => "folder:" + f)));
  }, [projectId]);
  const toggle = (id: string) => {
    const next = new Set(open); if (next.has(id)) next.delete(id); else next.add(id);
    setOpen(next); if (projectId) try { localStorage.setItem(OPEN_KEY(projectId), JSON.stringify(Array.from(next))); } catch (e) { /* private window */ }
  };

  // sizes, and when and by whom each file last changed: asked for when the tab opens and whenever the list was read again
  useEffect(() => {
    if (!projectId) return;
    let live = true;
    fetchFiles(projectId).then((list) => { if (live) setFiles(new Map(list.map((f) => [f.docId, f]))); }).catch(() => {});
    return () => { live = false; };
  }, [projectId, tick, docs.length]);

  // which board each part studio and assembly uses (boardlinks.ts, the tab bar reads the same)
  const links = useSyncExternalStore(boardLinks.subscribe, boardLinks.get);
  useEffect(() => { if (projectId) void boardLinks.refresh(projectId); }, [projectId, tick, docs.length]);
  const usesOfEl = (e: El | undefined): string => (e && !e.pcb ? usesText(e.key, elements, links.uses) : "");
  const staleOfEl = (e: El | undefined): boolean => !!e && e.type === "part_studio" && staleBoards(e.key, boardsUsedBy(e.key, links.uses), links.updatedAt, builtOf(e.key)).length > 0;

  const modified = useMemo(() => new Map(Array.from(files.values()).map((f) => [f.docId, f.updatedAt ? Date.parse(f.updatedAt) : 0])), [files]);
  const rows = useMemo(() => treeRows(docs, elements, { open, filter: q, sort, desc, modified, emptyFolders: shell.emptyFolders }), [docs, elements, open, q, sort, desc, modified, shell.emptyFolders]);
  const folders = useMemo(() => foldersOf(docs, elements, shell.emptyFolders), [docs, elements, shell.emptyFolders]);
  const pcbs = useMemo(() => pcbsOf(docs, name), [docs, name]);
  // the cards: what the search finds among the elements, in the order the list is sorted by
  const cards = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const at = (e: El): number => Math.max(0, ...(e.pcb ? e.pcb.docs : [e.doc!]).map((d) => modified.get(d.docId) || 0));
    const rank = (e: El): number => (e.pcb ? 0 : 1 + DOCUMENT_KINDS.findIndex((k) => k.docType === e.type));
    const byName = (a: El, b: El): number => a.name.localeCompare(b.name, undefined, { numeric: true });
    const list = elements.filter((e) => (cad || !isCadDocType(e.type)) && (!needle || e.name.toLowerCase().includes(needle)));
    list.sort((a, b) => (sort === "modified" ? at(b) - at(a) : sort === "kind" ? rank(a) - rank(b) : 0) || byName(a, b));
    const ordered = desc ? list.reverse() : list;
    if (sort !== "name") return ordered;
    // by name: the part studios and assemblies built round a board stand right after its PCB, as in the tab bar
    const { owners } = relationsOf(elements, links.uses);
    const out = ordered.filter((e) => !owners.has(e.key) || !ordered.some((x) => x.key === owners.get(e.key)));
    for (let i = out.length - 1; i >= 0; i--) if (out[i].pcb) out.splice(i + 1, 0, ...ordered.filter((c) => owners.get(c.key) === out[i].key));
    return out;
  }, [elements, cad, q, sort, desc, modified, links.uses]);

  if (!projectId || !ctx) return null;
  const run = async (what: () => Promise<unknown>) => { setBusy(true); try { await what(); } finally { setBusy(false); } };
  const kinds = creatables(KIND_SUMMARY, cad);
  const empty = elements.length === 0;
  // what has a tab for this person: a part studio or an assembly only with Mechanical CAD on (they are listed below either way)
  const tabCount = cad ? elements.length : elements.filter((e) => !isCadDocType(e.type)).length;
  const cadOff = (e: El | undefined): boolean => !cad && !!e && isCadDocType(e.type);
  const fileCount = docs.filter((d) => d.docType !== "project_shell").length;

  // ---- what a row is, and what can be done with it
  const latest = (r: Row): ProjectFile | undefined => {
    const ids = r.kind === "folder" ? docs.filter((d) => inDir(d.path, r.path)).map((d) => d.docId) : r.element && r.element.pcb ? r.element.pcb.docs.map((d) => d.docId) : r.doc ? [r.doc.docId] : [];
    let best: ProjectFile | undefined;
    for (const id of ids) { const f = files.get(id); if (f && f.updatedAt && (!best || f.updatedAt > best.updatedAt!)) best = f; }
    return best;
  };
  const bytesOf = (r: Row): number | null => {
    if (r.kind === "file" || (r.element && !r.element.pcb)) return files.get(r.doc!.docId)?.bytes ?? null;
    const list = r.kind === "folder" ? docs.filter((d) => inDir(d.path, r.path)) : r.element!.pcb!.docs;
    return list.length ? list.reduce((n, d) => n + (files.get(d.docId)?.bytes || 0), 0) : null;
  };
  const openRow = (r: Row) => {
    if (r.kind === "folder") { toggle(r.id); return; }
    if (r.element) { const e = r.element; dispatch({ type: "openDoc", docId: e.pcb ? (e.pcb.schematic || e.pcb.boards[0] || { docId: "bom:" + e.key }).docId : e.key }); return; }
    const d = r.doc!;
    if (d.docType === "kicad_sch" || d.docType === "kicad_pcb" || documentKind(d.docType)?.bundle) { dispatch({ type: "openDoc", docId: d.docId }); return; }
    toast(`${baseOf(d.path)} has no editor of its own here. Download it, or open the PCB it belongs to.`);
  };
  const rowOf = (e: El): Row => ({ id: "el:" + e.key, kind: "element", name: e.name, path: e.folder, depth: 0, element: e, doc: e.doc });
  const linkDoc = (e: El): string => (e.pcb ? (e.pcb.schematic || e.pcb.boards[0] || { docId: e.key }).docId : e.key);
  const canOpen = (r: Row): boolean => r.kind !== "file" || r.doc!.docType === "kicad_sch" || r.doc!.docType === "kicad_pcb";
  const manageable = (r: Row): boolean => canEdit && (r.kind === "folder" || (r.kind === "element" ? r.element!.managed : fileIsLoose(r.doc!)));
  const download = (d: DocEntry) => { const a = document.createElement("a"); a.href = `/api/docs/${d.docId}/content`; a.download = baseOf(d.path); document.body.append(a); a.click(); a.remove(); };
  const makeFolder = async (parent: string, then?: (path: string) => void) => {
    const n = await askName("New folder", { label: parent ? `Folder name (in ${parent})` : "Folder name", ok: "Create", check: nameProblem });
    if (!n) return;
    const path = newFolder(ctx, parent, n, folders);
    if (!path) return;
    if (parent) setOpen((o) => new Set(o).add("folder:" + parent));
    if (then) then(path);
  };
  const moveTo = (r: Row, folder: string) => run(async () => {
    if (r.kind === "folder") await relocateFolder(ctx, r.path, (folder ? folder + "/" : "") + baseOf(r.path));
    else if (r.element) await moveElement(ctx, r.element, folder);
    else await moveFile(ctx, r.doc!, folder);
    if (folder) setOpen((o) => new Set(o).add("folder:" + folder));
  });
  const rename = (r: Row, to: string) => {
    setRenaming(null);
    const n = to.trim(); if (!n || n === r.name) return;
    void run(async () => {
      if (r.kind === "folder") await relocateFolder(ctx, r.path, (dirOf(r.path) ? dirOf(r.path) + "/" : "") + n);
      else if (r.element) await renameElement(ctx, r.element, n);
      else await renameFile(ctx, r.doc!, n);
    });
  };
  const remove = async (r: Row) => {
    const inside = r.kind === "folder" ? docs.filter((d) => inDir(d.path, r.path)).length : 0;
    const what = r.kind === "folder" ? (inside ? `The folder “${r.name}” and the ${inside} ${inside === 1 ? "file" : "files"} in it go` : "")
      : r.element && r.element.pcb ? `“${r.name}”, its schematic, board and libraries go` : `“${r.name}” goes`;
    const text = what ? `${what} to the project's trash, for everyone in this project. ${TRASH_NOTE}` : `The empty folder “${r.name}” is removed for everyone in this project.`;
    if (!(await askConfirm(`Delete ${r.name}?`, text, { ok: "Delete", danger: true }))) return;
    if (r.kind === "folder") removeFolder(ctx, r.path); else if (r.element) deleteElement(ctx, r.element); else deleteFile(ctx, r.doc!);
  };
  const duplicate = (r: Row) => run(async () => { if (r.element) await duplicateElement(ctx, r.element); else if (r.doc) await duplicateFile(ctx, r.doc); });
  const rowMenu = (r: Row, at: MenuAt) => {
    const can = manageable(r), here = r.kind === "folder" ? dirOf(r.path) : r.path;
    const items: MenuEntry[] = [];
    if (r.kind === "folder") items.push({ id: "open", label: open.has(r.id) ? "Close" : "Open", icon: "open", run: () => toggle(r.id) });
    else items.push({ id: "open", label: "Open", icon: "open", disabled: !canOpen(r), run: () => openRow(r) });
    if (r.kind === "folder" && canEdit) items.push(
      ...kinds.map((k): MenuEntry => ({ id: "new:" + k.type, label: k.type === PCB_ELEMENT.type ? "New PCB here" : `New ${k.title.toLowerCase()} here`, icon: "plus", run: () => { setOpen((o) => new Set(o).add(r.id)); void run(() => createElement(ctx, k.type, r.path)); } })),
      { id: "newfolder", label: "New folder here…", icon: "plus", run: () => void makeFolder(r.path) }, "-");
    if (canEdit) items.push(
      { id: "rename", label: "Rename", icon: "edit", disabled: !can, hint: can ? "F2" : "It moves with the PCB it belongs to", run: () => startRename(r) },
      { id: "duplicate", label: "Duplicate", icon: "copy", disabled: r.kind === "folder" || !can, run: () => void duplicate(r) },
      { id: "move", label: "Move to folder…", icon: "file", disabled: !can, run: () => setMenu({ at, title: `Move ${r.name} to`, items: folderMenu(folders.filter((f) => r.kind !== "folder" || (f !== r.path && !inDir(f, r.path))), here, (f) => void moveTo(r, f), () => void makeFolder("", (p) => void moveTo(r, p))) }) },
    );
    const subject = !canCopy ? null : r.kind === "folder" ? folderSubject(r.path, docs) : r.element ? elementSubject(r.element) : fileSubject(r.doc!);
    if (subject) items.push({ id: "transfer", label: canEdit ? "Copy or move to another project…" : "Copy to another project…", icon: "projects", run: () => setTransfer(subject) });
    if (!history && r.doc) items.push({ id: "download", label: "Download", icon: "download", run: () => download(r.doc!) });
    if (!history && r.element && r.element.pcb) items.push({ id: "zip", label: "Download the project (.zip)", icon: "download", run: () => { location.href = `/api/projects/${ctx.projectId}/archive`; } });
    if (r.kind !== "folder") items.push({ id: "link", label: "Copy link", icon: "link", disabled: !canOpen(r), run: () => { const id = r.element ? (r.element.pcb ? (r.element.pcb.schematic || r.element.pcb.boards[0] || { docId: r.element.key }).docId : r.element.key) : r.doc!.docId; void navigator.clipboard?.writeText(`${location.origin}/p/${ctx.projectId}/edit?doc=${id}`).then(() => toast("Link copied")); } });
    if (canEdit) items.push("-", { id: "delete", label: "Delete…", icon: "trash", danger: true, disabled: !can, run: () => void remove(r) });
    setMenu({ at, items, title: r.name });
  };

  // ---- files coming in: onto a folder or a PCB, or onto the page
  const bringIn = (list: IncomingFile[], onto: Row | null) => {
    if (!list.length) return;
    const pcb = onto && onto.element && onto.element.pcb && onto.element.pcb.dir ? onto.element.pcb : onto && onto.doc ? pcbOfDoc(pcbs, onto.doc.docId) : undefined;
    const into = pcb && pcb.dir ? pcb.dir : onto && onto.kind === "folder" ? onto.path : "";
    void run(() => importFiles(ctx, list, into, !!(pcb && pcb.dir), setNote));
  };
  const hasFiles = (ev: React.DragEvent) => Array.from(ev.dataTransfer.types || []).includes("Files");
  const dropRow = (ev: React.DragEvent): Row | null => {
    const el = (ev.target as HTMLElement).closest<HTMLElement>("[data-row-id]");
    const r = el ? rows.find((x) => x.id === el.dataset.rowId) : undefined;
    return r && (r.kind === "folder" || (r.element && r.element.pcb && r.element.pcb.dir)) ? r : null;
  };

  // ---- drag a row onto a folder (or onto the list's own ground: the project) to move it there
  const beginDrag = (r: Row, ev: React.PointerEvent) => {
    if (ev.button !== 0 || !manageable(r) || renaming || (ev.target as HTMLElement).closest("button, input, a")) return;
    const x0 = ev.clientX, y0 = ev.clientY; let moved = false;
    const target = (x: number, y: number): string | null => {
      const el = (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>("[data-row-id], [data-home-root]");
      if (!el) return null;
      if (el.dataset.homeRoot !== undefined) return "";
      const t = rows.find((row) => row.id === el.dataset.rowId);
      if (!t || t.id === r.id) return null;
      const folder = t.kind === "folder" ? t.path : t.path;   // onto a folder: into it; onto anything else: beside it
      if (r.kind === "folder" && (folder === r.path || inDir(folder, r.path))) return null;
      return folder;
    };
    const move = (m: PointerEvent) => {
      if (!moved && Math.hypot(m.clientX - x0, m.clientY - y0) < 6) return;
      moved = true; setDrag({ id: r.id, over: target(m.clientX, m.clientY) });
    };
    const up = (m: PointerEvent) => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", up);
      setDrag(null);
      if (!moved || m.type === "pointercancel") return;
      const to = target(m.clientX, m.clientY);
      const from = r.kind === "folder" ? dirOf(r.path) : r.path;
      if (to !== null && to !== from) void moveTo(r, to);
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up); window.addEventListener("pointercancel", up);
  };

  const others = room.members;
  const label = (k: { type: string; title: string }): string => (k.type === PCB_ELEMENT.type ? "New PCB" : `New ${k.title.toLowerCase()}`);
  const pickLayout = (l: Layout) => { setLayout(l); try { localStorage.setItem(LAYOUT_KEY, l); } catch (e) { /* private window */ } };
  // a rename happens in the element's row of the tree: the folders above it are opened so the row is there
  const startRename = (r: Row) => {
    const above = new Set(open); let dir = r.kind === "folder" ? dirOf(r.path) : r.path;
    while (dir) { above.add("folder:" + dir); dir = dirOf(dir); }
    setOpen(above); setRenaming(r.id);
  };

  const header = (
    <header className="hp-head">
      <div className="hp-head-title min-w-0 flex-1 !items-baseline !gap-3">
        <h1 className="truncate" data-home-title>{name}</h1>
        {empty ? null : <span className="flex-none font-mono text-xs text-ink-3" data-home-summary>{`${tabCount} ${tabCount === 1 ? "tab" : "tabs"} · ${fileCount} ${fileCount === 1 ? "file" : "files"}`}</span>}
      </div>
      <div className="flex flex-none flex-wrap items-center gap-x-4 gap-y-1 min-h-[22px]" data-home-people aria-label="People in this project">
        {others.length ? others.slice(0, 6).map((m) => (
          <span key={m.key} className="flex items-center gap-1.5" data-home-person={m.login} title={`${m.name} is on ${whereabouts(m, elements)}`}>
            <Person m={m} />
            <span className="font-mono text-xs text-ink-2 truncate max-w-48" data-home-where>{whereabouts(m, elements)}</span>
          </span>
        )) : <span className="font-mono text-xs text-ink-3">{room.live ? (me ? "Only you are here" : "") : ""}</span>}
        {others.length > 6 ? <span className="font-mono text-xs text-ink-3">+{others.length - 6}</span> : null}
      </div>
    </header>
  );

  const createCards = (
    <div className="grid gap-3 mb-6" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))" }} data-home-create="cards">
      {kinds.map((k) => (
        <button key={k.type} type="button" data-create={k.type} disabled={!canEdit || busy}
          className="appearance-none m-0 flex items-start gap-3 p-3 text-left rounded-md border border-solid border-line bg-panel text-ink hover:border-blue focus-visible:border-blue outline-none disabled:opacity-60"
          onClick={() => void run(() => createElement(ctx, k.type))}>
          <Glyph svg={k.icon} size={20} className={cx("mt-0.5", k.tint ? TINT[k.tint as ElementTint] : "text-ink-2")} />
          <span className="flex flex-col gap-0.5 min-w-0">
            <span className="font-semibold">{label(k)}</span>
            <span className="text-sm text-ink-2">{k.summary}</span>
          </span>
        </button>
      ))}
    </div>
  );

  const toolbar = canEdit ? (
    <div className="flex flex-none flex-wrap items-center gap-1.5 px-3 py-1.5 border-b border-line bg-bench" data-home-toolbar>
      {!empty ? kinds.map((k) => (
        <button key={k.type} type="button" className="btn" data-create={k.type} disabled={busy} title={k.summary} onClick={() => void run(() => createElement(ctx, k.type))}>
          <Glyph svg={k.icon} className={k.tint ? TINT[k.tint as ElementTint] : ""} />{label(k)}
        </button>
      )) : null}
      {!empty ? <i className="flex-none w-px h-4 mx-1 bg-line" aria-hidden="true" /> : null}
      <button type="button" className="btn" data-home-newfolder onClick={() => void makeFolder("")}><Glyph svg={FOLDER_ICON} />New folder</button>
      <button type="button" className="btn" data-home-import title={cad ? "A STEP file, KiCad files, libraries, 3D models" : "KiCad files, libraries, 3D models"} onClick={() => void pickFiles("", true).then((l) => bringIn(l, null))}><Glyph svg='<path d="M12 15.5V4.5M7.5 9L12 4.5 16.5 9M5 19.5h14"/>' />Import files</button>
      <button type="button" className="btn" data-home-import-folder title="A KiCad project folder becomes a PCB, with its sheets and libraries where they were" onClick={() => void pickFiles("", true, true).then((l) => bringIn(l, null))}><Glyph svg={FOLDER_ICON} />Import folder</button>
      <span className="flex-1" aria-hidden="true" />
      <button type="button" className="btn" data-home-trash title="Deleted documents: put one back or delete it forever" onClick={() => setTrash(true)}><Ic name="trash" />Trash</button>
    </div>
  ) : null;

  // search, sort and the two layouts, as the projects window has them (home.css .hp-tools)
  const tools = (
    <div className="hp-tools" data-home-tools>
      <label className="hp-search"><Ic name="search" />
        <input type="search" placeholder="Search this project" aria-label="Search this project" value={q} onChange={(ev) => setQ(ev.target.value)}
          onKeyDown={(ev) => { if (ev.key === "Escape" && q) { ev.preventDefault(); setQ(""); } }} data-home-search />
      </label>
      <div className="hp-tools-end">
        <Select className="hp-select" label="Sort by" value={sort} onChange={(v) => { const s = v as Sort; setSort(s); setDesc(false); }} data={{ "home-sort": "" }}
          options={[{ value: "name", label: "Name" }, { value: "kind", label: "Kind" }, { value: "modified", label: "Last modified" }]} />
        <button type="button" className={cx("btn !px-2", desc && "on")} aria-label={desc ? "Reversed order" : "Usual order"} aria-pressed={desc} title="Reverse the order" onClick={() => setDesc(!desc)}>
          <Glyph svg={desc ? '<path d="M12 5v14M7 14l5 5 5-5"/>' : '<path d="M12 19V5M7 10l5-5 5 5"/>'} />
        </button>
        <div className="hp-seg icons" role="group" aria-label="Layout" data-home-layout={layout}>
          {(["cards", "list"] as Layout[]).map((l) => (
            <button type="button" key={l} className={layout === l ? "on" : undefined} aria-pressed={layout === l} title={l === "cards" ? "Cards and files" : "Files only"} aria-label={l === "cards" ? "Cards and files" : "Files only"} onClick={() => pickLayout(l)}><Ic name={l === "cards" ? "grid" : "list"} /></button>
          ))}
        </div>
      </div>
    </div>
  );

  /** Who last changed something and when, as the projects window says it on a card. */
  const lastChange = (f: ProjectFile | undefined) => {
    const by = f && f.updatedBy ? f.updatedBy.name || f.updatedBy.login : "";
    return { by, login: f && f.updatedBy ? f.updatedBy.login : "", when: f ? ago(f.updatedAt || undefined) : "", exact: f && f.updatedAt ? new Date(f.updatedAt).toLocaleString() : "" };
  };
  const thumbOf = (e: El | undefined, d: DocEntry | undefined): DocEntry | undefined =>
    history ? undefined : e ? (e.pcb ? e.pcb.boards.find((b) => b.hasPreview) || (e.pcb.schematic && e.pcb.schematic.hasPreview ? e.pcb.schematic : undefined) : e.doc && e.doc.hasPreview ? e.doc : undefined) : d && d.hasPreview ? d : undefined;
  const peopleOn = (e: El | undefined, d: DocEntry | undefined): RoomMember[] =>
    e ? room.members.filter((m) => m.tab && elementOfTab([e], m.tab) === e) : d ? room.members.filter((m) => m.tab === d.docId) : [];

  // ---- the elements as cards: the picture, the name, the kind, who changed it last
  const cardView = (e: El) => {
    const r = rowOf(e), c = lastChange(latest(r)), pic = thumbOf(e, undefined), people = peopleOn(e, undefined);
    const where = e.pcb ? e.pcb.dir : e.doc ? e.doc.path : "";
    return (
      <li key={e.key} className="hp-item grid" style={{ animation: "none" }} data-card={e.key} data-card-name={e.name} data-card-type={e.type}>
        <a className="hp-item-link" href={history ? undefined : `/p/${ctx.projectId}/edit?doc=${linkDoc(e)}`} role={history ? "button" : undefined} tabIndex={history ? 0 : undefined} draggable={false} aria-label={`Open ${e.name}`} title={where}
          onClick={(ev) => { if (!history && (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0)) return; ev.preventDefault(); openRow(r); }}
          onContextMenu={(ev) => { ev.preventDefault(); rowMenu(r, { x: ev.clientX, y: ev.clientY }); }}
          onKeyDown={(ev) => {
            if (history && (ev.key === "Enter" || ev.key === " ")) { ev.preventDefault(); openRow(r); }
            else if (ev.key === "F2" && manageable(r)) { ev.preventDefault(); startRename(r); }
            else if (ev.key === "Delete" && manageable(r)) { ev.preventDefault(); void remove(r); }
            else if (ev.key === "ContextMenu" || (ev.shiftKey && ev.key === "F10")) { ev.preventDefault(); const b = ev.currentTarget.getBoundingClientRect(); rowMenu(r, { x: b.left + 24, y: b.top + 24 }); }
          }}>
          <Thumb docId={pic ? pic.docId : undefined} icon={e.icon} />
          <div className="hp-item-body">
            <div className="hp-item-name" title={e.name}>{e.name}</div>
            {usesOfEl(e) ? <div className="truncate font-mono text-xs text-ink-3 -mt-0.5 mb-0.5" data-card-uses title={`${e.name} ${usesOfEl(e)}, and follows the board as it is edited`}>{usesOfEl(e)}</div> : null}
            <div className="hp-item-meta">
              {c.login ? <span className="flex flex-none" title={c.by}><Avatar login={c.login} size={16} /></span> : null}
              <span className="hp-item-when" title={c.exact}>{c.when}</span>
              {staleOfEl(e) ? <Attention title="The board changed after this part studio last rebuilt it. Open it to bring it up to date." /> : null}
            </div>
          </div>
          <div className="hp-item-tags"><span className="pill">{e.title}</span></div>
        </a>
        <div className="hp-item-acts">
          <People people={people} />
          <button type="button" className="hp-iconbtn" aria-label={`Actions for ${e.name}`} aria-haspopup="menu" data-card-menu
            onClick={(ev) => { const b = ev.currentTarget.getBoundingClientRect(); rowMenu(r, { x: b.left, y: b.bottom + 4, right: b.right, top: b.top }); }}><Ic name="more" /></button>
        </div>
      </li>
    );
  };

  const COLS = "grid items-center gap-3 px-3 grid-cols-[minmax(0,1fr)_156px_88px_152px_64px_76px] max-[1000px]:grid-cols-[minmax(0,1fr)_156px_88px_76px]";
  const rowView = (r: Row) => {
    const e = r.element, d = r.doc;
    const kind = r.kind === "folder" ? { title: "Folder", icon: FOLDER_ICON } : e ? { title: e.title, icon: e.icon } : fileKind(d!.docType, d!.path);
    const c = lastChange(latest(r));
    const thumbDoc = thumbOf(e, d);
    const people = peopleOn(e, d);
    const on = sel === r.id, over = (drag && drag.over !== null && r.kind === "folder" && drag.over === r.path) || dropOn === r.id;
    return (
      <div key={r.id} role="row" aria-selected={on} tabIndex={0} data-row-id={r.id} data-row-kind={r.kind} data-row-name={r.name} data-row-type={e ? e.type : d ? d.docType : "folder"}
        className={cx(COLS, "group h-8 border-b border-line-soft last:border-b-0 cursor-default outline-none [content-visibility:auto] [contain-intrinsic-size:auto_32px]",
          on ? "bg-sel" : "hover:bg-sel-soft", over && "outline outline-2 -outline-offset-2 outline-blue", drag && drag.id === r.id && "opacity-50")}
        onClick={() => setSel(r.id)}
        onDoubleClick={(ev) => { if (!(ev.target as HTMLElement).closest("input")) openRow(r); }}
        onContextMenu={(ev) => { ev.preventDefault(); setSel(r.id); rowMenu(r, { x: ev.clientX, y: ev.clientY }); }}
        onPointerDown={(ev) => beginDrag(r, ev)}
        onKeyDown={(ev) => {
          if (ev.target !== ev.currentTarget) return;
          if (ev.key === "Enter") { ev.preventDefault(); openRow(r); }
          else if (ev.key === "F2" && manageable(r)) setRenaming(r.id);
          else if (ev.key === "Delete" && manageable(r)) void remove(r);
          else if (ev.key === "ArrowRight" && r.expandable && !open.has(r.id)) toggle(r.id);
          else if (ev.key === "ArrowLeft" && r.expandable && open.has(r.id)) toggle(r.id);
          else if (ev.key === "ArrowDown" || ev.key === "ArrowUp") { ev.preventDefault(); const sib = ev.key === "ArrowDown" ? ev.currentTarget.nextElementSibling : ev.currentTarget.previousElementSibling; (sib as HTMLElement | null)?.focus(); }
        }}
        onFocus={() => setSel(r.id)}>
        <div role="gridcell" className="flex items-center gap-2 min-w-0" style={{ paddingLeft: r.depth * 20 }}>
          {r.expandable || r.kind === "folder"
            ? <button type="button" className={BTN0 + "flex-none w-4 h-4 grid place-items-center text-ink-3 hover:text-ink"} aria-label={open.has(r.id) ? "Close" : "Open"} aria-expanded={open.has(r.id)} data-row-toggle onClick={(ev) => { ev.stopPropagation(); toggle(r.id); }}>
                <Glyph svg={open.has(r.id) || !!q.trim() ? '<path d="M7 10l5 5 5-5"/>' : '<path d="M10 7l5 5-5 5"/>'} size={13} />
              </button>
            : <span className="flex-none w-4" />}
          {e ? <Thumb row docId={thumbDoc ? thumbDoc.docId : undefined} icon={kind.icon} />
            : thumbDoc ? <Thumb row docId={thumbDoc.docId} icon={kind.icon} />
            : <span className="flex-none w-8 grid place-items-center"><Glyph svg={kind.icon} size={16} className={r.kind === "folder" ? "text-ink-2" : "text-ink-3"} /></span>}
          {renaming === r.id
            ? <input autoFocus className="input !min-h-6 h-6 !py-0" style={{ maxWidth: 320 }} defaultValue={r.kind === "file" ? baseOf(r.doc!.path) : r.name} aria-label="Name" maxLength={120}
                onFocus={(ev) => { const v = ev.target.value, dot = r.kind === "file" ? v.lastIndexOf(".") : -1; ev.target.setSelectionRange(0, dot > 0 ? dot : v.length); }}
                onClick={(ev) => ev.stopPropagation()} onPointerDown={(ev) => ev.stopPropagation()} onDoubleClick={(ev) => ev.stopPropagation()}
                onBlur={(ev) => rename(r, ev.target.value)}
                onKeyDown={(ev) => { ev.stopPropagation(); if (ev.key === "Enter") (ev.target as HTMLInputElement).blur(); if (ev.key === "Escape") setRenaming(null); }} />
            : <span className={cx("truncate text-ink", (e || r.kind === "folder") && "font-medium")} data-row-label title={r.kind === "folder" ? r.path : d ? d.path : e && e.pcb ? e.pcb.dir : ""}>{r.name}</span>}
          {r.kind === "element" && usesOfEl(e) ? <span className="flex-none truncate font-mono text-xs text-ink-3" data-row-uses>{usesOfEl(e)}</span> : null}
          {r.kind === "element" && staleOfEl(e) ? <Attention title="The board changed after this part studio last rebuilt it. Open it to bring it up to date." /> : null}
          {r.count !== undefined && r.kind !== "file" ? <span className="flex-none font-mono text-xs text-ink-3">{r.count} {r.count === 1 ? "file" : "files"}</span> : null}
          {cadOff(e) ? <span className="flex-none truncate text-sm text-ink-3" data-cad-off-note>{CAD_OFF_NOTE}</span> : null}
          <People people={people} />
        </div>
        <div role="gridcell" className="min-w-0 flex"><span className="pill truncate">{kind.title}</span></div>
        <div role="gridcell" className="truncate font-mono text-xs text-ink-2" title={c.exact} data-row-modified>{c.when}</div>
        <div role="gridcell" className="flex items-center gap-1.5 min-w-0 font-mono text-xs text-ink-2 max-[1000px]:hidden" data-row-by>{c.login ? <Avatar login={c.login} size={16} /> : null}<span className="truncate">{c.by}</span></div>
        <div role="gridcell" className="truncate text-right font-mono text-xs text-ink-3 max-[1000px]:hidden">{size(bytesOf(r))}</div>
        <div role="gridcell" className="flex items-center justify-end gap-0.5">
          {canOpen(r) && r.kind !== "folder" ? <button type="button" className={cx("btn sm ghost group-hover:opacity-100 focus-visible:opacity-100", on ? "opacity-100" : "opacity-0")} data-row-open title={`Open ${r.name}`} onClick={(ev) => { ev.stopPropagation(); openRow(r); }}>Open</button> : null}
          <button type="button" className="hp-iconbtn !w-6 !h-6" aria-label={`Actions for ${r.name}`} aria-haspopup="menu" data-row-menu
            onClick={(ev) => { ev.stopPropagation(); setSel(r.id); const b = ev.currentTarget.getBoundingClientRect(); rowMenu(r, { x: b.left, y: b.bottom + 2, right: b.right, top: b.top }); }}>
            <Ic name="more" />
          </button>
        </div>
      </div>
    );
  };

  const showCards = layout === "cards" && cards.length > 0;
  return (
    <div className={cx("flex flex-col h-full min-h-0 text-base text-ink", dropOn === "" && "outline outline-2 -outline-offset-4 outline-blue")} data-project-home aria-busy={busy || undefined}
      onDragOver={(ev) => { if (!canEdit || !hasFiles(ev)) return; ev.preventDefault(); ev.dataTransfer.dropEffect = "copy"; const r = dropRow(ev); setDropOn(r ? r.id : ""); }}
      onDragLeave={(ev) => { if (ev.currentTarget === ev.target) setDropOn(null); }}
      onDrop={(ev) => {
        if (!canEdit || !hasFiles(ev)) return;
        ev.preventDefault(); const onto = dropRow(ev); setDropOn(null);
        void filesFromDrop(ev.dataTransfer).then((list) => bringIn(list.map((f) => ({ path: f.path, file: f.file })), onto));
      }}>
      {history ? <div id="historyBar" className="flex flex-none items-center gap-2 px-3 py-1.5 border-b border-line bg-bench text-sm">
        <span className="pill info">History</span>
        <span id="historyWhere" className="truncate">{saved?.name || (history.at ? new Date(history.at).toLocaleString() : `Edit ${history.anchor.seq}`)} · Read-only</span>
        <button className="btn sm primary ml-auto" type="button" data-history-btn="done" onClick={() => dispatch({ type: "versions", cmd: "exit" })}>Back to current</button>
      </div> : toolbar}
      {trash ? <TrashDialog projectId={ctx.projectId} onChanged={() => void ctx.refresh()} onClose={() => setTrash(false)} /> : null}
      {transfer ? <TransferDialog projectId={ctx.projectId} subject={transfer} canMove={canEdit} onMoved={() => void ctx.refresh()} onClose={() => setTransfer(null)} /> : null}
      {note ? <div className="flex-none px-3 py-1.5 border-b border-line bg-bench text-ink-2" role="status" data-home-upload>{note}</div> : null}
      <div ref={body} className="hp-main flex-1 min-h-0" data-home-root>
        <div className="hp-page">
          {header}
          {empty ? <p className="hp-lead" data-home-summary>{canEdit ? "This project is empty. Start with one of these." : "This project is empty."}</p> : null}
          {empty && canEdit ? createCards : null}
          {!empty ? tools : null}
          {showCards ? (
            <>
              <h2 className="hp-h3 !mt-0">Designs</h2>
              <ul className="hp-items grid mb-6" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(184px, 1fr))" }} aria-label="Designs in this project" data-home-cards>{cards.map(cardView)}</ul>
              <h2 className="hp-h3">Files</h2>
            </>
          ) : null}
          {rows.length ? (
            <div className="rounded-md border border-solid border-line bg-panel overflow-hidden">
              <div className={cx(COLS, "h-7 border-b border-line bg-bench text-2xs uppercase font-mono text-ink-3 select-none")} role="row">
                <span role="columnheader">Name</span><span role="columnheader">Kind</span><span role="columnheader">Modified</span><span role="columnheader" className="max-[1000px]:hidden">By</span><span role="columnheader" className="text-right max-[1000px]:hidden">Size</span><span />
              </div>
              <div className="select-none" role="grid" aria-label="Everything in this project" data-home-rows>{rows.map(rowView)}</div>
            </div>
          ) : (
            <div role="grid" aria-label="Everything in this project" data-home-rows>
              <div className="hp-empty small" data-home-empty>
                {q.trim() ? <><p>Nothing in this project is called “{q.trim()}”.</p><button type="button" className="btn" onClick={() => setQ("")}>Show everything</button></>
                  : canEdit && cad ? <p className="!mb-0">Nothing here yet. Make a PCB, a part studio or an assembly above, or drop files anywhere on this page: a STEP file opens as a part studio, KiCad files become a PCB.</p>
                  : canEdit ? <p className="!mb-0">Nothing here yet. Make a PCB above, or drop files anywhere on this page: KiCad files become a PCB.</p>
                  : <p className="!mb-0">This project is empty.</p>}
              </div>
            </div>
          )}
          {rows.length && canEdit && !q.trim() ? <p className="hp-note">Drop files anywhere to import them. Drag a row onto a folder to move it there.</p> : null}
        </div>
      </div>
      {menu ? <Menu items={menu.items} at={menu.at} title={menu.title} onClose={() => setMenu(null)} /> : null}
    </div>
  );
}

/** A person in the project: a round avatar in their colour with their initial, as chat shows people (chat.css .chat-av). */
function Person({ m, size = 22 }: { m: RoomMember; size?: number }) {
  return <span className="chat-av" data-tab-person={m.login} title={m.name} aria-hidden="true" style={{ background: m.color, marginTop: 0, width: size, height: size, fontSize: size < 20 ? 9 : undefined }}>{initialOf(m)}</span>;
}

/** The people on a row or a card: three at most, then "+N". */
function People({ people }: { people: RoomMember[] }) {
  if (!people.length) return null;
  const shown = people.slice(0, TAB_PEOPLE_MAX), more = people.length - shown.length;
  return (
    <span className="flex flex-none items-center gap-0.5" data-tab-people={people.map((m) => m.login).join(" ")} title={namesOf(people) + (people.length === 1 ? " is here" : " are here")}>
      {shown.map((m) => <Person key={m.key} m={m} size={16} />)}
      {more > 0 ? <span className="pl-0.5 font-mono text-2xs text-ink-3">+{more}</span> : null}
    </span>
  );
}

/**
 * A document's picture on the board colour, 16:10, as a project's card has it (home.css .hp-thumb); the kind's
 * outline stands in while there is none.  `row` is the small one in the file list.
 */
function Thumb({ docId, icon, row }: { docId?: string; icon: string; row?: boolean }) {
  // what became of the picture, by the document it is of: another document starts over
  const [seen, setSeen] = useState<{ docId: string; ok: boolean } | null>(null);
  const state: "load" | "ok" | "none" = !docId ? "none" : seen && seen.docId === docId ? (seen.ok ? "ok" : "none") : "load";
  return (
    <span className={cx("hp-thumb", state === "load" && row ? "" : state, row && "flex-none w-8 rounded-xs")}>
      {docId && state !== "none" ? <img alt="" loading="lazy" decoding="async" draggable={false} style={row ? { padding: 1 } : undefined} src={`/api/docs/${docId}/preview.svg`} onLoad={() => setSeen({ docId, ok: true })} onError={() => setSeen({ docId, ok: false })} data-row-thumb={row ? "" : undefined} /> : null}
      {state !== "ok" ? <svg viewBox={row ? "0 0 24 24" : "-20 -12 64 48"} aria-hidden="true" style={row ? { width: 14, height: 14 } : undefined} dangerouslySetInnerHTML={{ __html: icon }} /> : null}
    </span>
  );
}

/** The shell opens Home like any tab: this is its editor (web/platform/documents/host.ts). */
export function registerProjectHome(): void {
  registerDocumentEditor({
    docTypes: ["@home"],
    open(host) {
      const el = document.createElement("div");
      el.style.cssText = "height:100%;min-height:0";
      host.el.replaceChildren(el);
      const root = createRoot(el);
      root.render(<ProjectHome />);
      host.setConnection("live", "");
      return { close() { root.unmount(); host.el.replaceChildren(); } };
    },
  });
}

export type { ShellContext };
