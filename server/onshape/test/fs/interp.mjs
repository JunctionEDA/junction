// interp.mjs: runs FeatureScript.  Modules are compiled to closures; names, overloads (most specific by `is`), type
// tags, preconditions, value semantics, try and boxes follow the language reference (https://cad.onshape.com/FsDoc/).
// Stricter than Onshape on purpose: the typecheck of a type runs at every `as`, every name of our own files is looked
// up even where the code does not pass, and a builtin that is not written here stops everything by name.
import { FsArr, FsBox, FsBuiltin, FsFn, FsMap, FsStr, FsThrow, FsUndef, MissingBuiltin, baseType, entries, equal, isUndef, keyText, show, str, tagOf, withKey } from "./values.mjs";
import { parse } from "./parse.mjs";

const STD_TYPES = new Set(["undefined", "boolean", "number", "string", "array", "map", "box", "builtin", "function"]);
const NEXT = 0, BREAK = 1, CONTINUE = 2, RETURN = 3;
class Frame { constructor(n) { this.s = new Array(n).fill(undefined); this.ret = undefined; } }

export class Interp {
  /** load(path, version) -> { text } | { data: <FeatureScript map for BLOB_DATA> }; builtins: { name: (interp, args, at) => value } */
  constructor({ load, builtins, steps = 4e8 }) { this.load = load; this.builtins = builtins; this.modules = new Map(); this.notices = []; this.stack = []; this.usedModules = new Set(); this.steps = steps; this.calls = new Map(); this.caught = []; this.absent = new Set(); }
  /** A name nobody declares: a mistake of ours, or one of a library file that is not in the test folder. */
  unknown(name, where, at) { if (this.absent.size && where) throw new MissingBuiltin(`${name} is not known in ${where}: it is in a library file the tests do not have (std-fetch.mjs lists them)`); return new FsThrow(`${name} is not known${where ? " in " + where : " here (or it is in a library file that std-fetch.mjs does not get)"}`, at); }

  // ---------------------------------------------------------------- modules
  module(path, version) {
    const id = path.startsWith("onshape/std/") ? path : path + "@" + version; let m = this.modules.get(id); if (m) return m;
    const src = this.load(path, version); if (!src) throw new FsThrow(`import of ${path} (version ${version}) not found`);
    if (src.data) { m = { path, own: new Map([["BLOB_DATA", { k: "const", name: "BLOB_DATA", exported: true, value: src.data, ready: true }]]), imports: [] }; this.modules.set(id, m); return m; }
    const ast = src.ast || parse(src.text, src.name || path);
    m = { path, own: new Map(), imports: [], std: path.startsWith("onshape/std/"), version: ast.version, scope: new Map(), ast };
    this.modules.set(id, m);
    if (!m.std && ast.imports.some((x) => x.version && /^\d+\.0$/.test(x.version) && x.version !== ast.version + ".0")) this.notice("WARNING", `${path}: the standard library's version is not the file's version`);
    for (const d of ast.decls) {
      d.module = m; const had = m.own.get(d.name);
      if (d.k === "func") { d.compiled = null; if (!had) m.own.set(d.name, [d]); else if (Array.isArray(had)) had.push(d); else throw new FsThrow(`${d.at}: ${d.name} is defined twice`); }
      else { if (had) throw new FsThrow(`${d.at}: ${d.name} is defined twice`); m.own.set(d.name, d); }
      if (d.k === "enum") d.byName = new Map(d.values.map((v) => [v.name, new FsStr(v.name, d)]));
    }
    m.imports = ast.imports.map((x) => ({ ...x, get module() { return x.mod || (x.mod = x.interp.module(x.path, x.version || "")); }, }));
    ast.imports.forEach((x) => { x.interp = this; });
    if (!m.std) { for (const x of m.imports) void x.module; for (const d of ast.decls) if (d.k === "func") this.closure(d); }   // our own files are looked through at once, as Onshape does
    return m;
  }
  /** Modules whose exported names `m` gives to those who import it: itself and its `export import`s. */
  exporters(m) {
    if (m.exp) return m.exp; const seen = new Set(), todo = [m];
    while (todo.length) { const x = todo.pop(); if (seen.has(x)) continue; seen.add(x); for (const i of x.imports) if (i.exported && !i.ns) { const y = i.module; if (y) todo.push(y); } }
    return (m.exp = [...seen]);
  }
  /** What a name means in a module: { funcs: [decl] } | { decl } | null. */
  lookup(m, name, ns) {
    const key = ns ? ns + "::" + name : name, hit = m.scope.get(key); if (hit !== undefined) return hit;
    const found = []; const add = (d) => { for (const x of Array.isArray(d) ? d : [d]) if (!found.includes(x)) found.push(x); };
    if (!ns && m.own.has(name)) add(m.own.get(name));
    for (const i of m.imports) {
      if ((i.ns || undefined) !== ns) continue;
      for (const e of this.exporters(i.module)) { const d = e.own.get(name); if (!d) continue; for (const x of Array.isArray(d) ? d : [d]) if (x.exported) { add(x); this.usedModules.add(e.path); } }
    }
    let r = null;
    if (found.length) { if (found.every((d) => d.k === "func")) r = { funcs: found }; else if (found.length === 1) r = { decl: found[0] }; else throw new FsThrow(`${name} means several things in ${m.path}`); }
    m.scope.set(key, r); return r;
  }
  std(file, name) { const m = this.module("onshape/std/" + file, this.stdVersion); const d = m.own.get(name); if (!d) throw new Error(`the standard library has no ${name} in ${file}`); this.usedModules.add(m.path); return d; }
  stdType(file, name) { return this.std(file, name); }
  stdConst(file, name) { return this.constant(this.std(file, name)); }
  stdFn(file, name) { const d = this.std(file, name); return Array.isArray(d) ? new FsFn(name, d.map((x) => this.closure(x))) : this.constant(d); }
  enumValue(file, name, value) { const v = this.std(file, name).byName.get(value); if (!v) throw new Error(`${name} has no ${value}`); return v; }

  constant(d) {
    if (d.ready) return d.value; if (d.busy) throw new FsThrow(`${d.at}: ${d.name} needs itself`);
    d.busy = true; const c = new Compiler(this, d.module), f = c.expr(d.e, c.top()); const v = f(new Frame(c.max)); d.busy = false;
    if (d.type) this.checkType(v, c.type(d.type), d.at, d.name);
    d.value = v; d.ready = true; return v;
  }
  closure(d) { if (!d.compiled) d.compiled = { tpl: new Compiler(this, d.module).func(d, null), captured: [] }; return d.compiled; }

  // ---------------------------------------------------------------- types and calls
  isType(v, t) { return typeof t === "string" ? baseType(v) === t : tagOf(v) === t; }
  checkType(v, t, at, what) { if (!this.isType(v, t)) throw new FsThrow(`${what} is ${tagOf(v) ? tagOf(v).name : baseType(v)}, not ${typeof t === "string" ? t : t.name}`, at); }
  as(v, t, at) {
    if (typeof t === "string") {
      if (baseType(v) !== t) throw new FsThrow(`a ${baseType(v)} cannot be converted with "as ${t}"`, at);
      return v instanceof FsArr ? new FsArr(v.a) : v instanceof FsMap ? new FsMap(v.m) : v instanceof FsStr ? v.s : v instanceof FsUndef ? undefined : v instanceof FsBuiltin ? new FsBuiltin(v.kind, v.o) : v;
    }
    if (t.k === "enum") { const s = str(v), e = s === null ? null : t.byName.get(s); if (!e) throw new FsThrow(`${show(v)} is not a value of ${t.name}`, at); return e; }
    const r = v instanceof FsArr ? new FsArr(v.a, t) : v instanceof FsMap ? new FsMap(v.m, t) : str(v) !== null ? new FsStr(str(v), t) : isUndef(v) ? new FsUndef(t) : v instanceof FsBuiltin ? new FsBuiltin(v.kind, v.o, t) : null;
    if (!r) throw new FsThrow(`a ${baseType(v)} with a type tag is not supported by this interpreter`, at);
    const p = this.lookup(t.module, t.check); if (!p || !p.funcs) throw new FsThrow(`${t.name}: no predicate ${t.check}`, at);
    if (this.call(new FsFn(t.check, p.funcs.map((d) => this.closure(d))), [r], at) !== true) throw new FsThrow(`${show(v).slice(0, 200)} does not pass the typecheck of ${t.name}`, at);
    return r;
  }
  /** Overloads of `name` that the types of the arguments bring along (toString of a type declared elsewhere). */
  byArguments(name, args, known) {
    let out = known;
    for (const a of args) { const t = tagOf(a); if (!t || !t.module) continue; const d = t.module.own.get(name); if (Array.isArray(d)) for (const x of d) if (x.exported && !out.includes(x)) { if (out === known) out = known.slice(); out.push(x); } }
    return out;
  }
  fits(c, args) { const p = c.tpl.params; if (p.length !== args.length) return false; for (let i = 0; i < p.length; i++) if (p[i] && !this.isType(args[i], p[i])) return false; return true; }
  pick(name, cands, args, at) {
    if (cands.length === 1 && this.fits(cands[0], args)) return cands[0];
    const ok = cands.filter((c) => this.fits(c, args));
    if (ok.length === 1) return ok[0];
    const sig = `${name || "function"}(${args.map((a) => tagOf(a) ? tagOf(a).name : baseType(a)).join(", ")})`;
    if (!ok.length) throw new FsThrow(`no overload fits the call ${sig}; there is ${cands.map((c) => "(" + c.tpl.params.map((p) => !p ? "any" : typeof p === "string" ? p : p.name).join(", ") + ")").join(", ")}`, at);
    const rank = (p) => !p ? 0 : typeof p === "string" ? 1 : 2, atLeast = (a, b) => a.tpl.params.every((p, i) => rank(p) >= rank(b.tpl.params[i]));
    const best = ok.filter((c) => ok.every((d) => d === c || (atLeast(c, d) && !atLeast(d, c))));
    if (best.length !== 1) throw new FsThrow(`the call ${sig} fits several overloads`, at);
    return best[0];
  }
  call(f, args, at) {
    if (!(f instanceof FsFn)) throw new FsThrow(`a ${baseType(f)} cannot be called`, at);
    return this.run(this.pick(f.name, f.cands, args, at), args, at, f.name);
  }
  run(c, args, at, name) {
    const t = c.tpl; if (this.stack.length > 900) throw new FsThrow("the calls are nested too deep", at);
    if (--this.steps < 0) throw new Error("the FeatureScript runs too long");
    const f = new Frame(t.slots.max); for (let i = 0; i < args.length; i++) f.s[i] = args[i];
    for (let i = 0; i < t.captures.length; i++) f.s[t.captures[i].to] = c.captured[i];
    this.stack.push(at); if (name) this.calls.set(name, (this.calls.get(name) || 0) + 1);
    try {
      if (t.pre) t.pre(f, name || "function");
      if (t.predicate) return t.body(f) === NEXT;
      const v = t.body(f) === RETURN ? f.ret : undefined;
      if (t.returns) this.checkType(v, t.returns, t.at, `what ${name || "the function"} returns`);
      return v;
    } catch (e) { if (e instanceof FsThrow && e.trace.length < 12) e.trace.push(`${name || "function"} at ${at}`); throw e; }
    finally { this.stack.pop(); }
  }
  notice(level, text) { this.notices.push({ level, message: text }); }

  builtin(name, args, at) {
    const b = this.builtins[name]; if (!b) throw new MissingBuiltin(`@${name} is not written in this interpreter (called at ${at})`);
    const v = b(this, args, at); if (typeof v === "number" && Number.isNaN(v)) throw new FsThrow(`@${name} gave no number`, at); return v;
  }

  // ---------------------------------------------------------------- operators
  op(op, a, b, at, scope) {
    if (typeof a === "number" && typeof b === "number") {
      let r;
      switch (op) { case "+": r = a + b; break; case "-": r = a - b; break; case "*": r = a * b; break; case "/": r = a / b; break; case "^": r = Math.pow(a, b); break; case "%": r = a - Math.floor(a / b) * b; break; case "<": return a < b; default: throw new Error(op); }
      if (Number.isNaN(r)) throw new FsThrow(`${a} ${op} ${b} is no number`, at); return r;
    }
    if (op === "<" && str(a) !== null && str(b) !== null && !tagOf(a) && !tagOf(b)) return a < b;
    const name = "operator" + op, vis = this.lookup(scope, name); let c = this.byArguments(name, [a, b], vis ? vis.funcs : []);
    c = c.map((d) => this.closure(d)).filter((x) => x.tpl.params.length === 2);
    if (!c.length || !c.some((x) => this.fits(x, [a, b]))) throw new FsThrow(`${tagOf(a) ? tagOf(a).name : baseType(a)} ${op} ${tagOf(b) ? tagOf(b).name : baseType(b)} is not defined`, at);
    return this.run(this.pick(name, c, [a, b], at), [a, b], at, name);
  }
  negate(a, at, scope) {
    if (typeof a === "number") return -a;
    const vis = this.lookup(scope, "operator-"); const c = this.byArguments("operator-", [a], vis ? vis.funcs : []).map((d) => this.closure(d)).filter((x) => x.tpl.params.length === 1);
    return this.run(this.pick("operator-", c, [a], at), [a], at, "operator-");
  }

  read(o, key, at, safe) {
    if (o instanceof FsMap) { const e = o.m.get(typeof key === "string" ? "s" + key : keyText(key)); return e ? e[1] : undefined; }
    if (o instanceof FsArr) { if (typeof key !== "number" || !Number.isInteger(key)) throw new FsThrow(`an array has no element ${show(key)}`, at); if (key < 0 || key >= o.a.length) throw new FsThrow(`element ${key} of an array of ${o.a.length}`, at); return o.a[key]; }
    if (isUndef(o) && safe) return undefined;
    throw new FsThrow(`a ${baseType(o)} has no field ${show(key)}`, at);
  }
  write(o, key, v, at) {
    if (o instanceof FsMap) return withKey(o, key, v);
    if (o instanceof FsArr) { if (typeof key !== "number" || !Number.isInteger(key) || key < 0 || key >= o.a.length) throw new FsThrow(`element ${show(key)} of an array of ${o.a.length} cannot be set`, at); const a = o.a.slice(); a[key] = v; return new FsArr(a, o.tag); }
    throw new FsThrow(`a field of a ${baseType(o)} cannot be set`, at);
  }
}

/** One function's local names: where each lives in its frame. */
class Slots { constructor(parent, compiler) { this.parent = parent; this.compiler = compiler; this.max = 0; this.scopes = [new Map()]; this.captures = []; } }

class Compiler {
  constructor(interp, module) { this.I = interp; this.M = module; this.max = 0; }
  top() { return (this.slots = new Slots(null, this)); }
  declare(S, name, at, constant) { const s = S.scopes[S.scopes.length - 1]; if (s.has(name)) throw new FsThrow(`${name} is declared twice`, at); const v = { slot: S.max++, constant }; s.set(name, v); this.max = Math.max(this.max, S.max); return v; }
  find(S, name) {
    for (let i = S.scopes.length - 1; i >= 0; i--) { const v = S.scopes[i].get(name); if (v) return v; }
    if (!S.parent) return null;
    const out = this.find(S.parent, name); if (!out) return null;
    const v = { slot: S.max++, constant: true, captured: true }; S.captures.push({ from: out.slot, to: v.slot }); S.scopes[0].set(name, v); return v;   // a lambda holds copies
  }
  type(t) {
    if (!t.ns && STD_TYPES.has(t.name)) return t.name;
    const r = this.I.lookup(this.M, t.name, t.ns); if (!r || !r.decl || (r.decl.k !== "type" && r.decl.k !== "enum")) throw this.M.std ? I_unknown(this.I, t, this.M) : new FsThrow(`unknown type ${t.name}`, t.at); return r.decl;
  }
  func(d, parent) {
    const S = new Slots(parent, this), was = this.slots; this.slots = S;
    for (const p of d.params) this.declare(S, p.name, p.at, false);
    const tpl = { params: d.params.map((p) => p.type ? this.type(p.type) : null), slots: S, captures: S.captures, at: d.at, predicate: !!d.predicate, returns: d.returns ? this.type(d.returns) : null };
    if (d.pre) { const p = this.stmt(d.pre, S, true); tpl.pre = (f, name) => { if (p(f) !== NEXT) throw new FsThrow(`the precondition of ${name} is not met: ${f.failed || d.at}`, d.at); }; }
    tpl.body = this.stmt(d.body, S, !!d.predicate); this.slots = was; return tpl;
  }

  // ---------------------------------------------------------------- statements; check = every expression must be true
  stmt(n, S, check) {
    const I = this.I;
    switch (n.k) {
      case "block": { S.scopes.push(new Map()); const b = n.body.map((s) => this.stmt(s, S, check)); S.scopes.pop(); const l = b.length; if (l === 1) return b[0]; return (f) => { for (let i = 0; i < l; i++) { const r = b[i](f); if (r) return r; } return NEXT; }; }
      case "var": { const e = n.e ? this.expr(n.e, S) : () => undefined, t = n.type ? this.type(n.type) : null, v = this.declare(S, n.name, n.at, n.constant), s = v.slot; if (t) return (f) => { const x = e(f); if (n.e || !isUndef(x)) I.checkType(x, t, n.at, n.name); f.s[s] = x; return NEXT; }; return (f) => { f.s[s] = e(f); return NEXT; }; }
      case "expr": { const e = this.expr(n.e, S); if (!check) return (f) => { e(f); return NEXT; }; return (f) => { const v = e(f); if (v === true) return NEXT; if (v !== false && v !== undefined) throw new FsThrow(`a condition gives ${show(v)}, not true or false`, n.at); f.failed = n.at; return BREAK; }; }
      case "assign": { const set = this.target(n.to, S), e = this.expr(n.e, S); if (n.op === "=") return (f) => { const v = e(f); set(f, () => v); return NEXT; }; const op = n.op.slice(0, -1); return (f) => { set(f, (old) => op === "??" ? (isUndef(old) ? e(f) : old) : op === "||" ? this.bool(old, n.at) || this.bool(e(f), n.at) : op === "&&" ? this.bool(old, n.at) && this.bool(e(f), n.at) : op === "~" ? this.concat(old, e(f), n.at) : I.op(op, old, e(f), n.at, this.M)); return NEXT; }; }
      case "if": { const c = this.expr(n.c, S), x = this.scoped(n.x, S, check), y = n.y ? this.scoped(n.y, S, check) : null; return (f) => this.bool(c(f), n.at) ? x(f) : y ? y(f) : NEXT; }
      case "while": { const c = this.expr(n.c, S), b = this.scoped(n.body, S, check); return (f) => { while (this.bool(c(f), n.at)) { if (--I.steps < 0) throw new Error("the FeatureScript runs too long"); const r = b(f); if (r === BREAK) return check ? BREAK : NEXT; if (r === RETURN) return r; } return NEXT; }; }
      case "for": {
        S.scopes.push(new Map()); const i = n.init ? this.stmt(n.init, S, false) : null, c = n.c ? this.expr(n.c, S) : null, st = n.step ? this.stmt(n.step, S, false) : null, b = this.scoped(n.body, S, check); S.scopes.pop();
        return (f) => { if (i) i(f); while (!c || this.bool(c(f), n.at)) { if (--I.steps < 0) throw new Error("the FeatureScript runs too long"); const r = b(f); if (r === BREAK) return check ? BREAK : NEXT; if (r === RETURN) return r; if (st) st(f); } return NEXT; };
      }
      case "forin": {
        const e = this.expr(n.e, S); S.scopes.push(new Map());
        const k = n.key ? this.declare(S, n.key, n.at, false).slot : -1, v = n.outer ? this.find(S, n.value).slot : this.declare(S, n.value, n.at, false).slot, b = this.scoped(n.body, S, check); S.scopes.pop();
        return (f) => {
          const c = e(f); let list; if (c instanceof FsArr) list = c.a.map((x, i) => [i, x]); else if (c instanceof FsMap) list = entries(c); else throw new FsThrow(`a ${baseType(c)} cannot be gone through with for`, n.at);
          const isMap = c instanceof FsMap;
          for (const [i, x] of list) { if (k >= 0) { f.s[k] = i; f.s[v] = x; } else f.s[v] = isMap ? new FsMap(new Map([["skey", ["key", i]], ...(x === undefined ? [] : [["svalue", ["value", x]]])])) : x; const r = b(f); if (r === BREAK) return check ? BREAK : NEXT; if (r === RETURN) return r; }
          return NEXT;
        };
      }
      case "return": { const e = n.e ? this.expr(n.e, S) : () => undefined; return (f) => { f.ret = e(f); return RETURN; }; }
      case "throw": { const e = n.e ? this.expr(n.e, S) : () => undefined; return (f) => { throw new FsThrow(e(f), n.at); }; }
      case "break": return () => BREAK;
      case "continue": return () => CONTINUE;
      case "try": {
        const b = this.scoped(n.body, S, check); let h = null, v = -1;
        if (n.handler) { S.scopes.push(new Map()); if (n.name) v = this.declare(S, n.name, n.at, false).slot; h = this.scoped(n.handler, S, check); S.scopes.pop(); }
        return (f) => { const deep = I.stack.length; try { return b(f); } catch (e) { const x = caught(e); I.stack.length = deep; if (!n.silent) I.caught.push(x); if (!h) { if (!n.silent) I.notice("WARNING", x.message); return NEXT; } if (v >= 0) f.s[v] = x.value; return h(f); } };
      }
      default: throw new Error("statement " + n.k);
    }
  }
  scoped(n, S, check) { S.scopes.push(new Map()); const s = this.stmt(n, S, check); S.scopes.pop(); return s; }
  bool(v, at) { if (v === true || v === false) return v; throw new FsThrow(`a condition gives ${show(v)}, not true or false`, at); }
  concat(a, b, at) { const s = (v) => { if (v instanceof FsFn || v instanceof FsBox) throw new FsThrow(`a ${baseType(v)} in a text`, at); return show(v); }; return s(a) + s(b); }
  target(n, S) {
    const I = this.I;
    if (n.k === "name") { const v = this.find(S, n.name); if (!v) throw new FsThrow(`${n.name} is not a variable here`, n.at); if (v.constant) throw new FsThrow(v.captured ? `${n.name} belongs to the function around this one: use a box` : `${n.name} is a const`, n.at); return (f, fn) => { f.s[v.slot] = fn(f.s[v.slot]); }; }
    if (n.k === "field") { const o = this.target(n.o, S), k = this.expr(n.key, S); return (f, fn) => { const key = k(f); o(f, (old) => I.write(old, key, fn(isUndef(old) ? undefined : old instanceof FsMap ? I.read(old, key, n.at) : I.read(old, key, n.at)), n.at)); }; }
    if (n.k === "deref") { const o = this.expr(n.o, S); return (f, fn) => { const b = o(f); if (!(b instanceof FsBox)) throw new FsThrow(`a ${baseType(b)} is not a box`, n.at); b.v = fn(b.v); }; }
    if (n.k === "paren") return this.target(n.e, S);
    throw new FsThrow("this cannot be assigned to", n.at);
  }

  // ---------------------------------------------------------------- expressions
  expr(n, S) {
    const I = this.I, M = this.M;
    switch (n.k) {
      case "lit": { const v = n.v; return () => v; }
      case "paren": return this.expr(n.e, S);
      case "name": return this.name(n, S);
      case "map": { const es = n.entries.map(([k, v]) => [this.expr(k, S), this.expr(v, S)]); return (f) => { const m = new Map(); for (const [k, v] of es) { const key = k(f), x = v(f); const t = keyText(key); if (x === undefined) m.delete(t); else m.set(t, [key, x]); } return new FsMap(m); }; }
      case "array": { const es = n.items.map((e) => this.expr(e, S)); return (f) => new FsArr(es.map((e) => e(f))); }
      case "cond": { const c = this.expr(n.c, S), x = this.expr(n.x, S), y = this.expr(n.y, S); return (f) => this.bool(c(f), n.at) ? x(f) : y(f); }
      case "not": { const e = this.expr(n.e, S); return (f) => !this.bool(e(f), n.at); }
      case "neg": { const e = this.expr(n.e, S); return (f) => I.negate(e(f), n.at, M); }
      case "is": { const e = this.expr(n.e, S), t = this.type(n.type); return (f) => I.isType(e(f), t); }
      case "as": { const e = this.expr(n.e, S), t = this.type(n.type); return (f) => I.as(e(f), t, n.at); }
      case "newbox": { const e = this.expr(n.e, S); return (f) => new FsBox(e(f)); }
      case "deref": { const o = this.expr(n.o, S); return (f) => { const b = o(f); if (n.safe && isUndef(b)) return undefined; if (!(b instanceof FsBox)) throw new FsThrow(`a ${baseType(b)} is not a box`, n.at); return b.v; }; }
      case "field": {
        const o = n.o;
        if (o.k === "name" && n.key.k === "lit" && !(!o.ns && this.find(S, o.name))) { const r = I.lookup(M, o.name, o.ns); if (r && r.decl && r.decl.k === "enum") { const v = r.decl.byName.get(n.key.v); if (!v) throw new FsThrow(`${o.name} has no value ${n.key.v}`, n.at); return () => v; } }
        const e = this.expr(o, S), k = this.expr(n.key, S); return (f) => { const x = e(f); if (n.safe && isUndef(x)) return undefined; return I.read(x, k(f), n.at, n.safe); };
      }
      case "bin": return this.bin(n, S);
      case "tryexpr": { const e = this.expr(n.e, S); return (f) => { const deep = I.stack.length; try { return e(f); } catch (x) { const c = caught(x); I.stack.length = deep; if (!n.silent) I.notice("WARNING", c.message); return undefined; } }; }
      case "switch": { const e = this.expr(n.e, S), c = this.expr(n.cases, S); return (f) => { const v = e(f); const m = c(f).m.get(keyText(v)); return m ? m[1] : undefined; }; }
      case "func": { const tpl = this.func(n, S); return (f) => new FsFn(null, [{ tpl, captured: tpl.captures.map((c) => f.s[c.from]) }]); }
      case "builtin": { const a = n.args.map((x) => this.expr(x, S)), name = n.name; return (f) => I.builtin(name, a.map((x) => x(f)), n.at); }
      case "call": {
        const a = n.args.map((x) => this.expr(x, S)), fn = n.f;
        if (fn.k === "name" && !(!fn.ns && this.find(S, fn.name))) {
          const r = I.lookup(M, fn.name, fn.ns);
          if (r && r.funcs) {
            const cs = r.funcs; let made = null;
            return (f) => {
              const v = a.map((x) => x(f)); let c = made || (made = cs.map((d) => I.closure(d)));
              if (M.std) { const more = I.byArguments(fn.name, v, cs); if (more !== cs) c = more.map((d) => I.closure(d)); }
              return I.run(I.pick(fn.name, c, v, n.at), v, n.at, fn.name);
            };
          }
          if (!r) { if (!M.std) throw I.unknown(fn.name, null, n.at); return () => { throw I.unknown(fn.name, M.path, n.at); }; }
        }
        const e = this.expr(fn, S), nm = fn.k === "name" ? fn.name : null; return (f) => { const g = e(f), v = a.map((x) => x(f)); if (g instanceof FsFn && nm) return I.run(I.pick(nm, g.cands, v, n.at), v, n.at, nm); return I.call(g, v, n.at); };
      }
      default: throw new Error("expression " + n.k);
    }
  }
  name(n, S) {
    const I = this.I, M = this.M;
    if (!n.ns) { const v = this.find(S, n.name); if (v) { const s = v.slot; return (f) => f.s[s]; } }
    const r = I.lookup(M, n.name, n.ns);
    if (!r) { if (M.std) return () => { throw I.unknown(n.name, M.path, n.at); }; throw I.unknown(n.name, null, n.at); }
    if (r.funcs) return () => new FsFn(n.name, r.funcs.map((d) => I.closure(d)));
    if (r.decl.k === "const") return () => I.constant(r.decl);
    if (r.decl.k === "enum") return () => new FsMap(new Map(r.decl.values.map((v) => ["s" + v.name, [v.name, r.decl.byName.get(v.name)]])));   // ErrorStringEnum[name]
    throw new FsThrow(`${n.name} is a type, not a value`, n.at);
  }
  bin(n, S) {
    const I = this.I, M = this.M, l = this.expr(n.l, S), r = this.expr(n.r, S), at = n.at;
    switch (n.op) {
      case "&&": return (f) => this.bool(l(f), at) && this.bool(r(f), at);
      case "||": return (f) => this.bool(l(f), at) || this.bool(r(f), at);
      case "??": return (f) => { const v = l(f); return isUndef(v) ? r(f) : v; };
      case "==": return (f) => equal(l(f), r(f));
      case "!=": return (f) => !equal(l(f), r(f));
      case "~": return (f) => { const a = l(f); return this.concat(a, r(f), at); };
      case "<": return (f) => { const a = l(f); return I.op("<", a, r(f), at, M); };
      case ">": return (f) => { const a = l(f), b = r(f); return I.op("<", b, a, at, M); };
      case "<=": return (f) => { const a = l(f), b = r(f); return !I.op("<", b, a, at, M); };
      case ">=": return (f) => { const a = l(f), b = r(f); return !I.op("<", a, b, at, M); };
      default: { const op = n.op; return (f) => { const a = l(f); return I.op(op, a, r(f), at, M); }; }
    }
  }
}
const I_unknown = (I, t, M) => { try { return I.unknown(t.name, M.path, t.at); } catch (e) { return e; } };
function caught(e) { if (e instanceof FsThrow) return e; if (e instanceof RangeError && /call stack/i.test(e.message)) return new FsThrow("the calls are nested too deep"); throw e; }
