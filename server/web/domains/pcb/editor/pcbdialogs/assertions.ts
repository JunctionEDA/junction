// pcbdialogs/assertions.ts — design assertions: the checks a requirement carries ("length USB_DP <= 50 mm", one per
// line), measured on the board by the shared C++ core (pcbnew/analysis/design_assertions.cpp, kind
// "design_assertions": the desktop's Requirements dialog and the MCP's design_assertions run the same) and kept with
// the requirement (POST /api/projects/{id}/requirements/results).  They run when Inspect > Requirements... asks, and
// by themselves a moment after each of your own edits on the board, so a requirement that an edit breaks says so at
// once.  Nothing here measures anything: the engine does.
import { E } from "../state";
import { state } from "../appstore";
import { toast } from "../util";
import { engineAnalysis, engineHasAnalysis } from "../../engine/bridge";

export interface AssertionLine { line: string; check: string; pass: boolean; measured?: number; unit: string; limit: string; detail: string; at?: [number, number]; ids?: string[]; per?: { name: string; value: number | null; pass: boolean }[] }
export interface AssertionResult { id: number; key?: string; pass: boolean; lines: AssertionLine[] }
export interface AssertionRun { results: AssertionResult[]; passed: number; failed: number }
interface Row { id: number; key: string; title: string; status: string; assertion?: string; result?: { pass?: boolean } | null }

/** Set by pcbdialogs/index.ts: opens Inspect > Requirements... (this module is imported by that dialog). */
export const assertionUi: { open: (() => void) | null } = { open: null };
const projectId = (): string => String((state.project && state.project.projectId) || "");
const onBoard = (): boolean => !!E.kdoc && (E.kdoc as { type?: string }).type === "pcb" && !(E.kdoc as { fpEditor?: boolean }).fpEditor;

/** Whether assertions can be measured here: a board is open and its engine has the checks. */
export function assertionsUsable(): boolean { return onBoard() && engineHasAnalysis("design_assertions"); }

async function call(path: string, method = "GET", body?: unknown): Promise<any> {
  const r = await fetch(path, { method, credentials: "same-origin", headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text(); let j: any = null; try { j = t ? JSON.parse(t) : null; } catch { j = null; }
  if (!r.ok) throw new Error((j && j.message) || `The server refused the request (${r.status}).`);
  return j;
}

/** What the engine reads in a text: the lines it understands and the ones it does not (for the editor of a requirement). */
export async function parseAssertion(text: string): Promise<{ lines: { line: string; check: string; limit: string }[]; errors: { line: string; message: string }[] } | null> {
  if (!assertionsUsable()) return null;
  const a = await engineAnalysis({ kind: "design_assertions", parse: text });
  return a && !a.error ? a as never : null;
}

/** One line as a sentence: "PASS length USB_DP <= 50 mm: 41.2 mm". */
export function lineText(l: AssertionLine): string {
  const m = typeof l.measured === "number" ? `: ${l.measured}${l.unit === "%" ? "%" : l.unit ? " " + l.unit : ""}` : "";
  return `${l.pass ? "PASS" : "FAIL"} ${l.line}${m}${l.detail ? " - " + l.detail : ""}`;
}

let rowsFor = "", rows: Row[] = [], rowsAt = 0, last = new Map<number, boolean>(), timer = 0, running = false, again = false;
/** The dialog changed the requirements: read them again at the next run. */
export function forgetAssertions(): void { rowsAt = 0; }

async function assertionRows(): Promise<Row[]> {
  const pid = projectId(); if (!pid) return [];
  if (rowsFor !== pid || Date.now() - rowsAt > 120000) {
    const all: Row[] = (await call(`/api/projects/${pid}/requirements`)).requirements || [];
    if (rowsFor !== pid) { last = new Map(); for (const r of all) if (r.result && typeof r.result.pass === "boolean") last.set(r.id, r.result.pass); }
    rows = all.filter((r) => r.assertion && r.assertion.trim()); rowsFor = pid; rowsAt = Date.now();
  }
  return rows;
}

/**
 * Measure every assertion of the project on the open board and keep the outcome with the requirements (editors).
 * Null when there is nothing to run or nowhere to run it.  `tell`: say which requirements changed side.
 */
export async function runDesignAssertions(opts: { tell?: boolean; fresh?: boolean } = {}): Promise<AssertionRun | null> {
  if (!assertionsUsable()) return null;
  if (opts.fresh) rowsAt = 0;
  const list = await assertionRows(); if (!list.length) return { results: [], passed: 0, failed: 0 };
  const seq = Number(E.lastSeq) || 0, docId = state.doc ? String(state.doc.docId || "") : "";
  const a = await engineAnalysis({ kind: "design_assertions", assertions: list.map((r) => ({ id: r.id, key: r.key, text: r.assertion })) });
  if (!a || a.error || !Array.isArray(a.results)) return null;
  const run = a as unknown as AssertionRun;
  const broke: string[] = [], fixed: string[] = []; let changed = false;
  for (const r of run.results) {
    const was = last.get(r.id); if (was !== r.pass) changed = true;
    if (was === true && !r.pass) { const f = r.lines.find((l) => !l.pass); broke.push(`${r.key || "#" + r.id}${f ? ": " + f.line + (f.detail ? " (" + f.detail + ")" : "") : ""}`); }
    if (was === false && r.pass) fixed.push(String(r.key || "#" + r.id));
    last.set(r.id, r.pass);
  }
  if ((changed || opts.fresh) && !E.viewOnly) {
    try { await call(`/api/projects/${projectId()}/requirements/results`, "POST", { docId: docId || undefined, seq, results: run.results.map((r) => ({ id: r.id, pass: r.pass, lines: r.lines.map((l) => ({ line: l.line, check: l.check, pass: l.pass, measured: l.measured, unit: l.unit, limit: l.limit, detail: l.detail })) })) }); }
    catch (e) { console.warn("assertion results not kept:", e); }
  }
  if (opts.tell) {
    const open = (): void => { if (assertionUi.open) assertionUi.open(); };
    if (broke.length) toast(`Requirement now failing: ${broke.slice(0, 2).join("; ")}${broke.length > 2 ? ` and ${broke.length - 2} more` : ""}`, 9000, { text: "Requirements", run: open }, "warning");
    else if (fixed.length) toast(`Requirement${fixed.length === 1 ? "" : "s"} met again: ${fixed.slice(0, 4).join(", ")}`, 5000);
  }
  return run;
}

/** A commit of yours on the board: the assertions are measured a moment later (several quick edits, once). */
export function noteAssertions(phase: string): void {
  if (phase !== "after" || !onBoard() || !projectId()) return;
  if (rowsFor === projectId() && !rows.length && Date.now() - rowsAt < 120000) return;   // the project has none
  clearTimeout(timer);
  timer = window.setTimeout(() => {
    if (running) { again = true; return; }
    running = true;
    void runDesignAssertions({ tell: true }).catch((e) => console.warn("assertions:", e)).then(() => { running = false; if (again) { again = false; noteAssertions("after"); } });
  }, 2500);
}
