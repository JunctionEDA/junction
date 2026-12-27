// BendRowsField.tsx — the Rows field of Sheet metal table (features/sm-table.ts) in the feature dialog: its
// `rows` as a grid, one bend a row (the bend, chosen from the model's bends; an inside radius and a K-factor of
// its own, or Rip / Rip with the corner left open in its place; × takes the row out), Add row, and under it the
// same rows as text (`table`, one bend a line, as the feature's hint says), which is applied first.
//
// The bends are the flat pattern's (services/sm-flat-pattern.ts): every bend of every open model with its id,
// angle and direction.  Hovering a row lights the bend's faces in the model.
import { useEffect, useState } from "react";
import type { JsonObject } from "../../../shared/itemdoc/itemdoc";
import { cx } from "../../../shared/util";
import { Select } from "../../../shared/components/Select";
import { CloseMark } from "../../../shared/components/Icon";
import { fieldText, fieldUnit, parseField } from "../document/units";
import { parseRows, type TableRow } from "../features/sm-table";
import type { FlatBend } from "../kernel/ops/sheetmetal-ops";
import type { Pick } from "../viewport/modelview";
import { bendFeature, nameOfBend, patchRows, rowsOf } from "./bend-table";
import { CELL_INPUT } from "../panels/_grid";
import { useStudio } from "./hooks";
import type { PartStudio } from "./studio";
import { tipHandlers } from "./Tip";

type Bend = FlatBend & { model: string };
const JOINTS = [{ value: "bend", label: "Bend" }, { value: "rip", label: "Rip" }, { value: "rip-open", label: "Rip, open" }];
const CELL_SELECT = { height: 20, border: 0, borderRadius: 0, background: "transparent", width: "100%" };
const TH = "px-1 h-[20px] font-semibold text-left whitespace-nowrap border-b border-r border-line-soft bg-bench";
const TD = "h-[21px] whitespace-nowrap border-b border-r border-line-soft";

function Cell({ text, label, onCommit, placeholder, width }: { text: string; label: string; placeholder?: string; width: number; onCommit(t: string): boolean }) {
  const [typed, setTyped] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  return <input className={cx(CELL_INPUT, "text-right", bad && "text-err")} style={{ width }} value={typed ?? text} placeholder={placeholder} aria-label={label} aria-invalid={bad || undefined}
    onChange={(ev) => { setTyped(ev.target.value); setBad(false); }} onBlur={() => { if (typed !== null && typed !== text) { if (!onCommit(typed)) { setBad(true); return; } } setTyped(null); setBad(false); }}
    onKeyDown={(ev) => { if (ev.key === "Enter") { ev.preventDefault(); (ev.target as HTMLInputElement).blur(); } }} />;
}

export function BendRowsField({ studio, params }: { studio: PartStudio; params: JsonObject }) {
  const u = useStudio(studio, (s) => s.units);
  const bodies = useStudio(studio, (s) => s.bodies);
  const [bends, setBends] = useState<Bend[]>([]);
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    studio.kernel.call("sm-flat-pattern", {}).then((r) => {
      if (!live) return;
      const models = (r as unknown as { models: { name: string; pieces: { bends: FlatBend[] }[] }[] }).models;
      setBends(models.flatMap((m) => m.pieces.flatMap((p) => p.bends.map((b) => ({ ...b, model: m.name })))));
    }, () => { /* no sheet metal yet: the list stays empty */ });
    return () => { live = false; };
  }, [studio, bodies]);
  useEffect(() => () => studio.view.setFeatureHover(null), [studio]);
  const rows = rowsOf(params);
  const setRows = (next: TableRow[]) => studio.setDraft({ params: { rows: next as unknown as JsonObject[string] } });
  const patch = (bend: string, p: Parameters<typeof patchRows>[2]) => setRows(patchRows(rows, bend, p));
  const light = (bend: string | null) => {
    if (!bend) { studio.view.setFeatureHover(null); return; }
    const picks: Pick[] = [];
    for (const b of studio.getState().bodies) for (const name of b.mesh?.faces.names || []) if (nameOfBend(name, bend)) picks.push({ kind: "face", body: b.id, name, point: [0, 0, 0] });
    studio.view.setFeatureHover(picks);
  };
  const features = useStudio(studio, (s) => s.features);
  /** "Walls b2 · 90° up": the feature that made it by name, then the bend's count */
  const shortName = (id: string) => { const f = features.find((x) => x.id === bendFeature(id)); return f ? `${f.name} ${id.slice(bendFeature(id).length + 1)}` : id; };
  const bendLabel = (b: Bend) => shortName(b.id);
  const bendTitle = (b: Bend) => `${b.id}: ${Math.round(Math.abs(b.angle) * 10) / 10}° ${b.up ? "up" : "down"}, radius ${fieldText(b.radius, "length", u)} ${fieldUnit("length", u)}`;
  const optionsFor = (now: string) => {
    const known = bends.filter((b) => b.id === now || !rows.some((r) => r.bend === b.id)).map((b) => ({ value: b.id, label: bendLabel(b), group: b.model, title: bendTitle(b) }));
    return known.some((o) => o.value === now) ? known : [{ value: now, label: `${shortName(now)} (not a bend now)` }, ...known];
  };
  const free = bends.find((b) => !rows.some((r) => r.bend === b.id));
  const tableText = String(params.table ?? "");
  let textError = "";
  try { parseRows(text ?? tableText); } catch (e) { textError = e instanceof Error ? e.message : String(e); }
  const unit = fieldUnit("length", u);
  return (
    <span className="flex flex-col gap-1 min-w-0" data-bend-rows={rows.length}>
      <div className="overflow-x-auto border border-line rounded-sm bg-panel">
        <table className="w-full table-fixed border-collapse text-sm" aria-label="Rows of the table">
          <colgroup><col /><col style={{ width: 50 }} /><col style={{ width: 42 }} /><col style={{ width: 70 }} /><col style={{ width: 20 }} /></colgroup>
          <thead><tr className="text-ink"><th className={TH}>Bend</th><th className={cx(TH, "text-right")}>Radius</th><th className={cx(TH, "text-right")} title="K-factor">K</th><th className={TH}>Joint</th><th className={cx(TH, "border-r-0")} aria-label="Remove" /></tr></thead>
          <tbody>
            {rows.map((r, i) => {
              const b = bends.find((x) => x.id === r.bend), rip = r.joint === "rip";
              return (
                <tr key={r.bend + i} data-bend-row={r.bend} className="hover:bg-sel-soft" onPointerEnter={() => light(r.bend)} onPointerLeave={() => light(null)}>
                  <td className={cx(TD, "min-w-[6rem] w-full")}>
                    <Select className="w-full" style={CELL_SELECT} value={r.bend} label={`Bend of row ${i + 1}`} data={{ "bend-row-bend": r.bend }} options={optionsFor(r.bend)}
                      onChange={(v) => setRows(rows.map((x, j) => (j === i ? { ...x, bend: v } : x)))} />
                  </td>
                  <td className={cx(TD, "min-w-[56px]")}>
                    {rip ? <span className="px-1 text-ink-3">—</span> : <Cell text={r.radius !== undefined ? fieldText(r.radius, "length", u) : ""} placeholder={b ? fieldText(b.radius, "length", u) : unit} width={50} label={`Radius of ${r.bend} (${unit})`}
                      onCommit={(t) => { if (!t.trim()) { patch(r.bend, { radius: null }); return true; } const v = parseField(t, "length", u); if (!v || v.value < 0.01) return false; patch(r.bend, { radius: v.value }); return true; }} />}
                  </td>
                  <td className={cx(TD, "min-w-[48px]")}>
                    {rip ? <span className="px-1 text-ink-3">—</span> : <Cell text={r.kFactor !== undefined ? String(r.kFactor) : ""} placeholder={b ? String(Math.round(b.k * 1000) / 1000) : "0.44"} width={42} label={`K-factor of ${r.bend}`}
                      onCommit={(t) => { if (!t.trim()) { patch(r.bend, { kFactor: null }); return true; } const v = Number(t.replace(",", ".")); if (!(v >= 0 && v <= 1)) return false; patch(r.bend, { kFactor: v }); return true; }} />}
                  </td>
                  <td className={cx(TD, "min-w-[72px]")}>
                    <Select className="w-full" style={CELL_SELECT} value={rip ? (r.close === false ? "rip-open" : "rip") : "bend"} label={`Joint of ${r.bend}`} options={JOINTS}
                      onChange={(v) => patch(r.bend, v === "bend" ? { joint: null, close: null } : { joint: "rip", close: v === "rip-open" ? false : null })} />
                  </td>
                  <td className={cx(TD, "w-[20px] border-r-0")}>
                    <button type="button" className="appearance-none bg-transparent border border-transparent m-0 p-0 grid place-items-center w-[18px] h-[18px] text-ink-3 cursor-pointer hover:border-accent hover:bg-tb-hover hover:text-ink" aria-label={`Remove the row of ${r.bend}`} data-bend-row-remove
                      onClick={() => { light(null); setRows(rows.filter((_, j) => j !== i)); }}><CloseMark /></button>
                  </td>
                </tr>
              );
            })}
            {!rows.length ? <tr><td colSpan={5} className="px-1.5 h-[21px] text-ink-3">{bends.length ? "No rows: every bend is as its feature made it." : "No bends in an open sheet metal model above this feature."}</td></tr> : null}
          </tbody>
        </table>
      </div>
      <span className="flex items-center gap-1">
        <button type="button" className="btn sm h-6 min-h-0 px-2" disabled={!free} data-bend-row-add {...tipHandlers({ title: "Add row", hint: free ? `A row for ${free.id}: choose another bend in it, then give it a radius, a K-factor or Rip.` : "Every bend has a row." })}
          onClick={() => free && setRows([...rows, { bend: free.id, radius: free.radius }])}>Add row</button>
        <span className="text-xs text-ink-3 truncate">{bends.length} {bends.length === 1 ? "bend" : "bends"} in the model</span>
      </span>
      <details className="text-sm" open={!!tableText.trim() || undefined} data-bend-rows-text>
        <summary className="cursor-pointer select-none text-ink-2" {...tipHandlers({ title: "Rows as text", hint: "One bend a line: its id, then radius=<mm>, k=<0 to 1>, or rip (rip open leaves the corner open). Applied before the rows above." })}>Rows as text</summary>
        <textarea className={cx("input mono w-full mt-1 min-h-[52px] py-1 px-1.5 text-sm", textError && "bad")} value={text ?? tableText} aria-label="Rows as text" data-param="table" spellCheck={false}
          placeholder="fl.b2 radius=2 k=0.4" title={textError || undefined}
          onChange={(ev) => setText(ev.target.value)} onBlur={() => { if (text !== null) studio.setDraft({ params: { table: text } }); setText(null); }} />
        {textError ? <span className="block text-xs text-err" data-field-error="table">{textError}</span> : null}
      </details>
    </span>
  );
}
