// coach.ts — teaching the keys without getting in the way (R10, R11):
//
//   tipOnce(id)   after a command that has a key was run with the mouse (a toolbar button, a menu row, the marking
//                 menu), the status bar's message says once per session "Tip: press E for Extrude".  The frame's
//                 status bar shows `useCoachTip()`; it goes after a few seconds, or with the next tip.
//   KeyOverlay    (coach-overlay.tsx) holding Alt (Option on a Mac) for half a second shows every visible toolbar
//                 button's key over it (ExposeHK); letting go hides them again.
//
// Pure apart from the timer and the session memory: no React here, so it can be called from anywhere.
import { keyBindings, shortcutOf } from "./keymap-store";

export interface CoachTip { id: string; text: string; key: string; title: string; at: number }

/** How long a tip stays in the status bar (ms). */
export const TIP_MS = 8000;
const SESSION_KEY = "junction.cad.coached";

let current: CoachTip | null = null;
let timer = 0;
const listeners = new Set<() => void>();
const told = new Set<string>(read());
/** Another editor's keys (the assembly's): where a command's key and name are found when the part studio has none. */
const lookups: ((id: string) => { key?: string; title?: string } | null)[] = [];

function read(): string[] {
  try { const v = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "[]"); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch { return []; }
}
function keep(): void { try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(Array.from(told))); } catch { /* private mode: this page only */ } }
function tell(): void { for (const fn of Array.from(listeners)) fn(); }

/** Let another editor's keys be found by `tipOnce` (the assembly registers its own). */
export function addCoachLookup(fn: (id: string) => { key?: string; title?: string } | null): void { lookups.push(fn); }

/** The words of a tip: "Tip: press E for Extrude". */
export const tipWords = (key: string, title: string): string => `Tip: press ${key} for ${title.replace(/…$/, "")}`;

/**
 * A command that has a key was just run with the mouse: say its key once this session.  `o` gives the key and the
 * name when the caller knows them better (the assembly's commands); otherwise the part studio's keys say.
 */
export function tipOnce(commandId: string, o: { key?: string; title?: string } = {}): void {
  if (!commandId || told.has(commandId)) return;
  const other = lookups.map((fn) => fn(commandId)).find((x) => x && x.key) || null;
  const key = o.key || safe(() => shortcutOf(commandId)) || other?.key;
  if (!key) return;
  const title = o.title || safe(() => keyBindings().find((b) => b.id === commandId)?.title) || other?.title || commandId;
  told.add(commandId); keep();
  current = { id: commandId, key, title, text: tipWords(key, title), at: Date.now() };
  clearTimeout(timer);
  timer = (typeof window !== "undefined" ? window : globalThis).setTimeout(() => { current = null; tell(); }, TIP_MS) as unknown as number;
  tell();
}
function safe<T>(fn: () => T): T | undefined { try { return fn(); } catch { return undefined; } }

/** The tip showing now, or null. */
export const coachTip = (): CoachTip | null => current;
export const subscribeCoach = (fn: () => void): (() => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
/** Put the tip away (the status bar's own message took its place). */
export function clearCoachTip(): void { if (current) { current = null; clearTimeout(timer); tell(); } }
/** For tests: forget what this session was told. */
export function resetCoach(): void { told.clear(); keep(); clearCoachTip(); }
