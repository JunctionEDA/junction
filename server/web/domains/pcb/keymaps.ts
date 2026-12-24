// keymaps.ts — keymap presets and chained hotkeys (Junction; KiCad binds one key per action).
//
// A chained hotkey is a sequence of plain keys pressed one after another, Altium's way: P then T places a track,
// T then D runs the design rules checker.  Each action can carry any number of chains (MenuActionMeta.chain,
// "P,T|P,R"), kept with the user's hotkeys (menuspec.ts UserHotkeys' third entry) and edited in Preferences >
// Hotkeys.  A preset is a whole keymap laid over KiCad's defaults: its single-key changes and its chains.
//
// The matcher is pure (chainStep): the editor (editor/hotkeys.ts) feeds it keys while no tool is busy and shows
// the continuations in a small popup, like Altium's menu letters.
import type { EditorKind } from "./menuspec";

export type KeymapId = "kicad" | "altium";
export interface KeymapPreset {
  id: KeymapId; label: string; summary: string;
  /** table name → [hotkey, alternate]: the single keys the preset moves ("" takes a key off) */
  keys: Record<string, [string, string]>;
  /** table name → its chains */
  chains: Record<string, string[]>;
}

const ALTIUM_PCB: Record<string, string[]> = {
  "PCB_ACTIONS::routeSingleTrack": ["P,T"],
  "PCB_ACTIONS::routeDiffPair": ["P,I"],
  "PCB_ACTIONS::drawVia": ["P,V"],
  "PCB_ACTIONS::placeFootprint": ["P,C"],
  "PCB_ACTIONS::placeText": ["P,S"],
  "PCB_ACTIONS::drawLine": ["P,L"],
  "PCB_ACTIONS::drawArc": ["P,A"],
  "PCB_ACTIONS::drawZone": ["P,G"],
  "PCB_ACTIONS::drawPolygon": ["P,R"],
  "PCB_ACTIONS::drawRectangle": ["P,B"],
  "PCB_ACTIONS::drawCircle": ["P,U"],
  "PCB_ACTIONS::placePad": ["P,P"],
  "PCB_ACTIONS::drawRuleArea": ["P,K"],
  "PCB_ACTIONS::drawAlignedDimension": ["P,D,L"],
  "PCB_ACTIONS::drawCenterDimension": ["P,D,C"],
  "PCB_ACTIONS::runDRC": ["T,D"],
  "PCB_ACTIONS::zoneFillAll": ["T,G,A"],
  "PCB_ACTIONS::boardSetup": ["D,R", "D,K"],
  "PCB_ACTIONS::flipBoard": ["V,B"],
  "PCB_ACTIONS::move": ["E,M"],
};
const ALTIUM_SCH: Record<string, string[]> = {
  "SCH_ACTIONS::drawWire": ["P,W"],
  "SCH_ACTIONS::drawBus": ["P,B"],
  "SCH_ACTIONS::placeLabel": ["P,N"],
  "SCH_ACTIONS::placePower": ["P,O"],
  "SCH_ACTIONS::placeSymbol": ["P,P"],
  "SCH_ACTIONS::placeJunction": ["P,J"],
  "SCH_ACTIONS::placeSchematicText": ["P,T"],
  "SCH_ACTIONS::drawSheet": ["P,S"],
  "SCH_ACTIONS::placeGlobalLabel": ["P,R"],
  "SCH_ACTIONS::placeHierLabel": ["P,A"],
  "SCH_ACTIONS::placeNoConnect": ["P,V,N"],
  "SCH_ACTIONS::drawLines": ["P,D,L"],
  "SCH_ACTIONS::drawRectangle": ["P,D,R"],
  "SCH_ACTIONS::drawCircle": ["P,D,E"],
  "SCH_ACTIONS::drawArc": ["P,D,A"],
  "SCH_ACTIONS::drawPolygon": ["P,D,Y"],
  "SCH_ACTIONS::placeImage": ["P,D,G"],
  "SCH_ACTIONS::annotate": ["T,A,A"],
  "SCH_ACTIONS::runERC": ["C,C"],
  "SCH_ACTIONS::generateBOM": ["R,I"],
  "SCH_ACTIONS::move": ["E,M"],
  "SCH_ACTIONS::drag": ["E,G"],
};
const ALTIUM_COMMON: Record<string, string[]> = {
  "ACTIONS::zoomFitScreen": ["V,F"],
  "ACTIONS::zoomFitObjects": ["V,D"],
  "ACTIONS::doDelete": ["E,D"],
  "ACTIONS::copy": ["E,C"],
  "ACTIONS::cut": ["E,T"],
  "ACTIONS::paste": ["E,P"],
  "ACTIONS::selectAll": ["S,A"],
  "ACTIONS::find": ["J,C"],
  "ACTIONS::measureTool": ["R,M"],
  "ACTIONS::gridProperties": ["G,G"],
  "ACTIONS::updatePcbFromSchematic": ["D,U"],
  "ACTIONS::show3DViewer": ["V,3"],
  "ACTIONS::resetLocalCoords": ["E,O,S"],
};

export const PRESETS: KeymapPreset[] = [
  { id: "kicad", label: "KiCad", summary: "KiCad's own hotkeys, no chains.", keys: {}, chains: {} },
  {
    id: "altium", label: "Altium Designer",
    summary: "Altium's menu-letter chains (P,T place track, T,D run DRC, V,F fit, E,M move) plus Space to rotate, Q for units, Ctrl+M to measure, L for layers and Shift+S for single-layer view.",
    keys: {
      "PCB_ACTIONS::rotateCcw": ["Space", "R"],
      "SCH_ACTIONS::rotateCCW": ["Space", "R"],
      "ACTIONS::toggleUnits": ["Q", "Ctrl+U"],
      "ACTIONS::measureTool": ["Ctrl+M", "Ctrl+Shift+M"],
      "PCB_ACTIONS::layerNext": ["+", "*"],
      "ACTIONS::highContrastMode": ["Shift+S", ""],
      "PCB_ACTIONS::showLayersManager": ["L", ""],
      // the keys above take these off their KiCad actions (each keeps its menu entry, and the chains reach the rest)
      "ACTIONS::resetLocalCoords": ["", ""],
      "PCB_ACTIONS::moveIndividually": ["", ""],
      "PCB_ACTIONS::toggleLock": ["", ""],
      "PCB_ACTIONS::magneticSnapToggle": ["", ""],
      "SCH_ACTIONS::placeNoConnect": ["", ""],
    },
    chains: { ...ALTIUM_COMMON, ...ALTIUM_PCB, ...ALTIUM_SCH },
  },
];
export function presetById(id: string): KeymapPreset | null { return PRESETS.find((p) => p.id === id) || null; }

/** One key of a chain in its stored spelling: a letter in upper case, a digit or punctuation as it is. */
export function chainKey(k: string): string { const t = k.trim(); return t.length === 1 ? t.toUpperCase() : t; }
/** "p, t" → "P,T"; null when a part is empty or has a modifier (chains are plain keys). */
export function normChain(seq: string): string | null {
  const parts = seq.split(",").map(chainKey);
  if (!parts.length || parts.some((p) => !p || /^(Ctrl|Shift|Alt|Meta|Cmd)\+/i.test(p))) return null;
  return parts.join(",");
}
/** The stored chains of an action ("P,T|P,R") as a list, and back. */
export const splitChains = (s: string | undefined): string[] => (s ? s.split("|").map((x) => x.trim()).filter(Boolean) : []);
export const joinChains = (l: string[]): string => l.join("|");

/** What a key does to a pending chain. */
export type ChainStep =
  | { kind: "none" }                                          // not part of any chain: the key goes on as usual
  | { kind: "pending"; seq: string[]; next: { key: string; ids: string[]; more: boolean }[] }
  | { kind: "run"; id: string; seq: string[] }
  | { kind: "cancel" };                                       // a chain was pending and the key ends nothing

/**
 * The chain matcher: `pending` holds the keys pressed so far, `key` the plain key just pressed (normalised like
 * chainKey).  A full match runs the first action bound to it; a prefix keeps waiting with its continuations.
 * When a sequence is both an action and a prefix of a longer one the longer one wins only if it is typed:
 * the action runs at once (Altium's menus do the same: a letter that opens a submenu has no action of its own).
 */
export function chainStep(bindings: [string, string][], pending: string[], key: string): ChainStep {
  const seq = [...pending, chainKey(key)], s = seq.join(",");
  const exact = bindings.filter(([b]) => b === s);
  if (exact.length) return { kind: "run", id: exact[0][1], seq };
  const pre = bindings.filter(([b]) => b.startsWith(s + ","));
  if (!pre.length) return pending.length ? { kind: "cancel" } : { kind: "none" };
  const next = new Map<string, { key: string; ids: string[]; more: boolean }>();
  for (const [b, id] of pre) {
    const rest = b.slice(s.length + 1).split(","), k = rest[0];
    const e = next.get(k) || { key: k, ids: [], more: false }; next.set(k, e);
    if (rest.length === 1) { if (!e.ids.includes(id)) e.ids.push(id); } else e.more = true;
  }
  return { kind: "pending", seq, next: Array.from(next.values()).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) };
}

/** The preset's hotkeys for the editor's whole table as UserHotkeys entries, over the defaults. */
export function presetHotkeys(p: KeymapPreset, actions: [string, { defKey?: string | null; defAlt?: string }][]): Record<string, [string, string, string]> {
  const out: Record<string, [string, string, string]> = {};
  for (const [name, a] of actions) {
    const k = p.keys[name], c = p.chains[name];
    if (!k && !c) continue;
    out[name] = [k ? k[0] : a.defKey || "", k ? k[1] : a.defAlt || "", c ? joinChains(c) : ""];
  }
  return out;
}

/** Every chain of a preset in one editor, for the docs, Help > List Hotkeys and the MCP guide. */
export function presetChainList(p: KeymapPreset, editor: EditorKind): { chain: string; action: string }[] {
  const cls = editor === "sch" ? "SCH_ACTIONS::" : "PCB_ACTIONS::";
  const out: { chain: string; action: string }[] = [];
  for (const [name, l] of Object.entries(p.chains)) if (name.startsWith(cls) || name.startsWith("ACTIONS::")) for (const c of l) out.push({ chain: c, action: name });
  return out.sort((a, b) => (a.chain < b.chain ? -1 : 1));
}

const KEYMAP_STORE = "kui.keymap";
/** The preset last chosen in Preferences > Hotkeys ("kicad" when none). */
export function currentKeymap(): KeymapId {
  try { const v = typeof localStorage !== "undefined" ? localStorage.getItem(KEYMAP_STORE) : null; return v === "altium" ? "altium" : "kicad"; } catch (e) { return "kicad"; }
}
export function saveKeymapChoice(id: KeymapId): void {
  try { if (typeof localStorage !== "undefined") { if (id === "kicad") localStorage.removeItem(KEYMAP_STORE); else localStorage.setItem(KEYMAP_STORE, id); } } catch (e) { /* no storage */ }
}
