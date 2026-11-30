// pcbdialogs/rule-sets — Inspect > Design Rule Sets... (Altium's Design Rule Sets): the project's custom rules grouped
// into named sets, per interface or per manufacturer.  Left: the sets (Custom rules, the person's sets, then the
// Constraint Manager / Clearance Matrix / Fab Capabilities blocks) with their rule count and an On box.  Right: the
// rules of the selected set, which move to another set with "Move to".  Check Set runs the DRC with that set's rules
// only; Check Each Set does every set and lists the counts; a violation row zooms to it.  pcb-tools/rule-sets.ts has
// the model; the sets are marked blocks of the .kicad_dru, so desktop KiCad reads the same file.
import { E } from "../state";
import { centerOn } from "../../dialogs/editor";
import { canWriteProject, liveDocument, projectDoc, saveTextDocument } from "../projectfile";
import { loadBoardHeader } from "./board-setup";
import { ensureCss, h, messageBox, openDialog, textEntryBox } from "./ui";

type Kind = "custom" | "set" | "constraint_manager" | "clearance_matrix" | "fab";
interface RuleSet { name: string; kind: Kind; enabled: boolean; rules: string[] }
interface SetMarker { code: string; severity: string; x: number; y: number; text: string; ids: string[] }
interface SetCheck { set: string; kind: Kind; enabled: boolean; rules: number; errors: number; warnings: number; markers: SetMarker[]; error?: string }
interface Api {
  ruleSets(text: string): RuleSet[];
  editRuleSets(text: string, e: { set: string; create?: boolean; rules?: string[]; rename?: string; enabled?: boolean; remove?: boolean }): string;
  checkRuleSets(doc: KDoc, s: unknown, text: string, names: string[] | null, drc: (d: KDoc, s: unknown, r: string | null) => SetMarker[]): SetCheck[];
  CUSTOM_SET: string;
}
interface Pt { ruleSets?: Api; designSettings(src: unknown): { boardSetup?: unknown }; drc(doc: KDoc, s: unknown, o: { rules?: string | null; footprintOwn?: boolean }): SetMarker[]; customRuleMarkers?(doc: KDoc, s: unknown, rules: string | null): SetMarker[] }
const PT = (): Pt | null => (window as unknown as { PcbTools?: Pt }).PcbTools || null;

const CSS = `
.drs{display:flex;gap:10px;min-height:380px}
.drs .col{display:flex;flex-direction:column;gap:6px;min-width:0}
.drs .sets{width:300px;flex:0 0 auto}
.drs .rules{flex:1}
.drs .list{border:1px solid var(--line);background:var(--panel);overflow:auto;flex:1;min-height:200px}
.drs table{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}
.drs th,.drs td{padding:3px 6px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}
.drs td.n{text-align:right;font-family:var(--mono)}
.drs tbody tr{cursor:default} .drs tbody tr.sel{background:var(--accent);color:var(--on-accent)}
.drs tbody tr:not(.sel):hover{background:var(--sel-soft)}
.drs .btns{display:flex;gap:6px;flex-wrap:wrap}
.drs .note{color:var(--ink-3);font-size:var(--fs-2xs);margin:0}
.drs .err{color:var(--danger,#c33)} .drs .warn{color:var(--warn)} .drs .ok{color:var(--teal)}
.drs .off td:not(:first-child){opacity:.55}
.drs-res{border:1px solid var(--line);max-height:180px;overflow:auto;margin-top:8px}
`;
const KIND_LABEL: Record<Kind, string> = { custom: "Outside every set", set: "Rule set", constraint_manager: "Inspect > Constraint Manager", clearance_matrix: "Inspect > Clearance Matrix", fab: "Inspect > Manufacturing Checks" };

/** Save a new rules text to the project's .kicad_dru (made beside the board when there is none) and hand it to the editor. */
export async function saveRulesText(text: string): Promise<boolean> {
  const dru = projectDoc("design_rules"); let ok = false;
  if (dru) ok = await saveTextDocument(dru.docId, text, { id: "rules", kind: "MODIFIED", typeName: "DESIGN_RULES_FILE", properties: [{ name: "text", after: { type: "string", v: text } }] });
  else {
    const api = E.api as { saveCustomRules?(p: string, t: string): Promise<boolean> } | null;
    const board = projectDoc("kicad_pcb") || projectDoc("pcb"); const path = board ? board.path.replace(/\.kicad_pcb$/i, ".kicad_dru") : "board.kicad_dru";
    ok = api && api.saveCustomRules ? await api.saveCustomRules(path, text) : false;
  }
  if (ok) E.druText = text;
  return ok;
}

export async function openRuleSets(ctx: ToolCtx): Promise<void> {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb" || doc.fpEditor) { ctx.toast("Design Rule Sets need a board"); return; }
  const P = PT(); const A = P && P.ruleSets; if (!P || !A) { ctx.toast("The board tools are still loading"); return; }
  ensureCss();
  const ro = !canWriteProject() || !!E.viewOnly;
  const dru = projectDoc("design_rules");
  let text = E.druText || "";
  if (dru) { try { text = (await liveDocument(dru.docId)).file; } catch { /* the cached copy stands */ } }
  const s = P.designSettings(E.proSettings || null);
  if (!s.boardSetup) { try { const hd = await loadBoardHeader(); if (hd && hd.setup) s.boardSetup = hd.setup; } catch { /* the cached copy */ } }
  let sets = A.ruleSets(text); let sel = 0; let selRules = new Set<string>(); let results: SetCheck[] | null = null; let dirty = false;

  const setsBody = h("tbody", { "data-k": "sets" }); const rulesBody = h("tbody", { "data-k": "rules" });
  const res = h("div", { class: "drs-res", "data-k": "results", style: "display:none" });
  const info = h("p", { class: "note", "data-k": "info" });
  const btn = (label: string, k: string, fn: () => void) => { const b = h("button", { type: "button", "data-k": k }, label) as HTMLButtonElement; b.addEventListener("click", fn); return b; };
  const bNew = btn("New Set...", "newSet", () => textEntryBox("New Rule Set", "Name of the new rule set:", "", false, (n) => apply({ set: n.trim(), create: true }, n.trim())));
  const bRename = btn("Rename...", "renameSet", () => { const st = sets[sel]; textEntryBox("Rename Rule Set", "New name:", st.name, false, (n) => apply({ set: st.name, rename: n.trim() }, n.trim())); });
  const bDelete = btn("Delete", "deleteSet", () => { const st = sets[sel]; messageBox("Delete Rule Set", `Delete the rule set "${st.name}"? Its ${st.rules.length} rule${st.rules.length === 1 ? "" : "s"} go back to Custom rules.`, [{ label: "Cancel" }, { label: "Delete", fn: () => apply({ set: st.name, remove: true }, A.CUSTOM_SET) }], 0); });
  const bCheck = btn("Check Set", "checkSet", () => runCheck([sets[sel].name]));
  const bCheckAll = btn("Check Each Set", "checkAll", () => runCheck(null));
  const moveTo = h("k-select", { "data-k": "moveTo" }) as HTMLSelectElement;
  const bMove = btn("Move to", "moveRules", () => { const to = moveTo.value; if (!to || !selRules.size) return; apply({ set: to, rules: [...selRules] }, sets[sel].name); });

  function apply(e: Parameters<Api["editRuleSets"]>[1], selectName: string): void {
    if (ro) return;
    try { text = A!.editRuleSets(text, e); } catch (err) { messageBox("Design Rule Sets", err instanceof Error ? err.message : String(err)); return; }
    dirty = true; sets = A!.ruleSets(text); const i = sets.findIndex((x) => x.name === selectName); sel = i >= 0 ? i : 0; selRules = new Set(); results = null; draw();
  }
  function runCheck(names: string[] | null): void {
    const drc = (d: KDoc, st: unknown, rules: string | null): SetMarker[] => { let m = P!.drc(d, st, { rules, footprintOwn: true }); if (rules && P!.customRuleMarkers) m = m.concat(P!.customRuleMarkers(d, st, rules)); return m; };
    try { results = A!.checkRuleSets(doc!, s, text, names, drc); } catch (err) { messageBox("Design Rule Sets", err instanceof Error ? err.message : String(err)); return; }
    drawResults(); drawSets();
    ctx.setHighlight(new Set(results.flatMap((r) => r.markers.flatMap((m) => m.ids)))); ctx.requestRender();
  }
  function drawResults(): void {
    if (!results) { res.style.display = "none"; return; }
    res.style.display = "";
    const rows: HTMLElement[] = [];
    for (const r of results) {
      rows.push(h("tr", null, h("td", { colspan: "2", style: "font-weight:600" }, r.set), h("td", { class: r.error ? "err" : r.errors ? "err" : r.warnings ? "warn" : "ok" }, r.error ? `could not run: ${r.error}` : `${r.errors} error${r.errors === 1 ? "" : "s"}, ${r.warnings} warning${r.warnings === 1 ? "" : "s"}`)));
      for (const m of r.markers.slice(0, 200)) {
        const tr = h("tr", null, h("td", { class: m.severity === "error" ? "err" : "warn" }, m.severity), h("td", null, m.code), h("td", { style: "white-space:normal" }, m.text));
        tr.addEventListener("click", () => { centerOn(m.x, m.y); ctx.setHighlight(new Set(m.ids)); ctx.requestRender(); });
        rows.push(tr);
      }
    }
    res.replaceChildren(h("table", null, h("tbody", null, ...rows)));
  }
  function drawSets(): void {
    setsBody.replaceChildren(...sets.map((st, i) => {
      const r = results && results.find((x) => x.set === st.name);
      const on = h("input", { type: "checkbox", checked: st.enabled, disabled: ro || st.kind !== "set", title: st.kind === "set" ? "Off: the set's rules are commented out, so neither Junction's nor KiCad's DRC uses them" : "Always on" }) as HTMLInputElement;
      on.addEventListener("click", (ev) => { ev.stopPropagation(); apply({ set: st.name, enabled: on.checked }, st.name); });
      const tr = h("tr", { class: (i === sel ? "sel " : "") + (st.enabled ? "" : "off"), "data-set": st.name, title: KIND_LABEL[st.kind] },
        h("td", null, on), h("td", null, st.name), h("td", { class: "n" }, String(st.rules.length)),
        h("td", { class: "n " + (r ? (r.errors ? "err" : r.warnings ? "warn" : "ok") : "") }, r ? (r.error ? "!" : `${r.errors}/${r.warnings}`) : ""));
      tr.addEventListener("click", () => { sel = i; selRules = new Set(); draw(); });
      return tr;
    }));
  }
  function draw(): void {
    drawSets(); const st = sets[sel];
    rulesBody.replaceChildren(...st.rules.map((name) => {
      const tr = h("tr", { class: selRules.has(name) ? "sel" : "", "data-rule": name }, h("td", null, name));
      tr.addEventListener("click", (ev) => { if (!(ev.ctrlKey || ev.metaKey || ev.shiftKey)) selRules = new Set(); if (selRules.has(name)) selRules.delete(name); else selRules.add(name); draw(); });
      return tr;
    }));
    if (!st.rules.length) rulesBody.append(h("tr", null, h("td", { class: "note" }, st.kind === "set" ? "No rules yet: select rules in another set and Move them here." : "No rules.")));
    const editable = st.kind === "set" && !ro;
    bRename.disabled = !editable; bDelete.disabled = !editable; bNew.disabled = ro; bCheck.disabled = !st.rules.length;
    const targets = sets.filter((x) => x.name !== st.name && (x.kind === "set" || x.kind === "custom"));
    moveTo.replaceChildren(...targets.map((x) => h("option", { value: x.name }, x.name)));
    bMove.disabled = ro || !(st.kind === "set" || st.kind === "custom") || !targets.length || !selRules.size; moveTo.disabled = bMove.disabled;
    info.textContent = `${KIND_LABEL[st.kind]}${st.kind === "set" ? (st.enabled ? "" : " (off)") : ""}. ${st.kind === "set" || st.kind === "custom" ? "Select rules (Ctrl/Shift for several), then Move to another set." : "Edit these rules in their own dialog."}`;
    drawResults();
  }

  openDialog({ title: "Design Rule Sets", width: 900, readOnly: ro, okLabel: "Save", persist: true,
    build(body) {
      body.append(h("style", null, CSS),
        h("p", { class: "pd-note" }, "Group the custom rules per interface or manufacturer, check one set at a time, or switch a set off. Board Setup's own constraints are the same in every set and are not counted here."),
        h("div", { class: "drs" },
          h("div", { class: "col sets" }, h("div", { class: "list" }, h("table", null, h("thead", null, h("tr", null, h("th", null, "On"), h("th", null, "Set"), h("th", null, "Rules"), h("th", null, "E/W"))), setsBody)),
            h("div", { class: "btns" }, bNew, bRename, bDelete), h("div", { class: "btns" }, bCheck, bCheckAll)),
          h("div", { class: "col rules" }, h("div", { class: "list" }, h("table", null, h("thead", null, h("tr", null, h("th", null, "Rule"))), rulesBody)),
            h("div", { class: "btns" }, bMove, moveTo), info)),
        res);
      draw();
    },
    ok: () => {
      ctx.setHighlight(null); ctx.requestRender();
      if (ro || !dirty) return true;
      void saveRulesText(text).then((ok) => { ctx.toast(ok ? "Design rule sets saved" : "Could not save the rules file"); ctx.requestRender(); });
      return true;
    },
    cancel: () => { ctx.setHighlight(null); ctx.requestRender(); return true; } });
}
