// fieldshow.tsx — the one colour map of a part studio's viewport, and its legend.  Whoever has numbers per vertex
// (the Simulation panel's study, the Manufacturing check panel) hands them here as a `FieldSource` under its own
// name; the last one handed in is the one drawn (the others are kept, and come back when shown again).  This
// draws the colours (viewport/fieldmap.ts), the deformed shape and its swing for a mode, the marks
// (viewport/simmarks.ts) and the legend over the viewport's left edge.  One per studio (`fieldShowOf`).
import { useEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { cx } from "../../../shared/util";
import { displayOf } from "../inspect/appearance-display";
import { Store, perStudio, useStore } from "../inspect/store";
import type { PartStudio } from "../ui/studio";
import { FieldLayer, legendTicks, NEUTRAL_CSS, rampAt, rampCss, type FieldBody } from "./fieldmap";
import { MarkLayer, type Mark } from "./simmarks";

export interface FieldSource {
  /** who it is from ("simulation", "check") */
  owner: string;
  /** the legend's heading: "Von Mises stress", "Overhang" */
  title: string;
  /** the unit after the numbers ("MPa", "mm", "°", ""); none for a two-state map */
  unit: string;
  bodies: readonly FieldBody[];
  min: number; max: number;
  /** low is bad: red at the bottom */
  invert?: boolean;
  /** a map of two states (reached, not reached): bands, with these words at the bottom and the top */
  states?: [string, string];
  /** a line across the legend (the yield strength, a limit) */
  marker?: { value: number; label: string };
  /** what a vertex with no number means ("No material found") */
  neutral?: string;
  /** the top of the range was cut off here (a safety factor): "10 and over" */
  capped?: boolean;
  /** a deformed shape is there, drawn at this many times the real movement (a mode: its largest movement is 1) */
  scale?: number;
  modal?: boolean;
  /** a line under the legend (which mode and its frequency) */
  note?: string;
  marks?: readonly Mark[];
}

export interface FieldShowState {
  /** the owner whose source is drawn, or null */
  front: string | null;
  sources: { [owner: string]: FieldSource };
  /** draw the deformed shape (when the source has one) */
  deformed: boolean;
  /** swing a mode shape */
  animate: boolean;
  /** the marks of an owner whose panel is open but has no map on screen (setting a study up) */
  setup: { [owner: string]: readonly Mark[] };
  /** the bodies that are coloured, as body@rev (tests) */
  shown: string[];
}

export class FieldShow extends Store<FieldShowState> {
  private layer: FieldLayer | null = null;
  private marks: MarkLayer | null = null;
  private legend: { el: HTMLDivElement; root: Root } | null = null;
  private painted: { bodies: FieldSource["bodies"]; min: number; max: number; invert?: boolean; steps: number } | null = null;

  constructor(readonly studio: PartStudio) {
    super({ front: null, sources: {}, deformed: true, animate: true, setup: {}, shown: [] });
  }

  /** The source drawn now. */
  current(): FieldSource | null { const s = this.state; return s.front ? s.sources[s.front] || null : null; }

  /** Hand in (or take back, with null) an owner's numbers.  Handing them in puts them on screen. */
  setSource(owner: string, src: FieldSource | null, o: { front?: boolean } = {}): void {
    const sources = { ...this.state.sources };
    if (src) sources[owner] = src; else delete sources[owner];
    let front = this.state.front;
    if (!src && front === owner) front = null;
    if (src && o.front !== false) front = owner;
    const drawn = front === owner || this.state.front === owner;
    this.set({ sources, front });
    if (drawn) this.draw();
  }
  /** Show an owner's map again, or none (null). */
  showOwner(owner: string | null): void { this.set({ front: owner && this.state.sources[owner] ? owner : null }); this.draw(); }
  /** The marks to draw for an owner while its panel is open (the study being set up). */
  setSetupMarks(owner: string, marks: readonly Mark[] | null): void {
    const setup = { ...this.state.setup };
    if (marks && marks.length) setup[owner] = marks; else delete setup[owner];
    this.set({ setup });
    this.drawMarks();
  }
  setDeformed(on: boolean): void { this.set({ deformed: on }); this.drawDeform(); }
  setAnimate(on: boolean): void { this.set({ animate: on }); this.drawDeform(); }

  private ensure(): void {
    if (this.layer) return;
    const display = displayOf(this.studio);
    this.layer = new FieldLayer(this.studio.view, this.studio.viewport, () => display.apply());
    display.onApplied.push(() => this.layer?.reapplyHidden());
    this.marks = new MarkLayer(this.studio.view, this.studio.viewport);
    this.studio.view.onBodies.push(() => this.set({ shown: this.layer ? this.layer.shown.slice() : [] }));
    const el = document.createElement("div");
    el.className = "cad-field-legend-host";
    el.style.cssText = "position:static";
    this.studio.viewport.host.appendChild(el);
    const root = createRoot(el);
    root.render(<FieldLegend show={this} />);
    this.legend = { el, root };
  }

  private draw(): void {
    const src = this.current();
    if (!src && !this.layer) return;
    this.ensure();
    // the same numbers (only the marks changed): the colours stay as they are
    const paint = src ? { bodies: src.bodies, min: src.min, max: src.max, invert: src.invert, steps: src.states ? 2 : 0 } : null;
    const last = this.painted;
    if (!(paint && last && paint.bodies === last.bodies && paint.min === last.min && paint.max === last.max && paint.invert === last.invert && paint.steps === last.steps) && (paint || last)) this.layer!.set(paint);
    this.painted = paint;
    this.set({ shown: this.layer!.shown.slice() });
    this.drawDeform();
    this.drawMarks();
  }
  private drawDeform(): void {
    const layer = this.layer; if (!layer) return;
    const src = this.current(), s = this.state;
    const has = !!src && src.scale !== undefined && src.bodies.some((b) => b.deformed);
    if (has && s.deformed && src!.modal && s.animate) layer.setAnimate(true);
    else { layer.setAnimate(false, has && s.deformed ? 1 : 0); }
  }
  private drawMarks(): void {
    const src = this.current(), setup = this.state.setup;
    const marks = src ? src.marks || [] : Object.values(setup)[0] || [];
    if (!marks.length && !this.marks) return;
    this.ensure();
    this.marks!.set(marks);
  }

  dispose(): void {
    this.layer?.dispose(); this.marks?.dispose();
    if (this.legend) { this.legend.root.unmount(); this.legend.el.remove(); }
    this.layer = null; this.marks = null; this.legend = null;
  }
}

export const fieldShowOf = (studio: PartStudio): FieldShow => perStudio(studio, "field-show", (s) => new FieldShow(s));

// ---------------------------------------------------------------- the legend
/** A number for the legend: four significant figures, no trailing zeros. */
export function legendNumber(v: number): string {
  if (!Number.isFinite(v)) return "–";
  const a = Math.abs(v);
  if (a !== 0 && (a < 1e-3 || a >= 1e6)) return v.toExponential(2);
  return String(Number(v.toPrecision(4)));
}

const BAR_H = 150;

function Bar({ src }: { src: FieldSource }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current; if (!c) return;
    const g = c.getContext("2d"); if (!g) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = 12 * dpr; c.height = BAR_H * dpr;
    for (let y = 0; y < c.height; y++) {
      // the top of the bar is the top of the range
      const v = src.max - ((y + 0.5) / c.height) * (src.max - src.min);
      g.fillStyle = rampCss(rampAt(v, src.min, src.max, src.invert, src.states ? 2 : 0));
      g.fillRect(0, y, c.width, 1);
    }
  }, [src]);
  return <canvas ref={ref} className="block flex-none border border-line" style={{ width: 12, height: BAR_H }} aria-hidden="true" />;
}

function FieldLegend({ show }: { show: FieldShow }) {
  const s = useStore(show, (x) => x);
  const src = s.front ? s.sources[s.front] : null;
  if (!src) return null;
  const span = src.max - src.min;
  const yOf = (v: number) => (span > 0 ? (1 - (v - src.min) / span) * BAR_H : BAR_H / 2);
  const ticks = src.states ? [] : legendTicks(src.min, src.max, 5);
  const hasNaN = !!src.neutral && src.bodies.some((b) => b.values && Array.prototype.some.call(b.values, (v: number) => Number.isNaN(v)));
  const deformable = src.scale !== undefined && src.bodies.some((b) => b.deformed);
  const marker = src.marker && src.marker.value >= src.min && src.marker.value <= src.max ? src.marker : null;
  const coloured = s.shown.length > 0;
  return (
    <div className="cad-field-legend absolute left-2 top-2 z-[3] w-[176px] bg-panel border border-line shadow-sm text-xs text-ink select-none"
      data-field-legend={src.owner} data-field-title={src.title} role="figure" aria-label={`Legend: ${src.title}`}>
      <div className="flex items-center gap-1 h-[20px] pl-1.5 pr-0.5 bg-bench border-b border-line font-semibold">
        <span className="flex-1 min-w-0 truncate" title={src.title}>{src.title}</span>
        {src.unit ? <span className="mono font-normal text-ink-3">{src.unit}</span> : null}
        <button type="button" className="btn sm ghost px-1 h-[18px] min-h-0 font-normal" title="Hide the colours" aria-label="Hide the colours" data-field-hide onClick={() => show.showOwner(null)}>×</button>
      </div>
      <div className="flex gap-1.5 px-1.5 py-1.5">
        <Bar src={src} />
        <div className="relative flex-1 mono" style={{ height: BAR_H }}>
          {src.states ? <>
            <span className="absolute left-0 top-0 leading-[14px]" data-legend-state="1">{src.states[1]}</span>
            <span className="absolute left-0 bottom-0 leading-[14px]" data-legend-state="0">{src.states[0]}</span>
          </> : ticks.map((t) => (
            <span key={t} className="absolute left-0 leading-[14px] -translate-y-1/2 flex items-center gap-1" style={{ top: yOf(t) }}>
              <span className="inline-block w-1 h-px bg-ink-3" aria-hidden="true" />{legendNumber(t)}{src.capped && t === ticks[ticks.length - 1] && Math.abs(t - src.max) < span * 0.02 ? "+" : ""}
            </span>
          ))}
          {marker ? (
            <span className="absolute -left-[22px] right-0 leading-[12px] -translate-y-1/2 flex items-center text-ink font-sans pointer-events-none" style={{ top: yOf(marker.value) }} data-legend-marker={marker.value}>
              <span className="inline-block w-[18px] h-[2px] bg-ink" aria-hidden="true" /><span className="ml-auto bg-panel pl-1 truncate">{marker.label}</span>
            </span>
          ) : null}
        </div>
      </div>
      {src.marker && !marker ? <div className="px-1.5 pb-1 text-ink-2">{src.marker.label} is {src.marker.value > src.max ? "above" : "below"} the range</div> : null}
      {!src.states ? <div className="px-1.5 pb-1 mono text-ink-2 flex justify-between"><span>min {legendNumber(src.min)}</span><span>max {legendNumber(src.max)}{src.capped ? "+" : ""}</span></div> : null}
      {hasNaN ? <div className="flex items-center gap-1 px-1.5 pb-1 text-ink-2"><span className="inline-block w-3 h-3 border border-line" style={{ background: NEUTRAL_CSS }} aria-hidden="true" />{src.neutral}</div> : null}
      {src.note ? <div className="px-1.5 pb-1 text-ink-2" data-legend-note>{src.note}</div> : null}
      {!coloured ? <div className="px-1.5 pb-1 text-warn" data-legend-stale>The model changed: run it again to colour it.</div> : null}
      {deformable ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-1.5 py-1 border-t border-line">
          <label className="flex items-center gap-1"><input type="checkbox" className="m-0 accent-blue" checked={s.deformed} data-field-deformed onChange={(e) => show.setDeformed(e.target.checked)} />Deformed</label>
          {src.modal ? <label className={cx("flex items-center gap-1", !s.deformed && "text-ink-3")}><input type="checkbox" className="m-0 accent-blue" checked={s.animate} disabled={!s.deformed} data-field-animate onChange={(e) => show.setAnimate(e.target.checked)} />Animate</label> : null}
          <span className="mono text-ink-3" title={src.modal ? "The mode's shape is drawn so its largest movement is this many millimetres" : "The movement is drawn this many times larger than it is"} data-field-scale={src.scale}>{src.modal ? `${legendNumber(src.scale!)} mm` : `×${legendNumber(src.scale!)}`}</span>
        </div>
      ) : null}
    </div>
  );
}
