---
title: Designing with an AI
summary: Let Claude, ChatGPT or another AI assistant read, check and change your projects as a visible teammate.
section: ai
order: 1
new: true
where: Junction menu → Connect an AI Assistant...
keywords: [ai, assistant, claude, chatgpt, gemini, copilot, cursor, llm, agent, design review, autopilot, proposals, highlight]
---
Junction does not lock you into one AI. Any assistant that speaks the Model Context Protocol (MCP), such as Claude, ChatGPT, Gemini, Cursor or Copilot, can connect to your account and work in your projects. Setting it up takes a minute, see [The MCP connector](/docs/ai/mcp).

![Connect an AI Assistant](ai-connect.webp)

## What it can do

Ask in plain words. For example:

- "Review the power section of my board and tell me what you would change."
- "Find a 3.3 V buck converter from TI for 1 A and add it with its parts to the schematic."
- "Why does DRC complain about U3?"
- "Place and route this board. Keep USB and the crystal short."
- "Make the fabrication files for JLCPCB."

Behind those it reads the schematic and board, runs ERC and DRC, looks up parts and reads datasheets, draws schematics, places and routes, runs the simulations and makes fabrication outputs.

## It works beside you, visibly

- The AI shows up as a collaborator named after its app ("Ada (Claude)"), with its own cursor.
- When it talks about a place in the design it **highlights** it on your canvas with a short note.
- When you say "this" or "here", it can read **your selection** and where you are looking.
- Its edits are ordinary edits: everyone sees them live and they are in the history.

## Proposals: nothing lands without you

Ask the AI to *propose* a change and it is drawn over the design instead of applied. A panel at the top right lists it; preview it, then **Accept** or **Reject**. **Fix rule violations** works the same way: one proposal per kind of mechanical fix (route an open connection, add a missing no-connect flag, tidy silkscreen), and the rest explained for you to decide.

Changes it applies directly can be undone with the AI's own undo, or from [History](/docs/collaboration/history).

## What it knows

The assistant reads Junction's design guide before it lays out a board: decoupling capacitors at their pins, connectors on edges, critical nets first, ground pours stitched, RF feeds fenced, and your project's own rules. It is set up for schematic and PCB work only.
