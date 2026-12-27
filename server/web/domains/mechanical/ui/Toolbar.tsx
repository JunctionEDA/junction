// Toolbar.tsx — the part studio's three toolbars (DESIGN.md §1), made of KiCad's bars (ui/Bar.tsx):
//
//   top    (horizontal, KiCad's main toolbar)   file │ undo redo history │ zoom, views │ inspect      Search tools… S
//   left   (vertical, KiCad's options bar)      planes │ display modes │ projection │ timeline │ units
//   right  (vertical, KiCad's drawing tools)    the modelling tools; in a sketch the sketch tools
//
// What goes on each bar is ui/commands.ts barSections, from the registries.  In a sketch the right bar holds the
// sketch tools and the top bar ends with Cancel and Finish sketch (the view's one ink primary).
import { useSyncExternalStore } from "react";
import { subscribeTools, toolsRevision } from "../core/tool";
import { cx } from "../../../shared/util";
import { barSections, lastUsed, modeOf, rememberUsed } from "./commands";
import { Bar, CHECK, CROSS, SEARCH, VariantsContext } from "./Bar";
import { CadIcon } from "./CadIcon";
import { useStudio } from "./hooks";
import { usePref } from "./prefs";
import { awaitsPlane, type PartStudio } from "./studio";
import { hideTip, tipHandlers } from "./Tip";
import { useStore } from "../inspect/store";
import { displayOf } from "../inspect/appearance-display";
import { configInputsOf, hasConfigurations } from "../document/configurations";
import { subscribeViewConfiguration } from "../document/live";
import { InputChooser } from "../panels/configurations";
import { showPanel } from "./panels";

export { CHECK, CROSS, SEARCH };
const VARIANTS = { last: lastUsed, remember: rememberUsed };

// ---------------------------------------------------------------- the part studio's bars
/** Every slice a button's `disabled` / `active` may read: a bar redraws when one changes. */
function useBarState(studio: PartStudio): string {
  useStudio(studio, (s) => !!s.sketch); useStudio(studio, (s) => awaitsPlane(s)); useStudio(studio, (s) => !!s.editing);
  useStudio(studio, (s) => s.canEdit); useStudio(studio, (s) => s.editing?.field); useStudio(studio, (s) => s.sketch?.tool);
  useStudio(studio, (s) => s.selection); useStudio(studio, (s) => s.selectedFeature);
  useStudio(studio, (s) => s.canUndo); useStudio(studio, (s) => s.canRedo); useStudio(studio, (s) => s.planesVisible);
  useStudio(studio, (s) => s.bodies); useStudio(studio, (s) => s.ui); useStudio(studio, (s) => s.past); useStudio(studio, (s) => s.units);
  useSyncExternalStore(subscribeTools, toolsRevision);   // tools with state of their own (core/tool.ts toolsChanged)
  useStore(displayOf(studio), (d) => d.mode); useStore(displayOf(studio), (d) => d.perspective);
  usePref("toolVariant"); usePref("timeline");
  return modeOf(studio);
}

function SearchField({ studio }: { studio: PartStudio }) {
  return (
    <div className="flex flex-none items-center px-1.5" data-fixed>
      <button type="button" className="cad-tool-search appearance-none m-0 [font-family:inherit] flex items-center gap-1.5 h-6 w-44 pl-1.5 pr-1 rounded-sm border border-line bg-panel text-sm text-ink-3 cursor-text hover:border-line-2 hover:text-ink max-[1100px]:w-32" aria-label="Search tools" aria-haspopup="dialog" data-tool-search
        {...tipHandlers({ title: "Search tools", shortcut: "S", hint: "Find any tool or feature by its name, or by another word for it: cut, round, pocket. Ctrl+K searches every menu command." })}
        onClick={(ev) => { hideTip(); const r = ev.currentTarget.getBoundingClientRect(); studio.setUi({ palette: { x: null, y: null, under: { left: r.left, top: r.top, width: r.width, right: r.right } } }); }}>
        <CadIcon id="ui:search" size={16} fallback={SEARCH} /><span className="flex-1 text-left truncate">Search tools…</span><span className="kbd">S</span>
      </button>
    </div>
  );
}

let configTick = 0;
const subscribeConfig = (fn: () => void): (() => void) => subscribeViewConfiguration(() => { configTick++; fn(); });
/**
 * The configuration in view, when the part studio has configurations: a chooser per input (the first three;
 * the rest, and the tables, are in the Configurations panel, which the caption opens).  Kept in this browser.
 */
function ConfigChooser({ studio }: { studio: PartStudio }) {
  useSyncExternalStore(subscribeConfig, () => configTick);
  useStudio(studio, (s) => s.features);
  const doc = studio.doc;
  if (!doc || !hasConfigurations(doc)) return null;
  const inputs = configInputsOf(doc), shown = inputs.slice(0, 3);
  return (
    <div className="flex flex-none items-center gap-1.5 px-1.5 border-l border-line my-1 text-sm" data-fixed data-config-chooser>
      <button type="button" className="appearance-none bg-transparent border-0 m-0 p-0 [font-family:inherit] text-sm text-ink-2 hover:text-ink cursor-pointer"
        {...tipHandlers({ title: "Configuration", hint: "The configuration you look at: it changes the model here only. The inputs and their tables are in the Configurations panel." })}
        onClick={() => showPanel("configurations")}>Configuration</button>
      {shown.map((i) => <InputChooser key={i.id} studio={studio} input={i} compact />)}
      {inputs.length > shown.length ? <button type="button" className="btn sm ghost h-6 min-h-0 px-1.5" onClick={() => showPanel("configurations")}>+{inputs.length - shown.length}</button> : null}
    </div>
  );
}

/** In a sketch: Finish sketch (the view's one ink primary) and Cancel, at the right end of the top bar. */
function SketchConfirm({ studio }: { studio: PartStudio }) {
  const sketch = useStudio(studio, (s) => !!s.sketch), waiting = useStudio(studio, (s) => awaitsPlane(s));
  if (!sketch && !waiting) return null;
  const why = waiting ? "Select the sketch plane first" : null;
  return (
    <div className="flex flex-none items-center gap-1.5 pl-1.5 pr-1.5 border-l border-line my-1" data-group="confirm" data-fixed>
      <button type="button" className="btn sm ghost h-6 min-h-0 px-2 text-sm" aria-label="Cancel sketch" data-tool="Cancel sketch"
        {...tipHandlers({ title: "Cancel sketch", shortcut: waiting ? "Esc" : undefined, hint: waiting ? "Close and make no sketch." : "Leave the sketch as it was when you opened it. Undo brings the changes back." })}
        onClick={() => { hideTip(); if (waiting) studio.cancelFeature(); else studio.cancelSketch(); studio.viewport.canvas.focus(); }}>Cancel</button>
      <button type="button" className={cx("btn sm primary h-6 min-h-0 px-2.5 text-sm gap-1", why && "opacity-40")} aria-label="Finish sketch" aria-disabled={why ? true : undefined} data-tool="Finish sketch"
        {...tipHandlers({ title: "Finish sketch", hint: "Keep the sketch and go back to the part.", why })}
        onClick={() => { hideTip(); if (why) return; studio.finishSketch(); studio.viewport.canvas.focus(); }}>
        <span className="flex [&_svg]:w-4 [&_svg]:h-4"><CadIcon id="ui:accept" size={16} fallback={CHECK} /></span>Finish sketch
      </button>
    </div>
  );
}

export function TopToolbar({ studio }: { studio: PartStudio }) {
  const mode = useBarState(studio);
  return <VariantsContext.Provider value={VARIANTS}><Bar dock="top" sections={barSections(studio, "top")} mode={mode} label="Part studio" className="cad-top-bar min-h-8.5 border-b border-line"
    tail={<><ConfigChooser studio={studio} /><SearchField studio={studio} /><SketchConfirm studio={studio} /></>} /></VariantsContext.Provider>;
}
export function LeftToolbar({ studio }: { studio: PartStudio }) {
  const mode = useBarState(studio);
  return <VariantsContext.Provider value={VARIANTS}><Bar dock="left" sections={barSections(studio, "left")} mode={mode} label="Display options" className="cad-left-bar border-r border-line" /></VariantsContext.Provider>;
}
export function RightToolbar({ studio }: { studio: PartStudio }) {
  const mode = useBarState(studio);
  const waiting = useStudio(studio, (s) => awaitsPlane(s));
  return <VariantsContext.Provider value={VARIANTS}><Bar dock="right" sections={barSections(studio, "right")} mode={mode} label={mode === "sketch" ? "Sketch tools" : "Modelling tools"} className="cad-right-bar border-l border-line" attrs={{ "data-waiting": waiting ? "1" : undefined }} /></VariantsContext.Provider>;
}

/** The three bars together (what PartStudioView mounts): kept as one name for other files. */
export const Toolbar = TopToolbar;
