---
title: Plugins
summary: Run KiCad's own Python plugins in the browser, and install plugins from the catalog and your own repositories.
section: ai
order: 4
new: true
where: Junction menu → Plugins, Tools → External Plugins
keywords: [plugins, pcm, plugin and content manager, python plugins, action plugins, kikit, interactive html bom, repository, extensions]
---
KiCad's plugins run in the web editor: real Python (CPython compiled to WebAssembly) with KiCad's `pcbnew` API, in a sandbox.

## Install

Open the **Plugin Manager** from the Junction menu. The **Catalog** has KiCad's official plugins and community ones in one list, with search and filters. Install one and its buttons and menu entries appear under **Tools → External Plugins**.

**Manage Repositories** adds other KiCad PCM repositories by their `repository.json` address.

If KiCad's repository is down, the catalog still lists KiCad's plugins: it shows the last list Junction read, with a note saying when that was. **Check again** asks for a fresh copy.

## How they run

- A plugin sees the live board. What it changes comes back as ordinary edits, one undo step, visible to everyone in the project.
- Files a plugin writes (a BOM, a panel, a 3D export) are offered to you as downloads or added to the project.
- Plugins cannot reach your computer or private networks, and must ask before reaching the internet.

![Tools → External Plugins](ai-plugins-menu.webp)

Each catalog card says whether the plugin has been checked to run in the browser.
