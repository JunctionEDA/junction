// sketch-insert-file.tsx — the Insert DXF/SVG sketch tool: a drawing file's lines, arcs, circles, ellipses and
// curves become entities of the open sketch (sketch/import-dxf.ts, import-svg.ts, import-shapes.ts).  The dialog
// asks what one unit of the file is, a scale and where the drawing goes; ends that meet are joined, so a closed
// outline of the file is a region an Extrude can use.  Nothing is constrained: the curves can be dragged,
// trimmed and dimensioned like drawn ones.  A .dxf or .svg file dropped on the viewport while a sketch is open
// does the same.
import { Select } from "../../../shared/components/Select";
import { defineTool } from "../core/tool";
import { sketchEditor } from "../sketch/editor";
import { readDxf } from "../sketch/import-dxf";
import { DRAWING_UNIT_MM, countsText, placeShapes, shapesBox, sketchEntities, skippedText, type DrawingUnit, type ImportedDrawing, type PlaceOptions } from "../sketch/import-shapes";
import { drawingFormat, readSvg } from "../sketch/import-svg";
import type { PartStudio } from "../ui/studio";
import { openDialog, type DialogHandle } from "./_dialog";

const ACCEPT = [".dxf", ".svg"];
const row = "grid grid-cols-[110px_minmax(0,1fr)] items-center gap-x-2 min-h-7";

interface Options { unit: "file" | DrawingUnit; scale: number; anchor: NonNullable<PlaceOptions["anchor"]> }
const PREFS = "junction.cad.insert-drawing";

function saved(): Options {
  let o: Partial<Options> = {};
  try { o = JSON.parse(localStorage.getItem(PREFS) || "{}"); } catch (e) { o = {}; }
  // the unit is the file's each time: what one file was in says nothing about the next
  return { unit: "file", scale: 1, anchor: o.anchor === "corner" || o.anchor === "center" ? o.anchor : "file" };
}

const placeOptions = (d: ImportedDrawing, o: Options): PlaceOptions => ({ unitMm: o.unit === "file" ? d.unitMm || 1 : DRAWING_UNIT_MM[o.unit], scale: o.scale, anchor: o.anchor });
const n2 = (v: number): string => String(+v.toFixed(Math.abs(v) >= 100 ? 1 : 3));

function Form({ name, d, o, set }: { name: string; d: ImportedDrawing; o: Options; set(patch: Partial<Options>): void }) {
  const ok = o.scale > 0 && Number.isFinite(o.scale);
  const placed = ok ? placeShapes(d.shapes, placeOptions(d, o)) : [];
  const box = shapesBox(placed), made = sketchEntities(placed, (() => { let n = 0; return (p: string) => p + ++n; })());
  const left = skippedText(d.skipped);
  return (
    <div className="flex flex-col gap-1.5 text-sm" data-insert-drawing>
      <p className="m-0 text-ink-2 truncate" title={name}>{name}</p>
      <label className={row}><span className="text-ink-2">File unit</span>
        <Select className="input w-full" value={o.unit} data={{ param: "unit" }} onChange={(v) => set({ unit: v as Options["unit"] })}
          options={[{ value: "file", label: d.unitName ? `As the file says (${d.unitName})` : "The file does not say (millimetres)" },
            { value: "mm", label: "Millimetres" }, { value: "cm", label: "Centimetres" }, { value: "m", label: "Metres" }, { value: "in", label: "Inches" }, { value: "px", label: "Pixels (1/96 inch)" }]} />
      </label>
      <label className={row} title="A factor on every length of the drawing"><span className="text-ink-2">Scale</span>
        <input className="input mono w-full" inputMode="decimal" defaultValue={o.scale} data-param="scale" onChange={(ev) => set({ scale: Number(ev.target.value) })} />
      </label>
      <label className={row}><span className="text-ink-2">Position</span>
        <Select className="input w-full" value={o.anchor} data={{ param: "anchor" }} onChange={(v) => set({ anchor: v as Options["anchor"] })}
          options={[{ value: "file", label: "As in the file" }, { value: "corner", label: "Lower left corner on the origin" }, { value: "center", label: "Centre on the origin" }]} />
      </label>
      <p className="m-0 mt-1 min-h-5 text-xs text-ink-2" role="status" data-insert-status>
        {ok ? `${countsText(made.counts)}, ${n2(box[2] - box[0])} × ${n2(box[3] - box[1])} mm.` : "The scale must be more than zero."}
        {left ? ` Left out: ${left}.` : ""}
      </p>
    </div>
  );
}

/** Put a drawing file into the open sketch, after asking how. */
export async function insertDrawing(studio: PartStudio, file: File): Promise<void> {
  const ed = sketchEditor(studio);
  if (!ed.getState().open) { studio.host.toast("Open a sketch first: a DXF or SVG drawing goes into a sketch.", 4000); return; }
  let d: ImportedDrawing;
  try {
    const text = await file.text();
    const format = drawingFormat(file.name, text);
    if (!format) throw new Error(`“${file.name}” is not a DXF or SVG file.`);
    d = format === "dxf" ? readDxf(text) : readSvg(text);
  } catch (e) { studio.host.toast(String((e as Error).message || e), 6000); return; }
  let o = saved();
  const draw = (h: DialogHandle) => {
    if (h.okButton) h.okButton.disabled = !(o.scale > 0);
    h.render(<Form name={file.name} d={d} o={o} set={(patch) => { o = { ...o, ...patch }; draw(h); }} />);
  };
  openDialog({
    title: "Insert DXF/SVG", width: 440, okLabel: "Insert",
    render: (h) => { setTimeout(() => draw(h), 0); return <Form name={file.name} d={d} o={o} set={() => {}} />; },
    ok(h) {
      if (!(o.scale > 0) || !ed.getState().open) { h.close(); return; }
      try { localStorage.setItem(PREFS, JSON.stringify({ anchor: o.anchor })); } catch (e) { /* private window */ }
      const placed = placeShapes(d.shapes, placeOptions(d, o));
      let curves: string[] = [], text = "";
      ed.edit((draft) => {
        const made = sketchEntities(placed, (p) => draft.id(p));
        if (!made.curves.length && !made.points.length) return false;
        for (const [id, e] of Object.entries(made.entities)) draft.set(id, e);
        curves = made.curves; text = countsText(made.counts);
      });
      h.close();
      if (curves.length) { ed.select(curves); studio.host.toast(`Inserted ${text} from ${file.name}.`, 4000); }
      else studio.host.toast(`${file.name} has nothing with a size in it.`, 4000);
    },
  });
}

function pick(studio: PartStudio): void {
  const input = document.createElement("input");
  input.type = "file"; input.accept = ACCEPT.join(",") + ",image/svg+xml,application/dxf,image/vnd.dxf"; input.hidden = true; input.dataset.cadInsertDrawing = "";
  input.addEventListener("change", () => { const f = input.files && input.files[0]; input.remove(); if (f) void insertDrawing(studio, f); });
  document.body.append(input);
  input.click();
}

// A .dxf or .svg file dropped on the viewport of the open part studio goes into the open sketch.  The Import
// tool's own listener (tools/import-file.ts) refuses these names, so it is stopped from seeing the drop.
if (typeof document !== "undefined") {
  const isDrawing = (f: File): boolean => ACCEPT.some((ext) => f.name.toLowerCase().endsWith(ext));
  document.addEventListener("drop", (ev) => {
    const el = ev.target instanceof Element ? ev.target.closest(".cad-stage") : null;
    const studio = (window as unknown as { JunctionPartStudio?: PartStudio }).JunctionPartStudio;
    if (!el || !studio || !studio.host.el.contains(el) || !ev.dataTransfer) return;
    const files = Array.from(ev.dataTransfer.files);
    if (!files.length || !files.every(isDrawing)) return;
    ev.preventDefault(); ev.stopImmediatePropagation();
    void insertDrawing(studio, files[0]);
  }, true);
}

export default defineTool({
  id: "sketch-insert-file", title: "Insert DXF/SVG", hint: "Choose a DXF or SVG drawing: its lines, arcs, circles and curves become curves of this sketch, at the scale and unit you choose.", group: "sketch", order: 60, keep: 20,
  icon: '<path class="f" d="M5 3h9l5 5v13H5z"/><path d="M5 3h9l5 5v13H5zM14 3v5h5"/><path class="s" d="M8 17c2-5 4-5 5-2s2 2 3-2"/>',
  disabled: (studio) => (studio.getState().canEdit ? null : "View-only access"),
  run: (studio) => pick(studio),
});
