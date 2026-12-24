---
title: Requirements
summary: Keep the design's requirements in the project, link them to parts, nets and rules, and see which are not met.
section: collab
order: 21
new: true
where: Inspect > Requirements... (schematic and board editor)
keywords: [requirements, traceability, verification, coverage, spec, req]
---

Inspect > Requirements... keeps a list of requirements (REQ-1, REQ-2, ...) with the project. Each one has a title, text, a status and how it is verified.

## Add and link

- **Add...** makes a requirement. The status is Open, Met, Failed or Waived.
- **Link Selection** links the selected requirement to what is selected in the editor: parts, nets, rules, documents or measurements.
- **Import CSV...** reads a file with the columns key, title, text and status. **Export as CSV...** writes the list.

![Inspect → Requirements](collab-requirements.webp)

The dialog counts the requirements in each status, so you can see at a glance what is left.

## Assertions

A requirement can carry a check that is measured on the board, such as a length limit, an impedance or a decoupling distance. It runs on every save and sets the status to Met or Failed for you. See [Design assertions](/docs/collaboration/design-assertions).

## Coverage

The MCP `requirements` tool has a `coverage` action. It lists requirements with no links, links to parts or nets that the design no longer has, and requirements that are not met yet. In [Python](/docs/ai/python): `project.requirements("coverage")`.

> [!note]
> Requirements are kept for online projects only.

## In the desktop app

For a board or schematic opened from Online Projects, the desktop board and schematic editors have **Inspect → Requirements...** with the same list: **Add...**, **Edit...** (double-click a row), **Link Selection** (the parts selected on the board, or the symbols selected on the schematic sheet), **Delete**, **Import CSV...** and **Export as CSV...**. Picking a requirement selects the parts (or, on the schematic, the symbols on the current sheet) it is linked to. It works on the same records as the browser, so edits show up in both.
