---
title: Holes, threads and split face
summary: Holes to metric, inch and pipe standards at sketch points, vertices or mate connectors, real thread data on tapped holes and shafts, and faces divided without cutting the part.
section: mech
order: 5
new: true
where: In a part studio, Hole, External thread and Split face in the toolbar
keywords: [hole, counterbore, countersink, tapped, thread, tap drill, iso, metric, unc, unf, npt, bspp, pipe, callout, external thread, cosmetic thread, split face, parting line]
---
## Hole

### Where the holes go

- **Sketch with points:** a hole at each loose point of the sketch and at the centre of each circle.
- **Locations:** single places picked one by one: a vertex, a round edge (its centre), a reference point or a mate connector. A mate connector drills against its z axis. Holes at vertices and reference points need a **Direction**: a flat face or plane (the hole drills into it), a straight edge or an axis.

Single sketch points can be given as locations through the assistant; on screen, use **Sketch with points** for them.

**Start** says where each hole begins: **Part** (on the part's face nearest the point along the drill's axis, so a sketch above the part still gives a counterbore that sits on the surface) or **Sketch plane** (at the point itself).

### Size

| Field | Choices |
|---|---|
| **Type** | Simple, Counterbore, Countersink. |
| **Standard** | ISO metric coarse, ISO metric fine, Unified coarse (UNC), Unified fine (UNF), Pipe tap NPT, Pipe tap BSPP (G), or Custom. |
| **Size** | The sizes of that standard, M1 to M64 for metric. |
| **For** | Close, Normal or Free clearance for a bolt, or **Tapped**: the tap drill is drilled and the thread is recorded. |

With **Custom** you type the diameter, and the counterbore or countersink sizes.

### End

**Through all**, **Depth**, **Up to next** (through the first wall the hole meets) or **Up to face** (to a face you pick). A hole with a depth has a **Drill point** angle; 180 gives a flat bottom.

### Threads

A tapped hole carries its thread: designation, pitch, depth and class. **Thread whole depth** or a **Thread depth** from the hole's mouth, a **Thread class** (empty for the standard's own: 6H metric, 2B unified), **Left-handed**, and **Thread shown**:

- **Cosmetic:** a light helix curve. Fast, and the default choice for drawings.
- **Modelled:** real helical faces. Slower; use it for printing.
- **Not drawn:** the data only.

The feature's note is the callout a drawing writes, for example `4x ∅5 ↧15 M6 - 6H ↧12`.

### When it fails

- "The sketch has no point to put a hole at. Draw a circle (or a point) where each hole goes."
- "A hole at a vertex or a reference point needs a direction: pick a face (the hole drills into it), an edge or an axis."
- "A hole has nothing in front of it to drill through. Flip the direction, or use a depth."
- "A hole does not reach the face to drill up to. Flip the direction or pick another face."

## External thread

A standard thread on a shaft, a boss or a pipe's end. Pick the round face (**Cylinder**) at the thread's major diameter.

- **Standard** and **Size**: the same tables as Hole. **Fit the diameter** picks the size from the cylinder. Custom takes a **Pitch**.
- **Whole length**, or a **Length**; **Start at the other end** turns it round.
- **Thread class** (empty for the standard's own: 6g metric, 2A unified), **Left-handed**.
- **Thread shown:** Cosmetic, Modelled or Not drawn, as for Hole. A modelled thread can have a **Chamfered start**.

If no size of the standard is near the cylinder's diameter, the feature says so: pick a size, or Custom. On a hole it says "That is a hole, not a shaft. Use Hole with Tapped for a thread in a hole."

## Split face

Divides faces along a sketch's curves, a plane or a surface, without cutting the part. Use it for a face that takes a different colour or draft on each side of a line, or for a parting line.

Pick the **Faces to split**, then **Split with**: **Sketch** (its curves are carried onto the faces along the sketch's normal), **Plane** or **Surface**. The curves must cross each face from edge to edge, or close on the face.
