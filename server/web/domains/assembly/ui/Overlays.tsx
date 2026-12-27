// Overlays.tsx — what opens over the assembly for a moment and goes again, as in the part studio:
//
//   CommandPalette   the tool search: the field at the right of the toolbar opens it in its own place, S at the
//                    pointer, Ctrl/Cmd+K and Alt+C in the middle.  Type a few letters of any tool, or another
//                    word for it ("joint", "hinge", "ground", "BOM"); Enter runs the first; ↑ ↓ choose.
//   ContextMenu      a right click in the viewport that did not turn the view: what can be done with the
//                    instance under the pointer, with the marking menu's ring of eight tools above it.
//   Shortcuts        the sheet of every key (?), and from it the dialog that changes them (the part studio's).
import { useEffect, useMemo, useRef, useState } from "react";
import { KeyOverlay, KeymapSheet, KeysSheet, MENU_SEP, MarkingRing, MenuPanel, ToolPalette, VIEW_KEYS, markingPlace, tidyRows, tipOnce, wedgeAt, type Entry, type MenuRow } from "../../mechanical/api-ui";
import type { AssemblyEditor } from "./assembly";
import { allCommands, markingEntries, toolbarSections } from "./commands";
import { assemblyKeys, setPrefs, shortcutOf, usePref } from "./keys";
import { useAssembly } from "./parts";


/** Where an assembly command is in the menus: the mates and relations under Insert, the rest by its toolbar section. */
function pathOf(assembly: AssemblyEditor, e: Entry): string {
  if (e.id.startsWith("m:")) return ["Insert", "Mate"].join(MENU_SEP);
  if (e.id.startsWith("r:")) return ["Insert", "Relation"].join(MENU_SEP);
  if (e.id.startsWith("view:") || e.id === "fit") return "View";
  const sec = toolbarSections(assembly).find((s) => s.slots.some((x) => x.entries.some((y) => y.id === e.id)));
  return sec ? (sec.title === "Edit" || sec.title === "View" ? sec.title : ["Assembly", sec.title].join(MENU_SEP)) : "Assembly";
}

export function CommandPalette({ assembly }: { assembly: AssemblyEditor }) {
  const at = useAssembly(assembly, (s) => s.ui.palette || null);
  const all = useMemo(() => (at ? allCommands(assembly) : []), [at, assembly]);
  // a search starts empty every time it is opened
  if (!at) return null;
  return <ToolPalette at={at} entries={all} pathOf={(e) => pathOf(assembly, e)} onClose={() => { assembly.setUi({ palette: null }); assembly.viewport.canvas.focus(); }}
    placeholder="Search tools, mates and commands…" note="Tools, mates and relations" mode="assembly" listId="asm-palette-list" />;
}

/** The right-click menu of the viewport, and round the pointer the marking menu's ring. */
export function ContextMenu({ assembly }: { assembly: AssemblyEditor }) {
  const at = useAssembly(assembly, (s) => s.ui.menu || null);
  const marking = usePref("markingMenu");
  const [hot, setHot] = useState(-1);
  const close = () => assembly.setUi({ menu: null });
  const listHeight = useRef(0);
  const place = at ? markingPlace(at.x, at.y, window.innerWidth, window.innerHeight, listHeight.current) : null;
  useEffect(() => {
    if (!at) return;
    setHot(-1);
    const away = () => close();
    const move = (ev: PointerEvent) => { if (marking && place) setHot(wedgeAt(ev.clientX - place.cx, ev.clientY - place.cy)); };
    document.addEventListener("pointerdown", away); window.addEventListener("blur", away); document.addEventListener("pointermove", move);
    return () => { document.removeEventListener("pointerdown", away); window.removeEventListener("blur", away); document.removeEventListener("pointermove", move); };
  }, [at, marking]);   // eslint-disable-line react-hooks/exhaustive-deps
  if (!at) return null;
  const s = assembly.getState(), ro = !s.canEdit;
  const inst = at.instance ? s.instances.find((i) => i.id === at.instance) : undefined;
  const ids = inst ? (s.selection.includes(inst.id) ? assembly.selectedInstances().map((i) => i.id) : [inst.id]) : [];
  const items: MenuRow[] = [];
  // a row that is a command with a key: run with the mouse, the status bar says the key once (coach.ts)
  const add = (label: string, run: () => void, key?: string, why?: string | null, icon?: string) => items.push({ label, key, why, icon, run: () => { run(); if (icon && key) tipOnce(icon, { key, title: label }); } });
  if (s.mating) { add("Done", () => assembly.acceptMate(), "Enter", null, "ui:accept"); add("Cancel", () => assembly.cancelMate(), "Esc", null, "ui:cancel"); }
  else if (inst) {
    const info = s.instanceInfo[inst.id];
    add(inst.source.kind === "part" ? "Edit the part" : inst.source.kind === "board" ? "Open the board" : "Open the sub-assembly", () => assembly.openSource(inst.id), undefined, null, "asm:open-source");
    items.push(null);
    add(inst.fixed ? "Unfix" : "Fix", () => assembly.setFixed(ids, !inst.fixed), shortcutOf("fix"), ro ? "View-only access" : null, "asm:fix");
    add(inst.hidden ? "Show" : "Hide", () => assembly.setHidden(ids, !inst.hidden), shortcutOf("hide"), ro ? "View-only access" : null, inst.hidden ? "ui:eye" : "ui:eye-off");
    add("Suppress", () => assembly.setSuppressed(ids, true), undefined, ro ? "View-only access" : null, "ui:pause");
    if (ids.length >= 2) add("Group", () => assembly.groupRigid(ids), shortcutOf("group"), ro ? "View-only access" : null, "asm:group");
    add("Rename", () => assembly.startRename(inst.id), "F2", ro ? "View-only access" : null);
    add("Replace…", () => assembly.openInsert(inst.id), undefined, ro ? "View-only access" : null, "asm:replace");
    if (info && info.status === "ready") add("Zoom to it", () => assembly.zoomTo(ids), undefined, null, "view:zoom-selection");
    items.push(null);
    add("Delete", () => assembly.remove(ids), "Del", ro ? "View-only access" : null, "delete");
  } else {
    add("Insert…", () => assembly.openInsert(), shortcutOf("insert"), ro ? "View-only access" : null, "asm:insert");
    add("Zoom to fit", () => assembly.fit(), shortcutOf("fit"), null, "view:fit");
    if (s.instances.some((i) => i.hidden)) add("Show all", () => assembly.setHidden(s.instances.filter((i) => i.hidden).map((i) => i.id), false), undefined, ro ? "View-only access" : null, "ui:eye");
    if (s.selection.length) add("Clear the selection", () => assembly.select(null), "Esc");
  }
  items.push(null);
  add("Search tools…", () => assembly.setUi({ palette: { x: at.x, y: at.y } }), "S", null, "ui:search");
  items.push({ label: "Marking menu", checked: marking, attr: marking ? "Hide the marking menu" : "Show the marking menu", run: () => setPrefs({ markingMenu: !marking }) });
  const shown = tidyRows(items);
  listHeight.current = shown.length * 24 + 10;
  const ring = marking ? markingPlace(at.x, at.y, window.innerWidth, window.innerHeight, listHeight.current) : null;
  const entries = marking ? markingEntries(assembly, !!inst) : [];
  const run = (e: Entry | null) => { if (!e || e.why) return; close(); e.run(); assembly.viewport.canvas.focus(); if (e.shortcut) tipOnce(e.id, { key: e.shortcut, title: e.title }); };
  return (
    <>
      {ring ? <MarkingRing at={ring} entries={entries} hot={hot} run={run} /> : null}
      <MenuPanel rows={shown} at={ring ? { x: ring.listLeft, y: ring.listTop } : { x: at.x, y: at.y }} className="cad-context-menu z-[55]" label="Context menu" attrs={{ "data-view-menu": "" }} onClose={close} />
    </>
  );
}

const MOUSE: [string, string][] = [
  ["Right drag", "Turn the view"], ["Middle drag", "Slide the view (also Ctrl + right drag)"], ["Wheel", "Zoom about the pointer"],
  ["Click", "Select an instance; Shift or Ctrl adds"], ["Drag a part", "Move it as its mates allow"], ["Double click a part", "Open its part studio"],
  ["Double click beside the model", "Zoom to fit"], ["Right click", "The menu for what is under the pointer"],
];

export function Shortcuts({ assembly }: { assembly: AssemblyEditor }) {
  const open = useAssembly(assembly, (s) => !!s.ui.help), keysOpen = useAssembly(assembly, (s) => !!s.ui.keys);
  const bindings = assemblyKeys.use();
  const close = () => { assembly.setUi({ help: false }); assembly.viewport.canvas.focus(); };
  useEffect(() => {
    if (!open) return;
    const key = (ev: KeyboardEvent) => { if (ev.key === "Escape" || ev.key === "?") { ev.stopPropagation(); ev.preventDefault(); close(); } };
    document.addEventListener("keydown", key, true);
    return () => document.removeEventListener("keydown", key, true);
  }, [open]);   // eslint-disable-line react-hooks/exhaustive-deps
  const [keyRoot] = useState(() => () => assembly.viewport.canvas.closest(".cad-root") || assembly.viewport.host.parentElement);
  const rows = (test: (id: string) => boolean): [string, string][] => bindings.filter((b) => b.chord && test(b.id)).map((b) => [b.chord!, b.title]);
  const groups: { title: string; rows: [string, string][] }[] = [
    { title: "Mouse", rows: MOUSE },
    { title: "View", rows: VIEW_KEYS.map(([k, what]): [string, string] => [k, what]) },
    { title: "Assembly", rows: [["S", "Search tools, at the pointer"], ["Ctrl+K / Alt+C", "Search tools"], ...rows((id) => !id.startsWith("m:") && !id.startsWith("r:")), ["Del", "Delete what is selected"], ["F2", "Rename"], ["Ctrl+Z / Ctrl+Y", "Undo / redo"], ["?", "This sheet"]] },
    { title: "Mates", rows: [...rows((id) => id.startsWith("m:") || id.startsWith("r:")), ["Enter", "Keep the mate"], ["Esc", "Cancel"]] },
  ];
  return (
    <>
      {open ? <KeysSheet groups={groups} onClose={close} onChangeKeys={() => { close(); assembly.setUi({ keys: true }); }} /> : null}
      <KeyOverlay root={keyRoot} keyOf={shortcutOf} />
      <KeymapSheet open={keysOpen} store={assemblyKeys} close={() => { assembly.setUi({ keys: false }); assembly.viewport.canvas.focus(); }} toast={(text, ms) => assembly.host.toast(text, ms)} where={{ model: "Assembly", any: "Everywhere", sketch: "" }} file="junction-assembly-keys"
        note="These are the assembly's keys; the part studio has its own. They are kept in this browser; Export… and Import… carry them to another." />
    </>
  );
}
