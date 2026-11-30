---
title: Version history and branches
summary: Scrub back through every change, name versions, restore, branch and merge.
section: collab
order: 5
new: true
where: History pane, File → History
keywords: [history, versions, checkpoint, restore, undo, timeline, branch, merge, rollback, snapshot, backup]
---
Every change to a project is kept. Open the **History** pane (or **File → History**).

## The timeline

The timeline shows the document's past. Drag along it to see the design as it was at any moment, or press **Play the history** to watch it being built. The editor turns view-only while you look at the past; pick **Current version** to come back.

![The History pane](collab-history.webp)

## Versions

- **Save version...** keeps the current state for good, under a name ("Sent to fab rev A"). Named versions keep their author and date; you can rename or delete them.
- Junction also keeps versions **automatically** before every restore, merge and GitHub pull, so nothing is ever lost.
- **Restore version** puts an old version back as a new change on top. It does not erase what came after; you can restore forward again.
- **Compare** opens the [Compare window](/docs/collaboration/comments-review) between a version and now.

Any editor can create, restore and compare versions.

## Branches

A **branch** is a copy of the project you can change without touching the main design, for an experiment or a second revision.

1. **New branch** in the History pane, from now or from a version, and give it a name.
2. Work in it as in any project. It has the same members and access as the main project.
3. **Update from main** brings in what changed on the main design since; **Merge into main** brings the branch's changes back. Items changed on both sides are listed first so you can decide.
