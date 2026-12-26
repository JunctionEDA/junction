// Overlays.tsx — what opens over the part studio for a moment and goes again:
//
//   CommandPalette   the tool search: the field at the right of the toolbar opens it in its own place, S at the
//                    pointer, Ctrl/Cmd+K in the middle.  Type a few letters of any tool or feature, or another
//                    word for it ("cut", "round"); Enter runs the first; ↑ ↓ choose.
//   ContextMenu      a right click in the viewport that did not turn the view: what can be done with what is
//                    under the pointer (studio.ts onContext puts it in `ui.menu`).
//   Shortcuts        the sheet of every key (?), read from the same registries as the toolbar.
import { showInBoard, showInBoardLabel } from "./crossprobe";
import { useEffect, useMemo } from "react";
import { displayOf, selectedBodies } from "../inspect/appearance-display";
import { sketchEditor } from "../sketch/editor";
import type { Pick } from "../viewport/modelview";
import { allCommands, type Entry } from "./commands";
import { menuPath } from "./search";
import { tipOnce } from "./coach";
import { KeysSheet, ToolPalette, type PaletteAt } from "./Palette";
import { MenuPanel, tidyRows, type MenuRow } from "./Menu";
import { useStudio } from "./hooks";
import { featureDef, type PartStudio } from "./studio";
import { shortcutOf, useKeyBindings } from "./keymap-store";
import { VIEW_KEYS } from "./viewkeys";
import { markingPlace } from "./marking";
import { openSelectOther } from "./SelectionControl";
import { exportDrawing } from "../tools/export-all";
import { getPrefs, setPrefs, usePref } from "./prefs";

/** Where a part studio command is in the menus ("Insert ▸ Create"). */
export function studioMenuPath(studio: PartStudio, e: Entry): string {
  if (e.id.startsWith("view:")) return menuPath(e.id, { kind: "view" });
  if (e.id.startsWith("f:")) return menuPath(e.id, { kind: "feature", section: featureDef(e.id.slice(2).split(":")[0])?.toolbarSection });
  const t = studio.tools().find((x) => x.id === e.id);
  return menuPath(e.id, { kind: "tool", group: t?.group, order: t?.order, section: t?.section });
}

export function CommandPalette({ studio }: { studio: PartStudio }) {
  const at = useStudio(studio, (s) => (s.ui?.palette as PaletteAt | undefined) || null);
  const sketch = useStudio(studio, (s) => !!s.sketch);
  const all = useMemo(() => (at ? allCommands(studio) : []), [at, studio]);
  if (!at) return null;
  return <ToolPalette at={at} entries={all} pathOf={(e) => studioMenuPath(studio, e)} onClose={() => { studio.setUi({ palette: null }); studio.viewport.canvas.focus(); }}
    placeholder={sketch ? "Search sketch tools and commands…" : "Search tools and commands…"} note={sketch ? "Sketch tools first" : "Tools, features and views"} mode={sketch ? "sketch" : "model"} listId="cad-palette-list" />;
}

interface MenuAt { x: number; y: number; pick: Pick | null }

export function ContextMenu({ studio }: { studio: PartStudio }) {
  const at = useStudio(studio, (s) => (s.ui?.menu as MenuAt | undefined) || null);
  const close = () => studio.setUi({ menu: null });
  const marking = usePref("markingMenu");
  useEffect(() => {
    if (!at) return;
    const away = () => close();
    document.addEventListener("pointerdown", away); window.addEventListener("blur", away);
    return () => { document.removeEventListener("pointerdown", away); window.removeEventListener("blur", away); };
  }, [at]);   // eslint-disable-line react-hooks/exhaustive-deps
  if (!at) return null;
  const s = studio.getState();
  const items: MenuRow[] = [];
  // a row that is a command with a key: run with the mouse, the status bar says the key once (coach.ts)
  const add = (label: string, run: () => void, key?: string, icon?: string, why?: string | null) => items.push({ label, key, icon, why, run: () => { run(); if (icon && key && !icon.startsWith("ui:")) tipOnce(icon, { key, title: label }); } });
  if (s.sketch) {
    const ed = sketchEditor(studio), sel = ed.getState().selection.length;
    add("Finish sketch", () => studio.finishSketch(), undefined, "ui:accept");
    add("Cancel sketch", () => studio.cancelSketch(), undefined, "ui:cancel");
    items.push(null);
    if (sel) { add(`Delete ${sel} selected`, () => ed.deleteSelection(), "Del", "delete"); add("Construction on or off", () => ed.toggleConstruction(), "Q", "sketch-construction"); items.push(null); }
    add("View normal to the sketch", () => studio.normalTo(), "N", "view:normal");
    add("Extrude this sketch", () => studio.startFeature("extrude"), shortcutOf("f:extrude"), "f:extrude");
    add("Revolve this sketch", () => studio.startFeature("revolve"), shortcutOf("f:revolve"), "f:revolve");
  } else if (s.editing) {
    add("Accept", () => studio.acceptFeature(), "Enter", "ui:accept");
    add("Cancel", () => studio.cancelFeature(), "Esc", "ui:cancel");
    if (s.editing.field) add("Clear this field", () => studio.clearField(s.editing!.field!));
  } else {
    const p = at.pick, bodies = selectedBodies(studio), display = displayOf(studio);
    const flat = p ? !!studio.view.normalOf(p) : false;
    const owner = p ? studio.view.featureOf(p, s.features.map((f) => f.id)) : null;
    if (s.canEdit && flat) add(p && p.kind === "sketch" ? "New sketch on this plane" : "New sketch here", () => studio.startFeature("sketch"), shortcutOf("f:sketch"), "f:sketch");
    if (s.canEdit && p && p.kind === "sketch") { add("Edit this sketch", () => studio.editFeature(p.featureId), undefined, "f:sketch"); add("Extrude this sketch", () => studio.startFeature("extrude"), shortcutOf("f:extrude"), "f:extrude"); }
    if (owner && !(p && p.kind === "sketch")) { const f = s.features.find((x) => x.id === owner); add(`Edit ${f?.name || "the feature"}…`, () => studio.editFeature(owner), undefined, f ? "f:" + f.type : undefined); }
    // a part of a board: the footprint in the board editor (ui/crossprobe.ts)
    const inBoard = showInBoardLabel(studio); if (inBoard) add(inBoard, () => { showInBoard(studio); }, undefined, "ui:part");
    if (s.canEdit && p && p.kind === "edge") { add("Fillet", () => studio.startFeature("fillet"), shortcutOf("f:fillet"), "f:fillet"); add("Chamfer", () => studio.startFeature("chamfer"), shortcutOf("f:chamfer"), "f:chamfer"); }
    // a drawing of a sketch or a flat face at once, with no dialog: the file is in the downloads
    if (p && p.kind === "sketch") { const f = s.features.find((x) => x.id === p.featureId); for (const fmt of ["dxf", "svg"] as const) add(`Export this sketch as ${fmt.toUpperCase()}`, () => { void exportDrawing(studio, { kind: "sketch", featureId: p.featureId }, fmt, f?.name || "sketch"); }, undefined, "export"); }
    if (p && p.kind === "face" && flat) for (const fmt of ["dxf", "svg"] as const) add(`Export this face as ${fmt.toUpperCase()}`, () => { void exportDrawing(studio, { kind: "face", ref: { kind: "face", body: p.body, name: p.name } }, fmt, `${s.bodies.find((b) => b.id === p.body)?.name || "part"} face`); }, undefined, "export");
    items.push(null);
    if (flat) add("View normal to", () => studio.normalTo(), "N", "view:normal");
    if (s.selection.length) add("Zoom to selection", () => studio.zoomToSelection(), "Z", "view:zoom-selection");
    add("Zoom to fit", () => studio.fit(), "F", "view:fit");
    if (p && p.kind === "plane") add("Hide this plane", () => studio.setVisible(p.plane, false), undefined, "ui:eye-off");
    if (p && (p.kind === "datum" || p.kind === "sketch")) add("Hide", () => studio.setVisible(p.featureId, false), undefined, "ui:eye-off");
    if (bodies.length) { add(bodies.length === 1 ? "Hide this part" : "Hide these parts", () => { display.hide(bodies); studio.select([]); }, "H", "ui:eye-off"); add("Isolate", () => display.isolate(bodies), "I", "view:isolate"); }
    if (display.getState().hidden.length || display.getState().isolated) add("Show all parts", () => display.showAll(), undefined, "ui:eye");
    items.push(null);
    if (p) add("Select other…", () => { openSelectOther(studio, at); });
    if (s.selection.length) add("Clear the selection", () => studio.select([]), "Esc");
    add("Search tools…", () => studio.setUi({ palette: { x: at.x, y: at.y } }), "S", "ui:search");
  }
  // how the menu itself behaves: a person's preference
  items.push(null);
  items.push({ label: "Marking menu", checked: marking, attr: marking ? "Hide the marking menu" : "Show the marking menu", run: () => setPrefs({ markingMenu: !marking }) });
  items.push({ label: "Flick gestures", checked: getPrefs().flick, attr: getPrefs().flick ? "Turn flick gestures off" : "Turn flick gestures on", run: () => { setPrefs({ flick: !getPrefs().flick }); studio.host.toast(getPrefs().flick ? "Flick: a short quick drag with the right button runs the marking menu's tool in that direction." : "Flick gestures are off.", 3500); } });
  const shown = tidyRows(items);
  // with the marking menu on, the ring is round the pointer and this list hangs under it (ui/marking.ts)
  const ring = marking ? markingPlace(at.x, at.y, window.innerWidth, window.innerHeight, shown.length * 24 + 10) : null;
  return (
    <MenuPanel rows={shown} at={ring ? { x: ring.listLeft, y: ring.listTop } : { x: at.x, y: at.y }} className="cad-context-menu z-[55]" label="Context menu" onClose={close} onRun={() => studio.viewport.canvas.focus()} />
  );
}

const MOUSE: [string, string][] = [
  ["Right drag", "Turn the view"], ["Middle drag", "Slide the view (also Ctrl + right drag)"], ["Wheel", "Zoom about the pointer"],
  ["Middle double click", "Zoom to fit"], ["Click", "Select; Shift or Ctrl adds"], ["Drag left to right", "Select what is wholly inside the box"],
  ["Drag right to left", "Select what the box touches"], ["Right click", "The menu for what is under the pointer; in a sketch, put the tool down"],
];

export function Shortcuts({ studio }: { studio: PartStudio }) {
  const open = useStudio(studio, (s) => !!s.ui?.help);
  const close = () => { studio.setUi({ help: false }); studio.viewport.canvas.focus(); };
  useEffect(() => {
    if (!open) return;
    const key = (ev: KeyboardEvent) => { if (ev.key === "Escape" || ev.key === "?") { ev.stopPropagation(); ev.preventDefault(); close(); } };
    document.addEventListener("keydown", key, true);
    return () => document.removeEventListener("keydown", key, true);
  }, [open]);   // eslint-disable-line react-hooks/exhaustive-deps
  const keys = useKeyBindings();
  if (!open) return null;
  // the keys as they are now: a person may have changed them (ui/keymap.ts)
  const tools = studio.tools().map((t) => ({ ...t, key: shortcutOf(t.id) })).filter((t) => t.key).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const k = (key: string) => key;
  const featureKeys = keys.filter((b) => b.id.startsWith("f:") && b.chord && featureDef(b.id.slice(2)));
  const groups: { title: string; rows: [string, string][] }[] = [
    { title: "Mouse", rows: MOUSE },
    { title: "View", rows: [["F", "Zoom to fit"], ["Z", "Zoom to selection"], ["N", "View normal to the selected face, plane or sketch"], ...VIEW_KEYS, ...tools.filter((t) => t.group === "view").map((t): [string, string] => [k(t.key!), t.title])] },
    { title: "Part studio", rows: [["S", "Search tools, at the pointer"], ["Ctrl+K", "Search tools"], ...featureKeys.map((b): [string, string] => [b.chord!, b.title]), ...tools.filter((t) => t.group !== "sketch" && t.group !== "view").map((t): [string, string] => [k(t.key!), t.title]), ["F2", "Rename the selected feature"], ["↑ ↓ on the rollback bar", "Roll back and forward one feature (Home, End: to the ends)"], ["Ctrl+Z / Ctrl+Y", "Undo / redo"], ["?", "This sheet"]] },
    { title: "In a dialog", rows: [["Click", "Add to the field that is listening; click again to take out"], ["Tab", "The next field that takes geometry"], ["Esc", "Stop the field listening; again: cancel"], ["Enter", "Accept"], ["↑ ↓ in a number", "One step (Shift: a tenth, Ctrl: ten)"], ["Drag a number's label", "Scrub it (Shift: fine, Ctrl: coarse)"]] },
    { title: "In a sketch", rows: [...tools.filter((t) => t.group === "sketch").map((t): [string, string] => [k(t.key!), t.title]), ["Esc", "Put the tool down, then clear the selection"], ["Del", "Delete what is selected"], ["Double click a dimension", "Type its value"]] },
  ];
  return <KeysSheet groups={groups} onClose={close} onChangeKeys={() => { close(); studio.setUi({ keymap: true }); }} />;
}
