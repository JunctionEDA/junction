// api-ui.ts — the React pieces other domains may mount (their own 3D editors), kept apart from api.ts so that a
// bundle that only reads part studios (the board editor) pulls in no React.
//
// The view cube (Onshape's: faces, edges and corners, 90° arrows, roll, the view menu) on any Viewport3D, and the
// tooltip host its buttons use: ui/ViewCubeControl.tsx.  Make the viewport with { viewButtons: false, triad: false }.
export { ViewCubeControl, type ViewCubeOptions, type ViewMenuParts } from "./ui/ViewCubeControl";
export { TipHost } from "./ui/Tip";
// Onshape's keys for turning the view of any Viewport3D (arrows, Shift + arrows, Ctrl/Cmd + ← → roll, Shift + 1 … 7):
// ui/viewkeys.ts.  The assembly takes them as the part studio does.
export { VIEW_KEYS, viewKey, viewShortcut } from "./ui/viewkeys";
// The pieces of the part studio's chrome another editor's toolbar is made of, so both look and behave alike
// (the assembly's ui/Toolbar.tsx, ui/Overlays.tsx): an icon, the tooltip of a tool, how the tool search finds a
// tool, where the marking menu's wedges are, the rules of rebinding keys and the sheet that changes them.
export { Glyph } from "./ui/Glyph";
export { hideTip, tipHandlers, tipText, type TipContent } from "./ui/Tip";
export { matchScore, searchCommands, type Searchable } from "./ui/search";
export type { Entry, Section, Slot } from "./ui/commands";
export { DIRECTIONS, flickWedge, markingPlace, wedgeAt, wedgePlace } from "./ui/marking";
export { bindingsOf, chordOf, chordProblem, cleanOverrides, commandFor, rebind, resetBinding, type Binding, type KeyCommand, type KeyContext, type Overrides } from "./ui/keymap";
export type { KeymapStore } from "./ui/keymap-store";
export { KeymapSheet } from "./ui/KeymapDialog";
export { Sheet } from "./ui/Sheet";
// The file tools' dialog frame and the browser download, for another editor's own Export (the assembly's tools/export.tsx).
export { download, formatBytes, openDialog, type DialogHandle } from "./tools/_dialog";
// The frame both editors share (DESIGN.md §1): KiCad's toolbars with group flyouts and the overflow chevron, the
// wxAUI docks, the message panel, a status bar cell, and a command's icon as markup for the menu bar's menus.
export { Bar, BarButton, BarGroup, BarMenu, BarSep, CELL as STATUS_CELL, KB, MsgPanel, VariantsContext, CHECK as BAR_CHECK, CROSS as BAR_CROSS, SEARCH as BAR_SEARCH, type Dock as BarDock, type MsgItem, type Variants } from "./ui/Bar";
export { CadDock, CAPTION, type DockSlot, type PaneDef, type PaneGroup } from "./ui/Dock";
export { iconMarkup, menuItem } from "./ui/menu-item";
export { CadIcon } from "./ui/CadIcon";
// The overlays both editors share, drawn in the board editor's vocabulary: the menu panel (ui/Menu.tsx), the tool
// search as Junction's Cmd/Ctrl+K, the sheet of keys as a .kd-* dialog (ui/Overlays.tsx), the marking menu's ring
// (ui/MarkingMenu.tsx), the keys over the toolbar while Alt is held and the status bar's key tips (ui/coach*.ts).
export { MenuPanel, tidyRows, type MenuItem, type MenuRow } from "./ui/Menu";
export { KeysSheet, ToolPalette, type KeyGroup, type PaletteAt } from "./ui/Palette";
export { MarkingRing } from "./ui/marking-ring";
export { KeyOverlay, useCoachTip } from "./ui/coach-overlay";
export { addCoachLookup, tipOnce } from "./ui/coach";
export { menuPath, MENU_SEP } from "./ui/search";
export { KdDialog } from "./ui/KdDialog";
