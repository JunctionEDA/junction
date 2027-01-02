---
title: The MCP connector
summary: Connect Claude, ChatGPT, Gemini, Cursor, Copilot or any MCP client to Junction, and what each tool does.
section: ai
order: 2
new: true
where: junctioneda.com/connect
keywords: [mcp, model context protocol, connector, claude code, claude desktop, codex, chatgpt, gemini cli, cursor, vscode, copilot, oauth, api key, access key, tools]
---
Junction's MCP server is at `https://junctioneda.com/mcp`. The [Connect page](https://junctioneda.com/connect) has the exact steps for each app and lists the apps you have connected.

## Connect

| App | How |
|---|---|
| Claude (web or desktop) | **Settings → Connectors → Add custom connector**, name it Junction, paste the address, **Connect** and sign in |
| Claude Code | `claude mcp add --transport http junction https://junctioneda.com/mcp` |
| ChatGPT | **Settings → Apps and connectors**, turn on **Developer mode**, **Create**, paste the address |
| Codex CLI | `codex mcp add junction --url https://junctioneda.com/mcp` |
| Gemini CLI | `gemini mcp add --transport http junction https://junctioneda.com/mcp` |
| Cursor | Add `{ "mcpServers": { "junction": { "url": "https://junctioneda.com/mcp" } } }` to its MCP settings |
| VS Code (Copilot) | Add `{ "servers": { "junction": { "type": "http", "url": "https://junctioneda.com/mcp" } } }` |
| Anything else | A remote MCP server (Streamable HTTP) at that address. Sign-in is standard OAuth |

![junctioneda.com/connect](ai-connect.webp)

When you connect, Junction asks whether the app may only read, or also **make changes**. You can disconnect an app at any time on the Connect page.

## Access keys

For a service that cannot open a sign-in page (a model API's remote MCP tool, an automation, a CI job), make an **access key** on the Connect page and send it as `Authorization: Bearer <key>`. It is shown once. Keep it out of chats and repositories.

## The tools

| Tool | Does |
|---|---|
| `list_projects`, `get_project`, `create_project` | Find and make projects |
| `create_pcb` | Another blank PCB in a project, in a folder of its own: the same name again returns the same exact paths; list; remove to the trash |
| `folders` | Make, rename, move and delete a project's folders, put documents in them, and restore what a delete took. Everyone with the project open sees it at once. A 3D model or sheet that something else finds by its path is not moved away from it unless you agree |
| `copy_to_project` | [Copy between projects](/docs/collaboration/copy-to-project). Use `sheet` for one schematic and its children, `documents` for a complete PCB or assembly, and `folders` for a folder tree. Preview with `dry_run`. |
| `cad_move_board_part` | Move, turn or flip a part of the board from the 3D model it stands in: in line with a hole in the enclosure, under a light hole, or to a place on the board ([Move board parts from the model](/docs/mech/move-board-parts)) |
| `cad_remove_documents`, `cad_trash` | Remove whole part studios, assemblies and STEP models by exact path, with what still uses them listed first; restore from or purge the project's trash |
| `get_design_overview`, `get_board_info`, `list_components`, `list_nets`, `get_component`, `get_items`, `get_geometry`, `trace_net` | Read the design |
| `render_view` | A picture of a sheet or the board, scoped to an area, parts, nets or what a person is looking at |
| `highlight`, `get_selection` | Point at things on your canvas; read what you selected |
| `apply_changes`, `undo_changes`, `redo_changes`, `list_changes` | Edit (with `dry_run`, and `propose` to ask first), including new [sub-sheets](/docs/ai/sub-sheets) with the `add_sheet` and `sheet_pins` edits |
| `list_proposals`, `propose_fixes` | Proposals you accept or reject |
| `run_checks` | ERC, DRC (KiCad's engine), manufacturing (DFA) checks |
| `check_layout`, `review_design` | Schematic layout check and a full design review |
| `hand_route` | Hand routing by the numbers: BGA streets, planar order and pin swaps, exact ordered lanes, group delay tuning, pour islands ([Hand routing](/docs/design/hand-routing)) |
| `check_signal_integrity`, `simulate_power` | Signal integrity; DC drop, AC PDN and thermal |
| `simulate`, `simulate_em` | SPICE (with Monte Carlo, smoke, estimated models and wire currents) and openEMS |
| `get_constraints`, `set_constraints` | Board rules, constraint manager, clearance matrix |
| `find_parts`, `get_library_part`, `get_bom` | Library and vendor parts (and, with `recent: true`, the vendor parts you placed lately; `show_in_search` turns vendors and KiCad libraries on or off in part search), BOM with prices and checks |
| `find_datasheets`, `read_datasheet`, `view_datasheet`, `read_document` | Datasheets and documents |
| `footprint_wizard`, `part_from_datasheet`, `split_symbol_units`, `design_blocks` | Generate footprints; symbol and footprint from a datasheet; [split a big symbol into units](/docs/design/split-into-units); reuse blocks: search the [Library](/docs/design/library), add, save with board layout, share |
| `enclosure_from_board` | A case fitted to the board (standoffs, connector openings) as a plan, STEP or STL |
| `plan_routes` | Route Planner: the order to route the open connections, each one's corridor, what blocks them, congested places and probe lines (nothing is laid) |
| `main_paths` | Main Path View: connections between the main devices with small parts folded away, or the supply rails and what they feed |
| `layout_reuse` | Place a chip's small parts the way they sat round the same chip on another of your boards, with their tracks and vias ([Reuse Past Layout](/docs/design/layout-reuse)) |
| `layout_candidates` | Place the board several ways, score each, apply one or save them as branches ([Layout candidates](/docs/design/layout-candidates)) |
| `design_assertions` | Requirement checks measured on the board (length, impedance, decap distance, IR drop), pass or fail, strict for CI ([Design assertions](/docs/collaboration/design-assertions)) |
| `export_fab`, `drawings`, `mcad_exchange` | Fabrication package, drawings, exchange with mechanical CAD (IDX files, the [add-ins](/docs/fab/mcad-addins), the live link to Onshape) |
| `bom_export` | The BOM as CSV for an ERP or PLM (SAP, NetSuite, Arena, Duro or your own template) |
| `kicad_export` | One file written by KiCad's own exporters (Gerbers, drill, STEP, PDF, netlists and the rest) |
| `get_run`, `cancel_run` | Wait for, stop or cancel a call that takes long, such as an autoroute ([Long calls](#long-calls-and-several-at-once)) |
| `systems`, `harnesses` | Multi-board systems and cable harnesses |
| `hdi`, `pin_planning` | HDI build-up and via rules; FPGA and MCU pinout tables |
| `releases`, `requirements`, `part_revisions` | Project releases, linked requirements, revisions of the project's own parts |
| `part_libraries`, `footprint_libraries`, `database_libraries` | Saved vendor part lists (yours and the Community's, copy, who can see them), the project's footprint libraries, company parts databases |
| `import_gerbers` | Gerber and drill files into an editable board |
| `git_sync` | Sync with a repository on any git host |
| `teams`, `team_integrations`, `jira` | Teams and their members, team webhooks and API tokens, the project's Jira link |
| `ideas` | Search and vote on the public ideas board |
| `crash_reports`, `email_addresses` | For server administrators: desktop crash reports and the site's email addresses |
| `list_comments`, `add_comment`, `resolve_comment` | Comments on the whole project, a document, a part, a net or a place |
| `list_checkpoints`, `create_checkpoint`, `compare_versions`, `branches` | History and branches |
| `get_design_guide` | Junction's design rules and the Python API reference |
| `run_python` | Run a design script, see [Python scripting](/docs/ai/python) |

## Review the schematic before PCB layout

Use **Decoupling** for a section of supply capacitors. Reserve **Bypass** for an actual bypass path or operating mode. Cleanup checks the connected nets before changing a heading. It leaves net names and operating-mode labels alone.

Place local net labels horizontally just above their wires. Turn each label inward so the wire runs under the full name. If the text would overhang, extend a clear end just enough or use a longer horizontal section of the same net. Check `formatting.local_labels` on every sheet.

After an assistant edits a schematic, Junction requires it to check every sheet for that PCB before changing the board. Sibling boards in other project folders stay independent. You can still work in the editors while the assistant reviews the drawing.

1. Use `format_schematic` or `sch.tidy()` to clean up the drawing. Check the pin numbers, no-connects, values, footprints and connections against the design before cleanup.
2. Run `check_layout` with `verify: true` on the saved sheet. Inspect the full sheet and every close-up. Fetch any pages listed in `pcb_review.remaining_pages` using `verification_page`. Check headings, complete borders, spacing, wiring and the electrical rule check (ERC).
3. Correct problems and repeat the check. Review warnings individually. Once the sheet is clear, call the same tool again with `verify: true` and `inspection` describing the checks and any intentional exceptions.
4. Wait for `pcb_review.passed` on every sheet. Editing a reviewed sheet invalidates its approval.

## Long calls, and several at once

A call that takes longer than about 45 seconds answers `running: true` with a `run_id` instead of keeping your app waiting. `get_run` waits for the result, or with `wait_s: 0` only looks how far it is; `cancel_run` stops it. A result can be asked for again for ten minutes, for example when the connection dropped. An update of the server ends what is running.

Several assistants or chats can work for you at the same time: an edit of a part does not wait for a script that lays out a board. Calls that change the same document keep their order. One that has to wait says so (`state: "waiting"`, with what it waits for), and `cancel_run` takes it back before it has begun.

> [!note]
> Every feature Junction adds is also added to the MCP tools, so an AI can use everything you can.
