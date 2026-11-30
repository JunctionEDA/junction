// pcbdialogs/hdi — Place > HDI Setup...: the board's HDI structure (build-up layers per side or any-layer), the
// fabricator's microvia limits and via-in-pad rule, and what the board needs: the presses of its sequential
// lamination with what is drilled after each, the vias by span, and the HDI checks' findings.  The model and the
// checks are pcb-tools/hdi.ts; the settings go in the project file under junction.hdi (one PROJECT_FILE change,
// like Board Setup), and "Fill and cap vias in pads" is one board commit.
import { E } from "../state";
import { adoptProjectFile, canWriteProject, loadProjectFile, saveProjectFile } from "../projectfile";
import { editProject } from "../../canvas/project-file";
import { box, checkField, ensureCss, form, h, messageBox, note, numField, openDialog, selectField } from "./ui";

type ViaInPad = "filled_capped" | "filled" | "allowed" | "forbidden";
type Stacked = "allowed" | "staggered" | "limited";
interface HdiSettings { buildUp: number; anyLayer: boolean; stacked: Stacked; maxStacked: number; microviaDrillMin: number; microviaDrillMax: number; microviaAspectMax: number; laserDepthMax: number; viaInPad: ViaInPad; microviasCopperFilled: boolean; maxCycles: number }
interface Press { cycle: number; top: string; bottom: string; adds: string[] }
interface Report { enabled: boolean; structure: string; ipc2226_type: string; copper_layers: number; build_up: number; presses: Press[]; cycles_needed: number; max_cycles: number; spans: { type: string; from: string; to: string; count: number; laminable: boolean; press?: number }[]; mechanical_spans: string[]; laser_pairs: string[]; vias_in_pads: number; vias_in_pads_unfilled: number; stacked_columns: number; deepest_stack: number }
interface HdiApi {
  hdiSettings(pro: unknown): HdiSettings; hdiJson(s: HdiSettings): Record<string, unknown>; hdiReport(doc: KDoc, s: HdiSettings): Report;
  hdiMarkers(doc: KDoc, ds: unknown, pro?: unknown): { code: string; severity: string; text: string; x: number; y: number; ids: string[] }[];
  viaInPadFixes(doc: KDoc, s: HdiSettings): KChange[];
}
const API = (): HdiApi | null => ((window as unknown as { PcbTools?: { hdi?: HdiApi } }).PcbTools || {}).hdi || null;

/** Place > HDI Setup... */
export async function openHdiSetup(ctx: ToolCtx): Promise<void> {
  const doc = E.kdoc as KDoc | null, api = API();
  if (!doc || doc.type !== "pcb" || doc.fpEditor) { ctx.toast("HDI Setup needs a board"); return; }
  if (!api) { ctx.toast("The board tools are still loading"); return; }
  ensureCss();
  const ro = !canWriteProject() || !!E.viewOnly;
  const pro = await loadProjectFile();
  const s = api.hdiSettings(pro || E.proSettings || null);
  const copper = ((doc as unknown as { copper?: string[] }).copper || ["F.Cu", "B.Cu"]).length;
  const maxB = Math.max(0, Math.floor((copper - 2) / 2));

  const buildUp = selectField<number>(Math.min(s.buildUp, maxB), Array.from({ length: maxB + 1 }, (_, i) => [i, i === 0 ? "None (not HDI)" : `${i} per side (${i}+${copper - 2 * i}+${i})`] as [number, string]), { ro, key: "buildUp", onChange: () => refresh() });
  const anyLayer = checkField(s.anyLayer, "Any-layer (every layer pair is a microvia layer)", { ro, key: "anyLayer", onChange: () => refresh() });
  const stacked = selectField<string>(s.stacked, [["allowed", "Allowed"], ["staggered", "Staggered only"], ["limited", "Limited depth"]], { ro, key: "stacked", onChange: () => refresh() });
  const maxStacked = numField(s.maxStacked, { ro, key: "maxStacked", digits: 0 });
  const dMin = numField(s.microviaDrillMin, { ro, key: "drillMin" }), dMax = numField(s.microviaDrillMax, { ro, key: "drillMax" });
  const aspect = numField(s.microviaAspectMax, { ro, key: "aspect" }), depth = numField(s.laserDepthMax, { ro, key: "depth" });
  const vip = selectField<string>(s.viaInPad, [["filled_capped", "Filled and capped (IPC-4761 VII)"], ["filled", "Filled (IPC-4761 V/VI)"], ["allowed", "Allowed as drilled"], ["forbidden", "Forbidden"]], { ro, key: "viaInPad", onChange: () => refresh() });
  const cuFilled = checkField(s.microviasCopperFilled, "Microvias are copper filled by the fabricator", { ro, key: "cuFilled", onChange: () => refresh() });
  const cycles = numField(s.maxCycles, { ro, key: "maxCycles", digits: 0 });
  for (const f of [maxStacked, dMin, dMax, aspect, depth, cycles]) f.input.addEventListener("change", () => refresh());

  function settings(): HdiSettings {
    return { buildUp: Number(buildUp.get()) || 0, anyLayer: anyLayer.get(), stacked: stacked.get() as Stacked, maxStacked: Math.max(1, Math.round(maxStacked.get() || 2)),
      microviaDrillMin: Math.max(0, dMin.get() || 0), microviaDrillMax: Math.max(0, dMax.get() || 0), microviaAspectMax: Math.max(0.1, aspect.get() || 1), laserDepthMax: Math.max(0.01, depth.get() || 0.1),
      viaInPad: vip.get() as ViaInPad, microviasCopperFilled: cuFilled.get(), maxCycles: Math.max(1, Math.round(cycles.get() || 3)) };
  }

  const reportEl = h("div", { "data-k": "report", style: "display:flex;flex-direction:column;gap:6px" });
  const problems = h("div", { class: "pd-grid", style: "max-height:160px", "data-k": "problems" });
  function refresh(): void {
    const st = settings(); const r = api!.hdiReport(E.kdoc as KDoc, st);
    const marks = api!.hdiMarkers(E.kdoc as KDoc, null, st);
    reportEl.replaceChildren(
      h("div", null, h("b", null, r.structure ? `${r.structure} · ` : ""), `${r.copper_layers} copper layers${r.ipc2226_type ? ` · IPC-2226 ${r.ipc2226_type}` : ""} · ${r.cycles_needed} lamination cycle${r.cycles_needed === 1 ? "" : "s"} (fabricator allows ${r.max_cycles})`),
      r.presses.length ? h("table", null, h("thead", null, h("tr", null, h("th", null, "Press"), h("th", null, "Sub-stack"), h("th", null, "Adds"))),
        h("tbody", null, ...r.presses.map((p) => h("tr", null, h("td", null, String(p.cycle)), h("td", null, `${p.top} – ${p.bottom}`), h("td", null, p.adds.join(", ")))))) : note("One press: a standard multilayer board (choose build-up layers to plan a sequential lamination)."),
      h("div", null, `Mechanical drill spans: ${r.mechanical_spans.join(", ") || "none"}`), h("div", null, `Laser (microvia) layer pairs: ${r.laser_pairs.join(", ") || "none"}`),
      r.spans.length ? h("table", null, h("thead", null, h("tr", null, h("th", null, "Vias"), h("th", null, "Span"), h("th", null, "Count"), h("th", null, "Buildable"))),
        h("tbody", null, ...r.spans.map((x) => h("tr", null, h("td", null, x.type.replace("_", "/")), h("td", null, `${x.from} – ${x.to}`), h("td", null, String(x.count)), h("td", { style: x.laminable ? "" : "color:var(--err)" }, x.laminable ? (x.press ? `after press ${x.press}` : "yes") : "no"))))) : "",
      h("div", null, `Vias in pads: ${r.vias_in_pads} (${r.vias_in_pads_unfilled} not filled as required) · stacked microvia columns: ${r.stacked_columns}${r.deepest_stack ? `, deepest ${r.deepest_stack}` : ""}`));
    problems.replaceChildren(marks.length ? h("table", null, h("thead", null, h("tr", null, h("th", null, "Check"), h("th", null, "Problem"))),
      h("tbody", null, ...marks.slice(0, 200).map((m) => { const tr = h("tr", { style: "cursor:pointer" }, h("td", null, m.code), h("td", { style: m.severity === "error" ? "color:var(--err)" : "color:var(--warn)" }, m.text)); tr.addEventListener("click", () => { if (m.ids.length) ctx.setHighlight(new Set(m.ids)); ctx.requestRender(); }); return tr; })))
      : note("No HDI problems."));
  }

  const fixBtn = h("button", { class: "btn", type: "button", disabled: ro || !!ctx.viewOnly, "data-k": "fixVip" }, "Fill and cap vias in pads");
  fixBtn.addEventListener("click", () => { const ch = api.viaInPadFixes(E.kdoc as KDoc, settings()); if (!ch.length) { ctx.toast("Every via in a pad is already filled as required"); return; } ctx.commit(ch, "Fill and Cap Vias in Pads"); ctx.toast(`${ch.length} via${ch.length === 1 ? "" : "s"} filled${settings().viaInPad === "filled" ? "" : " and capped"}`); refresh(); ctx.requestRender(); });

  openDialog({ title: "HDI Setup", width: 900, readOnly: ro, persist: true,
    build(body) {
      body.append(h("div", { style: "display:flex;flex-direction:column;gap:10px" },
        note("The layer stack and its dielectrics are Board Setup > Physical Stackup. Here: how the board is pressed (build-up layers on a core) and the fabricator's HDI limits. The HDI checks run with the DRC."),
        box("Structure", form([["Build-up layers:", buildUp.el, null, "Layers laminated one at a time onto each side of the core, each reached by laser-drilled microvias"], anyLayer.el, ["Fabricator's lamination cycles:", cycles.el, null, "The most presses the fabricator offers"]])),
        box("Microvias", form([["Laser drill:", h("span", { style: "display:flex;gap:6px;align-items:center" }, dMin.el, "to", dMax.el), h("span", { class: "unit" }, "mm")], ["Max aspect ratio (depth : drill):", aspect.el], ["Max laser depth:", depth.el, h("span", { class: "unit" }, "mm")],
          ["Stacked microvias:", stacked.el, null, "Staggered microvias cost less and are more reliable; stacked ones must be copper filled"], ["Max stack depth:", maxStacked.el], cuFilled.el])),
        box("Via in pad", form([["Vias in pads:", vip.el], fixBtn])),
        box("This board", reportEl), box("Problems (click to highlight)", problems)));
      refresh();
    },
    ok: () => {
      if (ro) return true;
      const st = settings();
      if (st.microviaDrillMin > st.microviaDrillMax) { messageBox("HDI Setup", "The laser drill's minimum is larger than its maximum."); return false; }
      if (!pro) { ctx.toast("This board has no project file: the HDI settings cannot be kept"); return true; }
      const res = editProject(pro, [{ path: ["junction", "hdi"], value: api.hdiJson(st) as never }]);
      if (res.changed.length) void saveProjectFile(res.text, res.changed).then((ok) => { if (!ok) ctx.toast("Could not save the project file"); else { adoptProjectFile(res.text); ctx.requestRender(); } });
      ctx.setHighlight(null);
      return true;
    },
    cancel: () => { ctx.setHighlight(null); ctx.requestRender(); return true; } });
}
