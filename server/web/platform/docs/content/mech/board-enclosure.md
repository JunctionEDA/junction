---
title: An enclosure that follows the board
summary: A case made from a board is planned again when the board changes, and Board fit checks that every part still has room.
section: mech
order: 10
new: true
where: Tools → Enclosure from Board..., then Open as Part Studio. Board fit is under Board in the part studio toolbar.
keywords: [enclosure, case, board, follow, board fit, clearance, collision, standoffs, openings, pcb, parts, room]
---
[Enclosure from Board](/docs/design/enclosure) makes a two-part case for a board. Opened as a part studio, the case now **follows the board**: move a mounting hole, change the outline or add a tall part, and the case is planned again.

The part studio holds three features: the **Board**, the **Enclosure from board** and **Board fit**.

## The enclosure feature

Edit **Enclosure from board** to change the case. The fields are the ones of the board editor's window:

- **Board** and **Follow the board**.
- **Wall**, **Floor and top**, **Gap to the board**, **Room above parts**, **Room below parts**, **Lowest standoff**.
- **Screws** (To fit the holes, M2, M2.5, M3, M4) and **Screw the lid through the board**.
- **Locating lip** and **Lip height**.
- **Openings for the parts at the edge**, **Around each part**, and **No opening for** (references such as `J1, J3`).
- **Vent slots in the lid**, **Vent width**, **Vent spacing**.
- **Laid out to print**.

The case is planned again when the board's outline, a hole or a part changes, a moment after the edits stop, and when you change one of these fields. A track or a text changes nothing.

The feature's note says **Follows the board**. A version of the part studio keeps the case and which board change it fits.

### When it cannot follow

The case stays as it was last planned and the feature carries a note, not an error, for example: "Not following the board: the board engine is not available here. The case is as it was planned for the board's change 12." The note gives the reason: the board engine is not available where the part studio was built, the board cannot be read, the board has no outline, or **Follow the board** is off. Turn it on, or fix the board, and the case is planned again.

If the case has never been planned, the feature says "The enclosure has no plan. Make it again from the board: Tools > Enclosure from Board."

## Board fit

**Board fit** makes no geometry. It checks every part of the board against the bodies of the model and runs again whenever the board changes.

| Field | What it does |
|---|---|
| **Boards** | Leave empty for every board in the part studio. |
| **Against** | The bodies the parts must clear. Leave empty for every body. |
| **Clearance** | A part closer to a body than this is reported. 0.1 mm at first. |
| **Check the board itself** | Report a body that runs into the laminate. Touching is fine: the board rests on its standoffs. |

With nothing wrong the note reads like "The board fits: 14 parts clear the 2 bodies by at least 0.1 mm (tightest: J1, 0.42 mm from Lid)." Otherwise it starts "The board does not fit" and names each part, the body it runs into or is too close to, and by how much.

Parts are checked as boxes or cylinders round each part, so the check errs on the safe side.

Add a Board fit to any part studio that shows a board: **Board ▾ → Board fit**. It needs a Board feature before it.

## Lower parts

The Board feature draws an envelope for each part at least **Parts from** tall. With **Mark lower parts** on, every other part gets a flat marker on the board, so it can be selected and shown in the board editor. Moving a marked part on the board rebuilds the features after the Board. That is why the option is off until you turn it on. A part with a drilled hole, such as a mounting hole, is picked by its hole and gets no marker.
