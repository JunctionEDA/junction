// The Mass properties panel: the material of each part (document/mass-materials.ts), and the volume, surface
// area, mass, centre of mass, moments of inertia and box of the selected parts (every part when none is
// selected), exact from the worker.  A click on a value copies it.
import { useEffect } from "react";
import { usePanelOpen } from "../ui/panels";
import { cx } from "../../../shared/util";
import { Select } from "../../../shared/components/Select";
import { definePanel } from "../core/tool";
import { assignMaterial, materialsOf } from "../document/mass-materials";
import { massOf } from "../inspect/mass-session";
import { inertia, kg, mm, mm2, mm3, copyNum } from "../inspect/measure-format";
import { copyText } from "../inspect/measure-session";
import { useStore } from "../inspect/store";
import { useStudio } from "../ui/hooks";
import type { PartStudio } from "../ui/studio";
import { EmptyLine, PaneBody, PropCaption, PropGroup, PropRow } from "./_grid";

function Value({ studio, label, text, value, minor }: { studio: PartStudio; label: string; text: string; value: number; minor?: boolean }) {
  return <PropRow label={label} minor={minor} title="Click to copy" attrs={{ "data-key": label }} onClick={() => copyText(copyNum(value), studio)}>{text}</PropRow>;
}

function MassProperties({ studio }: { studio: PartStudio }) {
  useStudio(studio, (s) => s.units);   // the values are written in the document's units
  const mass = massOf(studio);
  const s = useStore(mass, (x) => x);
  const bodies = useStudio(studio, (x) => x.bodies);
  const canEdit = useStudio(studio, (x) => x.canEdit);
  useStudio(studio, (x) => x.features);
  const open = usePanelOpen(studio, "mass-properties");
  useEffect(() => (open ? mass.watch() : undefined), [mass, open]);   // nothing is weighed while the panel is folded
  const { library, assign } = materialsOf(studio.doc);
  const names = Object.entries(library).sort((a, b) => a[1].name.localeCompare(b[1].name));
  const t = s.total;
  const one = s.parts.length === 1 ? s.parts[0] : null;
  const setMaterial = (ids: string[], m: string) => { if (!studio.doc) return; const c = assignMaterial(studio.doc, ids, m || null); if (c.length) studio.commit(c); };

  const title = s.fromSelection ? (one ? one.name : `${s.parts.length} selected parts`) : s.parts.length === 1 ? s.parts[0].name : `All ${s.parts.length} parts`;
  return (
    <PaneBody attrs={{ "data-mass": s.busy ? "busy" : "ready" }}>
      {!bodies.length ? <EmptyLine>No parts yet. Extrude or revolve a sketch to weigh one.</EmptyLine> : (
        <PropGroup id="mass-materials" title="Material" attrs={{ role: "list", "aria-label": "Materials" }}>
          {bodies.map((b) => (
            <div key={b.id} role="listitem" className="grid grid-cols-[minmax(0,42%)_minmax(0,1fr)] h-[21px] border-b border-line-soft" data-body={b.id}>
              <span className={cx("pl-[18px] pr-1 leading-[20px] truncate border-r border-line-soft", s.bodies.includes(b.id) ? "text-ink" : "text-ink-3")}>{b.name}</span>
              <Select className="input h-[20px] min-h-0 py-0 text-sm w-full border-0 rounded-none bg-transparent" value={assign[b.id] || ""} disabled={!canEdit} label={`Material of ${b.name}`} onChange={(v) => setMaterial([b.id], v)}
                options={[{ value: "", label: "No material" }, ...names.map(([id, m]) => ({ value: id, label: `${m.name} (${m.density} g/cm³)` }))]} />
            </div>
          ))}
        </PropGroup>
      )}

      {t && s.parts.length ? (
        <PropGroup id="mass-values" title={<span data-mass-title>{title}</span>}
          right={<label className="flex items-center gap-1 text-ink-2"><input type="checkbox" className="m-0 accent-blue" checked={s.showCentre} onChange={(e) => mass.setShowCentre(e.target.checked)} />Show centre</label>}
          attrs={{ "aria-label": "Mass properties" }}>
          {t.mass !== null ? <Value studio={studio} label="Mass" text={kg(t.mass)} value={t.mass} /> : <PropRow label="Mass" dim sans>Give {s.parts.length === 1 ? "the part" : "every part"} a material</PropRow>}
          <Value studio={studio} label="Volume" text={mm3(t.volume)} value={t.volume} />
          <Value studio={studio} label="Surface area" text={mm2(t.area)} value={t.area} />
          <PropCaption>Centre of mass</PropCaption>
          {(["X", "Y", "Z"] as const).map((a, i) => <Value key={a} studio={studio} label={a} text={mm(t.centre[i])} value={t.centre[i]} minor />)}
          {t.inertia ? <>
            <PropCaption>Inertia about the centre</PropCaption>
            {([["Ixx", t.inertia.xx], ["Iyy", t.inertia.yy], ["Izz", t.inertia.zz], ["Ixy", t.inertia.xy], ["Ixz", t.inertia.xz], ["Iyz", t.inertia.yz]] as const).map(([l, v]) => <Value key={l} studio={studio} label={l} text={inertia(v)} value={v} minor />)}
          </> : null}
          {t.principal ? <>
            <PropCaption>Principal moments</PropCaption>
            {t.principal.moments.map((v, i) => <Value key={i} studio={studio} label={`I${i + 1}`} text={inertia(v)} value={v} minor />)}
          </> : null}
          {t.bbox ? <>
            <PropCaption>Bounding box</PropCaption>
            {(["X", "Y", "Z"] as const).map((a, i) => <Value key={a} studio={studio} label={`${a} size`} text={mm(t.bbox![i + 3] - t.bbox![i])} value={t.bbox![i + 3] - t.bbox![i]} minor />)}
          </> : null}
        </PropGroup>
      ) : null}
      {s.error ? <EmptyLine><span className="text-err">{s.error}</span></EmptyLine> : null}
    </PaneBody>
  );
}

export default definePanel({ id: "mass-properties", title: "Mass properties", side: "right", order: 20, open: false, render: (studio) => <MassProperties studio={studio} /> });
