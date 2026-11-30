// pcbdialogs/harnesses — Tools > Signal Harnesses... and Place > Harness Connector in the schematic editor (Altium's
// Signal Harness on KiCad's bus aliases, see tools/sch-tools/harness.ts).  The dialog lists the project's harnesses
// with what each nests and every net it carries, edits them (written to schematic.bus_aliases in the .kicad_pro, the
// same list Schematic Setup > Bus Alias Definitions edits) and places the Harness Connector for the one selected.
import { E } from "../state";
import { projectJson, saveProject, type JsonObj } from "../../dialogs/project";
import { checkField, ensureCss, errorMessage, form, h, listDialog, openDialog, selectField, textField } from "./ui";

interface HarnessDef { name: string; members: string[]; harnesses: string[]; nets: string[]; problems: string[] }
interface HarnessApi {
  harnessList(al: Record<string, string[]>): HarnessDef[];
  harnessEditError(name: string, members: string[], al: Record<string, string[]>): string | null;
  harnessNets(name: string, al: Record<string, string[]>, prefix?: string | null): string[];
  harnessConnectorNodes(name: string, al: Record<string, string[]>, at: number[], opts: Record<string, unknown>): { nodes: SNode[]; nets: string[]; label: string };
  harnessUses(doc: KDoc, name: string): { id: string; kind: string; text: string }[];
  addNode(doc: KDoc, node: SNode): { item: KItem; change: KChange };
  cursorOf(ctx: ToolCtx): number[];
  setSelectionIds(ctx: ToolCtx, ids: string[]): void;
}
const SCH = (): HarnessApi | null => { const t = (globalThis as unknown as { CollabTools?: { sch?: { _?: HarnessApi } } }).CollabTools; return t && t.sch && t.sch._ && typeof (t.sch._ as Partial<HarnessApi>).harnessList === "function" ? t.sch._ : null; };

const CSS = `
.hx{display:grid;grid-template-columns:200px 1fr;gap:10px;min-height:330px}
.hx .lst{border:1px solid var(--line);overflow:auto;max-height:380px}
.hx .lst div{padding:3px 6px;cursor:pointer;font-family:var(--mono);font-size:var(--fs-sm);white-space:nowrap}
.hx .lst div.sel{background:var(--sel-soft)} .hx .lst div.bad{color:var(--warn)}
.hx textarea{width:100%;min-height:110px;font-family:var(--mono);font-size:var(--fs-sm)}
.hx .nets{font-family:var(--mono);font-size:var(--fs-2xs);color:var(--ink-2);max-height:110px;overflow:auto;border:1px solid var(--line);padding:4px 6px}
.hx .p{color:var(--warn);font-size:var(--fs-sm);margin:2px 0}
.hx .note{color:var(--ink-3);font-size:var(--fs-2xs)}
`;
let cssDone = false;
function css(): void { if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }

/** The project's bus aliases (harness definitions), name -> members. */
export function projectHarnesses(): Record<string, string[]> {
  const sch = (projectJson().schematic || {}) as JsonObj; const ba = (sch.bus_aliases || {}) as Record<string, unknown>; const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(ba)) if (k && Array.isArray(v)) out[k] = v.map(String);
  const own = E.kdoc ? (E.kdoc as KDoc & { busAliases?: Record<string, string[]> }).busAliases : undefined;
  if (own) for (const [k, v] of Object.entries(own)) if (!(k in out) && Array.isArray(v)) out[k] = v.map(String);
  return out;
}

/** Place > Harness Connector: pick a harness (when there is more than one) and break it out at the cursor. */
export function placeHarnessConnector(ctx: ToolCtx, name?: string, opts?: { prefix?: string; side?: "left" | "right"; labelKind?: string }): void {
  const s = SCH(); const doc = E.kdoc as KDoc | null;
  if (!s || !doc || doc.type !== "sch") { ctx.toast("Harness connectors go on a schematic sheet"); return; }
  if (E.viewOnly) { ctx.toast("You can view this project but not edit it"); return; }
  const al = projectHarnesses(); const names = Object.keys(al).sort();
  if (!names.length) { ctx.toast("The project has no signal harness yet: define one in Tools > Signal Harnesses..."); openHarnesses(ctx); return; }
  if (!name) {
    if (names.length === 1) name = names[0];
    else { listDialog("Place Harness Connector", ["Harness", "Nets"], names.map((n) => [n, String(s.harnessNets(n, al).length)]), (row) => placeHarnessConnector(ctx, row[0], opts)); return; }
  }
  const snap = (ctx as ToolCtx & { snap?: (p: number[]) => number[] }).snap; const c = s.cursorOf(ctx); const at = snap ? snap([c[0], c[1]]) : c;
  const r = s.harnessConnectorNodes(name, al, at, { prefix: opts && opts.prefix, side: opts && opts.side, labelKind: opts && opts.labelKind });
  if (!r.nodes.length) { ctx.toast(`Harness ${name} carries no nets`); return; }
  const changes: KChange[] = [], ids: string[] = [];
  for (const n of r.nodes) { const { item, change } = s.addNode(doc, n); changes.push(change); ids.push(item.id); }
  ctx.commit(changes, "Place Harness Connector"); s.setSelectionIds(ctx, ids); ctx.requestRender();
  ctx.toast(`${r.label}: ${r.nets.length} net${r.nets.length === 1 ? "" : "s"} broken out`);
}

/** Tools > Signal Harnesses...: list, edit, nest and place the project's harnesses. */
export function openHarnesses(ctx: ToolCtx): void {
  const s = SCH(); if (!s) { ctx.toast("The schematic tools are still loading"); return; }
  ensureCss(); css();
  let al = projectHarnesses(); let current = Object.keys(al).sort()[0] || "";
  const list = h("div", { class: "lst" });
  const nameIn = textField("", { key: "hx-name", placeholder: "USB" });
  const members = h("textarea", { "data-k": "hx-members", placeholder: "One member per line: a net (SDA), a vector bus (DATA[0..7]) or another harness ({SWD}, or DBG{SWD} for prefixed nets)" }) as HTMLTextAreaElement;
  const nets = h("div", { class: "nets" }), problems = h("div"), uses = h("div", { class: "note" });
  const prefix = textField("", { key: "hx-prefix", placeholder: "none" });
  const side = selectField<string>("right", [["right", "Right"], ["left", "Left"]], { key: "hx-side" });
  const kind = selectField<string>("label", [["label", "Label"], ["global_label", "Global label"], ["hierarchical_label", "Hierarchical label"]], { key: "hx-kind" });
  const ro = !!E.viewOnly;
  const keepOpen = checkField(false, "Keep this dialog open after placing", { key: "hx-keep" });

  const editedMembers = (): string[] => members.value.split(/\n|,/).map((m) => m.trim()).filter(Boolean);
  function render(): void {
    const defs = s!.harnessList(al);
    list.replaceChildren(...defs.map((d) => { const row = h("div", { class: (d.name === current ? "sel " : "") + (d.problems.length ? "bad" : ""), title: d.problems.join("; ") }, `${d.name} (${d.nets.length})`); row.addEventListener("click", () => { current = d.name; show(); render(); }); return row; }));
    if (!defs.length) list.replaceChildren(h("div", { class: "note" }, "No harnesses yet"));
  }
  function preview(): void {
    const name = nameIn.get().trim(); const ms = editedMembers();
    const after = Object.assign({}, al); if (current && current !== name) delete after[current]; if (name) after[name] = ms;
    const err = name ? s!.harnessEditError(name, ms, after) : (ms.length ? "give the harness a name" : null);
    problems.replaceChildren(...(err ? [h("p", { class: "p" }, err)] : []));
    const list2 = name && !err ? s!.harnessNets(name, after, prefix.get().trim() || null) : [];
    nets.textContent = list2.length ? `${list2.length} nets: ${list2.join("  ")}` : "";
    const doc = E.kdoc as KDoc | null; const u = doc && name ? s!.harnessUses(doc, name) : [];
    uses.textContent = name ? (u.length ? `On this sheet: ${u.map((x) => x.text).join(", ")}` : "Not used on this sheet yet.") : "";
  }
  function show(): void { nameIn.set(current); members.value = (al[current] || []).join("\n"); preview(); }
  async function save(): Promise<boolean> {
    if (ro) return false;
    const name = nameIn.get().trim(); const ms = editedMembers();
    const after = Object.assign({}, al);
    if (current && current !== name && al[current]) {
      // a rename follows into the harnesses that nest it
      delete after[current];
      const esc = current.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      for (const [n, l] of Object.entries(after)) after[n] = l.map((m) => m.replace(new RegExp("(\\{|[\\s,])" + esc + "(?=[\\s,}])", "g"), "$1" + name));
    }
    const err = s!.harnessEditError(name, ms, after); if (err) { errorMessage(err); return false; }
    after[name] = ms;
    try { await saveProject((pro) => { const sch = (pro.schematic || (pro.schematic = {})) as JsonObj; sch.bus_aliases = after; }, "signal harnesses"); }
    catch (e) { errorMessage(`The harnesses were not saved: ${e instanceof Error ? e.message : String(e)}`); return false; }
    al = projectHarnesses(); current = name; render(); show(); return true;
  }
  async function remove(): Promise<void> {
    if (ro || !current || !al[current]) return;
    const users = s!.harnessList(al).filter((d) => d.harnesses.includes(current)).map((d) => d.name);
    if (users.length) { errorMessage(`${current} is nested in ${users.join(", ")}: take it out of those first.`); return; }
    const after = Object.assign({}, al); delete after[current];
    try { await saveProject((pro) => { const sch = (pro.schematic || (pro.schematic = {})) as JsonObj; sch.bus_aliases = after; }, "signal harnesses"); }
    catch (e) { errorMessage(`The harness was not deleted: ${e instanceof Error ? e.message : String(e)}`); return; }
    al = projectHarnesses(); current = Object.keys(al).sort()[0] || ""; render(); show();
  }
  const btn = (label: string, fn: () => void, disabled = false): HTMLButtonElement => { const b = h("button", { type: "button", disabled }, label) as HTMLButtonElement; b.addEventListener("click", fn); return b; };
  let api: ReturnType<typeof openDialog> = null;
  api = openDialog({ title: "Signal Harnesses", width: 760, noOk: true, persist: true, noEnter: true,
    build(body) {
      members.addEventListener("input", preview); nameIn.input.addEventListener("input", preview); prefix.input.addEventListener("input", preview);
      if (ro) { members.disabled = true; nameIn.input.disabled = true; }
      body.append(h("div", { class: "hx" },
        h("div", null, list, h("div", { style: "display:flex;gap:6px;margin-top:6px" },
          btn("New", () => { current = ""; nameIn.set(""); members.value = ""; preview(); render(); nameIn.input.focus(); }, ro),
          btn("Delete", () => { void remove(); }, ro))),
        h("div", null,
          form([["Name:", nameIn.el], ["Members:", members]], true),
          problems, nets, uses,
          h("div", { style: "display:flex;gap:6px;margin:6px 0" }, btn("Save Harness", () => { void save(); }, ro)),
          h("div", { class: "pd-box" }, h("div", { class: "hd" }, "Harness Connector"),
            form([["Net prefix:", prefix.el], ["Entries leave:", side.el], ["Harness label:", kind.el]]), keepOpen.el,
            h("div", { style: "display:flex;gap:6px;margin-top:6px" }, btn("Place at Cursor", () => {
              const name = nameIn.get().trim(); if (!name || !al[name]) { errorMessage("Save the harness first, then place it."); return; }
              placeHarnessConnector(ctx, name, { prefix: prefix.get().trim() || undefined, side: side.get() as "left" | "right", labelKind: kind.get() });
              if (!keepOpen.get() && api) api.close();
            }, ro))),
          h("p", { class: "note" }, "A harness is a KiCad bus alias: it travels on a bus labelled {NAME} (PREFIX{NAME} gives nets PREFIX.member) and between sheets on global or hierarchical labels and sheet pins of that text. Desktop KiCad opens the same project with the same nets."))));
      render(); show();
    } });
}
