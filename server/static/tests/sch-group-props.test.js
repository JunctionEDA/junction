// sch-group-props.test.js — the schematic's Group Properties: DIALOG_GROUP_PROPERTIES (common/dialogs/
// dialog_group_properties.cpp) over an SCH_GROUP through the board's dialog code (editor/pcbdialogs/group-props.ts),
// SCH_GROUP_TOOL::PickNewMember's picker (sch-tools/pick-member.ts) with its promotion to the top-level group
// (SCH_GROUP::TopLevelGroup), canGroupItem and DoAddMember's warnings, TransferDataFromWindow's edits
// (dialogs/logic.ts schGroupPropsEdits), SCH_EDIT_TOOL::Properties on one group, and GetItemDescription( aFull ).
// Run: node server/static/tests/sch-group-props.test.js
"use strict";
const assert = require("assert");
const path = require("path");
require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "sch-tools.js"));
const K = globalThis.KiCadCanvas, sch = globalThis.CollabTools.sch;
const { webPath } = require("./web-path");
const esbuild = require("esbuild");
function load(entry) {
  const out = esbuild.buildSync({ entryPoints: [entry], bundle: true, format: "cjs", write: false, platform: "node", logLevel: "silent" });
  const m = { exports: {} }; new Function("module", "exports", "require", out.outputFiles[0].text)(m, m.exports, require); return m.exports;
}
/** A module bundled with some of its imports replaced (esbuild plugins need the asynchronous API). */
async function loadStubbed(entry, stubs) {
  const plugins = [{ name: "stubs", setup(b) {
    b.onResolve({ filter: /.*/ }, (a) => { for (const [re, text] of stubs) if (re.test(a.path)) return { path: a.path, namespace: "stub", pluginData: text }; return null; });
    b.onLoad({ filter: /.*/, namespace: "stub" }, (a) => ({ contents: a.pluginData, loader: "ts", resolveDir: path.dirname(entry) }));
  } }];
  const out = await esbuild.build({ entryPoints: [entry], bundle: true, format: "cjs", write: false, platform: "node", logLevel: "silent", plugins });
  const m = { exports: {} }; new Function("module", "exports", "require", out.outputFiles[0].text)(m, m.exports, require); return m.exports;
}
const L = load(webPath("domains", "pcb", "dialogs", "logic.ts"));

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }
const HEAD = '(kicad_sch (version 20250114) (generator "t") (paper "A4") ';
const FONT = '(effects (font (size 1.27 1.27)))';
const IU = 1e4;
const LIB = `(lib_symbols (symbol "D:R" (property "Reference" "R" (at 0 0 0) ${FONT}) (symbol "R_1_1" (rectangle (start -1.016 -2.54) (end 1.016 2.54) (stroke (width 0.254) (type default)) (fill (type none))) (pin passive line (at 0 3.81 270) (length 1.27) (name "~" ${FONT}) (number "1" ${FONT})))))`;
const SYM = (id, x) => `(symbol (lib_id "D:R") (at ${x} 50.8 0) (unit 1) (uuid "${id}") (property "Reference" "R${id}" (at ${x + 2.54} 50.8 0) ${FONT}))`;
const LABEL = (id, x, text) => `(label "${text}" (at ${x} 25.4 0) ${FONT} (uuid "${id}") (property "Note" "n" (at ${x} 22.86 0) ${FONT}))`;
const BODY = `${LIB} ${SYM("s1", 25.4)} ${SYM("s2", 50.8)} ${LABEL("l1", 76.2, "SIG")} (junction (at 10.16 10.16) (diameter 0) (color 0 0 0 0) (uuid "j1"))
  (group "inner" (uuid "gi") (members "s2"))
  (group "G" (uuid "g1") (locked yes) (lib_id "Blocks:Amp") (members "gi" "l1"))
  (group "Other" (uuid "g2") (members "j1" "s1"))`;
const docOf = (body = BODY) => K.parseDoc(HEAD + body + ")", "sch");

test("schGroupProps: GetName, GetDesignBlockLibId().Format(), IsLocked() and the members", () => {
  const doc = docOf();
  assert.deepStrictEqual(L.schGroupProps(doc, "g1"), { name: "G", libLink: "Blocks:Amp", locked: true, members: ["gi", "l1"] });
  assert.strictEqual(L.schGroupProps(doc, "s1"), null, "not a group");
});

test("PickNewMember: the pick is promoted to its top-level group, a label's field is not; DoAddMember's warnings; canGroupItem", () => {
  const doc = docOf();
  // a member of a nested group picks the outermost group (SCH_GROUP::TopLevelGroup), which here is the group itself
  assert.deepStrictEqual(L.schGroupAddMember(doc, "g2", ["j1", "s1"], "s2", null), { id: "g1" });
  assert.deepStrictEqual(L.schGroupAddMember(doc, "g1", ["gi", "l1"], "s2", null), { error: "A group cannot contain itself." }, "s2's top group is g1");
  // a symbol's pin and field follow the symbol's group (getClosestGroup)
  assert.deepStrictEqual(L.schGroupAddMember(doc, "g1", ["gi", "l1"], "s1#pin:1", null), { id: "g2" });
  assert.deepStrictEqual(L.schGroupAddMember(doc, "g1", ["gi", "l1"], "s1@field:Reference", null), { id: "g2" });
  // a label's field has no group of its own: the pick climbs to the label, not to its group
  assert.deepStrictEqual(L.schGroupAddMember(doc, "g2", ["j1", "s1"], "l1@field:Note", null), { id: "l1" });
  assert.deepStrictEqual(L.schGroupAddMember(doc, "g2", ["j1", "s1"], "l1", null), { id: "g1" });
  // with g1 entered the promotion stops inside it
  assert.deepStrictEqual(L.schGroupAddMember(doc, "g2", ["j1", "s1"], "s2", "g1"), { id: "gi" });
  assert.deepStrictEqual(L.schGroupAddMember(doc, "g2", ["j1", "s1"], "j1", null), { error: "A group cannot contain itself." }, "j1 is promoted to g2 itself");
  assert.strictEqual(L.schGroupAddMember(doc, "g2", ["j1", "s1"], "j1", "g2"), null, "inside the entered g2: already listed");
  assert.deepStrictEqual(L.schGroupAddMember(doc, "gi", ["s2"], "l1", null), { error: "Cannot add this group because it already contains the current group." });
  const nc = K.parseDoc(HEAD + '(net_chain "C" (uuid "c1")) (junction (at 1 1) (uuid "j9")) (group "" (uuid "g9") (members "j9")))', "sch");
  if (nc.items.has("c1")) assert.deepStrictEqual(L.schGroupAddMember(nc, "g9", ["j9"], "c1", null), { error: "Some selected items cannot be grouped." });
  assert.strictEqual(L.schGroupAddMember(doc, "g1", [], "nothing", null), null);
});

test("FilterCollectedItems with a group entered: only the candidates inside it (SCH_GROUP::WithinScope)", () => {
  const doc = docOf();
  assert.ok(L.schGroupScopeAccepts(doc, "s1", null));
  assert.ok(L.schGroupScopeAccepts(doc, "s2", "g1") && L.schGroupScopeAccepts(doc, "s2#pin:1", "g1") && L.schGroupScopeAccepts(doc, "l1@field:Note", "g1"));
  assert.ok(!L.schGroupScopeAccepts(doc, "s1", "g1") && !L.schGroupScopeAccepts(doc, "j1", "g1"));
});

test("TransferDataFromWindow: name, fixed library link, sorted members taken from their old groups, emptied groups go", () => {
  const doc = docOf(), clone = (n) => K.parse(K.serialize(n));
  // s1 leaves g2 (which keeps j1); gi's only member s2 is listed directly, so gi is emptied and removed
  const e = L.schGroupPropsEdits(doc, "g1", { name: "Amp", libLink: "Lib:Bl<ck", locked: false, members: ["l1", "s1", "s2"] }, clone);
  const by = new Map(e.modified);
  const g = by.get("g1");
  assert.strictEqual(g[1], "Amp"); assert.deepStrictEqual(K.kid(g, "lib_id"), ["lib_id", "Lib:Bl_ck"], "LIB_ID::Parse( text, true ) fixes the name");
  assert.deepStrictEqual(K.kid(g, "locked"), ["locked", "yes"], "the lock row is hidden: the group keeps its lock");
  assert.deepStrictEqual(K.kid(g, "members").slice(1), ["l1", "s1", "s2"]);
  assert.ok(g.indexOf(K.kid(g, "lib_id")) < g.indexOf(K.kid(g, "members")), "(lib_id) before (members) as saveGroup writes it");
  assert.deepStrictEqual(K.kid(by.get("g2"), "members").slice(1), ["j1"]);
  assert.ok(!by.has("gi") && e.removed.includes("gi"), "a group with no member is not written");
  // an empty library link writes no (lib_id); a link without a nickname is not a design block link
  const e2 = L.schGroupPropsEdits(doc, "g1", { name: "G", libLink: "", locked: true, members: ["gi", "l1"] }, clone);
  assert.strictEqual(K.kid(new Map(e2.modified).get("g1"), "lib_id"), null);
  assert.strictEqual(K.kid(new Map(L.schGroupPropsEdits(doc, "g1", { name: "G", libLink: "Amp", locked: true, members: ["l1"] }, clone).modified).get("g1"), "lib_id"), null);
  // every member removed: the group goes, and leaves its parent (which goes too when that was its last member)
  const e3 = L.schGroupPropsEdits(doc, "gi", { name: "inner", libLink: "", locked: false, members: [] }, clone);
  assert.ok(e3.removed.includes("gi")); assert.deepStrictEqual(K.kid(new Map(e3.modified).get("g1"), "members").slice(1), ["l1"]);
  // the changes apply to the document (MODIFIED with the group's whole node)
  const ch = [...e.modified.map(([id, n]) => ({ id, kind: "MODIFIED", typeName: "SCH_GROUP", sexpr: K.serialize(n), groupMembers: K.kid(n, "members").slice(1) })), ...e.removed.map((id) => ({ id, kind: "REMOVED", typeName: "SCH_GROUP", properties: [] }))];
  for (const c of ch) assert.ok(K.applyChange(doc, c, IU), c.kind + " " + c.id);
  assert.strictEqual(K.str(doc.items.get("g1").node[1]), "Amp"); assert.ok(!doc.items.has("gi"));
});

test("Properties on one group: the group with its members is one group; anything more is not", () => {
  const doc = docOf();
  assert.strictEqual(L.soleSelectedGroup(doc, ["g1", "gi", "s2", "l1"], null), "g1");
  assert.strictEqual(L.soleSelectedGroup(doc, ["g1", "gi", "s2", "l1", "j1"], null), null);
  assert.strictEqual(L.soleSelectedGroup(doc, ["s1"], null), null, "no group in it");
  assert.strictEqual(L.soleSelectedGroup(doc, ["gi", "s2"], "g1"), "gi", "inside an entered group its own groups count");
});

// ---------------------------------------------------------------- the picker (sch-tools)
function makeCtx(doc) {
  const ctx = {
    K, doc, IU, isSch: true, zoom: 1, pxPerMm: 4, gridPitch: 1.27, snapOn: true, selected: null, items: [], viewOnly: false, live: true, stage: null,
    snap: (mm) => [K.snap(mm[0], 1.27), K.snap(mm[1], 1.27)], toasts: [], selection: new Set(["s1"]), cursor: null, log: [],
    setSelected(s) { ctx.selected = s ? { id: s.id } : null; }, setSelection(ids) { ctx.selection = new Set(ids); },
    commit(changes, label) { ctx.log.push({ changes, label }); }, requestRender() {}, toast(m) { ctx.toasts.push(m); }, setTool(t) { sch.onActivate(t, ctx); },
  };
  return ctx;
}
test("PickNewMember's picker: the selection is cleared, empty space keeps looking, a click hands back what it selects, Escape cancels", () => {
  const doc = docOf(), ctx = makeCtx(doc);
  const got = [];
  sch.pickNewMember(ctx, { prompt: "Click on new member...", done: (k) => got.push(k) });
  assert.strictEqual(sch.state.tool, "pickmember"); assert.strictEqual(ctx.selection.size, 0, "ACTIONS::selectionClear");
  assert.strictEqual(sch.tools.find((t) => t.id === "pickmember").cursor, "BULLSEYE");
  sch.onPointerDown({ button: 0, clientX: 0, clientY: 0 }, [150, 150], ctx);
  assert.deepStrictEqual(got, [], "nothing there: still looking");
  sch.onPointerDown({ button: 0, clientX: 0, clientY: 0 }, [10.16, 10.16], ctx);
  assert.deepStrictEqual(got, ["j1"]); assert.strictEqual(sch.state.tool, "select", "one pick and the picker ends");
  // the cancel handler: another tool (Escape leaves to the selection tool)
  sch.pickNewMember(ctx, { prompt: "Click on new member...", done: (k) => got.push(k) });
  sch.onActivate("select", ctx);
  assert.deepStrictEqual(got, ["j1", null]);
  // the scope filter drops a candidate outside the entered group
  sch.pickNewMember(ctx, { prompt: "p", accept: (k) => k !== "j1", done: (k) => got.push(k) });
  sch.onPointerDown({ button: 0, clientX: 0, clientY: 0 }, [10.16, 10.16], ctx);
  assert.strictEqual(got.length, 2, "filtered out: still looking");
  // the status popup is drawn beside the cursor while the picker runs
  const calls = []; const c2d = new Proxy({}, { get: (t, k) => (k === "measureText" ? () => ({ width: 50 }) : typeof k === "string" && /^[a-z]/.test(k) && !["fillStyle", "strokeStyle", "lineWidth", "font", "textBaseline", "textAlign", "globalAlpha", "lineCap", "lineJoin"].includes(k) ? (...a) => calls.push([k, a]) : undefined), set: () => true });
  sch.onPointerMove({ clientX: 1, clientY: 1 }, [20, 20], ctx);
  try { sch.drawOverlay(c2d, { ppm: 4, zoom: 1, dpr: 1 }, ctx); } catch (e) { /* the rest of the overlay wants a real canvas */ }
  assert.ok(calls.some(([k, a]) => k === "fillText" && a[0] === "p"), "the prompt is drawn");
  sch.cancelMemberPick(); sch.onActivate("select", ctx);
});

test("PickNewMember's picker: a click that leaves several candidates opens the selection tool's Clarify Selection; its pick is the member, closing it keeps looking", () => {
  // a small text inside the middle of a long one: GuessSelectionCandidates keeps both (the tight box around the closest)
  const two = '(text "WIDE TEXT HERE" (at 10.16 10.16 0) (effects (font (size 2.54 2.54))) (uuid "t1")) (text "x" (at 10.16 10.16 0) (effects (font (size 0.5 0.5))) (uuid "t2"))';
  const doc = docOf(two), ctx = makeCtx(doc), got = [], menus = [];
  // ToolCtx::clarify (editor/tools.ts): the editor's doSelectionMenu, the chosen row's keys handed back
  ctx.clarify = (ids, then, all) => { menus.push({ ids, all, then }); };
  sch.pickNewMember(ctx, { prompt: "Click on new member...", done: (k) => got.push(k) });
  sch.onPointerDown({ button: 0, clientX: 0, clientY: 0 }, [10.16, 10.16], ctx);
  assert.strictEqual(menus.length, 1, "Clarify Selection opens"); assert.deepStrictEqual(menus[0].ids.slice().sort(), ["t1", "t2"]);
  assert.deepStrictEqual(got, [], "nothing is picked until a row is chosen"); assert.strictEqual(sch.state.tool, "pickmember");
  // the menu closed without a choice (an empty selection): the picker keeps looking, and the next click asks again
  sch.onPointerDown({ button: 0, clientX: 0, clientY: 0 }, [10.16, 10.16], ctx);
  assert.strictEqual(menus.length, 2);
  menus[1].then(ctx, ["t2"]);
  assert.deepStrictEqual(got, ["t2"], "the chosen row is the pick (sel.Front())"); assert.strictEqual(sch.state.tool, "select");
  // a row chosen from a menu of a picker that has since ended picks nothing
  menus[0].then(ctx, ["t1"]); assert.deepStrictEqual(got, ["t2"]);
  // Select All: the selection's Front() is the first row
  sch.pickNewMember(ctx, { prompt: "p", done: (k) => got.push(k) });
  sch.onPointerDown({ button: 0, clientX: 0, clientY: 0 }, [10.16, 10.16], ctx);
  menus[2].then(ctx, menus[2].ids.slice()); assert.deepStrictEqual(got, ["t2", menus[2].ids[0]]);
});
test("GetItemDescription( aFull = true ): a label's shown text in full, the ellipsized raw text otherwise", () => {
  const long = "A_LONG_LABEL_TEXT_THAT_IS_LONGER_THAN_36_CHARACTERS_${X}";
  const doc = docOf(`${LABEL("l1", 10, long)}`); doc.projectVars = { X: "end" };
  assert.strictEqual(sch.itemDescription(doc, "l1", "mm"), `Label '${long.slice(0, 34)}...'`);
  assert.strictEqual(sch.itemDescription(doc, "l1", "mm", undefined, true), "Label 'A_LONG_LABEL_TEXT_THAT_IS_LONGER_THAN_36_CHARACTERS_end'");
});

test("menus: Properties shows for one selected group (its members ride along), the picker runs PICKER_TOOL's menu, groupProperties is in no menu", () => {
  const out = esbuild.buildSync({ entryPoints: [webPath("domains", "pcb", "editor", "ctxmenus.ts")], bundle: true, format: "cjs", write: false, logLevel: "silent" });
  const mod = { exports: {} }; new Function("module", "exports", out.outputFiles[0].text)(mod, mod.exports);
  const { menuFor, evaluate } = mod.exports;
  const c = (o) => Object.assign({ editor: "sch", kinds: [], tool: "select", busy: false, drawingLine: false, routing: false, canClose: false, canUndoPoint: false, highlight: false, belowRoot: false, hasLocked: false, hasUnlocked: true, hasItems: true, checks: {} }, o);
  const acts = (o, mt) => { const x = c(o); const all = []; const walk = (l) => { for (const e of l) { if (e.act) all.push(e.act.split("::").pop()); if (e.items) walk(e.items); } }; walk(evaluate(menuFor(x, !!mt), x)); return all; };
  assert.ok(acts({ kinds: ["group", "symbol", "label"], groupSelected: true }).includes("properties"));
  assert.ok(!acts({ kinds: ["symbol", "label"] }).includes("properties"));
  assert.deepStrictEqual(acts({ tool: "pickmember" }, true).slice(0, 1), ["cancelInteractive"]);
  const T = load(webPath("domains", "pcb", "tables.ts"));
  assert.ok(T.MODULE_DUPLICATES.sch.includes("groupProperties"));
});

// ---------------------------------------------------------------- the dialog (the board's, over the schematic's api)
test("DIALOG_GROUP_PROPERTIES: no Locked row for an SCH_GROUP, member rows focus, + hides the dialog and adds the pick, OK is one commit", async () => {
  const listeners = new WeakMap();
  class El {
    constructor(tag) { this.tagName = String(tag).toUpperCase(); this.children = []; this.style = { cssText: "", display: "" }; this.attrs = {}; this.parentElement = null; this.value = ""; this.checked = false; this.className = ""; this.textContent = ""; this.dataset = {}; this.classList = { add() {}, remove() {}, contains: () => false, toggle() {} }; this.isConnected = true; }
    append(...cs) { for (const c of cs) { const n = typeof c === "string" ? Object.assign(new El("#text"), { textContent: c }) : c; n.parentElement = this; this.children.push(n); } }
    appendChild(c) { this.append(c); return c; }
    replaceChildren(...cs) { this.children = []; this.append(...cs); }
    setAttribute(k, v) { this.attrs[k] = String(v); } getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; } removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(t, fn) { const m = listeners.get(this) || {}; (m[t] = m[t] || []).push(fn); listeners.set(this, m); } removeEventListener() {}
    fire(t) { for (const fn of ((listeners.get(this) || {})[t] || [])) fn({ type: t, target: this, stopPropagation() {}, preventDefault() {} }); }
    click() { this.fire("click"); } focus() {} blur() {} select() {} remove() {}
    closest(sel) { let e = this; while (e) { if (sel === ".kd-overlay" && e.className === "kd-overlay") return e; e = e.parentElement; } return null; }
    all() { const out = []; const walk = (e) => { for (const c of e.children) { out.push(c); walk(c); } }; walk(this); return out; }
    querySelectorAll() { return []; } querySelector() { return null; }
    getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 100 }; }
    get text() { return this.textContent + this.children.map((c) => c.text).join(""); }
  }
  globalThis.__testE = { kdoc: null, units: "mm", viewOnly: false };
  globalThis.__toasts = [];
  // the module is loaded before the DOM stand-in is put up (its import-time code looks for a real document)
  const G = await loadStubbed(webPath("domains", "pcb", "editor", "pcbdialogs", "group-props.ts"), [[/cleanup-graphics$/, "export function focusOnBoardItem() {}"],
      [/^\.\.\/state$/, "export const E = (globalThis as any).__testE;"], [/^\.\.\/util$/, "export function toast(...a: unknown[]) { (globalThis as any).__toasts.push(a); }"]]);
  const saved = { document: globalThis.document, KDialogs: globalThis.KDialogs };
  globalThis.window = globalThis.window || globalThis;
  globalThis.document = { createElement: (t) => new El(t), createTextNode: (t) => Object.assign(new El("#text"), { textContent: t }), head: new El("head"), body: new El("body"), activeElement: null, getElementById: () => null };
  let spec = null, overlay = null;
  globalThis.KDialogs = { open(s) { spec = s; overlay = new El("div"); overlay.className = "kd-overlay"; const dlg = new El("div"); const body = new El("div"); overlay.append(dlg); dlg.append(body); s.build(body, { close() {} }); return { body }; }, close() {}, isOpen: () => false };
  try {
    const doc = docOf(); globalThis.__testE.kdoc = doc;
    const ctx = makeCtx(doc); ctx.selection = new Set();
    const calls = { focus: [], select: [], pick: null };
    const api = {
      props: (d, id) => L.schGroupProps(d, id),
      addMember: (d, g, listed, picked) => L.schGroupAddMember(d, g, listed, picked, null),
      changes: (d, id, p) => { const e = L.schGroupPropsEdits(d, id, p, (n) => K.parse(K.serialize(n))); return e.modified.map(([gid, n]) => ({ id: gid, kind: "MODIFIED", typeName: "SCH_GROUP", sexpr: K.serialize(n) })); },
      describe: (d, id) => sch.itemDescription(d, id, "mm", undefined, true),
      focus: (_c, id) => calls.focus.push(id), select: (_c, ids) => calls.select.push(ids), pick: (_c, _g, done) => { calls.pick = done; }, showLocked: false,
    };
    const findAll = (root, pred) => { const out = []; const walk = (e) => { for (const c of e.children) { if (pred(c)) out.push(c); walk(c); } }; walk(root); return out; };
    G.openGroupPropertiesDialog(ctx, "g2", api);
    assert.ok(spec && spec.title === "Group Properties", "the dialog opened");
    const body = overlay.children[0].children[0];
    const locked = findAll(body, (e) => e.attrs && e.attrs["data-k"] === "locked")[0];
    let row = locked; while (row && !/margin-bottom:8px/.test(row.style.cssText)) row = row.parentElement;
    assert.ok(row && /display:none/.test(row.style.cssText), "m_locked->Hide() for an SCH_GROUP");
    const list = findAll(body, (e) => e.attrs && e.attrs.id === "kd-group-members")[0];
    assert.deepStrictEqual(list.children.map((r) => r.text), ["Junction", "Symbol Rs1 [R]"]);
    list.children[1].click(); assert.deepStrictEqual(calls.focus, ["s1"], "OnMemberSelected: FocusOnItem");
    const plus = findAll(body, (e) => e.tagName === "BUTTON" && e.attrs.title === "Add member")[0];
    plus.click(); assert.strictEqual(overlay.style.display, "none", "the dialog hides while picking"); assert.ok(calls.pick);
    calls.pick("l1@field:Note"); assert.strictEqual(overlay.style.display, "", "shown again");
    assert.deepStrictEqual(list.children.map((r) => r.text), ["Junction", "Symbol Rs1 [R]", "Label 'SIG'"]);
    plus.click(); calls.pick(null); assert.strictEqual(list.children.length, 3, "cancelled: nothing added");
    plus.click(); calls.pick("g2"); assert.deepStrictEqual(globalThis.__toasts.map((t) => t[0]), ["A group cannot contain itself."], "ShowInfoBarWarning");
    // Remove: the selected row goes
    list.children[0].click(); findAll(body, (e) => e.tagName === "BUTTON" && e.attrs.title === "Remove member")[0].click();
    assert.deepStrictEqual(list.children.map((r) => r.text), ["Symbol Rs1 [R]", "Label 'SIG'"]);
    const name = findAll(body, (e) => e.attrs && e.attrs["data-k"] === "groupName")[0]; name.value = "Renamed";
    spec.ok();
    const c = ctx.log[ctx.log.length - 1]; assert.strictEqual(c.label, "Edit Group Properties");
    const g2 = c.changes.find((x) => x.id === "g2"); assert.ok(/\(group "Renamed"/.test(g2.sexpr) && /\(members "l1" "s1"\)/.test(g2.sexpr), g2.sexpr);
    assert.ok(c.changes.some((x) => x.id === "g1" && !/"l1"/.test(x.sexpr)), "l1 leaves its old group");
    assert.deepStrictEqual(calls.select[0], [], "ACTIONS::selectionClear"); assert.deepStrictEqual(calls.select[1], ["g2"], "ACTIONS::selectItem( group )");
    assert.ok(calls.focus.includes(null), "ClearFocus");
  } finally { globalThis.document = saved.document; globalThis.KDialogs = saved.KDialogs; }
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log("  ok   " + name); } catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e.stack || String(e)).split("\n").slice(0, 10).join("\n       ")); }
  }
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
