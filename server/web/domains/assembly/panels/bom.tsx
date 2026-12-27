// bom.tsx — the assembly's Bill of materials window: the mechanical parts with their quantities and, under each
// board, its electronic parts, in one table (services/bom.ts), with a CSV export.
import { useEffect, useState } from "react";
import { cx } from "../../../shared/util";
import { bomCsv, partCount, type BomRow } from "../services/bom";
import { readBom } from "../services/bom-sources";
import { flattenedBom } from "../services/partslist";
import { partSourcesOf, ready } from "../services/interference-view";
import type { AssemblyEditor } from "../ui/assembly";

const stem = (p: string) => (p.split("/").pop() || p).replace(/\.[^.]+$/, "");

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Bom({ a }: { a: AssemblyEditor }) {
  const [state, setState] = useState<"reading" | "done" | "error">("reading");
  const [rows, setRows] = useState<BomRow[]>([]);
  const [error, setError] = useState("");
  // structured: parts under their sub-assembly; flattened: every part once, quantities added up
  const [flat, setFlat] = useState(false);
  const [picked, setPicked] = useState("");
  const [src] = useState(() => partSourcesOf(a));
  const read = async () => {
    setState("reading"); setError("");
    try { await ready(a); setRows(await readBom(a.getState().instances, a.host.docs, src.sources)); setState("done"); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); setState("error"); }
  };
  useEffect(() => { void read(); return () => src.release(); }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  const all = rows;
  const parts = partCount(all);
  const shown = flat ? flattenedBom(all) : all;
  const electronic = rows.filter((r) => r.kind === "component").reduce((n, r) => n + r.quantity, 0);
  return (
    <div className="asm-bom flex flex-col min-h-0 h-full text-sm" data-state={state}>
      <header className="flex flex-none items-center gap-1 h-7 px-2 border-b border-line text-ink">
        <span className="flex-1 text-xs text-ink-2">{state === "done" ? `${parts} parts${electronic ? `, ${electronic} electronic parts` : ""}` : ""}</span>
        <button type="button" className={cx("btn sm ghost h-5 px-1.5", !flat && "text-ink")} aria-pressed={!flat} data-bom-view="structured" title="Parts under the sub-assembly they are in" onClick={() => setFlat(false)}>Structured</button>
        <button type="button" className={cx("btn sm ghost h-5 px-1.5", flat && "text-ink")} aria-pressed={flat} data-bom-view="flattened" title="Every part once, its quantities added up" onClick={() => setFlat(true)}>Flattened</button>
        <button type="button" className="btn sm h-5 px-1.5" disabled={state !== "done"} onClick={() => download(`${stem(a.host.doc.path)} BOM.csv`, bomCsv(shown))}>Export CSV</button>
        <button type="button" className="btn sm ghost h-5 px-1" onClick={() => void read()} disabled={state === "reading"}>Refresh</button>
      </header>
      <div className="overflow-auto">
        {state === "reading" ? <p className="note m-0 p-2 text-xs">Reading the parts and boards…</p> : null}
        {error ? <p className="m-0 p-2 text-xs text-err">{error}</p> : null}
        {state === "done" && !rows.length ? <p className="note m-0 p-2 text-xs">Nothing is placed in this assembly yet.</p> : null}
        {rows.length ? (
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="text-left text-ink-2 border-b border-line">
                {["Item", "Name", "Description", "Qty", "References", "Footprint", "Part number", "Rev", "Material"].map((h) => <th key={h} className={cx("px-2 py-1 font-semibold", h === "Qty" && "text-right")}>{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.item} data-kind={r.kind} data-picked={picked === r.item || undefined} title="Click to select its instances in the model" onClick={() => { setPicked(r.item); a.select(r.instances); }}
                  className={cx("border-b border-line last:border-b-0 cursor-pointer hover:bg-fill", picked === r.item && "bg-fill", r.kind === "component" ? "text-ink-2" : "text-ink")}>
                  <td className="px-2 py-0.5 mono">{r.item}</td>
                  <td className={cx("px-2 py-0.5", r.item.includes(".") && "pl-5")}>{r.link ? <a href={r.link} target="_blank" rel="noopener noreferrer" className="underline decoration-line hover:decoration-current" title="Open the supplier's page" data-supplier-link>{r.name}</a> : r.name}</td>
                  <td className="px-2 py-0.5">{r.description}{r.note ? <span className="text-ink-3"> — {r.note}</span> : null}</td>
                  <td className="px-2 py-0.5 text-right mono">{r.quantity}</td>
                  <td className="px-2 py-0.5 mono">{r.refs || ""}</td>
                  <td className="px-2 py-0.5 mono">{r.footprint ? r.footprint.split(":").pop() : ""}</td>
                  <td className="px-2 py-0.5 mono">{r.mpn || r.vendorPart || r.partNumber || ""}</td>
                  <td className="px-2 py-0.5 mono" title={r.state || undefined}>{r.revision || ""}</td>
                  <td className="px-2 py-0.5">{r.material || ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </div>
    </div>
  );
}

export function openBom(a: AssemblyEditor): void {
  // a wide table: docked under the viewport (ui/AssemblyView.tsx)
  a.showPanel({ id: "bom", title: "Bill of materials", side: "bottom", render: (x) => <Bom key={x.host.doc.docId} a={x} /> });
}
