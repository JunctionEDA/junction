---
title: Command search
summary: Press Ctrl+K (Cmd+K on a Mac) anywhere to search. In the editors it runs commands first, then finds the docs.
section: start
order: 5
new: true
where: Ctrl+K / Cmd+K, or Help → Search Commands and Docs
keywords: [command palette, cmd k, ctrl k, search, find action, quick open, actions, hotkeys, palette]
---
Press [[Ctrl+K]] to open the search box, or the **Search** button in the top bar.

![The command search in the board editor](command-palette.webp)

## In the schematic and board editors

The search is a **command palette**. Type part of a command's name and the editor's commands come first: every entry from every menu, with its menu path and hotkey. Press [[Enter]] to run it, the same as picking it from the menu. Commands that cannot run right now (nothing selected, view-only access, desktop only) are shown dimmed with the reason.

Below the commands come the **docs pages** that match. Picking one opens it in a new tab, so your design stays where it is.

> [!tip]
> You do not need the exact name. "thermal" finds **Inspect → Thermal Map...**, "drc" finds **Design Rules Checker**, "length" finds the tuning tools.

## Everywhere else

On the projects page and in these docs, [[Ctrl+K]] searches the docs. On a docs page you can also press [[/]].

![Searching the docs](docs-search.webp)

## Keys

| Key | Does |
|---|---|
| [[Ctrl+K]] | Open or close the search |
| [[↑]] [[↓]] | Move through the results |
| [[Enter]] | Run the command or open the page |
| [[Esc]] | Close |

In a Mechanical CAD part studio or assembly, [[Ctrl+K]] opens that editor's own tool search.
