---
title: Editing together live
summary: Live cursors, selections, presence and follow mode, in the browser and the desktop app.
section: collab
order: 1
new: true
where: Collaborators pane, File → Follow Next Peer
keywords: [collaboration, realtime, live, cursors, presence, multiplayer, follow, peers, figma, co-editing, conflicts, saved, saving, offline, unsent, away, activity, typing]
---
Open a project that someone else has open and you are editing together. There is no "session" to start and nothing to merge afterwards.

![Two people editing the same board](collab-cursors.webp)

## What you see

- **Cursors.** Everyone's pointer, with their name, in their colour, moving as they move.
- **Selections.** What each person has selected is outlined in their colour.
- **Drags.** While someone drags parts you see a ghost of them moving.
- **Edits** land for everyone as they are made: a wire, a moved footprint, a track, a zone fill.
- **Who is here**, as avatars in the top bar and in the **Collaborators** pane, with the document each person is on.
- **What each person is doing**, beside their name on their pointer and in the Collaborators pane: *Routing*, *Drawing wires*, *Moving*, and so on. Someone whose tab is in the background shows as *away*, with a faded pointer. An assistant connected through MCP shows what it is doing the same way (*Running checks*, *Editing*), so you can see when it is working on your design.
  The list shows people, not windows. Someone with the same project open in several tabs, or in the browser and the desktop app at once, is one entry, active while any of their tabs is in front, and only the pointer of the tab they are using is drawn. A tab left in the background stops drawing a pointer after two minutes and drops out of the list after half an hour.
  You never see yourself: your own other tabs and apps draw no pointer or selection and are not listed. An assistant working for you through MCP is the exception, since it is not your own hand; it shows under your name with the assistant's beside it.
  The background connections a page makes to read another sheet, the project file or a library (when you run DRC or open a schematic, for example) never appear either.

![The Collaborators pane](collab-peers.webp)

## Follow someone

Click a person's avatar, or **File → Follow Next Peer**, and your view follows theirs: same document, same pan and zoom. Move the view yourself to stop following. Good for a design review on a call.

![File → Follow Next Peer](collab-follow-menu.webp)

## Say something at the pointer

Press [[Alt+M]] to type a quick message that appears in a bubble at your cursor for the others; [[Enter]] also posts it to the [project chat](/docs/collaboration/chat) with a link to the spot.

## Is my work saved?

Every edit is saved on the server as you make it; there is no Save button to remember. The status bar says where your edits are:

| Status bar | What it means |
|---|---|
| **Saved** | Everything you did is on the server. Hover it to see when the last edit was saved. |
| **Saving…** | Your edits are on their way. You only see this on a slow connection. |
| **3 edits not sent** | You are offline. Keep working: the edits are kept on this device and sent as soon as the connection is back. |

The title bar shows `*` before the file name while an edit is still on its way, as KiCad does for unsaved changes.

## Working through a bad connection

When the connection drops, the editor keeps every edit and reconnects by itself. Once it is back it fetches only what changed while you were away and sends your edits on top, so a short drop costs a moment, not a reload of the whole board.

Your unsent edits are kept in the browser, not only in the page. If you close the tab or the browser before the connection comes back, open the document again on the same device and Junction offers them to you:

- **Send them now** adds them on top of the document as it is now, as your edits.
- **Discard them** removes them from this device.
- **Ask me later** keeps them and asks again the next time you open the document.

An edit that did reach the server before the tab closed is never applied twice.

## Who wins when two people edit the same thing

Each item (a symbol, a wire, a track) is synced on its own, so two people working on different parts never get in each other's way. If two people change the same item at the same moment, the last change wins, and both see the result straight away.

While you type in a field of the **Properties** pane, the others see *"<your name> is editing"* on that field when they select the same part, so you do not type over each other. If someone changes the field while you are typing anyway, what you typed is kept and the field tells you it changed. [[Enter]] keeps yours, [[Esc]] takes theirs.

> [!note]
> Your own [[Ctrl+Z]] undoes your own last edits.

## Mixed browser and desktop

The desktop app takes part the same way: desktop and browser users see each other's cursors and edits live. If the desktop app loses its connection it keeps your edits and merges them when it is back, see [Web editor and desktop app](/docs/getting-started/web-and-desktop).

Someone who uses ordinary KiCad 10 can join too, through the Junction plugin: see [Join from stock KiCad](/docs/collaboration/stock-kicad).
