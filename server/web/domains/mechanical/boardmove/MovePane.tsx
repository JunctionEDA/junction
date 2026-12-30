// MovePane.tsx — Move board part's dialog, for the part studio and the assembly alike (session.ts holds what it shows
// and does; Handles.tsx draws the part's outline, the arrows and the ring over the view).
//
//   Part            from the list of the board's parts, or a click on it in the view
//   Line up with    a hole, an edge, a face or a point of the model, clicked; where that has a direction along the
//                   board (a hole in a side wall), the part goes in line with it and keeps its distance, or on it
//   Point           which point of the part the numbers are for and the turn is about
//   X, Y, Angle     the board editor's numbers; Side turns it over
// Under them: how far it goes, and what would be wrong with it there.
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { cx } from "../../../shared/util";
import { fieldFactor, fieldText, fieldUnit, num, parseField, type Quantity, type Units } from "../document/units";
import { lockText } from "../../pcb/exports/board-move";
import { DialogShell, GRID_LABEL, GRID_ROW, scrubHandlers } from "../ui/DialogShell";
import { FilterSelect } from "../ui/FilterList";
import { Glyph } from "../ui/Glyph";
import { tipHandlers } from "../ui/Tip";
import { Handles } from "./Handles";
import type { MoveSession } from "./session";
import { describeMove, moveWarnings, tracksNote } from "./words";

export const MOVE_ICON = '<path class="f" d="M3 15l9-4 9 4-9 4z"/><path d="M3 15l9-4 9 4-9 4z"/><path d="M12 13V3M9 6l3-3 3 3"/><path d="M8.5 15l3.5-1.5 3.5 1.5-3.5 1.5z"/>';
const TURN_LEFT = '<path d="M5 8a8 8 0 1 1-1.5 6"/><path d="M4 3v5h5"/>', TURN_RIGHT = '<path d="M19 8a8 8 0 1 0 1.5 6"/><path d="M20 3v5h-5"/>', PICK = '<path d="M5 3l6 16 2.2-6.8L20 10z"/>';
const row = cx(GRID_ROW, "items-center");
const SEG = "seg flex w-full min-w-0 [&>button]:flex-1 [&>button]:min-w-0 [&>button]:h-6 [&>button]:min-h-0 [&>button]:text-sm [&>button]:px-1";

/** A number of the place, in the document's units: a bare number, one with its unit, or a sum ("25.4 + 1 in"). */
function Num({ label, hint, value, quantity, units, step, set, param, after }: { label: string; hint: string; value: number | null; quantity: Quantity; units: Units; step: number; set(v: number): void; param: string; after?: ReactNode }) {
  const shown = value === null ? "" : fieldText(Math.round(value * 1e6) / 1e6, quantity, units);
  const [text, setText] = useState<string | null>(null);          // what is being typed; null: what the part says
  const typed = text === null ? null : parseField(text, quantity, units), bad = text !== null && !typed;
  const factor = fieldFactor(quantity, units), unit = fieldUnit(quantity, units);
  const nudge = (n: number) => { if (value !== null) { setText(null); set(Number(num(value / factor + n * (step / factor), 6)) * factor); } };
  return (
    <div className={row}>
      <span className={cx(GRID_LABEL, "cursor-ew-resize")} {...tipHandlers({ title: label, hint: `${hint} Drag this to change it, or use ↑ and ↓ in the box (Shift: ten steps).` })} {...scrubHandlers({ value, step, set })}>{label}</span>
      <span className="flex items-center gap-1.5 min-w-0">
        <input className={cx("input mono w-full min-w-0 h-6 min-h-0 py-0", bad && "bad")} inputMode="decimal" value={text ?? shown} disabled={value === null} data-param={param} aria-label={label} aria-invalid={bad || undefined}
          title={bad ? "This does not come to a number." : undefined}
          onChange={(ev) => { setText(ev.target.value); const t = parseField(ev.target.value, quantity, units); if (t && Number.isFinite(t.value)) set(t.value); }}
          onBlur={() => setText(null)}
          onKeyDown={(ev) => { if (ev.key === "ArrowUp" || ev.key === "ArrowDown") { ev.preventDefault(); ev.stopPropagation(); nudge((ev.key === "ArrowUp" ? 1 : -1) * (ev.shiftKey ? 10 : 1)); } }} />
        {unit ? <span className="flex-none w-6 text-ink-2 font-mono text-sm">{unit}</span> : null}
        {after}
      </span>
    </div>
  );
}

function Icon({ svg, title, hint, shortcut, run, disabled, on, attrs }: { svg: string; title: string; hint?: string; shortcut?: string; run(): void; disabled?: boolean; on?: boolean; attrs?: { [k: string]: string } }) {
  return (
    <button type="button" className={cx("btn sm flex-none p-0 w-6 h-6 min-h-0 justify-center", on && "border-blue shadow-[0_0_0_1px_var(--color-blue)]")} aria-label={title} aria-pressed={on} disabled={disabled} {...attrs} {...tipHandlers({ title, hint, shortcut })} onClick={run}>
      <Glyph svg={svg} size={14} />
    </button>
  );
}

export function MovePane({ session, children }: { session: MoveSession; /** more of the host's own under the place (Keep it there, in a part studio) */ children?: ReactNode }) {
  const s = useSyncExternalStore(session.subscribe, session.getState);
  const units = session.host.units(), parts = session.parts(), at = session.at(), aim = session.aim(), was = session.was();
  const several = new Set(parts.map((p) => p.board)).size > 1;
  const why = session.why(), no = s.part ? session.board()?.readOnly() || "" : "", item = session.item();
  const square = session.squareAngle(), step = session.step();
  const far = s.from && s.to && was && at && session.moved ? describeMove(s.from, s.to, was, at, units) : "";
  const armed = s.arm === "target", canvas = session.host.viewport.canvas;
  // the keys (R, F, the arrows, Enter) are the view's from the start
  const first = useRef(true);
  useEffect(() => { if (first.current) { first.current = false; canvas.focus(); } }, [canvas]);
  const pick = () => { session.arm(armed ? null : "target"); canvas.focus(); };
  return (
    <>
      <Handles session={session} />
      <DialogShell className="cad-dialog" iconId="tool:board-move" icon={MOVE_ICON} name={s.name ? `Move ${s.name}` : "Move board part"} type="Move a part of the board from here" attrs={{ "data-board-move": s.part || "" }}
        onAccept={() => void session.accept()} onCancel={() => session.close()} acceptAttrs={{ "data-accept": true }} cancelAttrs={{ "data-cancel": true }}
        acceptTip={{ title: "Move it on the board", shortcut: "Enter", hint: "Everybody who has the board open sees it move.", why: why || null }} cancelTip={{ title: "Cancel", shortcut: "Esc", hint: "The part stays where it is." }}>
        {no ? <p className="callout warn m-0 text-sm" role="status" data-move-readonly>{no}</p> : null}
        <div className={row}>
          <span className={GRID_LABEL}>Part</span>
          <span className="flex items-center gap-1 min-w-0">
            <FilterSelect className="input h-6 min-h-0 py-0 px-1.5 text-sm flex-1" label="Part of the board" data={{ param: "part" }} value={s.part ? `${s.board}|${s.part}` : ""}
              onChange={(v) => { const i = v.indexOf("|"); session.choose(v.slice(0, i), v.slice(i + 1)); canvas.focus(); }}
              options={[...(s.part ? [] : [{ value: "", label: s.arm === "part" ? "Click a part, or choose one" : "Choose a part" }]), ...parts.map((p) => ({ value: `${p.board}|${p.part}`, label: p.value ? `${p.name}  ${p.value}` : p.name, ...(several ? { group: p.boardName } : {}) }))]} />
            <Icon svg={PICK} title="Click a part in the view" on={s.arm === "part"} attrs={{ "data-pick-part": "" }} run={() => { session.arm(s.arm === "part" ? null : "part"); canvas.focus(); }} />
          </span>
        </div>
        {s.part ? (
          <>
            <div className={cx(GRID_ROW, "items-start")}>
              <span className={GRID_LABEL} {...tipHandlers({ title: "Line up with", hint: "A hole or its rim, an edge, a face, a point, a plane or a sketch curve of the model. The part goes to it, or in line with it." })}>Line up with</span>
              <span className="flex flex-col gap-1 min-w-0">
                <span role="button" tabIndex={0} className={cx("flex min-w-0 items-center min-h-6 pl-1.5 pr-0.5 rounded-sm border bg-panel cursor-pointer outline-none", armed ? "border-blue shadow-[0_0_0_1px_var(--color-blue)]" : "border-line hover:border-line-2")} data-pick-field="target" data-armed={armed || undefined}
                  {...tipHandlers({ title: armed ? "Listening" : "Click to choose", hint: armed ? "Click a hole, an edge, a face or a point of the model. Esc or a click here stops." : "Then click in the model." })}
                  onClick={pick} onKeyDown={(ev) => { if (ev.key === " ") { ev.preventDefault(); pick(); } }}>
                  <span className={cx("flex-1 truncate", !s.held && (armed ? "text-ink-2" : "text-ink-3"))} data-held={s.held ? s.held.label : undefined}>{s.held ? s.held.label : armed ? "Click a hole, edge or face" : "Nothing"}</span>
                  {s.held ? <button type="button" className="btn sm ghost p-0 w-5 h-5 min-h-0 justify-center text-ink-3" aria-label="Line up with nothing" data-held-remove onClick={(ev) => { ev.stopPropagation(); session.letGo(); }}>×</button> : null}
                </span>
                {s.held && aim?.line ? (
                  <span className={SEG} data-param="mode">
                    <button type="button" className={cx(s.held.mode === "line" && "on")} aria-pressed={s.held.mode === "line"} data-mode="line" {...tipHandlers({ title: "In line", hint: "Straight in front of it: the part keeps its distance." })} onClick={() => session.setMode("line")}>In line with it</button>
                    <button type="button" className={cx(s.held.mode === "on" && "on")} aria-pressed={s.held.mode === "on"} data-mode="on" {...tipHandlers({ title: "On it", hint: "Right at its middle." })} onClick={() => session.setMode("on")}>On it</button>
                  </span>
                ) : null}
              </span>
            </div>
            <div className={row}>
              <span className={GRID_LABEL} {...tipHandlers({ title: "Point", hint: "The point of the part that X and Y are for, that is lined up, and that it turns about. The board editor's own numbers are for the anchor." })}>Point</span>
              <FilterSelect className="input h-6 min-h-0 py-0 px-1.5 text-sm w-full" label="Point of the part" data={{ param: "spot" }} value={s.spot} onChange={(v) => { session.setSpot(v); canvas.focus(); }} options={session.spots().map((x) => ({ value: x.value, label: x.label }))} />
            </div>
            <Num label="X" hint="To the right on the board, as the board editor counts it." param="x" value={at ? at[0] : null} quantity="length" units={units} step={step} set={(v) => session.setX(v)} />
            <Num label="Y" hint="Down the board, as the board editor counts it." param="y" value={at ? at[1] : null} quantity="length" units={units} step={step} set={(v) => session.setY(v)} />
            <Num label="Angle" hint="Counter-clockwise, seen from the front of the board." param="angle" value={s.to ? s.to.rot : null} quantity="angle" units={units} step={5} set={(v) => session.setAngle(v)}
              after={<><Icon svg={TURN_LEFT} title="Turn 90° counter-clockwise" shortcut="R" attrs={{ "data-turn": "90" }} run={() => session.turnBy(90)} /><Icon svg={TURN_RIGHT} title="Turn 90° clockwise" shortcut="Shift+R" attrs={{ "data-turn": "-90" }} run={() => session.turnBy(-90)} /></>} />
            {square !== null ? <div className={row}><span /><button type="button" className="btn sm h-6 min-h-0 justify-center text-sm" data-square={square} onClick={() => session.setAngle(square)}>{`Turn it square to it: ${num(square, 2)}°`}</button></div> : null}
            <div className={row}>
              <span className={GRID_LABEL}>Side</span>
              <span className={SEG} data-param="side">
                {(["front", "back"] as const).map((x) => <button key={x} type="button" className={cx(s.to?.side === x && "on")} aria-pressed={s.to?.side === x} data-side={x} {...tipHandlers({ title: x === "front" ? "Front" : "Back", hint: "Turns the part over about its point.", shortcut: "F" })} onClick={() => session.setSide(x)}>{x === "front" ? "Front" : "Back"}</button>)}
              </span>
            </div>
            {children}
            {s.lock && item ? (
              <div className="callout warn flex flex-col gap-1 m-0 text-sm" role="status" data-move-locked>
                <span>{lockText(item, s.lock)}</span>
                <label className="flex items-center gap-1.5 cursor-pointer"><input type="checkbox" className="m-0" checked={s.anyway} data-param="anyway" onChange={(ev) => session.setAnyway(ev.target.checked)} /><span>Move it anyway (it stays locked)</span></label>
              </div>
            ) : null}
            {moveWarnings(s.notes).map((w) => <p key={w} className="callout warn m-0 text-sm" role="status" data-move-warning>{w}</p>)}
            {session.moved && s.tracks ? <p className="note m-0 text-sm" data-move-tracks={s.tracks}>{tracksNote(s.tracks)}</p> : null}
            <p className="note m-0 text-sm flex items-baseline gap-2" data-move-far={far}>
              <span className="flex-1">{far || "Drag the part, its arrows or its ring, or type where it goes."}</span>
              {far ? <button type="button" className="btn sm ghost h-5 min-h-0 px-1 text-xs flex-none" data-move-reset onClick={() => session.reset()}>Put it back</button> : null}
            </p>
          </>
        ) : <p className="note m-0 text-sm">{parts.length ? "Click a part of the board, or choose one from the list." : "The board has no parts yet."}</p>}
      </DialogShell>
    </>
  );
}
