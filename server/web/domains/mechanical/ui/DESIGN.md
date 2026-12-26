# Mechanical CAD: interface design

The look, layout and interaction of the part studio and the assembly (2026-12-26 redesign). Read this before
changing anything under `ui/`, `assembly/ui/` or the viewport chrome. The research behind it is in
`/mnt/project-files/cad-ui-redesign/research/` (01 critiques of CAD tools, 02 interfaces people love,
03 HCI findings); rule numbers like (R12) refer to the checklist in 03.

## 1. The idea

Mechanical CAD is a Junction editor, so it looks and behaves like Junction's board editor, which is KiCad's
frame recoloured (server/web/../ui-style reference: `/mnt/project-files/ui-style/junction-ui-style.md`).
A person who knows the board editor already knows where everything is in a part studio:

```
┌ menu bar ─ Junction 2.x │ File Edit View Insert Inspect Tools Preferences Help │ project │ Search Share Chat AI ┐
├ top toolbar: save/undo/redo │ zoom fit, views │ display modes │ measure, section, mass │ search tools … ┤
│left │ ┌ Features ─────── × ┐                                        ┌ Properties ───────── × ┐ │right│
│opts │ │ tree                │          viewport (KiCad 3D viewer     │ the open feature, or    │ │tools│
│bar  │ ├ Parts ─────────── × ┤          background), view cube         │ what is selected        │ │bar  │
│     │ │ bodies              │                                        ├ Appearance │ Variables │ │     │
│     │ └─────────────────────┘                                        └─────────────────────────┘ │     │
├ message panel: KiCad's two-line columns about the selection (Type, Feature, Area, Length, Volume …) ┤
├ status bar (mono cells): message │ live · edits │ selection │ X Y Z │ units │ tool │
└ document tabs ┘
```

- **Menu bar**: CAD menus in the same bar and with the same panel/row look as the board editor's MenuBar
  (icon column, label, hotkey right). Every command is in a menu, so Cmd/Ctrl+K finds all of them.
- **Top toolbar** (horizontal, like KiCad's main toolbar): file and history, view and display, inspect.
- **Right toolbar** (vertical, like KiCad's drawing tools): the modelling tools. Sketch at the top, then
  Create, Modify, Combine, Pattern, Reference, then the specialist families as one flyout button each
  (KiCad's group button with the small corner triangle, press-and-hold or the triangle opens the palette).
  In a sketch the right bar becomes the sketch tools (draw, modify, constrain, dimension), as KiCad's
  footprint editor shows its drawing tools.
- **Left toolbar** (vertical, like KiCad's options bar): display toggles: planes, sketches, board,
  edges/shaded/wireframe/hidden lines, section, perspective/orthographic, units, selection filter.
- **Docked panes** in wxAUI style: caption with the paper-to-bench gradient, title, count, × to close;
  sashes to resize; sizes remembered; a pane closed from its × comes back from View > Panels. Panes that share
  a spot are tabs of one group (as the board editor's right dock layout A).
- **Properties pane**: a feature being created or edited is edited here, docked, not floating over the model
  (R21, critique 5). When nothing is being edited, it shows what is selected, like KiCad's Properties pane.
- **Message panel** and **status bar**: as KiCad's, same classes and order as the board editor.
- **Viewport**: KiCad 3D viewer's default background gradient (pcb/viewer3d/colors.ts BACKGROUND_TOP/BOTTOM),
  the same as the board's 3D viewer, so the board looks the same in both. The view cube stays (R3) but is drawn
  flat with theme tokens and KiCad's axis colours, no Onshape look.

## 2. Visual rules

Everything in the Junction reference applies. In particular:
- Tokens only (theme.css); no colour literals except canvas drawing. `--glyph-face` and `ui/Glyph.tsx`'s
  look are retired: every icon is a `CadIcon` (ui/CadIcon.tsx, icons drawn in KiCad's icon language in
  ui/icons/, keyed by command id). Glyph stays only as the fallback for an id with no drawing.
- Toolbar buttons are KiCad's: 30px square, 24px icon, no radius, hover/checked = 1px accent rectangle over a
  tint (`--tb-hover`, `--tb-on-hover`, `--tb-press`), disabled = greyed. Use the board editor's classes
  (shared/components/Toolbar.tsx KB, ksep, kgroup, karrow, kpalette) or copy them exactly.
- Captions, menus, rows, keys (`.kbd`), dialogs (`.kd-*`), drop-downs (`<k-select>`) are the shared ones.
- Plex Sans for words, Plex Mono for values, coordinates, counts, keys. 12px in panes, 13px controls, 11px status.
- One ink primary per view: Accept in the Properties pane, Finish sketch in a sketch.
- Red only for errors and destructive; `--wire`/`--warn`/`--err` for added/changed/removed and ok/warn/error.
- Never state by colour alone: an error row has the error icon and text, not only red (R20).

## 3. Interaction rules (from the research)

1. **Stable layout** (R8, critique 3): tool positions never move by themselves. No adaptive reordering. A bar
   too narrow overflows its tail into KiCad's overflow chevron, always the same tools first.
2. **Every command three ways**: menu, toolbar or flyout, and Cmd/Ctrl+K. The hotkey is shown in menus, tooltips
   and the palette (R10). Holding Alt (Option) for 0.5 s overlays every visible button with its key (R11,
   ExposeHK). After a mouse run of a command that has a key, the status bar says "Tip: E extrudes" once per
   session per command (R10).
3. **Feature panel** (critique 5, R16, R21, R22): docked; live preview while editing; Enter accepts, Esc cancels;
   Accept (primary) at the right of the pane's foot, Cancel at its left edge, far apart (02 §Onshape);
   fields in KiCad's two-column label/value grid; number fields take units and expressions and can be scrubbed
   by dragging their label (Shift fine, Ctrl coarse); hidden non-default options are badged; the field waiting for
   a pick is outlined and says what to click; tab order is top to bottom.
4. **Errors say what to do** (critique 1-2, R17): a failed feature's row shows the error icon; its Properties
   and the message panel say the cause in plain words, highlight the lost reference where it was, and offer
   buttons (Re-pick, Edit, Suppress, Roll back here). Kernel text sits behind "Details".
5. **Selection** (R15, R27): hover highlights before click; the message panel and status bar name what is
   selected (breadcrumb Part > Face, with area/length); Select Other cycles what is under the pointer.
6. **Camera** (R1-R6): orbit about the point under the pointer, zoom to the pointer; camera back/forward
   (Alt+← / Alt+→) separate from model undo; F fits, Home goes home.
7. **Modes visible where you look** (R28, F): in a sketch the viewport has a 2px accent frame and a tool chip
   at the pointer; Esc steps out one level.
8. **Latency** (R37): hover and selection never wait on the kernel; a rebuild over 1 s shows progress in the
   status bar; over 10 s can be cancelled.
9. **Collaboration** (R33-R35): people in the menu bar (as the board editor), their cursors in the model and
   their row marks in the tree, Follow from a person's avatar, "since you were away" in History.

## 4. Board, schematic and enclosure as one product

- The PCB's tab group holds the mechanical documents that use that board: `rp2040-devboard: Schematic Board BOM
  3D Outputs Enclosure`, so moving between them is one click in one place.
- Cross-probe like KiCad's schematic and board: selecting a footprint in the board selects its part in the
  part studio's board, and the other way round; "Show in board" / "Show in part studio" in both context menus.
- The board in a part studio says whether it follows the board editor and when it last changed; when the
  board changed and the enclosure has not rebuilt, the tab of the part studio gets the attention mark.
- From the board editor: View > Mechanical > Open enclosure / New enclosure from board.

## 5. Who owns what

This redesign owns `mechanical/ui/**`, `assembly/ui/**`, `assembly/viewport/**` chrome, `mechanical/viewport/**`
chrome (cube, background, overlays, highlight colours), `platform/doctabs/**`, `platform/projecthome/**`, and
the CAD hooks in `shared/components/MenuBar.tsx`. Features, geometry, kernel, solver, MCP and the board link's
geometry belong to the audit/features thread; new features get their panel from their parameter schema.
