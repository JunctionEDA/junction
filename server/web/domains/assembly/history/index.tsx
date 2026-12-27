// history/index.tsx — version history in the assembly editor: the drawer (web/platform/history/HistoryDrawer.tsx)
// beside the viewport, an earlier version of the assembly on screen, and Compare with current.
//
// Looking at an earlier version asks the server for the assembly document at that point and for the project's
// timeline, works out which change every part studio, sub-assembly and board was at then (mechanical
// history/state.ts: a kept version records it, any other point is placed by the clock), reads and builds those
// (past-sources.ts) and draws the instances where the document had them, over the viewport, read-only.  The
// document stores solved placements, so nothing is solved.  The instance list and the mate list show the earlier
// document's (AssemblyEditor.showPast), the editing tools are off, and a row selects one of its instances, which
// is lit in the picture.  "Back to current" takes it all away.
// Restoring goes to the server, which puts that state at the head of the document for everyone; the live
// session reloads by itself.
import { useEffect, useRef, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { HistoryDrawer, type HistoryHost, type Viewing } from "../../../platform/history/HistoryDrawer";
import { docAt, itemDocAt, timeline } from "../../../platform/history/api";
import { onHostedHistory } from "../../../platform/history/request";
import { partColor } from "../../../shared/viewport3d/look";
import { tokenColor } from "../../../shared/viewport3d/viewport3d";
import { projectDocRefs, synchronizeProjectBoards } from "../../pcb/editor/board-textvars";
import { boardsText, projectStateAt, type BodyMesh } from "../../mechanical/api";
import { PlacedScene, type PlacedSolid } from "../compare/scene";
import { multiply } from "../core/transform";
import { ASSEMBLY_KIND, instancesOf } from "../document/format";
import type { AssemblyEditor } from "../ui/assembly";
import { pageEnv, pastAssembly, type PastAssembly } from "./past-sources";

export interface HistoryUi {
  open: boolean; viewing: Viewing | null; loading: boolean;
  /** the earlier version's geometry, once built */
  past: PastAssembly | null;
  /** what the earlier version is drawn with: the parts and boards as they were, and how that is known */
  sources: string;
}
const NONE: HistoryUi = { open: false, viewing: null, loading: false, past: null, sources: "" };

interface Mounted { root: Root; el: HTMLElement; canvasHost: HTMLElement; ui: HistoryUi; listeners: Set<() => void>; asked: number; stop: (() => void) | null }
const mounted = new WeakMap<AssemblyEditor, Mounted>();

export const historyUi = (assembly: AssemblyEditor): HistoryUi => mounted.get(assembly)?.ui || NONE;
export const historyOpen = (assembly: AssemblyEditor): boolean => historyUi(assembly).open;
function put(assembly: AssemblyEditor, patch: Partial<HistoryUi>): void {
  const m = mounted.get(assembly); if (!m) return;
  m.ui = { ...m.ui, ...patch };
  for (const fn of Array.from(m.listeners)) fn();
}

/** The solids of an earlier version, each instance's pieces in a group of their mesh's colour. */
export function pastSolids(past: PastAssembly): PlacedSolid[] {
  const shades = new Map<BodyMesh, number>();
  const out: PlacedSolid[] = [];
  for (const i of past.instances) {
    if (i.item.hidden) continue;
    for (const p of i.pieces) {
      let shade = shades.get(p.mesh);
      if (shade === undefined) { shade = shades.size; shades.set(p.mesh, shade); }
      out.push({ mesh: p.mesh, transform: p.transform ? multiply(i.transform, p.transform) : i.transform, group: `${shade}|${i.item.id}` });
    }
  }
  return out;
}

/** Show the assembly as it was at a point of its history; null brings the live one back. */
export async function viewPast(assembly: AssemblyEditor, at: Viewing | null): Promise<void> {
  mount(assembly);
  const m = mounted.get(assembly); if (!m) return;
  const mine = ++m.asked;
  if (m.stop) { m.stop(); m.stop = null; }
  if (!at) { put(assembly, { viewing: null, loading: false, past: null, sources: "" }); assembly.showPast(null); return; }
  put(assembly, { viewing: at, loading: true, past: null, sources: "" });
  const docId = assembly.host.doc.docId;
  try {
    const [got, lines] = await Promise.all([itemDocAt(docId, at.seq, ASSEMBLY_KIND), timeline(assembly.host.project.projectId).catch(() => null)]);
    if (mine !== m.asked) return;
    // the lists show the earlier document at once; its parts follow once they are built
    assembly.showPast({ doc: got.doc, label: at.label });
    const state = lines ? projectStateAt(lines, docId, at) : null;
    const env = pageEnv(assembly.host.signedIn, (id) => (state ? state.seqOf.get(id) : undefined), docAt);
    m.stop = () => env.dispose();
    const past = await pastAssembly(got.doc, docId, env);
    if (mine !== m.asked) return;
    const used = Array.from(new Set(instancesOf(got.doc).map((i) => i.source.docId)));
    const boards = lines && state ? boardsText(lines, state, used.filter((id) => lines.docs.some((d) => d.docId === id && d.docType === "kicad_pcb"))) : "";
    const sources = !state ? "Its parts and boards are drawn as they are now: the project's timeline could not be read."
      : (state.from === "version" ? "Its parts and boards are drawn as that version kept them." : "Its parts and boards are drawn as they were at that moment.") + (boards ? ` Boards: ${boards}.` : "");
    put(assembly, { loading: false, past, sources: [sources, ...past.notes].join(" ") });
    assembly.showPast({ doc: got.doc, label: at.label, built: true });
  } catch (e) {
    if (mine !== m.asked) return;
    put(assembly, { viewing: null, loading: false, past: null, sources: "" });
    assembly.showPast(null);
    assembly.host.toast(`That version could not be shown: ${e instanceof Error ? e.message : String(e)}`, 5000);
  }
}

export function toggleHistory(assembly: AssemblyEditor, open?: boolean): void {
  mount(assembly);
  put(assembly, { open: open === undefined ? !historyUi(assembly).open : open });
}

function compare(assembly: AssemblyEditor, at: Viewing): void {
  const review = (window as unknown as { CollabReview?: { openCompare?(o: unknown): void } }).CollabReview;
  const docId = assembly.host.doc.docId;
  if (!review || !review.openCompare) { assembly.host.toast("Compare is not available in this build."); return; }
  review.openCompare({ docId, a: { kind: "at", docId, seq: at.seq, label: at.label }, b: { kind: "at", docId, seq: "head", label: "Current" } });
}

/** The earlier version, drawn over the live viewport from the same point of view. */
function PastView({ assembly, past }: { assembly: AssemblyEditor; past: PastAssembly }) {
  const host = useRef<HTMLDivElement | null>(null);
  const scene = useRef<PlacedScene | null>(null);
  useEffect(() => {
    const el = host.current; if (!el) return;
    const s = new PlacedScene(el, assembly.viewport.cameraState());
    scene.current = s;
    return () => { scene.current = null; s.dispose(); };
  }, [assembly]);
  useEffect(() => { scene.current?.set(pastSolids(past)); }, [past]);
  // the instances selected in the lists stand out in the selection's colour; the others fade a little
  const selected = useSyncExternalStore(assembly.subscribe, () => assembly.getState().past?.selection.join(" ") || "");
  useEffect(() => {
    const ids = new Set(selected ? selected.split(" ") : []);
    scene.current?.paint((group, dark) => {
      const [shade, id] = group.split("|");
      if (!ids.size) return { color: partColor(Number(shade) || 0, dark), opacity: 1 };
      return ids.has(id) ? { color: tokenColor("--mark"), opacity: 1 } : { color: partColor(Number(shade) || 0, dark), opacity: 0.35 };
    });
  }, [selected, past]);
  // the viewport makes its element position: relative, so it fills a box of its own that is placed over the live one
  return (
    <div className="absolute inset-0 pointer-events-auto" style={{ background: "var(--paper)" }} data-history-past data-selected={selected || undefined}>
      <div ref={host} className="w-full h-full" />
    </div>
  );
}

function Overlay({ assembly, canvasHost }: { assembly: AssemblyEditor; canvasHost: HTMLElement }) {
  const m = mounted.get(assembly);
  const ui = useSyncExternalStore((fn) => { if (!m) return () => {}; m.listeners.add(fn); return () => { m.listeners.delete(fn); }; }, () => historyUi(assembly));
  const canEdit = useSyncExternalStore(assembly.subscribe, () => assembly.getState().canEdit);
  // the viewport gives the drawer its room, so the view cube stays reachable
  useEffect(() => { canvasHost.style.right = ui.open ? "20rem" : "0"; }, [canvasHost, ui.open]);
  const host: HistoryHost = {
    projectId: assembly.host.project.projectId, doc: assembly.host.doc, canEdit, signedIn: assembly.host.signedIn,
    viewing: ui.viewing,
    view: (at) => { void viewPast(assembly, at); },
    compare: (at) => compare(assembly, at),
    toast: (text, ms) => assembly.host.toast(text, ms),
    // a project save keeps the boards' text variables as File > Save does (BOARD::SynchronizeProperties)
    beforeSave: async () => synchronizeProjectBoards(await projectDocRefs(assembly.host.project.projectId)),
    navigate: (url) => { window.location.assign(url); },
    close: () => toggleHistory(assembly, false),
  };
  return (
    <>
      {ui.viewing ? (
        <div className="absolute top-0 left-0 bottom-0" style={{ right: ui.open ? "20rem" : 0 }}>
          {ui.past ? <PastView assembly={assembly} past={ui.past} /> : <div className="absolute inset-0 pointer-events-auto" style={{ background: "var(--paper)" }} />}
          <div className="absolute top-2 left-1/2 -translate-x-1/2 z-[3] flex items-center gap-2 px-2.5 py-1 rounded-sm border border-line bg-panel shadow-panel text-sm pointer-events-auto" role="status" data-history-banner title={ui.sources || undefined}>
            <span className="w-2 h-2 rounded-full bg-warn flex-none" />
            <span className="truncate max-w-96">{ui.loading ? "Opening " : "Viewing "}<b>{ui.viewing.label}</b>{ui.loading ? "" : " · read-only · the lists show this version"}</span>
            {!ui.open ? <button type="button" className="btn sm" onClick={() => toggleHistory(assembly, true)}>History</button> : null}
            <button type="button" className="btn sm primary" data-history-back onClick={() => { void viewPast(assembly, null); }}>Back to current</button>
          </div>
          {ui.loading ? <div className="absolute inset-0 flex items-center justify-center text-sm text-ink-2 pointer-events-none"><span className="spinner mr-2" /> Building the parts as they were…</div> : null}
        </div>
      ) : null}
      {ui.open ? <div className="absolute top-0 right-0 bottom-0 z-[3]"><HistoryDrawer host={host} /></div> : null}
    </>
  );
}

function mount(assembly: AssemblyEditor): void {
  if (mounted.has(assembly)) return;
  const canvasHost = assembly.viewport.canvas.parentElement as HTMLElement | null;
  const stage = canvasHost && canvasHost.parentElement;
  if (!canvasHost || !stage) return;
  const el = document.createElement("div");
  el.style.cssText = "position:absolute;inset:0;pointer-events:none;z-index:3";
  stage.appendChild(el);
  const root = createRoot(el);
  mounted.set(assembly, { root, el, canvasHost, ui: NONE, listeners: new Set(), asked: 0, stop: null });
  root.render(<Overlay assembly={assembly} canvasHost={canvasHost} />);
}

/**
 * Show a point of the history somebody asked for from outside this editor (the electronics editor's History
 * pane lists every document's edits): once the document has loaded, the drawer opens on that point.
 */
export function followHistoryRequests(assembly: AssemblyEditor): () => void {
  return onHostedHistory(assembly.host.doc.docId, (req) => {
    const go = () => { toggleHistory(assembly, true); void viewPast(assembly, { seq: req.seq, label: req.label || `edit ${req.seq}` }); };
    if (assembly.getState().loaded) { go(); return; }
    const off = assembly.subscribe(() => { if (assembly.getState().loaded) { off(); go(); } });
  });
}

/** Called when the assembly closes. */
export function disposeHistory(assembly: AssemblyEditor): void {
  const m = mounted.get(assembly); if (!m) return;
  mounted.delete(assembly);
  m.asked++;
  if (m.stop) m.stop();
  m.canvasHost.style.right = "0";
  m.root.unmount(); m.el.remove();
  assembly.showPast(null);
}
