// pcbdialogs/design-inputs — the numbers the Thermal Map, 3D Thermal, Power Integrity and DDR Timing dialogs need,
// worked out from the design instead of typed in.  The work is the shared C++ core's (pcbnew/analysis/design_inputs.cpp,
// kind "design_inputs" on the board engine, the same code the desktop's dialogs and the MCP tools run): each part's
// power and current per rail, each rail's voltage, source and loads, and the DDR family, rate, controller and memory
// chips.  The parts' datasheets are read for their power facts (common/datasheet/datasheet_power.cpp, op "power" on
// the schematic engine): supply and quiescent current, thermal resistances, Tj max, efficiency, DRAM IDD.  A datasheet
// is fetched once (the server fetches the PDF) and its facts are kept by address in this browser.
import { engineAnalysis, engineDatasheet, engineHasAnalysis, engineStats, engineSync, engineUsable } from "../../engine/bridge";
import { DatasheetFetchError, fetchDatasheetPdf, SIGNED_OUT_DATASHEETS } from "../datasheet";
import { grid, h, type GridApi } from "./ui";

export interface DiPart {
  ref: string; value: string; kind: string; watts: number;
  /** where the power came from: "datasheet", "field", "regulator", "estimate", "led", "termination", "series", "resistor" ... */
  from: string; why: string; rails: Record<string, number>; at: [number, number];
  page?: number; tj_max_c?: number; theta_jb?: number; theta_ja?: number;
}
export interface DiRail { net: string; volts: number; volts_from: string; source: string[]; source_ref: string; source_kind: string; current_a: number; loads: Record<string, number> }
export interface DiSheet { url: string; mpn: string; footprint: string; pins: number; refs: string[] }
export interface DiDdr { family: string; rate_mts: number; rate_from: string; controller: string; memories: string[] }
export interface DesignInputs {
  parts: DiPart[]; rails: DiRail[]; powers: Record<string, number>; limits: Record<string, number>; theta_jb: Record<string, number>;
  datasheets: DiSheet[]; notes: string[]; counts: { from_datasheet: number; estimated: number; facts: number };
  ddr?: DiDdr;
  /** with `for`: the request that analysis runs with, the values worked out here filled in (and listed in auto_filled) */
  filled?: Record<string, unknown>;
  /** how the datasheets fared: read, or why not */
  sheets: { refs: string[]; url: string; ok: boolean; error?: string }[];
}

type Facts = Record<string, unknown>;
const KEEP = "junction.dsPower.v1:";
const facts = new Map<string, Facts | { error: string }>();
const running = new Map<string, Promise<Facts | { error: string }>>();

/** Whether the engine here works the inputs out (an engine built before it answers without the kind). */
export function designInputsUsable(): boolean { return engineHasAnalysis("design_inputs"); }

function kept(key: string): Facts | null {
  try { const s = localStorage.getItem(KEEP + key); return s ? JSON.parse(s) as Facts : null; } catch { return null; }
}

/** One datasheet's power facts: from this browser's store, else fetched (https first) and read on the schematic engine. */
function readSheet(s: DiSheet): Promise<Facts | { error: string }> {
  const key = `${s.url}|${s.mpn}|${s.footprint}`;
  const have = facts.get(key) || kept(key); if (have) { facts.set(key, have); return Promise.resolve(have); }
  const busy = running.get(key); if (busy) return busy;
  const job = (async (): Promise<Facts | { error: string }> => {
    const urls = /^http:\/\//i.test(s.url) ? [s.url.replace(/^http:/i, "https:"), s.url] : [s.url];
    let error = ""; let passing = false;
    for (const u of urls) {
      try {
        const pdf = await fetchDatasheetPdf(u);
        const a = await engineDatasheet({ op: "power", mpn: s.mpn, footprint: s.footprint, pins: s.pins }, pdf);
        if (!a) return { error: "the datasheet reader is not available here" };
        if (typeof a.error === "string") { error = a.error; continue; }
        facts.set(key, a); try { localStorage.setItem(KEEP + key, JSON.stringify(a)); } catch { /* the store is full */ }
        return a;
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        // Signed out / busy: say so, but keep no answer, so the next run (after signing in) reads it again.
        if (e instanceof DatasheetFetchError && e.passing) { passing = true; if (e.status === 401) break; }
      }
    }
    const out = { error: error || "could not be read" }; if (!passing) facts.set(key, out); return out;
  })();
  running.set(key, job); void job.finally(() => running.delete(key));
  return job;
}

function factsFor(sheets: DiSheet[]): { byRef: Record<string, Facts>; status: DesignInputs["sheets"]; missing: DiSheet[] } {
  const byRef: Record<string, Facts> = {}; const status: DesignInputs["sheets"] = []; const missing: DiSheet[] = [];
  for (const s of sheets) {
    const key = `${s.url}|${s.mpn}|${s.footprint}`;
    const f = facts.get(key) || kept(key);
    if (!f) { missing.push(s); continue; }
    facts.set(key, f);
    if ("error" in f && typeof f.error === "string") { status.push({ refs: s.refs, url: s.url, ok: false, error: f.error }); continue; }
    for (const r of s.refs) byRef[r] = f as Facts;
    status.push({ refs: s.refs, url: s.url, ok: true });
  }
  return { byRef, status, missing };
}

/**
 * The design's inputs; `request.for` names the analysis whose request comes back filled in.  `progress` is called with
 * the first answer (from what the board says and the datasheets read before) while the other datasheets are read,
 * then the final answer is returned.  Null when the engine cannot work them out here.
 */
export async function designInputs(request: Record<string, unknown> = {}, progress?: (d: DesignInputs, reading: number) => void, o: { datasheets?: boolean } = {}): Promise<DesignInputs | null> {
  // the engine may still be loading with the editor when a dialog opens: wait for it
  // (a big board takes a while to load into it), up to four minutes
  for (let t = 0; t < 480 && engineUsable() && !designInputsUsable() && engineStats().phase !== "live"; t++) {
    if (t === 0) void engineSync().catch(() => false);
    await new Promise((r) => setTimeout(r, 500));
  }
  if (engineUsable() && !designInputsUsable()) { try { await engineSync(); } catch { /* answered below */ } }
  if (!designInputsUsable()) return null;
  const ask = async (byRef: Record<string, Facts>, status: DesignInputs["sheets"]): Promise<DesignInputs | null> => {
    const a = await engineAnalysis({ kind: "design_inputs", ...request, facts: byRef });
    if (!a || typeof a.error === "string") return null;
    return { ...(a as unknown as DesignInputs), sheets: status };
  };
  // the datasheets the board names are only known from a first answer
  let d = await ask({}, []); if (!d) return null;
  let f = factsFor(d.datasheets);
  if (Object.keys(f.byRef).length) { const again = await ask(f.byRef, f.status); if (again) d = again; }
  if (o.datasheets === false || !f.missing.length) return { ...d, sheets: [...f.status, ...f.missing.map((s) => ({ refs: s.refs, url: s.url, ok: false, error: "not read" }))] };
  if (progress) progress(d, f.missing.length);
  // two at a time: the server fetches each PDF
  const queue = f.missing.slice();
  const failed = new Map<DiSheet, string>();
  await Promise.all([0, 1].map(async () => { for (let s = queue.shift(); s; s = queue.shift()) { const r = await readSheet(s); if ("error" in r && typeof r.error === "string") failed.set(s, r.error); } }));
  f = factsFor(d.datasheets);
  // failures not kept (signed out, busy) still show for this run
  const status = [...f.status, ...f.missing.map((s) => ({ refs: s.refs, url: s.url, ok: false, error: failed.get(s) || "not read" }))];
  return (await ask(f.byRef, status)) || { ...d, sheets: status };
}

/** "U2 datasheet p. 45" style text for a part's source, short enough for a grid cell. */
export function sourceText(p: DiPart): string {
  const what: Record<string, string> = { datasheet: "Datasheet", field: "Power field", regulator: "Regulator loss", estimate: "Estimate", led: "LED current", termination: "DDR termination", series: "Series loss", resistor: "Resistor I²R", given: "Given" };
  return (what[p.from] || p.from) + (p.page ? `, p. ${p.page}` : "");
}

/** The datasheets' state as one line for a dialog. */
export function sheetsLine(d: DesignInputs, reading = 0): string {
  if (reading) return `Reading ${reading} datasheet${reading === 1 ? "" : "s"} for the parts' power…`;
  const ok = d.sheets.filter((s) => s.ok).length; const bad = d.sheets.filter((s) => !s.ok);
  if (!d.sheets.length) return "No datasheet links on the parts: their power is estimated from what they are.";
  const out = bad.filter((s) => s.error === SIGNED_OUT_DATASHEETS); const other = bad.filter((s) => s.error !== SIGNED_OUT_DATASHEETS);
  return `${ok} of ${d.sheets.length} datasheets read` + (other.length ? `; not read: ${other.map((s) => `${s.refs.join(", ")} (${s.error})`).join("; ")}` : "")
    + (out.length ? `; ${out.map((s) => s.refs.join(", ")).join(", ")} not read because this page is signed out. Sign in and run it again to read them` : "") + ".";
}

// ---------------------------------------------------------------- the heat sources panel (Thermal Map, 3D Thermal)
/** the values the person typed over the worked-out ones, by part / rail: kept while the editor is open */
const typed = new Map<string, number>();

export interface HeatOptions {
  powers?: Record<string, number>; limits?: Record<string, number>; theta_jb?: Record<string, number>;
  rails?: Record<string, { current?: number; loads?: Record<string, number>; source?: string[]; volts?: number }>;
}
export interface HeatPanel {
  /** the heat sources grid with the selected part's explanation and the datasheets' state */
  parts: HTMLElement;
  /** the rail currents grid */
  rails: HTMLElement;
  /** the request's powers, limits, theta_jb and rails as the grids hold them (empty before the design is read) */
  options(): HeatOptions;
  inputs(): DesignInputs | null;
  /** where a part's power came from, for a result grid ("" when unknown) */
  from(ref: string): string;
}

/** Reads the design (and its datasheets) and shows the parts' power and the rails' current, each cell open to be typed over. */
export function heatPanel(focus: (at: [number, number]) => void): HeatPanel {
  let inputs: DesignInputs | null = null;
  const autoVal = new Map<string, number>();
  const edited = (): void => {
    for (const r of heatGrid.rows()) for (const k of ["mw", "limit"]) { const key = `p|${r.ref}|${k}`; const v = r[k] as number; if (autoVal.has(key) && v !== autoVal.get(key) && !(isNaN(v) && isNaN(autoVal.get(key)!))) typed.set(key, v); }
    for (const r of railGrid.rows()) { const key = `r|${r.net}|a`; const v = r.a as number; if (autoVal.has(key) && v !== autoVal.get(key)) typed.set(key, v); }
  };
  const why = h("div", { class: "pd-note", "data-k": "heat-why", style: "min-height:2.8em" }, "Select a part to see how its power was found.");
  const heatGrid: GridApi = grid([
    { label: "Part", key: "ref", type: "ro", width: "52px" }, { label: "Power (mW)", key: "mw", type: "num", width: "72px" }, { label: "Limit (°C)", key: "limit", type: "num", width: "64px" },
    { label: "From", key: "from", type: "ro" },
  ], [], { height: "230px", key: "heat-parts", onChange: edited, onSelect: (i) => {
    const row = heatGrid.rows()[i]; const p = inputs && row && inputs.parts.find((x) => x.ref === row.ref);
    if (p) { why.textContent = `${p.ref} ${p.value}: ${p.why}`; focus(p.at); }
  } });
  const railGrid: GridApi = grid([
    { label: "Rail", key: "net", type: "ro" }, { label: "Volts", key: "v", type: "ro", width: "44px" }, { label: "Current (A)", key: "a", type: "num", width: "72px" }, { label: "From", key: "src", type: "ro" },
  ], [], { height: "110px", key: "heat-rails", onChange: edited });
  const sheets = h("div", { class: "pd-note", "data-k": "heat-sheets" }, "Working out the parts' power…");
  const fill = (d: DesignInputs, reading: number): void => {
    inputs = d; autoVal.clear();
    heatGrid.setRows(d.parts.filter((p) => p.watts >= 0.0005 || p.tj_max_c !== undefined).map((p) => {
      const mw = Math.round(p.watts * 10000) / 10; const limit = p.tj_max_c !== undefined ? p.tj_max_c : NaN;
      autoVal.set(`p|${p.ref}|mw`, mw); autoVal.set(`p|${p.ref}|limit`, limit);
      const em = typed.get(`p|${p.ref}|mw`), el = typed.get(`p|${p.ref}|limit`);
      return { ref: p.ref, mw: em !== undefined ? em : mw, limit: el !== undefined ? el : limit, from: em !== undefined ? "Typed" : sourceText(p) };
    }));
    railGrid.setRows(d.rails.filter((r) => r.current_a > 0).map((r) => {
      autoVal.set(`r|${r.net}|a`, r.current_a); const e = typed.get(`r|${r.net}|a`);
      return { net: r.net, v: String(r.volts), a: e !== undefined ? e : r.current_a, src: e !== undefined ? "Typed" : r.source_ref ? `${r.source_ref} (${r.source_kind || "source"})` : "Its loads (no source found)" };
    }));
    sheets.textContent = sheetsLine(d, reading);
  };
  void designInputs({}, (d, n) => fill(d, n)).then((d) => {
    if (d) fill(d, 0);
    else sheets.textContent = "The parts' power cannot be worked out here (KiCad's engine is not running): the Power fields and regulator losses are used.";
  }).catch((e: unknown) => { sheets.textContent = e instanceof Error ? e.message : String(e); });
  return {
    parts: h("div", null, heatGrid.el, why, sheets),
    rails: railGrid.el,
    inputs: () => inputs,
    from: (ref) => { if (typed.has(`p|${ref}|mw`)) return "Typed"; const p = inputs && inputs.parts.find((x) => x.ref === ref); return p ? sourceText(p) : ""; },
    options: () => {
      if (!inputs) return {};
      const powers: Record<string, number> = {}, limits: Record<string, number> = {};
      for (const r of heatGrid.rows()) { const mw = r.mw as number, l = r.limit as number; if (isFinite(mw) && mw > 0) powers[r.ref as string] = mw / 1000; if (isFinite(l) && l > 0) limits[r.ref as string] = l; }
      const rails: NonNullable<HeatOptions["rails"]> = {};
      for (const r of railGrid.rows()) {
        const a = r.a as number; if (!(isFinite(a) && a > 0)) continue; const x = inputs.rails.find((y) => y.net === r.net); if (!x) continue;
        // the loads as worked out, scaled when the current was typed over
        const k = x.current_a > 0 ? a / x.current_a : 1; const loads: Record<string, number> = {};
        for (const [ref, i] of Object.entries(x.loads)) loads[ref] = i * k;
        rails[x.net] = { current: a, loads, source: x.source.length ? x.source : undefined, volts: x.volts_from !== "its name" ? x.volts : undefined };
      }
      // "auto": false: the engine takes these as they are (an emptied grid means no heat, not "work it out")
      return { powers, limits, theta_jb: inputs.theta_jb, rails };
    },
  };
}
