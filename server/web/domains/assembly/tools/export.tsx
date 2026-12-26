// export.tsx — File › Export for an assembly: every instance where it stands (solved, not exploded), or only the
// selected ones, as one file: STEP (a named product per part, with the part's colour), BREP, STL, 3MF, OBJ or
// glTF; or each instance as a file of its own, in a .zip.  What the assistant's cad_export does for an
// assembly, for a person.
//
// The solids are the ones the interference check reads (services/interference-sources.ts): each part studio's
// bodies as BRep text from the worker that built it, placed by the instance's transform.  The file is written in
// a modelling worker (mechanical services/export-placed.ts), so the page stays responsive.
import { Select } from "../../../shared/components/Select";
import { cx } from "../../../shared/util";
import { looksOf, zip } from "../../mechanical/api";
import { download, formatBytes, openDialog, type DialogHandle } from "../../mechanical/api-ui";
import { defineAssemblyTool } from "../core/tool";
import type { InstanceShape } from "../services/interference";
import { partSourcesOf } from "../services/interference-view";
import type { AssemblyEditor, PlacedInstance } from "../ui/assembly";

type FormatId = "step" | "stl" | "3mf" | "obj" | "glb" | "brep";
interface Format { id: FormatId; label: string; ext: string; mime: string; mesh: boolean; hint: string }
const FORMATS: readonly Format[] = [
  { id: "step", label: "STEP", ext: ".step", mime: "model/step", mesh: false, hint: "Exact solids, a named product per part with its colour, for any CAD tool" },
  { id: "stl", label: "STL", ext: ".stl", mime: "model/stl", mesh: true, hint: "Triangles, for 3D printing" },
  { id: "3mf", label: "3MF", ext: ".3mf", mime: "model/3mf", mesh: true, hint: "Triangles with part names, units and colours, for 3D printing" },
  { id: "glb", label: "glTF", ext: ".glb", mime: "model/gltf-binary", mesh: true, hint: "Binary glTF with part names and colours, for the web and rendering" },
  { id: "obj", label: "OBJ", ext: ".obj", mime: "model/obj", mesh: true, hint: "Triangles with normals, for rendering" },
  { id: "brep", label: "BREP", ext: ".brep", mime: "application/octet-stream", mesh: false, hint: "OpenCascade's own exact format" },
];

interface Options {
  format: FormatId;
  /** "all": every instance; "selected": the selected instances */
  scope: "all" | "selected";
  /** each instance to a file of its own, in one .zip */
  each: boolean;
  schema: "AP214" | "AP242";
  unit: "mm" | "cm" | "m" | "in";
  resolution: "coarse" | "medium" | "fine";
  ascii: boolean;
  name: string;
}
const PREFS = "junction.assembly.export";
const row = "grid grid-cols-[110px_minmax(0,1fr)] items-center gap-x-2 min-h-7";
const clean = (name: string): string => name.replace(/[\\/:*?"<>|\r\n]+/g, "_").trim() || "export";

const selectedInstances = (a: AssemblyEditor): string[] => { const s = a.getState(), ids = new Set(s.instances.filter((i) => !i.suppressed).map((i) => i.id)); return s.selection.filter((id) => ids.has(id)); };

function initial(a: AssemblyEditor): Options {
  let saved: Partial<Options> = {};
  try { saved = JSON.parse(localStorage.getItem(PREFS) || "{}"); } catch (e) { saved = {}; }
  return {
    format: FORMATS.some((f) => f.id === saved.format) ? saved.format! : "step",
    scope: selectedInstances(a).length ? "selected" : "all",
    each: false,
    schema: saved.schema === "AP242" ? "AP242" : "AP214",
    unit: saved.unit === "cm" || saved.unit === "m" || saved.unit === "in" ? saved.unit : "mm",
    resolution: saved.resolution === "coarse" || saved.resolution === "fine" ? saved.resolution : "medium",
    ascii: saved.ascii === true,
    name: (a.host.doc.path.split("/").pop() || "assembly").replace(/\.[^.]+$/, ""),
  };
}

interface Part { key: string; brep?: string; transform: number[]; name: string; color: [number, number, number] | null; instance: string }

/** The solids to write, named after their instances (and their bodies, when an instance has several). */
function partsOf(a: AssemblyEditor, shapes: readonly InstanceShape[]): Part[] {
  const placed = new Map<string, PlacedInstance>(a.placed().map((p) => [p.item.id, p]));
  const perInstance = new Map<string, number>();
  for (const s of shapes) perInstance.set(s.instance, (perInstance.get(s.instance) || 0) + 1);
  const sent = new Set<string>();
  return shapes.map((s) => {
    const p = placed.get(s.instance), src = p ? p.item.source : null;
    let name = p ? p.item.name : "Part", color: Part["color"] = null;
    if (p && src && (src.kind === "part" || src.kind === "board")) {
      const piece = p.pieces.find((x) => s.key.startsWith(`${src.kind}:${src.docId}:${x.id}:`));
      if (piece && (perInstance.get(s.instance) || 0) > 1) name = `${p.item.name} - ${piece.name}`;
      // the part's own colour, as its part studio stores it
      const handle = src.kind === "part" ? a.sources.handle(src.kind, src.docId) : null;
      const hex = piece && handle && handle.doc ? looksOf(handle.doc())[piece.id]?.color : undefined;
      if (hex && /^#[0-9a-f]{6}$/i.test(hex)) { const v = parseInt(hex.slice(1), 16); color = [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255]; }
    }
    // the text of a shape is sent once: the worker keeps it under its key
    const brep = sent.has(s.key) ? undefined : s.brep;
    sent.add(s.key);
    return { key: s.key, brep, transform: Array.from(s.transform), name, color, instance: s.instance };
  });
}

interface Written { data: Uint8Array; bytes: number; parts: number; triangles?: number }

async function write(call: (service: string, args: unknown) => Promise<unknown>, parts: Part[], o: Options): Promise<Written> {
  const args = (all: boolean) => ({
    parts: parts.map((p) => ({ key: p.key, ...(all || p.brep ? { brep: p.brep } : {}), transform: p.transform, name: p.name, color: p.color })),
    format: o.format, schema: o.schema, unit: o.unit, resolution: o.resolution, ascii: o.ascii,
  });
  let r = (await call("export-placed", args(false))) as Written & { missing?: string[] };
  if (r.missing && r.missing.length) throw new Error("The modelling worker could not read every part. Try again.");
  if (!(r.data instanceof Uint8Array)) r = { ...r, data: new Uint8Array(r.data as ArrayBuffer) };
  return r;
}

/** Run the export; resolves with what to tell the person. */
async function run(a: AssemblyEditor, o: Options): Promise<string> {
  const f = FORMATS.find((x) => x.id === o.format) || FORMATS[0];
  const only = o.scope === "selected" ? new Set(selectedInstances(a)) : undefined;
  if (only && !only.size) throw new Error("Nothing is selected. Select instances, or export the whole assembly.");
  const shared = partSourcesOf(a);
  try {
    const t0 = performance.now();
    const { shapes, skipped } = await shared.sources.shapes(only);
    if (!shapes.length) throw new Error(skipped.length ? `Nothing could be exported: ${skipped[0].why}.` : "There is nothing to export: place a part first.");
    const all = partsOf(a, shapes);
    const names = new Map(a.getState().instances.map((i) => [i.id, i.name]));
    const left = skipped.length ? ` ${skipped.length} ${skipped.length === 1 ? "instance was" : "instances were"} left out (${names.get(skipped[0].instance) || "one"}: ${skipped[0].why}).` : "";
    if (!o.each) {
      const r = await write(shared.sources.call, all, o);
      const name = clean(o.name) + f.ext;
      download(r.data, name, f.mime);
      return `Saved ${name}: ${r.parts} ${r.parts === 1 ? "part" : "parts"}, ${formatBytes(r.bytes)}${r.triangles ? `, ${r.triangles.toLocaleString()} triangles` : ""}, in ${((performance.now() - t0) / 1000).toFixed(1)} s.${left}`;
    }
    // one file per instance, where it stands in the assembly, in a .zip
    const files: { name: string; data: Uint8Array }[] = [], taken = new Set<string>();
    const order = Array.from(new Set(all.map((p) => p.instance)));
    for (const id of order) {
      const mine = all.filter((p) => p.instance === id);
      // every file must carry its shapes' text: the worker's memory of keys is not relied on between files
      const texts = new Map(shapes.map((s) => [s.key, s.brep]));
      const seen = new Set<string>();
      const r = await write(shared.sources.call, mine.map((p) => { const first = !seen.has(p.key); seen.add(p.key); return { ...p, brep: first ? texts.get(p.key) : undefined }; }), o);
      const base = clean(names.get(id) || "part");
      let name = base + f.ext;
      for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} (${n})${f.ext}`;
      taken.add(name.toLowerCase());
      files.push({ name, data: r.data });
    }
    const packed = await zip(files);
    const name = clean(o.name) + ".zip";
    download(packed, name, "application/zip");
    return `Saved ${name}: ${files.length} ${f.label} ${files.length === 1 ? "file" : "files"}, ${formatBytes(packed.length)}, in ${((performance.now() - t0) / 1000).toFixed(1)} s.${left}`;
  } finally { shared.release(); }
}

function Form({ a, o, status, set }: { a: AssemblyEditor; o: Options; status: { text: string; error: boolean; running: boolean }; set(patch: Partial<Options>): void }) {
  const f = FORMATS.find((x) => x.id === o.format) || FORMATS[0];
  const count = a.getState().instances.filter((i) => !i.suppressed).length, picked = selectedInstances(a).length;
  const seg = (value: string, options: [string, string][], on: (v: string) => void, param: string) => (
    <span className="seg" data-param={param}>{options.map(([v, label]) => <button key={v} type="button" className={cx(value === v && "on")} onClick={() => on(v)}>{label}</button>)}</span>
  );
  return (
    <div className="flex flex-col gap-1.5 text-sm" data-export-dialog>
      <label className={row}><span className="text-ink-2">Format</span>
        <Select className="input w-full" value={o.format} data={{ param: "format" }} onChange={(v) => set({ format: v as FormatId })} options={FORMATS.map((x) => ({ value: x.id, label: `${x.label} (${x.ext})` }))} />
      </label>
      <p className="note m-0 pl-[118px] text-ink-3 text-xs">{f.hint}</p>
      <label className={row}><span className="text-ink-2">File name</span>
        <span className="flex items-center gap-1"><input className="input w-full" value={o.name} data-param="name" onChange={(ev) => set({ name: ev.target.value })} /><span className="text-ink-3 font-mono text-xs">{o.each ? ".zip" : f.ext}</span></span>
      </label>
      <div className={row}><span className="text-ink-2">Export</span>{seg(o.scope, [["all", `Whole assembly (${count})`], ["selected", `Selected (${picked})`]], (v) => set({ scope: v as Options["scope"] }), "scope")}</div>
      <label className={row}><span className="text-ink-2">Files</span>
        <span className="flex items-center gap-1.5"><input type="checkbox" checked={o.each} data-param="each" onChange={(ev) => set({ each: ev.target.checked })} /><span>Each instance as its own file, in a .zip</span></span>
      </label>
      {o.format === "step" ? <div className={row}><span className="text-ink-2">Protocol</span>{seg(o.schema, [["AP214", "AP214"], ["AP242", "AP242"]], (v) => set({ schema: v as Options["schema"] }), "schema")}</div> : null}
      {o.format !== "glb" && o.format !== "brep" ? <div className={row}><span className="text-ink-2">Units</span>{seg(o.unit, [["mm", "mm"], ["cm", "cm"], ["m", "m"], ["in", "inch"]], (v) => set({ unit: v as Options["unit"] }), "unit")}</div> : null}
      {f.mesh ? <div className={row}><span className="text-ink-2">Resolution</span>{seg(o.resolution, [["coarse", "Coarse"], ["medium", "Medium"], ["fine", "Fine"]], (v) => set({ resolution: v as Options["resolution"] }), "resolution")}</div> : null}
      {o.format === "stl" ? <div className={row}><span className="text-ink-2">Encoding</span>{seg(o.ascii ? "ascii" : "binary", [["binary", "Binary"], ["ascii", "ASCII"]], (v) => set({ ascii: v === "ascii" }), "encoding")}</div> : null}
      <p className={cx("m-0 mt-1 min-h-5 text-xs", status.error ? "text-err" : "text-ink-2")} role="status" data-export-status={status.running ? "running" : status.error ? "error" : "idle"}>{status.text}</p>
    </div>
  );
}

function openExport(a: AssemblyEditor): void {
  let o = initial(a);
  let status = { text: "", error: false, running: false };
  let timer = 0;
  const why = (): string => (o.scope === "selected" && !selectedInstances(a).length ? "Nothing is selected: select instances in the list or the model, or export the whole assembly." : "");
  const draw = (h: DialogHandle) => {
    const problem = status.running ? "" : why();
    if (h.okButton) h.okButton.disabled = status.running || !!problem;
    h.render(<Form a={a} o={o} status={problem && !status.text ? { text: problem, error: false, running: false } : status} set={(patch) => { o = { ...o, ...patch }; if (!status.running) status = { text: "", error: false, running: false }; draw(h); }} />);
  };
  const unsubscribe = a.subscribe(() => { if (handle) draw(handle); });
  const handle: DialogHandle = openDialog({
    title: "Export assembly", width: 470, okLabel: "Export",
    render: (h) => { setTimeout(() => draw(h), 0); return <Form a={a} o={o} status={status} set={() => {}} />; },
    onClose: () => { unsubscribe(); clearInterval(timer); },
    async ok(h) {
      if (status.running || why()) return;
      const { format, schema, unit, resolution, ascii } = o;
      try { localStorage.setItem(PREFS, JSON.stringify({ format, schema, unit, resolution, ascii })); } catch (e) { /* private window */ }
      const t0 = performance.now();
      status = { running: true, text: "Exporting…", error: false }; draw(h);
      timer = window.setInterval(() => { status = { ...status, text: `Exporting… ${((performance.now() - t0) / 1000).toFixed(1)} s` }; draw(h); }, 250);
      try {
        const text = await run(a, o);
        clearInterval(timer);
        a.host.toast(text, 5000);
        h.close();
      } catch (e) {
        clearInterval(timer);
        status = { running: false, text: (e as Error).message || "The export failed.", error: true };
        draw(h);
      }
    },
  });
}

export default defineAssemblyTool({
  id: "export", title: "Export…", hint: "Download the assembly, or the selected instances, as STEP, STL, 3MF, glTF, OBJ or BREP; or each instance as its own file.", section: "file", order: 20, keep: 40,
  keywords: "export download save step stp stl 3mf glb gltf obj brep file print",
  icon: '<path d="M12 15V3.5M7.5 8L12 3.5 16.5 8"/><path d="M3.5 15v4a1.5 1.5 0 0 0 1.5 1.5h14a1.5 1.5 0 0 0 1.5-1.5v-4"/>',
  disabled: (a) => (a.getState().instances.some((i) => !i.suppressed) ? null : "Place a part first"),
  run: (a) => openExport(a),
});
