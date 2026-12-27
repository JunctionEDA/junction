// harness/workspace — a project held as text, with the design assistant's tools running on it.
//
// The Python harness (server/harness/kicad_harness) drives a design through a handful of coarse
// calls: read the components, apply a batch of edits, place, route, check.  Those calls are the
// assistant's own tool modules (web/domains/pcb/ai), which expect an editor with a document open.  A
// Workspace stands in for that editor without a server or a canvas: documents come in as KiCad
// file text, every edit is applied to an in-memory copy, and at the end the workspace hands back
// either the new file text (local files) or the changes as ordinary collaboration change records
// (what a caller with a live document would commit).
//
// One instance serves one script run.  It is used by the command-line engine (cli.ts); the
// MCP endpoint's run_python reaches the same tool modules through its live sessions instead.

/* eslint-disable @typescript-eslint/no-explicit-any */
import { traceNet } from "../mcp/teammate";
import * as design from "../ai/design";
import { ToolError } from "../ai/design";
import { checkLayout } from "../ai/layout";
import { reviewDesign } from "../ai/review";
import { renderPicture } from "../mcp/picture";
import * as library from "../ai/library";
import { buildProposal, writeRules, type EditLine } from "../ai/proposals";
import { sheetFiles } from "../ai/hierarchy";
import { simulateEm, type EmIO } from "../sim/em-run";
import { checkSignalIntegrity, simulatePower, SiError, IrError, ThermalError, TopologyError } from "../sim/integrity-run";
import { collect as bomCollect } from "../parts/bom";
import { bomChecks } from "../parts/bom-checks";
import { drawingsTool } from "../mcp/drawings";
import { systemsTool, harnessesTool } from "../mcp/systems";
import { systemBoard } from "../system/boards";
import { runKicadExport } from "../engine/exports";
import { nodeEngineAnalysis, nodeEngineAvailable, nodeEngineDrc, nodeEngineRatsnest, nodeEngineRoute } from "../engine/node";
import { applyChanges as applyItemChanges, parseItemDoc, serializeItemDoc, type ItemDoc } from "../../../shared/itemdoc/itemdoc";

const W = globalThis as any;
const K = (): any => W.KiCadCanvas;

export interface DocInput { path: string; text: string; docId?: string }
export interface DocResult { path: string; docId: string; changes: any[]; basis: Record<string, string>; lines: EditLine[] }
export interface Fetched { ok: boolean; status: number; body: string }
/** Where site-relative requests of the tool modules go (KiCad's libraries, vendor parts, the datasheet reader). */
export type Backend = (url: string, init?: { method?: string; body?: string }) => Promise<Fetched>;

interface Held { docId: string; path: string; docType: string; text: string; kdoc: any; changes: Map<string, any>; basis: Record<string, string>; lines: EditLine[]; dirty: boolean; paper?: string; titleBlock?: string; pageNumber?: string; layers?: string; setup?: string; general?: string }

const HEADER = ["version", "generator", "generator_version", "general", "paper", "layers", "setup", "uuid", "title_block", "embedded_fonts"];
const typeOf = (path: string) => (/\.kicad_pcb$/i.test(path) ? "kicad_pcb" : /\.kicad_sch$/i.test(path) ? "kicad_sch" : /\.kicad_pro$/i.test(path) ? "kicad_pro" : "");
const baseName = (p: string) => p.split("/").pop() || p;

function response(f: Fetched): any {
  return { ok: f.ok, status: f.status, headers: { get: () => null }, text: async () => f.body, json: async () => JSON.parse(f.body) };
}

export class Workspace {
  private docs: Held[] = [];
  private pro: string | null = null;
  private proPath = "";
  private proDirty = false;
  private dru: string | null = null;
  private rules: Record<string, number | string> | undefined;
  private current: Held | null = null;
  /** the project's other text files the tools read (library tables, design block metadata) */
  private extras: { docId: string; path: string; docType: string; text: string }[] = [];
  /** the board's drawings (.jdrw), parsed when first used; written back when changed */
  private drawings: { docId: string; path: string; docType: string; text: string; doc: ItemDoc | null; dirty: boolean }[] = [];

  constructor(readonly name: string, inputs: DocInput[], private backend: Backend, private role = "editor") {
    let n = 0;
    for (const d of inputs) {
      const docType = typeOf(d.path);
      if (docType === "kicad_pro") { this.pro = d.text; this.proPath = d.path; continue; }
      if (/\.kicad_dru$/i.test(d.path)) { this.dru = d.text; continue; }   // the custom rules: the DRC, rule sets and the Constraint Manager read them
      if (/\.(jdrw|jmdw)$/i.test(d.path)) { this.drawings.push({ docId: d.docId || `local-d${++n}`, path: d.path, docType: /\.jmdw$/i.test(d.path) ? "model_drawing" : "drawing", text: d.text, doc: null, dirty: false }); continue; }
      if (/\.(jsys|jhar)$/i.test(d.path)) { this.drawings.push({ docId: d.docId || `local-d${++n}`, path: d.path, docType: /\.jsys$/i.test(d.path) ? "system" : "harness", text: d.text, doc: null, dirty: false }); continue; }
      if (!docType) { if (/(^|\/)(design-block-lib-table|fp-lib-table|sym-lib-table)$|\.kicad_block\/[^/]+\.json$/.test(d.path)) this.extras.push({ docId: `local-x${++n}`, path: d.path, docType: "lib_table", text: d.text });
        else if (/\.(ibs|ami|s\d+p)$/i.test(d.path)) this.extras.push({ docId: `local-x${++n}`, path: d.path, docType: "si_model", text: d.text });
        continue; }
      this.docs.push({ docId: d.docId || `local-${++n}`, path: d.path, docType, text: d.text, kdoc: null, changes: new Map(), basis: {}, lines: [], dirty: false });
    }
    // the tool modules fetch site-relative addresses: the project's own documents are answered from here
    W.fetch = async (input: any, init?: any) => {
      const url = String(input);
      const m = /^\/api\/docs\/([^/]+)\/(content|ops)/.exec(url);
      if (m) {
        const h = this.docs.find((d) => d.docId === m[1]);
        const x = h ? null : this.extras.find((d) => d.docId === m[1]);
        if (x) return response({ ok: true, status: 200, body: m[2] === "ops" ? '{"ops":[]}' : x.text });
        if (!h) return response({ ok: false, status: 404, body: "{}" });
        return response({ ok: true, status: 200, body: m[2] === "ops" ? '{"ops":[]}' : this.textOf(h) });
      }
      return response(await this.backend(url, init ? { method: init.method, body: typeof init.body === "string" ? init.body : undefined } : undefined));
    };
  }

  private parsed(h: Held): any {
    if (!h.kdoc) {
      try { h.kdoc = K().parseDoc(h.text, h.docType); } catch (e) { throw new ToolError(`${h.path} could not be parsed.`); }
      h.kdoc.fileName = baseName(h.path); h.kdoc.filePath = h.path; h.kdoc.projectName = this.name;
    }
    return h.kdoc;
  }

  private find(name: unknown): Held {
    if (!this.docs.length) throw new ToolError("This project has no schematic or board.");
    if (name === undefined || name === null || name === "") {
      if (this.current) return this.current;
      return this.docs.find((d) => d.docType === "kicad_sch") || this.docs[0];
    }
    const q = String(name).trim().toLowerCase(); const strip = (s: string) => s.replace(/\.kicad_(sch|pcb)$/, "");
    const hit = this.docs.find((d) => d.path.toLowerCase() === q) || this.docs.find((d) => baseName(d.path).toLowerCase() === q)
      || this.docs.find((d) => strip(baseName(d.path).toLowerCase()) === strip(q))
      || (/^(board|pcb)$/.test(q) ? this.docs.find((d) => d.docType === "kicad_pcb") : undefined)
      || (/^(schematic|sch|sheet)$/.test(q) ? this.docs.find((d) => d.docType === "kicad_sch") : undefined);
    if (!hit) throw new ToolError(`There is no document "${name}" in this project. The documents are: ${this.docs.map((d) => d.path).join(", ")}.`);
    return hit;
  }

  /** Make `h` the open document of a stand-in editor, the way the tool modules expect to find one. */
  private open(h: Held): any {
    const doc = this.parsed(h); this.current = h;
    const entries = this.docs.map((d) => ({ docId: d.docId, path: d.path, docType: d.docType }));
    const all = (this.proPath ? entries.concat([{ docId: "pro", path: this.proPath, docType: "kicad_pro" }]) : entries).concat(this.extras.map((x) => ({ docId: x.docId, path: x.path, docType: x.docType })));
    const nothing = () => undefined;
    const state = { project: { projectId: "harness", name: this.name, docs: all }, docs: entries, doc: entries.find((e) => e.docId === h.docId), docId: h.docId, role: this.role, me: { id: 0, login: "harness", name: "Harness" } };
    // KiCad's engine (wasm, in this process) on the board as this script has it now, as the MCP host gives it a live
    // board: run_checks engine "kicad", the route / route_selected / tune / teardrops / regenerate edits, the ratsnest
    const board = h.docType === "kicad_pcb" && nodeEngineAvailable();
    const input = () => ({ pcb: this.textOf(h), pro: this.pro, dru: this.dru });
    const ed = { kdoc: doc, IU: h.docType === "kicad_sch" ? 1e4 : 1e6, proSettings: this.pro, druText: this.dru, viewOnly: false, selection: new Set<string>(), selected: null, zoom: 1,
      engineDrc: board ? (o: { refill?: boolean; allTrackErrors?: boolean }) => nodeEngineDrc(Object.assign(input(), { refill: !o || o.refill !== false, allTrackErrors: !!(o && o.allTrackErrors) })) : undefined,
      engineRoutePlan: board ? (commands: Record<string, unknown>[]) => nodeEngineRoute(input(), commands) : undefined,
      engineRatsnest: board ? () => nodeEngineRatsnest(input()) : undefined,
      // the shared core's planners and the autorouter and placer themselves (pcbnew/analysis), as the MCP host has them
      engineAnalysis: board ? (request: Record<string, unknown>) => nodeEngineAnalysis(input(), request) : undefined,
      api: { state, toolCtx: () => ({ setHighlight: nothing, setSelection: nothing }), applyView: nothing, requestRender: nothing } };
    W.CollabEditor = ed; design.forgetDocs();
    // the project's other documents are read as they stand here, parsed once (a sheet's part needs the other sheets' references)
    design.planned.doc = (id: string) => { const d = this.docs.find((x) => x.docId === id); if (!d || d === h) return null; try { return this.parsed(d); } catch { return null; } };
    // a new sub-sheet (the add_sheet edit) is one more file of the project, written with the rest when it is saved
    sheetFiles.ensure = async (path: string, seed: string) => {
      const have = this.docs.find((d) => d.path === path); if (have) return { docId: have.docId, path: have.path, created: false };
      const made: Held = { docId: `local-s${this.docs.length + 1}-${Date.now().toString(36)}`, path, docType: "kicad_sch", text: seed, kdoc: null, changes: new Map(), basis: {}, lines: [], dirty: true };
      this.docs.push(made); const entry = { docId: made.docId, path, docType: "kicad_sch" }; entries.push(entry); all.push(entry);
      return { docId: made.docId, path, created: true };
    };
    return ed;
  }

  /** The document in KiCad's own format as it stands now: the file's header with the current items. */
  private textOf(h: Held): string {
    if (!h.kdoc || !h.dirty) return h.text;
    const k = K(); const doc = h.kdoc; const base = k.parse(h.text); const out: any[] = [base[0]];
    for (const n of base.slice(1)) {
      if (!Array.isArray(n) || !HEADER.includes(n[0])) continue;
      if (n[0] === "title_block" && h.titleBlock !== undefined) continue;      // replaced below, right after the paper as KiCad writes it
      if (n[0] === "layers" && h.general && !base.some((q: any) => Array.isArray(q) && q[0] === "general")) out.push(k.parse(h.general));   // a file with no (general …) gets one where KiCad writes it
      out.push(n[0] === "paper" && h.paper ? k.parse(h.paper) : n[0] === "layers" && h.layers ? k.parse(h.layers) : n[0] === "setup" && h.setup ? k.parse(h.setup) : n[0] === "general" && h.general ? k.parse(h.general) : n);
      if (n[0] === "layers" && h.setup && !base.some((q: any) => Array.isArray(q) && q[0] === "setup")) out.push(k.parse(h.setup));
      if (n[0] === "paper" && h.titleBlock) out.push(k.parse(h.titleBlock));
    }
    if (doc.type === "sch") out.push(["lib_symbols", ...doc.lib.values()]);
    else {
      // the file's own net declarations where the name still stands (they keep their quoting), and one for each net
      // made since (a netlist update): KiCad's reader drops a pad's net whose number the file never declared
      const declared = new Map<number, any>(); for (const n of base.slice(1)) if (Array.isArray(n) && n[0] === "net") declared.set(Number(n[1]), n);
      if (declared.size && doc.nets) { for (const [code, name] of doc.nets as Map<number, string>) { if (code < 0) continue; const was = declared.get(code); out.push(was && String(was[2]) === name ? was : ["net", code, name]); } }
      else for (const n of declared.values()) out.push(n);
    }
    for (const it of doc.items.values()) out.push(it.node);
    if (doc.type !== "sch" && doc.netChainsNode) out.push(doc.netChainsNode);   // the nets' chains, after the items as PCB_IO_KICAD_SEXPR writes them
    if (doc.type === "sch") for (const n of base.slice(1)) if (Array.isArray(n) && (n[0] === "sheet_instances" || n[0] === "embedded_fonts") && !HEADER.includes(n[0])) out.push(n[0] === "sheet_instances" && h.pageNumber ? withRootPage(n, h.pageNumber) : n);
    return k.serialize(out) + "\n";
  }

  private async apply(args: any): Promise<unknown> {
    const h = this.find(args.document); const ed = this.open(h); const k = K(); const doc = ed.kdoc;
    const prop = await buildProposal({ title: args.title, rationale: args.rationale, edits: args.edits });
    for (const [id, was] of Object.entries(prop.basis)) if (!(id in h.basis) && !(h.changes.get(id)?.kind === "ADDED")) h.basis[id] = was;
    for (const c of prop.changes) {
      if (c.typeName === "BOARD_SETUP") { k.boardSetup.applyBoardSetup(doc, c); for (const q of c.properties || []) if (q.after && typeof q.after.v === "string" && (q.name === "layers" || q.name === "setup" || q.name === "general")) (h as any)[q.name] = q.after.v; h.dirty = true; continue; }   // layer stack: kept for the file's header
      if (c.docProps) { k.applyDocProps(doc, c.docProps); if (typeof c.docProps.paper === "string") h.paper = c.docProps.paper; if (typeof c.docProps.pageNumber === "string" && c.docProps.pageNumber) h.pageNumber = c.docProps.pageNumber; if (typeof c.docProps.titleBlock === "string") h.titleBlock = c.docProps.titleBlock; h.dirty = true; continue; }   // page size: kept for the file's header
      let ok = false; try { ok = k.applyChange(doc, c, ed.IU); } catch (e) { console.warn("harness: change not applied", e); }
      if (!ok && c.kind !== "REMOVED") throw new ToolError(`An edit could not be applied to ${h.path}; nothing after it was applied.`);
      const prev = h.changes.get(c.id);
      if (!prev) h.changes.set(c.id, c);
      else if (prev.kind === "ADDED") { if (c.kind === "REMOVED") h.changes.delete(c.id); else h.changes.set(c.id, Object.assign({}, c, { kind: "ADDED" })); }
      else if (prev.kind === "REMOVED") h.changes.set(c.id, Object.assign({}, c, { kind: c.kind === "ADDED" ? "MODIFIED" : c.kind }));
      else h.changes.set(c.id, c);
    }
    if (prop.changes.length) { h.dirty = true; if (doc.type !== "sch") k.computeBBox(doc); }
    h.lines.push(...prop.lines);
    if (prop.rules) {
      let pro: any = {}; try { pro = this.pro ? JSON.parse(this.pro) : {}; } catch { pro = {}; }
      writeRules(pro, prop.rules); this.pro = JSON.stringify(pro, null, 2) + "\n"; this.proDirty = true;
      this.rules = Object.assign(this.rules || {}, prop.rules);
      if (!this.proPath) this.proPath = this.name + ".kicad_pro";
    }
    return { document: h.path, edits: prop.lines.map((l) => l.text), details: prop.details,
      added: prop.changes.filter((c) => c.kind === "ADDED").map((c) => c.id),
      connectivity: prop.connectivity && prop.connectivity.length ? prop.connectivity : undefined };
  }

  /** Run one tool.  `document` in the arguments names the sheet or the board it is about. */
  async call(tool: string, args: any): Promise<unknown> {
    args = args || {};
    const on = <T>(fn: () => T): T => { this.open(this.find(args.document)); return fn(); };
    const rest = () => { const o = Object.assign({}, args); delete o.document; return o; };
    switch (tool) {
      case "documents": return { project: this.name, documents: this.docs.map((d) => ({ path: d.path, type: d.docType === "kicad_pcb" ? "board" : "schematic" })) };
      case "overview": return on(() => design.overview());
      case "list_components": return on(() => design.listComponents(rest()));
      case "get_component": return on(() => design.getComponent(rest()));
      case "list_nets": return on(() => design.listNets(rest()));
      case "get_geometry": return on(() => design.geometry(rest()));
      case "check_layout": return on(() => checkLayout(rest()));
      case "review_design": return on(() => reviewDesign(rest()));
      case "render": { const h = this.find(args.document); const ed = this.open(h); return { document: h.path, svg: renderPicture(ed.kdoc, { ...(args.box ? { bbox: args.box, frame: false } : {}), ...(args.zones === false ? { zones: false } : {}), ...(Array.isArray(args.hide) ? { hidden: new Set(args.hide) } : {}), ...(args.copper_only ? { copperOnly: true, padNumbers: false } : {}) }) }; }
      case "run_checks": return on(() => design.runChecks(rest()));
      case "trace_net": { const h = this.find(args.document); const ed = this.open(h); return traceNet(ed.kdoc, h.path, args.net); }
      case "highlight": return { document: this.find(args.document).path, highlighted: [], note: "These are files on disk: nobody has them open, so there is nobody to show a highlight to." };
      case "get_board_info": { const b = this.docs.find((d) => d.docType === "kicad_pcb"); if (!b) throw new ToolError("This project has no board."); this.open(b); return design.boardInfo(); }
      case "get_items": return on(() => design.getItems(rest()));
      case "fits": return on(() => design.fitsCheck(rest()));
      case "hand_route": { const b = this.docs.find((d) => d.docType === "kicad_pcb"); if (!b) throw new ToolError("This project has no board."); this.open(b); return design.handRoute(rest()); }
      case "find_datasheets": return on(() => design.findDatasheets(rest()));
      case "find_parts": return library.findParts(rest());
      case "get_library_part": return library.getLibraryPart(rest());
      case "read_datasheet": return library.readDatasheet(rest());
      case "simulate_em": {
        const b = args.document ? this.find(args.document) : this.docs.find((d) => d.docType === "kicad_pcb"); if (!b || b.docType !== "kicad_pcb") throw new ToolError("This project has no board.");
        const ed = this.open(b); const io = this.emIO();
        try { const o = await simulateEm({ doc: ed.kdoc, setup: this.textOf(b), projectName: this.name } as any, b.docId, rest(), io); return o.touchstone ? Object.assign({}, o.result, { touchstone: o.touchstone }) : o.result; }
        catch (e) { throw e instanceof ToolError ? e : new ToolError(e instanceof Error ? e.message : String(e)); }
      }
      case "check_signal_integrity": case "simulate_power": {
        const b = args.document ? this.find(args.document) : this.docs.find((d) => d.docType === "kicad_pcb"); if (!b || b.docType !== "kicad_pcb") throw new ToolError("This project has no board.");
        const ed = this.open(b); const ctx = { doc: ed.kdoc, setup: this.textOf(b) } as any;
        try {
          const a: any = rest();
          if (tool === "check_signal_integrity" && ["waveform", "channel", "ddr"].includes(a.mode)) a.__files = Object.fromEntries(this.extras.filter((x) => x.docType === "si_model").map((x) => [x.path, x.text]));
          const out: { result: any; svg?: string; svgs?: string[] } = tool === "check_signal_integrity" ? checkSignalIntegrity(ctx, a) : simulatePower(ctx, a);
          return Object.assign({ document: b.path }, out.result, out.svg ? { svg: out.svg } : {}, out.svgs ? { svgs: out.svgs } : {});
        }
        catch (e) { throw e instanceof SiError || e instanceof IrError || e instanceof ThermalError || e instanceof TopologyError ? new ToolError(e.message) : e; }
      }
      case "bom_checks": {
        // the BOM checks that need no vendor (no part chosen, no value, one part on different lines, one value as several parts)
        const schs = this.docs.filter((d) => d.docType === "kicad_sch"); if (!schs.length) throw new ToolError("This project has no schematic.");
        const docs = schs.map((d) => ({ name: d.path, doc: this.open(d).kdoc }));
        const lines = bomCollect(K(), docs[0].doc, true, docs.slice(1));
        return { lines: lines.length, parts: lines.reduce((n, l) => n + l.refs.length, 0), checks: bomChecks(lines, Number(args.boards) || 1).map((c) => ({ code: c.code, severity: c.severity, refs: c.refs, text: c.text })) };
      }
      case "timing": {
        // View > Timing Vision: each net with a length or delay rule, and where it stands against it
        const b = this.docs.find((d) => d.docType === "kicad_pcb"); if (!b) throw new ToolError("This project has no board.");
        const doc = this.open(b).kdoc; const P = W.PcbTools;
        return { nets: P.timingVision.netTimings(doc, P.designSettings(this.pro || null), this.dru).map((t: any) => ({ net: t.net, state: t.state, value: t.value, unit: t.unit, min: t.min, max: t.max, margin: t.margin, rule: t.rule })) };
      }
      case "folded_view": { const b = this.docs.find((d) => d.docType === "kicad_pcb"); if (!b) throw new ToolError("This project has no board."); const ed = this.open(b); return Object.assign({ document: b.path }, design.foldedPicture(ed.kdoc, rest())); }
      case "panelize": {
        // Panelize (Board Array): the panel board's text and what it holds (pcb-tools/panelize.ts)
        const b = this.docs.find((d) => d.docType === "kicad_pcb"); if (!b) throw new ToolError("This project has no board."); const ed = this.open(b);
        // on the engine (pcbnew/analysis/panelize.cpp, with other boards and the panel checks) when this process has it
        const o: any = rest();
        const boards: any[] = [{ name: b.path.split("/").pop()!.replace(/\.kicad_pcb$/, ""), nx: o.nx ?? 2, ny: o.ny ?? 2, yinyang: !!o.yinyang }];
        for (const x of Array.isArray(o.boards) ? o.boards : []) { const d = this.find(x && x.document); if (!d || d.docType !== "kicad_pcb") throw new ToolError(`panel: ${x && x.document} is not a board.`); boards.push({ name: d.path.split("/").pop()!.replace(/\.kicad_pcb$/, ""), nx: x.nx ?? 1, ny: x.ny ?? 1, yinyang: !!x.yinyang, text: d === b ? undefined : this.textOf(d) }); }
        const eo = { ...o }; delete eo.boards; delete eo.nx; delete eo.ny; delete eo.yinyang;
        const viaEngine = await nodeEngineAnalysis({ pcb: this.textOf(b), pro: this.pro, dru: this.dru }, { kind: "panelize", ...eo, boards, preview: false }).catch((e: unknown) => { throw new ToolError(`panel: ${e instanceof Error ? e.message : String(e)}`); });
        if (viaEngine) { if (typeof viaEngine.error === "string") throw new ToolError(`panel: ${viaEngine.error}`); return Object.assign({ document: b.path }, viaEngine); }
        if (boards.length > 1) throw new ToolError("panel: several boards need the board engine.");
        const PZ = (W.PcbTools || {}).panelize; if (!PZ) throw new ToolError("the panelize tool is not loaded");
        try { return Object.assign({ document: b.path }, PZ.panelize(ed.kdoc, this.textOf(b), o)); } catch (e) { throw new ToolError(`panel: ${e instanceof Error ? e.message : String(e)}`); }
      }
      case "kicad_export": {
        // KiCad's own exporters (engine/exports.ts) on the files as this script has them now
        const done = await runKicadExport(String(args.format || ""), rest(), {
          board: async () => { const b = args.document ? this.find(args.document) : this.docs.find((d) => d.docType === "kicad_pcb"); if (!b || b.docType !== "kicad_pcb") throw new ToolError("This project has no board."); return { path: b.path, pcb: this.textOf(b), pro: this.pro, dru: this.dru }; },
          schematic: async () => {
            const sheets = this.docs.filter((d) => d.docType === "kicad_sch"); if (!sheets.length) return null;
            const root = sheets.find((d) => baseName(d.path).replace(/\.kicad_sch$/, "") === this.name) || sheets[0];
            const files: Record<string, string> = {}; for (const d of sheets) files[d.path] = this.textOf(d);
            if (this.pro) files[root.path.replace(/\.kicad_sch$/, ".kicad_pro")] = this.pro;
            return { root: root.path, files };
          },
        });
        const B = (globalThis as any).Buffer;
        return { document: done.document, format: args.format, engine: "kicad", kicad_version: done.kicad, messages: done.messages.length ? done.messages : undefined,
          files: done.files.map((f) => { let text: string | null = null; try { text = new TextDecoder("utf-8", { fatal: true }).decode(f.data); } catch { text = null; } return text !== null ? { name: f.name, data: text } : { name: f.name, data: B.from(f.data).toString("base64"), base64: true }; }) };
      }
      case "drawings": {
        // the board's Draftsman drawings, as files beside it (mcp/drawings.ts does the work; here they are held as text)
        const b = this.docs.find((d) => d.docType === "kicad_pcb"); if (!b) throw new ToolError("This project has no board.");
        const ed = this.open(b); const ctx = { doc: ed.kdoc, setup: this.textOf(b), projectName: this.name } as any;
        const project = { projectId: "local", name: this.name, role: this.role, docs: [...this.docs, ...this.drawings].map((d) => ({ docId: d.docId, path: d.path, docType: d.docType })) };
        const held = (id: string) => { const h = this.drawings.find((x) => x.docId === id)!; if (!h.doc) h.doc = parseItemDoc(h.text, "drawing"); return h; };
        const out = await drawingsTool({ args: rest(), canWrite: true, project }, {
          conn: () => ({ base: "", token: "", agent: "" }), site: "", boardContext: async () => ctx,
          open: (e) => ({ doc: async () => held(e.docId).doc!, commit: async (changes) => { const h = held(e.docId); applyItemChanges(h.doc!, changes); h.text = serializeItemDoc(h.doc!); h.dirty = true; } }),
          create: async (path, text) => { const dir = b.path.includes("/") ? b.path.slice(0, b.path.lastIndexOf("/") + 1) : ""; const e = { docId: `local-d${this.drawings.length + 1}-${Date.now() % 1e6}`, path: dir + path, docType: "drawing" }; this.drawings.push({ ...e, text, doc: null, dirty: true }); return e; },
          store: async () => { throw new ToolError("Here the drawing's PDF is written as a file: export returns it."); },
        }, { local: true });
        return Object.assign({}, out.result, out.svg ? { svg: out.svg } : {}, out.svgs ? { svgs: out.svgs } : {}, (out as any).pdf ? { pdf: (out as any).pdf } : {});
      }
      case "snapshot": {
        // every item of the board as its full s-expression, by id: board.design(candidates=N) puts a candidate back from it
        const b = this.docs.find((d) => d.docType === "kicad_pcb"); if (!b) throw new ToolError("This project has no board.");
        const doc = this.open(b).kdoc; const k = K(); const items: Record<string, string> = {};
        for (const it of doc.items.values() as Iterable<any>) items[it.id] = k.serialize(it.node);
        return { document: b.path, items };
      }
      case "systems": case "harnesses": {
        // multi-board systems (.jsys) and harnesses (.jhar), as files beside the boards (mcp/systems.ts does the work)
        const project = { projectId: "local", name: this.name, role: this.role, docs: [...this.docs, ...this.drawings].map((d) => ({ docId: d.docId, path: d.path, docType: d.docType })) };
        const held = (id: string) => { const h = this.drawings.find((x) => x.docId === id)!; if (!h.doc) h.doc = parseItemDoc(h.text, h.docType); return h; };
        const deps = {
          conn: () => ({ base: "", token: "", agent: "" }), site: "",
          boardFacts: async (e: { docId: string; path: string }) => { const h = this.docs.find((d) => d.docId === e.docId); if (!h) return null; try { return systemBoard(this.parsed(h), baseName(h.path).replace(/\.kicad_pcb$/i, "")); } catch { return null; } },
          open: (e: { docId: string }) => ({ doc: async () => held(e.docId).doc!, commit: async (changes: any[]) => { const h = held(e.docId); applyItemChanges(h.doc!, changes); h.text = serializeItemDoc(h.doc!); h.dirty = true; } }),
          create: async (path: string, text: string, docType: string) => { const b0 = this.docs.find((d) => d.docType === "kicad_pcb") || this.docs[0]; const dir = b0 && b0.path.includes("/") ? b0.path.slice(0, b0.path.lastIndexOf("/") + 1) : ""; const e = { docId: `local-d${this.drawings.length + 1}-${Date.now() % 1e6}`, path: dir + path, docType }; this.drawings.push({ ...e, text, doc: null, dirty: true }); return e; },
          store: async () => { throw new ToolError("Here exports are written as files: export returns them."); },
        };
        const out: any = await (tool === "systems" ? systemsTool : harnessesTool)({ args: rest(), canWrite: true, project }, deps, { local: true });
        return Object.assign({}, out.result, out.svg ? { svg: out.svg } : {}, out.svgs ? { svgs: out.svgs } : {}, out.files ? { files: out.files } : {});
      }
      case "apply": return this.apply(args);
      case "text": { const h = this.find(args.document); return { document: h.path, text: this.textOf(h) }; }
      default: throw new ToolError(`Unknown harness call ${tool}.`);
    }
  }

  /** openEMS through the backend: the command-line engine runs it on this computer (cli.ts). */
  private emIO(): EmIO {
    const go = async (url: string, method: string, body?: unknown) => {
      const r = await this.backend(url, { method, body: body === undefined ? undefined : JSON.stringify(body) });
      let j: any = null; try { j = JSON.parse(r.body || "null"); } catch { j = null; }
      if (!r.ok) throw new ToolError((j && j.message) || `The simulation could not be ${method === "POST" ? "started" : "read"} (${r.status}).`);
      return j;
    };
    return { post: (u, b) => go(u, "POST", b), get: (u) => go(u, "GET"), del: (u) => go(u, "DELETE"), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
  }

  /** What the run changed, per document, as change records (squashed: one per item). */
  result(): { docs: DocResult[]; rules?: Record<string, number | string> } {
    return { docs: this.docs.filter((d) => d.changes.size).map((d) => ({ path: d.path, docId: d.docId, changes: Array.from(d.changes.values()), basis: d.basis, lines: d.lines })), rules: this.rules };
  }

  /** The files as they stand now, for the ones that changed (local projects are written back from this). */
  files(): { path: string; text: string }[] {
    const out = this.docs.filter((d) => d.dirty).map((d) => ({ path: d.path, text: this.textOf(d) }));
    if (this.proDirty && this.pro) out.push({ path: this.proPath, text: this.pro });
    for (const d of this.drawings) if (d.dirty) out.push({ path: d.path, text: d.text });
    return out;
  }
}

export { ToolError };

/** (sheet_instances …) with the root path's (page …) set to `page` (the root sheet's Edit Sheet Page Number). */
function withRootPage(n: any[], page: string): any[] {
  return n.map((p: any) => Array.isArray(p) && p[0] === "path" && p[1] === "/" ? p.map((q: any) => Array.isArray(q) && q[0] === "page" ? ["page", page] : q) : p);
}
