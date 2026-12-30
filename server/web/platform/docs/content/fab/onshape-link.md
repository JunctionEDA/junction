---
title: Live link to Onshape
summary: Keep an Onshape document in step with the board, review what is changed there, and bring the enclosure back.
section: fab
order: 5
new: true
where: File → Export → MCAD Exchange (IDX)..., under Onshape
keywords: [onshape, live, link, sync, mcad, codesigner, enclosure, part studio, featurescript, keep-out, api keys, push, pull, mechanical]
---
Link a board to an Onshape document and the two stay in step. Move a connector on the board, and it moves in Onshape a few minutes later. Move it in Onshape, and the change comes to the board for your review. There is nothing to install, and the board does not have to be open for it.

## Connect your Onshape account

![Connect to Onshape with API keys](fab-onshape-connect.webp)

1. Open the board and choose **File → Export → MCAD Exchange (IDX)...**. **Onshape** is the first section of the window.
2. Press **Use API Keys...**.
3. In Onshape, choose **My account** in the menu at your name, then **Developer > API keys > Create new API key**. Allow the key to read your profile, and to read, write and delete your documents.
4. Paste both keys into Junction, choose your Onshape plan and press **Connect**.

You do this once for all your boards. The keys are stored encrypted, and nobody sees them again, you included.

A server can also offer **Connect with Onshape**: you sign in on Onshape's own page, without keys.

## Link a board

![Link This Board to Onshape](fab-onshape-link.webp)

1. Press **Link This Board...**.
2. Let Junction make a new Onshape document, or paste the address of one you have, such as the one with your enclosure in it.
3. Choose which parts to send: all of them, only the ones taller than a height, or none. Press **Link**.

> [!warn]
> On Onshape's Free plan every document is public: anyone on the internet can find it and open it. Junction asks you before it makes a public document.

Junction adds three tabs to the document and changes nothing else in it:

| Tab | What it is |
|---|---|
| The Part Studio with the board's name | the board with its holes and cutouts, a block for each part, see-through bodies for the keep-outs, and a mate connector at every mounting hole |
| **Junction features** | what builds the board, and two features for you: **Junction move part** and **Junction keep-out** |
| The one that ends in **data.json** | what the board is built from. Junction writes it; leave it as it is |

A part's block has its real outline and its height: from its Height field, or else from its 3D model. See [where a part's height comes from](/docs/fab/mcad-exchange).

## Work in Onshape

Model the enclosure in the board's Part Studio, after the **Junction board** feature. Or take the board into a Part Studio of your own with **Derived**, or put it in an assembly.

These changes come back to the board:

- **Move, turn or flip a part**: with **Junction move part**, which keeps it on the board, or with Onshape's own **Transform**. Junction's features are in the **Custom features** menu of the toolbar.
- **The outline**: cut a piece off the board, add one, or round a corner.
- **Holes and cutouts**: make one with **Hole** or **Extrude**, move it, or fill it.
- **The board's thickness**.
- **A keep-out**: sketch the area, then pick it in **Junction keep-out** with what has to stay out (parts, tracks or vias), the side and the height.

Moving the whole board is not a change to it: places are measured on the board.

Some things a board cannot follow. They stay in Onshape, and Junction says so: a part that is tilted or lifted off the board, a pocket that does not go through, a chamfer on the board's edge. A part you delete in Onshape stays on the board, because parts are removed in the schematic.

## Review what was changed in Onshape

![Changes from Onshape, waiting for review](fab-onshape-review.webp)

A bar over the board says that Onshape sent changes. **Review** lists them:

1. Click a row to see it on the board.
2. Tick the changes to take. For the others you can give a reason.
3. Press **OK**. The board changes in one step, which **Undo** takes back.

Onshape gets the answer. A change you took stays as it is there, and one you did not take goes back to the board's place.

## Stay in step

![The link in the MCAD Exchange window](fab-onshape-state.webp)

With **Keep in step automatically**, the board goes to Onshape about a minute after your last edit, and at most every five minutes. Tracks, vias and texts are not sent, so routing causes no traffic. A change in Onshape is noticed the same way.

- **Send Now** sends the board at once and brings back what changed in Onshape.
- **Check Onshape Now** only looks at Onshape.

### Onshape's yearly calls

Onshape allows an account a number of calls from other programs a year: 2,500 with the Free and Standard plans, 5,000 with Professional and 10,000 with Enterprise. Linking a board takes 9 calls and keeping it in step 1 to 3 each time. The window shows how many are used.

Junction stops before the year's calls run out, and keeping in step also stops at 40 a day for each board. **Options...** changes that number, and which parts are sent.

## Bring in the enclosure

![Bring In the Enclosure](fab-onshape-enclosure.webp)

**Bring In the Enclosure...** copies the parts you modelled in Onshape into the Junction project, from a Part Studio or an assembly of the document. They become a [part studio](/docs/mech/part-studio) with the board in its place inside them, and an [assembly](/docs/mech/assemblies) of both. The board's own blocks are left out.

Junction then says which parts of the board run into the enclosure. Bring it in again after a change in Onshape and the same part studio is brought up to date.

## Work with others

Everyone who can edit the project can send, check and review, without an Onshape account. The link uses the account of the person who made it, and all calls count there. That person can remove it, and so can whoever manages the project.

**Remove the Link...** ends it. You choose whether the three tabs stay in Onshape. The board stays as it is.

## With an AI assistant

The `mcad_exchange` tool of [Junction's MCP server](/docs/ai/mcp) has the action `onshape`, with `do`: `status`, `link`, `sync`, `options`, `enclosure` or `unlink`. After a sync, `import` lists what was changed in Onshape and `decide` takes or rejects it. The account is connected in the window, so the assistant never sees your keys.

Using Fusion 360 or FreeCAD instead? They have [add-ins](/docs/fab/mcad-addins).
