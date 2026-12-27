// commands.ts — everything a person can start in a part studio, as one list: the feature types (features/*.ts)
// and the tools (tools/*.ts), with their names, keys, one-line descriptions, the other words people look for
// them by, and whether they can run just now.  The toolbar (Toolbar.tsx) draws the part of it that fits the mode
// the studio is in; the tool search (Overlays.tsx) and the shortcut sheet read all of it.  Nothing is listed by
// hand: a feature or a tool says where it goes (its section, its order, how long it keeps its place).
//
// The modes, and what the toolbar shows in each (the order an Onshape user's hands know):
//
//   model    undo redo │ Sketch │ Extrude Revolve Sweep Loft Thicken Enclose │ Fillet ▾ Chamfer Draft Rib Shell
//            Hole │ Boolean Split Transform ▾ Wrap Composite part │ Direct edit ▾ │ Pattern ▾ Mirror │ Surface ▾ │
//            Plane ▾ Curve ▾ Mate connector Variable │ Frames ▾ │ Sheet metal ▾ │ Board ▾ │ Measure Section │
//            History │ More ▾  Search tools… S
//   sketch   undo redo │ Line Rectangle ▾ Circle Arc ▾ Slot Point Construction │ Fillet Offset Use Mirror Trim
//            Extend │ the constraints │ Dimension │ Extrude Revolve │ More ▾      Search tools… S  ✓ Finish  ✗
//   dialog   what is being edited and what a click will pick │ More ▾                 Search tools… S  ✓  ✗
//   view     (no edit rights) Measure Section │ More ▾                                  Search tools… S
//
// "More ▾" holds what is used less (the view options, import and export, comments, delete) and, in a window too
// narrow for the rest, the buttons that keep their place least (`keep`), so the bar never scrolls.
import { FEATURE_SECTIONS, type FeatureDefinition } from "../core/feature";
import type { ToolDefinition } from "../core/tool";
import { getPrefs, setPrefs } from "./prefs";
import { KEYWORDS, RESULT_WORDS } from "./search";
import type { StandardView } from "../../../shared/viewport3d/viewport3d";
import { awaitsPlane, type PartStudio } from "./studio";
import { shortcutOf } from "./keymap-store";
import { BIG_STEP, MOD, NUMBERED_VIEWS, STEP, viewShortcut } from "./viewkeys";
import { ALL_VIEW_MODES, displayOf, type ViewMode } from "../inspect/appearance-display";
import { LENGTH_UNITS, plural } from "../document/units";

export interface Entry {
  id: string; title: string;
  /** one line on what it does */
  hint?: string;
  icon?: string;
  /** the CadIcon it is drawn with, when that is not its id (an assembly tool: "asm:undo") */
  iconId?: string;
  /** as shown: "L", "Shift+E", "Del" */
  shortcut?: string;
  /** other words people look for it by, for the tool search: "cut pocket" */
  keywords?: string;
  /** words that are what it is (a feature's result: "cut"), found first by the tool search (search.ts) */
  meaning?: string;
  /** drawn pressed */
  on?: boolean;
  /** drawn as these few letters instead of an icon (the units buttons: "mm", "in") */
  text?: string;
  /** why it cannot run just now (null: it can) */
  why?: string | null;
  run(): void;
}
/** One place in the bar: a button, or a family of variants (one button and a caret). */
export interface Slot {
  key: string;
  /** the family's name; null: a single button */
  menu: string | null;
  entries: Entry[];
  /** how long it keeps its place when the bar is too narrow (higher: longer); 0: it is always under More */
  keep: number;
  /** a section folded into one button (GROUPS): its drop-down in parts, a rule between two */
  parts?: Entry[][];
  /** the parts' headings, where the families have names of their own (Custom features) */
  partTitles?: (string | null)[];
  /** the family a single button would have been in, had the family more than one member (a headed drop-down still names it) */
  family?: string;
}
export interface Section {
  id: string; group: string;
  /** the heading of its part of the More menu */
  title: string;
  slots: Slot[];
  /** its buttons carry their names (Sketch) */
  labelled?: boolean;
}
export type Mode = "model" | "sketch" | "dialog" | "view";

export const modeOf = (studio: PartStudio): Mode => {
  const s = studio.getState();
  return s.sketch || awaitsPlane(s) ? "sketch" : s.editing ? "dialog" : s.canEdit ? "model" : "view";
};

/** What each feature does, in a line (the tooltip and the tool search). */
const FEATURE_HINTS: { [type: string]: string } = {
  sketch: "Draw on a plane or a flat face: the profile most features start from.",
  extrude: "Pull a sketch region straight out into a solid, or cut with it.",
  revolve: "Turn a sketch region about an axis into a solid, or cut with it.",
  sweep: "Carry a sketch region along a path.",
  loft: "Blend between two or more sketch regions.",
  fillet: "Round the picked edges.",
  chamfer: "Bevel the picked edges.",
  draft: "Tilt faces so a moulded part comes out of its tool.",
  shell: "Hollow a part, leaving walls of one thickness; the picked faces are opened.",
  hole: "Drill simple, counterbored or countersunk holes at sketch points.",
  boolean: "Join parts, cut one from another, or keep what they share.",
  split: "Cut a part in two with a plane or a face.",
  "delete-body": "Remove a part from the model.",
  transform: "Move, turn or copy a part.",
  "linear-pattern": "Repeat parts or features along one or two directions.",
  "circular-pattern": "Repeat parts or features around an axis.",
  mirror: "Copy parts or features across a plane.",
  plane: "A reference plane: offset, through points, at an angle, mid-way.",
  axis: "A reference axis.",
  point: "A reference point.",
  helix: "A helical curve to sweep along.",
  "board-reference": "Show a circuit board of this project in the model, kept current.",
  "board-cutout": "An opening that follows a part of the board.",
  "board-standoffs": "Posts under the board's mounting holes.",
  "board-enclosure": "The case Tools > Enclosure from Board fitted to a board: base and lid.",
};

const byOrder = <T extends { title: string }>(order: (x: T) => number | undefined) => (a: T, b: T) => (order(a) ?? 1e6) - (order(b) ?? 1e6) || a.title.localeCompare(b.title);

export function toolEntry(studio: PartStudio, t: ToolDefinition): Entry {
  return {
    id: t.id, title: t.title, hint: t.hint, icon: t.icon, shortcut: shortcutOf(t.id), keywords: KEYWORDS[t.id],
    on: t.active ? t.active(studio) : false, why: t.disabled ? t.disabled(studio) : null,
    run: () => { t.run(studio); studio.viewport.canvas.focus(); },
  };
}
export function featureEntry(studio: PartStudio, f: FeatureDefinition): Entry {
  const s = studio.getState();
  return {
    id: "f:" + f.type, title: f.title, hint: FEATURE_HINTS[f.type] ?? f.hint, icon: f.icon, shortcut: shortcutOf("f:" + f.type), keywords: KEYWORDS["f:" + f.type] ?? f.keywords,
    why: s.canEdit ? null : "View-only access", run: () => { studio.startFeature(f.type); studio.viewport.canvas.focus(); },
  };
}

/**
 * A feature started with one of its result choices already made: "Extrude: remove" is what a person who types
 * "cut" or "pocket" is looking for.  One per choice of a feature's `operation` field other than the default.
 */
function presetEntries(studio: PartStudio, f: FeatureDefinition): Entry[] {
  const field = f.schema.find((x) => x.key === "operation" && x.kind === "enum");
  if (!field || field.kind !== "enum") return [];
  const usual = (f.defaults() as { operation?: string }).operation;
  const base = featureEntry(studio, f);
  return field.options.filter((o) => o.value !== usual && RESULT_WORDS[o.value]).map((o) => ({
    ...base, id: `${base.id}:${o.value}`, title: `${f.title}: ${o.label.toLowerCase()}`, shortcut: undefined, keywords: RESULT_WORDS[o.value], meaning: CUTS.has(o.value) ? RESULT_WORDS[o.value] : undefined,
    hint: `${f.title} with its result set to ${o.label.toLowerCase()}.`,
    run: () => { studio.startFeature(f.type); if (studio.getState().editing?.draft.featureType === f.type) studio.setDraft({ params: { operation: o.value } }); studio.viewport.canvas.focus(); },
  }));
}

/**
 * The results that take material away.  Elsewhere a cut is a feature of its own (Cut-Extrude), so "cut" and
 * "pocket" typed whole find these first, before a tool that only has the word in its name (Cut list).
 */
const CUTS = new Set(["remove", "subtract"]);

const DEFAULT_KEEP = 50;
function slotsOf<T>(list: T[], menuOf: (x: T) => string | undefined, entry: (x: T) => Entry, keepOf: (x: T) => number | undefined, prefix: string): Slot[] {
  const slots: Slot[] = [];
  for (const x of list) {
    const menu = menuOf(x) || null, e = entry(x), keep = keepOf(x) ?? DEFAULT_KEEP;
    const have = menu ? slots.find((s) => s.menu === menu) : undefined;
    // a family keeps its place as long as the member that keeps it longest
    if (have) { have.entries.push(e); have.keep = Math.max(have.keep, keep); }
    else slots.push({ key: `${prefix}/${menu || e.id}`, menu, entries: [e], keep });
  }
  // a family of one is a plain button
  return slots.map((s) => (s.menu !== null && s.entries.length === 1 ? { ...s, menu: null, family: s.menu } : s));
}

/**
 * The parts of the sketch toolbar, by the tools' `order`: draw, dimension, modify, constrain.  Dimension comes
 * right after the drawing tools (as Smart Dimension does in other CAD) so a short window, whose bar hides its tail
 * behind the chevron, keeps it.
 */
const SKETCH_PARTS: { id: string; title: string; from: number; to: number }[] = [
  { id: "sketch-draw", title: "Draw", from: 1, to: 100 }, { id: "sketch-dimension", title: "Dimension", from: 300, to: 900 },
  { id: "sketch-modify", title: "Modify", from: 100, to: 200 }, { id: "sketch-constrain", title: "Constrain", from: 200, to: 300 },
];
/**
 * The specialist sections, each one button and a caret on the bar, as Onshape groups them: the face runs the
 * tool used last, the caret lists the section (its families apart, between rules).  What a part is mostly made
 * with keeps a button of its own; these are opened when they are needed.
 */
export const GROUPS: { readonly [section: string]: string } = { direct: "Direct edit", surface: "Surface", frame: "Frames", sheetmetal: "Sheet metal", library: "Custom features" };
/**
 * How long such a button keeps its place: every group alike (and the Curve ▾ family with them), after the tools
 * a part is mostly made with (Draft, Split, Transform and up) and before the single specialist buttons (Thicken,
 * Rib, Wrap, Mate connector, …), so that a narrower window loses those first and the groups together.
 */
export const GROUP_KEEP = 55;
/** One section as one button: its slots' entries in one drop-down, its families kept together between rules. */
function grouped(id: string, title: string, slots: Slot[]): Slot[] {
  if (slots.length < 2 && !(slots[0] && slots[0].menu === title)) return slots;
  const parts: Entry[][] = [], titles: (string | null)[] = [];
  let singles: Entry[] = [];
  for (const sl of slots) {
    // in the library a family of one keeps its heading ("This project" with a single feature in it)
    const title = sl.menu ?? (id === "library" ? sl.family ?? null : null);
    if (title === null) { singles.push(...sl.entries); continue; }
    if (singles.length) { parts.push(singles); titles.push(null); singles = []; }
    // the features and the tools of one family are listed apart (slotsOf runs for each): one heading for both
    if (titles.length && titles[titles.length - 1] === title) parts[parts.length - 1].push(...sl.entries);
    else { parts.push(sl.entries.slice()); titles.push(title); }
  }
  if (singles.length) { parts.push(singles); titles.push(null); }
  // the library is a hundred features in families: its button is the last to leave the bar, and its drop-down is headed
  const library = id === "library";
  return [{ key: `${id}/${title}`, menu: title, entries: parts.flat(), keep: library ? 99 : GROUP_KEEP, parts, partTitles: library ? titles : undefined }];
}
const SECTION_TITLES: { [id: string]: string } = { edit: "Edit", sketch: "Sketch", solid: "Create", modify: "Modify", combine: "Combine", direct: "Direct editing", pattern: "Pattern", surface: "Surface", reference: "Reference geometry", board: "Circuit board", frame: "Frames", sheetmetal: "Sheet metal", library: "Custom features", inspect: "Inspect", view: "View", file: "File" };

/** The toolbar for the mode the studio is in. */
export function toolbarSections(studio: PartStudio, asMode?: Mode): Section[] {
  const mode = asMode ?? modeOf(studio), s = studio.getState();
  const out: Section[] = [];
  const features = studio.definitions().filter((f) => f.toolbar !== false).slice().sort(byOrder((f) => f.toolbarOrder));
  const tools = (group: string): ToolDefinition[] => studio.tools().filter((t) => t.group === group && t.button !== false).slice().sort(byOrder((t) => t.order));
  const te = (t: ToolDefinition) => toolEntry(studio, t), fe = (f: FeatureDefinition) => featureEntry(studio, f);
  const section = (id: string, group: string, slots: Slot[], labelled = false): Section => ({ id, group, title: SECTION_TITLES[id] || id, slots, labelled });
  const ofTools = (id: string, list: ToolDefinition[], keep?: (t: ToolDefinition) => number): Section => section(id, list[0]?.group || id, slotsOf(list, (t) => t.menu, te, keep || ((t) => t.keep), id));
  // what is used less is under More: the view options always (the view cube's menu has them too), the file
  // commands unless one asks for a place (History, whose button shows that its drawer is open)
  const less = () => { out.push(ofTools("view", tools("view"), () => 0), ofTools("file", tools("file"), (t) => t.keep ?? 0)); };

  if (mode === "sketch") {
    // until the new sketch has its plane there is nothing to draw on
    const waiting = awaitsPlane(s);
    const wait = (e: Entry): Entry => (waiting ? { ...e, on: false, why: "Select the sketch plane first" } : e);
    out.push(ofTools("edit", tools("edit").filter((t) => t.id !== "delete")));
    const sk = tools("sketch");
    for (const part of SKETCH_PARTS) out.push({ ...section(part.id, "sketch", slotsOf(sk.filter((t) => (t.order ?? 0) >= part.from && (t.order ?? 0) < part.to), (t) => t.menu, (t) => wait(te(t)), (t) => t.keep, part.id)), title: part.title });
    // what a finished profile is usually for: started from here, the feature takes this sketch
    out.push({ ...section("sketch-use", "feature", slotsOf(features.filter((f) => f.type === "extrude" || f.type === "revolve"), () => undefined, (f) => wait(fe(f)), (f) => Math.min(f.toolbarKeep ?? DEFAULT_KEEP, 45), "sketch-use")), title: "Use the sketch" });
    return out.filter((x) => x.slots.length);
  }
  if (mode === "dialog") {
    // tools that need the pointer for themselves (measure, section) would fight the dialog's picking
    out.push(ofTools("view", tools("view"), () => 0));
    return out.filter((x) => x.slots.length);
  }
  if (mode === "model") {
    out.push(ofTools("edit", tools("edit")));
    for (const sec of FEATURE_SECTIONS) {
      const slots = slotsOf(features.filter((f) => (f.toolbarSection || "solid") === sec), (f) => f.toolbarMenu, fe, (f) => f.toolbarKeep, sec);
      // tools that put themselves among the features follow that section's features (the solids', if they do not say)
      slots.push(...slotsOf(tools("feature").filter((t) => (t.section || "solid") === sec), (t) => t.menu, te, (t) => t.keep, sec));
      out.push(section(sec, "feature", GROUPS[sec] ? grouped(sec, GROUPS[sec], slots) : slots, sec === "sketch"));
    }
  }
  out.push(ofTools("inspect", tools("inspect")));
  less();
  return out.filter((x) => x.slots.length);
}

/** Everything that can be started, for the tool search: the tools of this mode first, in toolbar order. */
export function allCommands(studio: PartStudio): Entry[] {
  const s = studio.getState(), sketch = !!s.sketch;
  const tools = studio.tools().slice().sort(byOrder((t) => t.order));
  const out: Entry[] = [];
  // in a sketch the sketch tools come first, and the other words for one are what it is there ("cut" is Trim)
  if (sketch) out.push(...tools.filter((t) => t.group === "sketch").map((t) => { const e = toolEntry(studio, t); return { ...e, meaning: e.keywords }; }));
  // the features in the order the toolbar has them: section by section
  const place = (f: FeatureDefinition) => FEATURE_SECTIONS.indexOf(f.toolbarSection || "solid") * 1e4 + (f.toolbarOrder ?? 9999);
  for (const f of studio.definitions().filter((x) => x.toolbar !== false).slice().sort(byOrder(place))) out.push(featureEntry(studio, f), ...presetEntries(studio, f).map((e) => (sketch ? { ...e, meaning: undefined } : e)));   // in a sketch, a cut is Trim
  out.push(...tools.filter((t) => t.group !== "sketch").map((t) => toolEntry(studio, t)));
  out.push(...viewCommands(studio));
  return out;
}

/** What has no tool file of its own: the views and the ways of looking the keys and the view cube also reach. */
export function viewCommands(studio: PartStudio): Entry[] {
  const v = (id: string, title: string, shortcut: string | undefined, hint: string, run: () => void): Entry => ({ id: "view:" + id, title, shortcut, hint, run: () => { run(); studio.viewport.canvas.focus(); } });
  const view = (name: StandardView) => v(name, name === "iso" ? "Isometric view" : `${name[0].toUpperCase()}${name.slice(1)} view`, viewShortcut(name), "Turn the view.", () => studio.viewport.setView(name));
  const turn = (way: string, arrow: string, yaw: number, pitch: number): Entry => ({ ...v("turn-" + way, `Turn view ${way}`, arrow, `Turn the view ${STEP}°; with Shift, ${BIG_STEP}°.`, () => studio.viewport.rotateBy((yaw * STEP * Math.PI) / 180, (pitch * STEP * Math.PI) / 180)), keywords: "rotate orbit spin" });
  const roll = (way: string, sign: number): Entry => ({ ...v("roll-" + way, `Roll view ${way}`, `${MOD}+${sign > 0 ? "←" : "→"}`, `Roll the view ${STEP}° ${sign > 0 ? "counter-clockwise" : "clockwise"} about the line of sight; with Shift, ${BIG_STEP}°.`, () => studio.viewport.rotateBy(0, 0, true, (sign * STEP * Math.PI) / 180)), keywords: "rotate twist spin" });
  return [
    v("fit", "Zoom to fit", "F", "Everything in view. Also a double click with the middle button.", () => studio.fit()),
    v("zoom-selection", "Zoom to selection", "Z", "Bring what is selected into view.", () => studio.zoomToSelection()),
    v("normal", "View normal to", "N", "Look straight at the selected flat face or plane, or at the open sketch.", () => studio.normalTo()),
    ...NUMBERED_VIEWS.map(view),
    turn("left", "←", -1, 0), turn("right", "→", 1, 0), turn("up", "↑", 0, -1), turn("down", "↓", 0, 1),
    roll("left", 1), roll("right", -1),
    v("shortcuts", "Keyboard shortcuts", "?", "Every key the part studio answers to.", () => studio.setUi({ help: true })),
  ];
}

/** The entry of a drop-down that its button runs: the one used last (remembered in this browser), else the first. */
export function lastUsed(menuKey: string, entries: readonly Entry[]): Entry {
  const id = getPrefs().toolVariant[menuKey];
  return entries.find((e) => e.id === id) || entries[0];
}
export function rememberUsed(menuKey: string, entry: Entry): void {
  if (getPrefs().toolVariant[menuKey] !== entry.id) setPrefs({ toolVariant: { ...getPrefs().toolVariant, [menuKey]: entry.id } });
}


// ---------------------------------------------------------------- the frame's bars (DESIGN.md §1)
//
//   top    Save a copy Import Export ▸ │ Undo Redo History │ Zoom to fit, to selection, Normal to, Views ▸ │
//          Measure Section Render Comment                                     Search tools… S   (Finish sketch, Cancel)
//   left   Planes │ Shaded with edges Shaded Wireframe Hidden lines Translucent │ Perspective Orthographic │ Timeline │ mm in
//   right  modelling: Sketch │ Create │ Modify │ Combine │ Direct ▸ │ Pattern │ Surface ▸ │ Reference │ Frames ▸ │
//          Sheet metal ▸ │ Custom ▸ │ Board          in a sketch: Draw │ Modify │ Constrain │ Dimension │ Extrude Revolve
//
// A section whose buttons would crowd a vertical bar keeps its most used ones (their `keep`) as buttons and the
// rest in one flyout at its end, named after the section; the order is fixed, nothing moves by itself (R8).
export type BarId = "top" | "left" | "right";

/** How many buttons a section of the right bar keeps before the rest go into its flyout. */
const ON_BAR: { [section: string]: number } = { solid: 6, modify: 5, combine: 3, pattern: 2, reference: 3, board: 2, sketch: 1,
  "sketch-draw": 7, "sketch-modify": 6, "sketch-constrain": 6, "sketch-dimension": 2, "sketch-use": 2 };

function crowded(sec: Section): Section {
  const room = ON_BAR[sec.id];
  if (room === undefined || sec.slots.length <= room + 1) return sec;
  // the buttons with the highest keep stay, in their own order; the rest, in order, are one flyout
  const ranked = sec.slots.map((sl, i) => ({ sl, i })).sort((a, b) => b.sl.keep - a.sl.keep || a.i - b.i).slice(0, room).map((x) => x.sl);
  const stay = sec.slots.filter((sl) => ranked.includes(sl)), rest = sec.slots.filter((sl) => !ranked.includes(sl));
  const parts: Entry[][] = [], titles: (string | null)[] = [];
  let singles: Entry[] = [];
  for (const sl of rest) {
    if (sl.menu === null) { singles.push(...sl.entries); continue; }
    if (singles.length) { parts.push(singles); titles.push(null); singles = []; }
    parts.push(sl.parts ? sl.parts.flat() : sl.entries.slice()); titles.push(sl.menu);
  }
  if (singles.length) { parts.push(singles); titles.push(null); }
  return { ...sec, slots: [...stay, { key: `${sec.id}/+more`, menu: `More ${sec.title.toLowerCase()} tools`, entries: parts.flat(), keep: 50, parts, partTitles: titles }] };
}

/** The flyout of views on the top bar: the isometric view first, then the six numbered ones. */
function viewsSlot(studio: PartStudio): Slot {
  const all = viewCommands(studio), pick = (id: string) => all.find((e) => e.id === "view:" + id)!;
  return { key: "zoom/views", menu: "Views", entries: [pick("iso"), ...NUMBERED_VIEWS.filter((v) => v !== "iso").map((v) => pick(v))], keep: 60 };
}

/** The display options of the left bar: the view modes and the projection as radio buttons, the units. */
export function displayEntries(studio: PartStudio): { modes: Entry[]; projection: Entry[]; units: Entry[] } {
  const d = displayOf(studio), ds = d.getState(), s = studio.getState();
  const inSketch = s.sketch ? "Finish the sketch first" : null;
  const ICON: { [m in ViewMode]: string } = { "shaded-edges": "view:shaded-edges", shaded: "view:shaded", wireframe: "view:wireframe", "hidden-line": "view:hidden-lines", translucent: "view:transparency" };
  const HINT: { [m in ViewMode]: string } = { "shaded-edges": "Faces shaded, edges drawn.", shaded: "Faces shaded, no edges.", wireframe: "Edges only, the faces see-through.", "hidden-line": "Edges only, those behind a face left out.", translucent: "Every part see-through, to look inside." };
  const focus = () => studio.viewport.canvas.focus();
  return {
    modes: ALL_VIEW_MODES.map((m) => ({ id: ICON[m.id], title: m.title, hint: HINT[m.id] + (m.id === "translucent" ? "" : " W goes round the modes."), on: ds.mode === m.id, why: inSketch, run: () => { d.setMode(m.id); focus(); } })),
    projection: [
      { id: "view:perspective", title: "Perspective", hint: "Far things look smaller, as in a photograph.", on: ds.perspective, why: inSketch, run: () => { d.setPerspective(true); focus(); } },
      { id: "view:orthographic", title: "Orthographic", hint: "Parallel lines stay parallel: true lengths on a face looked at square.", on: !ds.perspective, why: inSketch, run: () => { d.setPerspective(false); focus(); } },
    ],
    units: LENGTH_UNITS.filter((u) => u.id === "mm" || u.id === "in").map((u) => ({
      id: "units:" + u.id, title: plural(u.title), text: u.id, hint: `Show and type lengths in ${plural(u.title).toLowerCase()}. For everybody working on this document; nothing changes size.`,
      on: s.units.length === u.id, why: s.canEdit ? null : "View-only access", run: () => studio.setUnits({ length: u.id }),
    })),
  };
}

/** One of the frame's bars, by its sections (each between KiCad's separators). */
export function barSections(studio: PartStudio, bar: BarId): Section[] {
  const mode = modeOf(studio);
  const tools = (group: string) => studio.tools().filter((t) => t.group === group).slice().sort(byOrder((t) => t.order));
  const te = (t: ToolDefinition) => toolEntry(studio, t);
  const one = (e: Entry, keep = 50): Slot => ({ key: e.id, menu: null, entries: [e], keep });
  const section = (id: string, group: string, title: string, slots: Slot[]): Section => ({ id, group, title, slots });
  if (bar === "top") {
    const file = tools("file"), byId = (id: string) => file.find((t) => t.id === id);
    const out: Section[] = [];
    const save = byId("save-copy"), imp = byId("import");
    const exp = file.filter((t) => t.id !== "save-copy" && t.id !== "import" && t.id !== "history");
    const fileSlots: Slot[] = [];
    if (save) fileSlots.push(one(te(save)));
    if (imp) fileSlots.push(one(te(imp)));
    if (exp.length) fileSlots.push(exp.length === 1 ? one(te(exp[0])) : { key: "file/Export", menu: "Export", entries: exp.map(te), keep: 50 });
    out.push(section("file", "file", "File", fileSlots));
    const hist = byId("history");
    out.push(section("edit", "edit", "Edit", [...tools("edit").filter((t) => t.id !== "delete").map((t) => one(te(t))), ...(hist ? [one(te(hist))] : [])]));
    const v = viewCommands(studio), vid = (id: string) => v.find((e) => e.id === "view:" + id)!;
    out.push(section("zoom", "view", "View", [one(vid("fit")), one(vid("zoom-selection")), one(vid("normal")), viewsSlot(studio)]));
    out.push(section("inspect", "inspect", "Inspect", tools("inspect").filter((t) => t.button !== false).map((t) => one(te(t)))));
    return out.filter((x) => x.slots.length);
  }
  if (bar === "left") {
    const d = displayEntries(studio), view = tools("view");
    const planes = view.find((t) => t.id === "toggle-planes"), timeline = view.find((t) => t.id === "timeline");
    return [
      section("planes", "view", "Show", planes ? [one({ ...te(planes), id: planes.id })] : []),
      section("display", "view", "Display", d.modes.map((e) => one(e))),
      section("projection", "view", "Projection", d.projection.map((e) => one(e))),
      section("panels", "view", "Panels", timeline ? [one(te(timeline))] : []),
      section("units", "view", "Units", d.units.map((e) => one(e))),
    ].filter((x) => x.slots.length);
  }
  // the right bar: the modelling tools, or in a sketch the sketch tools
  const all = toolbarSections(studio);
  if (mode === "sketch") return all.filter((x) => x.group === "sketch" || x.id === "sketch-use").map(crowded);
  if (mode === "model") return all.filter((x) => x.group === "feature").map(crowded);
  // a dialog open, or no edit rights: the modelling tools stay where they are (a click starts another feature, or says why not)
  return toolbarSections(studio, "model").filter((x) => x.group === "feature").map(crowded);
}
