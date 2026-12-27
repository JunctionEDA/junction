// FastenPane.tsx — Fasten's form in the Properties pane (tools/fasten.ts holds what it shows and does).
//
//   Hole        the hole being fastened: listening for a click while none is chosen (the one under the pointer
//               is described as it is hovered, and its screw drawn as a ghost); click it to pick another
//   Stack       the parts the hole runs through, top to bottom: each part's bore, how deep, its thread,
//               counterbore or countersink; then the grip and what takes the thread
//   Fastener    Size from the standard sizes, Head as a segmented control (a head that size is not made with is
//               greyed), Length offered from the stocked lengths, washers and nut as check boxes
//   Holes       every hole like it, marked in the model, with the check box that takes them too
// Or, where the click found no hole:
//   Add holes   the Hole features that would make one in each part on the line, by size, and whether the last
//               part is tapped; Accept writes them into each part's own part studio
import { cx } from "../../../shared/util";
import { Select } from "../../../shared/components/Select";
import { DialogShell, GRID_LABEL, GRID_ROW, PaneBox } from "../../mechanical/ui/DialogShell";
import { tipHandlers } from "../../mechanical/ui/Tip";
import type { FastenStack, StackLayer } from "../model/fasten";
import { fasten, fastenUi, HARDWARE, HEADS, STOCK_LENGTHS, type FastenUi } from "../tools/fasten";
import type { AssemblyEditor } from "./assembly";
import { useAssembly } from "./parts";

const row = cx(GRID_ROW, "items-center");
const SEG = "seg flex w-full min-w-0 [&>button]:flex-1 [&>button]:min-w-0 [&>button]:h-6 [&>button]:min-h-0 [&>button]:text-sm [&>button]:px-1";
const ICON = '<path class="f" d="M7 3h10v4H7z"/><path d="M7 3h10v4H7z"/><path d="M10 7v12l2 2 2-2V7"/><path class="t" d="M10 10.5h4M10 13.5h4M10 16.5h4"/>';
const mm = (v: number) => `${Math.round(v * 100) / 100}`;

function layerNote(l: StackLayer): string {
  const out: string[] = [];
  if (l.thread) out.push(l.thread.designation);
  if (l.cbore) out.push(`counterbore ⌀${mm(l.cbore.diameter)} × ${mm(l.cbore.depth)}`);
  if (l.csink) out.push(`countersink ⌀${mm(l.csink.diameter)} × ${mm(l.csink.angle)}°`);
  if (l.blind) out.push("blind");
  return out.join(", ");
}

/** The parts the hole runs through, as a small table: part, bore, depth, what else. */
function StackTable({ stack }: { stack: FastenStack }) {
  return (
    <div className="rounded-sm border border-line bg-panel overflow-hidden" data-fasten-stack={stack.layers.length}>
      <div className="grid grid-cols-[minmax(0,1fr)_52px_52px] h-[20px] items-center px-1.5 bg-bench border-b border-line text-xs text-ink-3">
        <span>Part</span><span className="text-right">Bore</span><span className="text-right">Depth</span>
      </div>
      {stack.layers.map((l, i) => {
        const note = layerNote(l);
        return (
          <div key={`${l.instance}|${l.face}|${i}`} className="border-b border-line-soft last:border-b-0 px-1.5 py-0.5" data-layer={l.name}>
            <div className="grid grid-cols-[minmax(0,1fr)_52px_52px] items-center min-h-[18px]">
              <span className="truncate">{l.name}</span>
              <span className="mono text-right">⌀{mm(l.diameter)}</span>
              <span className="mono text-right">{mm(l.to - l.from)}</span>
            </div>
            {note ? <div className="text-xs text-ink-3 truncate" title={note}>{note}</div> : null}
          </div>
        );
      })}
    </div>
  );
}

function Hole({ assembly, u }: { assembly: AssemblyEditor; u: FastenUi }) {
  const armed = u.phase === "pick";
  const what = u.phase === "fasten" && u.stack ? `${u.stack.layers[0].name}: ⌀${mm(u.stack.layers[0].diameter)} hole` : u.phase === "offer" ? "No hole there" : "Click a hole in the model";
  return (
    <div className={row}>
      <span className={GRID_LABEL}>Hole</span>
      <span role="button" tabIndex={0} className={cx("flex min-w-0 items-center min-h-6 px-1.5 rounded-sm border bg-panel cursor-pointer outline-none", armed ? "border-blue shadow-[0_0_0_1px_var(--color-blue)]" : "border-line hover:border-line-2")}
        data-pick-field="hole" data-armed={armed || undefined} {...tipHandlers({ title: armed ? "Listening" : "Pick another hole", hint: armed ? "Click the wall or the rim of a hole, on the side the screw's head goes. A flat face with no hole offers to add one." : "Click here, then a hole in the model" })}
        onClick={() => { if (!armed) fasten.repick(assembly); }} onKeyDown={(ev) => { if (ev.key === " " && !armed) { ev.preventDefault(); fasten.repick(assembly); } }}>
        <span className={cx("flex-1 truncate", armed && "text-ink-2")}>{what}</span>
      </span>
    </div>
  );
}

function Fastener({ assembly, u }: { assembly: AssemblyEditor; u: FastenUi }) {
  const c = u.choice, p = u.proposal;
  if (!c) return null;
  const hw = HARDWARE.find((h) => h.size === c.size);
  const set = (patch: Parameters<typeof fasten.setChoice>[1]) => fasten.setChoice(assembly, patch);
  return (
    <PaneBox title="Fastener" attrs={{ "data-box": "fastener" }}>
      <label className={row}>
        <span className={GRID_LABEL}>Size</span>
        <Select className="input h-6 min-h-0 py-0 px-1.5 text-sm w-full" value={c.size} label="Size" data={{ param: "size" }} onChange={(v) => set({ size: v })}
          options={HARDWARE.map((h) => ({ value: h.size, label: `${h.size} × ${h.pitch}` }))} />
      </label>
      <div className={row}>
        <span className={GRID_LABEL}>Head</span>
        <span className={SEG} data-param="head">
          {HEADS.map((h) => {
            const made = !!hw && !!hw.head[h.value];
            return <button key={h.value} type="button" className={cx(c.head === h.value && "on")} aria-pressed={c.head === h.value} disabled={!made} data-head={h.value}
              title={made ? `${h.label} head` : `${c.size} is not made with a ${h.label.toLowerCase()} head`} onClick={() => set({ head: h.value })}>{h.label}</button>;
          })}
        </span>
      </div>
      <label className={row}>
        <span className={GRID_LABEL}>Length</span>
        <Select className="input h-6 min-h-0 py-0 px-1.5 text-sm w-full" value={String(c.length)} label="Length" data={{ param: "length" }} onChange={(v) => set({ length: Number(v) })}
          options={[{ value: "0", label: p && !c.length ? `For the stack: ${p.length} mm` : "For the stack" }, ...STOCK_LENGTHS.map((l) => ({ value: String(l), label: `${l} mm` }))]} />
      </label>
      <label className={cx(row, "cursor-pointer")}><span /><span className="flex items-center gap-1.5 h-6"><input type="checkbox" className="m-0" checked={c.washer} data-param="washer" onChange={(ev) => set({ washer: ev.target.checked })} /><span>Washer under the head</span></span></label>
      {p && !p.tapped ? <>
        <label className={cx(row, "cursor-pointer")}><span /><span className="flex items-center gap-1.5 h-6"><input type="checkbox" className="m-0" checked={c.nut} data-param="nut" onChange={(ev) => set({ nut: ev.target.checked })} /><span>Nut</span></span></label>
        <label className={cx(row, "cursor-pointer", !c.nut && "opacity-50")}><span /><span className="flex items-center gap-1.5 h-6"><input type="checkbox" className="m-0" checked={c.nut && c.nut_washer} disabled={!c.nut} data-param="nut_washer" onChange={(ev) => set({ nut_washer: ev.target.checked })} /><span>Washer under the nut</span></span></label>
      </> : null}
    </PaneBox>
  );
}

/** What the proposal comes to: the parts, the grip, the engagement. */
function Summary({ u }: { u: FastenUi }) {
  const p = u.proposal; if (!p) return null;
  const parts = [p.screw, p.washer, p.nut_washer, p.nut].filter(Boolean) as string[];
  return (
    <div className="flex flex-col gap-0.5 text-sm" data-fasten-proposal={p.screw}>
      <div className={row}><span className={GRID_LABEL}>Parts</span><span className="min-w-0 truncate" title={parts.join(", ")}>{parts.join(", ")}</span></div>
      <div className={row}><span className={GRID_LABEL}>Grip</span><span className="mono">{mm(p.grip)} mm</span></div>
      <div className={row}><span className={GRID_LABEL}>{p.tapped ? "Thread in" : "In the nut"}</span><span className="mono">{p.nut || p.tapped ? `${mm(p.engagement)} mm` : "none"}{p.protrusion !== null && p.nut ? `, ${mm(p.protrusion)} past` : ""}</span></div>
      <div className={row}><span className={GRID_LABEL}>Fit</span><span className="min-w-0 truncate">{p.tapped ? "tapped" : p.fit}</span></div>
    </div>
  );
}

function Offer({ assembly, u }: { assembly: AssemblyEditor; u: FastenUi }) {
  const o = u.offer; if (!o) return null;
  return (
    <PaneBox title="Add holes" attrs={{ "data-box": "offer" }}>
      <p className="note m-0 text-sm">There is no hole there. These Hole features would make one in each part on the line, in its own part studio.</p>
      <label className={row}>
        <span className={GRID_LABEL}>Size</span>
        <Select className="input h-6 min-h-0 py-0 px-1.5 text-sm w-full" value={o.size} label="Hole size" data={{ param: "offer-size" }} onChange={(v) => fasten.setOffer(assembly, { size: v })} options={HARDWARE.map((h) => ({ value: h.size, label: h.size }))} />
      </label>
      <label className={cx(row, "cursor-pointer")}><span /><span className="flex items-center gap-1.5 h-6"><input type="checkbox" className="m-0" checked={o.tapped} data-param="tapped" onChange={(ev) => fasten.setOffer(assembly, { tapped: ev.target.checked })} /><span>Tap the last part</span></span></label>
      {o.offers.length ? (
        <div className="rounded-sm border border-line bg-panel overflow-hidden" data-offers={o.offers.length}>
          {o.offers.map((x, i) => (
            <div key={`${x.instance}|${i}`} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 h-[20px] px-1.5 border-b border-line-soft last:border-b-0" data-offer={x.name}>
              <span className="truncate">{x.name}</span><span className="mono text-xs text-ink-2">{x.fit === "tapped" ? "tapped" : "clearance"} · {mm(x.thickness)} mm</span>
            </div>
          ))}
        </div>
      ) : <p className="callout warn m-0 text-sm" role="status">{o.why}.</p>}
    </PaneBox>
  );
}

export function FastenPane({ assembly }: { assembly: AssemblyEditor }) {
  useAssembly(assembly, (s) => s.pane);
  const u = fastenUi(assembly);
  if (!u) return null;
  const like = u.phase === "fasten" ? u.like.length : 0, all = !!u.choice?.all;
  const n = 1 + (all ? like : 0);
  const why = u.busy || u.offer?.busy ? "Placing…" : u.phase === "pick" ? "Click a hole in the model first" : u.phase === "offer" ? (u.offer && u.offer.offers.length ? null : "No part lies on that line") : !u.proposal ? u.why || "No screw fits that hole" : null;
  const acceptLabel = u.phase === "offer" ? `Add ${u.offer?.offers.length || ""} hole${u.offer?.offers.length === 1 ? "" : "s"}`.replace("  ", " ") : n > 1 ? `Fasten ${n} holes` : "Fasten";
  // the proposal's notes hold the stack's own
  const notes = u.proposal ? u.proposal.notes : u.stack ? u.stack.notes : [];
  return (
    <DialogShell className="cad-dialog" iconId="asm:fasten" icon={ICON} name="Fasten" type={u.proposal && u.phase !== "pick" ? u.proposal.screw : u.phase === "offer" ? "Add holes for a screw" : "Screw, washers and nut"}
      attrs={{ "data-fasten": u.phase }} onAccept={() => fasten.accept(assembly)} onCancel={() => fasten.cancel(assembly)} acceptLabel={acceptLabel} acceptAttrs={{ "data-accept": true }} cancelAttrs={{ "data-cancel": true }}
      acceptTip={{ title: acceptLabel, shortcut: "Enter", hint: u.phase === "offer" ? "Add the holes to the parts' own part studios." : "Place the hardware and fasten it.", why }} cancelTip={{ title: "Cancel", shortcut: "Esc", hint: "Close and place nothing." }}
      top={u.phase === "fasten" && !u.proposal && u.why ? <p className="callout err m-0 text-sm" role="alert">{u.why}.</p> : null}
      footNote={u.busy ? <span className="inline-flex items-center gap-1.5"><span className="spinner" style={{ width: 10, height: 10 }} />Placing</span> : null}>
      <PaneBox title="Selection"><Hole assembly={assembly} u={u} /></PaneBox>
      {u.phase === "offer" ? <Offer assembly={assembly} u={u} /> : null}
      {u.phase === "pick" ? (
        u.stack ? (
          <PaneBox title="Under the pointer" attrs={{ "data-box": "hover" }}>
            <StackTable stack={u.stack} />
            <Summary u={u} />
          </PaneBox>
        ) : <p className="note m-0 text-sm" data-fasten-hint>{u.hoverWhy ? `${u.hoverWhy}.` : "Hover a hole to see the parts it runs through and the screw that fits; click it to fasten it."}</p>
      ) : null}
      {u.phase === "fasten" && u.stack ? <>
        <PaneBox title="Stack"><StackTable stack={u.stack} /><Summary u={u} /></PaneBox>
        <Fastener assembly={assembly} u={u} />
        <PaneBox title="Holes" attrs={{ "data-box": "holes" }}>
          {like ? (
            <label className={cx(row, "cursor-pointer")} {...tipHandlers({ title: "Every hole like it", hint: "The other holes of the part with the same stack. They are marked in the model." })}>
              <span />
              <span className="flex items-center gap-1.5 h-6"><input type="checkbox" className="m-0" checked={all} data-param="all" onChange={(ev) => fasten.setChoice(assembly, { all: ev.target.checked })} /><span>Every hole like it ({like} more)</span></span>
            </label>
          ) : <p className="note m-0 text-sm">No other hole of {u.stack.layers[0].name} has this stack.</p>}
        </PaneBox>
        {notes.length ? <p className="note m-0 text-xs" data-fasten-notes>{notes.join(" ")}</p> : null}
      </> : null}
    </DialogShell>
  );
}
