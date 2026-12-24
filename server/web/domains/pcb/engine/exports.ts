// engine/exports — KiCad's own exporters by the names the MCP tool and the harness give them.
//
// Each format is one job of the wasm engine (pcbnew/wasm_engine/engine_jobs.cpp for the board,
// eeschema/wasm_engine/sch_engine_main.cpp for the schematic) with the settings kicad-cli's command of the same name
// starts from; a caller's `settings` are laid over them by the names a jobset stores.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { ToolError } from "../ai/design";
import { nodeEngineAvailable, nodeEngineJob, nodeSchEngineAvailable, nodeSchEngineJob, type NodeEngineJobResult } from "./node";
import type { JobFile } from "./jobfs";

/** kicad_export formats: [the engine's job, its settings, the file (or "" for a folder of files) it writes, on the schematic?]. */
export const KICAD_EXPORTS: Record<string, { job: string; settings?: Record<string, unknown>; out: (stem: string, set: Record<string, any>) => string; sch?: boolean; what: string }> = {
  gerbers: { job: "gerbers", settings: { layers_arg: "", use_board_plot_params: true, precision: 6 }, out: () => "", what: "Gerber files, one per layer, and the Gerber job file" },
  drill: { job: "drill", settings: { format: "excellon", units: "mm", "excellon.combine_pth_npth": false }, out: () => "", what: "Drill files" },
  position: { job: "pos", settings: { format: "csv", units: "mm", side: "both", use_drill_place_file_origin: false }, out: (s, o) => `${s}-pos.${o.format === "ascii" ? "pos" : o.format === "gerber" ? "gbr" : "csv"}`, what: "Component placement file" },
  svg: { job: "svg", settings: { layers_arg: "", gen_mode: "multi", plot_drawing_sheet: false }, out: () => "", what: "SVG plot of each layer" },
  pdf: { job: "pdf", settings: { layers_arg: "", pdf_gen_mode: "one-page-per-layer-one-file", single_document: true }, out: (s) => `${s}.pdf`, what: "PDF plot, a page per layer" },
  dxf: { job: "dxf", settings: { layers_arg: "", gen_mode: "multi" }, out: () => "", what: "DXF plot of each layer" },
  ps: { job: "ps", settings: { layers_arg: "", gen_mode: "multi" }, out: () => "", what: "PostScript plot of each layer" },
  ipc2581: { job: "ipc2581", out: (s) => `${s}.xml`, what: "IPC-2581" },
  ipc_d356: { job: "ipcd356", out: (s) => `${s}.d356`, what: "IPC-D-356 netlist for electrical test" },
  odb: { job: "odb", settings: { compression: "zip" }, out: (s) => `${s}-odb.zip`, what: "ODB++ job" },
  gencad: { job: "gencad", out: (s) => `${s}.cad`, what: "GenCAD" },
  specctra_dsn: { job: "specctra_dsn", out: (s) => `${s}.dsn`, what: "Specctra DSN for an outside autorouter" },
  idf: { job: "idf", out: (s) => `${s}.emn`, what: "IDFv3 board and library files" },
  stats: { job: "stats", settings: { output_format: "json" }, out: (s, o) => `${s}-stats.${o.output_format === "report" ? "rpt" : "json"}`, what: "Board statistics" },
  stackup: { job: "stackup", out: (s, o) => `${s}-stackup.${o.output_format === "json" ? "json" : "csv"}`, what: "Stackup table" },
  netlist: { job: "netlist", sch: true, settings: { format: "kicad" }, out: (s, o) => `${s}.${({ kicad: "net", xml: "xml", orcadpcb2: "net", cadstar: "frp", pads: "asc", allegro: "txt", spice: "cir", spicemodel: "sub" } as Record<string, string>)[String(o.format)] || "net"}`, what: "Netlist" },
  bom: { job: "bom", sch: true, out: (s) => `${s}-bom.csv`, what: "Bill of materials from the schematic" },
  sch_pdf: { job: "plot_pdf", sch: true, out: (s) => `${s}.pdf`, what: "Schematic PDF, every sheet" },
  sch_svg: { job: "plot_svg", sch: true, out: () => "", what: "Schematic SVG, a file per sheet" },
  sch_dxf: { job: "plot_dxf", sch: true, out: () => "", what: "Schematic DXF, a file per sheet" },
  sch_ps: { job: "plot_ps", sch: true, out: () => "", what: "Schematic PostScript, a file per sheet" },
};

export interface BoardSource { path: string; pcb: string; pro: string | null; dru: string | null; files?: Record<string, string>; fonts?: [string, ArrayBuffer | Uint8Array][] }
export interface SchematicSource {
  root: string; files: Record<string, string | Uint8Array>; fonts?: [string, ArrayBuffer | Uint8Array][];
  /** library footprints by LIB_ID for the pin maps, as files "<nick>.pretty/<name>.kicad_mod" */
  footprints?(ids: string[]): Promise<Record<string, string>>;
}
export interface KicadExportDone { document: string; stem: string; what: string; kicad: string; build?: string; files: JobFile[]; messages: string[] }
const base = (p: string): string => p.split("/").pop() || p;

/**
 * Run the export `format` with the caller's arguments ({ settings, layers, variant, vars }) on the board or the
 * schematic the sources give.  Throws a ToolError in plain words when the format is unknown, the engine is not
 * built into this server, or KiCad refused the job.
 */
export async function runKicadExport(format: string, a: Record<string, any>, src: { board(): Promise<BoardSource>; schematic(): Promise<SchematicSource | null> }): Promise<KicadExportDone> {
  const spec = KICAD_EXPORTS[format];
  if (!spec) throw new ToolError(`format takes: ${Object.keys(KICAD_EXPORTS).join(", ")}.`);
  const settings: Record<string, any> = Object.assign({}, spec.settings || {}, a.settings && typeof a.settings === "object" ? a.settings : {});
  if (typeof a.layers === "string" && a.layers.trim() && "layers_arg" in settings) { settings.layers_arg = a.layers.trim(); if ("use_board_plot_params" in settings) settings.use_board_plot_params = false; }
  if (typeof a.variant === "string" && a.variant) { if (spec.sch) settings.variant_names = [a.variant]; else settings.variant = a.variant; }
  const vars = a.vars && typeof a.vars === "object" ? a.vars as Record<string, string> : {};
  let r: NodeEngineJobResult | null = null, stem = "", document = "";
  if (spec.sch) {
    if (!nodeSchEngineAvailable()) throw new ToolError("KiCad's schematic engine is not built into this server.");
    const proj = await src.schematic(); if (!proj) throw new ToolError("This project has no schematic.");
    stem = base(proj.root).replace(/\.kicad_sch$/, ""); document = proj.root;
    r = await nodeSchEngineJob(proj, spec.job, settings, spec.out(stem, settings), vars);
    // footprints the symbols' pin maps need from libraries the engine cannot see: fetched, and the job runs again
    const missing = r ? r.answer.footprints_missing || [] : [];
    if (missing.length && proj.footprints) {
      const footprints = await proj.footprints(missing);
      if (Object.keys(footprints).length) r = await nodeSchEngineJob({ ...proj, footprints }, spec.job, settings, spec.out(stem, settings), vars);
    }
  } else {
    if (!nodeEngineAvailable()) throw new ToolError("KiCad's board engine is not built into this server.");
    const b = await src.board();
    stem = base(b.path).replace(/\.kicad_pcb$/, ""); document = b.path;
    r = await nodeEngineJob({ pcb: b.pcb, pro: b.pro, dru: b.dru, stem, files: b.files, fonts: b.fonts }, spec.job, settings, spec.out(stem, settings), vars);
  }
  if (!r) throw new ToolError("KiCad's engine is not available here.");
  const messages = (r.answer.messages || []).filter((m) => m.severity === "error" || m.severity === "warning").map((m) => `${m.severity}: ${m.text}`).slice(0, 20);
  if (!r.answer.ok || !r.files.length) throw new ToolError(`KiCad could not write the ${spec.what.toLowerCase()}${r.answer.error ? `: ${r.answer.error}` : messages.length ? `: ${messages.join("; ")}` : ` (exit code ${r.answer.code})`}.`);
  return { document, stem, what: spec.what, kicad: r.version.kicad, build: (r.version as { build?: string }).build, files: r.files, messages };
}
