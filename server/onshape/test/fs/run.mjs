// run.mjs: a Part Studio without Onshape.  Runs the features of junction.fs with the real standard library, the edits
// somebody makes in Onshape afterwards, and a script of the evaluate endpoint (readback.fs).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Interp } from "./interp.mjs";
import { Kernel, occ } from "./kernel.mjs";
import { Studio, builtins } from "./builtins.mjs";
import { FsArr, FsFn, FsStr, FsThrow, arr, fromJson, get, map, show, str } from "./values.mjs";
import { parse } from "./parse.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const STD = process.env.ONSHAPE_STD || path.join(here, "../std");
const asts = new Map();
const stdText = (name) => { const f = path.join(STD, name); return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null; };
export const stdVersion = () => { const t = stdText("common.fs"); return t ? Number(/FeatureScript (\d+)/.exec(t)[1]) : null; };
/** Why the tests cannot run here, or null. */
export async function missing() { if (!stdVersion()) return "the Onshape standard library is not here (server/onshape/test/std-fetch.mjs gets it)"; if (!await occ()) return "OpenCascade is not installed (npm ci)"; return null; }

export class PartStudio {
  /** source: the text of junction.fs with its placeholders; data: the object of the JSON tab (undefined: empty tab) */
  static async open({ source, data }) { const s = new PartStudio(); await s.init(source, data); return s; }
  async init(source, data) {
    const std = stdVersion(), oc = await occ(); this.data = data;
    const I = this.I = new Interp({ builtins, load: (p, v) => this.load(p, v) }); I.stdVersion = std; this.std = std;
    this.source = source.replaceAll("{{STD}}", String(std)).replaceAll("{{DATA_EID}}", "data-tab").replaceAll("{{DATA_MV}}", "mv1");
    this.kernel = new Kernel(oc); this.studio = I.studio = new Studio(I, this.kernel); this.studio.value.tag = I.stdType("context.fs", "Context");
    I.identity = () => I.call(I.stdFn("transform.fs", "identityTransform"), [], "run"); this.module = I.module("studio/junction.fs", "1"); this.n = 0; this.log = [];
  }
  load(p, version) {
    if (p === "studio/junction.fs") return { text: this.source, name: "junction.fs" };
    if (p === "data-tab") return { data: map({ jsonData: this.data === undefined ? undefined : fromJson(this.data) }) };
    if (p.startsWith("studio/script")) return { ast: this.scriptAst };
    if (!p.startsWith("onshape/std/")) return null; if (version && version !== this.std + ".0" && String(version) !== String(this.std)) throw new Error(`${p}: version ${version} is not ${this.std}`);
    const n = p.slice("onshape/std/".length); if (!asts.has(n)) { const t = stdText(n); asts.set(n, t === null ? null : parse(t, n)); } const ast = asts.get(n); if (!ast) { this.I.absent.add(n); return { ast: { file: n, version: this.std, imports: [], decls: [] }, name: n }; } return { ast: structuredClone(ast), name: n };
  }
  /** Runs one feature of junction.fs with a definition -> { status, message }. */
  feature(name, definition, id = "F" + String.fromCharCode(65 + this.n) + "x" + this.n++ + "Ab_0") {
    const st = this.studio, I = this.I, d = this.module.own.get(name); st.building = true; I.caught = [];
    try { I.call(I.constant(d), [st.value, arr([id], st.T.Id()), definition], name); } finally { st.building = false; }
    const s = st.status.get(id) || { type: "OK" }; const r = { id, name, status: s.type, message: s.msg || (s.type === "OK" ? "" : s.enum), faulty: s.faulty ? s.faulty.a.map(str) : [] }; const x = I.caught.find((e) => e.trace.length || !get(e.value, "message")); if (x && s.type === "ERROR") r.thrown = x.message + " < " + x.trace.join(" < "); this.log.push(r); return r;
  }
  /** Runs FeatureScript text `function(context, id) {...}` as a feature of the person (std functions, no Junction ones). */
  custom(text, args = {}, id = "P" + this.n++) {
    const st = this.studio, I = this.I, f = this.lambda(text); st.building = true; const snap = st.K.snapshot();
    try { return I.call(f, [st.value, arr([id], st.T.Id()), fromJson(args)], id); } catch (e) { st.K.restore(snap); throw e; } finally { st.building = false; }
  }
  /** The function of a script of the evaluate endpoint: only the standard library is in scope. */
  lambda(text) {
    const n = this.scripts = (this.scripts || 0) + 1, e = parse(text, "script", true); this.scriptAst = { file: "script", version: this.std, imports: [{ path: "onshape/std/common.fs", version: this.std + ".0", at: "script" }], decls: [{ k: "const", name: "script", exported: true, e, at: "script:1" }] };
    const I = this.I, m = I.module("studio/script" + n, "1"); return I.constant(m.own.get("script"));
  }
  /** POST .../featurescript -> { result, notices } */
  evaluate(text, queries = {}) {
    const I = this.I, was = I.notices; I.notices = []; const snap = this.kernel.snapshot(), ops = this.kernel.ops.length;
    try { const v = I.call(this.lambda(text), [this.studio.value, fromJson(queries)], "script"); if (this.kernel.ops.length !== ops) throw new Error("the script changed the Part Studio"); return { result: str(v) !== null ? str(v) : v === undefined ? null : show(v), notices: I.notices.map((n) => n) }; }
    catch (e) { if (!(e instanceof FsThrow)) throw e; return { result: null, notices: [...I.notices, { level: "ERROR", message: e.message, trace: e.trace }] }; }
    finally { I.notices = was; this.kernel.restore(snap); }
  }
  mm(v) { return this.studio.T.len(v); }
  deg(v) { return this.I.op("*", v, this.I.stdConst("units.fs", "degree"), "run", this.I.module("onshape/std/units.fs", this.std)); }
  enumOf(name, value) { const d = this.module.own.get(name); return new FsStr(value, d); }
  bodies(filter = () => true) { return this.kernel.bodies.filter(filter); }
  mark(b) { return b.attrs.get("junction"); }
  /** Bodies of Junction by their key. */
  byKey(key) { return this.kernel.bodies.filter((b) => { const m = this.mark(b); return m && get(m, "k") === key && b.type === "SOLID"; }); }
  query(list) { const T = this.studio.T; return map({ queryType: this.I.enumValue("query.fs", "QueryType", "UNION"), subqueries: arr(list.map((e) => T.query(e))) }, T.Query()); }
}
export { get, map, str, show, FsThrow };
