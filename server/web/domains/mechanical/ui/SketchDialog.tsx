// SketchDialog.tsx — the Properties pane's form for a sketch, in the frame of a feature's (DialogShell): its name,
// Cancel sketch (put it back as it was) and Finish sketch (keep it), the plane it lies on, the two things a person
// sets about sketching, and how the sketch stands.  Esc here is the part studio's: it puts the sketch tool down.
//
// The plane field is the heart of it.  A new sketch is not put on a plane for you: started with nothing
// selected, the dialog opens with the field empty and listening ("Select a plane or planar face") and waits; a
// click on a plane, a flat face or a plane's row in the feature list fills it, and only then are there sketch
// tools.  Once filled, the field shows the plane with a × beside it: × empties the field, which then waits for
// another plane (the sketch stays where it is until one is clicked; Esc leaves it there).
import { useSyncExternalStore } from "react";
import { cx } from "../../../shared/util";
import { DEFAULT_PLANES, type PlaneRef } from "../core/geometry";
import { sketchEditor } from "../sketch/editor";
import { DialogShell, GRID_LABEL, GRID_ROW, PaneBox } from "./DialogShell";
import { Glyph } from "./Glyph";
import { useStudio } from "./hooks";
import { setPrefs, usePref } from "./prefs";
import { TONE, standing } from "./StatusBar";
import { awaitsPlane, featureDef, type PartStudio } from "./studio";
import { tipHandlers } from "./Tip";
import { CROSS } from "./Toolbar";

const ASK = "Select a plane or planar face";

/** The field that holds the sketch's plane: empty and listening, or the plane with a × to clear it. */
function PlaneField({ name, kind, armed, onArm, onClear }: { name: string | null; kind: string; armed: boolean; onArm(): void; onClear?(): void }) {
  return (
    <div className={GRID_ROW} data-field="plane">
      <span className={GRID_LABEL}>Sketch plane</span>
      <div className={cx("flex items-center h-6 min-w-0 rounded-sm border bg-panel", armed ? "border-blue shadow-[0_0_0_1px_var(--color-blue)]" : "border-line hover:border-line-2")} data-sketch-plane={kind} data-armed={armed || undefined} data-empty={name ? undefined : true} data-pick-field="plane">
        <button type="button" className={cx("appearance-none bg-transparent border-0 m-0 [font-family:inherit] text-sm flex-1 min-w-0 h-full pl-1.5 pr-1 text-left truncate cursor-pointer", name ? "text-ink" : armed ? "text-ink" : "text-ink-3")} data-sketch-plane-name aria-label={name ? `Sketch plane: ${name}. Click to choose another` : ASK}
          {...tipHandlers({ title: armed ? "Listening" : "Sketch plane", hint: armed ? "Click a plane or a flat face, in the model or in the feature list." : "Click here, then a plane or a flat face, to move the sketch." })} onClick={onArm}>
          {name || ASK}
        </button>
        {name && onClear ? (
          <button type="button" className="appearance-none bg-transparent border-0 m-0 p-0 flex-none w-5 h-5 mr-0.5 flex items-center justify-center text-ink-3 hover:text-ink cursor-pointer" aria-label={`Clear ${name}`} data-sketch-plane-clear {...tipHandlers({ title: "Clear", hint: "Empty the field, then click another plane or flat face." })} onClick={onClear}>
            <Glyph svg={CROSS} size={12} />
          </button>
        ) : null}
      </div>
    </div>
  );
}

function Options({ studio }: { studio: PartStudio }) {
  const normal = usePref("sketchNormal"), glyphs = usePref("showConstraints");
  const check = "flex items-center gap-1.5 h-6 cursor-pointer";
  return (
    <PaneBox title="Options">
      <label className={check} {...tipHandlers({ title: "Show constraints", hint: "The small marks that say what holds the sketch: horizontal, coincident, tangent… Those in conflict are always shown." })}><input type="checkbox" className="m-0" checked={glyphs} data-pref="showConstraints" onChange={(ev) => setPrefs({ showConstraints: ev.target.checked })} /><span>Show constraints</span></label>
      <label className={check} {...tipHandlers({ title: "Face the plane", shortcut: "N", hint: "Opening a sketch turns the view to look straight at it, and finishing turns it back. N does it at any time." })}><input type="checkbox" className="m-0" checked={normal} data-pref="sketchNormal" onChange={(ev) => { setPrefs({ sketchNormal: ev.target.checked }); if (ev.target.checked) studio.faceSketch(); }} /><span>Face the plane on opening</span></label>
    </PaneBox>
  );
}

export function SketchDialog({ studio }: { studio: PartStudio }) {
  const open = useStudio(studio, (s) => s.sketch);
  const feature = useStudio(studio, (s) => (s.sketch ? s.features.find((f) => f.id === s.sketch!.featureId) : undefined));
  const features = useStudio(studio, (s) => s.features);
  const picking = useStudio(studio, (s) => !!s.ui?.pickingPlane);
  const cleared = useStudio(studio, (s) => !!s.ui?.planeCleared);
  // a new sketch whose plane has not been chosen: nothing is in the document yet
  const draft = useStudio(studio, (s) => (awaitsPlane(s) ? s.editing!.draft : null));
  const listening = useStudio(studio, (s) => !!s.editing?.field);
  const ed = sketchEditor(studio);
  const st = useSyncExternalStore(ed.subscribe, ed.getState);
  const icon = featureDef("sketch")?.icon;
  if (draft) {
    return (
      <DialogShell key="new" className="cad-dialog cad-sketch-dialog" iconId="f:sketch" icon={icon} name={draft.name} type="Sketch" onName={(name) => studio.setDraft({ name })} attrs={{ "data-feature": "sketch", "data-sketch-waiting": "plane" }}
        onAccept={() => studio.acceptFeature()} onCancel={() => studio.cancelFeature()} acceptAttrs={{ "data-accept": true }} cancelAttrs={{ "data-cancel": true }} acceptLabel="Start sketching"
        acceptTip={{ title: "Start sketching", why: "Select a plane or a planar face first" }} cancelTip={{ title: "Cancel", shortcut: "Esc", hint: "Close and make no sketch." }}
        onKeyDown={(ev) => { if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); studio.cancelFeature(); } }}>
        <PaneBox title="Selection"><PlaneField name={null} kind="" armed={listening} onArm={() => studio.setField("plane")} /></PaneBox>
        <p className="m-0 text-sm text-ink-2 leading-snug" data-sketch-ask>Click a plane or a flat face in the model, or a plane in the feature list. The sketch tools come when it is chosen.</p>
        <Options studio={studio} />
      </DialogShell>
    );
  }
  if (!open || !feature) return null;
  const plane = feature.params.plane as unknown as PlaneRef | undefined;
  const where = !plane ? null : plane.kind === "plane" ? `${DEFAULT_PLANES[plane.plane]?.title || plane.plane} plane` : plane.kind === "datum" ? features.find((f) => f.id === plane.feature)?.name || "A missing plane" : "A face of the model";
  const s = standing(st);
  return (
    <DialogShell key={feature.id} className="cad-sketch-dialog" keepFold iconId="f:sketch" icon={icon} name={feature.name} type={open.isNew ? "Sketch" : "Sketch · editing"} attrs={{ "data-sketch": feature.id }}
      onAccept={() => studio.finishSketch()} onCancel={() => studio.cancelSketch()} acceptAttrs={{ "data-sketch-accept": true }} cancelAttrs={{ "data-sketch-cancel": true }}
      acceptLabel="Finish sketch" cancelLabel="Cancel sketch" noAccept
      escCancels={false}
      acceptTip={{ title: "Finish sketch", hint: "Keep the sketch and go back to the part." }} cancelTip={{ title: "Cancel sketch", hint: open.isNew ? "Leave, and take this new sketch away again." : "Leave, and put the sketch back as it was when you opened it." }}>
      <PaneBox title="Selection">
        <PlaneField name={picking && cleared ? null : where} kind={plane ? (plane.kind === "plane" ? plane.plane : plane.kind) : ""} armed={picking}
          onArm={() => studio.pickSketchPlane(!picking)} onClear={() => studio.pickSketchPlane(true, true)} />
      </PaneBox>
      <Options studio={studio} />
      <PaneBox title="State">
        <div className="flex items-center gap-2 min-h-6 text-sm" data-sketch-standing={s.tone} {...tipHandlers({ title: "The colours of the sketch", hint: "Teal: still free to move. Ink: settled by its dimensions and constraints. Red: constraints that cannot all hold." })}>
          <span className="flex flex-col flex-1 min-w-0"><span className={cx("font-semibold whitespace-nowrap", TONE[s.tone])}>{s.text}</span>{s.detail ? <span className="text-ink-2 text-xs">{s.detail}</span> : null}</span>
          <span className="flex items-center gap-1 text-ink-3" aria-hidden="true"><span className="w-2 h-2 rounded-full bg-teal" /><span className="w-2 h-2 rounded-full bg-ink" /><span className="w-2 h-2 rounded-full bg-err" /></span>
        </div>
      </PaneBox>
    </DialogShell>
  );
}
