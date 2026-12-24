---
title: Neck-down into small pads
summary: A track wider than the pad it ends on narrows to the pad's width as it goes in, automatically.
section: design
order: 11
new: true
where: Route > Interactive Router Settings... > Neck down into small pads
keywords: [neck down, neckdown, pad entry, track width, fine pitch, routing, qfn, power track]
---

When you route a wide track, such as a 0.5 mm supply, into a fine-pitch pad that is only 0.25 mm wide, the full-width copper would spill past the pad and towards its neighbours. Junction narrows the end of the track for you.

## What it does

When the route is committed, each new track that ends in a pad of its own net that is narrower than the track is split in two:

- **The neck** runs at the pad's smaller side, from the pad's centre to its edge and then half a track width further, so the round end of the wide part stops outside the pad.
- **The rest** keeps the width you routed with.

If the full-width part left over would be shorter than its own width, the whole track runs at the neck width. Tracks that were already on the board are never changed, and a pad that is as wide as the track, or wider, is left alone.

It works with every routing mode (walk around, shove, highlight collisions) and with Continue From End. The neck is part of the same undo step as the route.

## Turning it off

It is on by default. Turn it off with **Route > Interactive Router Settings... > Neck down into small pads**. The setting is kept for you in this browser.

> [!kicad]
> KiCad's router keeps one width for the whole track and leaves the neck to you. Junction adds the option and leaves the rest of the router as it is.

## From the AI and scripts

The `add_track` edit of the MCP tool `apply_changes` necks down the same way. Pass `neck_down: false` to keep the full width.
