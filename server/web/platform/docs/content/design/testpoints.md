---
title: Testpoint Manager
summary: See which nets a bed-of-nails or flying probe can reach, and add a test point to every net that has none.
section: design
order: 6
new: true
where: Tools → Testpoint Manager...
keywords: [testpoint, test point, bed of nails, flying probe, ict, ipc-d-356, testing, probe]
---
**Tools → Testpoint Manager...** lists every net with its test points, or the reason it has none.

![Tools → Testpoint Manager](design-testpoints.webp)

1. Set the **probe rules**: which side is probed, the smallest pad, the probe pitch, and the clearance to the board edge and to parts.
2. Press **Assign Missing** to give every net without one a test point (a pad, or a via opened in the solder mask on the probe side). It is one undo step.
3. **Export CSV** for your test house.

A test point is a pad marked as "Test point pad" in its fabrication property, a pad of a TestPoint footprint, or an exposed via. They are written to IPC-D-356, IPC-2581 and ODB++ outputs.
