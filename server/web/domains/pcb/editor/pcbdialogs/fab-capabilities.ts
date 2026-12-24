// pcbdialogs/fab-capabilities — Inspect > Manufacturing Checks... : hold the board to a fab's standard process and
// check it for assembly, as Altium's DFM / DFA pre-checks do.
//
// Left: the fab and process (JLCPCB, PCBWay, OSH Park), its minimums beside the board's own (Board Setup >
// Constraints), the rules it adds to the custom rules, and Apply, which writes both (fab-capabilities-model.ts) and
// re-runs nothing on its own: run DRC afterwards.  Right: the assembly checks (pcb-tools/dfa.ts) with their options;
// Run lists what they find, and a click on a finding selects its items and centres the view on it.
import { E } from "../state";
import { centerOn } from "../../dialogs/editor";
import { adoptProjectFile, canWriteProject, liveDocument, loadProjectFile, projectDoc, saveProjectFile, saveTextDocument } from "../projectfile";
import { editProject } from "../../canvas/project-file";
import { checkField, ensureCss, h, lenField, messageBox, openDialog, selectField } from "./ui";
import { FAB_PROCESSES, appliedFab, capRows, fabById, fabRules, projectEdits, suggestProcess, withFabBlock, type FabProcess } from "./fab-capabilities-model";

interface DfaFinding { code: string; severity: "error" | "warning" | "info"; message: string; x: number; y: number; ids: string[]; ref?: string }
interface DfaOptions { partToEdge: number; viaInPad: boolean; tombstone: boolean; fiducials: boolean; twoSided: boolean }
interface PcbToolsDfa { dfaFindings(doc: KDoc, o: Partial<DfaOptions>): DfaFinding[]; DEFAULT_DFA: DfaOptions }
const PT = (): PcbToolsDfa | null => (window as unknown as { PcbTools?: PcbToolsDfa }).PcbTools || null;

const CSS = `
.mfc{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:16px;min-height:360px}
.mfc h4{margin:0 0 6px;font-size:var(--fs-sm);font-weight:600}
.mfc table{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}
.mfc th,.mfc td{padding:3px 6px;border-bottom:1px solid var(--line);text-align:left}
.mfc td.n{text-align:right;font-family:var(--mono);white-space:nowrap}
.mfc tr.tight td{color:var(--warn)}
.mfc pre{max-height:140px;overflow:auto;background:var(--bench);border:1px solid var(--line);padding:6px;font-size:11px;margin:6px 0 0;white-space:pre-wrap}
.mfc .find{max-height:300px;overflow:auto;border:1px solid var(--line)}
.mfc .find div{padding:5px 8px;border-bottom:1px solid var(--line);cursor:pointer;font-size:var(--fs-sm)}
.mfc .find div:hover{background:var(--sel-soft)}
.mfc .sev{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px}
.mfc .sev.warning{background:var(--warn)} .mfc .sev.error{background:var(--err)} .mfc .sev.info{background:var(--teal)}
.mfc .note{color:var(--ink-3);font-size:var(--fs-2xs);margin:4px 0}
@media (max-width:760px){.mfc{grid-template-columns:1fr}}
`;

const fmt = (v: number | null): string => (v === null ? "—" : `${Math.round(v * 1000) / 1000} mm`);

export async function openManufacturingChecks(ctx: ToolCtx): Promise<void> {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb") { ctx.toast("Manufacturing Checks needs a board"); return; }
  ensureCss();
  const ro = !canWriteProject() || !!E.viewOnly;
  const proText = await loadProjectFile();
  const dru = projectDoc("design_rules");
  let druText = E.druText || "";
  if (dru) { try { druText = (await liveDocument(dru.docId)).file; } catch { /* the cached copy stands */ } }
  let rules: Record<string, unknown> = {};
  try { const j = proText ? JSON.parse(proText) as { board?: { design_settings?: { rules?: Record<string, unknown> } } } : {}; rules = (j.board && j.board.design_settings && j.board.design_settings.rules) || {}; } catch { rules = {}; }
  const copperCount = Array.from(((doc as KDoc & { layers?: Map<string, unknown> }).layers || new Map()).keys()).filter((l) => /\.Cu$/.test(String(l))).length || 2;
  let proc: FabProcess = appliedFab(druText) || suggestProcess(copperCount);

  const pick = selectField(proc.id, FAB_PROCESSES.map((p) => [p.id, p.name] as [string, string]), { key: "fab", onChange: (v) => { proc = fabById(v) || proc; drawFab(); } });
  const asm = checkField(true, "Add an assembly part-spacing rule", { key: "asmRule" });
  const spacing = lenField(0.25, { key: "asmSpacing", min: 0 });
  const fabBox = h("div");
  const drawFab = (): void => {
    const rows = capRows(proc, rules);
    const table = h("table", { "data-k": "caps" }, h("thead", null, h("tr", null, h("th", null, "Minimum"), h("th", null, proc.fab), h("th", null, "This board"))),
      h("tbody", null, ...rows.filter((r) => r.value !== null).map((r) => h("tr", { class: r.tighter ? "tight" : "", title: r.tighter ? `The board allows less than ${proc.fab} can make: Apply raises it` : "" },
        h("td", null, r.label), h("td", { class: "n" }, fmt(r.value)), h("td", { class: "n" }, fmt(r.current))))));
    const tight = rows.filter((r) => r.tighter).length;
    fabBox.replaceChildren(table,
      h("p", { class: "note" }, proc.notes, " ", h("a", { href: proc.url, target: "_blank", rel: "noopener" }, "Capabilities page")),
      h("p", { class: "note", "data-k": "tightCount" }, tight ? `${tight} board minimum${tight === 1 ? " is" : "s are"} below what ${proc.fab} can make.` : `The board's minimums already meet ${proc.fab}'s.`),
      h("div", { class: "note" }, "Custom rules added:"), h("pre", { "data-k": "rulesPreview" }, fabRules(proc, asm.get() ? { partSpacing: spacing.get() } : null)));
  };
  asm.input.addEventListener("change", drawFab); spacing.input.addEventListener("change", drawFab);

  const apply = async (): Promise<void> => {
    if (ro) { messageBox("Manufacturing Checks", "This project is read-only."); return; }
    const block = fabRules(proc, asm.get() ? { partSpacing: spacing.get() } : null);
    const nextDru = withFabBlock(druText, block);
    let ok = true;
    if (proText) {
      const edits = projectEdits(proc);
      const res = editProject(proText, edits);
      if (res.changed.length) { ok = await saveProjectFile(res.text, res.changed); if (ok) { adoptProjectFile(res.text); try { rules = (JSON.parse(res.text).board.design_settings.rules) || rules; } catch { /* keep */ } } }
    }
    if (ok) {
      if (dru) ok = await saveTextDocument(dru.docId, nextDru, { id: "rules", kind: "MODIFIED", typeName: "DESIGN_RULES_FILE", properties: [{ name: "text", after: { type: "string", v: nextDru } }] });
      else {
        const board = projectDoc("kicad_pcb") || projectDoc("pcb");
        const path = board ? board.path.replace(/\.kicad_pcb$/i, ".kicad_dru") : "board.kicad_dru";
        const api = E.api as { saveCustomRules?(p: string, t: string): Promise<boolean> } | null;
        ok = api && api.saveCustomRules ? await api.saveCustomRules(path, nextDru) : false;
      }
      if (ok) { druText = nextDru; E.druText = nextDru; }
    }
    if (!ok) { ctx.toast("Could not save the fab rules"); return; }
    drawFab();
    ctx.toast(`${proc.name} rules applied: run DRC to check the board against them`);
  };

  // ---- assembly checks
  const d0 = (PT() && PT()!.DEFAULT_DFA) || { partToEdge: 0.5, viaInPad: true, tombstone: true, fiducials: true, twoSided: true };
  const edge = lenField(d0.partToEdge, { key: "partToEdge", min: 0 });
  const vip = checkField(d0.viaInPad, "Vias in SMD pads", { key: "viaInPad" });
  const tomb = checkField(d0.tombstone, "Tombstoning (one pad in a solid pour)", { key: "tombstone" });
  const fid = checkField(d0.fiducials, "Fiducials", { key: "fiducials" });
  const two = checkField(d0.twoSided, "Parts on both sides", { key: "twoSided" });
  const list = h("div", { class: "find", "data-k": "findings" });
  const summary = h("p", { class: "note", "data-k": "findSummary" }, "Run the checks to list what would trouble an assembler.");
  const run = (): void => {
    const pt = PT(); if (!pt) { ctx.toast("The board tools are still loading"); return; }
    const found = pt.dfaFindings(E.kdoc as KDoc, { partToEdge: edge.get(), viaInPad: vip.get(), tombstone: tomb.get(), fiducials: fid.get(), twoSided: two.get() });
    summary.textContent = found.length ? `${found.length} finding${found.length === 1 ? "" : "s"}: ${found.filter((f) => f.severity !== "info").length} to fix, ${found.filter((f) => f.severity === "info").length} to know about.` : "Nothing found.";
    list.replaceChildren(...found.map((f) => h("div", { "data-code": f.code, onclick: () => { ctx.setHighlight(new Set(f.ids)); centerOn(f.x, f.y); ctx.requestRender(); } },
      h("span", { class: `sev ${f.severity}` }), f.message)));
  };

  openDialog({ title: "Manufacturing Checks", width: 900, noOk: true, persist: true,
    extra: [...(ro ? [] : [{ label: "Apply Fab Rules", fn: () => { void apply(); } }]), { label: "Run Assembly Checks", fn: run }],
    cancel: () => { ctx.setHighlight(null); ctx.requestRender(); return true; },
    build(body) {
      body.append(h("style", null, CSS));
      const left = h("div", null, h("h4", null, "Fab process (DFM)"), pick.el, h("div", { style: "height:6px" }), fabBox,
        h("div", { style: "display:flex;gap:8px;align-items:center;margin-top:6px" }, asm.el, spacing.el));
      const right = h("div", null, h("h4", null, "Assembly checks (DFA)"),
        h("div", { style: "display:flex;gap:8px;align-items:center" }, h("label", null, "Parts to board edge"), edge.el),
        vip.el, tomb.el, fid.el, two.el, summary, list);
      body.append(h("div", { class: "mfc" }, left, right));
      if (ro) body.prepend(h("div", { class: "pd-note", "data-k": "readOnly" }, "The project is read-only: the fab rules can be read here but not applied."));
      drawFab();
    } });
}
