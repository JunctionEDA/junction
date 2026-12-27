// measure.tsx — the Measure panel: click one thing in the model for what it is (a hole's diameter, where a point
// is), a second for the distance and the angle between the two.  The two may be on any two instances, as they
// stand.  It measures between the connectors the mates would use (connectors/infer.ts): a face's centre, a hole's
// axis, an edge's middle, a corner.
import { useEffect, useRef, useState } from "react";
import { describeConnector } from "../connectors/infer";
import { measureFrames } from "../services/mass";
import type { MateFrame } from "../solver/types";
import { EmptyLine, PaneActions, PaneBody, PropGroup, PropRow } from "../../mechanical/panels/_grid";
import type { AssemblyEditor } from "../ui/assembly";
import { useAssembly } from "../ui/parts";
import type { AssemblyPick } from "../viewport/scene";

const fmt = (v: number, places = 3): string => { const s = v.toFixed(places); return s.includes(".") ? s.replace(/\.?0+$/, "") : s; };
interface Picked { pick: AssemblyPick; frame: MateFrame; what: string; of: string }
const PROMPT = "Measure: click a face, an edge or a point. Esc to stop.";

function Measure({ a }: { a: AssemblyEditor }) {
  const [picked, setPicked] = useState<Picked[]>([]);
  const list = useRef<Picked[]>([]);
  const picking = useAssembly(a, (s) => !!s.picking);
  const arm = () => a.pick(PROMPT, (pick, frame) => {
    const of = a.getState().instances.find((i) => i.id === pick.instance)?.name || "";
    const next = { pick, frame, what: describeConnector(frame, pick.kind), of };
    list.current = list.current.length >= 2 ? [next] : [...list.current, next];
    setPicked(list.current);
    a.setToolMarks(list.current.map((p) => p.frame));
    return true;
  });
  useEffect(() => { arm(); return () => { a.setToolMarks([]); if (a.getState().picking?.prompt === PROMPT) a.pick(null); }; }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  const [p, q] = picked;
  const m = p && q ? measureFrames(p.frame, q.frame) : null;
  const row = (label: string, value: string, name: string) => <PropRow label={label}><span className="truncate" data-measure={name}>{value}</span></PropRow>;
  const one = (x: Picked, n: number) => (
    <PropGroup title={<span className="font-normal"><span className="mono text-ink-3 mr-1.5">{n}</span><span className="font-semibold">{x.what}</span><span className="text-ink-3"> · {x.of}</span></span>} attrs={{ "data-measured": n }}>
      {!m ? <>{x.frame.radius ? row("Diameter", `${fmt(2 * x.frame.radius)} mm`, "diameter") : null}{row("At", x.frame.o.map((v) => fmt(v, 2)).join(", ") + " mm", "at")}</> : null}
    </PropGroup>
  );
  return (
    <PaneBody attrs={{ "data-measure-panel": true, "data-picking": picking || undefined }}>
      {!p ? <EmptyLine>Click a face, an edge or a point in the model; then a second one for the distance and angle.</EmptyLine> : null}
      {p ? one(p, 1) : null}
      {q ? one(q, 2) : null}
      {m ? (
        <PropGroup title="Between them">
          {row("Distance", `${fmt(m.distance)} mm`, "distance")}
          {row("ΔX, ΔY, ΔZ", m.delta.map((v) => fmt(v, 3)).join(", "), "delta")}
          {m.angle !== null ? row("Angle", `${fmt(m.angle, 2)}°`, "angle") : null}
          {m.apart !== null ? row(p.frame.surface === "plane" ? "Between planes" : "Between axes", `${fmt(m.apart)} mm`, "apart") : null}
        </PropGroup>
      ) : null}
      <PaneActions>
        {!picking ? <button type="button" className="btn sm" data-measure-again onClick={arm}>Measure again</button> : null}
        {p ? <button type="button" className="btn sm" onClick={() => { list.current = []; setPicked([]); a.setToolMarks([]); }}>Clear</button> : null}
      </PaneActions>
    </PaneBody>
  );
}

export function openMeasure(a: AssemblyEditor): void { a.showPanel({ id: "measure", title: "Measure", side: "right", render: (x) => <Measure a={x} /> }); }
