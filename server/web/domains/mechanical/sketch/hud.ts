// hud.ts — the measures at the pointer while a sketch tool is in hand, and typing into them.  They show what is
// about to be made (a length, a width, a setback); typing a number sets the first of them, Tab goes on to the next,
// and one that was typed stays as typed.  What is typed is read as in a dimension: a number in the document's unit,
// with a unit of its own ("0.5 in"), or an expression with the part studio's variables ("width/2", "#wall").
//
// Shared by the engine of the drawing tools (sketch/draw.ts) and the tools that cut corners (sketch/modify.ts).
import { angText, lenText } from "./dims";
import type { SketchEditor } from "./editor";

/** A measure of the shape being drawn, shown at the pointer; typing a value fixes it. */
export interface Field { key: string; label: string; unit: "mm" | "deg" | "n"; value: number }   // n: a plain number (a count, a ratio)
export type Typed = { [key: string]: number };
/** For a value that was typed as more than a number, what was typed: a dimension made from it keeps it (`expr`). */
export type Texts = { [key: string]: string };

/** What may be typed: a value starts with a digit, a point, a bracket or a variable's #, and goes on with anything an expression has. */
export const startsValue = (key: string): boolean => /^[0-9.(#]$/.test(key);
export const continuesValue = (key: string): boolean => /^[0-9a-z_#.,+\-*/^()"' °×÷]$/i.test(key);

/** A value a tool keeps from one use to the next, with what was typed for it when that was more than a number. */
export interface Kept { value: number; text?: string }
/**
 * A kept value as it is now: an expression is worked out again, because its variables may have changed, and it is
 * let go of where it means nothing (the tools keep their values from one part studio to another).
 */
export function kept(ed: SketchEditor, k: Kept, angle = false): Kept {
  if (!k.text) return k;
  try { const v = ed.typed(k.text, angle).value; if (v > 0) { k.value = v; return k; } } catch { /* not known here */ }
  delete k.text;
  return k;
}

export class Measures {
  typed: Typed = {};
  texts: Texts = {};
  private buffer = "";
  private field = 0;
  private readonly el: HTMLDivElement;

  constructor(private readonly ed: SketchEditor) {
    this.el = document.createElement("div");
    this.el.className = "cad-hud";
    this.el.style.cssText = "position:absolute;z-index:3;pointer-events:none;display:none;gap:6px;padding:2px 6px;border:1px solid var(--line);border-radius:var(--r-2);background:var(--panel);color:var(--ink);font:var(--fs-xs) var(--mono);white-space:nowrap;box-shadow:var(--shadow)";
    ed.studio.viewport.host.appendChild(this.el);
  }
  remove(): void { this.el.remove(); }

  /** A value is being typed. */
  get typing(): boolean { return this.buffer !== ""; }
  /** Something was typed, or is being typed. */
  get any(): boolean { return this.typing || Object.keys(this.typed).length > 0; }
  /** Take back what was typed, and start at the first measure again. */
  clear(): void { this.typed = {}; this.texts = {}; this.drop(); this.field = 0; }
  /** Take back only what is being typed. */
  drop(): void { this.buffer = ""; }

  /** Take what is being typed as the value of its measure.  False when it is not a value: that is said, and it stays to be corrected. */
  take(fields: readonly Field[]): boolean {
    if (!this.buffer) return true;
    const f = fields[this.field]; if (!f) { this.buffer = ""; return true; }
    const say = (text: string) => { this.ed.studio.host.toast(text, 3000); return false; };
    if (f.unit === "n") {
      const n = Number(this.buffer);
      if (!(n > 0) || !Number.isFinite(n)) return say("Type a number above zero.");
      this.typed = { ...this.typed, [f.key]: n }; this.buffer = "";
      return true;
    }
    let v: { value: number; isExpression: boolean };
    try { v = this.ed.typed(this.buffer, f.unit === "deg"); }
    catch (err) { return say(`${(err as Error).message} Type ${f.unit === "mm" ? "a length, like 25, 1.5 in or width/2" : "an angle, like 30"}.`); }
    if (f.unit === "mm" && !(v.value > 0)) return say("Type a length above zero.");
    this.typed = { ...this.typed, [f.key]: v.value };
    const { [f.key]: _old, ...texts } = this.texts;
    this.texts = v.isExpression ? { ...texts, [f.key]: this.buffer.trim() } : texts;
    this.buffer = "";
    return true;
  }

  /** Tab, Backspace and the characters of a value.  True when the key was used. */
  key(ev: KeyboardEvent, fields: readonly Field[]): boolean {
    if (!fields.length) return false;
    if (ev.key === "Tab") { if (this.take(fields)) this.field = (this.field + (ev.shiftKey ? fields.length - 1 : 1)) % fields.length; return true; }
    if (ev.key === "Backspace" && this.buffer) { this.buffer = this.buffer.slice(0, -1); return true; }
    if (ev.key.length === 1 && (this.buffer ? continuesValue(ev.key) : startsValue(ev.key))) { this.buffer += ev.key; return true; }
    return false;
  }

  /**
   * Show the measures beside the pointer (null: hide them), below it on the right, or on the side of it `to` points to
   * (on screen).  Near an edge of the view they go to the other side.
   */
  show(ev: { clientX: number; clientY: number } | null, fields: readonly Field[], to: { x: number; y: number } = { x: 1, y: 1 }): void {
    const el = this.el;
    if (!ev || !fields.length) { el.style.display = "none"; return; }
    if (this.field >= fields.length) this.field = 0;
    el.replaceChildren(...fields.map((f, i) => {
      const s = document.createElement("span");
      const typing = i === this.field && this.buffer !== "", fixed = f.key in this.typed;
      s.dataset.field = f.key;
      const v = fixed ? this.typed[f.key] : f.value;
      s.textContent = `${f.label} ${typing ? this.buffer : f.unit === "n" ? String(Math.round(v * 1000) / 1000) : (f.unit === "deg" ? angText : lenText)(v)}`;
      s.style.cssText = typing ? "outline:1px solid var(--blue);outline-offset:1px;border-radius:2px" : fixed ? "font-weight:600" : i === this.field ? "" : "color:var(--ink-3)";
      return s;
    }));
    el.style.display = "flex";
    const h = this.ed.studio.viewport.host.getBoundingClientRect(), x = ev.clientX - h.left, y = ev.clientY - h.top, w = el.offsetWidth, t = el.offsetHeight;
    const right = x + 16, left = x - w - 12, below = y + 18, above = y - t - 14;
    el.style.left = Math.max(4, (to.x < 0 ? left >= 4 : right + w > h.width - 4) ? left : right) + "px";
    el.style.top = Math.max(4, (to.y < 0 ? above >= 4 : below + t > h.height - 4) ? above : below) + "px";
  }
}
