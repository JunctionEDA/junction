# Documentation (/docs)

The user documentation at junctioneda.com/docs, the Ctrl/Cmd+K search, and the What's new note.

**Every new feature gets a docs page and a changelog entry in the same commit.**

## Add a page

Make `content/<folder>/<slug>.md`. The address is `/docs/<folder>/<slug>`.

```markdown
---
title: Thermal map
summary: One sentence. It shows under the title, on cards and in search.
section: analysis          # start | basics | collab | design | analysis | fab | ai | mech | reference (content/sections.json)
order: 3                   # place within the section
new: true                  # a Junction feature KiCad lacks: listed on "What's new over KiCad"
track: all                 # all (default) | basics (KiCad basics: folded away for KiCad users) | kicad (for KiCad users)
where: Inspect → Thermal Map...   # where it is in the app; the command search uses it to find the command
keywords: [thermal, heat, temperature]
---
Markdown: ## and ### headings, lists, tables, `code`, fenced code, **bold**, *italic*, [links](/docs/basics/drc).
Keys: [[Ctrl+K]] (shown as ⌘K on a Mac). Pictures: ![caption](file.webp), files in content/img.
Call-outs: "> [!tip]", "> [!note]", "> [!warn]", "> [!new]", "> [!kicad]".
Blocks: a line "::whats-new", "::learning-path", "::path-choice", "::sections", "::changelog", "::section-pages <id>".
```

Folders in use: getting-started, basics, collaboration, design, analysis, fab, ai, mech, reference.

## Pictures

Every page shows how to do what it describes: at least one picture per section that has steps, taken from the real app.
Add a recipe for each picture to `scripts/docs-shots/recipes.mjs` (open a menu, run a command, zoom onto parts, clip
to the dialog, the menu or the canvas), run `node scripts/docs-shots/run.mjs` (`ONLY=name` for one; the test rig
server running) and put `![What it shows](name.webp)` under the section. The script uploads the Devboard demo with
its fonts, so the sheet looks like it does for a new account. Pictures are taken at 2x and shown at their real size.

## Add a changelog entry

`content/changelog.json`, newest first. Add your item to today's entry (make it if it is not there):

```json
{ "id": "2026-11-30", "date": "2026-11-30", "items": [
  { "title": "Thermal map", "summary": "One sentence.", "doc": "analysis/thermal-map" } ] }
```

The What's new note in the app shows each item once to each person (it remembers items by `id|title`, so do not
rename an item after it shipped). A person's first visit shows nothing.

## Build and check

`npm run build:docs` (part of `npm run build`): `scripts/build-docs.mjs` checks front matter, pictures, links between
pages and the changelog, writes `generated/pages.json` and `src/docs_assets.rs` (pictures compiled into the server),
then bundles `index.ts` to `static/dist/docs.js`. Commit the generated files. Then `cargo build`.

Browser test and screenshots: `scripts/docs-ui.mjs` (header has the command; `SHOTS=dir IMG=1` rewrites the pictures
it takes in content/img).

## Code

| File | Does |
|---|---|
| `index.ts` | The docs site: sidebar, page, table of contents, the two paths, search |
| `markdown.ts` | The Markdown above, escaped |
| `search.ts` | The search index, shared with the editor |
| `load.ts` | `/docs/pages.json` in the app |
| `WhatsNew.tsx` | The What's new note (main.tsx overlays) |
| `../../shared/components/CommandPalette.tsx` | Ctrl/Cmd+K in the app: editor commands (MenuBar's menus) first, then docs |
| `../../../static/docs.html` | The page shell and its CSS (theme tokens only) |
| `../../../src/pages.rs` | `/docs`, `/docs/*`, `/docs/pages.json`, `/docs/img/*`, `/static/dist/docs.js` |
