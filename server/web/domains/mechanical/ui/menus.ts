// menus.ts — the part studio's menus in the menu bar (DESIGN.md §1, §3.2: every command three ways), built from the
// command model (ui/commands.ts) and the registries, never listed by hand, in KiCad's menus and wording:
//
//   File         Save a copy │ Import │ Export ▸ │ Back up the project │ History
//   Edit         Undo Redo │ Delete
//   View         Panels ▸ │ Zoom to fit, to selection, Normal to │ Views ▸ │ Display ▸ Perspective Orthographic │ the view tools
//   Insert       Sketch │ Sketch tools ▸ (Draw, Modify, Constrain, Dimension) │ one sub-menu per feature section
//   Inspect      the inspect tools │ Mass properties
//   Tools        Parameters, Variable, Press/Pull, custom features … (the feature tools) │ Change keys…
//   Preferences  Units ▸ (Length, Angle, Decimal places, Also in) │ Feature history ▸ │ marking menu, sketch options
//   Help         Keyboard shortcuts │ Part studio documentation
//
// The menus are asked for whenever one opens (shared/docmenus.ts), so what they say is always current.  Cmd/Ctrl+K
// lists every entry.
import { MENU_SEP, setMenuPath } from "./search";
import { iconMarkup, menuItem as item } from "./menu-item";
import type { DocMenu, DocMenuItem, DocMenuNode } from "../../../shared/docmenus";
import { FEATURE_SECTIONS } from "../core/feature";
import type { ToolDefinition } from "../core/tool";
import { PANELS } from "../generated/page";
import { ANGLE_UNITS, LENGTH_UNITS, MAX_PLACES, plural } from "../document/units";
import { setDualUnit } from "../document/dual-units";
import { allCommands, displayEntries, featureEntry, toolEntry, viewCommands } from "./commands";
import { PROPERTIES, panelOpen, propertiesOpen, setPanelOpen, showPanel } from "./panels";
import { getPrefs, setPrefs } from "./prefs";
import { setHistoryView } from "./Timeline";
import type { PartStudio } from "./studio";
import { NUMBERED_VIEWS } from "./viewkeys";

const sub = (title: string, items: DocMenuNode[], icon?: string): DocMenuNode => ({ kind: "sub", title, items, icon });
const check = (id: string, label: string, on: boolean, run: () => void, why: string | null = null, hint?: string): DocMenuItem => ({ id, label, checked: on, why, run, hint });

const byOrder = <T extends { title: string; order?: number }>(a: T, b: T) => (a.order ?? 1e6) - (b.order ?? 1e6) || a.title.localeCompare(b.title);
const SECTION_TITLES: { [id: string]: string } = { sketch: "Sketch", solid: "Create", modify: "Modify", combine: "Combine", direct: "Direct editing", pattern: "Pattern", surface: "Surface", reference: "Reference geometry", board: "Circuit board", frame: "Frames", sheetmetal: "Sheet metal", library: "Custom features" };
const SKETCH_PARTS = [{ title: "Draw", from: 1, to: 100 }, { title: "Modify", from: 100, to: 200 }, { title: "Constrain", from: 200, to: 300 }, { title: "Dimension", from: 300, to: 900 }];

/** A list with its families as sub-menus, in order (a family keeps the place of its first member). */
function withFamilies<T>(list: T[], familyOf: (x: T) => string | undefined, entry: (x: T) => DocMenuItem): DocMenuNode[] {
  const out: DocMenuNode[] = [], fam = new Map<string, DocMenuItem[]>();
  for (const x of list) {
    const f = familyOf(x), e = entry(x);
    if (!f) { out.push(e); continue; }
    const have = fam.get(f);
    if (have) { have.push(e); continue; }
    const items: DocMenuItem[] = [e]; fam.set(f, items);
    out.push({ kind: "sub", title: f, items });
  }
  // a family of one is a plain entry
  return out.map((n) => (n !== "-" && n.kind === "sub" && n.items.length === 1 ? n.items[0] : n));
}

/** The part studio's menus, as they are just now. */
export function studioMenus(studio: PartStudio): DocMenu[] {
  const s = studio.getState();
  const tools = (group: string) => studio.tools().filter((t) => t.group === group).slice().sort(byOrder);
  const te = (t: ToolDefinition, checkable = false) => item(toolEntry(studio, t), { checkable: checkable && !!t.active });
  const views = viewCommands(studio), view = (id: string) => views.find((e) => e.id === "view:" + id)!;
  const ro = s.canEdit ? null : "View-only access";

  // ---- File
  const file = tools("file"), fid = (id: string) => file.find((t) => t.id === id);
  const fileMenu: DocMenuNode[] = [];
  const save = fid("save-copy"), imp = fid("import"), hist = fid("history"), backup = fid("project-backup");
  if (save) fileMenu.push(te(save));
  fileMenu.push("-");
  if (imp) fileMenu.push(sub("Import", [te(imp)], iconMarkup("import")));
  const exports = file.filter((t) => t.id.startsWith("export"));
  if (exports.length) fileMenu.push(sub("Export", exports.map((t) => te(t)), iconMarkup("export")));
  const otherFile = file.filter((t) => t !== save && t !== imp && t !== hist && t !== backup && !exports.includes(t));
  fileMenu.push("-", ...otherFile.map((t) => te(t)));
  if (backup) fileMenu.push(te(backup));
  if (hist) fileMenu.push("-", te(hist));

  // ---- Edit
  const edit = tools("edit");
  const editMenu: DocMenuNode[] = [...edit.filter((t) => t.id !== "delete").map((t) => ({ ...te(t), key: t.id === "undo" ? "Ctrl+Z" : t.id === "redo" ? "Ctrl+Y" : toolEntry(studio, t).shortcut })), "-", ...edit.filter((t) => t.id === "delete").map((t) => te(t))];

  // ---- View
  const panels = PANELS.filter((p) => p.side === "left" || p.side === "right").slice().sort((a, b) => (a.side === b.side ? 0 : a.side === "left" ? -1 : 1) || (a.order ?? 1e6) - (b.order ?? 1e6));
  const panelItems: DocMenuNode[] = [
    ...panels.filter((p) => p.side === "left").map((p) => panelItem(studio, p.id, p.title, panelOpen(studio, p), p.visible && !p.visible(studio) ? (p.id === "features" ? "The timeline stands in its place: Preferences > Feature history" : "Not in this part studio just now") : null)),
    "-",
    check("panel:" + PROPERTIES, "Properties", propertiesOpen(), () => setPanelOpen(PROPERTIES, !propertiesOpen())),
    ...panels.filter((p) => p.side === "right").map((p) => panelItem(studio, p.id, p.title, panelOpen(studio, p), p.visible && !p.visible(studio) ? (p.id === "sketch" ? "Only while a sketch is open" : "Not in this part studio just now") : null)),
    "-",
    check("panel:timeline", "Timeline", getPrefs().timeline, () => setHistoryView(studio, getPrefs().timeline ? "list" : "both")),
  ];
  const d = displayEntries(studio);
  const viewTools = tools("view").filter((t) => t.id !== "appearance-view-mode" && t.id !== "appearance-projection" && t.id !== "keyboard-shortcuts" && t.id !== "timeline");
  const turn = views.filter((e) => /^view:(turn|roll)-/.test(e.id));
  const viewMenu: DocMenuNode[] = [
    sub("Panels", panelItems),
    "-",
    item(view("fit")), item(view("zoom-selection")), item(view("normal")),
    sub("Views", [item(view("iso")), "-", ...NUMBERED_VIEWS.filter((v) => v !== "iso").map((v) => item(view(v))), "-", ...turn.map((e) => item(e))], iconMarkup("view:iso")),
    "-",
    sub("Display", d.modes.map((e) => item(e, { checkable: true })), iconMarkup("view:shaded-edges")),
    ...d.projection.map((e) => item(e, { checkable: true })),
    "-",
    ...viewTools.map((t) => te(t, true)),
  ];

  // ---- Insert
  const features = studio.definitions().filter((f) => f.toolbar !== false).slice().sort((a, b) => (a.toolbarOrder ?? 9999) - (b.toolbarOrder ?? 9999) || a.title.localeCompare(b.title));
  const featureTools = tools("feature");
  const sketchTools = tools("sketch").filter((t) => t.button !== false);
  const noSketch = s.sketch ? null : "Open a sketch first";
  const insertMenu: DocMenuNode[] = [];
  for (const f of features.filter((x) => (x.toolbarSection || "solid") === "sketch")) insertMenu.push(item(featureEntry(studio, f)));
  insertMenu.push(sub("Sketch tools", SKETCH_PARTS.map((part) => sub(part.title, withFamilies(sketchTools.filter((t) => (t.order ?? 0) >= part.from && (t.order ?? 0) < part.to), (t) => t.menu, (t) => ({ ...te(t, true), why: noSketch || toolEntry(studio, t).why || null })))), iconMarkup("sketch-line")), "-");
  for (const sec of FEATURE_SECTIONS) {
    if (sec === "sketch") continue;
    const fs = features.filter((f) => (f.toolbarSection || "solid") === sec);
    const ts = featureTools.filter((t) => (t.section || "solid") === sec);
    const nodes: DocMenuNode[] = [...withFamilies(fs, (f) => f.toolbarMenu, (f) => item(featureEntry(studio, f))), ...(ts.length && fs.length ? ["-" as const] : []), ...withFamilies(ts, (t) => t.menu, (t) => te(t))];
    if (!nodes.length) continue;
    const first = fs[0] ? "f:" + fs[0].type : ts[0]?.id;
    insertMenu.push(sub(SECTION_TITLES[sec] || sec, nodes, first ? iconMarkup(first, fs[0]?.icon || ts[0]?.icon) : undefined));
  }

  // ---- Inspect
  const inspectMenu: DocMenuNode[] = [...tools("inspect").map((t) => te(t, true)), "-",
    ...["mass-properties", "measure-readout"].map((id) => PANELS.find((p) => p.id === id)).filter((p) => p && p.side !== "overlay").map((p) => ({ id: "show:" + p!.id, label: p!.title, run: () => showPanel(p!.id), icon: iconMarkup("measure") }))];

  // ---- Tools: the feature tools that are not features (Parameters, Variable, Press/Pull, custom features …) and the keys
  const toolsMenu: DocMenuNode[] = [...withFamilies(featureTools.slice().sort(byOrder), (t) => t.menu, (t) => te(t)), "-", ...tools("view").filter((t) => t.id === "keyboard-shortcuts").map((t) => ({ ...te(t), label: "Change keys…" }))];

  // ---- Preferences
  const u = s.units, prefs = getPrefs();
  const dual = prefs.dualUnit;
  const unitsMenu: DocMenuNode[] = [
    sub("Length", LENGTH_UNITS.map((x) => check("units:" + x.id, `${plural(x.title)} (${x.id})`, u.length === x.id, () => studio.setUnits({ length: x.id }), ro))),
    sub("Angle", ANGLE_UNITS.map((x) => check("units:" + x.id, `${plural(x.title)} (${x.id})`, u.angle === x.id, () => studio.setUnits({ angle: x.id }), ro))),
    sub("Decimal places", Array.from({ length: MAX_PLACES + 1 }, (_, n) => check("places:" + n, (1).toFixed(n), u.places === n, () => studio.setUnits({ places: n }), ro))),
    sub("Also in", [{ id: "", title: "No second unit" }, ...LENGTH_UNITS.filter((x) => x.id !== u.length).map((x) => ({ id: x.id, title: `${plural(x.title)} (${x.id})` }))].map((x) => check("dual:" + (x.id || "none"), x.title, dual === x.id, () => { setPrefs({ dualUnit: x.id }); setDualUnit(x.id); studio.setUi({ dualUnit: x.id }); }, null, "Only for you: a second unit in brackets after sketch dimensions and measurements."))),
  ];
  const historyView = prefs.timeline ? (prefs.featureList ? "both" : "timeline") : "list";
  const prefsMenu: DocMenuNode[] = [
    sub("Units", unitsMenu),
    sub("Feature history", [
      check("history:list", "Feature list", historyView === "list", () => setHistoryView(studio, "list")),
      check("history:timeline", "Timeline", historyView === "timeline", () => setHistoryView(studio, "timeline")),
      check("history:both", "Feature list and timeline", historyView === "both", () => setHistoryView(studio, "both")),
    ]),
    "-",
    check("pref:sketchNormal", "Look straight at a sketch as it opens", prefs.sketchNormal, () => setPrefs({ sketchNormal: !prefs.sketchNormal })),
    check("pref:showConstraints", "Show sketch constraints", prefs.showConstraints, () => setPrefs({ showConstraints: !prefs.showConstraints })),
    check("pref:markingMenu", "Marking menu on right-drag", prefs.markingMenu, () => setPrefs({ markingMenu: !prefs.markingMenu })),
    "-",
    ...tools("view").filter((t) => t.id === "keyboard-shortcuts").map((t) => ({ ...te(t), id: "prefs:keys", label: "Change keys…" })),
  ];

  // ---- Help
  const helpMenu: DocMenuNode[] = [
    item(view("shortcuts"), { label: "Keyboard shortcuts" }),
    "-",
    { id: "help:docs", label: "Part studio documentation", icon: undefined, run: () => { window.open("/docs/mech/part-studio", "_blank", "noopener"); } },
    { id: "help:asm-docs", label: "Assemblies documentation", run: () => { window.open("/docs/mech/assemblies", "_blank", "noopener"); } },
  ];

  // anything the command model has that no menu above placed (a tool of a new group) goes under Tools
  const placed = new Set<string>();
  const walk = (ns: DocMenuNode[]) => { for (const n of ns) { if (n === "-") continue; if (n.kind === "sub") walk(n.items); else placed.add(n.id); } };
  const menus: DocMenu[] = [
    { title: "&File", items: fileMenu }, { title: "&Edit", items: editMenu }, { title: "&View", items: viewMenu }, { title: "&Insert", items: insertMenu },
    { title: "I&nspect", items: inspectMenu }, { title: "&Tools", items: toolsMenu }, { title: "P&references", items: prefsMenu }, { title: "&Help", items: helpMenu },
  ];
  menus.forEach((m) => walk(m.items));
  const rest = allCommands(studio).filter((e) => !placed.has(e.id) && !e.id.includes(":", 2) && !e.id.startsWith("f:") && !e.id.startsWith("view:"));
  if (rest.length) toolsMenu.push("-", ...rest.map((e) => item(e)));
  notePaths(menus);
  return menus;
}

function panelItem(studio: PartStudio, id: string, title: string, on: boolean, why: string | null): DocMenuItem {
  return check("panel:" + id, title, on && !why, () => { if (on) setPanelOpen(id, false); else showPanel(id); void studio; }, why);
}

/** Tell the tool search where each command sits in these menus ("Insert ▸ Create"), so its rows say it. */
function notePaths(menus: DocMenu[]): void {
  const walk = (items: DocMenuNode[], path: string[]) => {
    for (const n of items) {
      if (n === "-") continue;
      if (n.kind === "sub") walk(n.items, [...path, n.title]);
      else setMenuPath(n.id, path.join(MENU_SEP));
    }
  };
  for (const m of menus) walk(m.items, [m.title]);
}
