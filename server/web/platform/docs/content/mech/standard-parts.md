---
title: Standard parts
summary: Type a name or a size, such as UCP205 or NEMA 17, and place a finished model of the part. Junction draws it, so there is no file to find.
section: mech
order: 18
new: true
where: In an assembly, Insert, then the Suppliers tab
keywords: [standard parts, library, hardware, screw, bolt, nut, washer, bearing, pillow block, ucp205, ucfl205, kp08, timing pulley, gt2, htd, belt, idler, lead screw, t8, tr8, acme, trapezoidal, nema, nema 17, nema 23, stepper, motor, motor mount, lazy susan, turntable, slewing ring, step, catalogue, mcmaster]
---
Junction draws common machine parts itself, from their standard's sizes or their usual maker's. Each one is a real part studio with a solid body: you can mate to its holes, measure it, change it and export it as STEP.

## Place a part

1. In an assembly, choose **Insert** and open the **Suppliers** tab.
2. Type a name, a part number or a size. Parts marked **Generated** are drawn by Junction.
3. Click a result. It is placed in the assembly, and its part studio is kept in the project's **Library parts** folder.

The words can be loose. **GT2 pulley 20T 5mm bore**, **lazy susan 6 inch** and **T8 lead screw 300** each find one part. A name without a size, such as **stepper motor**, lists the usual sizes.

## What there is

| Kind | Sizes | Type, for example |
|---|---|---|
| **Pillow blocks and flange bearings** | UCP, UCFL and UCF units, and the small KP08 and KFL08 family | `UCP205`, `KP08` |
| **Lazy Susans and turntables** | Square, 2 to 12 inch. Round aluminium, 120 to 1000 mm. Slewing rings and crossed roller bearings | `lazy susan 6 inch` |
| **Timing pulleys and belts** | GT2 from 16 to 80 teeth, toothed and smooth idlers, closed and straight belts. HTD 3M, 5M and 8M, and T2.5, T5 and T10 pulleys | `GT2 pulley 20T 5mm bore` |
| **Lead screws and nuts** | T8 with 2, 4 or 8 mm of travel per turn, metric trapezoidal from Tr8 to Tr40, and inch ACME, at any length. Brass, anti-backlash, hex and flanged nuts | `T8 lead screw 300`, `T8 nut` |
| **Stepper motors** | NEMA 8, 11, 14, 16, 17, 23, 24 and 34 by body length, geared motors, motors with a lead screw, 28BYJ-48, brackets, plates and dampers | `NEMA 17 48mm` |
| **Fasteners and basics** | Socket, button, flat and hex head screws, set screws, nuts, washers, dowel pins, standoffs, ball and linear bearings, T-slot extrusion | `M5x20 socket head`, `608 bearing` |

## How true the sizes are

- The sizes that other parts must fit, such as bores, bolt holes, shafts, flanges and outside sizes, come from the standard or the usual maker's tables.
- Some small sizes differ from maker to maker, such as hub lengths, the flat on a shaft or the shape of a casting. There Junction uses a typical value, and the part's note says so. Check the drawing of the part you buy before you make something that must fit it closely.
- Threads are not modelled. A screw and its hole are both drawn at the thread's outside diameter, and a lead screw shows its thread as rings.

## Through the assistant

Ask for the part by name: "Add a UCP205 at each end of the shaft." The assistant searches the same parts, can list every kind and its sizes, and places them in the same edit as their mates. For screws in holes, [Fasten](/docs/mech/fasten-checks) picks the size and length for you.
