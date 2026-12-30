// parse.mjs: FeatureScript source text -> a syntax tree (https://cad.onshape.com/FsDoc/: tokens, syntax, top-level).
// Every node carries `at` ("file:line") so that errors point at the source.
const KEYWORDS = new Set(["annotation", "as", "assert", "break", "case", "catch", "const", "continue", "default", "do", "else", "enum", "export", "false", "for", "function", "if", "import", "in", "is", "new", "operator", "precondition", "predicate", "return", "returns", "silent", "switch", "throw", "true", "try", "type", "typecheck", "undefined", "var", "while", "inf"]);
const PUNCT = ["??=", "||=", "&&=", "=>", "->", "?.", "?[", "??", "::", "==", "!=", "<=", ">=", "&&", "||", "+=", "-=", "*=", "/=", "%=", "^=", "~=", "{", "}", "(", ")", "[", "]", ";", ",", ":", "?", ".", "=", "<", ">", "+", "-", "*", "/", "%", "^", "~", "!", "@"];

export class FsSyntaxError extends Error {}

export function tokenize(text, file) {
  const out = []; let i = 0, line = 1;
  const fail = (m) => { throw new FsSyntaxError(`${file}:${line}: ${m}`); };
  while (i < text.length) {
    const c = text[i];
    if (c === "\n") { line++; i++; continue; }
    if (c === " " || c === "\t" || c === "\r" || c === "\ufeff") { i++; continue; }
    if (c === "/" && text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (c === "/" && text[i + 1] === "*") { const e = text.indexOf("*/", i + 2); if (e < 0) fail("a comment is not closed"); for (let k = i; k < e; k++) if (text[k] === "\n") line++; i = e + 2; continue; }
    if (c === '"' || c === "'") {
      let s = "", k = i + 1;
      for (; ; k++) {
        const d = text[k];
        if (d === undefined || d === "\n") fail("a string is not closed");
        if (d === c) break;
        if (d === "\\") {
          const n = text[++k];
          if (n === "n") s += "\n"; else if (n === "t") s += "\t"; else if (n === "r") s += "\r"; else if (n === "\\" || n === '"' || n === "'" || n === "/") s += n;
          else if (n === "b") s += "\b"; else if (n === "f") s += "\f"; else if (n === "u") { s += String.fromCharCode(parseInt(text.slice(k + 1, k + 5), 16)); k += 4; }
          else fail(`unknown escape \\${n} in a string`);
        } else s += d;
      }
      out.push({ t: "str", v: s, line }); i = k + 1; continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(text[i + 1] || ""))) {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(text.slice(i, i + 60)); out.push({ t: "num", v: Number(m[0]), line }); i += m[0].length;
      if (/[A-Za-z_]/.test(text[i] || "")) fail(`"${m[0]}${text[i]}" is not a number`);
      continue;
    }
    if (/[A-Za-z_]/.test(c)) { let k = i + 1; while (k < text.length && /[A-Za-z0-9_]/.test(text[k])) k++; const w = text.slice(i, k); out.push({ t: KEYWORDS.has(w) ? "kw" : "id", v: w, line }); i = k; continue; }
    const p = PUNCT.find((x) => text.startsWith(x, i)); if (!p) fail(`unexpected character ${JSON.stringify(c)}`);
    out.push({ t: "p", v: p, line }); i += p.length;
  }
  out.push({ t: "eof", v: "end of file", line });
  return out;
}

const BIN = [["??"], ["||"], ["&&"], ["==", "!="], ["<", ">", "<=", ">="], ["~"], ["+", "-"], ["*", "/", "%"]];
const ASSIGN = new Set(["=", "+=", "-=", "*=", "/=", "%=", "^=", "~=", "||=", "&&=", "??="]);

/** Parse a whole module, or (script = true) the one lambda that the evaluate endpoint takes. */
export function parse(text, file, script = false) {
  const T = tokenize(text, file); let i = 0;
  const peek = (k = 0) => T[Math.min(i + k, T.length - 1)], at = (t = peek()) => `${file}:${t.line}`;
  const fail = (m, t = peek()) => { throw new FsSyntaxError(`${at(t)}: ${m}`); };
  const is = (v, k = 0) => { const t = peek(k); return (t.t === "p" || t.t === "kw") && t.v === v; };
  const eat = (v) => is(v) ? T[i++] : null;
  const need = (v) => is(v) ? T[i++] : fail(`expected "${v}" but found "${peek().v}"`);
  const ident = (what = "a name") => peek().t === "id" ? T[i++].v : fail(`expected ${what} but found "${peek().v}"`);
  // `silent` and a few others are ordinary names outside their place
  const nameAfterDot = () => peek().t === "id" || peek().t === "kw" ? T[i++].v : fail(`expected a field name but found "${peek().v}"`);

  function typeRef() { const a = at(); if (eat("undefined")) return { name: "undefined", at: a }; if (eat("function")) return { name: "function", at: a }; const n = ident("a type"); if (eat("::")) return { ns: n, name: ident("a type"), at: a }; return { name: n, at: a }; }
  function params() {
    need("("); const ps = [];
    while (!is(")")) { if (ps.length) need(","); const p = { name: ident("a parameter"), at: at() }; if (eat("is")) p.type = typeRef(); ps.push(p); }
    need(")"); return ps;
  }
  function funcRest(name, a) {   // after the name: parameters, returns, precondition, body
    const fn = { k: "func", name, at: a, params: params() };
    if (eat("returns")) fn.returns = typeRef();
    if (is("precondition")) { i++; fn.pre = statement(); }
    fn.body = block(); return fn;
  }

  // ---------------------------------------------------------------- expressions
  const isLambda = () => {   // at "(": is this the parameter list of (a, b) => ...
    let d = 0, k = i;
    for (; k < T.length; k++) { const t = T[k]; if (t.t === "p") { if (t.v === "(" || t.v === "[" || t.v === "{") d++; else if (t.v === ")" || t.v === "]" || t.v === "}") { d--; if (!d) break; } } }
    const n = T[k + 1]; return !!n && ((n.t === "p" && n.v === "=>") || (n.t === "kw" && n.v === "returns"));
  };
  function lambdaBody(ps, a, returns) {
    need("=>");
    if (is("{")) { const n = peek(1), m = peek(2), map = (n.t === "p" && (n.v === "}" || n.v === "(")) || ((n.t === "str" || n.t === "id" || n.t === "kw") && m.t === "p" && m.v === ":"); if (!map) return { k: "func", name: null, at: a, params: ps, returns, body: block() }; }
    const e = expr(); return { k: "func", name: null, at: a, params: ps, returns, body: { k: "block", at: a, body: [{ k: "return", at: a, e }] } };
  }
  function expr() {
    const a = at();
    if (peek().t === "id" && is("=>", 1)) { const ps = [{ name: T[i++].v, at: a }]; return lambdaBody(ps, a); }
    if (is("(") && isLambda()) { const ps = params(); const r = eat("returns") ? typeRef() : undefined; return lambdaBody(ps, a, r); }
    const c = binary(0);
    if (eat("?")) { const x = expr(); need(":"); const y = expr(); return { k: "cond", at: a, c, x, y }; }
    return c;
  }
  function binary(level) {
    if (level === BIN.length) return unary();
    let l = binary(level + 1);
    for (; ;) {
      const t = peek();
      // `v as Vector * meter` and `m * u ^ -2 as T` both occur in the standard library: as strong as * and /
      if (level === 7 && (is("is") || is("as"))) { i++; l = { k: t.v, at: at(t), e: l, type: typeRef() }; continue; }
      if (t.t === "p" && BIN[level].includes(t.v)) { i++; const r = binary(level + 1); l = { k: "bin", op: t.v, at: at(t), l, r }; continue; }
      return l;
    }
  }
  function unary() {
    const a = at();
    if (eat("-")) return { k: "neg", at: a, e: unary() };
    if (eat("!")) return { k: "not", at: a, e: unary() };
    const b = postfix();
    if (eat("^")) return { k: "bin", op: "^", at: a, l: b, r: unary() };
    return b;
  }
  function args() { need("("); const out = []; while (!is(")")) { if (out.length) need(","); out.push(expr()); } need(")"); return out; }
  function postfix() {
    let e = primary();
    for (; ;) {
      const a = at();
      if (eat(".")) e = { k: "field", at: a, o: e, key: { k: "lit", v: nameAfterDot() } };
      else if (eat("?.")) e = { k: "field", at: a, o: e, key: { k: "lit", v: nameAfterDot() }, safe: true };
      else if (is("[") || is("?[")) { const safe = T[i++].v === "?["; if (eat("]")) e = { k: "deref", at: a, o: e, safe }; else { const key = expr(); need("]"); e = { k: "field", at: a, o: e, key, index: true, safe }; } }
      else if (is("(")) e = { k: "call", at: a, f: e, args: args() };
      else if (eat("->")) { let f = primary(); e = { k: "call", at: a, f, args: [e, ...args()] }; }
      else return e;
    }
  }
  function mapLit() {
    const a = at(); need("{"); const entries = [];
    while (!is("}")) {
      const n = peek(), plain = (n.t === "id" || n.t === "kw" || n.t === "str") && is(":", 1);   // a bare name is a string key
      const k = plain ? { k: "lit", v: T[i++].v } : expr();
      need(":"); entries.push([k, expr()]); if (!eat(",")) break;
    }
    need("}"); return { k: "map", at: a, entries };
  }
  function primary() {
    const t = peek(), a = at();
    if (t.t === "num" || t.t === "str") { i++; return { k: "lit", v: t.v, at: a }; }
    if (t.t === "id") {
      i++;
      if (is("::")) { i++; const n = is("import") ? fail("an import belongs at the top of the file") : ident(); return { k: "name", ns: t.v, name: n, at: a }; }
      return { k: "name", name: t.v, at: a };
    }
    if (eat("(")) { const e = expr(); need(")"); return { k: "paren", at: a, e }; }
    if (is("{")) return mapLit();
    if (eat("[")) { const items = []; while (!is("]")) { items.push(expr()); if (!eat(",")) break; } need("]"); return { k: "array", at: a, items }; }
    if (eat("@")) { const n = ident("a builtin"); return { k: "builtin", name: n, at: a, args: args() }; }
    if (eat("true")) return { k: "lit", v: true, at: a };
    if (eat("false")) return { k: "lit", v: false, at: a };
    if (eat("undefined")) return { k: "lit", v: undefined, at: a };
    if (eat("inf")) return { k: "lit", v: Infinity, at: a };
    if (eat("function")) return funcRest(null, a);
    if (eat("new")) { const n = ident(); if (n !== "box") fail(`"new ${n}" is not known`); const g = args(); if (g.length !== 1) fail("new box takes one value"); return { k: "newbox", at: a, e: g[0] }; }
    if (eat("try")) { const silent = peek().t === "kw" && peek().v === "silent" ? (i++, true) : false; need("("); const e = expr(); need(")"); return { k: "tryexpr", at: a, e, silent }; }
    if (eat("switch")) { need("("); const e = expr(); need(")"); return { k: "switch", at: a, e, cases: mapLit() }; }
    return fail(`unexpected "${t.v}"`);
  }

  // ---------------------------------------------------------------- statements
  function block() { const a = at(); need("{"); const body = []; while (!is("}")) body.push(statement()); need("}"); return { k: "block", at: a, body }; }
  function varDecl(constant) { const a = at(); const n = ident(); const d = { k: "var", at: a, name: n, constant }; if (eat("is")) d.type = typeRef(); if (eat("=")) d.e = expr(); else if (constant) fail(`const ${n} has no value`); if (is(",")) fail("one declaration per statement"); return d; }
  function simple() {   // an expression or an assignment, without its semicolon
    const a = at(), e = expr(), t = peek();
    if (t.t === "p" && ASSIGN.has(t.v)) { i++; if (!["name", "field", "deref"].includes(e.k)) fail("this cannot be assigned to", t); return { k: "assign", at: a, op: t.v, to: e, e: expr() }; }
    return { k: "expr", at: a, e };
  }
  function statement() {
    const t = peek(), a = at();
    if (is("{")) return block();
    if (eat("annotation")) { const ann = mapLit(); const s = statement(); s.annotation = ann; return s; }
    if (eat("var")) { const d = varDecl(false); need(";"); return d; }
    if (eat("const")) { const d = varDecl(true); need(";"); return d; }
    if (eat("if")) { need("("); const c = expr(); need(")"); const x = statement(); const y = eat("else") ? statement() : null; return { k: "if", at: a, c, x, y }; }
    if (eat("while")) { need("("); const c = expr(); need(")"); return { k: "while", at: a, c, body: statement() }; }
    if (eat("for")) {
      need("(");
      if ((is("var") || is("const")) && peek(1).t === "id") {
        let k = 2; if (is("is", 2)) { k = 4; if (T[i + 4].v === "::") k = 6; }
        if (is("in", k)) { i++; const n = ident(); let ty; if (eat("is")) ty = typeRef(); need("in"); const e = expr(); need(")"); return { k: "forin", at: a, value: n, type: ty, e, body: statement() }; }
        if (is(",", 2)) { i++; const n = ident(); need(","); const v = ident(); need("in"); const e = expr(); need(")"); return { k: "forin", at: a, key: n, value: v, e, body: statement() }; }
      }
      if (peek().t === "id" && is("in", 1)) { const n = ident(); need("in"); const e = expr(); need(")"); return { k: "forin", at: a, value: n, outer: true, e, body: statement() }; }
      let init = null, c = null, step = null;
      if (!eat(";")) { init = eat("var") ? varDecl(false) : simple(); need(";"); }
      if (!is(";")) c = expr(); need(";");
      if (!is(")")) step = simple(); need(")");
      return { k: "for", at: a, init, c, step, body: statement() };
    }
    if (eat("return")) { const e = is(";") ? null : expr(); need(";"); return { k: "return", at: a, e }; }
    if (eat("throw")) { const e = is(";") ? null : expr(); need(";"); return { k: "throw", at: a, e }; }
    if (eat("break")) { need(";"); return { k: "break", at: a }; }
    if (eat("continue")) { need(";"); return { k: "continue", at: a }; }
    if (is("try") && !is("(", 1) && !(is("silent", 1) && is("(", 2))) {
      i++; const silent = !!eat("silent"); const body = block(); const s = { k: "try", at: a, silent, body };
      if (eat("catch")) { if (eat("(")) { s.name = ident(); need(")"); } s.handler = block(); }
      return s;
    }
    if (eat(";")) return { k: "block", at: a, body: [] };
    const s = simple(); if (!eat(";")) fail(`expected ";" but found "${peek().v}"`, t.t === "eof" ? t : peek()); return s;
  }

  // ---------------------------------------------------------------- the top level
  if (script) { const f = expr(); if (f.k !== "func") fail("the script must be one function"); eat(";"); if (peek().t !== "eof") fail(`unexpected "${peek().v}" after the function`); return f; }
  const mod = { file, version: null, imports: [], decls: [] };
  if (peek().t === "id" && peek().v === "FeatureScript") { i++; mod.version = T[i++].v; need(";"); }
  while (peek().t !== "eof") {
    const a = at(); let ann = null; if (eat("annotation")) ann = mapLit();
    const exported = !!eat("export");
    if (peek().t === "id" && is("::", 1)) { const ns = T[i].v; i += 2; need("import"); const g = importArgs(); mod.imports.push({ ...g, ns, exported, at: a }); continue; }
    if (eat("import")) { mod.imports.push({ ...importArgs(), exported, at: a }); continue; }
    if (eat("function")) { const n = ident(); mod.decls.push({ ...funcRest(n, a), exported, ann }); continue; }
    if (eat("predicate")) { const n = ident(); const f = { k: "func", predicate: true, name: n, at: a, params: params() }; if (eat("precondition")) f.pre = statement(); f.body = block(); mod.decls.push({ ...f, exported, ann }); continue; }
    if (eat("operator")) { const op = T[i++].v; mod.decls.push({ ...funcRest("operator" + op, a), exported, ann }); continue; }
    if (eat("const")) { const d = varDecl(true); need(";"); mod.decls.push({ ...d, k: "const", exported, ann }); continue; }
    if (eat("enum")) {
      const n = ident(); need("{"); const values = [];
      while (!is("}")) { const va = eat("annotation") ? mapLit() : null; values.push({ name: ident(), ann: va }); if (!eat(",")) break; if (is("}")) fail("no comma after the last value of an enum"); }
      need("}"); mod.decls.push({ k: "enum", name: n, values, exported, ann, at: a }); continue;
    }
    if (eat("type")) { const n = ident(); need("typecheck"); const c = ident(); need(";"); mod.decls.push({ k: "type", name: n, check: c, exported, ann, at: a }); continue; }
    if (eat(";")) continue;
    fail(`unexpected "${peek().v}" at the top level`);
  }
  function importArgs() { need("("); const o = {}; while (!is(")")) { const k = ident(); need(":"); const t = T[i++]; if (t.t !== "str") fail("an import takes strings"); o[k] = t.v; if (!eat(",")) break; } need(")"); need(";"); return o; }
  return mod;
}
