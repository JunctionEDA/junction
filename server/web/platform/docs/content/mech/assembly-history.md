---
title: Assembly versions, Compare and thumbnails
summary: An assembly has a picture on the project page, an earlier version can be shown on screen, and Compare lists what was added, changed and removed between two versions.
section: mech
order: 15
new: true
where: In an assembly, History in the toolbar
keywords: [assembly, history, version, earlier version, restore, compare, added, removed, modified, moved, thumbnail, preview, branch, board]
---
## Thumbnails

An assembly now has a picture on the project page, the project's card and its tab: the instances where the mates put them, in an isometric view. It is sent shortly after the assembly settles, by someone who may edit. It is not sent while parts are still being built, or while a drag, an exploded view or an animation has the parts somewhere else.

## Look at an earlier version

**History** opens the project's versions and branches beside the assembly. Click a version or an earlier point to see the assembly as it was.

- The instances are drawn where the document had them then. Nothing is solved again.
- Part studios, sub-assemblies and **boards are drawn as they were** at that version, not as they are now.
- A banner reads "Viewing … · read-only · the lists show this version". **Back to current** takes the earlier version away.
- The **instance list** and the **mate list** show the earlier version's instances and mates. A strip at the top of the instance list names the version and says it is read-only.
- Click an instance in the list to pick it out: it is drawn in the selection colour and the others fade. The properties at the bottom show what it was.
- The editing tools are off while an earlier version is shown.

A part that came from a model file is not drawn in an earlier version; Junction says so. A Derived feature inside a part reads its source as it is now, unless the feature pins it.

From the same drawer you can **Save version…**, **Restore** a version (the state before is kept in History), start a branch, and **Compare with current**.

## Compare

Compare shows two versions of an assembly side by side in one viewport.

- On the left, the changes item by item, grouped as **Added**, **Removed** and **Modified**:
  - **Instances**: added, removed, moved (how far and turned by how much), fixed, suppressed, hidden, renamed, or with another source or configuration.
  - **Mates**: added, removed, or changed, with their values before and after.
  - **Structure**: relations, groups, patterns, folders, mate connectors, named positions, exploded views and the like.
- In the viewport, added, removed and changed instances each have their own colour. The slider goes from the older version to the newer.
- The checkboxes show or hide each group.

The assistant gets the same list as text when asked what changed since a version.

## Limits

- **Compare draws both sides with the parts and boards as they are now.** It shows what changed in the assembly, not in its parts. The window says "Parts and boards are drawn as they are now."
- The earlier version on screen is selected from the lists only, not by clicking in the viewport. It cannot be measured or edited.
