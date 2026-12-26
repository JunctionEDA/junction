// mass.tsx — the Mass properties panel: the mass, the volume and the centre of mass of the assembly, or of the
// instances that are selected.  Each part studio's bodies are measured by the worker that holds them (exact, from
// the B-rep, with the materials given there); services/mass.ts adds them up where the instances stand.
import { useEffect, useState } from "react";
import { densities, type Vec3 } from "../../mechanical/api";
import { massKey, placeMass, totalMass, type BodyMass, type MassRow, type MassTotal } from "../services/mass";
import { EmptyLine, PaneBody, PropGroup, PropRow } from "../../mechanical/panels/_grid";
import type { AssemblyEditor } from "../ui/assembly";
import { useAssembly } from "../ui/parts";

const fmt = (v: number, places = 3): string => { const s = v.toFixed(places); return s.includes(".") ? s.replace(/\.?0+$/, "") : s; };
const mass = (kg: number): string => (kg >= 1 ? `${fmt(kg, 3)} kg` : `${fmt(kg * 1000, 2)} g`);
const volume = (mm3: number): string => (mm3 >= 1e6 ? `${fmt(mm3 / 1e6, 3)} dm³` : mm3 >= 1000 ? `${fmt(mm3 / 1000, 3)} cm³` : `${fmt(mm3, 2)} mm³`);

interface Result { rows: MassRow[]; total: MassTotal; skipped: number }
const measured = new WeakMap<AssemblyEditor, Map<string, { version: number; bodies: Map<string, BodyMass> }>>();

/** Every part instance's row (the selected ones only, when some are selected). */
export async function readMass(a: AssemblyEditor, only: ReadonlySet<string> | null): Promise<Result> {
  let cache = measured.get(a);
  if (!cache) { cache = new Map(); measured.set(a, cache); }
  const rows: MassRow[] = [];
  let skipped = 0;
  for (const p of a.placed()) {
    if (only && !only.has(p.item.id)) continue;
    const src = p.item.source;
    if (src.kind !== "part") { skipped++; continue; }
    const handle = a.sources.handle("part", src.docId);
    if (!handle) { skipped++; continue; }
    const snap = handle.snapshot();
    let read = cache.get(src.docId);
    if (!read || read.version !== snap.version) {
      const kernel = handle.ensureKernel ? await handle.ensureKernel() : null;
      if (!kernel) { skipped++; continue; }
      const doc = handle.doc ? handle.doc() : null;
      const r = await kernel.call("mass-properties", { bodies: null, density: densities(doc) } as never) as unknown as { parts: { id: string; volume: number; mass: number | null; centre: Vec3 }[] };
      read = { version: snap.version, bodies: new Map(r.parts.map((b) => [b.id, { volume: b.volume, mass: b.mass, centre: b.centre }])) };
      cache.set(src.docId, read);
    }
    let any = false;
    for (const piece of p.pieces) { const b = read.bodies.get(piece.id); if (b) { rows.push(placeMass(p.item.id, p.item.name, b, piece.transform)); any = true; } }
    if (!any) skipped++;
  }
  return { rows, total: totalMass(rows), skipped };
}

function Mass({ a }: { a: AssemblyEditor }) {
  const selection = useAssembly(a, (s) => s.selection), instances = useAssembly(a, (s) => s.instances), building = useAssembly(a, (s) => s.building);
  const [state, setState] = useState<{ result?: Result; error?: string; busy: boolean }>({ busy: true });
  const chosen = selection.filter((id) => instances.some((i) => i.id === id));
  // where the instances stand is part of it: the centre of mass moves when a part does (services/mass.ts massKey)
  const key = massKey(chosen, instances, building);
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, busy: true }));
    readMass(a, chosen.length ? new Set(chosen) : null).then((result) => { if (live) setState({ result, busy: false }); }, (e) => { if (live) setState({ error: e instanceof Error ? e.message : String(e), busy: false }); });
    return () => { live = false; };
  }, [key]);   // eslint-disable-line react-hooks/exhaustive-deps
  const r = state.result, t = r?.total;
  const row = (label: string, value: string, name: string) => <PropRow label={label} attrs={{ "data-mass-row": name }}><span className="truncate" data-mass={name}>{value}</span></PropRow>;
  return (
    <PaneBody attrs={{ "data-mass-panel": true, "data-busy": state.busy || undefined }}>
      <EmptyLine>{chosen.length ? `Of the ${chosen.length} selected instance${chosen.length === 1 ? "" : "s"}.` : "Of the whole assembly. Select instances to weigh only those."}</EmptyLine>
      {state.error ? <EmptyLine><span className="text-err">{state.error}</span></EmptyLine> : null}
      {t ? <PropGroup id="asm-mass-total" title="Total">
        {row("Parts", String(t.count), "count")}
        {row("Mass", t.count === t.unweighed ? "no material" : mass(t.mass) + (t.unweighed ? ` + ${t.unweighed} without material` : ""), "mass")}
        {row("Volume", volume(t.volume), "volume")}
        {row(t.centreBy === "mass" ? "Centre of mass" : "Centre of volume", t.centre ? t.centre.map((v) => fmt(v, 2)).join(", ") + " mm" : "", "centre")}
        {t.unweighed ? <EmptyLine>A part has a mass when it has a material: give it one in its part studio.</EmptyLine> : null}
        {r && r.skipped ? <EmptyLine attrs={{ "data-mass-skipped": true }}>{r.skipped} instance{r.skipped === 1 ? " is" : "s are"} not counted: boards and sub-assemblies are not weighed yet.</EmptyLine> : null}
      </PropGroup> : state.busy ? <EmptyLine>Measuring the parts…</EmptyLine> : null}
      {r && r.rows.length > 1 ? (
        <PropGroup id="asm-mass-instances" title="By instance" right={<span className="mono text-xs text-ink-3">{r.rows.length}</span>}>
          <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] h-[20px] bg-bench border-b border-line text-ink-2 select-none"><span className="pl-[18px] leading-[20px]">Instance</span><span className="px-1 leading-[20px] text-right">Mass</span><span className="px-1 leading-[20px] text-right">Volume</span></div>
          {r.rows.map((x, i) => (
            <div key={x.instance + i} className="grid grid-cols-[minmax(0,1fr)_auto_auto] h-[21px] border-b border-line-soft hover:bg-sel-soft">
              <span className="pl-[18px] pr-1 leading-[20px] truncate">{x.name}</span>
              <span className="px-1 leading-[20px] text-right mono whitespace-nowrap">{x.mass === null ? "–" : mass(x.mass)}</span>
              <span className="px-1 leading-[20px] text-right mono whitespace-nowrap text-ink-2">{volume(x.volume)}</span>
            </div>
          ))}
        </PropGroup>
      ) : null}
    </PaneBody>
  );
}

export function openMass(a: AssemblyEditor): void { a.showPanel({ id: "mass", title: "Mass properties", side: "right", render: (x) => <Mass a={x} /> }); }
