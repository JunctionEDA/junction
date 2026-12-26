// The Appearance panel: how the model is drawn (view mode, perspective), each part's colour, opacity and
// visibility, colours of selected faces, and named views.  Colours, opacity and named views are stored in the
// document (document/appearance-items.ts) and seen by everyone; hide, show and isolate are this person's own.
import { useEffect, useRef, useState } from "react";
import { cx } from "../../../shared/util";
import { Select } from "../../../shared/components/Select";
import type { CameraState } from "../../../shared/viewport3d/viewport3d";
import { definePanel } from "../core/tool";
import { addNamedView, namedViews, removeNamedView, resetLook, setBodyLook, setFaceColor, type CameraJson } from "../document/appearance-items";
import { ALL_VIEW_MODES as VIEW_MODES, displayOf, selectedBodies, type ViewMode } from "../inspect/appearance-display";
import { useStore } from "../inspect/store";
import { useStudio } from "../ui/hooks";
import type { PartStudio } from "../ui/studio";
import { EmptyLine, PaneActions, PaneBody, PropGroup, PropRow, RowEye, RowIcon, RowMeta, treeRow } from "./_grid";

/** Calls `fn` once the value has stopped changing for a moment: a colour picker or a slider makes one edit. */
function useSettled<T>(fn: (v: T) => void, ms = 350): (v: T) => void {
  const timer = useRef(0), latest = useRef(fn);
  latest.current = fn;
  useEffect(() => () => clearTimeout(timer.current), []);
  return (v: T) => { clearTimeout(timer.current); timer.current = window.setTimeout(() => latest.current(v), ms); };
}

function ColorInput({ value, label, disabled, onPick }: { value: string; label: string; disabled?: boolean; onPick(c: string): void }) {
  const [now, setNow] = useState(value);
  useEffect(() => setNow(value), [value]);
  const settle = useSettled(onPick);
  return <input type="color" className="w-[18px] h-3.5 p-0 border border-line-2 rounded-xs bg-panel flex-none cursor-pointer [&::-webkit-color-swatch-wrapper]:p-0 [&::-webkit-color-swatch]:border-0 [&::-moz-color-swatch]:border-0" value={now} aria-label={label} title={label} disabled={disabled}
    onChange={(e) => { setNow(e.target.value); settle(e.target.value); }} />;
}

function Appearance({ studio }: { studio: PartStudio }) {
  const display = displayOf(studio);
  const ds = useStore(display, (s) => s);
  const bodies = useStudio(studio, (s) => s.bodies);
  const canEdit = useStudio(studio, (s) => s.canEdit);
  const selection = useStudio(studio, (s) => s.selection);
  useStudio(studio, (s) => s.features);   // the document changed: colours and views may have
  const [viewName, setViewName] = useState("");
  const selected = selectedBodies(studio);
  const faces = selection.filter((p) => p.kind === "face") as { kind: "face"; body: string; name: string }[];
  const doc = studio.doc;
  const commit = (changes: ReturnType<typeof setBodyLook>) => { if (changes.length) studio.commit(changes); };
  const opacityOf = selected.length ? display.opacityOf(selected[0]) : 1;
  const settleOpacity = useSettled((v: number) => { if (doc) commit(setBodyLook(doc, selected, { opacity: v })); }, 250);
  const [opacity, setOpacity] = useState(opacityOf);
  useEffect(() => setOpacity(opacityOf), [opacityOf, selected.join()]);
  const views = namedViews(doc);

  const tiny = "appearance-none bg-transparent border border-transparent m-0 px-1 h-[18px] flex-none text-xs text-ink-2 cursor-pointer hover:border-accent hover:bg-tb-hover hover:text-ink disabled:opacity-40 disabled:cursor-default";
  return (
    <PaneBody attrs={{ "data-appearance": true }}>
      <PropGroup id="appearance-display" title="Display">
        <PropRow label="View mode" sans>
          <Select className="input h-[20px] min-h-0 py-0 text-sm flex-1 min-w-0 border-0 rounded-none bg-transparent" value={ds.mode} label="View mode" onChange={(v) => display.setMode(v as ViewMode)}
            options={VIEW_MODES.map((m) => ({ value: m.id, label: m.title }))} />
        </PropRow>
        <PropRow label="Perspective" sans><input type="checkbox" className="m-0 accent-blue" aria-label="Perspective" checked={ds.perspective} onChange={(e) => display.setPerspective(e.target.checked)} /></PropRow>
      </PropGroup>

      <PropGroup id="appearance-parts" title="Parts" right={<span className="mono text-xs text-ink-3">{bodies.length}</span>}>
        <div role="list" aria-label="Parts" className="flex flex-col py-0.5">
          {bodies.map((b) => {
            const visible = !ds.hidden.includes(b.id) && (!ds.isolated || ds.isolated.includes(b.id));
            const look = display.lookOf(b.id);
            const only = !!ds.isolated && ds.isolated.length === 1 && ds.isolated[0] === b.id;
            return (
              <div key={b.id} role="listitem" data-body={b.id} className={treeRow({ soft: selected.includes(b.id), dim: !visible, className: "pl-1.5 gap-1.5" })}>
                <RowEye shown={visible} always label={b.name} onToggle={() => display.toggle(b.id)} />
                <ColorInput value={display.hexOf(b.id)} label={`Colour of ${b.name}`} disabled={!canEdit} onPick={(c) => doc && commit(setBodyLook(doc, [b.id], { color: c }))} />
                <span className="flex-1 min-w-0 truncate" onClick={() => studio.select([])}>{b.name}</span>
                {look.opacity !== undefined ? <RowMeta>{Math.round(look.opacity * 100)}%</RowMeta> : null}
                {look.color || look.opacity !== undefined || look.faces ? <button type="button" className={tiny} disabled={!canEdit} title="Back to the material's or the default colour" onClick={() => doc && commit(resetLook(doc, [b.id]))}>Reset</button> : null}
                <button type="button" className={cx(tiny, only && "border-accent bg-tb-on-hover text-ink")} aria-pressed={only} title="Show only this part" onClick={() => display.isolate(only ? null : [b.id])}>Only</button>
              </div>
            );
          })}
          {!bodies.length ? <EmptyLine>No parts yet.</EmptyLine> : null}
          {ds.hidden.length || ds.isolated ? <PaneActions><button type="button" className="btn sm" onClick={() => display.showAll()}>Show all</button></PaneActions> : null}
        </div>
      </PropGroup>

      {selected.length ? (
        <PropGroup id="appearance-selection" title={selected.length === 1 ? "Selected part" : `${selected.length} selected parts`}>
          <PropRow label="Opacity">
            <input type="range" min={0.1} max={1} step={0.05} value={opacity} className="kslider flex-1 min-w-0" aria-label="Opacity of the selected parts" disabled={!canEdit}
              onChange={(e) => { const v = Number(e.target.value); setOpacity(v); settleOpacity(v); }} />
            <span className="w-9 text-right">{Math.round(opacity * 100)}%</span>
          </PropRow>
          {faces.length ? (
            <PropRow label={faces.length === 1 ? "Face colour" : `${faces.length} faces`}>
              <ColorInput value={display.lookOf(faces[0].body).faces?.[faces[0].name] || display.hexOf(faces[0].body)} label="Colour of the selected faces" disabled={!canEdit}
                onPick={(c) => doc && commit(setFaceColor(doc, faces.map((f) => ({ body: f.body, name: f.name })), c))} />
              <button type="button" className={tiny} disabled={!canEdit} onClick={() => doc && commit(setFaceColor(doc, faces.map((f) => ({ body: f.body, name: f.name })), null))}>Clear</button>
            </PropRow>
          ) : null}
        </PropGroup>
      ) : null}

      <PropGroup id="appearance-views" title="Named views" right={<span className="mono text-xs text-ink-3">{views.length}</span>} attrs={{ "aria-label": "Named views" }}>
        {views.map((v) => (
          <div key={v.id} className={treeRow({ className: "pl-1.5 gap-1.5" })} data-view={v.name} title="Go to this view" onClick={() => { studio.viewport.setCameraState(v.camera as unknown as CameraState); display.syncProjection(); }}>
            <RowIcon id="view:named-views" />
            <span className="flex-1 min-w-0 truncate">{v.name}</span>
            <button type="button" className={cx(tiny, "opacity-0 group-hover:opacity-100 focus-visible:opacity-100")} disabled={!canEdit} aria-label={`Delete view ${v.name}`} title="Delete" onClick={(ev) => { ev.stopPropagation(); if (doc) commit(removeNamedView(doc, v.id)); }}>Delete</button>
          </div>
        ))}
        <form className="flex items-center gap-1 px-1.5 py-1" onSubmit={(e) => { e.preventDefault(); if (!doc) return; commit(addNamedView(doc, viewName, studio.viewport.cameraState() as unknown as CameraJson)); setViewName(""); }}>
          <input className="input h-6 text-sm flex-1 min-w-0" placeholder={`View ${views.length + 1}`} value={viewName} aria-label="Name of the view" onChange={(e) => setViewName(e.target.value)} disabled={!canEdit} />
          <button type="submit" className="btn sm" disabled={!canEdit} title="Save the current view">Save view</button>
        </form>
      </PropGroup>
    </PaneBody>
  );
}

export default definePanel({ id: "appearance", title: "Appearance", side: "right", order: 30, open: false, render: (studio) => <Appearance studio={studio} /> });
