// pcbdialogs/mcad-exchange — File > Export > MCAD Exchange (IDX)... and File > Import > IDX from MCAD...: the
// incremental board exchange with a mechanical CAD tool (SolidWorks, Creo, NX, Fusion, Inventor) in the ProStep IDX
// format.  The board goes out once as a baseline; after that only what changed goes out as a proposal, and a file
// from the MCAD side is either the answer to our proposal (which changes it took) or its own proposal, shown change
// by change to accept or reject before anything on the board moves.  The answer to it is saved as an IDX response.
// The state of the exchange is kept in the project file (junction.mcad_exchange); pcb-tools/mcad-idx.ts has the model.
import { E } from "../state";
import { centerOn } from "../../dialogs/editor";
import { adoptProjectFile, canWriteProject, loadProjectFile, saveProjectFile } from "../projectfile";
import { editProject } from "../../canvas/project-file";
import { box, download, ensureCss, h, messageBox, note, openDialog, subDialog } from "./ui";

type Pt = [number, number];
interface IdxItem { key: string; kind: string; name: string; x?: number; y?: number; poly?: Pt[]; heightGuess?: boolean }
interface IdxInbox { file: string; date: string; from: string; by?: string; changes: number; idx: string }
interface IdxState { version: 1; baseline: { date: string; sequence: number; items: IdxItem[] } | null; pending: { file: string; date: string; items: IdxItem[]; removed: string[] } | null; sequence: number; inbox?: IdxInbox | null }
interface IdxDiff { added: IdxItem[]; removed: IdxItem[]; changed: { was: IdxItem; now: IdxItem; what: string[] }[] }
interface IdxFile { kind: "baseline" | "changes"; system: string; creator: string; date: string; description: string; items: IdxItem[]; changes: { accepted?: boolean }[]; warnings: string[] }
interface Proposal { id: string; kind: "added" | "changed" | "removed"; itemKind: string; name: string; text: string; item: IdxItem | null; was: IdxItem | null; applicable: boolean; why?: string }
interface IdxApi {
  exchangeState(pro: unknown): IdxState;
  idxItems(doc: KDoc): IdxItem[];
  diffItems(a: IdxItem[], b: IdxItem[]): IdxDiff;
  baselineExport(doc: KDoc, s: IdxState): { xml: string; file: string; state: IdxState; items: IdxItem[] };
  changesExport(doc: KDoc, s: IdxState): { xml: string; file: string; state: IdxState; diff: IdxDiff } | null;
  readIdx(src: string): IdxFile;
  takeResponse(s: IdxState, f: IdxFile): { state: IdxState; accepted: string[]; rejected: { name: string; comment?: string }[] };
  proposalsFor(doc: KDoc, f: IdxFile): Proposal[];
  applyProposals(doc: KDoc, ps: Proposal[]): { changes: KChange[]; skipped: { p: Proposal; why: string }[] };
  responseExport(f: IdxFile, decided: { p: Proposal; accepted: boolean; comment?: string }[], seq: number): { xml: string; file: string };
  afterProposal(doc: KDoc, s: IdxState, decided: { p: Proposal; accepted: boolean }[]): IdxState;
  mergeBaseline(base: IdxItem[], items: IdxItem[], removed: string[]): IdxItem[];
  proposalIds(doc: KDoc, p: Proposal): string[];
  proposalAt(p: Proposal): Pt | null;
}
const X = (): IdxApi | null => ((window as unknown as { PcbTools?: { mcadIdx?: IdxApi } }).PcbTools || {}).mcadIdx || null;

const CSS = `
.mcx{display:flex;flex-direction:column;gap:8px;min-width:0}
.mcx table{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}
.mcx th,.mcx td{padding:3px 6px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
.mcx tbody tr{cursor:pointer} .mcx tbody tr:hover{background:var(--sel-soft)}
.mcx .scroll{max-height:300px;overflow:auto;border:1px solid var(--line)}
.mcx .muted{color:var(--ink-3);font-size:var(--fs-2xs)}
.mcx .warn{color:var(--warn);font-size:var(--fs-2xs)}
.mcx .pill{display:inline-block;padding:0 6px;border-radius:8px;border:1px solid var(--line);font-size:var(--fs-2xs);color:var(--ink-2)}
.mcx tr.na td{color:var(--ink-3)}
`;
let cssDone = false;
function css(): void { if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }
const when = (iso: string): string => { const d = new Date(iso); return isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }); };
const KIND: Record<string, string> = { board: "Board", cutout: "Cutout", component: "Part", hole: "Hole", keepout: "Keep-out" };

async function saveState(ctx: ToolCtx, s: IdxState): Promise<boolean> {
  const pro = await loadProjectFile();
  if (!pro) { ctx.toast("This board has no project file: the exchange cannot be kept"); return false; }
  const res = editProject(pro, [{ path: ["junction", "mcad_exchange"], value: s as never }]);
  if (res.changed.length) { const ok = await saveProjectFile(res.text, res.changed); if (!ok) { ctx.toast("Could not save the project file"); return false; } adoptProjectFile(res.text); }
  return true;
}
async function currentState(): Promise<IdxState> { const pro = await loadProjectFile(); return X()!.exchangeState(pro || E.proSettings || null); }
const boardOrNull = (ctx: ToolCtx): KDoc | null => {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb" || doc.fpEditor) { ctx.toast("The MCAD exchange needs a board"); return null; }
  if (!X()) { ctx.toast("The board tools are still loading"); return null; }
  return doc;
};
const show = (ctx: ToolCtx, ids: string[], at: Pt | null): void => { ctx.setHighlight(ids.length ? new Set(ids) : null); if (at) centerOn(at[0], at[1]); ctx.requestRender(); };

/** File > Export > MCAD Exchange (IDX)...: the state of the exchange, what changed since the baseline, and the files. */
export async function openMcadExchange(ctx: ToolCtx): Promise<void> {
  const doc = boardOrNull(ctx); if (!doc) return; ensureCss(); css();
  const api = X()!; let state = await currentState();
  const ro = !canWriteProject() || !!E.viewOnly;
  const status = h("div", { "data-k": "status" }), changes = h("div", { "data-k": "changes" });
  const render = (): void => {
    const b = state.baseline, p = state.pending;
    status.replaceChildren(...([
      b ? h("p", null, h("b", null, "Baseline: "), `agreed ${when(b.date)}, ${b.items.length} items (board, parts, holes, keep-outs).`)
        : h("p", null, h("b", null, "No baseline yet. "), "Send the baseline first: the MCAD side imports the whole board once, and after that only changes go back and forth."),
      p ? h("p", { "data-k": "pending" }, h("b", null, "Waiting for the answer to "), `${p.file} (sent ${when(p.date)}, ${p.items.length + p.removed.length} change${p.items.length + p.removed.length === 1 ? "" : "s"}). Import the MCAD response when it comes; `,
        ro ? "" : (() => { const a = h("a", { href: "#", "data-k": "assume" }, "take it as accepted"); a.addEventListener("click", (e) => { e.preventDefault(); void assumeAccepted(); }); return a; })(), ".") : null,
      state.inbox ? h("p", { "data-k": "inbox" }, h("b", null, `${state.inbox.from} sent changes: `), `${state.inbox.changes} change${state.inbox.changes === 1 ? "" : "s"}${state.inbox.by ? ` from ${state.inbox.by}` : ""}, ${when(state.inbox.date)}. `,
        (() => { const a = h("a", { href: "#", "data-k": "review" }, "Review them"); a.addEventListener("click", (e) => { e.preventDefault(); reviewInbox(); }); return a; })(), ".") : null] as (Node | null)[]).filter((x): x is Node => !!x));
    if (!b) { changes.replaceChildren(); return; }
    const d = api.diffItems(b.items, api.idxItems(doc));
    const rows = [...d.changed.map((c) => ({ it: c.now, what: c.what.join(", ") })), ...d.added.map((it) => ({ it, what: "new" })), ...d.removed.map((it) => ({ it, what: "removed" }))];
    changes.replaceChildren(...([h("p", { "data-k": "summary" }, rows.length ? `${rows.length} change${rows.length === 1 ? "" : "s"} since the baseline:` : "Nothing has changed mechanically since the baseline."),
      rows.length ? h("div", { class: "scroll" }, h("table", { "data-k": "diff" }, h("thead", null, h("tr", null, h("th", null, "Item"), h("th", null, "Name"), h("th", null, "Change"))),
        h("tbody", null, ...rows.map((r) => { const tr = h("tr", null, h("td", null, KIND[r.it.kind] || r.it.kind), h("td", null, r.it.name), h("td", null, r.what)); tr.addEventListener("click", () => show(ctx, doc.items.has(r.it.key) ? [r.it.key] : [], r.it.x !== undefined ? [r.it.x, r.it.y || 0] : null)); return tr; })))) : null,
      api.idxItems(doc).some((i) => i.heightGuess) ? h("p", { class: "muted" }, "Parts without a Height field go out with an estimated height (marked HEIGHT_ESTIMATED); give them a Height field in mm for the real one.") : null] as (Node | null)[]).filter((x): x is Node => !!x));
  };
  const reviewInbox = (): void => {
    const ib = state.inbox; if (!ib) return;
    void takeFile(ctx, doc, ib.file, ib.idx, () => { void currentState().then((s) => { state = s; render(); }); }, { inbox: true });
  };
  const assumeAccepted = async (): Promise<void> => {
    if (!state.pending || !state.baseline) return;
    state = { ...state, baseline: { ...state.baseline, date: new Date().toISOString(), items: api.mergeBaseline(state.baseline.items, state.pending.items, state.pending.removed) }, pending: null };
    if (await saveState(ctx, state)) render();
  };
  const sendBaseline = async (): Promise<void> => {
    if (ro) { messageBox("MCAD Exchange", "This project is read-only."); return; }
    const go = async (): Promise<void> => { const r = api.baselineExport(doc, state); download(r.file, r.xml, "application/xml"); state = r.state; if (await saveState(ctx, state)) { ctx.toast(`Saved ${r.file}`); render(); } };
    if (state.baseline) messageBox("Send Baseline", "A new baseline replaces the one the MCAD side has, and any proposal still waiting for an answer is dropped. Send it?", [{ label: "Cancel" }, { label: "Send Baseline", fn: () => { void go(); } }], 0);
    else await go();
  };
  const sendChanges = async (): Promise<void> => {
    if (ro) { messageBox("MCAD Exchange", "This project is read-only."); return; }
    if (!state.baseline) { messageBox("Send Changes", "There is no baseline yet. Send the baseline first."); return; }
    const r = api.changesExport(doc, state); if (!r) { messageBox("Send Changes", "Nothing has changed mechanically since the baseline."); return; }
    const go = async (): Promise<void> => { download(r.file, r.xml, "application/xml"); state = r.state; if (await saveState(ctx, state)) { ctx.toast(`Saved ${r.file}`); render(); } };
    if (state.pending) messageBox("Send Changes", `${state.pending.file} has no answer yet. This proposal replaces it and holds every change since the baseline.`, [{ label: "Cancel" }, { label: "Send Changes", fn: () => { void go(); } }], 0);
    else await go();
  };
  openDialog({ title: "MCAD Exchange (IDX)", width: 760, noOk: true, cancelLabel: "Close",
    extra: [{ label: "Send Baseline...", fn: () => { void sendBaseline(); } }, { label: "Send Changes...", fn: () => { void sendChanges(); } }, { label: "Import from MCAD...", fn: () => { void importIdx(ctx, () => { void currentState().then((s) => { state = s; render(); }); }); } }],
    build(body) {
      body.append(h("div", { class: "mcx" },
        note("Exchange the board with a mechanical CAD tool in ProStep IDX: the outline and thickness, cutouts, mounting holes, parts with their place, side, outline and height, and keep-outs. After the baseline, only changes are sent, and each side accepts or rejects each change of the other's proposal."),
        box("Exchange", status), box("Since the baseline", changes)));
      render();
    },
    cancel: () => { ctx.setHighlight(null); ctx.requestRender(); return true; } });
}

/** File > Import > IDX from MCAD...: read an IDX file and take it as the answer to our proposal or as the MCAD side's own. */
export async function importIdx(ctx: ToolCtx, after?: () => void): Promise<void> {
  const doc = boardOrNull(ctx); if (!doc) return;
  const input = h("input", { type: "file", accept: ".idx,.xml,.idz", style: "display:none" }) as HTMLInputElement;
  document.body.append(input);
  input.addEventListener("change", () => {
    const file = input.files && input.files[0]; input.remove(); if (!file) return;
    void file.text().then((text) => takeFile(ctx, doc, file.name, text, after));
  });
  input.click();
}

/** One IDX file from the MCAD side, already read (exported for the tests and the assistant). */
export async function takeFile(ctx: ToolCtx, doc: KDoc, name: string, text: string, after?: () => void, o: { inbox?: boolean } = {}): Promise<void> {
  const api = X()!; let f: IdxFile;
  try { f = api.readIdx(text); } catch (e) { messageBox("Import IDX", `${name} could not be read: ${(e as Error).message}`); return; }
  const state = await currentState();
  // an answer to our proposal: every change carries Accepted
  if (state.pending && f.kind === "changes" && f.changes.length && f.changes.every((c) => c.accepted !== undefined)) {
    const r = api.takeResponse(state, f);
    if (!(await saveState(ctx, r.state))) return;
    messageBox("MCAD Response", [`${f.system || "The MCAD side"} answered ${state.pending.file}.`, r.accepted.length ? `Accepted: ${r.accepted.join(", ")}.` : "", r.rejected.length ? `Rejected: ${r.rejected.map((x) => x.name + (x.comment ? ` ("${x.comment}")` : "")).join(", ")}. The board still has these changes; they go out again with the next proposal unless you undo them.` : ""].filter(Boolean).join("\n\n"));
    if (after) after(); return;
  }
  if (!state.baseline && f.kind === "changes") messageBox("Import IDX", "This is an incremental proposal, but the board has no baseline yet: its changes are compared with the board as it is.");
  openProposals(ctx, doc, f, name, state, after, o);
}

function openProposals(ctx: ToolCtx, doc: KDoc, f: IdxFile, name: string, state: IdxState, after?: () => void, o: { inbox?: boolean } = {}): void {
  const api = X()!; ensureCss(); css();
  const ps = api.proposalsFor(doc, f); const ro = !!E.viewOnly;
  if (!ps.length && o.inbox && !ro) void saveState(ctx, { ...state, inbox: null }).then(() => { if (after) after(); });
  if (!ps.length) { messageBox("Import IDX", `${name}: the MCAD side proposes nothing the board does not already have.${f.warnings.length ? "\n\n" + f.warnings.join("\n") : ""}`); return; }
  const take = new Map<string, boolean>(ps.map((p) => [p.id, p.applicable]));
  const reason = new Map<string, string>();
  subDialog(`Import IDX: ${f.kind === "changes" ? "MCAD Proposal" : "MCAD Board"} — ${name}`, 820, (body) => {
    const rows = ps.map((p) => {
      const cb = h("input", { type: "checkbox", "data-id": p.id }) as HTMLInputElement; cb.checked = p.applicable; cb.disabled = !p.applicable || ro;
      cb.addEventListener("change", () => take.set(p.id, cb.checked)); cb.addEventListener("click", (e) => e.stopPropagation());
      const why = h("input", { type: "text", placeholder: "Why (sent with a rejection)", style: "width:100%", "data-why": p.id }) as HTMLInputElement;
      why.addEventListener("input", () => reason.set(p.id, why.value)); why.addEventListener("click", (e) => e.stopPropagation());
      const tr = h("tr", { class: p.applicable ? "" : "na", "data-pid": p.id }, h("td", null, cb), h("td", null, h("span", { class: "pill" }, KIND[p.itemKind] || p.itemKind)), h("td", null, p.text, p.why ? h("div", { class: "warn" }, p.why) : null), h("td", { style: "width:200px" }, p.applicable ? why : null));
      tr.addEventListener("click", () => show(ctx, api.proposalIds(doc, p), api.proposalAt(p)));
      return tr;
    });
    body.append(h("div", { class: "mcx" },
      h("p", null, `${f.system || "The MCAD tool"}${f.creator ? ` (${f.creator})` : ""} proposes ${ps.length} change${ps.length === 1 ? "" : "s"}${f.date ? `, ${when(f.date)}` : ""}. Tick the ones to take; the rest are rejected. Click a row to see it on the board.`),
      h("div", { class: "scroll" }, h("table", { "data-k": "proposals" }, h("thead", null, h("tr", null, h("th", null, "Take"), h("th", null, "Item"), h("th", null, "Change"), h("th", null, "Comment"))), h("tbody", null, ...rows))),
      f.warnings.length ? h("p", { class: "warn" }, f.warnings.join(" · ")) : null,
      h("p", { class: "muted" }, "Taking them changes the board as one undoable step and saves the answer (ECAD Response n.idx) for the MCAD side.")));
  }, () => {
    if (ro) { messageBox("Import IDX", "This project is read-only."); return false; }
    const chosen = ps.filter((p) => take.get(p.id));
    const r = api.applyProposals(doc, chosen);
    if (r.changes.length) ctx.commit(r.changes, `MCAD proposal (${chosen.length} change${chosen.length === 1 ? "" : "s"})`);
    const failed = new Set(r.skipped.map((s) => s.p.id));
    const decided = ps.map((p) => ({ p, accepted: !!take.get(p.id) && !failed.has(p.id), comment: !take.get(p.id) ? (reason.get(p.id) || p.why || "Rejected in ECAD") : failed.has(p.id) ? r.skipped.find((s) => s.p.id === p.id)!.why : undefined }));
    const next = api.afterProposal(doc, state, decided);
    const resp = api.responseExport(f, decided, next.sequence);
    if (!o.inbox) download(resp.file, resp.xml, "application/xml");
    void saveState(ctx, next).then(() => { if (after) after(); });
    ctx.setHighlight(null); ctx.requestRender();
    const n = decided.filter((d) => d.accepted).length;
    ctx.toast(o.inbox ? `Took ${n} of ${ps.length} MCAD change${ps.length === 1 ? "" : "s"}; ${f.system || "the MCAD side"} gets them on its next pull` : `Took ${n} of ${ps.length} MCAD change${ps.length === 1 ? "" : "s"}; saved ${resp.file}`);
    if (r.skipped.some((s) => chosen.includes(s.p))) messageBox("Import IDX", r.skipped.filter((s) => chosen.includes(s.p)).map((s) => `${s.p.text}: ${s.why}`).join("\n"));
    return true;
  }, { key: "idxProposals" });
}
