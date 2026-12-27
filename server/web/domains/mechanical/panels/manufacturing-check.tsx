// The Manufacturing check panel: can the parts be 3D printed, milled on a 3-axis machine, or cut from sheet?
// Choose the check and its limits, Run, and the model is coloured by what the check measures (the same map and
// legend as a simulation: viewport/fieldshow.tsx); the findings are listed, a click selects the face, and the
// ways up a print could stand are offered with "Turn it this way".  The checks are the worker's
// (services/check-*.ts); the assistant has them as cad_check kinds print, cnc and sheet.
import { useEffect } from "react";
import { cx } from "../../../shared/util";
import { Select } from "../../../shared/components/Select";
import * as THREE from "three";
import { definePanel } from "../core/tool";
import { mm, mm2, mm3, num } from "../inspect/measure-format";
import { useStore } from "../inspect/store";
import { useStudio } from "../ui/hooks";
import type { PartStudio } from "../ui/studio";
import { fieldShowOf } from "../viewport/fieldshow";
import type { Pick } from "../viewport/modelview";
import { allFindings, CHECKS, checksOf, type CheckBody, type CheckKind, type Direction, type Finding, type Orientation, type Vec3 } from "./_check-session";
import { CELL_INPUT, EmptyLine, PaneActions, PaneBody, PropCaption, PropGroup, PropRow, StateDot } from "./_grid";
import { CellButton } from "./simulation";

const AXES: { id: string; label: string }[] = [
  { id: "z", label: "+Z (top)" }, { id: "-z", label: "−Z (bottom)" }, { id: "x", label: "+X" }, { id: "-x", label: "−X" }, { id: "y", label: "+Y" }, { id: "-y", label: "−Y" },
];
const vecOf = (d: Direction): Vec3 => {
  if (Array.isArray(d)) return d;
  const m = d.match(/^(-?)([xyz])$/); const v: Vec3 = [0, 0, 0];
  if (m) v["xyz".indexOf(m[2])] = m[1] ? -1 : 1; else v[2] = 1;
  return v;
};
const dirText = (d: Direction): string => {
  const a = AXES.find((x) => x.id === d); if (a) return a.label;
  const v = vecOf(d);
  const axis = AXES.find((x) => { const w = vecOf(x.id); return Math.abs(w[0] - v[0]) + Math.abs(w[1] - v[1]) + Math.abs(w[2] - v[2]) < 1e-6; });
  return axis ? axis.label : v.map((x) => num(x, 3)).join(", ");
};
const sameDir = (a: Direction, b: Direction): boolean => { const p = vecOf(a), q = vecOf(b), lp = Math.hypot(...p) || 1, lq = Math.hypot(...q) || 1; return (p[0] * q[0] + p[1] * q[1] + p[2] * q[2]) / (lp * lq) > 0.9999; };
const toneOf = (f: Finding): "err" | "warn" | "off" => (f.severity === "problem" ? "err" : f.severity === "warning" ? "warn" : "off");

/** A limit: a number committed when the cell is left or Enter is pressed (empty: the check's own default). */
function Limit({ label, value, unit, title, onCommit, optional }: { label: string; value: number | null; unit: string; title: string; onCommit(v: number | null): void; optional?: boolean }) {
  return (
    <PropRow label={label} title={title} attrs={{ "data-limit": label }}>
      <input key={String(value)} type="number" className={CELL_INPUT} defaultValue={value === null ? "" : String(value)} placeholder={optional ? "auto" : undefined} aria-label={`${label}${unit ? `, ${unit}` : ""}`}
        onBlur={(e) => { const raw = e.target.value.trim(); if (raw === "") { if (optional && value !== null) onCommit(null); return; } const v = Number(raw); if (Number.isFinite(v) && v > 0 && v !== value) onCommit(v); }}
        onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
      {unit ? <span className="flex-none text-ink-3 pr-1">{unit}</span> : null}
    </PropRow>
  );
}

function Limits({ studio, kind }: { studio: PartStudio; kind: CheckKind }) {
  const checks = checksOf(studio);
  const o = useStore(checks, (x) => x.options);
  if (kind === "print") {
    const p = o.print, set = (patch: Partial<typeof p>) => checks.setOption("print", patch);
    const custom = Array.isArray(p.direction) && !AXES.some((a) => sameDir(a.id, p.direction));
    return <>
      <PropRow label="Up on the printer" sans title="Which way is up while it prints: the build direction">
        <Select className="input h-[20px] min-h-0 py-0 text-sm w-full border-0 rounded-none bg-transparent" label="Up on the printer" data={{ "check-direction": "1" }}
          value={custom ? "custom" : (AXES.find((a) => sameDir(a.id, p.direction))?.id || "z")}
          options={[...AXES.map((a) => ({ value: a.id, label: a.label })), ...(custom ? [{ value: "custom", label: dirText(p.direction) }] : [])]}
          onChange={(v) => { if (v !== "custom") set({ direction: v }); }} />
      </PropRow>
      <Limit label="Overhang" unit="°" value={p.max_overhang} title="How far a surface may lean from upright before it needs support" onCommit={(v) => set({ max_overhang: v ?? 45 })} />
      <Limit label="Bridge" unit="mm" value={p.max_bridge} title="The longest flat span the printer bridges" onCommit={(v) => set({ max_bridge: v ?? 10 })} />
      <Limit label="Nozzle" unit="mm" value={p.nozzle} title="Nozzle width: anything thinner does not print" onCommit={(v) => set({ nozzle: v ?? 0.4 })} />
      <Limit label="Thinnest wall" unit="mm" value={p.min_wall} optional title="The thinnest wall wanted (empty: two nozzle widths)" onCommit={(v) => set({ min_wall: v })} />
      <Limit label="Smallest hole" unit="mm" value={p.min_hole} title="The smallest hole wanted" onCommit={(v) => set({ min_hole: v ?? 2 })} />
      <Limit label="Gap between parts" unit="mm" value={p.min_clearance} title="Parts printed together closer than this fuse" onCommit={(v) => set({ min_clearance: v ?? 0.3 })} />
      <PropCaption>Build volume</PropCaption>
      {(["X", "Y", "Z"] as const).map((a, i) => <Limit key={a} label={a} unit="mm" value={p.printer[i]} title="The printer's build volume" onCommit={(v) => { const next = [...p.printer] as Vec3; next[i] = v ?? [220, 220, 250][i]; set({ printer: next }); }} />)}
    </>;
  }
  if (kind === "cnc") {
    const c = o.cnc, set = (patch: Partial<typeof c>) => checks.setOption("cnc", patch);
    return <>
      <PropCaption>Setups: where the tool comes from</PropCaption>
      <div className="grid grid-cols-3 gap-x-2 pl-[30px] pr-1 py-0.5 border-b border-line-soft" role="group" aria-label="Setups">
        {AXES.map((a) => (
          <label key={a.id} className="flex items-center gap-1 h-[20px] text-sm" title={`The spindle is on the ${a.label} side of the part`}>
            <input type="checkbox" className="m-0 accent-blue" checked={c.setups.includes(a.id)} data-setup={a.id}
              onChange={(e) => set({ setups: e.target.checked ? [...c.setups, a.id] : c.setups.filter((x) => x !== a.id) })} />{a.label.replace(/ \(.*\)/, "")}
          </label>
        ))}
      </div>
      <Limit label="Tool diameter" unit="mm" value={c.tool_diameter} title="The smallest cutter's diameter" onCommit={(v) => set({ tool_diameter: v ?? 3 })} />
      <Limit label="Depth ratio" unit="×" value={c.max_depth_ratio} title="How deep a pocket may be for its cutter: depth over tool diameter" onCommit={(v) => set({ max_depth_ratio: v ?? 4 })} />
      <Limit label="Thinnest wall" unit="mm" value={c.min_wall} title="The thinnest wall wanted" onCommit={(v) => set({ min_wall: v ?? 1 })} />
    </>;
  }
  const s = o.sheet, set = (patch: Partial<typeof s>) => checks.setOption("sheet", patch);
  return <>
    <Limit label="Thickness" unit="mm" value={s.thickness} optional title="The sheet's thickness (empty: measured between the two largest parallel faces)" onCommit={(v) => set({ thickness: v })} />
    <Limit label="Smallest hole" unit="× t" value={s.min_hole_ratio} title="The smallest hole, as a multiple of the thickness" onCommit={(v) => set({ min_hole_ratio: v ?? 1 })} />
    <Limit label="Narrowest slot" unit="× t" value={s.min_slot_ratio} title="The narrowest slot or notch, as a multiple of the thickness" onCommit={(v) => set({ min_slot_ratio: v ?? 1 })} />
    <Limit label="Narrowest web" unit="× t" value={s.min_web_ratio} title="The narrowest strip of material between two cuts, as a multiple of the thickness" onCommit={(v) => set({ min_web_ratio: v ?? 1 })} />
  </>;
}

function Summary({ kind, b, name }: { kind: CheckKind; b: CheckBody; name: string }) {
  const rows: [string, string, string?][] = [];
  if (kind === "print") {
    rows.push(["Needs support", b.overhang_area ? mm2(b.overhang_area) : "nothing"], ["Support volume", mm3(b.support_volume || 0)], ["On the bed", mm2(b.bed_area || 0)]);
    if (b.longest_bridge) rows.push(["Longest bridge", mm(b.longest_bridge)]);
    if (b.size) rows.push(["Size", b.size.map((v) => num(v, 1)).join(" × ") + " mm", b.fits === false ? "It does not fit the printer" : "It fits the printer"]);
    if (b.min_wall !== undefined && b.min_wall !== null) rows.push(["Thinnest wall", mm(b.min_wall)]);
  } else if (kind === "cnc") {
    rows.push(["Not reached", b.unreachable_area ? mm2(b.unreachable_area) : "nothing"]);
    if (b.min_internal_radius !== undefined && b.min_internal_radius !== null) rows.push(["Tightest inside radius", mm(b.min_internal_radius)]);
    if (b.min_wall !== undefined && b.min_wall !== null) rows.push(["Thinnest wall", mm(b.min_wall)]);
  } else {
    rows.push(["Thickness", b.thickness ? mm(b.thickness) : "not a flat sheet"]);
    if (b.min_web !== undefined && b.min_web !== null) rows.push(["Narrowest web", mm(b.min_web)]);
  }
  return <>
    <PropCaption>{name}</PropCaption>
    {rows.map(([l, v, t]) => <PropRow key={l} label={l} minor title={t} attrs={{ "data-key": l }}>{v}</PropRow>)}
  </>;
}

/** Turn the view so `up` is up on the screen, looking a little down at the part from the front. */
function lookWithUp(studio: PartStudio, up: Vec3): void {
  const u = new THREE.Vector3(...up).normalize();
  const side = Math.abs(u.z) < 0.9 ? new THREE.Vector3(0, 0, 1).cross(u).normalize() : new THREE.Vector3(1, 0, 0).cross(u).normalize();
  const fwd = u.clone().cross(side).normalize();
  const dir = fwd.multiplyScalar(0.8).addScaledVector(side, -0.45).addScaledVector(u, -0.5).normalize();
  studio.viewport.lookAlong(dir, u);
  studio.fit();
}

function ManufacturingCheck({ studio }: { studio: PartStudio }) {
  const checks = checksOf(studio);
  const s = useStore(checks, (x) => x);
  const front = useStore(fieldShowOf(studio), (x) => x.front);
  const bodies = useStudio(studio, (x) => x.bodies);
  const editing = useStudio(studio, (x) => !!x.editing || !!x.sketch);
  useEffect(() => () => { checks.setHover(null); studio.view.setPaneMarks([], []); }, [checks, studio]);
  const parts = bodies.filter((b) => !b.reference);
  const name = (id: string): string => bodies.find((b) => b.id === id)?.name || id;
  const r = s.result && s.result.kind === s.kind ? s.result : null;
  const findings = allFindings(r);
  const facePick = (f: Finding & { body?: string }): Pick | null => (f.face && f.body ? { kind: "face", body: f.body, name: f.face, point: f.at || [0, 0, 0] } : null);
  const hover = (f: (Finding & { body?: string }) | null) => { checks.setHover(f); const p = f ? facePick(f) : null; studio.view.setPaneMarks([], p ? [p] : []); };
  const choose = (f: Finding & { body?: string }) => { const p = facePick(f); if (p) { studio.select([p]); return; } if (f.at) { const v = new THREE.Vector3(...f.at); studio.viewport.fit(new THREE.Box3(v.clone().subScalar(10), v.clone().addScalar(10))); } };
  const turn = (o: Orientation) => { checks.setOption("print", { direction: o.up }); lookWithUp(studio, o.up); void checks.run(); };
  const problems = findings.filter((f) => f.severity === "problem").length, warnings = findings.filter((f) => f.severity === "warning").length;
  const orientations = r && r.kind === "print" ? (r.bodies[0]?.orientations || []) : [];
  const currentUp = s.options.print.direction;

  if (!parts.length) return <PaneBody attrs={{ "data-check": "none" }}><EmptyLine>No parts yet. A check looks at how a part can be made: printed, milled or cut from sheet.</EmptyLine></PaneBody>;
  return (
    <PaneBody attrs={{ "data-check": s.busy ? "busy" : r ? (s.stale ? "stale" : "ready") : "idle", "data-check-kind": s.kind }}>
      <PropGroup id="check-setup" title="Check">
        <PropRow label="Made by" sans title={CHECKS.find((c) => c.id === s.kind)?.hint}>
          <Select className="input h-[20px] min-h-0 py-0 text-sm w-full border-0 rounded-none bg-transparent" value={s.kind} label="Check" data={{ "check-choose": s.kind }}
            options={CHECKS.map((c) => ({ value: c.id, label: c.label, title: c.hint }))} onChange={(v) => checks.setKind(v as CheckKind)} />
        </PropRow>
        <Limits studio={studio} kind={s.kind} />
      </PropGroup>
      <PaneActions className="border-b border-line">
        <button type="button" className="btn sm primary" disabled={s.busy || editing} title={editing ? "Finish the feature or the sketch first" : undefined} data-check-run onClick={() => { fieldShowOf(studio).showOwner("check"); void checks.run(); }}>{s.busy ? "Checking…" : r && s.stale ? "Check again" : "Run check"}</button>
        {s.busy ? <span className="spinner" aria-hidden /> : null}
        {r && s.stale && !s.busy ? <span className="flex items-center gap-1 text-xs text-ink-2"><StateDot tone="warn" />The model changed since.</span> : null}
      </PaneActions>
      {s.error ? <div className="flex items-center gap-1 px-1.5 py-1 text-xs text-err border-b border-line" role="alert" data-error><StateDot tone="err" />{s.error}</div> : null}

      {r ? (
        <PropGroup id="check-summary" title="Summary"
          right={<label className="flex items-center gap-1 text-ink-2" title="Colour the model by what the check measures"><input type="checkbox" className="m-0 accent-blue" checked={front === "check"} data-check-show onChange={(e) => fieldShowOf(studio).showOwner(e.target.checked ? "check" : null)} />Show in model</label>}>
          {r.bodies.map((b) => <Summary key={b.body} kind={r.kind} b={b} name={name(b.body)} />)}
          {!r.bodies.length ? <EmptyLine>No solid parts to check.</EmptyLine> : null}
        </PropGroup>
      ) : null}

      {r ? (
        <PropGroup id="check-findings" title="Findings" right={<span className="flex items-center gap-1.5 mono text-ink-3" data-findings={findings.length}>
          {problems ? <span className="flex items-center gap-1"><StateDot tone="err" />{problems}</span> : null}
          {warnings ? <span className="flex items-center gap-1"><StateDot tone="warn" />{warnings}</span> : null}
          {!problems && !warnings ? findings.length || "" : null}
        </span>} attrs={{ role: "list", "aria-label": "Findings" }}>
          {findings.map((f, i) => (
            <div key={i} role="listitem" tabIndex={0} className={cx("flex items-start gap-1.5 min-h-[21px] pl-[18px] pr-1 py-[3px] border-b border-line-soft leading-[15px]", (f.face || f.at) && "cursor-pointer hover:bg-sel-soft")}
              title={f.text} data-finding={f.kind} data-severity={f.severity} data-face={f.face}
              onMouseEnter={() => hover(f)} onMouseLeave={() => hover(null)} onFocus={() => hover(f)} onBlur={() => hover(null)}
              onClick={() => choose(f)} onKeyDown={(e) => { if (e.key === "Enter") choose(f); }}>
              <span className="pt-[4px]"><StateDot tone={toneOf(f)} /></span>
              <span className="flex-1 min-w-0 text-sm"><span className="sr-only">{f.severity}: </span>{f.text}</span>
            </div>
          ))}
          {!findings.length ? <EmptyLine attrs={{ "data-findings-none": true }}><span className="inline-flex items-center gap-1"><StateDot tone="ok" />Nothing found: it can be made this way.</span></EmptyLine> : null}
        </PropGroup>
      ) : null}

      {orientations.length ? (
        <PropGroup id="check-orientations" title="Ways up" attrs={{ role: "list", "aria-label": "Ways up" }}>
          {orientations.map((o, i) => {
            const now = sameDir(o.up, currentUp);
            return (
              <div key={i} role="listitem" className={cx("flex items-center gap-1.5 min-h-[21px] pl-[18px] pr-1 border-b border-line-soft", now && "bg-sel-soft/50")} data-orientation={i}
                title={`Up ${o.up.map((v) => num(v, 3)).join(", ")}${o.face ? `, standing on ${o.face}` : ""}: ${mm2(o.overhang_area)} needs support (${mm3(o.support_volume)}), ${mm2(o.bed_area)} on the bed, ${mm(o.height)} tall`}>
                <span className="w-[86px] flex-none truncate">{i === 0 ? "Best: " : ""}{dirText(o.up)}</span>
                <span className="flex-1 min-w-0 truncate mono text-ink-2">{o.overhang_area ? mm2(o.overhang_area) : "no support"} · {mm(o.height)}</span>
                {now ? <span className="text-xs text-ink-3">Now</span> : <CellButton title="Check it standing this way up, and turn the view to match" disabled={s.busy} onClick={() => turn(o)} attrs={{ "data-turn-up": i }}>Turn it this way</CellButton>}
              </div>
            );
          })}
        </PropGroup>
      ) : null}
      {!r && !s.busy && !s.error ? <EmptyLine>{CHECKS.find((c) => c.id === s.kind)?.hint}.</EmptyLine> : null}
    </PaneBody>
  );
}

export default definePanel({ id: "manufacturing-check", title: "Manufacturing check", side: "right", order: 26, open: false, render: (studio) => <ManufacturingCheck studio={studio} /> });
