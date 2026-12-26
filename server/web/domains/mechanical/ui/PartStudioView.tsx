// PartStudioView.tsx — the part studio's frame, the board editor's (DESIGN.md §1):
//
//   top toolbar (file, history, view, inspect … search tools; Finish sketch / Cancel in a sketch)       Toolbar.tsx
//   left options bar │ left dock │ viewport │ right dock │ right tools bar                             Toolbar.tsx, Dock.tsx
//                      Features    view cube, the     Properties (the feature or sketch being edited,
//                      Parts       overlay panels     or what is selected), then the other panels as tabs
//   timeline (when it is on)                                                                           Timeline.tsx
//   message panel: what is selected                                                                    MsgPanel.tsx
//   status bar: message │ … │ units │ tool                                                             StatusBar.tsx
//
// The menus go to the menu bar above the frame (menus.ts → shared/docmenus.ts).  The panels come from the
// generated registry (panels/*.tsx): "left" ones in the left dock, "right" ones as the tabs under Properties,
// "overlay" ones over the viewport.  Which are shown and which tab is in front is panels.ts.
import { Fragment, useEffect, useRef, type ReactNode } from "react";
import { PANELS } from "../generated/page";
import { cx } from "../../../shared/util";
import { setDocMenus, type DocMenuProvider } from "../../../shared/docmenus";
import type { PanelDefinition } from "../core/tool";
import { FeatureDialog } from "./FeatureDialog";
import { useStudio } from "./hooks";
import { CadDock, type DockSlot, type PaneDef } from "./Dock";
import { dockFolded, frontOf, groupOfPanel, panelOpen, PROPERTIES, propertiesOpen, setFrontPanel, setPanelOpen, usePanels } from "./panels";
import { awaitsPlane, type PartStudio } from "./studio";
import { CommandPalette, ContextMenu, Shortcuts } from "./Overlays";
import { DragHandles } from "./DragHandles";
import { SketchDialog } from "./SketchDialog";
import { StatusBar } from "./StatusBar";
import { StudioMsgPanel } from "./MsgPanel";
import { TipHost } from "./Tip";
import { LeftToolbar, RightToolbar, TopToolbar } from "./Toolbar";
import { ViewCube } from "./ViewCube";
import { Extras } from "./Extras";
import { Timeline } from "./Timeline";
import { studioMenus } from "./menus";

/** a button with nothing of the browser's own look */
export const BARE = "appearance-none bg-transparent border-0 m-0 p-0 text-inherit [font-family:inherit] [font-size:inherit] cursor-pointer";

const byOrder = (a: PanelDefinition, b: PanelDefinition) => (a.order ?? 1e6) - (b.order ?? 1e6);

/**
 * What the Properties pane shows when no feature or sketch is being edited.  Worker "panel" adds
 * ui/SelectionProperties.tsx (KiCad's Properties pane for what is selected); until it is in this tree, a note.
 * TODO(SelectionProperties): mount <SelectionProperties studio={studio} /> here.
 */
function NothingEdited({ studio }: { studio: PartStudio }) {
  const n = useStudio(studio, (s) => s.selection.length);
  return <p className="m-0 px-2 py-1.5 text-sm text-ink-2" data-properties-empty>{n ? `${n} selected. Start a feature from the tools on the right, or double-click a feature to edit it.` : "No objects selected"}</p>;
}

/** The Properties pane's body: the open feature's or sketch's fields, docked (DESIGN.md §3.3), or what is selected. */
function Properties({ studio }: { studio: PartStudio }) {
  const editing = useStudio(studio, (s) => !!s.editing || !!s.sketch || awaitsPlane(s));
  return (
    // the dialogs are drawn docked here, not floating over the model: what positions them over the viewport is undone
    <div className="cad-props flex flex-col min-h-full [&_.cad-dialog]:static [&_.cad-dialog]:w-auto [&_.cad-dialog]:max-h-none [&_.cad-dialog]:shadow-none [&_.cad-dialog]:border-0 [&_.cad-dialog]:rounded-none [&_.cad-dialog]:bg-paper [&_.cad-sketch-dialog]:static [&_.cad-sketch-dialog]:w-auto [&_.cad-sketch-dialog]:max-h-none [&_.cad-sketch-dialog]:shadow-none [&_.cad-sketch-dialog]:border-0 [&_.cad-sketch-dialog]:rounded-none [&_.cad-sketch-dialog]:bg-paper [&_[data-dialog-title]]:cursor-default [&_[data-dialog-title]]:rounded-none" data-properties>
      <FeatureDialog studio={studio} />
      <SketchDialog studio={studio} />
      {editing ? null : <NothingEdited studio={studio} />}
    </div>
  );
}

function usePanelSlots(studio: PartStudio): { left: DockSlot[]; right: DockSlot[] } {
  usePanels();
  // a panel's `open`, `visible` and `count` may read anything of the studio: look again whenever it changes
  useStudio(studio, (s) => s.features); useStudio(studio, (s) => !!s.sketch); useStudio(studio, (s) => s.ui); useStudio(studio, (s) => s.bodies);
  const pane = (p: PanelDefinition): PaneDef => {
    const visible = !p.visible || p.visible(studio);
    return { id: p.id, title: p.title, count: p.count ? p.count(studio) : null, shown: visible && panelOpen(studio, p), body: p.render(studio), onClose: () => setPanelOpen(p.id, false), weight: p.id === "features" ? 2.2 : 1 };
  };
  const left = PANELS.filter((p) => p.side === "left").slice().sort(byOrder).map(pane);
  const rightPanels = PANELS.filter((p) => p.side === "right").slice().sort(byOrder);
  const front = frontOf(studio, "right");
  const props: PaneDef = { id: PROPERTIES, title: "Properties", shown: propertiesOpen(), body: <Properties studio={studio} />, onClose: () => setPanelOpen(PROPERTIES, false), weight: 1.3 };
  const right: DockSlot[] = [props, { group: "right", panes: rightPanels.filter((p) => groupOfPanel(p) === "right").map(pane), front: front ? front.id : null, onFront: (id) => setFrontPanel("right", id), weight: 1 }];
  return { left: dockFolded("left") ? left.map((x) => ({ ...x, shown: false })) : left, right: dockFolded("right") ? [] : right };
}

/** The menus in the menu bar, for as long as this studio is open. */
function usePublishMenus(studio: PartStudio): void {
  useEffect(() => {
    const provider: DocMenuProvider = { editorName: "part studio", menus: () => studioMenus(studio) };
    setDocMenus(provider);
    return () => setDocMenus(null, provider);
  }, [studio]);
}

/** As a sketch opens, its panel comes to the front of the tabs. */
function useSketchToFront(studio: PartStudio): void {
  const sketch = useStudio(studio, (s) => s.sketch?.featureId || null);
  useEffect(() => { if (sketch && PANELS.some((p) => p.id === "sketch")) setFrontPanel("right", "sketch"); }, [sketch]);
}

function Stage({ studio, canvasHost, children }: { studio: PartStudio; canvasHost: HTMLElement; children: ReactNode }) {
  const stage = useRef<HTMLDivElement>(null);
  useEffect(() => { stage.current?.prepend(canvasHost); return () => canvasHost.remove(); }, [canvasHost]);
  const sketch = useStudio(studio, (s) => !!s.sketch || awaitsPlane(s));
  return (
    <div ref={stage} className="cad-stage relative flex-1 min-w-0 min-h-0 overflow-hidden" data-sketching={sketch || undefined}>
      {children}
      {/* DESIGN.md §3.7: in a sketch the viewport has a 2px accent frame, where the eyes are */}
      {sketch ? <div className="cad-sketch-frame absolute inset-0 z-[6] pointer-events-none border-2 border-accent" aria-hidden="true" /> : null}
    </div>
  );
}

export function PartStudioView({ studio, canvasHost }: { studio: PartStudio; canvasHost: HTMLElement }) {
  usePublishMenus(studio);
  useSketchToFront(studio);
  const { left, right } = usePanelSlots(studio);
  return (
    <div className="cad-root grid h-full min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)_auto_auto_auto] text-ink" data-doc-kind="part-studio">
      <TopToolbar studio={studio} />
      <div className="flex min-h-0 min-w-0">
        <LeftToolbar studio={studio} />
        <CadDock side="left" k="part" slots={left} width={260} />
        <Stage studio={studio} canvasHost={canvasHost}>
          <DragHandles studio={studio} />
          <ViewCube studio={studio} />
          {PANELS.filter((p) => p.side === "overlay").map((p) => <Fragment key={p.id}>{p.render(studio)}</Fragment>)}
        </Stage>
        <CadDock side="right" k="part" slots={right} width={300} className={cx("cad-right-dock")} />
        <RightToolbar studio={studio} />
      </div>
      <Timeline studio={studio} />
      <StudioMsgPanel studio={studio} />
      <StatusBar studio={studio} />
      <CommandPalette studio={studio} />
      <ContextMenu studio={studio} />
      <Shortcuts studio={studio} />
      <Extras studio={studio} />
      <TipHost />
    </div>
  );
}
