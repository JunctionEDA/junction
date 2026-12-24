// pcbdialogs/rigid-flex — Place > Rigid-Flex: the flex stackups of the board (Rigid-Flex Setup...) and the tools that
// draw a flex region, a bend area or a stiffener.  The model and the checks are pcb-tools/rigid-flex.ts: stackups in
// the project file (junction.rigid_flex), regions as named rule areas whose layers and keep-outs follow the stackup.
//
// Setup's OK writes the project file (one PROJECT_FILE change, like Board Setup) and, in one board commit, brings
// every area's layers and keep-outs in line with its stackup (a renamed stackup renames its regions too).
import { E } from "../state";
import { centerOn } from "../../dialogs/editor";
import { adoptProjectFile, canWriteProject, loadProjectFile, saveProjectFile } from "../projectfile";
import { editProject } from "../../canvas/project-file";
import { box, ensureCss, form, grid, gridButtons, h, messageBox, note, numField, openDialog, selectField, subDialog, type CellValue } from "./ui";

interface FlexStackup { name: string; layers: string[]; copper: number; core: number; coreMaterial: string; epsilonR: number; coverlayTop: number; coverlayBottom: number; coverlayMaterial: string; dynamic: boolean }
interface RigidFlexSettings { stackups: FlexStackup[]; transitionClearance: number; bendFactors: { single: number; double: number; multi: number; dynamic: number }; bendAngleTolerance: number }
interface BendSpec { radius: number; angle: number; inner: "top" | "bottom" }
interface StiffenerSpec { material: string; thickness: number; side: "top" | "bottom" }
interface FlexArea { id: string; kind: "flex" | "bend" | "stiffener"; name: string; poly: [number, number][]; stackup?: string; bend?: BendSpec; stiffener?: StiffenerSpec }
interface RfApi {
  rigidFlexSettings(pro: unknown): RigidFlexSettings; rigidFlexJson(s: RigidFlexSettings): Record<string, unknown>; flexStackup(o: Partial<FlexStackup> & { name: string }): FlexStackup;
  presetStackups(copper: string[]): FlexStackup[]; flexThickness(t: FlexStackup): number; minBendRadius(t: FlexStackup, s: RigidFlexSettings): number;
  flexAreas(doc: KDoc): FlexArea[]; syncFlexAreaChanges(doc: KDoc, s: RigidFlexSettings, renames?: Map<string, string>): KChange[];
  flexAreaNode(doc: KDoc, pts: [number, number][], kind: string, name: string, st: FlexStackup | null, side?: string): SNode;
  flexName(stackup: string): string; bendName(b: BendSpec): string; stiffenerName(t: StiffenerSpec): string;
  beginArea(node: SNode): void; editAreaChange(doc: KDoc, id: string, kind: string, name: string, st: FlexStackup | null, side?: string): KChange | null; rigidFlexMarkers(doc: KDoc, ds: unknown, pro?: unknown): { code: string; severity: string; text: string; x: number; y: number; ids: string[] }[];
}
const RF = (): RfApi | null => ((window as unknown as { PcbTools?: { rigidFlex?: RfApi } }).PcbTools || {}).rigidFlex || null;

const um = (mm: number): number => Math.round(mm * 1e4) / 10;
const fromUm = (v: CellValue): number => { const n = typeof v === "number" ? v : parseFloat(String(v)); return Number.isFinite(n) && n >= 0 ? n / 1000 : 0; };
const fmt = (v: number): string => String(Math.round(v * 1000) / 1000);

async function currentSettings(): Promise<{ pro: string | null; s: RigidFlexSettings }> {
  const pro = await loadProjectFile(), api = RF()!;
  return { pro, s: api.rigidFlexSettings(pro || E.proSettings || null) };
}
const boardCopper = (doc: KDoc): string[] => { const c = (doc as unknown as { copper?: string[] }).copper; return c && c.length ? c : ["F.Cu", "B.Cu"]; };

/** Save the settings in the project file and re-sync the areas. */
async function saveSettings(ctx: ToolCtx, pro: string | null, s: RigidFlexSettings, renames: Map<string, string>): Promise<boolean> {
  const api = RF()!;
  if (pro) {
    const res = editProject(pro, [{ path: ["junction", "rigid_flex"], value: api.rigidFlexJson(s) as never }]);
    if (res.changed.length) { const ok = await saveProjectFile(res.text, res.changed); if (!ok) { ctx.toast("Could not save the project file"); return false; } adoptProjectFile(res.text); }
  } else { ctx.toast("This board has no project file: the flex stackups cannot be kept"); return false; }
  const ch = api.syncFlexAreaChanges(E.kdoc as KDoc, s, renames);
  if (ch.length) ctx.commit(ch, "Rigid-Flex Setup");
  ctx.requestRender();
  return true;
}

/** Place > Rigid-Flex > Rigid-Flex Setup... */
export async function openRigidFlexSetup(ctx: ToolCtx): Promise<void> {
  const doc = E.kdoc as KDoc | null, api = RF();
  if (!doc || doc.type !== "pcb" || doc.fpEditor) { ctx.toast("Rigid-Flex Setup needs a board"); return; }
  if (!api) { ctx.toast("The board tools are still loading"); return; }
  ensureCss();
  const ro = !canWriteProject() || !!E.viewOnly;
  const { pro, s } = await currentSettings();
  const copper = boardCopper(doc);
  const toRow = (t: FlexStackup, orig: string): Record<string, CellValue> => ({ orig, name: t.name, layers: t.layers.join(", "), copper: um(t.copper), core: um(t.core), coreMaterial: t.coreMaterial,
    covTop: um(t.coverlayTop), covBot: um(t.coverlayBottom), dynamic: t.dynamic, thick: fmt(api.flexThickness(t)) + " mm", minR: fmt(api.minBendRadius(t, s)) + " mm" });
  const fromRow = (r: Record<string, CellValue>): FlexStackup => api.flexStackup({ name: String(r.name || "").trim(), layers: String(r.layers || "").split(/[,\s]+/).map((x) => x.trim()).filter(Boolean),
    copper: fromUm(r.copper), core: fromUm(r.core), coreMaterial: String(r.coreMaterial || "Polyimide"), coverlayTop: fromUm(r.covTop), coverlayBottom: fromUm(r.covBot), dynamic: !!r.dynamic });
  const g = grid([
    { label: "Name", key: "name", width: "150px" }, { label: "Copper layers", key: "layers", width: "120px", tip: `Board copper layers this flex keeps (of ${copper.join(", ")})` },
    { label: "Copper µm", key: "copper", type: "num" }, { label: "Core µm", key: "core", type: "num" }, { label: "Core", key: "coreMaterial" },
    { label: "Coverlay top µm", key: "covTop", type: "num" }, { label: "Coverlay bottom µm", key: "covBot", type: "num" }, { label: "Dynamic", key: "dynamic", type: "check", tip: "Bends in use (a hinge): needs a far larger radius" },
    { label: "Thickness", key: "thick", type: "ro" }, { label: "Min. bend R", key: "minR", type: "ro" },
  ], s.stackups.map((t) => toRow(t, t.name)), { ro, height: "200px", key: "stackups", onChange: () => refreshRo() });
  function refreshRo(): void {
    const rows = g.rows(); let changed = false;
    for (const r of rows) { const t = fromRow(r), th = fmt(api!.flexThickness(t)) + " mm", mr = fmt(api!.minBendRadius(t, settings())) + " mm"; if (r.thick !== th || r.minR !== mr) { r.thick = th; r.minR = mr; changed = true; } }
    if (changed) g.refresh();
  }
  const bar = gridButtons(g, () => toRow(api.flexStackup({ name: uniqueName("Flex"), layers: [copper[0], copper.includes("B.Cu") ? "B.Cu" : copper[copper.length - 1]] }), ""), { ro, onChange: () => refreshRo() });
  const presetBtn = h("button", { class: "btn", type: "button", disabled: ro, "data-k": "presets" }, "Add 1L and 2L polyimide");
  presetBtn.addEventListener("click", () => { const rows = g.rows(); for (const t of api.presetStackups(copper)) if (!rows.some((r) => r.name === t.name)) rows.push(toRow(t, "")); g.refresh(); refreshRo(); });
  function uniqueName(base: string): string { const names = new Set(g.rows().map((r) => String(r.name))); let i = 1; while (names.has(`${base} ${i}`)) i++; return `${base} ${i}`; }

  const tc = numField(s.transitionClearance, { ro, key: "transition" });
  const ang = numField(s.bendAngleTolerance, { ro, key: "angleTol" });
  const f1 = numField(s.bendFactors.single, { ro, key: "f1" }), f2 = numField(s.bendFactors.double, { ro, key: "f2" }), f3 = numField(s.bendFactors.multi, { ro, key: "f3" }), fd = numField(s.bendFactors.dynamic, { ro, key: "fd" });
  for (const f of [f1, f2, f3, fd]) f.input.addEventListener("change", () => refreshRo());
  function settings(): RigidFlexSettings {
    return { stackups: g.rows().map(fromRow), transitionClearance: Math.max(0, tc.get() || 0), bendAngleTolerance: Math.max(0, ang.get() || 0),
      bendFactors: { single: f1.get() || 6, double: f2.get() || 12, multi: f3.get() || 24, dynamic: fd.get() || 100 } };
  }

  // the areas on the board
  const areaList = h("div", { class: "pd-grid", style: "max-height:180px", "data-k": "areas" });
  const drawAreas = (): void => {
    const areas = api.flexAreas(E.kdoc as KDoc);
    const marks = api.rigidFlexMarkers(E.kdoc as KDoc, null, settings());
    areaList.replaceChildren(areas.length ? h("table", null, h("thead", null, h("tr", null, h("th", null, "Area"), h("th", null, "Kind"), h("th", null, "Problems"))),
      h("tbody", null, ...areas.map((a) => {
        const mine = marks.filter((m) => m.ids.includes(a.id));
        const tr = h("tr", { "data-id": a.id, style: "cursor:pointer" }, h("td", null, a.name), h("td", null, a.kind), h("td", { style: mine.length ? "color:var(--warn)" : "" }, mine.length ? mine.map((m) => m.text).join("; ") : "none"));
        tr.addEventListener("click", () => { ctx.setHighlight(new Set([a.id])); if (a.poly.length) { const c = a.poly.reduce((p, q) => [p[0] + q[0] / a.poly.length, p[1] + q[1] / a.poly.length], [0, 0]); centerOn(c[0], c[1]); } ctx.requestRender(); });
        tr.addEventListener("dblclick", () => { editArea(ctx, a, settings(), drawAreas); });
        return tr;
      }))) : note("No rigid-flex areas yet. Use Place > Rigid-Flex > Draw Flex Region, Draw Bend Area and Draw Stiffener."));
  };

  const validate = (): string | null => {
    const st = settings(), seen = new Set<string>();
    for (const t of st.stackups) {
      if (!t.name) return "Every flex stackup needs a name.";
      if (seen.has(t.name)) return `Two stackups are called "${t.name}".`; seen.add(t.name);
      const bad = t.layers.filter((l) => !copper.includes(l)); if (bad.length) return `"${t.name}" keeps ${bad.join(", ")}, which the board does not have (it has ${copper.join(", ")}).`;
      if (!t.layers.length) return `"${t.name}" keeps no copper layer.`;
    }
    return null;
  };
  openDialog({ title: "Rigid-Flex Setup", width: 1040, readOnly: ro, persist: true,
    build(body) {
      body.append(h("div", { style: "display:flex;flex-direction:column;gap:10px" },
        note("Rigid areas use the board's own stackup (Board Setup > Physical Stackup). Each flex region on the board names one of these stackups; its rule area keeps copper off the layers the flex does not have."),
        box("Flex stackups", g.el, h("div", { style: "display:flex;gap:8px;align-items:center" }, bar, presetBtn)),
        box("Checks", form([
          ["Transition clearance:", tc.el, h("span", { class: "unit" }, "mm"), "Vias, holes and pads keep this far from the edge between rigid and flex"],
          ["Track angle at bends:", ang.el, h("span", { class: "unit" }, "°"), "How far a track crossing a bend may be from square to the bend line"],
          ["Bend radius × thickness:", h("span", { style: "display:flex;gap:6px;align-items:center" }, "1 layer", f1.el, "2 layers", f2.el, "more", f3.el, "dynamic", fd.el), null, "Minimum bend radius as a multiple of the flex thickness (typical fab guidance after IPC-2223)"],
        ])),
        box("Areas on this board (double-click to edit)", areaList)));
      drawAreas();
    },
    ok: () => {
      if (ro) return true;
      const err = validate(); if (err) { messageBox("Rigid-Flex Setup", err); return false; }
      const renames = new Map<string, string>();
      for (const r of g.rows()) if (r.orig && r.orig !== r.name) renames.set(String(r.orig), String(r.name));
      void saveSettings(ctx, pro, settings(), renames);
      ctx.setHighlight(null);
      return true;
    },
    cancel: () => { ctx.setHighlight(null); ctx.requestRender(); return true; } });
}

/** The properties of one area (its stackup, its bend, its stiffener), then its name and rules replaced. */
function editArea(ctx: ToolCtx, a: FlexArea, s: RigidFlexSettings, then: () => void): void {
  const api = RF()!, doc = E.kdoc as KDoc;
  askArea(a.kind, s, a, (name, st, side) => {
    const c = api.editAreaChange(doc, a.id, a.kind, name, st, side); if (!c) return;
    ctx.commit([c], "Edit Rigid-Flex Area"); ctx.requestRender(); then();
  });
}

/** The small form for a new or edited area; `done` gets its name, stackup and side. */
function askArea(kind: "flex" | "bend" | "stiffener", s: RigidFlexSettings, a: FlexArea | null, done: (name: string, st: FlexStackup | null, side?: "top" | "bottom") => void): void {
  const api = RF()!;
  if (kind === "flex") {
    if (!s.stackups.length) { messageBox("Draw Flex Region", "The board has no flex stackup yet. Add one in Place > Rigid-Flex > Rigid-Flex Setup... first."); return; }
    const pick = selectField(a && a.stackup && s.stackups.some((t) => t.name === a.stackup) ? a.stackup : s.stackups[0].name, s.stackups.map((t) => [t.name, `${t.name} (${t.layers.join(", ")}, ${fmt(api.flexThickness(t))} mm)`] as [string, string]), { key: "stackup" });
    subDialog(a ? "Flex Region" : "Draw Flex Region", 460, (body) => { body.append(form([["Stackup:", pick.el]]), note("The region keeps copper off the board layers this stackup does not have.")); },
      () => { const st = s.stackups.find((t) => t.name === pick.get()) || null; done(api.flexName(pick.get()), st); });
    return;
  }
  if (kind === "bend") {
    const b = (a && a.bend) || { radius: 1, angle: 90, inner: "top" as const };
    const r = numField(b.radius, { key: "radius" }), ang = numField(b.angle, { key: "angle" }), side = selectField<string>(b.inner, [["top", "Top (front)"], ["bottom", "Bottom (back)"]], { key: "inner" });
    subDialog(a ? "Bend Area" : "Draw Bend Area", 460, (body) => {
      body.append(form([["Inner bend radius:", r.el, h("span", { class: "unit" }, "mm")], ["Bend angle:", ang.el, h("span", { class: "unit" }, "°")], ["Inside of the bend:", side.el]]),
        note("Vias, pads and parts are kept out of the bend. Draw the area across the flex; its bend line is the area's long middle line."));
    }, () => { const spec: BendSpec = { radius: Math.max(0.01, r.get() || 1), angle: Math.max(1, Math.min(360, ang.get() || 90)), inner: side.get() === "bottom" ? "bottom" : "top" }; done(api.bendName(spec), null); });
    return;
  }
  const t = (a && a.stiffener) || { material: "FR4", thickness: 0.2, side: "bottom" as const };
  const mat = selectField<string>(["FR4", "Polyimide", "Stainless steel", "Aluminium"].includes(t.material) ? t.material : "FR4", [["FR4", "FR4"], ["Polyimide", "Polyimide"], ["Stainless steel", "Stainless steel"], ["Aluminium", "Aluminium"]], { key: "material" });
  const th = numField(t.thickness, { key: "thickness" }), side = selectField<string>(t.side, [["bottom", "Bottom (back)"], ["top", "Top (front)"]], { key: "side" });
  subDialog(a ? "Stiffener" : "Draw Stiffener", 460, (body) => { body.append(form([["Material:", mat.el], ["Thickness:", th.el, h("span", { class: "unit" }, "mm")], ["Side:", side.el]]), note("Put a stiffener under every part that stands on the flex, on the side away from the part.")); },
    () => { const spec: StiffenerSpec = { material: mat.get(), thickness: Math.max(0.01, th.get() || 0.2), side: side.get() === "top" ? "top" : "bottom" }; done(api.stiffenerName(spec), null, spec.side); });
}

/** Place > Rigid-Flex > Draw Flex Region / Draw Bend Area / Draw Stiffener: the area's settings, then the rule area tool
 *  draws its outline with them (no zone properties dialog). */
export async function drawFlexArea(ctx: ToolCtx, kind: "flex" | "bend" | "stiffener"): Promise<void> {
  const doc = E.kdoc as KDoc | null, api = RF();
  if (!doc || doc.type !== "pcb" || doc.fpEditor || ctx.viewOnly) { ctx.toast("Rigid-flex areas are drawn on a board you can edit"); return; }
  if (!api) { ctx.toast("The board tools are still loading"); return; }
  ensureCss();
  const { s } = await currentSettings();
  askArea(kind, s, null, (name, st, side) => {
    api.beginArea(api.flexAreaNode(doc, [], kind, name, st, side));
    ctx.setTool("rulearea");
    ctx.toast(`Draw the ${kind === "flex" ? "flex region" : kind === "bend" ? "bend area" : "stiffener"}: click its corners, double-click to finish`);
  });
}
