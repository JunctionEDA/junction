// Node test for the order of React hooks in the web client's components (server/web/**/*.tsx and the .ts files
// that define hooks).  React needs every render of a component to call the same hooks in the same order: a hook
// after an early return, or inside an `if`, a loop or one arm of `a ? b : c`, throws "Rendered more hooks than
// during the previous render" the first time the condition changes, and takes the whole editor down with it
// (the Variables panel did that to every part studio).  The type checker does not see it and the page only
// fails once the state changes, so it is looked for here, in the source, with the TypeScript parser.
//
// What counts: in a function whose name starts with a capital letter or with `use` (a component or a hook),
// a call of `useSomething(...)` that is not inside a nested function and
//   - comes after a statement of the function's body that may return (an early return), or
//   - sits inside an if, a loop, a switch, a try's catch, `? :`, or the right-hand side of && || ??.
// A file may answer a finding it means with `// hook-order-ok: <why>` on the line of the call.
// Run: node server/static/tests/react-hook-order.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const server = path.join(__dirname, "..", "..");
const ts = require(path.join(server, "node_modules", "typescript"));

const isHookName = (name) => /^use[A-Z0-9]/.test(name);
const isComponentName = (name) => /^[A-Z]/.test(name) || isHookName(name);
const isFunction = (n) => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n) || ts.isConstructorDeclaration(n);

/** The name a function is known by: its own, or the variable or property it is assigned to (through memo(...), forwardRef(...)). */
function nameOf(fn) {
  if (fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  let p = fn.parent;
  while (p && (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || (ts.isCallExpression(p) && p.arguments.includes(fn) && /(^|\.)(memo|forwardRef)$/.test(p.expression.getText())))) { fn = p; p = p.parent; }
  if (p && ts.isVariableDeclaration(p) && p.initializer === fn && ts.isIdentifier(p.name)) return p.name.text;
  return "";
}

/** The hook a call calls, or "". */
function hookOf(call) {
  const e = call.expression;
  if (ts.isIdentifier(e)) return isHookName(e.text) ? e.text : "";
  if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && /^React$/.test(e.expression.text)) return isHookName(e.name.text) ? e.name.text : "";
  return "";
}

/** Does this statement hold a `return` of the function it is in (not of a function nested in it)? */
function mayReturn(node) {
  let found = false;
  const walk = (n) => { if (found || isFunction(n)) return; if (ts.isReturnStatement(n)) { found = true; return; } ts.forEachChild(n, walk); };
  walk(node);
  return found;
}

/** The findings of one source file. */
function findingsOf(file, text) {
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const lines = text.split("\n");
  const out = [];
  const report = (call, hook, fn, why) => {
    const { line } = src.getLineAndCharacterOfPosition(call.getStart());
    if (/hook-order-ok:/.test(lines[line])) return;
    out.push(`${path.relative(server, file)}:${line + 1}  ${hook} in ${fn} ${why}`);
  };
  const component = (fn, name) => {
    if (!fn.body || !ts.isBlock(fn.body)) return;   // an arrow with an expression body has no statement before its hooks
    let returned = false;
    // `conditional`: why a hook here would not run on every render, or ""
    const walk = (n, conditional) => {
      if (isFunction(n)) return;
      if (ts.isCallExpression(n)) {
        const hook = hookOf(n);
        if (hook) { if (returned) report(n, hook, name, "is called after an early return"); else if (conditional) report(n, hook, name, `is called ${conditional}`); }
      }
      if (ts.isIfStatement(n)) { walk(n.expression, conditional); walk(n.thenStatement, "inside an if"); if (n.elseStatement) walk(n.elseStatement, "inside an else"); return; }
      if (ts.isConditionalExpression(n)) { walk(n.condition, conditional); walk(n.whenTrue, "in one arm of ? :"); walk(n.whenFalse, "in one arm of ? :"); return; }
      if (ts.isBinaryExpression(n) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(n.operatorToken.kind)) { walk(n.left, conditional); walk(n.right, "on the right of && || ??"); return; }
      if (ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n)) { ts.forEachChild(n, (c) => walk(c, "inside a loop")); return; }
      if (ts.isSwitchStatement(n)) { walk(n.expression, conditional); ts.forEachChild(n.caseBlock, (c) => walk(c, "inside a switch")); return; }
      if (ts.isCatchClause(n)) { ts.forEachChild(n, (c) => walk(c, "inside a catch")); return; }
      ts.forEachChild(n, (c) => walk(c, conditional));
    };
    for (const st of fn.body.statements) {
      walk(st, "");
      if (!ts.isReturnStatement(st) && mayReturn(st)) returned = true;
    }
  };
  const visit = (n) => {
    if (isFunction(n)) { const name = nameOf(n); if (name && isComponentName(name)) component(n, name); }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return out;
}

function sources(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "generated") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sources(p, out);
    else if (/\.tsx$/.test(e.name) || (/\.ts$/.test(e.name) && !/\.d\.ts$/.test(e.name))) out.push(p);
  }
  return out;
}

test("the checker finds a hook after an early return, in a condition and in a loop, and leaves sound code alone", () => {
  const bad = `
    export function Panel({ studio }) {
      const a = useStudio(studio, (s) => s.a);
      if (!a) return null;
      const b = useMemo(() => a.length, [a]);
      return <p>{b}</p>;
    }
    const Row = memo(function Row({ on }) { if (on) { useEffect(() => {}, []); } const x = on ? useRef(0) : null; for (const i of [1]) useState(i); return null; });
    function useThing(k) { const v = k && useContext(Ctx); return v; }`;
  const found = findingsOf("bad.tsx", bad);
  assert.equal(found.length, 5, found.join("\n"));
  assert.match(found[0], /useMemo in Panel is called after an early return/);
  assert.match(found[1], /useEffect in Row is called inside an if/);
  assert.match(found[2], /useRef in Row is called in one arm of \? :/);
  assert.match(found[3], /useState in Row is called inside a loop/);
  assert.match(found[4], /useContext in useThing is called on the right of/);
  const good = `
    export function Panel({ studio }) {
      const a = useStudio(studio, (s) => s.a);
      const b = useMemo(() => (a ? a.length : 0), [a]);
      useEffect(() => { if (!a) return; const t = setTimeout(() => {}, 1); return () => clearTimeout(t); }, [a]);
      if (!a) return null;
      const rows = a.map((x) => { const use = () => x; return use(); });
      return <p onClick={() => { if (b) helper(); }}>{rows}</p>;
    }
    function helper() { if (window.x) return 1; return useless(); }
    const useless = () => 2;`;
  assert.deepEqual(findingsOf("good.tsx", good), []);
});

test("every component and hook of the web client calls its hooks in the same order on every render", () => {
  const files = sources(path.join(server, "web"));
  assert.ok(files.length > 500, `the web client's sources are found (${files.length})`);
  const found = [];
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    if (!/\buse[A-Z0-9]\w*\s*\(/.test(text)) continue;
    found.push(...findingsOf(f, text));
  }
  assert.deepEqual(found, [], `hooks that do not run on every render:\n${found.join("\n")}`);
});
