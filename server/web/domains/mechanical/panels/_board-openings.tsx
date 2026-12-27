// _board-openings.tsx — the Board openings feature's own box in its Properties form (ui/feature-extras.tsx): what
// the feature made and the per-part overrides as one table, the parts it left out with a way to take one in, and
// the keep-out check of a body against the board's parts.
//
//   Openings   one row per opening the last build made (service `board-openings` → features[<id>].openings) and per
//              part an override names: its shape (By the part, Rectangle, Stadium, Round, Skip), width, height,
//              clearance and corner radius.  A cell left empty is the feature's own value; a typed one is written
//              into `overrides` in the form it is in (the text "J1: stadium, clearance 0.3" or the object), read
//              back with parseOverrides, whose problems are listed under the table.
//   Left out   `skipped: [{ part, why }]`; Take it in adds the part to "Only these" with every part that has an
//              opening now (so nothing else is lost), or takes its Skip away.
//   Keep-out   which parts of the boards run into a body or come nearer than a clearance (the service's
//              `{ keepout: { body, clearance } }`), with a state dot and the distance.
//
// The maths are the feature's (features/board-openings.ts): this file only reads its results and writes its params.
import { useEffect, useState } from "react";
import type { JsonObject } from "../../../shared/itemdoc/itemdoc";
import { cx } from "../../../shared/util";
import { Select } from "../../../shared/components/Select";
import { parseOverrides, type BoardOpening, type BoardOpeningsResult, type OpeningOverride, type OpeningShape } from "../features/board-openings";
import { PaneBox } from "../ui/DialogShell";
import { useStudio } from "../ui/hooks";
import type { PartStudio } from "../ui/studio";
import { tipHandlers } from "../ui/Tip";
import { StateDot } from "./_grid";

type Shape = "" | OpeningShape | "skip";
const SHAPES: { value: Shape; label: string }[] = [{ value: "", label: "By the part" }, { value: "rectangle", label: "Rectangle" }, { value: "stadium", label: "Stadium" }, { value: "round", label: "Round" }, { value: "skip", label: "Skip" }];
const NUMS = ["width", "height", "clearance", "radius"] as const;
type Num = (typeof NUMS)[number];
const NUM_TITLE: Record<Num, string> = { width: "W", height: "H", clearance: "Clear.", radius: "R" };
const r2 = (v: number) => String(Math.round(v * 100) / 100);

/** The overrides as the text the feature reads: "J1: stadium, clearance 0.3; D1: skip". */
export function overridesText(by: { [part: string]: OpeningOverride }): string {
  return Object.entries(by).map(([part, o]) => {
    const words: string[] = [];
    if (o.skip) words.push("skip");
    if (o.shape) words.push(o.shape);
    for (const k of ["clearance", "radius", "width", "height", "dx", "dy"] as const) if (typeof o[k] === "number") words.push(`${k} ${o[k]}`);
    return words.length ? `${part}: ${words.join(", ")}` : "";
  }).filter(Boolean).join("; ");
}

interface Keepout { body: string; clearance: number; parts: number; findings: { board: string; part: string; body: string; kind: "collides" | "close"; distance: number; overlap?: number }[]; nearest: { part: string; distance: number } | null }

/** A cell of the table: empty shows the value the feature used, muted; typing sets the override. */
function NumCell({ value, used, set, label }: { value: number | undefined; used: number | undefined; set(v: number | undefined): void; label: string }) {
  const [text, setText] = useState(value === undefined ? "" : String(value));
  useEffect(() => { setText(value === undefined ? "" : String(value)); }, [value]);
  const commit = () => { const t = text.trim(); if (t === "") { if (value !== undefined) set(undefined); return; } const n = Number(t); if (Number.isFinite(n) && n !== value) set(n); else if (!Number.isFinite(n)) setText(value === undefined ? "" : String(value)); };
  return (
    <input className={cx("w-full min-w-0 h-[20px] px-1 bg-transparent border-0 outline-none mono text-xs text-right focus:bg-panel", value === undefined && "text-ink-3")} inputMode="decimal" aria-label={label}
      value={text} placeholder={used === undefined ? "" : r2(used)} onChange={(ev) => setText(ev.target.value)} onBlur={commit}
      onKeyDown={(ev) => { if (ev.key === "Enter") { ev.preventDefault(); ev.stopPropagation(); commit(); } }} />
  );
}

export function BoardOpeningsBox({ studio }: { studio: PartStudio }) {
  const editing = useStudio(studio, (s) => s.editing);
  const report = useStudio(studio, (s) => (s.editing ? s.reports[s.editing.draft.id] : undefined));
  const bodies = useStudio(studio, (s) => s.bodies);
  const [result, setResult] = useState<BoardOpeningsResult | null>(null);
  const [error, setError] = useState("");
  const [keep, setKeep] = useState<{ body: string; clearance: string; answer: Keepout | null; busy: boolean; error: string }>({ body: "", clearance: "1", answer: null, busy: false, error: "" });
  const id = editing?.draft.id || "";
  // what the last build of the draft made
  useEffect(() => {
    if (!id) return;
    let live = true;
    studio.kernel.call("board-openings", {}).then((r) => { if (!live) return; const f = (r as unknown as { features?: { [id: string]: BoardOpeningsResult } }).features || {}; setResult(f[id] || null); setError(""); })
      .catch((e: unknown) => { if (live) setError(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, [studio, id, report, bodies]);
  if (!editing) return null;
  const params = editing.draft.params;
  const raw = params.overrides;
  const { by, problems } = parseOverrides(raw);
  const write = (next: { [part: string]: OpeningOverride }) => {
    const clean = Object.fromEntries(Object.entries(next).filter(([, o]) => Object.keys(o).length));
    // the form it was in: text stays text, an object stays an object
    const value = raw && typeof raw === "object" && !Array.isArray(raw) ? (clean as unknown as JsonObject) : overridesText(clean);
    studio.setDraft({ params: { overrides: value } });
  };
  const setPart = (part: string, patch: Partial<OpeningOverride> & { shapeWord?: Shape }) => {
    const o: OpeningOverride = { ...(by[part] || {}) };
    if (patch.shapeWord !== undefined) { delete o.skip; delete o.shape; if (patch.shapeWord === "skip") o.skip = true; else if (patch.shapeWord) o.shape = patch.shapeWord; }
    for (const k of NUMS) if (k in patch) { const v = patch[k]; if (v === undefined) delete o[k]; else o[k] = v; }
    write({ ...by, [part]: o });
  };
  const openings = result ? result.openings : [];
  const made = new Map<string, BoardOpening>(openings.map((o) => [o.part, o]));
  const parts = Array.from(new Set([...openings.map((o) => o.part), ...Object.keys(by)]));
  const skipped = result ? result.skipped : [];
  const only = String(params.parts || "").split(/[\s,;]+/).filter(Boolean);
  const takeIn = (part: string) => {
    if (by[part]?.skip) { setPart(part, { shapeWord: "" }); return; }
    // "Only these" takes exactly the parts it names: the ones that have openings now go in with it
    const list = Array.from(new Set([...(only.length ? only : openings.map((o) => o.part)), part]));
    studio.setDraft({ params: { parts: list.join(", ") } });
  };
  const solids = bodies.filter((b) => !b.reference && !b.sheet);
  // the body the openings are cut in, else the only one, until another is chosen
  const wallBody = params.wall && typeof params.wall === "object" && !Array.isArray(params.wall) ? String((params.wall as JsonObject).body || "") : "";
  const body = keep.body || (solids.some((b) => b.id === wallBody) ? wallBody : solids.length === 1 ? solids[0].id : "");
  const check = () => {
    const clearance = Number(keep.clearance);
    if (!body || !Number.isFinite(clearance)) return;
    setKeep({ ...keep, body, busy: true, error: "" });
    studio.kernel.call("board-openings", { keepout: { body, clearance } }).then((r) => setKeep((k) => ({ ...k, busy: false, answer: (r as unknown as { keepout: Keepout }).keepout })))
      .catch((e: unknown) => setKeep((k) => ({ ...k, busy: false, error: e instanceof Error ? e.message : String(e) })));
  };
  const head = "grid grid-cols-[minmax(0,1fr)_84px_repeat(4,34px)] items-center";
  return (
    <>
      <PaneBox title="Openings" attrs={{ "data-box": "board-openings" }}>
        {parts.length ? (
          <div className="rounded-sm border border-line bg-panel overflow-hidden text-sm" data-openings={openings.length}>
            <div className={cx(head, "h-[20px] bg-bench border-b border-line text-xs text-ink-3")}>
              <span className="px-1.5">Part</span><span className="px-1">Shape</span>
              {NUMS.map((k) => <span key={k} className="px-1 text-right" {...tipHandlers({ title: k === "clearance" ? "Clearance" : k === "radius" ? "Corner radius" : k === "width" ? "Width" : "Height", hint: "Empty: as the feature makes it (shown dim). Type a number to set it for this part." })}>{NUM_TITLE[k]}</span>)}
            </div>
            {parts.map((part) => {
              const o = by[part] || {}, m = made.get(part);
              const shape: Shape = o.skip ? "skip" : o.shape || "";
              return (
                <div key={part} className={cx(head, "min-h-[22px] border-b border-line-soft last:border-b-0")} data-opening={part} data-shape={m ? m.shape : shape || undefined}>
                  <span className={cx("px-1.5 truncate mono", o.skip && "line-through text-ink-3")} title={m ? `${m.kind}: ${r2(m.width)} × ${r2(m.height)} mm, ${m.gap < 0 ? "reaches into the wall" : `${r2(m.gap)} mm from the wall`}${m.cut ? "" : "; nothing was cut"}` : "No opening was made"}>{part}</span>
                  <Select className="input h-[20px] min-h-0 py-0 px-1 text-xs w-full" value={shape} label={`Shape of ${part}`} data={{ param: `shape-${part}` }} onChange={(v) => setPart(part, { shapeWord: v as Shape })} options={SHAPES.map((x) => ({ value: x.value, label: x.value === "" && m ? `${x.label} (${m.shape})` : x.label }))} />
                  {NUMS.map((k) => <NumCell key={k} label={`${k} of ${part}`} value={o[k]} used={m ? (k === "clearance" ? Number(params.clearance) : m[k]) : undefined} set={(v) => setPart(part, { [k]: v })} />)}
                </div>
              );
            })}
          </div>
        ) : <p className="note m-0 text-sm">{error ? error : result ? "No opening was made: pick the wall, and check that the board's parts come within reach of it." : "Building…"}</p>}
        {problems.length ? <div className="callout warn m-0 text-sm" role="status" data-override-problems>{problems.map((p) => <div key={p}>{p}</div>)}</div> : null}
      </PaneBox>
      {skipped.length ? (
        <PaneBox title={`Left out (${skipped.length})`} attrs={{ "data-box": "skipped" }}>
          <div className="flex flex-col" data-skipped={skipped.length}>
            {skipped.map((x) => (
              <div key={x.part} className="flex items-center gap-1.5 min-h-[22px]" data-skipped-part={x.part}>
                <span className="mono flex-none w-12 truncate">{x.part}</span>
                <span className="flex-1 min-w-0 truncate text-ink-2" title={x.why}>{x.why}</span>
                <button type="button" className="btn sm h-5 min-h-0 px-1.5 text-xs flex-none" data-take-in={x.part} {...tipHandlers({ title: "Take it in", hint: by[x.part]?.skip ? "Take its Skip away." : "Give this part an opening too: it goes into Only these with the parts that have one now." })} onClick={() => takeIn(x.part)}>Take it in</button>
              </div>
            ))}
          </div>
        </PaneBox>
      ) : null}
      <PaneBox title="Keep-out" attrs={{ "data-box": "keepout" }}>
        <div className="grid grid-cols-[minmax(0,1fr)_56px_auto] items-center gap-1">
          <Select className="input h-6 min-h-0 py-0 px-1.5 text-sm w-full" value={body} label="Body to keep the parts out of" data={{ param: "keepout-body" }} onChange={(v) => setKeep({ ...keep, body: v, answer: null })}
            options={[{ value: "", label: solids.length ? "Choose a body" : "No body yet" }, ...solids.map((b) => ({ value: b.id, label: b.name }))]} />
          <input className="input h-6 min-h-0 py-0 px-1 text-sm mono w-full" inputMode="decimal" aria-label="Clearance" value={keep.clearance} data-param="keepout-clearance" title="Clearance, mm" onChange={(ev) => setKeep({ ...keep, clearance: ev.target.value })} onKeyDown={(ev) => { if (ev.key === "Enter") { ev.preventDefault(); ev.stopPropagation(); check(); } }} />
          <button type="button" className="btn sm h-6 min-h-0 px-2" disabled={!body || keep.busy} data-keepout-check onClick={check}>{keep.busy ? "Checking…" : "Check"}</button>
        </div>
        {keep.error ? <p className="callout err m-0 text-sm" role="alert">{keep.error}</p> : null}
        {keep.answer ? (
          keep.answer.findings.length ? (
            <div className="flex flex-col" data-keepout-findings={keep.answer.findings.length}>
              {keep.answer.findings.map((f) => (
                <div key={`${f.board}|${f.part}`} className="flex items-center gap-1.5 min-h-[20px]" data-keepout={f.kind}>
                  <StateDot tone={f.kind === "collides" ? "err" : "warn"} /><span className="mono w-12 truncate">{f.part}</span>
                  <span className="flex-1 min-w-0 truncate text-ink-2">{f.kind === "collides" ? `runs into it${f.overlap ? ` (${r2(f.overlap)} mm³)` : ""}` : `${r2(f.distance)} mm away`}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="m-0 flex items-center gap-1.5 text-sm" data-keepout="clear"><StateDot tone="ok" /><span>{`All ${keep.answer.parts} parts are clear${keep.answer.nearest ? `; the nearest, ${keep.answer.nearest.part}, is ${r2(keep.answer.nearest.distance)} mm away` : ""}.`}</span></p>
          )
        ) : <p className="note m-0 text-xs">Which parts of the boards run into a body, or come nearer to it than the clearance.</p>}
      </PaneBox>
    </>
  );
}
