---
title: Comments and design review
summary: Pin comment threads to parts and nets, comment on a project as a whole, resolve threads, and compare any two versions of a design.
section: collab
order: 3
new: true
where: Right-click → Add Comment, File → Compare Board with History...
keywords: [comments, review, design review, threads, resolve, compare, diff, overlay, swipe, changes, pin comment, project comment, note, tasks]
---
## Comments on the design

Right-click a part and pick **Add Comment on R1...**, or right-click a track or wire for **Add Comment on Net VCC...**. The thread is pinned to that part or net and follows it when it moves. Everyone with commenter rights can reply.

![The Comments pane](collab-comments.webp)

- The **Comments** pane lists every thread in the project; click one to jump to it.
- **Resolve** a thread when it is dealt with; reopen it if it comes back.
- A pin turns grey when the part it was on has been deleted.
- Authors can edit their comments; authors and the owner can delete them.

## Comments on the whole project

Not everything is about one part. At the top of the **Comments** pane, under **Project**, press **+ Add** and write what concerns the project as a whole: a decision, an open question, who orders the parts.

- It is pinned to nothing, so opening it does not move your view.
- The same list shows in the schematic, the board and every part studio of the project, and stays when a document is deleted.
- Replies, **Resolve** and tasks work as in any other thread.

An assistant connected over [MCP](/docs/ai/mcp) does this with `add_comment` and only the project's name. With a document but no part, net or place, its comment is about that document as a whole. `list_comments` without a document gives every open thread of the project.

## Compare two versions

**File → Compare Schematic with History...** or **File → Compare Board with History...** opens the Compare window. Each side can be:

![File → Compare Board with History](collab-compare.webp)

- the live design,
- any version or checkpoint from [history](/docs/collaboration/history),
- a commit from the linked [GitHub repository](/docs/collaboration/github-sync),
- a file from your computer.

View the two as an **overlay** (changes coloured), **side by side** or with a **swipe**. The change tree lists every added, removed and changed item with its properties before and after. From a change you can **Comment on Change...**, **Copy Summary** for a pull request, or **Save Image**.

> [!tip]
> Desktop users get the same pinned comments in their editors (those on the whole project or a whole document are in the browser), and **File → Compare Versions...** opens the Compare window in the browser.
