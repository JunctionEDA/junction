// pcbdialogs/main-paths — View > Main Path View... : the connections between the main devices drawn over the board
// as bundles, the small two-pad parts folded away (a connection through a series resistor is one line from device to
// device), or the supply rails and the devices each one feeds; the ratsnest can be hidden while it is open.  The graph
// is the C++ core's (pcbnew/analysis/main_paths.cpp, kind "main_paths"; the desktop's DIALOG_MAIN_PATHS and the MCP's
// main_paths run the same).
import { E } from "../state";
import { centerOn } from "../../dialogs/editor";
import { overlayHooks } from "../overlays";
import { appearanceDispatch } from "../panels/appearance";
import { engineAnalysis, engineHasAnalysis, engineSync, engineUsable } from "../../engine/bridge";
import { checkField, ensureCss, form, h, numField, openDialog, selectField, textField } from "./ui";

type Pt = [number, number];
interface Link { a: string; b: string; a_at: Pt; b_at: Pt; count: number; nets: string[]; mm: number; far?: boolean }
interface Line { from: string; to: string; from_at: Pt; to_at: Pt; net: string; through?: string[] }
interface Rail { net: string; devices: string[]; pads: number }
export interface MainPaths { mode: string; devices: string[]; folded: number; links: Link[]; lines: Line[]; rails?: Rail[]; error?: string }

const CSS = `
.mpv{display:flex;flex-direction:column;gap:8px;min-width:0}
.mpv .cols{display:grid;grid-template-columns:250px minmax(0,1fr);gap:12px}
.mpv .list{border:1px solid var(--line);overflow:auto;max-height:300px;min-height:60px}
.mpv table{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}
.mpv th,.mpv td{padding:3px 6px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
.mpv th{position:sticky;top:0;background:var(--panel)}
.mpv tbody tr{cursor:pointer} .mpv tbody tr:hover,.mpv tbody tr.on{background:var(--sel-soft)}
.mpv .note{color:var(--ink-3);font-size:var(--fs-2xs);margin:2px 0}
.mpv h4{margin:6px 0 2px;font-size:var(--fs-sm)}
.mpv .sum{font-size:var(--fs-sm);line-height:1.5}
@media (max-width:760px){.mpv .cols{grid-template-columns:1fr}}
`;
let cssDone = false;
function css(): void { if (cssDone || typeof document === "undefined") return; cssDone = true; const s = document.createElement("style"); s.textContent = CSS; document.head.append(s); }
const KEY = "kc.mainPaths";
interface Saved { mode: string; minPads: number; maxMm: number; nets: string; show: boolean; pins: boolean; hideRats: boolean }
function load(): Saved { const d: Saved = { mode: "main", minPads: 3, maxMm: 0, nets: "", show: true, pins: false, hideRats: true }; try { const j = JSON.parse(localStorage.getItem(KEY) || "null"); return j && typeof j === "object" ? Object.assign(d, j) : d; } catch { return d; } }
function save(s: Saved): void { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* private window */ } }
const f2 = (v: number): string => String(Math.round(v * 100) / 100);

interface Overlay { res: MainPaths; show: boolean; pins: boolean; selLink: number; selRail: number }
let ov: Overlay | null = null; let hooked = false;

/** The line width of a device pair: thicker with more connections (the desktop's 0.12 + 0.07 per connection). */
export function linkWidth(count: number): number { return Math.min(1.6, 0.12 + 0.07 * count); }

function drawPaths(g: CanvasRenderingContext2D): void {
  const o = ov; if (!o || !o.show) return;
  const power = o.res.mode === "power";
  g.save(); g.lineCap = "round";
  if (o.pins) {
    g.strokeStyle = "rgba(160,170,190,0.7)"; g.lineWidth = 0.06;
    for (const l of o.res.lines) { g.beginPath(); g.moveTo(l.from_at[0], l.from_at[1]); g.lineTo(l.to_at[0], l.to_at[1]); g.stroke(); }
  }
  const rail = o.selRail >= 0 && o.res.rails ? o.res.rails[o.selRail] : null;
  const centres = new Map<string, Pt>();
  o.res.links.forEach((L, i) => {
    const sel = i === o.selLink;
    let c = sel ? "rgba(120,200,255,1)" : L.far ? "rgba(230,70,60,0.85)" : power ? "rgba(240,160,40,0.85)" : "rgba(70,150,245,0.8)";
    if (rail) c = rail.devices.includes(L.a) && rail.devices.includes(L.b) ? "rgba(120,200,255,1)" : "rgba(120,140,170,0.2)";
    g.strokeStyle = c; g.lineWidth = linkWidth(L.count) + (sel ? 0.2 : 0);
    g.beginPath(); g.moveTo(L.a_at[0], L.a_at[1]); g.lineTo(L.b_at[0], L.b_at[1]); g.stroke();
    centres.set(L.a, L.a_at); centres.set(L.b, L.b_at);
  });
  g.strokeStyle = power ? "rgba(240,160,40,0.85)" : "rgba(70,150,245,0.8)"; g.lineWidth = 0.15;
  for (const at of centres.values()) { g.beginPath(); g.arc(at[0], at[1], 0.9, 0, Math.PI * 2); g.stroke(); }
  g.restore();
}

/** Whether the ratsnest is on (the Appearance panel's Ratsnest row). */
function ratsnestOn(): boolean {
  const pt = (window as unknown as { PcbTools?: { state?: { showRatsnest?: boolean } } }).PcbTools;
  return !!(pt && pt.state && pt.state.showRatsnest);
}
/** Turn the ratsnest on or off as the Appearance panel does. */
function setRatsnest(on: boolean): void {
  if (ratsnestOn() !== on) appearanceDispatch({ t: "objVisible", id: "ratsnest", on } as never);
}

export function openMainPaths(ctx: ToolCtx): void {
  const doc = E.kdoc as KDoc | null;
  if (!doc || doc.type !== "pcb" || (doc as KDoc).fpEditor) { ctx.toast("Main Path View needs a board"); return; }
  ensureCss(); css();
  if (!hooked) { hooked = true; overlayHooks.push(drawPaths); }
  const S = load();
  const rr = (): void => { try { ctx.requestRender(); } catch { /* the canvas is not up */ } };
  const ratsBefore = ratsnestOn();
  const mode = selectField<string>(S.mode, [["main", "Main paths (signals between devices)"], ["power", "Power paths (the rails and what they feed)"]], { key: "mp-mode", onChange: () => { void refresh(); } });
  const minPads = numField(S.minPads, { key: "mp-min", digits: 0 });
  const maxMm = numField(S.maxMm, { key: "mp-max", digits: 1 });
  const nets = textField(S.nets, { key: "mp-nets", placeholder: "Net names, comma separated (empty: every net)" });
  const show = checkField(S.show, "Show on the board", { key: "mp-show", onChange: (v) => { S.show = v; save(S); if (ov) ov.show = v; rr(); } });
  const pins = checkField(S.pins, "Also draw each pin-to-pin line", { key: "mp-pins", onChange: (v) => { S.pins = v; save(S); if (ov) ov.pins = v; rr(); } });
  const hideRats = checkField(S.hideRats, "Hide the ratsnest while this is open", { key: "mp-hide", onChange: (v) => { S.hideRats = v; save(S); setRatsnest(v ? false : ratsBefore); rr(); } });
  if (S.hideRats) setRatsnest(false);
  const summary = h("div", { class: "sum", "data-k": "summary" }, "Reading the board…");
  const linksEl = h("div", { class: "list", "data-k": "links" });
  const railsEl = h("div", { class: "list", "data-k": "rails" });

  const table = (heads: string[], rows: string[][], onPick: (i: number) => void, empty: string): HTMLElement => {
    if (!rows.length) return h("p", { class: "note", style: "padding:6px" }, empty);
    const trs = rows.map((cells, i) => {
      const tr = h("tr", null, ...cells.map((c) => h("td", null, c)));
      tr.addEventListener("click", () => { tr.parentElement!.querySelectorAll("tr.on").forEach((x) => x.classList.remove("on")); tr.classList.add("on"); onPick(i); rr(); });
      return tr;
    });
    return h("table", null, h("thead", null, h("tr", null, ...heads.map((x) => h("th", null, x)))), h("tbody", null, ...trs));
  };

  async function refresh(): Promise<void> {
    Object.assign(S, { mode: mode.get(), minPads: Math.max(2, Math.round(minPads.get() || 3)), maxMm: Math.max(0, maxMm.get() || 0), nets: nets.get() }); save(S);
    summary.textContent = "Reading the board…";
    try {
      if (engineUsable() && !engineHasAnalysis("main_paths")) await engineSync();
      if (!engineHasAnalysis("main_paths")) throw new Error("Main Path View runs on the board engine, which is not loaded here yet. Reload the editor with the engine on, or use the desktop app (View > Main Path View).");
      const rq: Record<string, unknown> = { kind: "main_paths", mode: S.mode, min_pads: S.minPads };
      if (S.maxMm > 0) rq.max_mm = S.maxMm;
      const ns = S.nets.split(",").map((s) => s.trim()).filter(Boolean); if (ns.length) rq.nets = ns;
      const r = (await engineAnalysis(rq as { kind: string })) as unknown as MainPaths | null;
      if (!r) throw new Error("The board engine could not read this board.");
      if (r.error) throw new Error(r.error);
      ov = { res: r, show: show.get(), pins: pins.get(), selLink: -1, selRail: -1 };
      const far = r.links.filter((l) => l.far).length;
      linksEl.replaceChildren(table(["Device", "Device", "Connections", "Apart (mm)", "Nets"], r.links.map((l) => [l.a, l.b, String(l.count), f2(l.mm), l.nets.slice(0, 12).join(", ") + (l.nets.length > 12 ? ` (+${l.nets.length - 12})` : "")]),
        (i) => { if (ov) { ov.selLink = i; ov.selRail = -1; } const L = r.links[i]; centerOn((L.a_at[0] + L.b_at[0]) / 2, (L.a_at[1] + L.b_at[1]) / 2); }, "No two main devices are connected."));
      railsEl.replaceChildren(table(["Rail", "Devices", "Pads"], (r.rails || []).map((x) => [x.net, x.devices.slice(0, 20).join(", "), String(x.pads)]),
        (i) => { if (ov) { ov.selRail = i; ov.selLink = -1; } }, r.mode === "power" ? "No supply rail feeds two devices." : "Choose Power paths to list the rails."));
      const parts: (string | HTMLElement)[] = [h("b", null, `${r.devices.length} main device(s)`), `, ${r.folded} small part(s) folded away. `];
      parts.push(r.mode === "power" ? `${(r.rails || []).length} supply rail(s), ${(r.rails || []).filter((x) => x.devices.length > 1).length} of them feed more than one device.` : `${r.links.length} device pair(s) are connected, ${r.lines.length} connection(s) in all.`);
      if (far) parts.push(h("br"), h("span", { style: "color:var(--danger, #c33)" }, `${far} pair(s) stand further apart than ${f2(S.maxMm)} mm.`));
      if (r.mode === "main" && r.links.length) { const L = r.links[0]; parts.push(h("br"), `The busiest pair: ${L.a} and ${L.b}, ${L.count} connections, ${f2(L.mm)} mm apart.`); }
      summary.replaceChildren(...parts);
    } catch (e) { ov = null; summary.replaceChildren(h("div", { style: "color:var(--danger, #c33)" }, e instanceof Error ? e.message : String(e))); }
    rr();
  }

  const close = (): boolean => { ov = null; setRatsnest(ratsBefore); rr(); return true; };
  openDialog({ title: "Main Path View", width: 980, okLabel: "Close", persist: true,
    build(body) {
      const btn = h("button", { type: "button", class: "btn", "data-k": "refresh" }, "Refresh") as HTMLButtonElement;
      btn.addEventListener("click", () => { void refresh(); });
      body.append(h("div", { class: "mpv" },
        h("div", { class: "cols" },
          h("div", null,
            form([["Paths:", mode.el], ["Device: pads at least:", minPads.el], ["Flag apart more than:", maxMm.el, "mm"], ["Only nets:", nets.el]]),
            show.el, pins.el, hideRats.el, h("div", { style: "margin-top:6px" }, btn),
            h("p", { class: "note" }, "Small two-pad parts (resistors, capacitors, inductors, ferrites, diodes) fold away: a connection through a series resistor is drawn from device to device. Each pair of devices is one line, as thick as the connections between them, so the picture shows which devices belong next to each other. Power paths draw each supply rail and the devices it feeds; ground is left out.")),
          h("div", null, summary, h("h4", null, "Device pairs"), linksEl, h("h4", null, "Supply rails (power paths)"), railsEl))));
      void refresh();
    },
    ok: close, cancel: close });
}
