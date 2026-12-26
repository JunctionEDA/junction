// Toolbar.tsx — the assembly's three toolbars, KiCad's, drawn as the part studio's are (mechanical ui/Bar.tsx;
// ui/commands.ts barSections says what goes on each, from the registries):
//
//   top    Undo Redo │ Zoom to fit Hide │ Named position Render                        Search tools… S  (Cancel Accept)
//   left   Bill of materials Interference Mass properties Measure Section view │ Animate Exploded view │ History
//   right  Insert │ the ten mates │ Mate connector Group Fix │ Relations ▸ │ Pattern ▸
//
// 30 px square buttons with their CadIcon; a family is KiCad's group button (corner triangle, press-and-hold); a
// bar too small for its tools hides the tail behind the overflow chevron.  The left bar keeps the panel rail's
// hooks (data-rail, data-rail-tool).
import { cx } from "../../../shared/util";
import { Bar, BAR_CHECK, BAR_CROSS, BAR_SEARCH, CadIcon, VariantsContext, hideTip, tipHandlers } from "../../mechanical/api-ui";
import type { AssemblyEditor } from "./assembly";
import { barSections, lastUsed, rememberUsed } from "./commands";
import { usePref } from "./keys";
import { useAssembly } from "./parts";

export const CHECK = BAR_CHECK;
export const CROSS = BAR_CROSS;
export const SEARCH = BAR_SEARCH;
const VARIANTS = { last: lastUsed, remember: rememberUsed };

function useMode(a: AssemblyEditor): string {
  const s = useAssembly(a, (x) => x);   // a button's `disabled` and `active` may read any of it
  usePref("toolVariant");
  return s.mating ? "mate" : s.canEdit ? "model" : "view";
}

function Tail({ assembly }: { assembly: AssemblyEditor }) {
  const mating = useAssembly(assembly, (s) => !!s.mating);
  return (
    <>
      <div className="flex flex-none items-center px-1.5" data-fixed>
        <button type="button" className="cad-tool-search appearance-none m-0 [font-family:inherit] flex items-center gap-1.5 h-6 w-44 pl-1.5 pr-1 rounded-sm border border-line bg-panel text-sm text-ink-3 cursor-text hover:border-line-2 hover:text-ink max-[1100px]:w-32" aria-label="Search tools" aria-haspopup="dialog" data-tool-search
          {...tipHandlers({ title: "Search tools", shortcut: "S", hint: "Find any tool by its name, or by another word for it: joint, hinge, ground, BOM. Also Alt+C; Ctrl+K searches every menu command." })}
          onClick={(ev) => { hideTip(); const r = ev.currentTarget.getBoundingClientRect(); assembly.setUi({ palette: { x: null, y: null, under: { left: r.left, top: r.top, width: r.width, right: r.right } } }); }}>
          <CadIcon id="ui:search" size={16} fallback={SEARCH} /><span className="flex-1 text-left truncate">Search tools…</span><span className="kbd">S</span>
        </button>
      </div>
      {mating ? (
        <div className="flex flex-none items-center gap-1.5 pl-1.5 pr-1.5 border-l border-line my-1" data-group="confirm" data-fixed>
          <button type="button" className="btn sm ghost h-6 min-h-0 px-2 text-sm" aria-label="Cancel" data-tool="Cancel" {...tipHandlers({ title: "Cancel", shortcut: "Esc", hint: "Close the mate and change nothing." })} onClick={() => { hideTip(); assembly.cancelMate(); assembly.viewport.canvas.focus(); }}>Cancel</button>
          <button type="button" className={cx("btn sm primary h-6 min-h-0 px-2.5 text-sm gap-1")} aria-label="Accept" data-tool="Accept" {...tipHandlers({ title: "Accept", shortcut: "Enter", hint: "Keep the mate." })} onClick={() => { hideTip(); assembly.acceptMate(); assembly.viewport.canvas.focus(); }}>
            <span className="flex"><CadIcon id="ui:accept" size={16} fallback={CHECK} /></span>Accept
          </button>
        </div>
      ) : null}
    </>
  );
}

export function TopToolbar({ assembly }: { assembly: AssemblyEditor }) {
  const mode = useMode(assembly);
  return <VariantsContext.Provider value={VARIANTS}><Bar dock="top" sections={barSections(assembly, "top")} mode={mode} label="Assembly" className="cad-top-bar min-h-8.5 border-b border-line" tail={<Tail assembly={assembly} />} /></VariantsContext.Provider>;
}
export function LeftToolbar({ assembly }: { assembly: AssemblyEditor }) {
  const mode = useMode(assembly);
  return <VariantsContext.Provider value={VARIANTS}><Bar dock="left" sections={barSections(assembly, "left")} mode={mode} label="Panels" className="cad-left-bar cad-rail border-r border-line" attrs={{ "data-rail": "" }} buttonAttr="data-rail-tool" /></VariantsContext.Provider>;
}
export function RightToolbar({ assembly }: { assembly: AssemblyEditor }) {
  const mode = useMode(assembly);
  return <VariantsContext.Provider value={VARIANTS}><Bar dock="right" sections={barSections(assembly, "right")} mode={mode} label="Assembly tools" className="cad-right-bar border-l border-line" /></VariantsContext.Provider>;
}
export const Toolbar = TopToolbar;
