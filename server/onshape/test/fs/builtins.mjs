// builtins.mjs: the @functions the standard library calls, as far as Junction's features and the edits of the tests
// need them.  One that is not here stops the run by its name (interp.mjs).  Lengths are metres in FeatureScript and
// millimetres in the kernel.
import { FsArr, FsBox, FsBuiltin, FsMap, FsStr, FsThrow, arr, compare, entries, equal, fromJson, get, isUndef, keyText, map, mapOf, show, str } from "./values.mjs";
import { OpError, isUnder } from "./kernel.mjs";

const MM = 1000;
const num = (v, at) => { if (typeof v !== "number") throw new FsThrow(`${show(v)} is not a number`, at); return v; };
const js = (v) => v instanceof FsArr ? v.a.map(js) : str(v) !== null ? str(v) : v;
const tagged = (v, tag) => tag ? (v instanceof FsArr ? new FsArr(v.a, tag) : new FsMap(v.m, tag)) : v;

/** Typed values made for the standard library: vectors with units, planes, lines, queries. */
export class Typed {
  constructor(I) { this.I = I; const t = (f, n) => { let v; return () => v || (v = I.stdType(f, n)); }; this.Vector = t("vector.fs", "Vector"); this.VWU = t("units.fs", "ValueWithUnits"); this.Query = t("query.fs", "Query"); this.Plane = t("surfaceGeometry.fs", "Plane"); this.Cylinder = t("surfaceGeometry.fs", "Cylinder"); this.Line = t("curveGeometry.fs", "Line"); this.Circle = t("curveGeometry.fs", "Circle"); this.CoordSystem = t("coordSystem.fs", "CoordSystem"); this.Id = t("context.fs", "Id"); }
  get lengthUnit() { return this.lu || (this.lu = get(this.I.stdConst("units.fs", "meter"), "unit")); }
  len(mm) { return map({ value: mm / MM, unit: this.lengthUnit }, this.VWU()); }
  point(p) { return arr(p.map((v) => this.len(v)), this.Vector()); }
  dir(d) { const l = Math.hypot(...d); return arr(d.map((v) => v / l), this.Vector()); }
  plane(s) { return map({ origin: this.point(s.p), normal: this.dir(s.n), x: this.dir(s.x) }, this.Plane()); }
  cs(o, x, z) { return map({ origin: this.point(o), xAxis: this.dir(x), zAxis: this.dir(z) }, this.CoordSystem()); }
  query(e) { return map({ queryType: this.I.enumValue("query.fs", "QueryType", "TRANSIENT"), transientId: e.id }, this.Query()); }
  err(status) { return map({ message: new FsStr(status, this.I.std("errorstringenum.gen.fs", "ErrorStringEnum")) }); }
}
const mm = (v, at) => { const n = get(v, "value"); if (typeof n !== "number") throw new FsThrow(`${show(v)} is not a length`, at); return n * MM; };
const vec = (v) => v.a.map((x) => num(x));
const pt = (v, at) => v.a.map((x) => typeof x === "number" ? x * MM : mm(x, at));   // the library strips units here and there
const idOf = (v) => js(v);

/** One Part Studio's context: the kernel with FeatureScript's variables, statuses and queries. */
export class Studio {
  constructor(I, kernel) { this.I = I; this.K = kernel; this.T = new Typed(I); this.vars = new Map(); this.status = new Map(); this.params = new Map(); this.manipulators = new Map(); this.features = []; this.value = new FsBuiltin("Context", this); this.printed = ""; this.queries = 0; }
  fail(e, at, id) { if (e instanceof OpError) { const known = this.I.std("errorstringenum.gen.fs", "ErrorStringEnum").byName.has(e.status); if (id) this.status.set(id.join("|"), { type: "ERROR", msg: e.status }); throw new FsThrow(known ? this.T.err(e.status) : map({ message: "CANNOT_RESOLVE_ENTITIES", customMessage: e.status }), at); } throw e; }

  // ---------------------------------------------------------------- queries
  all() { return this.K.bodies; }
  parts(b, kind) { return kind === "BODY" ? [b] : kind === "FACE" ? b.faces : kind === "EDGE" ? b.edges : kind === undefined ? [b, ...b.faces, ...b.edges] : this.verts(b); }
  verts(b) { if (!b.vertsOf || b.vertsOf !== b.shape) { b.vertsOf = b.shape; b.vertices = b.shape ? this.K.explore(b.shape, "vertex").map((shape) => ({ id: this.K.tid("V"), kind: "vertex", body: b, shape, created: b.created, attrs: new Map() })) : []; } return b.vertices; }
  matches(e, kind) { return kind === undefined || kind === { body: "BODY", face: "FACE", edge: "EDGE", vertex: "VERTEX" }[e.kind]; }
  every(kind) { return this.all().flatMap((b) => this.parts(b, kind)); }
  find(q, at) {
    this.queries++; if (!(q instanceof FsMap)) throw new FsThrow(`${show(q)} is not a query`, at);
    const used = new Set(), out = this.search(q, (k) => { used.add(k); return get(q, k); }, at);
    for (const [k] of entries(q)) if (!used.has(k)) throw new Error(`the field ${show(k)} of the query type ${show(get(q, "queryType"))} is not supported by this interpreter (${at})`);
    return out;
  }
  search(q, g, at) {
    const type = str(g("queryType")), kind = str(g("entityType")) || undefined, sub = () => g("subquery") === undefined ? this.every(undefined) : this.find(g("subquery"), at), seed = () => this.find(g("query"), at);
    if (type === "IMPRINT") { const id = idOf(g("operationId")).slice(0, -1); return g("historyType") && this.all().filter((b) => b.sketch && isUnder(b.created, id)).flatMap((b) => b.faces); }
    if (g("historyType") !== undefined) throw new Error(`the history query ${show(q)} is not supported by this interpreter (${at})`);
    const uniq = (l) => [...new Set(l)], sketchOf = (e) => (e.body || e).sketch;
    switch (type) {
      case "NOTHING": return [];
      case "EVERYTHING": { const t = g("bodyType"); return t === undefined ? this.every(kind) : this.every(kind).filter((e) => t.a.map(str).includes((e.body || e).type)); }
      case "ENTITY_FILTER": return sub().filter((e) => this.matches(e, kind));
      case "TRANSIENT": { const id = g("transientId"), id2 = str(id); for (const b of this.all()) { if (b.id === id2) return [b]; for (const e of [...b.faces, ...b.edges, ...(b.vertices || [])]) if (e.id === id2) return [e]; } return []; }
      case "CREATED_BY": { const id = idOf(g("featureId")); return this.all().flatMap((b) => kind === "BODY" ? (isUnder(b.created, id) ? [b] : []) : this.parts(b, kind).filter((e) => isUnder(e.created, id))); }
      case "UNION": return uniq(g("subqueries").a.flatMap((x) => this.find(x, at)));
      case "INTERSECTION": { const l = g("subqueries").a.map((x) => new Set(this.find(x, at))); return l.length ? [...l[0]].filter((e) => l.every((s) => s.has(e))) : []; }
      case "SUBTRACTION": { const not = new Set(this.find(g("query2"), at)); return this.find(g("query1"), at).filter((e) => !not.has(e)); }
      case "OWNED_BY_PART": { const bodies = new Set(this.find(g("part"), at)); return g("subquery") === undefined ? [...bodies].flatMap((b) => this.parts(b, kind)) : sub().filter((e) => bodies.has(e.body)); }
      case "OWNER_PART": case "OWNER_BODY": return uniq(seed().map((e) => e.body || e));
      case "BODY_TYPE_FILTER": case "BODY_TYPE": { const t = g("bodyType"), types = (t instanceof FsArr ? t.a : t === undefined ? g("bodyTypes").a : [t]).map(str); return sub().filter((e) => types.includes((e.body || e).type)); }
      case "SKETCH_OBJECT_FILTER": { const yes = str(g("sketchObjectFilter")) === "YES"; return sub().filter((e) => !!sketchOf(e) === yes); }
      case "CONSTRUCTION_FILTER": { const yes = str(g("constructionFilter")) === "YES"; return sub().filter(() => !yes); }
      case "MESH_GEOMETRY_FILTER": return str(g("meshGeometryFilter")) === "NO" ? sub() : [];
      case "ACTIVE_SM_FILTER": return str(g("activeSheetMetal")) === "NO" ? sub() : [];
      case "MODIFIABLE_ENTITY_FILTER": return sub();
      case "CONSUMED": return str(g("consumed")) === "NO" ? sub() : [];
      case "COMPOSITE_PART_TYPE_FILTER": case "COMPOSITE_PART_TYPE": return [];
      case "ATTRIBUTE_FILTER": {
        const name = g("name"), exact = g("valueToMatchExactly"), pattern = g("attributePattern");
        return sub().filter((e) => { const v = e.attrs.get(name); if (v === undefined) return false; if (exact !== undefined) return equal(v, exact); if (pattern !== undefined) return v instanceof FsMap && entries(pattern).every(([k, x]) => { const y = v.m.get(keyText(k)); return y && equal(y[1], x); }); return true; });
      }
      case "CAP_ENTITY": { const id = idOf(g("featureId")), t = str(g("capType")); return this.every(kind).filter((e) => e.kind === "face" && isUnder(e.created, id) && e.cap && (t === "EITHER" || e.cap === t)); }
      case "SKETCH_REGION": { const id = idOf(g("featureId")); if (g("filterInnerLoops")) throw new Error(`qSketchRegion with filterInnerLoops is not supported by this interpreter (${at})`); return this.all().filter((b) => b.sketch && isUnder(b.created, id)).flatMap((b) => b.faces); }
      case "GEOMETRY": { const t = str(g("geometryType")); return sub().filter((e) => (e.kind === "face" ? this.K.surface(e).type : e.kind === "edge" ? this.K.curve(e).type : null) === t); }
      case "PLANE_NORMAL": { const n = vec(g("normal")), l = Math.hypot(...n), anti = g("allowAntiparallel") !== false; return sub().filter((e) => { if (e.kind !== "face" || this.K.surface(e).type !== "PLANE") return false; const m = this.K.surface(e).at(0, 0).n, c = (m[0] * n[0] + m[1] * n[1] + m[2] * n[2]) / l; return Math.abs((anti ? Math.abs(c) : c) - 1) < 1e-12; }); }
      case "CONTAINS_POINT": { const p = vec(g("point")).map((v) => v * MM); return sub().filter((e) => e.shape && this.K.touches(e, p)); }
      case "EDGE_ADJACENT": { const s = seed(), out = []; for (const e of s) { if (e.kind === "face") for (const x of e.body.edges) if (x.faces.includes(e)) out.push(...(kind === "EDGE" ? [x] : x.faces.filter((f) => f !== e))); if (e.kind === "edge") out.push(...e.faces); } return uniq(out).filter((e) => this.matches(e, kind)); }
      case "NTH_ELEMENT": { const l = sub(), n = g("n"), i = n < 0 ? l.length + n : n; return l[i] ? [l[i]] : []; }
      case "MATE_CONNECTOR": { const s = new Set(sub()); return this.all().filter((b) => b.owner && s.has(b.owner)); }
      case "PATTERN_INSTANCES": { const id = idOf(g("featureId")), names = js(g("instanceNames")); return this.all().filter((b) => b.instance && isUnder(b.created, id) && names.includes(b.instance)).flatMap((b) => this.parts(b, kind)); }
      default: throw new Error(`the query type ${type} is not supported by this interpreter (${at})`);
    }
  }
  one(q, at, what = "entity") { const l = this.find(q, at); if (!l.length) throw new FsThrow(this.T.err("CANNOT_RESOLVE_ENTITIES"), at); return l[0]; }
  bodiesOf(q, at) { return this.find(q, at).filter((e) => e.kind === "body"); }
}

const S = (c, at) => { if (!(c instanceof FsBuiltin) || c.kind !== "Context") throw new FsThrow("this is not a context", at); return c.o; };
const maths = Object.fromEntries(["sin", "cos", "tan", "asin", "acos", "atan", "sinh", "cosh", "tanh", "asinh", "acosh", "atanh", "exp", "log", "log10", "sqrt", "floor", "ceil"].map((f) => [f, (I, [v], at) => { const r = Math[f](num(v, at)); if (Number.isNaN(r)) throw new FsThrow(`${f}(${v}) is no number`, at); return r; }]));
const matrix = (m) => m.a.map((r) => r instanceof FsArr ? r.a.map((v) => num(v)) : num(r)), fsm = (m) => new FsArr(m.map((r) => Array.isArray(r) ? new FsArr(r) : r));
const mul = (a, b) => typeof a === "number" ? scale(b, a) : typeof b === "number" ? scale(a, b) : Array.isArray(b[0]) ? a.map((r) => b[0].map((_, j) => r.reduce((s, v, k) => s + v * b[k][j], 0))) : a.map((r) => r.reduce((s, v, k) => s + v * b[k], 0));
const scale = (a, n) => a.map((r) => Array.isArray(r) ? r.map((v) => v * n) : r * n), det = (m) => m.length === 1 ? m[0][0] : m[0].reduce((s, v, j) => s + (j % 2 ? -1 : 1) * v * det(m.slice(1).map((r) => r.filter((_, k) => k !== j))), 0);
const inverse = (m) => { const n = m.length, a = m.map((r, i) => [...r, ...r.map((_, j) => i === j ? 1 : 0)]); for (let i = 0; i < n; i++) { let p = i; for (let r = i; r < n; r++) if (Math.abs(a[r][i]) > Math.abs(a[p][i])) p = r; if (Math.abs(a[p][i]) < 1e-14) throw new FsThrow("this matrix has no inverse"); [a[i], a[p]] = [a[p], a[i]]; const d = a[i][i]; a[i] = a[i].map((v) => v / d); for (let r = 0; r < n; r++) if (r !== i) { const f = a[r][i]; a[r] = a[r].map((v, k) => v - f * a[i][k]); } } return a.map((r) => r.slice(n)); };
const regex = (s, flags = "") => new RegExp(s, flags);
const rigid = (tr, at) => { const m = matrix(get(tr, "linear")), t = pt(get(tr, "translation"), at); if (Math.abs(Math.abs(det(m)) - 1) > 1e-9) throw new FsThrow("a transform that scales is not supported by this interpreter", at); return { m, t }; };
const size = (v, at) => v instanceof FsArr ? v.a.length : v instanceof FsMap ? v.m.size : (() => { throw new FsThrow(`a ${show(v)} has no size`, at); })();
const op = (f) => (I, [c, id, d], at) => { const st = S(c, at), i = idOf(id); try { return f(st, i, (k) => get(d, k), at); } catch (e) { st.fail(e, at, i); } };
const curveAt = (st, e, s) => { const c = st.K.curve(e).at(s); return map({ origin: st.T.point(c.p), direction: st.T.dir(c.d) }, st.T.Line()); };

export const builtins = {
  ...maths,
  hypot: (I, [a, b]) => Math.hypot(a, b), atan2: (I, [y, x]) => Math.atan2(y, x), exp2: (I, [v]) => 2 ** v,
  range: (I, [a, b, n]) => { if (n !== undefined) return new FsArr(Array.from({ length: n }, (_, i) => a + (b - a) * i / (n - 1))); const o = []; for (let i = a; i <= b; i++) o.push(i); return new FsArr(o); },
  // containers
  size: (I, [v], at) => size(v, at),
  resize: (I, [a, n, v], at) => { if (!(Number.isInteger(n) && n >= 0)) throw new FsThrow(`an array cannot have the size ${show(n)}`, at); const o = a.a.slice(0, n); while (o.length < n) o.push(v); return new FsArr(o, a.tag); },
  indexOf: (I, [a, v, from]) => { for (let i = from || 0; i < a.a.length; i++) if (equal(a.a[i], v)) return i; return -1; },
  keys: (I, [m]) => new FsArr(entries(m).map((e) => e[0])), values: (I, [m]) => new FsArr(entries(m).map((e) => e[1])),
  concatenateArrays: (I, [l]) => new FsArr(l.a.flatMap((x) => x.a)),
  mergeMaps: (I, [a, b]) => { const m = new Map(a.m); for (const [k, e] of b.m) m.set(k, e); return new FsMap(m, a.tag); },
  intersectMaps: (I, [l]) => { const [f, ...r] = l.a; return new FsMap(new Map([...f.m].filter(([k, e]) => r.every((x) => x.m.has(k) && equal(x.m.get(k)[1], e[1]))))); },
  reverse: (I, [a]) => new FsArr(a.a.slice().reverse(), a.tag),
  subArray: (I, [a, i, j], at) => { if (i < 0 || i > a.a.length || (j !== undefined && (j < i || j > a.a.length))) throw new FsThrow(`subArray(${i}, ${show(j)}) of ${a.a.length}`, at); return new FsArr(a.a.slice(i, j), a.tag); },
  tolerantSort: (I, [v, tol]) => new FsArr(v.a.map((x, i) => [x, i]).sort((p, q) => Math.abs(p[0] - q[0]) <= tol ? p[1] - q[1] : p[0] - q[0]).map((p) => p[1])),
  // strings
  print: (I, [s]) => { I.studio.printed += show(s); }, length: (I, [s]) => str(s).length, substring: (I, [s, i, j], at) => { if (i < 0 || i > s.length || j > s.length) throw new FsThrow(`substring(${i}, ${show(j)}) of "${s}"`, at); return s.slice(i, j); },
  splitIntoCharacters: (I, [s]) => new FsArr([...s]), startsWith: (I, [s, p]) => s.startsWith(p), endsWith: (I, [s, p]) => s.endsWith(p), splitByRegexp: (I, [s, r]) => new FsArr(s.split(regex(r))),
  indexOfString: (I, [s, p, i]) => s.indexOf(p, i || 0), indexOfRegexp: (I, [s, p, i]) => { const n = s.slice(i || 0).search(regex(p)); return n < 0 ? -1 : n + (i || 0); }, repeatString: (I, [s, n]) => s.repeat(n),
  replace: (I, [s, r, to]) => s.replace(regex(r, "g"), to), stringToNumber: (I, [s], at) => { const n = Number(s); if (s.trim() === "" || Number.isNaN(n)) throw new FsThrow(`"${s}" is not a number`, at); return n; },
  match: (I, [s, r]) => { const m = new RegExp("^(?:" + r + ")$").exec(s); return map({ hasMatch: !!m, captures: new FsArr(m ? [...m] : []) }); },
  parseJson: (I, [s], at) => { try { return fromJson(JSON.parse(s)); } catch { throw new FsThrow("this is no JSON", at); } },
  // matrices
  isMatrix: (I, [v]) => v instanceof FsArr && v.a.length > 0 && v.a.every((r) => r instanceof FsArr && r.a.length === v.a[0].a.length && r.a.every((x) => typeof x === "number")),
  matrixIdentity: (I, [n]) => fsm(Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => i === j ? 1 : 0))), matrixMultiply: (I, [a, b]) => fsm(mul(a instanceof FsArr ? matrix(a) : a, b instanceof FsArr ? matrix(b) : b)),
  matrixSum: (I, [a, b]) => { const y = matrix(b); return fsm(matrix(a).map((r, i) => r.map((v, j) => v + y[i][j]))); }, matrixDifference: (I, [a, b]) => { const y = matrix(b); return fsm(matrix(a).map((r, i) => r.map((v, j) => v - y[i][j]))); },
  matrixNegate: (I, [a]) => fsm(scale(matrix(a), -1)), matrixTranspose: (I, [a]) => { const m = matrix(a); return fsm(m[0].map((_, j) => m.map((r) => r[j]))); }, matrixInverse: (I, [a]) => fsm(inverse(matrix(a))), matrixDeterminant: (I, [a]) => det(matrix(a)), matrixSquaredNorm: (I, [a]) => matrix(a).flat().reduce((s, v) => s + v * v, 0),
  normalize: (I, [v], at) => { const x = v.a.map((c) => typeof c === "number" ? c : get(c, "value")), l = Math.hypot(...x); if (l === 0) throw new FsThrow("a vector of no length has no direction", at); return new FsArr(x.map((c) => c / l)); },
  matrixRotation3d: (I, [axis, a]) => { const k = axis.a.map((c) => typeof c === "number" ? c : get(c, "value")), l = Math.hypot(...k), [x, y, z] = k.map((c) => c / l), c = Math.cos(a), s = Math.sin(a), t = 1 - c; return fsm([[t * x * x + c, t * x * y - s * z, t * x * z + s * y], [t * x * y + s * z, t * y * y + c, t * y * z - s * x], [t * x * z - s * y, t * y * z + s * x, t * z * z + c]]); },
  // the context
  isContext: (I, [c]) => c instanceof FsBuiltin && c.kind === "Context", isSketch: (I, [c]) => c instanceof FsBuiltin && c.kind === "Sketch",
  isAtVersionOrLater: () => true, getCurrentVersion: (I) => { const d = I.std("featurescriptversionnumber.gen.fs", "FeatureScriptVersionNumber"); return new FsStr(d.values[d.values.length - 1].name, d); }, getLanguageVersion: (I) => I.stdVersion, isInFeaturePattern: () => false,
  startFeature: (I, [c, id], at) => { const st = S(c, at), k = idOf(id).join("|"); if (st.status.has(k + "#")) throw new FsThrow(`the feature id ${k} is used twice`, at); st.status.set(k + "#", 1); const snap = { ...st.K.snapshot(), vars: new Map(st.vars) }; st.snaps = [...(st.snaps || []), snap]; return map({ depth: st.snaps.length }); },
  endFeature: (I, [c]) => { S(c).snaps.pop(); }, abortFeature: (I, [c]) => { const st = S(c), s = st.snaps.pop(); if (s) { st.K.restore(s); st.vars = s.vars; } },
  recordQuery: () => undefined, setFeatureComputedParameter: (I, [c, id, d]) => { const st = S(c), k = idOf(id)[0]; if (!st.params.has(k)) st.params.set(k, new Map()); st.params.get(k).set(get(d, "name"), get(d, "value")); },
  getRemainderPatternTransform: (I) => I.identity(), getFullPatternTransform: (I) => I.identity(),
  functionGetFeatureStatus: (I, [c, id]) => { const s = S(c).status.get(idOf(id).join("|")) || { type: "OK" }; return map({ statusType: s.type, statusEnum: s.enum || "NO_ERROR", statusMsg: s.msg, faultyParameters: s.faulty }); },
  functionReportFeatureStatus: (I, [c, id, d]) => { const said = str(get(d, "statusMsg")); if (said && (/[^ -~]/.test(said) || said.length > 200)) throw new Error(`a message on a feature is plain ASCII with 200 characters at most: ${said}`); S(c).status.set(idOf(id).join("|"), { type: str(get(d, "statusType")), enum: str(get(d, "statusEnum")) || undefined, msg: str(get(d, "statusMsg")) || undefined, faulty: get(d, "faultyParameters") }); },
  setErrorEntities: () => undefined, clearFeatureStatus: (I, [c, id]) => { S(c).status.delete(idOf(id).join("|")); },
  setVariable: (I, [c, d]) => { const n = get(d, "name"); if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(n)) throw new FsThrow(`"${n}" is not a name for a variable`); S(c).vars.set(n, get(d, "value")); },
  getVariable: (I, [c, d], at) => { const v = S(c).vars, n = get(d, "name"); if (v.has(n)) return v.get(n); if (!d.m.has("sdefaultValue")) throw new FsThrow(`there is no variable ${n}`, at); return get(d, "defaultValue"); },
  addManipulators: (I, [c, id, m]) => { S(c).manipulators.set(idOf(id)[0], m); },
  // attributes and properties
  setAttribute: (I, [c, d], at) => { const st = S(c, at), l = st.find(get(d, "entities"), at); if (!l.length) throw new FsThrow(st.T.err("CANNOT_RESOLVE_ENTITIES"), at); for (const e of l) { const v = get(d, "attribute"), n = get(d, "name"); if (v === undefined) e.attrs.delete(n); else e.attrs.set(n, v); } },
  getAttribute: (I, [c, d], at) => { const st = S(c, at); return st.one(get(d, "entity"), at).attrs.get(get(d, "name")); },
  getAllAttributes: (I, [c, d], at) => map(Object.fromEntries(S(c, at).one(get(d, "entity"), at).attrs)),
  setProperty: (I, [c, d], at) => { const st = S(c, at), l = st.find(get(d, "entities"), at); if (!l.length || l.some((e) => e.kind !== "body")) throw new FsThrow(st.T.err("CANNOT_RESOLVE_ENTITIES"), at); for (const b of l) b.props.set(str(get(d, "propertyType")), get(d, "value")); },
  getProperty: (I, [c, d], at) => { const st = S(c, at); if (st.building) throw new FsThrow("getProperty cannot be called in a feature on its own context", at); return st.one(get(d, "entity"), at).props.get(str(get(d, "propertyType"))); },
  // queries
  evaluateQuery: (I, [c, d], at) => { const st = S(c, at); return new FsArr(st.find(get(d, "query"), at).map((e) => st.T.query(e))); }, evaluateQueryCount: (I, [c, d], at) => S(c, at).find(get(d, "query"), at).length, isQueryEmpty: (I, [c, d], at) => !S(c, at).find(get(d, "query"), at).length, transientIdToString: (I, [t]) => str(t),
  // sketches
  newSketch: (I, [c, id, d], at) => { const st = S(c, at), p = get(d, "sketchPlane"), n = vec(get(p, "normal")), x = vec(get(p, "x")); return new FsBuiltin("Sketch", { st, id: idOf(id), entities: [], names: new Set(), plane: { o: pt(get(p, "origin"), at), n, x, y: [n[1] * x[2] - n[2] * x[1], n[2] * x[0] - n[0] * x[2], n[0] * x[1] - n[1] * x[0]] } }); },
  skLineSegment: (I, [s, name, d], at) => sketchAdd(s, name, at, { a: pt(get(d, "start"), at), b: pt(get(d, "end"), at) }, d), skArc: (I, [s, name, d], at) => sketchAdd(s, name, at, { a: pt(get(d, "start"), at), m: pt(get(d, "mid"), at), b: pt(get(d, "end"), at) }, d), skCircle: (I, [s, name, d], at) => sketchAdd(s, name, at, { c: pt(get(d, "center"), at), r: mm(get(d, "radius"), at) }, d),
  skConstraint: () => undefined,   // the geometry comes solved
  skSolve: (I, [s], at) => { const st = s.o.st; if (s.o.solved) throw new FsThrow("this sketch was solved already", at); s.o.solved = true; try { st.K.solveSketch(s.o); } catch (e) { st.fail(e, at, s.o.id); } },
  // operations
  opExtrude: op((st, id, g, at) => {
    const bound = str(g("endBound")), start = str(g("startBound")), dir = vec(g("direction")); if (g("direction").a.length !== 3) throw new FsThrow("direction must be a 3D vector", at); if (bound !== "BLIND" || (start && start !== "BLIND")) throw new Error(`opExtrude: the bound ${bound} is not supported by this interpreter`);
    const faces = st.find(g("entities"), at); if (faces.some((f) => f.kind !== "face" || st.K.surface(f).type !== "PLANE")) throw new OpError("EXTRUDE_NO_SELECTED_REGION"); st.K.extrude(id, faces, dir, start ? -mm(g("startDepth"), at) : 0, mm(g("endDepth"), at));
  }),
  opBoolean: op((st, id, g, at) => { const tools = st.bodiesOf(g("tools"), at), targets = g("targets") === undefined ? [] : st.bodiesOf(g("targets"), at); st.K.boolean(id, str(g("operationType")), targets, tools, g("keepTools") === true); }),
  opTransform: op((st, id, g, at) => { const { m, t } = rigid(g("transform"), at); st.K.transform(id, st.bodiesOf(g("bodies"), at), m, t); }),
  opPattern: op((st, id, g, at) => { const names = js(g("instanceNames")); if (new Set(names).size !== names.length || names.length !== g("transforms").a.length) throw new OpError("PATTERN_INVALID"); st.K.pattern(id, st.bodiesOf(g("entities"), at), g("transforms").a.map((t) => rigid(t, at)), names); }),
  opDeleteBodies: op((st, id, g, at) => { st.K.remove(id, st.bodiesOf(g("entities"), at)); }),
  opMateConnector: op((st, id, g, at) => { const cs = g("coordSystem"); st.K.connector(id, { o: pt(get(cs, "origin"), at), x: vec(get(cs, "xAxis")), z: vec(get(cs, "zAxis")) }, st.bodiesOf(g("owner"), at)[0]); }),
  opFillet: op((st, id, g, at) => { st.K.fillet(id, st.find(g("entities"), at).filter((e) => e.kind === "edge"), mm(g("radius"), at)); }),
  // measuring
  evBox: (I, [c, d], at) => { const st = S(c, at), l = st.find(get(d, "topology"), at); if (get(d, "cSys") !== undefined && !equal(get(d, "cSys"), I.stdConst("coordSystem.fs", "WORLD_COORD_SYSTEM"))) throw new Error("evBox3d in another frame is not supported by this interpreter"); if (!l.length) throw new FsThrow(st.T.err("CANNOT_RESOLVE_ENTITIES"), at); const [lo, hi] = st.K.box(l.map((e) => e.shape)); return map({ minCorner: st.T.point(lo), maxCorner: st.T.point(hi) }); },
  evPlane: (I, [c, d], at) => { const st = S(c, at), f = st.one(get(d, "face"), at); if (f.kind !== "face" || st.K.surface(f).type !== "PLANE") throw new FsThrow(st.T.err("CANNOT_RESOLVE_PLANE"), at); return st.T.plane(planeOf(st, f)); },
  evFaceTangentPlanes: (I, [c, d], at) => { const st = S(c, at), f = st.one(get(d, "face"), at); if (f.kind !== "face") throw new FsThrow(st.T.err("CANNOT_RESOLVE_ENTITIES"), at); const s = st.K.surface(f), [u0, u1, v0, v1] = s.uv; return new FsArr(get(d, "parameters").a.map((p) => st.T.plane(s.at(u0 + (u1 - u0) * num(p.a[0]), v0 + (v1 - v0) * num(p.a[1]))))); },
  evCurveDefinition: (I, [c, d], at) => { const st = S(c, at), e = st.one(get(d, "edge"), at), k = st.K.curve(e); if (k.type === "LINE") return curveAt(st, e, 0); if (k.type === "CIRCLE") return map({ coordSystem: st.T.cs(k.circle.o, k.circle.x, k.circle.z), radius: st.T.len(k.circle.r) }, st.T.Circle()); return map({ curveType: I.enumValue("curveGeometry.fs", "CurveType", "OTHER") }); },
  evEdgeTangentLines: (I, [c, d], at) => { const st = S(c, at), e = st.one(get(d, "edge"), at); return new FsArr(get(d, "parameters").a.map((s) => curveAt(st, e, num(s)))); },
  evVolume: (I, [c, d], at) => { const st = S(c, at); const v = st.bodiesOf(get(d, "bodies"), at).reduce((s, b) => s + st.K.volume(b.shape), 0) / 1e9; const f = I.stdConst("units.fs", "meter"); return I.op("*", v, I.op("^", f, 3, at, I.module("onshape/std/units.fs", I.stdVersion)), at, I.module("onshape/std/units.fs", I.stdVersion)); },
};
const planeOf = (st, f) => { const s = st.K.surface(f), [u0, u1, v0, v1] = s.uv; return s.at((u0 + u1) / 2, (v0 + v1) / 2); };
function sketchAdd(s, name, at, e, d) {
  const k = s.o; if (k.solved) throw new FsThrow("this sketch was solved already", at); if (!/^[a-zA-Z0-9_.+/-]+$/.test(name)) throw new FsThrow(`the sketch entity id "${name}" has a character that is not allowed`, at); if (k.names.has(name)) throw new FsThrow(`the sketch entity id "${name}" is used twice`, at);
  k.names.add(name); k.entities.push({ name, ...e, construction: get(d, "construction") === true });
}
