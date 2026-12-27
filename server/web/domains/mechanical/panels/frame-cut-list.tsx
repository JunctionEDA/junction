// The Cut list panel: the frames' members, gussets and end caps grouped by profile, length, end cuts and tag
// (services/frame-cut-list.ts, kernel/ops/cutlist.ts CutRow): for each row how many, the profile and tag, the
// length, how each end is cut, the mass of one and of all, and the total length; under it the totals, and the
// stock to buy: the members' total length by profile and tag.  CSV downloads every column with a line of totals.
//
// The table is wider than the pane, so it scrolls sideways; the first columns (item, quantity, profile) stay.
import { useEffect, useState } from "react";
import { cx } from "../../../shared/util";
import { definePanel } from "../core/tool";
import { mm, deg } from "../inspect/measure-format";
import { download } from "../tools/_dialog";
import { useStudio } from "../ui/hooks";
import { usePanelOpen } from "../ui/panels";
import type { PartStudio } from "../ui/studio";
import { tipHandlers } from "../ui/Tip";
import { EmptyLine, PropGroup } from "./_grid";
import type { CutRow, CutTotals } from "../kernel/ops/cutlist";

interface Stock { description: string; tag: string; qty: number; length: number; mass: number }
interface Table { feature: string; name: string; rows: CutRow[]; totals?: CutTotals; stock?: Stock[]; csv?: string }
const kg = (v: number): string => (v ? `${v >= 10 ? v.toFixed(1) : v.toFixed(2)} kg` : "");
const END: { [e: string]: string } = { square: "Square", mitre: "Mitre", cope: "Cope", trim: "Trim" };
/** An end in words: "Mitre 45°", "Cope", "Square". */
const endOf = (e: string, a: number): string => (e === "cope" || e === "square" || (!a && e !== "mitre") ? END[e] || e : `${END[e] || e} ${deg(a)}`);
const FRAME_TYPES = ["frame", "frame-gusset", "frame-end-cap", "frame-cut-list"];
export const hasFrames = (studio: PartStudio): boolean => studio.getState().features.some((f) => FRAME_TYPES.includes(f.featureType));

const TH = "px-1 h-[20px] font-semibold text-left whitespace-nowrap border-b border-r border-line-soft bg-bench";
const TD = "px-1 h-[21px] whitespace-nowrap border-b border-r border-line-soft";
const R = "text-right mono";
// the first three columns stay while the rest scroll
const STICK = "sticky z-[1] bg-panel";

function CutTable({ t }: { t: Table }) {
  return (
    <div className="overflow-x-auto border border-line rounded-sm bg-panel">
      <table className="w-full border-collapse text-sm" aria-label="Cut list" data-cut-table>
        <thead><tr className="text-ink">
          <th className={cx(TH, STICK, "bg-bench left-0 w-[24px]")}>#</th><th className={cx(TH, STICK, "bg-bench left-[24px] w-[34px] text-right")}>Qty</th><th className={cx(TH, STICK, "bg-bench left-[58px]")}>Description</th>
          <th className={TH}>Tag</th><th className={cx(TH, "text-right")}>Length</th><th className={TH}>End 1</th><th className={TH}>End 2</th>
          <th className={cx(TH, "text-right")}>Mass each</th><th className={cx(TH, "text-right")}>Total length</th><th className={cx(TH, "text-right border-r-0")}>Total mass</th>
        </tr></thead>
        <tbody>
          {t.rows.map((r) => (
            <tr key={r.item} data-cut-row={r.item} title={r.bodies.join(", ")} className="hover:bg-sel-soft" data-kind={r.kind}>
              <td className={cx(TD, STICK, "left-0 mono text-ink-2")}>{r.item}</td><td className={cx(TD, STICK, R, "left-[24px]")} data-qty>{r.qty}</td>
              <td className={cx(TD, STICK, "left-[58px] max-w-[9rem] truncate")} title={r.description}>{r.description}{r.kind !== "member" ? <span className="text-ink-3"> · {r.kind}</span> : null}</td>
              <td className={cx(TD, "text-ink-2")} data-tag>{r.tag}</td>
              <td className={cx(TD, R)} data-length>{mm(r.length)}</td>
              <td className={TD} data-end1>{endOf(r.end1, r.angle1)}</td><td className={TD} data-end2>{endOf(r.end2, r.angle2)}</td>
              <td className={cx(TD, R)} data-mass-each>{kg(r.mass)}</td><td className={cx(TD, R)} data-total-length>{mm(r.totalLength)}</td>
              <td className={cx(TD, R, "border-r-0")} data-mass>{kg(r.totalMass)}</td>
            </tr>
          ))}
        </tbody>
        {t.totals && t.totals.members ? (
          <tfoot><tr className="font-semibold" data-cut-totals>
            <td className={cx(TD, STICK, "left-0 bg-bench")} /><td className={cx(TD, STICK, R, "left-[24px] bg-bench")}>{t.totals.parts}</td>
            <td className={cx(TD, STICK, "left-[58px] bg-bench")}>Total</td>
            <td className={cx(TD, "bg-bench text-ink-2 font-normal")} colSpan={5}>{t.totals.members} {t.totals.members === 1 ? "member" : "members"}</td>
            <td className={cx(TD, R, "bg-bench")}>{mm(t.totals.length)}</td><td className={cx(TD, R, "bg-bench border-r-0")}>{kg(t.totals.mass)}</td>
          </tr></tfoot>
        ) : null}
      </table>
    </div>
  );
}

function StockTable({ t }: { t: Table }) {
  if (!t.stock || !t.stock.length) return null;
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-ink-2" {...tipHandlers({ title: "Stock", hint: "What to buy: the members' total length by profile and tag (gussets and end caps are cut from plate)." })}>Stock</span>
      <div className="overflow-x-auto border border-line rounded-sm bg-panel">
        <table className="w-full border-collapse text-sm" aria-label="Stock" data-cut-stock>
          <thead><tr className="text-ink"><th className={TH}>Profile</th><th className={TH}>Tag</th><th className={cx(TH, "text-right")}>Pieces</th><th className={cx(TH, "text-right")}>Length</th><th className={cx(TH, "text-right border-r-0")}>Mass</th></tr></thead>
          <tbody>
            {t.stock.map((s) => (
              <tr key={s.description + "|" + s.tag} data-stock={s.description} className="hover:bg-sel-soft">
                <td className={cx(TD, "max-w-[10rem] truncate")} title={s.description}>{s.description}</td><td className={cx(TD, "text-ink-2")}>{s.tag}</td>
                <td className={cx(TD, R)}>{s.qty}</td><td className={cx(TD, R)} data-stock-length>{mm(s.length)}</td><td className={cx(TD, R, "border-r-0")}>{kg(s.mass)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function CutList({ studio }: { studio: PartStudio }) {
  const bodies = useStudio(studio, (s) => s.bodies);
  const units = useStudio(studio, (s) => s.units);
  const open = usePanelOpen(studio, "frame-cut-list");
  const [tables, setTables] = useState<Table[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    let live = true;
    studio.kernel.call("frame-cut-list", { csv: true, totals: true }).then((r) => { if (live) { setTables((r as unknown as { tables: Table[] }).tables); setError(""); } })
      .catch((e: unknown) => { if (live) setError(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, [studio, bodies, open, units]);
  if (error) return <p className="note m-0 p-2 text-xs">{error}</p>;
  if (!tables) return <p className="note m-0 p-2 text-xs">Listing…</p>;
  if (!tables.length) return <p className="note m-0 p-2 text-xs">No frame members yet. Make one with Frame.</p>;
  return (
    <div className="flex flex-col text-sm" data-cut-lists={tables.length}>
      {tables.map((t) => (
        <PropGroup key={t.feature || "all"} id={`cut-list-${t.feature || "all"}`} title={t.name} attrs={{ "data-cut-list": t.feature || "all" }}
          right={<button type="button" className="btn sm h-[18px] min-h-0 px-1.5 text-xs" data-cut-csv
            {...tipHandlers({ title: "Download CSV", hint: "Every column of the cut list (lengths in mm), with a last line of totals." })}
            onClick={() => t.csv && download(t.csv, `${t.name.replace(/[^\w.-]+/g, "_")}.csv`, "text/csv")}>CSV</button>}>
          <div className="flex flex-col gap-1.5 p-1.5">
            <CutTable t={t} />
            <StockTable t={t} />
          </div>
        </PropGroup>
      ))}
    </div>
  );
}

export default definePanel({
  id: "frame-cut-list", title: "Cut list", side: "right", order: 41,
  open: false,
  visible: hasFrames,
  render: (studio) => <CutList studio={studio} />,
});
