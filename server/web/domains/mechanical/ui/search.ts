// search.ts — how the tool search finds a tool: by its name, or by another word people call it ("cut" finds
// Extrude: remove, "round" finds Fillet).  Pure, so static/tests/cad-fields.test.js can check it; the search box
// itself is in Overlays.tsx and the list it searches comes from commands.ts.

/** What can be searched: anything with a name and, perhaps, other words for it. */
export interface Searchable {
  title: string; keywords?: string;
  /**
   * Words that are what this entry is, not only near it: a feature's result ("cut" and "pocket" are Extrude:
   * remove).  Typed whole, one counts as much as the start of the name, so "cut" finds Extrude: remove before a
   * tool that only has the word in its name (Cut list).
   */
  meaning?: string;
}

/** The other words people look for a feature or a tool by (the tool search), by its id. */
export const KEYWORDS: { [id: string]: string } = {
  parameters: "change parameters table dimensions values variables expressions equations",
  "press-pull": "push pull offset face drag extrude fillet smart",
  "keyboard-shortcuts": "hotkeys keybindings rebind customise customize shortcuts keymap",
  "export-all": "batch export all parts each separate files zip stl step 3mf print",
  timeline: "history strip bottom rollback marker",
  "save-copy": "backup download local file offline export jpart",
  "project-backup": "download zip archive export everything offline",
  "f:sketch": "draw profile 2d",
  "f:extrude": "pull pad boss protrude extend solid",
  "f:revolve": "turn lathe spin rotate",
  "f:sweep": "path pipe follow",
  "f:loft": "blend transition between profiles",
  "f:fillet": "round blend radius edge",
  "f:chamfer": "bevel break edge",
  "f:draft": "taper angle mould mold",
  "f:shell": "hollow wall thickness",
  "f:hole": "drill bore counterbore countersink tapped thread",
  "f:boolean": "union join merge subtract cut intersect combine",
  "f:split": "divide cut in two slice",
  "f:delete-body": "remove part delete",
  "f:transform": "move rotate translate copy",
  "f:linear-pattern": "array repeat copy grid",
  "f:circular-pattern": "array repeat polar radial",
  "f:mirror": "reflect symmetric copy",
  "f:plane": "datum offset workplane reference",
  "f:axis": "datum centreline reference",
  "f:point": "datum reference",
  "f:helix": "spiral coil spring thread",
  "f:board-reference": "pcb circuit electronics",
  "f:board-cutout": "pcb cutout connector hole",
  "f:board-standoffs": "pcb posts mounting bosses",
  "f:sm-jog": "joggle step offset z-bend sheet metal",
  "f:sm-table": "bend table radius k-factor k factor rip override sheet metal bends",
  variable: "parameter expression #name equation value design table",
  "sketch-line": "segment polyline",
  "sketch-rectangle": "corner box square",
  "sketch-center-rectangle": "center box square",
  "sketch-circle": "round hole",
  "sketch-arc-3point": "three point curve",
  "sketch-arc-center": "center point curve",
  "sketch-arc-tangent": "curve",
  "sketch-slot": "obround oblong",
  "sketch-point": "vertex dot hole centre",
  "sketch-construction": "reference helper centreline dashed",
  "sketch-fillet": "round corner radius",
  "sketch-trim": "cut remove erase",
  "sketch-extend": "lengthen",
  "sketch-offset": "parallel copy inset",
  "sketch-mirror": "reflect symmetric copy",
  "sketch-use": "project convert edge silhouette",
  "sketch-dimension": "smart size distance length radius diameter angle",
  "sketch-coincident": "constraint relation join on",
  "sketch-horizontal": "constraint relation level",
  "sketch-vertical": "constraint relation upright",
  "sketch-parallel": "constraint relation",
  "sketch-perpendicular": "constraint relation square normal",
  "sketch-tangent": "constraint relation smooth",
  "sketch-equal": "constraint relation same length radius",
  "sketch-midpoint": "constraint relation middle centre",
  "sketch-concentric": "constraint relation same centre",
  "sketch-collinear": "constraint relation in line",
  "sketch-symmetric": "constraint relation mirror",
  "sketch-fix": "constraint relation lock anchor ground",
  "sketch-finish": "done accept close exit",
  "sketch-aligned-rectangle": "rotated angled box square three point",
  "sketch-circle-3point": "three point round",
  "sketch-polygon": "inscribed hexagon pentagon octagon regular sides",
  "sketch-polygon-circumscribed": "hexagon pentagon octagon regular sides",
  "sketch-ellipse": "oval elliptical",
  "sketch-partial-ellipse": "elliptical arc oval",
  "sketch-conic": "rho parabola hyperbola curve",
  "sketch-spline": "curve interpolate fit freeform handles nurbs",
  "sketch-control-spline": "curve control points bspline nurbs freeform",
  "sketch-bezier": "curve bezier control points freeform",
  "sketch-text": "font letters lettering engrave emboss",
  "sketch-image": "picture photo trace reference insert canvas",
  "sketch-intersection": "section slice plane",
  "sketch-split": "break divide",
  "sketch-linear-pattern": "array repeat copy row",
  "sketch-circular-pattern": "array repeat copy polar radial",
  "sketch-transform": "move translate rotate copy",
  "sketch-normal": "constraint relation perpendicular square",
  "sketch-curvature": "constraint relation g2 continuity smooth",
  "sketch-pierce": "constraint relation path through plane",
  measure: "distance length angle radius area",
  "section-view": "cross-section cut view slice",
  "render-mode": "raytrace ray tracing raytraced photo photoreal photorealistic picture image turntable video film 360 studio lighting visualize",
  comment: "note annotate review",
  "toggle-planes": "hide show default planes origin",
  "appearance-view-mode": "shaded wireframe hidden line edges render",
  "appearance-projection": "orthographic parallel perspective camera",
  "appearance-hide": "invisible",
  "appearance-isolate": "only solo",
  history: "versions branches compare restore",
  import: "open upload step stp iges stl file",
  export: "save download step stp stl iges 3mf file",
  delete: "remove erase",
  undo: "back", redo: "again forward",
};
/** What a feature's result choices are also called, for "cut", "boss", "pocket" in the tool search. */
export const RESULT_WORDS: { [value: string]: string } = { add: "boss pad join", remove: "cut pocket subtract", intersect: "common keep shared", subtract: "cut difference", union: "join merge add" };

// ---------------------------------------------------------------- where a command is in the menus
/**
 * The menu path of each command, as the menu bar lays them out ("Insert ▸ Create"): the tool search shows it after
 * the name, as Junction's Cmd/Ctrl+K does, so a person learns where the command lives.  The menu bar may set the
 * exact path of a command with `setMenuPath`; otherwise it is found from where the command belongs.
 */
const MENU_PATHS = new Map<string, string>();
export function setMenuPath(id: string, path: string): void { MENU_PATHS.set(id, path); }
/** The names of the feature sections as the Insert menu has them. */
const INSERT_PARTS: { [section: string]: string } = { sketch: "Sketch", solid: "Create", modify: "Modify", combine: "Combine", direct: "Direct editing", pattern: "Pattern", surface: "Surface", reference: "Reference geometry", board: "Circuit board", frame: "Frames", sheetmetal: "Sheet metal", library: "Custom features" };
/** The sketch tools' parts, by their order (as the sketch toolbar has them). */
const SKETCH_PART = (order: number): string => (order < 100 ? "Draw" : order < 200 ? "Modify" : order < 300 ? "Constrain" : "Dimension");
export const MENU_SEP = " \u25B8 ";
/**
 * Where a command is: `kind` "feature" with its toolbar section, or "tool" with its group (and order, section);
 * "view" for the view commands.
 */
export function menuPath(id: string, o: { kind: "feature" | "tool" | "view"; section?: string; group?: string; order?: number; menu?: string }): string {
  const set = MENU_PATHS.get(id) || MENU_PATHS.get(id.replace(/:[a-z-]+$/, ""));
  if (set) return set;
  const join = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(MENU_SEP);
  if (o.kind === "view") return id === "view:shortcuts" ? "Help" : "View";
  if (o.kind === "feature") return join("Insert", INSERT_PARTS[o.section || "solid"] || "Create");
  switch (o.group) {
    case "edit": return "Edit";
    case "sketch": return join("Sketch", SKETCH_PART(o.order ?? 0));
    case "feature": return join("Insert", INSERT_PARTS[o.section || "solid"] || "Create");
    case "inspect": return "Inspect";
    case "view": return "View";
    case "file": return "File";
    default: return "Tools";
  }
}

/**
 * How well `q` finds an entry: lower is better; -1 is no match.  Its name counts most (the start of the name,
 * then the start of a word of it), then the other words it is known by ("cut" finds Extrude: remove), then
 * those letters anywhere in the name, then the first letters of its words.
 */
export function matchScore(title: string, q: string, keywords = "", meaning = ""): number {
  const t = title.toLowerCase(), s = q.trim().toLowerCase();
  if (!s) return 0;
  if (t.startsWith(s) || meaning.toLowerCase().split(/\s+/).includes(s)) return 0;
  // a whole other word for a tool is as good as its name: "boss" finds Extrude before Screw boss, "bevel" Chamfer
  // before Bevel gear (equal scores keep the registry's order, the everyday tools first)
  const known = keywords.toLowerCase().split(/\s+/).filter(Boolean);
  if (known.includes(s)) return 0;
  const word = t.split(/[\s:-]+/).findIndex((w) => w.startsWith(s));
  if (word >= 0) return 1 + word;
  if (s.length >= 2 && known.some((w) => w.startsWith(s))) return 7;
  const at = t.indexOf(s);
  if (at >= 0) return 10 + at;
  // the first letters of its words: "cr" finds Centre rectangle
  return s.length >= 2 && t.split(/[\s:-]+/).map((w) => w[0] || "").join("").startsWith(s) ? 50 : -1;
}
/**
 * The entries `q` finds, best first; the keyword that found one (when its name did not) comes with it.  Letters
 * found only in the middle of a name ("cut" in Keyboard shortcuts) count when nothing is found any better way.
 */
export function searchCommands<E extends Searchable>(all: readonly E[], q: string, limit = 12): { entry: E; by: string | null }[] {
  const s = q.trim().toLowerCase();
  let found = all.map((entry, i) => ({ entry, i, score: matchScore(entry.title, q, entry.keywords, entry.meaning) })).filter((x) => x.score >= 0);
  if (s && found.some((x) => x.score < 10)) found = found.filter((x) => x.score < 10);
  // the word that found it, when its name did not
  const named = (title: string) => title.toLowerCase().startsWith(s) || title.toLowerCase().split(/[\s:-]+/).some((w) => w.startsWith(s));
  return found.sort((a, b) => a.score - b.score || a.i - b.i).slice(0, s ? limit : 80)
    .map((x) => ({ entry: x.entry, by: s && x.score < 10 && !named(x.entry.title) ? `${x.entry.meaning || ""} ${x.entry.keywords || ""}`.split(/\s+/).find((w) => w && w.toLowerCase().startsWith(s)) || null : null }));
}
