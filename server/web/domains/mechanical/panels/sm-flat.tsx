// The Flat pattern panel (Onshape's sheet metal table and flat view): every sheet metal model of the part
// studio laid flat, its bend table and a DXF of each piece to download.  The worker lays the definition flat
// (services/sm-flat-pattern.ts), so the drawing is the part as it stands, not a picture of its solid.
//
// The bend table can be edited: a radius, a K-factor, or Rip in place of Bend writes that bend's row of a Sheet
// metal table feature (ui/bend-table.ts, which adds the feature when there is none); × on a changed row takes
// the row out, and the bend is as its own feature made it.  A bend made a rip by a table is listed under the
// table, with Bend again.  A row's id (the bend's) is on its <tr> as data-bend and its tooltip.
//
// Hovering a row lights the bend's faces in the model (named `<model>:<bend id>:…`) and its line in the flat
// view (data-bend-line); hovering a line or the bend in the model lights its row.
//
// DXF: the button asks the worker for the piece's DXF with the options under it (bend extents on BEND_EXTENT,
// the bend table on BEND_TABLE, a scale, the file's units), which are remembered in this browser.
import { useEffect, useMemo, useRef, useState } from "react";
import { cx } from "../../../shared/util";
import { Select } from "../../../shared/components/Select";
import { CloseMark } from "../../../shared/components/Icon";
import { definePanel } from "../core/tool";
import { mm, deg, num } from "../inspect/measure-format";
import { fieldFactor, fieldText, fieldUnit, parseField } from "../document/units";
import { featuresOf } from "../document/format";
import { download } from "../tools/_dialog";
import { useStudio } from "../ui/hooks";
import { usePanelOpen } from "../ui/panels";
import type { PartStudio } from "../ui/studio";
import type { Pick } from "../viewport/modelview";
import { bendRowChanges, nameOfBend, rowFor, rowsOf, type RowPatch } from "../ui/bend-table";
import { tipHandlers } from "../ui/Tip";
import { CELL_INPUT, EmptyLine, PaneActions, PropGroup } from "./_grid";
import type { FlatBend, FlatPiece } from "../kernel/ops/sheetmetal-ops";

type Piece = FlatPiece & { name: string; dxf?: string };
interface Model { id: string; name: string; thickness: number; radius: number; k: number; material?: string; finished: boolean; pieces: Piece[] }

export const hasSheetMetal = (studio: PartStudio): boolean => studio.getState().features.some((f) => f.featureType === "sm-model");


// ---------------------------------------------------------------- DXF options
interface DxfOptions { extents: boolean; table: boolean; scale: number; insunits: number }
const DXF_KEY = "junction.cad.smflat.dxf";
const DXF_DEFAULT: DxfOptions = { extents: false, table: true, scale: 1, insunits: 4 };
const INSUNITS = [{ value: "4", label: "mm" }, { value: "5", label: "cm" }, { value: "6", label: "m" }, { value: "1", label: "in" }];
function storedDxf(): DxfOptions { try { return { ...DXF_DEFAULT, ...(JSON.parse(localStorage.getItem(DXF_KEY) || "{}") as Partial<DxfOptions>) }; } catch (e) { return DXF_DEFAULT; } }

// ---------------------------------------------------------------- the flat view
function FlatView({ piece, hot, onHot }: { piece: Piece; hot: string | null; onHot(id: string | null): void }) {
  const [x0, y0, x1, y1] = piece.bbox, w = Math.max(x1 - x0, 1), h = Math.max(y1 - y0, 1), pad = Math.max(w, h) * 0.04;
  const Y = (y: number) => y0 + y1 - y;   // the drawing's y up
  const sw = Math.max(w, h) / 300;
  const path = piece.curves.map((c, i) => {
    if (c.kind === "line") return <line key={i} x1={c.a[0]} y1={Y(c.a[1])} x2={c.b[0]} y2={Y(c.b[1])} />;
    if (c.kind === "circle") return <circle key={i} cx={c.c[0]} cy={Y(c.c[1])} r={c.r} />;
    if (c.kind === "arc") {
      const a = [c.c[0] + c.r * Math.cos(c.start), Y(c.c[1] + c.r * Math.sin(c.start))], b = [c.c[0] + c.r * Math.cos(c.end), Y(c.c[1] + c.r * Math.sin(c.end))];
      let sweep = c.end - c.start; while (sweep < 0) sweep += Math.PI * 2;
      return <path key={i} d={`M${a[0]} ${a[1]}A${c.r} ${c.r} 0 ${sweep > Math.PI ? 1 : 0} 0 ${b[0]} ${b[1]}`} />;
    }
    return <polyline key={i} points={c.points.map((p) => `${p[0]},${Y(p[1])}`).join(" ")} />;
  });
  return (
    <svg className="w-full bg-panel rounded-sm border border-line" style={{ maxHeight: 220 }} viewBox={`${x0 - pad} ${y0 - pad} ${w + 2 * pad} ${h + 2 * pad}`} data-flat-view={piece.root} role="img" aria-label="Flat pattern"
      onPointerLeave={() => onHot(null)}>
      <g fill="none" stroke="var(--color-ink, #222)" strokeWidth={sw} data-flat-outline>{path}</g>
      {/* the extents of the hot bend: where the sheet starts and stops turning */}
      {piece.bends.filter((b) => b.id === hot).map((b) => (
        <g key={`x${b.id}`} fill="none" stroke="var(--color-ink-3, #888)" strokeWidth={sw} data-bend-extent={b.id}>
          {b.extent.map((l, i) => <line key={i} x1={l[0][0]} y1={Y(l[0][1])} x2={l[1][0]} y2={Y(l[1][1])} />)}
        </g>
      ))}
      <g fill="none" strokeWidth={sw}>
        {piece.bends.map((b) => {
          const on = b.id === hot;
          return (
            <g key={b.id} onPointerEnter={() => onHot(b.id)} className="cursor-default">
              {/* drawing colours (canvas): KiCad-like blue for up and red for down */}
              <line x1={b.a[0]} y1={Y(b.a[1])} x2={b.b[0]} y2={Y(b.b[1])} stroke={b.up ? "#2a7de1" : "#d9534f"} strokeWidth={on ? sw * 3 : sw} strokeDasharray={on ? undefined : `${sw * 6} ${sw * 4}`}
                data-bend-line={b.up ? "up" : "down"} data-bend-id={b.id} data-hot={on || undefined} />
              <line x1={b.a[0]} y1={Y(b.a[1])} x2={b.b[0]} y2={Y(b.b[1])} stroke="transparent" strokeWidth={sw * 10}><title>{b.id}</title></line>
            </g>
          );
        })}
      </g>
      {piece.forms.map((f, i) => <circle key={i} cx={f.at[0]} cy={Y(f.at[1])} r={f.size / 2} fill="none" stroke="#3a9a5b" strokeWidth={sw} />)}
    </svg>
  );
}

// ---------------------------------------------------------------- an editable cell
/** A number cell: shows `value`, takes a length (any unit) or a plain number; commits on Enter or leaving it. */
function NumCell({ value, text, label, disabled, changed, onCommit, check, width }: { value: number; text: string; label: string; disabled: boolean; changed: boolean; onCommit(v: number): void; check(t: string): number | string; width: number }) {
  const [typed, setTyped] = useState<string | null>(null);
  const r = typed === null ? value : check(typed), bad = typeof r === "string";
  const done = () => { if (typed !== null && typed.trim() !== text && typeof r === "number") onCommit(r); setTyped(null); };
  return (
    <input className={cx(CELL_INPUT, "text-right", bad && "text-err", changed && "font-semibold")} style={{ width }} value={typed ?? text} disabled={disabled} aria-label={label} aria-invalid={bad || undefined} title={bad ? r as string : undefined}
      onChange={(ev) => setTyped(ev.target.value)} onBlur={done}
      onKeyDown={(ev) => { ev.stopPropagation(); if (ev.key === "Enter") (ev.target as HTMLInputElement).blur(); else if (ev.key === "Escape") { setTyped(null); (ev.target as HTMLInputElement).blur(); } }} />
  );
}

const TH = "px-1 h-[20px] font-semibold text-left whitespace-nowrap border-b border-r border-line-soft bg-bench";
const TD = "px-1 h-[21px] whitespace-nowrap border-b border-r border-line-soft";
const CELL_SELECT = { height: 20, border: 0, borderRadius: 0, background: "transparent", minWidth: 64 };
const JOINTS = [{ value: "bend", label: "Bend" }, { value: "rip", label: "Rip" }, { value: "rip-open", label: "Rip open" }];

function BendTable({ studio, piece, hot, onHot, canEdit }: { studio: PartStudio; piece: Piece; hot: string | null; onHot(id: string | null): void; canEdit: boolean }) {
  const u = useStudio(studio, (s) => s.units);
  const features = useStudio(studio, (s) => s.features);
  const write = (bend: string, patch: RowPatch) => { const doc = studio.doc; if (!doc) return; const c = bendRowChanges(doc, bend, patch); if (c.length) studio.commit(c); };
  const length = (t: string): number | string => { const r = parseField(t, "length", u); return !r ? "Type a radius" : r.value < 0.01 ? "At least 0.01 mm" : r.value; };
  const kf = (t: string): number | string => { const v = Number(t.trim().replace(",", ".")); return t.trim() && Number.isFinite(v) && v >= 0 && v <= 1 ? v : "A K-factor is between 0 and 1"; };
  const row = (b: FlatBend, i: number) => {
    const has = rowFor(features, b.id)?.row;
    const on = hot === b.id;
    return (
      <tr key={b.id} data-bend={b.id} title={b.id} data-hot={on || undefined} data-overridden={has ? "1" : undefined}
        className={cx(on ? "bg-sel" : "hover:bg-sel-soft")} onPointerEnter={() => onHot(b.id)} onPointerLeave={() => onHot(null)}>
        <td className={cx(TD, "mono text-ink-2")}>{i + 1}</td>
        <td className={TD}>{b.up ? "Up" : "Down"}</td>
        <td className={cx(TD, "text-right mono")}>{deg(b.angle)}</td>
        <td className={cx(TD, "p-0 min-w-[56px]")}><NumCell value={b.radius} text={fieldText(b.radius, "length", u)} label={`Radius of bend ${i + 1} (${fieldUnit("length", u)})`} disabled={!canEdit} changed={has?.radius !== undefined} width={56} check={length} onCommit={(v) => write(b.id, { radius: v })} /></td>
        <td className={cx(TD, "p-0 min-w-[48px]")}><NumCell value={b.k} text={num(b.k, 3)} label={`K-factor of bend ${i + 1}`} disabled={!canEdit} changed={has?.kFactor !== undefined} width={48} check={kf} onCommit={(v) => write(b.id, { kFactor: v })} /></td>
        <td className={cx(TD, "p-0 min-w-[64px]")}>
          <Select className="w-full" style={CELL_SELECT} value="bend" label={`Joint of bend ${i + 1}`} disabled={!canEdit} data={{ "bend-joint": b.id }} options={JOINTS}
            onChange={(v) => { if (v !== "bend") write(b.id, { joint: "rip", close: v === "rip" }); }} />
        </td>
        <td className={cx(TD, "p-0 w-[20px]")}>
          {has && canEdit ? (
            <button type="button" className="appearance-none bg-transparent border border-transparent m-0 p-0 grid place-items-center w-[18px] h-[18px] text-ink-3 cursor-pointer hover:border-accent hover:bg-tb-hover hover:text-ink" data-bend-reset={b.id}
              aria-label={`Take the table's row for bend ${i + 1} out`} {...tipHandlers({ title: "As its feature made it", hint: "Take this bend's row out of the Sheet metal table: the radius and K-factor are its own feature's again." })}
              onClick={() => { const doc = studio.doc; const t = rowFor(features, b.id); if (!doc || !t) return; studio.commit(bendRowChanges(doc, b.id, { radius: null, kFactor: null, joint: null, close: null })); }}><CloseMark /></button>
          ) : null}
        </td>
        <td className={cx(TD, "text-right mono")}>{num(b.allowance / fieldFactor("length", u), 3)}</td>
        <td className={cx(TD, "text-right mono")}>{num(b.deduction / fieldFactor("length", u), 3)}</td>
        <td className={cx(TD, "text-right mono")}>{num(b.length / fieldFactor("length", u), 3)}</td>
      </tr>
    );
  };
  return (
    <div className="overflow-x-auto border border-line rounded-sm bg-panel">
      <table className="w-full border-collapse text-sm" aria-label="Bend table" data-bend-table>
        <thead><tr className="text-ink">
          <th className={TH}>#</th><th className={TH}>Dir</th><th className={cx(TH, "text-right")}>Angle</th><th className={cx(TH, "text-right")}>Radius</th><th className={cx(TH, "text-right")} title="K-factor">K</th>
          <th className={TH}>Joint</th><th className={TH} aria-label="Reset" /><th className={cx(TH, "text-right")} title={`Bend allowance (${fieldUnit("length", u)})`}>Allowance</th><th className={cx(TH, "text-right")} title={`Bend deduction (${fieldUnit("length", u)})`}>Deduction</th><th className={cx(TH, "text-right")} title={`Length of the bend line (${fieldUnit("length", u)})`}>Length</th>
        </tr></thead>
        <tbody>{piece.bends.map(row)}</tbody>
      </table>
    </div>
  );
}

/** The bends a table made rips, which are no longer bends of any piece: each with Bend again. */
function Rips({ studio, models, canEdit }: { studio: PartStudio; models: Model[]; canEdit: boolean }) {
  const features = useStudio(studio, (s) => s.features);
  const live = new Set(models.flatMap((m) => m.pieces.flatMap((p) => p.bends.map((b) => b.id))));
  const rips = features.filter((f) => f.featureType === "sm-table" && !f.suppressed).flatMap((f) => rowsOf(f.params).filter((r) => r.joint === "rip" && !live.has(r.bend)).map((r) => ({ f, r })));
  if (!rips.length) return null;
  return (
    <PropGroup id="sm-flat-rips" title="Rips from the table" right={<span className="mono text-ink-3">{rips.length}</span>}>
      {rips.map(({ f, r }) => (
        <div key={f.id + r.bend} className="flex items-center gap-1 h-[21px] pl-[18px] pr-1 border-b border-line-soft" data-bend-rip={r.bend}>
          <span className="flex-1 min-w-0 truncate mono">{r.bend}</span>
          <span className="text-ink-3 truncate">{r.close === false ? "rip, open corner" : "rip"} · {f.name}</span>
          <button type="button" className="btn sm h-[18px] min-h-0 px-1.5 text-xs" disabled={!canEdit} data-bend-again={r.bend}
            onClick={() => { const doc = studio.doc; if (doc) studio.commit(bendRowChanges(doc, r.bend, { joint: null, close: null })); }}>Bend again</button>
        </div>
      ))}
    </PropGroup>
  );
}

function DxfOptionsRow({ opts, set }: { opts: DxfOptions; set(o: Partial<DxfOptions>): void }) {
  const [scale, setScale] = useState<string | null>(null);
  return (
    <PropGroup id="sm-flat-dxf" title="DXF options" defaultOpen={false} attrs={{ "data-flat-dxf-options": "" }}>
      <label className="flex items-center gap-1.5 h-[21px] pl-[18px] border-b border-line-soft cursor-pointer" {...tipHandlers({ title: "Bend extents", hint: "Add the two lines each bend lies between, where the sheet starts and stops turning, on the layer BEND_EXTENT." })}>
        <input type="checkbox" className="m-0" checked={opts.extents} data-dxf-extents onChange={(ev) => set({ extents: ev.target.checked })} />Bend extents (BEND_EXTENT)
      </label>
      <label className="flex items-center gap-1.5 h-[21px] pl-[18px] border-b border-line-soft cursor-pointer" {...tipHandlers({ title: "Bend table", hint: "Write the bend table as text on the layer BEND_TABLE." })}>
        <input type="checkbox" className="m-0" checked={opts.table} data-dxf-table onChange={(ev) => set({ table: ev.target.checked })} />Bend table (BEND_TABLE)
      </label>
      <div className="grid grid-cols-[minmax(0,42%)_minmax(0,1fr)] min-h-[21px] border-b border-line-soft">
        <span className="pl-[18px] leading-[20px] border-r border-line-soft">Scale</span>
        <input className={CELL_INPUT} value={scale ?? String(opts.scale)} aria-label="DXF scale" data-dxf-scale
          onChange={(ev) => setScale(ev.target.value)} onBlur={() => { const v = Number((scale ?? "").replace(",", ".")); if (scale !== null && v > 0 && Number.isFinite(v)) set({ scale: v }); setScale(null); }}
          onKeyDown={(ev) => { ev.stopPropagation(); if (ev.key === "Enter") (ev.target as HTMLInputElement).blur(); }} />
      </div>
      <div className="grid grid-cols-[minmax(0,42%)_minmax(0,1fr)] min-h-[21px] border-b border-line-soft">
        <span className="pl-[18px] leading-[20px] border-r border-line-soft" title="What the DXF says its drawing units are ($INSUNITS)">File units</span>
        <Select className="w-full" style={CELL_SELECT} value={String(opts.insunits)} label="DXF units" data={{ "dxf-units": "" }} options={INSUNITS} onChange={(v) => set({ insunits: Number(v) })} />
      </div>
    </PropGroup>
  );
}

function FlatPattern({ studio }: { studio: PartStudio }) {
  const bodies = useStudio(studio, (s) => s.bodies);
  const units = useStudio(studio, (s) => s.units);
  const canEdit = useStudio(studio, (s) => s.canEdit);
  const hover = useStudio(studio, (s) => s.hover);
  const open = usePanelOpen(studio, "sm-flat");
  const [models, setModels] = useState<Model[] | null>(null);
  const [error, setError] = useState("");
  const [hotHere, setHotHere] = useState<string | null>(null);
  const [opts, setOpts] = useState<DxfOptions>(storedDxf);
  const lit = useRef(false);
  useEffect(() => {
    if (!open) return;
    let live = true;
    studio.kernel.call("sm-flat-pattern", {}).then((r) => { if (live) { setModels((r as unknown as { models: Model[] }).models); setError(""); } })
      .catch((e: unknown) => { if (live) setError(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, [studio, bodies, open, units]);
  const bendIds = useMemo(() => (models || []).flatMap((m) => m.pieces.flatMap((p) => p.bends.map((b) => b.id))), [models]);
  // the bend under the pointer in the model lights its row and line
  const fromModel = hover && (hover.kind === "face" || hover.kind === "edge") ? bendIds.find((id) => nameOfBend(hover.name, id)) || null : null;
  const hot = hotHere ?? fromModel;
  // a row or a line under the pointer lights the bend's faces in the model
  useEffect(() => {
    if (!hotHere) { if (lit.current) { studio.view.setFeatureHover(null); lit.current = false; } return; }
    const picks: Pick[] = [];
    for (const b of studio.getState().bodies) for (const name of b.mesh?.faces.names || []) if (nameOfBend(name, hotHere)) picks.push({ kind: "face", body: b.id, name, point: [0, 0, 0] });
    studio.view.setFeatureHover(picks); lit.current = true;
  }, [studio, hotHere, bodies]);
  useEffect(() => () => { if (lit.current) studio.view.setFeatureHover(null); }, [studio]);
  const setDxf = (o: Partial<DxfOptions>) => { const next = { ...opts, ...o }; setOpts(next); try { localStorage.setItem(DXF_KEY, JSON.stringify(next)); } catch (e) { /* private mode */ } };
  const getDxf = (m: Model, p: Piece) => {
    studio.kernel.call("sm-flat-pattern", { dxf: true, extents: opts.extents, table: opts.table, scale: opts.scale, insunits: opts.insunits }).then((r) => {
      const piece = (r as unknown as { models: Model[] }).models.find((x) => x.id === m.id)?.pieces.find((x) => x.root === p.root);
      if (piece && piece.dxf) download(piece.dxf, `${p.name.replace(/[^\w.-]+/g, "_")}-flat.dxf`, "application/dxf");
      else studio.host.toast("The flat pattern changed: try again.", 3000);
    }, (e: unknown) => studio.host.toast(e instanceof Error ? e.message : String(e), 5000));
  };
  if (error) return <p className="note m-0 p-2 text-xs text-err">{error}</p>;
  if (!models) return <EmptyLine>Laying flat…</EmptyLine>;
  if (!models.length) return <EmptyLine>No sheet metal model yet. Start one with Sheet metal model.</EmptyLine>;
  const tables = featuresOf(studio.doc!).filter((f) => f.featureType === "sm-table").length;
  return (
    <div className="flex flex-col text-sm" data-sm-flat={models.length}>
      {models.map((m) => m.pieces.map((p) => (
        <PropGroup key={m.id + p.root} id={`sm-flat-${m.id}`} title={`${p.name}${m.finished ? " (finished)" : ""}`} attrs={{ "data-flat-piece": p.root }}
          right={<button type="button" className="btn sm h-[18px] min-h-0 px-1.5 text-xs" data-flat-dxf
            {...tipHandlers({ title: "Download DXF", hint: `The flat pattern as DXF: outline on CUT, holes on CUT_INNER, bend lines on BEND_UP and BEND_DOWN${opts.extents ? ", bend extents on BEND_EXTENT" : ""}${opts.table ? ", the bend table on BEND_TABLE" : ""}${opts.scale !== 1 ? `, at a scale of ${opts.scale}` : ""}. Options under DXF options.` })}
            onClick={() => getDxf(m, p)}>DXF</button>}>
          <div className="flex flex-col gap-1.5 p-1.5">
            <FlatView piece={p} hot={hot} onHot={setHotHere} />
            <p className="note m-0 text-xs text-ink-2" data-flat-size>{mm(p.bbox[2] - p.bbox[0])} × {mm(p.bbox[3] - p.bbox[1])} · thickness {mm(m.thickness)} · {m.material ? m.material : `K ${num(m.k, 3)}`}{p.overlap > 0 ? <span className="text-err" data-flat-overlap> · overlaps itself</span> : null}</p>
            {p.bends.length ? <BendTable studio={studio} piece={p} hot={hot} onHot={setHotHere} canEdit={canEdit} /> : <p className="note m-0 text-xs">No bends.</p>}
          </div>
        </PropGroup>
      )))}
      <Rips studio={studio} models={models} canEdit={canEdit} />
      <DxfOptionsRow opts={opts} set={setDxf} />
      {bendIds.length ? (
        <PaneActions className="text-xs text-ink-3">
          <span data-bend-table-note>{tables ? "Changes go to the Sheet metal table." : "A change adds a Sheet metal table to the feature list."}</span>
        </PaneActions>
      ) : null}
    </div>
  );
}

export default definePanel({
  id: "sm-flat", title: "Flat pattern", side: "right", order: 40,
  open: false,
  visible: hasSheetMetal,
  render: (studio) => <FlatPattern studio={studio} />,
});
