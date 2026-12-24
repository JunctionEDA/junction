// pcbdialogs/reliability — Inspect > Reliability Analysis... in the board and the schematic editor: the parts-count
// reliability prediction of parts/reliability.ts (FIT, MTBF, the parts and classes that limit the board) for an
// operating temperature and environment, with the findings review_design gives under rule "reliability".
import { E } from "../state";
import { ENVIRONMENTS, reliability, reliabilityParts, type RelResult } from "../../parts/reliability";
import { box, download, ensureCss, form, h, numField, openDialog, selectField, textField } from "./ui";

const CSS = `
.rel{display:flex;flex-direction:column;gap:8px;min-width:0}
.rel .sum{display:flex;gap:18px;flex-wrap:wrap;font-size:var(--fs-sm)}
.rel .sum b{font-family:var(--mono);font-weight:600}
.rel .list{border:1px solid var(--line);overflow:auto;max-height:260px}
.rel table{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}
.rel th,.rel td{padding:3px 6px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}
.rel td.n{text-align:right;font-family:var(--mono)}
.rel tbody tr[data-ref]{cursor:pointer} .rel tbody tr[data-ref]:hover{background:var(--sel-soft)}
.rel .bar{display:inline-block;height:8px;background:var(--accent,#0969da);vertical-align:middle;margin-right:6px}
.rel .f{margin:2px 0;font-size:var(--fs-sm)} .rel .f.warning{color:var(--warn)} .rel .f.error{color:var(--err,#d1242f)}
.rel .note{color:var(--ink-3);font-size:var(--fs-2xs)}
`;
let cssDone = false;
function css(): void { if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }

export function openReliability(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || (doc as KDoc).fpEditor) { ctx.toast("Reliability Analysis needs a schematic or a board"); return; }
  ensureCss(); css();
  const ambient = numField(40, { key: "rel-ambient", digits: 1 });
  const env = selectField<string>("ground_benign", Object.entries(ENVIRONMENTS).map(([k, v]) => [k, v.label] as [string, string]), { key: "rel-env", onChange: () => run() });
  const years = numField(5, { key: "rel-years", digits: 1 });
  const target = textField("", { key: "rel-target", placeholder: "none" });
  const summary = h("div", { class: "sum" }), classes = h("div", { class: "list" }), parts = h("div", { class: "list" }), findings = h("div");
  let res: RelResult | null = null;

  function run(): void {
    let list; try { list = reliabilityParts(doc); } catch (e) { summary.textContent = e instanceof Error ? e.message : String(e); return; }
    const t = Number(String(target.get()).replace(/[^\d.e+]/gi, ""));
    res = reliability(list, { ambient_c: ambient.get(), environment: env.get(), mission_h: Math.max(0.1, years.get()) * 8760, target_mtbf_h: t > 0 ? t : undefined });
    summary.replaceChildren(
      h("span", null, "Failure rate ", h("b", null, `${res.fit} FIT`)), h("span", null, "MTBF ", h("b", null, `${res.mtbf_h.toLocaleString("en-US")} h`), ` (${res.mtbf_years} years)`),
      h("span", null, `Surviving ${years.get()} years `, h("b", null, `${(res.reliability * 100).toFixed(2)} %`)), h("span", null, `${res.parts} parts`));
    classes.replaceChildren(h("table", null, h("thead", null, h("tr", null, h("th", null, "Class"), h("th", null, "Parts"), h("th", null, "FIT"), h("th", null, "Share"))),
      h("tbody", null, ...res.by_class.map((c) => h("tr", null, h("td", null, c.class), h("td", { class: "n" }, String(c.parts)), h("td", { class: "n" }, c.fit.toFixed(2)), h("td", null, h("span", { class: "bar", style: `width:${Math.round(c.share * 120)}px` }), `${(c.share * 100).toFixed(1)} %`))))));
    const rows = res.rows.slice(0, 200).map((r) => {
      const tr = h("tr", { "data-ref": r.ref }, h("td", null, r.ref), h("td", null, r.class), h("td", { class: "n" }, r.base_fit.toFixed(2)), h("td", { class: "n" }, r.pi_t.toFixed(2)), h("td", { class: "n" }, r.joints.toFixed(2)), h("td", { class: "n" }, r.fit.toFixed(3)), h("td", { class: "n" }, `${(r.share * 100).toFixed(1)} %`), h("td", null, r.source));
      tr.addEventListener("click", () => select(r.ref)); return tr;
    });
    parts.replaceChildren(h("table", null, h("thead", null, h("tr", null, ...["Ref", "Class", "Base FIT", "πT", "Joints", "FIT", "Share", "From"].map((x) => h("th", null, x)))), h("tbody", null, ...rows)));
    findings.replaceChildren(...res.findings.filter((f) => f.rule !== "reliability.mtbf").map((f) => h("p", { class: "f " + f.level }, `${f.level === "error" ? "Error" : f.level === "warning" ? "Warning" : "Note"}: ${f.message}`)));
  }
  function select(ref: string): void {
    const ids: string[] = []; for (const it of doc!.items.values()) if ((it as { ref?: string }).ref === ref) ids.push(it.id);
    if (ids.length) { ctx.setHighlight(new Set(ids)); ctx.requestRender(); }
  }
  function csv(): void {
    if (!res) return;
    const lines = ["ref,class,base_fit,pi_t,pi_e,joints_fit,fit,share,source"].concat(res.rows.map((r) => [r.ref, `"${r.class}"`, r.base_fit, r.pi_t, r.pi_e, r.joints, r.fit, r.share, `"${r.source}"`].join(",")));
    lines.push("", `total_fit,${res.fit}`, `mtbf_h,${res.mtbf_h}`, `ambient_c,${res.ambient_c}`, `environment,"${res.environment}"`);
    download("reliability.csv", lines.join("\n") + "\n", "text/csv");
  }
  for (const f of [ambient.input, years.input, target.input]) f.addEventListener("change", run);

  openDialog({ title: "Reliability Analysis", width: 820, noOk: true, persist: true,
    build(body) {
      body.append(h("div", { class: "rel" },
        h("p", { class: "note" }, doc.type === "sch" ? "Parts-count prediction for the parts on this sheet (open the board for the whole design). Typical commercial failure rates at 40 °C, scaled for temperature and environment; it ranks what limits the board." : "Parts-count prediction for every fitted footprint. Typical commercial failure rates at 40 °C, scaled for temperature and environment; it ranks what limits the board."),
        box("Conditions", form([["Ambient temperature:", ambient.el, "°C"], ["Environment:", env.el], ["Mission time:", years.el, "years"], ["Required MTBF:", target.el, "hours"]])),
        summary, findings, h("div", { class: "note" }, "By class"), classes, h("div", { class: "note" }, "By part (click to select)"), parts,
        h("div", null, h("button", { class: "btn", type: "button", onclick: csv }, "Export as CSV..."))));
      run();
    },
    ok: () => true });
}
