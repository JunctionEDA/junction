// pcb-tools/rule-sets — Design Rule Sets (Altium 26.10's rule sets): the project's custom rules (.kicad_dru) grouped
// into named sets, one per interface or manufacturer, each of which can be checked on its own or switched off.
//
// A set is a marked block of the rules file, so desktop KiCad reads the file unchanged:
//   # --- Junction rule set: begin USB ---
//   (rule "USB: pair gap" ...)
//   # --- Junction rule set: end USB ---
// A switched-off set keeps its rules commented out with "#~ " (KiCad skips comment lines), so desktop DRC skips it too.
// The blocks Junction's other dialogs write (Constraint Manager, Clearance Matrix, Fab Capabilities) are sets of their
// own that can be checked but are edited in those dialogs.  Rules outside every block form the "Custom rules" set.
import type { BoardDoc, DesignSettings } from "./types";

export type RuleSetKind = "custom" | "set" | "constraint_manager" | "clearance_matrix" | "fab";
export interface RuleSet { name: string; kind: RuleSetKind; enabled: boolean; rules: string[]; /** the block text between its markers (all of it for "custom") */ body: string }
interface Chunk { text: string; start: number; end: number; rule: string | null }

export const CUSTOM_SET = "Custom rules";
const SET_BEGIN = /^# --- Junction rule set: begin (.+?) ---\s*$/;
const SET_END = /^# --- Junction rule set: end (.+?) ---\s*$/;
const BUILTIN: [RegExp, RegExp, RuleSetKind, string][] = [
  [/^# --- Junction constraint manager: begin/, /^# --- Junction constraint manager: end/, "constraint_manager", "Constraint Manager"],
  [/^# --- Junction clearance matrix: begin/, /^# --- Junction clearance matrix: end/, "clearance_matrix", "Clearance Matrix"],
  [/^# --- Junction fab rules: begin/, /^# --- Junction fab rules: end/, "fab", "Fab Capabilities"],
];
const OFF = "#~ ";
export const setBegin = (name: string): string => `# --- Junction rule set: begin ${name} ---`;
export const setEnd = (name: string): string => `# --- Junction rule set: end ${name} ---`;

/** The top-level rules of a rules text (comments and strings skipped), each with its name. */
export function ruleChunks(text: string): Chunk[] {
  const out: Chunk[] = []; let i = 0; const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === "#") { while (i < n && text[i] !== "\n") i++; continue; }
    if (c !== "(") { i++; continue; }
    const start = i; let depth = 0;
    for (; i < n; i++) {
      const d = text[i];
      if (d === '"') { i++; while (i < n && text[i] !== '"') { if (text[i] === "\\") i++; i++; } continue; }
      if (d === "#" && depth > 0) { while (i < n && text[i] !== "\n") i++; continue; }
      if (d === "(") depth++;
      else if (d === ")") { depth--; if (depth === 0) { i++; break; } }
    }
    const t = text.slice(start, i); const m = /^\(\s*rule\s+(?:"((?:[^"\\]|\\.)*)"|([^\s()]+))/.exec(t);
    out.push({ text: t, start, end: i, rule: m ? (m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2]) : null });
  }
  return out;
}

/** The sets of a rules file, in file order, "Custom rules" first. */
export function ruleSets(text: string | null | undefined): RuleSet[] {
  const lines = (text || "").split("\n"); const sets: RuleSet[] = []; const custom: string[] = [];
  let cur: { set: RuleSet; lines: string[]; end: RegExp | string } | null = null;
  for (const line of lines) {
    if (cur) {
      const done = typeof cur.end === "string" ? (SET_END.exec(line) || [])[1] === cur.end : cur.end.test(line);
      if (done) { cur.set.body = cur.lines.join("\n"); finish(cur.set); sets.push(cur.set); cur = null; } else cur.lines.push(line);
      continue;
    }
    const b = SET_BEGIN.exec(line);
    if (b) { cur = { set: { name: b[1], kind: "set", enabled: true, rules: [], body: "" }, lines: [], end: b[1] }; continue; }
    const bi = BUILTIN.find(([re]) => re.test(line));
    if (bi) { cur = { set: { name: bi[3], kind: bi[2], enabled: true, rules: [], body: "" }, lines: [], end: bi[1] }; continue; }
    custom.push(line);
  }
  if (cur) { cur.set.body = cur.lines.join("\n"); finish(cur.set); sets.push(cur.set); }   // an unclosed block runs to the end
  const c: RuleSet = { name: CUSTOM_SET, kind: "custom", enabled: true, rules: [], body: custom.join("\n") }; finish(c);
  return [c, ...sets];
}
function finish(s: RuleSet): void {
  const live = ruleChunks(s.body).map((c) => c.rule).filter((r): r is string => !!r);
  const off = s.kind === "set" ? ruleChunks(unComment(s.body)).map((c) => c.rule).filter((r): r is string => !!r) : [];
  s.enabled = !(s.kind === "set" && !live.length && off.length);
  s.rules = s.enabled ? live : off;
}
const unComment = (body: string): string => body.split("\n").map((l) => (l.startsWith(OFF) ? l.slice(OFF.length) : l)).join("\n");
const comment = (body: string): string => body.split("\n").map((l) => (l.trim() && !l.startsWith(OFF) ? OFF + l : l)).join("\n");
const header = (text: string): string => { const m = /^\s*\(version\s+\d+\)/.exec(text || ""); return m ? m[0].trim() : "(version 1)"; };

/** The rules text holding only the named sets (a switched-off set's rules included as if on): what checking those sets alone runs. */
export function ruleSetText(text: string | null | undefined, names: string[]): string {
  const want = new Set(names); const parts = [header(text || "")];
  for (const s of ruleSets(text)) {
    if (!want.has(s.name)) continue;
    const body = s.kind === "set" ? unComment(s.body) : s.body;
    // the custom set's text still has the version header in it
    parts.push(ruleChunks(body).filter((c) => c.rule).map((c) => c.text).join("\n"));
    if (s.kind === "constraint_manager") { const model = body.split("\n").filter((l) => /^# cm-model /.test(l)); if (model.length) parts.push(model.join("\n")); }
  }
  return parts.filter(Boolean).join("\n") + "\n";
}

/** Rebuild the file from its pieces: header, custom rules, then each block in order. */
function rebuild(text: string, custom: string, blocks: { name: string; kind: RuleSetKind; body: string }[]): string {
  const lines = (text || "").split("\n"); const builtinText = new Map<string, string>();
  // keep the built-in blocks byte for byte, markers included
  for (const [b, e, kind] of BUILTIN) {
    const i = lines.findIndex((l) => b.test(l)); if (i < 0) continue; let j = i + 1; while (j < lines.length && !e.test(lines[j])) j++;
    builtinText.set(kind, lines.slice(i, Math.min(j + 1, lines.length)).join("\n"));
  }
  let head = custom.replace(/\s+$/, ""); if (!/^\s*\(version\s+\d+\)/.test(head)) head = "(version 1)\n" + head.replace(/^\s+/, "");
  const out = [head];
  for (const b of blocks) {
    if (b.kind === "set") out.push(`${setBegin(b.name)}\n${b.body.replace(/^\n+|\s+$/g, "")}\n${setEnd(b.name)}`);
    else { const t = builtinText.get(b.kind); if (t) out.push(t); }
  }
  return out.join("\n\n").replace(/\n{3,}/g, "\n\n") + "\n";
}

export class RuleSetError extends Error {}
const NAME_OK = /^[^\n#]{1,60}$/;

/**
 * The rules file after a set edit: create a set, move rules into it (by name, from wherever they are; to "Custom
 * rules" to take them out of every set), rename, switch on or off, or delete one (its rules go back to Custom rules,
 * or away with drop_rules).  Throws RuleSetError for a bad request.
 */
export function editRuleSets(text: string | null | undefined, edit: { set: string; create?: boolean; rules?: string[]; rename?: string; enabled?: boolean; remove?: boolean; dropRules?: boolean }): string {
  const t = text || "(version 1)\n"; const sets = ruleSets(t); const name = String(edit.set || "").trim();
  const custom = sets[0]; const blocks = sets.slice(1).map((s) => ({ name: s.name, kind: s.kind, body: s.body, enabled: s.enabled }));
  let customBody = custom.body;
  const isBuiltin = (n: string) => BUILTIN.some((b) => b[3] === n);
  let target = blocks.find((b) => b.name === name);
  if (name !== CUSTOM_SET && !target) {
    if (!edit.create && !edit.rules) throw new RuleSetError(`There is no rule set "${name}".`);
    if (!NAME_OK.test(name) || isBuiltin(name)) throw new RuleSetError(`"${name}" cannot name a rule set (no #, at most 60 characters, not a built-in block's name).`);
    target = { name, kind: "set", body: "", enabled: true }; blocks.push(target);
  }
  if (target && target.kind !== "set" && (edit.rules || edit.rename || edit.enabled !== undefined || edit.remove))
    throw new RuleSetError(`${target.name} is written by its own dialog (Inspect > ${target.name}); it can be checked as a set but not edited here.`);
  // move rules: cut each named rule out of where it is (on or off), add it to the target
  if (edit.rules && edit.rules.length) {
    const want = new Set(edit.rules.map(String)); const moved: string[] = []; const found = new Set<string>();
    const cut = (body: string, off: boolean): string => {
      const src = off ? unComment(body) : body; const ch = ruleChunks(src).filter((c) => c.rule && want.has(c.rule));
      if (!ch.length) return body;
      let s = src; for (const c of ch.slice().reverse()) { moved.unshift(c.text); found.add(c.rule!); s = s.slice(0, c.start) + s.slice(c.end); }
      s = s.replace(/\n{3,}/g, "\n\n"); return off ? comment(s) : s;
    };
    customBody = cut(customBody, false);
    for (const b of blocks) if (b.kind === "set" && b !== target) b.body = cut(b.body, !b.enabled);
    const missing = [...want].filter((r) => !found.has(r) && !(target ? ruleChunks(target.enabled ? target.body : unComment(target.body)).some((c) => c.rule === r) : ruleChunks(customBody).some((c) => c.rule === r)));
    if (missing.length) throw new RuleSetError(`No rule named ${missing.map((m) => `"${m}"`).join(", ")} in the rules file${blocks.some((b) => b.kind !== "set") ? " outside the Constraint Manager, matrix and fab blocks" : ""}.`);
    const add = moved.join("\n");
    if (!target) customBody = customBody.replace(/\s+$/, "") + (add ? "\n\n" + add : "");
    else target.body = target.body.replace(/\s+$/, "") + (add ? "\n" + (target.enabled ? add : comment(add)) : "");
  }
  if (target && edit.enabled !== undefined && edit.enabled !== target.enabled) { target.body = edit.enabled ? unComment(target.body) : comment(target.body); target.enabled = edit.enabled; }
  if (target && edit.rename !== undefined) {
    const nn = String(edit.rename).trim(); if (!NAME_OK.test(nn) || nn === CUSTOM_SET || isBuiltin(nn)) throw new RuleSetError(`"${nn}" cannot name a rule set.`);
    if (blocks.some((b) => b !== target && b.name === nn)) throw new RuleSetError(`There is already a rule set "${nn}".`);
    target.name = nn;
  }
  if (target && edit.remove) {
    const i = blocks.indexOf(target); blocks.splice(i, 1);
    if (!edit.dropRules) { const back = ruleChunks(target.enabled ? target.body : unComment(target.body)).filter((c) => c.rule).map((c) => c.text).join("\n"); if (back) customBody = customBody.replace(/\s+$/, "") + "\n\n" + back; }
  }
  if (name === CUSTOM_SET && (edit.rename || edit.remove || edit.enabled !== undefined)) throw new RuleSetError("Custom rules are the rules outside every set; they cannot be renamed, removed or switched off (move them into a set first).");
  return rebuild(t, customBody, blocks);
}

/** The text a DRC run would use with the switched-off sets left out: the file itself, since their rules are comments. */
export const activeRules = (text: string | null | undefined): string => text || "";

export interface SetMarker { code: string; severity: string; x: number; y: number; text: string; ids: string[] }
export interface SetCheck { set: string; kind: RuleSetKind; enabled: boolean; rules: number; errors: number; warnings: number; markers: SetMarker[]; error?: string }
type DrcFn = (doc: BoardDoc, s: DesignSettings, rules: string | null) => SetMarker[];
const key = (m: SetMarker): string => `${m.code}|${Math.round(m.x * 1000)}|${Math.round(m.y * 1000)}|${m.text}`;
const ruleOf = (m: SetMarker): string | null => { const r = /\brule '((?:[^'\\]|\\.)*)'/.exec(m.text || ""); return r ? r[1] : null; };

/**
 * Check each named set on its own (all sets when names is empty): the DRC with that set's rules only, keeping the
 * violations those rules raise (named after one of its rules, or not raised by the board setup's own rules).
 * Board setup's checks (unrouted nets, its own clearances) are the same in every set and are left out.
 */
export function checkRuleSets(doc: BoardDoc, s: DesignSettings, text: string | null | undefined, names: string[] | null, drc: DrcFn): SetCheck[] {
  const sets = ruleSets(text).filter((x) => (!names || !names.length ? x.rules.length > 0 : names.includes(x.name)));
  if (names) for (const n of names) if (!sets.some((x) => x.name === n)) throw new RuleSetError(`There is no rule set "${n}". The sets: ${ruleSets(text).map((x) => x.name).join(", ")}.`);
  const base = new Set(drc(doc, s, null).map(key));
  return sets.map((set) => {
    const mine = new Set(set.rules); let markers: SetMarker[] = [];
    try { markers = drc(doc, s, ruleSetText(text, [set.name])).filter((m) => { const r = ruleOf(m); return r ? mine.has(r) : !base.has(key(m)); }); }
    catch (e) { return { set: set.name, kind: set.kind, enabled: set.enabled, rules: set.rules.length, errors: 0, warnings: 0, markers: [], error: e instanceof Error ? e.message : String(e) }; }
    const errors = markers.filter((m) => m.severity === "error").length;
    return { set: set.name, kind: set.kind, enabled: set.enabled, rules: set.rules.length, errors, warnings: markers.length - errors, markers };
  });
}

export const ruleSetsApi = { ruleSets, ruleSetText, editRuleSets, checkRuleSets, ruleChunks, CUSTOM_SET, RuleSetError };
