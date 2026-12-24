// pcbdialogs/gerber-import.ts — ours (forum request "import Gerber files into an editable board"): File > Import >
// Gerber Files...  The Gerber and drill files (and an IPC-D-356 netlist, when there is one) go to the server, whose
// kicad-cli `gerber convert pcb` (gerbview/gerber_to_board.cpp, the desktop's own GerbView exporter) finds each
// file's layer, rebuilds tracks, arcs, copper shapes and vias and, with the netlist, gives the copper its nets.
// The board becomes a new board of the project (never over one that is there) and opens.  The table lets each file
// keep the layer it was given ("Automatic") or take another; "Check Layers" asks for the report without storing.
import { E } from "../state";
import { state } from "../appstore";
import { allDocs, openDoc, refreshDocs } from "../doc";
import { ensureCss, form, h, messageBox, openDialog, selectField, textField } from "./ui";
import { toast } from "../util";
import { GERBER_LAYER_CHOICES, isIpcNetlist, reportSummary, type GerberReport } from "./gerber-import-logic";

export { GERBER_LAYER_CHOICES, isIpcNetlist, reportSummary };

function pickFiles(): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input"); input.type = "file"; input.multiple = true; input.style.display = "none";
    let settled = false;
    const done = (v: File[]): void => { if (settled) return; settled = true; input.remove(); resolve(v); };
    input.addEventListener("change", () => done(input.files ? Array.from(input.files) : []));
    input.addEventListener("cancel", () => done([]));
    document.body.append(input); input.click();
  });
}

async function b64(f: File): Promise<string> {
  const bytes = new Uint8Array(await f.arrayBuffer()); let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export async function importGerbers(ctx: ToolCtx): Promise<void> {
  if (E.viewOnly) { ctx.toast("View-only access"); return; }
  const pid = state.project?.projectId;
  if (!pid) { messageBox("Import Gerber Files", "Gerber files are turned into a board of an online project: open one first."); return; }
  const picked = await pickFiles(); if (!picked.length) return;
  const heads = await Promise.all(picked.map(async (f) => (await f.slice(0, 2048).text()).toString()));
  const netIdx = picked.findIndex((f, i) => isIpcNetlist(f.name, heads[i]));
  const netlist = netIdx >= 0 ? picked[netIdx] : null;
  const files = picked.filter((_, i) => i !== netIdx);
  if (!files.length) { messageBox("Import Gerber Files", "Choose the Gerber and drill files, not only the netlist."); return; }
  ensureCss();
  const layerOf = files.map((f) => selectField<string>("", GERBER_LAYER_CHOICES, { key: "gi-" + f.name }));
  const auto = files.map(() => h("span", { style: "opacity:.7" }, ""));
  const name = textField(files[0].name.replace(/[-_.](f_cu|top|copper_top|gtl).*$/i, "").replace(/\.[^.]*$/, "") || "gerber-import", { key: "gi-name" });
  const summary = h("p", { style: "min-height:1.4em" }, netlist ? `Netlist: ${netlist.name}` : "No IPC-D-356 netlist: the copper comes in with no nets (add the .ipc file to give it nets).");
  const body = async (dry: boolean): Promise<Record<string, unknown>> => {
    const layers: Record<string, string> = {}; files.forEach((f, i) => { const v = layerOf[i].get(); if (v) layers[f.name] = v; });
    return { files: await Promise.all(files.map(async (f) => ({ name: f.name, data: await b64(f) }))), netlist: netlist ? { name: netlist.name, data: await b64(netlist) } : undefined,
      layers, name: name.get(), dry_run: dry };
  };
  const send = async (dry: boolean): Promise<GerberReport | null> => {
    summary.textContent = dry ? "Checking..." : "Making the board...";
    let r: Response;
    try { r = await fetch(`/api/projects/${pid}/import/gerbers`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(await body(dry)) }); }
    catch { summary.textContent = "The server could not be reached."; return null; }
    const text = await r.text(); let j: GerberReport = {};
    try { j = JSON.parse(text) as GerberReport; } catch { j = { error: text }; }
    if (!r.ok) { summary.textContent = r.status === 403 ? "Only an editor of the project can add a board to it." : ((j as { message?: string }).message || j.error || text || `The server answered ${r.status}.`); return null; }
    for (const f of j.files || []) { const i = files.findIndex((x) => x.name === f.file || x.name.replace(/[^\w.+-]/g, "_") === f.file); if (i >= 0) auto[i].textContent = f.layer ? `→ ${f.layer}` : `left out${f.message ? ": " + f.message : ""}`; }
    summary.textContent = reportSummary(j);
    return j;
  };
  openDialog({ title: "Import Gerber Files", width: 640, okLabel: "Import", persist: true,
    extra: [{ label: "Check Layers", fn: () => { void send(true); } }],
    build(el) {
      const rows = files.map((f, i) => h("tr", null, h("td", { style: "padding:2px 8px 2px 0;white-space:nowrap" }, f.name), h("td", null, layerOf[i].el), h("td", { style: "padding-left:8px" }, auto[i])));
      el.append(h("div", null,
        form([["Board name:", name.el]]),
        h("table", { style: "margin:8px 0;border-collapse:collapse" }, h("thead", null, h("tr", null, h("th", { style: "text-align:left" }, "File"), h("th", { style: "text-align:left" }, "Layer"), h("th"))), h("tbody", null, ...rows)),
        summary,
        h("p", { style: "opacity:.75;font-size:12px" }, "Automatic reads each file's X2 attributes, then KiCad's and Protel's file names (-F_Cu.gbr, .GTL, .GBL, .G2 ...). Tracks, arcs, vias and copper shapes come in editable; flashed pads come in as copper shapes, as there are no footprints in Gerber files.")));
    },
    ok: () => {
      void (async () => {
        const j = await send(false); if (!j || !j.docId) { messageBox("Import Gerber Files", summary.textContent || "The files could not be turned into a board."); return; }
        toast(`Board ${j.path} made from the Gerber files: ${reportSummary(j)}`, 8000);
        await refreshDocs();
        const d = allDocs().find((x) => x.docId === j.docId); if (d) await openDoc(d);
      })();
      return true;
    } });
}
