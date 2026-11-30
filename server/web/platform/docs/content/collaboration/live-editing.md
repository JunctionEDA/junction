---
title: Editing together live
summary: Live cursors, selections, presence and follow mode, in the browser and the desktop app.
section: collab
order: 1
new: true
where: Collaborators pane, File → Follow Next Peer
keywords: [collaboration, realtime, live, cursors, presence, multiplayer, follow, peers, figma, co-editing, conflicts]
---
Open a project that someone else has open and you are editing together. There is no "session" to start and nothing to merge afterwards.

![Two people editing the same board](collab-cursors.webp)

## What you see

- **Cursors.** Everyone's pointer, with their name, in their colour, moving as they move.
- **Selections.** What each person has selected is outlined in their colour.
- **Drags.** While someone drags parts you see a ghost of them moving.
- **Edits** land for everyone as they are made: a wire, a moved footprint, a track, a zone fill.
- **Who is here**, as avatars in the top bar and in the **Collaborators** pane, with the document each person is on.
  The list shows people's editors only. The background connections a page makes to read another sheet, the project file or a library (when you run DRC or open a schematic, for example) never appear in it. You show up there yourself only from another tab or device.

## Follow someone

Click a person's avatar, or **File → Follow Next Peer**, and your view follows theirs: same document, same pan and zoom. Move the view yourself to stop following. Good for a design review on a call.

## Say something at the pointer

Press [[Alt+M]] to type a quick message that appears in a bubble at your cursor for the others; [[Enter]] also posts it to the [project chat](/docs/collaboration/chat) with a link to the spot.

## Who wins when two people edit the same thing

Each item (a symbol, a wire, a track) is synced on its own, so two people working on different parts never get in each other's way. If two people change the same item at the same moment, the last change wins, and both see the result straight away.

> [!note]
> Your own [[Ctrl+Z]] undoes your own last edits.

## Mixed browser and desktop

The desktop app takes part the same way: desktop and browser users see each other's cursors and edits live. If the desktop app loses its connection it keeps your edits and merges them when it is back, see [Web editor and desktop app](/docs/getting-started/web-and-desktop).
