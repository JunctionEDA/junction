// values.mjs: FeatureScript's values.  undefined, booleans, numbers and untagged strings are JavaScript's own; the
// rest are the classes below.  Arrays and maps are never changed in place (an assignment makes a new one), which is
// FeatureScript's value semantics; only a box is shared.  Equality and the order of map keys look at type tags too.
export class FsArr { constructor(a, tag = null) { this.a = a; this.tag = tag; } }
export class FsMap { constructor(m, tag = null) { this.m = m; this.tag = tag; this.sorted = null; } }   // Map: key text -> [key, value]
export class FsStr { constructor(s, tag) { this.s = s; this.tag = tag; } }                               // a string with a tag: every enum value
export class FsUndef { constructor(tag) { this.tag = tag; } }
export class FsBox { constructor(v) { this.v = v; } }
export class FsBuiltin { constructor(kind, o, tag = null) { this.kind = kind; this.o = o; this.tag = tag; } }  // a Context, a Sketch
export class FsFn { constructor(name, cands) { this.name = name; this.cands = cands; } }

/** What FeatureScript code can catch.  Everything else (a missing builtin, a bug in here) goes through every try. */
export class FsThrow extends Error {
  constructor(value, at) { super(describe(value) + (at ? ` (${at})` : "")); this.value = value; this.at = at; this.trace = []; }
}
export class MissingBuiltin extends Error {}

export const isUndef = (v) => v === undefined || v instanceof FsUndef;
export const str = (v) => typeof v === "string" ? v : v instanceof FsStr ? v.s : null;
export const tagOf = (v) => v && typeof v === "object" ? v.tag || null : null;
export function baseType(v) {
  if (v === undefined || v instanceof FsUndef) return "undefined";
  if (typeof v === "boolean" || typeof v === "number" || typeof v === "string") return typeof v;
  if (v instanceof FsStr) return "string"; if (v instanceof FsArr) return "array"; if (v instanceof FsMap) return "map"; if (v instanceof FsBox) return "box"; if (v instanceof FsFn) return "function"; if (v instanceof FsBuiltin) return "builtin";
  throw new Error("not a FeatureScript value: " + Object.prototype.toString.call(v));
}

/** Text that is the same for equal values: the key a map stores a value under. */
export function keyText(v) {
  if (typeof v === "string") return "s" + v;
  if (typeof v === "number") return "n" + (v === 0 ? 0 : v);
  if (typeof v === "boolean") return "b" + v;
  if (isUndef(v)) return "u";
  if (v instanceof FsStr) return "t" + v.tag.name + ":" + v.s;
  const t = v.tag ? v.tag.name + ":" : "";
  if (v instanceof FsArr) return "a" + t + "[" + v.a.map((x) => { const k = keyText(x); return k.length + k; }).join("") + "]";
  if (v instanceof FsMap) return "m" + t + "{" + entries(v).map(([k, x]) => { const a = keyText(k), b = keyText(x); return a.length + a + b.length + b; }).join("") + "}";
  throw new FsThrow(`a ${baseType(v)} cannot be a key`);
}

const RANK = { undefined: 0, boolean: 1, number: 2, string: 3, array: 4, map: 5, box: 6, builtin: 7, function: 8 };
/** The total order of values: what `for (var k, v in map)` follows. */
export function compare(a, b) {
  const ra = RANK[baseType(a)], rb = RANK[baseType(b)]; if (ra !== rb) return ra - rb;
  const ta = tagOf(a), tb = tagOf(b); if (ta !== tb) return (ta ? ta.name : "") < (tb ? tb.name : "") ? -1 : 1;
  if (typeof a === "number" || typeof a === "boolean") return Number(a) - Number(b);
  if (ra === 3) { if (ta && ta.values) return ta.values.findIndex((v) => v.name === a.s) - ta.values.findIndex((v) => v.name === b.s); const x = str(a), y = str(b); return x < y ? -1 : x > y ? 1 : 0; }
  if (a instanceof FsArr) { for (let i = 0; i < a.a.length && i < b.a.length; i++) { const c = compare(a.a[i], b.a[i]); if (c) return c; } return a.a.length - b.a.length; }
  if (a instanceof FsMap) { const x = entries(a), y = entries(b); for (let i = 0; i < x.length && i < y.length; i++) { const c = compare(x[i][0], y[i][0]) || compare(x[i][1], y[i][1]); if (c) return c; } return x.length - y.length; }
  return 0;
}
/** A map's [key, value] pairs in FeatureScript's order. */
export function entries(m) { if (!m.sorted) m.sorted = [...m.m.values()].sort((p, q) => typeof p[0] === "string" && typeof q[0] === "string" ? (p[0] < q[0] ? -1 : p[0] > q[0] ? 1 : 0) : compare(p[0], q[0])); return m.sorted; }

export function equal(a, b) {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return isUndef(a) && isUndef(b) && tagOf(a) === tagOf(b);
  if (tagOf(a) !== tagOf(b)) return false;
  if (a instanceof FsStr) return b instanceof FsStr && a.s === b.s;
  if (a instanceof FsUndef) return b instanceof FsUndef;
  if (a instanceof FsArr) return b instanceof FsArr && a.a.length === b.a.length && a.a.every((x, i) => equal(x, b.a[i]));
  if (a instanceof FsMap) { if (!(b instanceof FsMap) || a.m.size !== b.m.size) return false; for (const [k, e] of a.m) { const f = b.m.get(k); if (!f || !equal(e[1], f[1])) return false; } return true; }
  return false;
}

// ---- making and reading maps from JavaScript
export const arr = (a, tag) => new FsArr(a, tag || null);
export function map(o, tag) { const m = new Map(); for (const k in o) if (o[k] !== undefined) m.set("s" + k, [k, o[k]]); return new FsMap(m, tag || null); }
export function mapOf(pairs, tag) { const m = new Map(); for (const [k, v] of pairs) if (v !== undefined) m.set(keyText(k), [k, v]); return new FsMap(m, tag || null); }
/** A field of a map by its name (undefined when it is not there or `m` is no map). */
export const get = (m, name) => { if (!(m instanceof FsMap)) return undefined; const e = m.m.get("s" + name); return e ? e[1] : undefined; };
export function withKey(m, key, value) {
  const n = new Map(m.m), k = keyText(key); if (value === undefined) n.delete(k); else n.set(k, [key, value]);
  return new FsMap(n, m.tag);
}
/** JSON (a file tab's jsonData) as values: null is undefined. */
export function fromJson(v) {
  if (v === null || v === undefined) return undefined; if (Array.isArray(v)) return new FsArr(v.map(fromJson));
  if (typeof v === "object") { const m = new Map(); for (const k in v) { const x = fromJson(v[k]); if (x !== undefined) m.set("s" + k, [k, x]); } return new FsMap(m); }
  return v;
}

/** A value as `"" ~ value` shows it. */
export function show(v) {
  if (typeof v === "string") return v; if (typeof v === "number") return v === Infinity ? "inf" : v === -Infinity ? "-inf" : String(v); if (typeof v === "boolean") return String(v);
  if (isUndef(v)) return "undefined"; if (v instanceof FsStr) return v.s;
  if (v instanceof FsArr) return "[ " + v.a.map(show).join(" , ") + " ]" + (v.tag ? " as " + v.tag.name : "");
  if (v instanceof FsMap) return "{ " + entries(v).map(([k, x]) => show(k) + " : " + show(x)).join(" , ") + " }" + (v.tag ? " as " + v.tag.name : "");
  return "<" + baseType(v) + ">";
}
function describe(v) { const m = get(v, "message"); if (m === undefined) return show(v); const c = get(v, "customMessage"); return show(m) + (c === undefined ? "" : ": " + show(c)); }
