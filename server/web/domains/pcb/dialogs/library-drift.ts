// dialogs/library-drift.ts — Inspect > Library Drift Report (Junction): every symbol (schematic) or footprint (board)
// of the design against its library in one list (library-drift-logic.ts), with the update dialogs one click away.
import { E, appState } from "./editor";
import { obj, projectDocs, projectJson, readDoc } from "./project";
import { sheetList } from "./sch-hierarchy";
import { parityOf } from "./schematic-setup-logic";
import { lookupLibraryItems } from "../library/lib-lookup";
import { download, h, openDialog } from "../editor/pcbdialogs/ui";
import { toast } from "../editor/util";
import { driftFootprintsOf, driftReportText, driftStatusText, driftSummary, driftSymbolsOf, footprintDrift, symbolDrift, type DriftRow } from "./library-drift-logic";

const isList = Array.isArray;
const str = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
const kid = (n: SNode | null | undefined, k: string): SNode | null => { if (!n) return null; for (let i = 1; i < n.length; i++) { const c = n[i]; if (isList(c) && c[0] === k) return c as SNode; } return null; };

async function driftRows(sch: boolean): Promise<DriftRow[]> {
  const docs = projectDocs() as unknown as { docId: string; path: string }[];
  if (sch) {
    const all: KDoc[] = [E.kdoc as KDoc]; const seen = new Set<string>([String(appState.docId || "")]);
    let sheets: Awaited<ReturnType<typeof sheetList>> = []; try { sheets = await sheetList(); } catch { sheets = []; }
    for (const s of sheets) { if (seen.has(s.docId)) continue; seen.add(s.docId); try { all.push(await readDoc(s.docId, "kicad_sch")); } catch { toast(`Could not read '${s.path}'.`); } }
    const syms = driftSymbolsOf(all);
    const look = await lookupLibraryItems({ symbols: syms.map((s) => str((kid(s.node, "lib_id") || [])[1])).filter(Boolean), footprints: [] }, docs);
    return symbolDrift(syms, look.symbols, parityOf(obj(projectJson().schematic)));
  }
  const fps = driftFootprintsOf(E.kdoc as KDoc);
  const look = await lookupLibraryItems({ symbols: [], footprints: fps.map((f) => str(f.node[1])).filter((id) => id.includes(":")) }, docs);
  const diff = (window as unknown as { PcbTools: { footprintDiffLines(a: SNode, b: SNode, drc?: boolean): string[] } }).PcbTools.footprintDiffLines;
  return footprintDrift(fps, look.footprints, (a, b) => diff(a, b, true));
}

/** Inspect > Library Drift Report... */
export async function openLibraryDrift(run: (action: string) => void): Promise<void> {
  if (!E.kdoc) return;
  const sch = E.DOC_TYPE === "kicad_sch", what = sch ? "symbol" : "footprint";
  let rows: DriftRow[] = [], all = false;
  const list = h("div", { class: "pd-report", "data-k": "driftList", style: "height:340px;min-height:0;margin-top:6px" }, h("div", { style: "padding:8px" }, "Reading the libraries..."));
  const summary = h("div", { "data-k": "driftSummary", style: "color:var(--ink-2)" });
  const draw = (): void => {
    const s = driftSummary(rows), shown = rows.filter((r) => all || r.status !== "same");
    summary.textContent = `${rows.length} ${what}${rows.length === 1 ? "" : "s"} checked: ${s.differs} differ from their library, ${s.not_in_library} not in their library, ${s.library_missing} with a missing library, ${s.same} match.`;
    if (!shown.length) { list.replaceChildren(h("div", { style: "padding:8px" }, rows.length ? `Every ${what} matches its library.` : `No library ${what}s in this design.`)); return; }
    list.replaceChildren(...shown.map((r) => h("div", { class: "it", style: "display:block;padding:4px 8px;border-bottom:1px solid var(--line)" },
      h("div", null, h("b", null, r.id), " ", h("span", { style: `color:${r.status === "same" ? "var(--ink-2)" : r.status === "differs" ? "var(--warn, #c80)" : "var(--err, #d33)"}` }, driftStatusText(r.status))),
      h("div", { style: "color:var(--ink-2)" }, r.refs.join(", ")),
      ...r.lines.map((l) => h("div", { style: "padding-left:12px" }, l)))));
  };
  openDialog({ title: "Library Drift Report", width: 680, noOk: true, noEnter: true,
    extra: [
      { label: sch ? "Update Symbols from Library..." : "Update Footprints from Library...", fn: () => run(sch ? "updateSymbols" : "updateFootprints") },
      { label: "Save...", fn: () => download(`library-drift-${sch ? "symbols" : "footprints"}.txt`, driftReportText(rows, `Library drift report (${sch ? "schematic symbols" : "board footprints"})`)) },
    ],
    build(body) {
      const toggle = h("input", { type: "checkbox", "data-k": "driftShowAll", onchange: () => { all = toggle.checked; draw(); } }) as HTMLInputElement;
      body.append(summary, list, h("label", { style: "display:flex;gap:6px;align-items:center;margin-top:6px" }, toggle, `Also list ${what}s that match their library`));
    } });
  try { rows = await driftRows(sch); draw(); }
  catch (e) { list.replaceChildren(h("div", { style: "padding:8px" }, `The libraries could not be read (${String((e as Error).message || e).slice(0, 120)}).`)); }
}
