// pcbdialogs/embedded — Place > Embedded Components: parts placed on inner copper layers, inside cavities cut into the
// stackup.  The model and the checks are pcb-tools/embedded.ts (and fab/cavities.ts): a cavity is a rule area named
// "Cavity: In1.Cu to F.Cu, open", an embedded part a footprint whose pads moved to the inner layer.
//
//   Embedded Components Setup...   the check settings (project file junction.embedded), the cavities with their depth
//                                  from the physical stackup, the embedded parts and what is wrong with each
//   Draw Cavity                    the floor and ceiling, then the rule area tool draws the outline
//   Place on Inner Layer...        the selected parts onto an inner layer, with a cavity cut around each if wanted
//   Return to Surface              the selected embedded parts back on their outer layer, as they were
import { E } from "../state";
import { centerOn } from "../../dialogs/editor";
import { adoptProjectFile, canWriteProject, loadProjectFile, saveProjectFile } from "../projectfile";
import { editProject } from "../../canvas/project-file";
import { box, checkField, ensureCss, form, h, messageBox, note, numField, openDialog, selectField, subDialog } from "./ui";

type Pt = [number, number];
interface CavitySpec { floor: string; ceiling: string; open: boolean }
interface CavityDepth { side: "top" | "bottom"; height: number; from: number; to: number; mill: number | null; dielectrics: number[] }
interface CavityInfo { id: string; name: string; poly: Pt[]; spec: CavitySpec; side: "top" | "bottom" | null; depth: CavityDepth | null; area: number; parts: string[]; removed: string[] }
interface EmbeddedPart { id: string; ref: string; layer: string; facing: "top" | "bottom"; cavity: string | null; height: number; heightSource: string; x: number; y: number }
interface Settings { wallClearance: number; copperClearance: number; heightMargin: number; depthTolerance: number }
interface Api {
  embeddedSettings(pro: unknown): Settings; embeddedJson(s: Settings): Record<string, number>;
  embeddedModel(doc: KDoc, pro?: unknown): { cavities: CavityInfo[]; parts: EmbeddedPart[] } | null;
  embeddedMarkers(doc: KDoc, ds: unknown, pro?: unknown): { code: string; text: string; ids: string[] }[];
  cavityNode(doc: KDoc, pts: Pt[], spec: CavitySpec): SNode; cavityProblem(copper: string[], s: CavitySpec): string | null; cavityName(s: CavitySpec): string;
  addCavityChange(doc: KDoc, pts: Pt[], spec: CavitySpec): KChange; editCavityChange(doc: KDoc, id: string, spec: CavitySpec): KChange | null; syncCavityChanges(doc: KDoc): KChange[];
  embedChange(doc: KDoc, id: string, layer: string): KChange; unembedChange(doc: KDoc, id: string): KChange; cavityAround(doc: KDoc, id: string, margin?: number): Pt[];
  embeddedLayerOf(node: SNode): string | null; stackGeometry(doc: KDoc): unknown; cavityDepth(g: unknown, s: CavitySpec): CavityDepth | null;
  beginCavity(node: SNode): void;
}
const API = (): Api | null => ((window as unknown as { PcbTools?: { embedded?: Api } }).PcbTools || {}).embedded || null;
const fmt = (v: number): string => String(Math.round(v * 1000) / 1000);
const copperOf = (doc: KDoc): string[] => {
  const c = ((doc as unknown as { copper?: string[] }).copper || []).slice();
  const inner = c.filter((l) => /^In\d+\.Cu$/.test(l)).sort((a, b) => parseInt(a.slice(2), 10) - parseInt(b.slice(2), 10));
  return ["F.Cu", ...inner, "B.Cu"];
};
const inner = (doc: KDoc): string[] => copperOf(doc).filter((l) => /^In\d+\.Cu$/.test(l));
function boardOk(ctx: ToolCtx, what: string, write = false): { doc: KDoc; api: Api } | null {
  const doc = E.kdoc as KDoc | null, api = API();
  if (!doc || doc.type !== "pcb" || doc.fpEditor) { ctx.toast(`${what} needs a board`); return null; }
  if (write && ctx.viewOnly) { ctx.toast(`${what} needs a board you can edit`); return null; }
  if (!api) { ctx.toast("The board tools are still loading"); return null; }
  if (!inner(doc).length) { messageBox(what, "This board has two copper layers. Embedded parts sit on an inner layer: add layers in Board Setup > Board Editor Layers first."); return null; }
  ensureCss(); return { doc, api };
}
const describe = (d: CavityDepth | null): string => (d ? `${fmt(d.height)} mm${d.mill !== null ? `, routed ${fmt(d.mill)} mm deep` : ", closed"}` : "?");

/** The floor, ceiling and open/closed of a cavity, asked in a small form. */
function askSpec(doc: KDoc, title: string, start: CavitySpec, done: (s: CavitySpec) => void): void {
  const api = API()!, cu = copperOf(doc), floors = inner(doc);
  const floor = selectField<string>(floors.includes(start.floor) ? start.floor : floors[0], floors.map((l) => [l, l] as [string, string]), { key: "floor", onChange: () => refresh() });
  const ceiling = selectField<string>(start.ceiling, cu.map((l) => [l, l] as [string, string]), { key: "ceiling", onChange: () => refresh() });
  const open = checkField(start.open, "Open to the surface (the fab routes it from that side)", { key: "open", onChange: () => refresh() });
  const info = h("p", { class: "pd-note", "data-k": "depth" }, "");
  const spec = (): CavitySpec => ({ floor: floor.get(), ceiling: ceiling.get(), open: open.get() });
  function refresh(): void {
    const s = spec(), bad = api.cavityProblem(cu, s);
    info.textContent = bad ? `Cannot be built: ${bad}.` : `${api.cavityName(s)}: ${describe(api.cavityDepth(api.stackGeometry(doc), s))} of room, from the board's physical stackup.`;
    info.style.color = bad ? "var(--warn)" : "";
  }
  subDialog(title, 500, (body) => {
    body.append(form([["Floor (the part's copper):", floor.el], ["Ceiling:", ceiling.el], ["", open.el]]), info,
      note("The cavity removes the dielectric between the floor and the ceiling. An open cavity reaches the surface on the ceiling's side; a closed one is laminated over."));
    refresh();
  }, () => { const s = spec(), bad = api.cavityProblem(cu, s); if (bad) { messageBox(title, `This cavity cannot be built: ${bad}.`); return false; } done(s); return true; });
}

/** Place > Embedded Components > Draw Cavity. */
export function drawCavity(ctx: ToolCtx): void {
  const ok = boardOk(ctx, "Draw Cavity", true); if (!ok) return;
  const { doc, api } = ok, floors = inner(doc);
  askSpec(doc, "Draw Cavity", { floor: floors[0], ceiling: "F.Cu", open: true }, (s) => {
    api.beginCavity(api.cavityNode(doc, [], s));
    ctx.setTool("rulearea");
    ctx.toast("Draw the cavity: click its corners, double-click to finish");
  });
}

function selectedFootprints(ctx: ToolCtx, doc: KDoc): KItem[] {
  const ids = new Set<string>(ctx.selection || []); if (E.selected) ids.add((E.selected as { id: string }).id);
  return Array.from(ids).map((id) => doc.items.get(id)).filter((it): it is KItem => !!it && it.kind === "footprint");
}

/** Place > Embedded Components > Place on Inner Layer... */
export function placeOnInnerLayer(ctx: ToolCtx): void {
  const ok = boardOk(ctx, "Place on Inner Layer", true); if (!ok) return;
  const { doc, api } = ok;
  const fps = selectedFootprints(ctx, doc);
  if (!fps.length) { messageBox("Place on Inner Layer", "Select the surface-mount parts to embed first."); return; }
  const floors = inner(doc), cu = copperOf(doc);
  const layer = selectField<string>(floors[0], floors.map((l) => [l, l] as [string, string]), { key: "layer", onChange: () => refresh() });
  const cut = checkField(true, "Cut a cavity around each part", { key: "cut", onChange: () => refresh() });
  const open = checkField(true, "Open to the surface on the side the part faces", { key: "open", onChange: () => refresh() });
  const margin = numField(0.25, { key: "margin" });
  const info = h("p", { class: "pd-note", "data-k": "depth" }, "");
  const specFor = (it: KItem): CavitySpec => {
    const up = !(it.layer === "B.Cu"), i = cu.indexOf(layer.get());
    const ceiling = open.get() ? (up ? "F.Cu" : "B.Cu") : (up ? cu[i - 1] : cu[i + 1]);
    return { floor: layer.get(), ceiling, open: open.get() };
  };
  function refresh(): void {
    open.input.disabled = !cut.get();
    const lines = fps.slice(0, 4).map((it) => { const s = specFor(it); const d = api.cavityDepth(api.stackGeometry(doc), s); return `${it.ref}: ${api.cavityName(s)}, ${describe(d)} of room`; });
    info.textContent = cut.get() ? lines.join("; ") + (fps.length > 4 ? ` and ${fps.length - 4} more` : "") : "No cavity is cut: draw one around the parts with Draw Cavity, or the checks will report them.";
  }
  subDialog("Place on Inner Layer", 540, (body) => {
    body.append(note(`${fps.length} part${fps.length === 1 ? "" : "s"}: ${fps.map((f) => f.ref || "?").join(", ")}. Their pads move to the inner layer (no paste or mask: the fabricator places them before lamination); their silkscreen moves to the fab layer.`),
      form([["Inner layer:", layer.el], ["", cut.el], ["", open.el], ["Cavity margin around the courtyard:", margin.el, h("span", { class: "unit" }, "mm")]]), info);
    refresh();
  }, () => {
    const changes: KChange[] = [], errors: string[] = [];
    for (const it of fps) {
      try { changes.push(api.embedChange(doc, it.id, layer.get())); }
      catch (e) { errors.push((e as Error).message); continue; }
      if (cut.get()) {
        const pts = api.cavityAround(doc, it.id, Math.max(0, margin.get() || 0));
        try { if (pts.length >= 3) changes.push(api.addCavityChange(doc, pts, specFor(it))); } catch (e) { errors.push(`${it.ref}: ${(e as Error).message}`); }
      }
    }
    if (changes.length) { ctx.commit(changes, "Place on Inner Layer"); ctx.requestRender(); }
    if (errors.length) messageBox("Place on Inner Layer", errors.join("\n"));
    return true;
  });
}

/** Place > Embedded Components > Return to Surface. */
export function returnToSurface(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null, api = API();
  if (!doc || doc.type !== "pcb" || !api || ctx.viewOnly) { ctx.toast("Return to Surface needs a board you can edit"); return; }
  const fps = selectedFootprints(ctx, doc).filter((it) => api.embeddedLayerOf(it.node));
  if (!fps.length) { messageBox("Return to Surface", "Select embedded parts first (Embedded Components Setup lists them)."); return; }
  ctx.commit(fps.map((it) => api.unembedChange(doc, it.id)), "Return to Surface"); ctx.requestRender();
  ctx.toast(`${fps.length} part${fps.length === 1 ? "" : "s"} back on the surface. Their cavities stay until you delete them.`);
}

/** Place > Embedded Components > Embedded Components Setup... */
export async function openEmbeddedSetup(ctx: ToolCtx): Promise<void> {
  const ok = boardOk(ctx, "Embedded Components Setup"); if (!ok) return;
  const { doc, api } = ok;
  const ro = !canWriteProject() || !!E.viewOnly;
  const pro = await loadProjectFile(); const s = api.embeddedSettings(pro || E.proSettings || null);
  const wall = numField(s.wallClearance, { ro, key: "wall" }), cuc = numField(s.copperClearance, { ro, key: "copper" }), margin = numField(s.heightMargin, { ro, key: "margin" }), tol = numField(s.depthTolerance, { ro, key: "tolerance" });
  const settings = (): Settings => ({ wallClearance: Math.max(0, wall.get() || 0), copperClearance: Math.max(0, cuc.get() || 0), heightMargin: Math.max(0, margin.get() || 0), depthTolerance: Math.max(0, tol.get() || 0) });
  const cavList = h("div", { class: "pd-grid", style: "max-height:200px", "data-k": "cavities" }), partList = h("div", { class: "pd-grid", style: "max-height:160px", "data-k": "parts" });
  const focus = (ids: string[], at: Pt | null): void => { ctx.setHighlight(new Set(ids)); if (at) centerOn(at[0], at[1]); ctx.requestRender(); };
  const draw = (): void => {
    const d = E.kdoc as KDoc, m = api.embeddedModel(d, { junction: { embedded: api.embeddedJson(settings()) } });
    const marks = api.embeddedMarkers(d, null, settings());
    const problems = (id: string): string => { const mine = marks.filter((x) => x.ids.includes(id)); return mine.length ? mine.map((x) => x.text).join("; ") : "none"; };
    const cavs = m ? m.cavities : [], parts = m ? m.parts : [];
    cavList.replaceChildren(cavs.length ? h("table", null, h("thead", null, h("tr", null, ...["Cavity", "Opens", "Room", "Routed depth", "Dielectrics", "Parts", "Problems"].map((t) => h("th", null, t)))),
      h("tbody", null, ...cavs.map((c) => {
        const p = problems(c.id);
        const tr = h("tr", { "data-id": c.id, style: "cursor:pointer" }, h("td", null, c.name), h("td", null, c.side === "bottom" ? "down" : c.side === "top" ? "up" : "?"),
          h("td", null, c.depth ? fmt(c.depth.height) + " mm" : "?"), h("td", null, c.depth && c.depth.mill !== null ? fmt(c.depth.mill) + " mm" : "closed"),
          h("td", null, c.depth ? c.depth.dielectrics.join(", ") : ""), h("td", null, c.parts.join(", ") || "none"), h("td", { style: p !== "none" ? "color:var(--warn)" : "" }, p));
        const mid: Pt | null = c.poly.length ? c.poly.reduce((a, q) => [a[0] + q[0] / c.poly.length, a[1] + q[1] / c.poly.length], [0, 0] as Pt) : null;
        tr.addEventListener("click", () => focus([c.id], mid));
        tr.addEventListener("dblclick", () => { if (ro) return; askSpec(E.kdoc as KDoc, "Cavity", c.spec, (sp) => { const ch = api.editCavityChange(E.kdoc as KDoc, c.id, sp); if (ch) { ctx.commit([ch], "Edit Cavity"); ctx.requestRender(); draw(); } }); });
        return tr;
      }))) : note("No cavities yet. Use Place > Embedded Components > Draw Cavity, or Place on Inner Layer to cut one around a part."));
    partList.replaceChildren(parts.length ? h("table", null, h("thead", null, h("tr", null, ...["Part", "Layer", "Faces", "Height", "Cavity", "Problems"].map((t) => h("th", null, t)))),
      h("tbody", null, ...parts.map((p) => {
        const c = cavs.find((x) => x.id === p.cavity), pr = problems(p.id);
        const tr = h("tr", { "data-id": p.id, style: "cursor:pointer" }, h("td", null, p.ref), h("td", null, p.layer), h("td", null, p.facing === "top" ? "up" : "down"),
          h("td", null, `${fmt(p.height)} mm${p.heightSource === "estimate" ? " (estimate)" : ""}`), h("td", null, c ? c.name : "none"), h("td", { style: pr !== "none" ? "color:var(--warn)" : "" }, pr));
        tr.addEventListener("click", () => focus([p.id], [p.x, p.y]));
        return tr;
      }))) : note("No embedded parts. Select parts and use Place > Embedded Components > Place on Inner Layer."));
  };
  for (const f of [wall, cuc, margin, tol]) f.input.addEventListener("change", draw);
  openDialog({ title: "Embedded Components Setup", width: 980, readOnly: ro, persist: true,
    build(body) {
      body.append(h("div", { style: "display:flex;flex-direction:column;gap:10px" },
        note("Embedded parts sit on an inner copper layer inside a cavity cut into the stackup. Depths come from Board Setup > Physical Stackup. Click a row to find it on the board; double-click a cavity to change its layers."),
        box("Cavities", cavList), box("Embedded parts", partList),
        box("Checks", form([
          ["Pad to cavity wall:", wall.el, h("span", { class: "unit" }, "mm"), "An embedded part's pads keep this far from the routed wall"],
          ["Copper to cavity wall:", cuc.el, h("span", { class: "unit" }, "mm"), "Tracks, vias and pads on the layers a cavity cuts keep this far from it"],
          ["Height margin:", margin.el, h("span", { class: "unit" }, "mm"), "A closed cavity is at least this much taller than its parts"],
          ["Depth tolerance:", tol.el, h("span", { class: "unit" }, "mm"), "For the fab notes of open cavities (depth-controlled routing)"],
        ]))));
      draw();
    },
    ok: () => {
      if (ro) return true;
      void (async () => {
        if (pro) {
          const res = editProject(pro, [{ path: ["junction", "embedded"], value: api.embeddedJson(settings()) as never }]);
          if (res.changed.length) { const saved = await saveProjectFile(res.text, res.changed); if (!saved) { ctx.toast("Could not save the project file"); return; } adoptProjectFile(res.text); }
        } else ctx.toast("This board has no project file: the check settings cannot be kept");
        const ch = api.syncCavityChanges(E.kdoc as KDoc); if (ch.length) ctx.commit(ch, "Embedded Components Setup");
        ctx.requestRender();
      })();
      ctx.setHighlight(null);
      return true;
    },
    cancel: () => { ctx.setHighlight(null); ctx.requestRender(); return true; } });
}

/** Board Setup > Physical Stackup: the board's cavities, the dielectrics each cuts and the room it leaves (from the
 *  stackup as saved), or null when the board has none. */
export function stackupCavitiesBox(): HTMLElement | null {
  const doc = E.kdoc as KDoc | null, api = API(); if (!doc || doc.type !== "pcb" || !api) return null;
  let m: ReturnType<Api["embeddedModel"]> = null; try { m = api.embeddedModel(doc, E.proSettings || null); } catch { m = null; }
  if (!m || !m.cavities.length) return null;
  return box("Cavities (Place > Embedded Components)", h("div", { class: "pd-grid", style: "max-height:120px", "data-k": "stackupCavities" }, h("table", null,
    h("thead", null, h("tr", null, ...["Cavity", "Cuts dielectric", "Room", "Routed depth", "Parts"].map((t) => h("th", null, t)))),
    h("tbody", null, ...m.cavities.map((c) => h("tr", null, h("td", null, c.name), h("td", null, c.depth ? c.depth.dielectrics.map((d) => `dielectric ${d}`).join(", ") : "?"),
      h("td", null, c.depth ? fmt(c.depth.height) + " mm" : "?"), h("td", null, c.depth && c.depth.mill !== null ? fmt(c.depth.mill) + " mm" : "closed"), h("td", null, c.parts.join(", ") || "none")))))),
    note("Depths are from the stackup as saved; they follow any change here once you press OK."));
}
