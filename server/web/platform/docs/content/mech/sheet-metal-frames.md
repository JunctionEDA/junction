---
title: Sheet metal and frames
summary: Bend allowance by K-factor, allowance, deduction or a material table, rolled walls, jogs, more flange and hem options, an editable bend table, a layered flat DXF, and frames with standard or custom profiles and a cut list with mass.
section: mech
order: 13
new: true
where: In a part studio, the Sheet metal and Frames menus of the toolbar
keywords: [sheet metal, bend allowance, bend deduction, k-factor, material table, din 6935, roll, cone, cylinder, jog, flange, mitre, hem, tear drop, bend table, rip, flat pattern, dxf, layers, frame, weldment, profile, t-slot, hss, ipe, cope, trim, cut list, mass, csv]
---
## Sheet metal

A sheet metal part starts with **Sheet metal model** and is laid flat in the **Flat pattern** panel. The body and the flat pattern both come from one definition, so they always agree.

### Bend allowance

**Bend allowance from** in Sheet metal model says how long a bend is in the flat:

| Choice | What you give |
|---|---|
| **K-factor** | Where the neutral axis lies, as a fraction of the thickness from the inside. 0.45 at first. |
| **Bend allowance** | The length of a 90° bend's arc in the flat, at the model's bend radius. |
| **Bend deduction** | How much shorter the flat is than the two outside lengths of a 90° bend added up. |
| **Material table** | A material. Each bend gets a K-factor by its radius divided by the thickness. |

The materials are soft and hard aluminium, copper and soft brass, mild steel, stainless steel, spring steel and bronze, and **DIN 6935 (formula)**. The tables are the usual starting values for air bending: 0.33, 0.40 and 0.50 for soft material, 0.38, 0.43 and 0.50 for medium, 0.40, 0.45 and 0.50 for hard, for a radius up to 1, up to 3 and above 3 thicknesses. Check them against your shop's own numbers.

An allowance or deduction that would put the neutral axis outside the sheet is refused, and the message gives the range that works.

### Rolled walls

- **Method: Roll (cone or cylinder)** makes a rolled wall on a **Base plane**: **Bottom diameter**, **Top diameter** (the same for a cylinder), **Height** and **Sweep**. Diameters are **Inside** or **Outside**. A sweep of 360° leaves a seam as wide as the minimal gap.
- **Method: Extrude** now takes arcs and circles. An arc tangent to the lines beside it is their bend, with the arc's radius. An arc or a circle on its own is a rolled wall. A closed outline with arcs must be left open by a gap where the seam is.
- **Rolled K-factor** places the neutral axis in a rolled wall. 0.5 at first.

A cone unrolls to a sector of a ring and a cylinder to a rectangle, both exactly.

### Jog

**Jog** steps a wall along a sketch line drawn across it: two opposite bends of the same **Angle** leave the far side parallel to where it was, an **Offset** away. The sheet keeps its length. An offset too small for the two bends is refused with the least that works.

### Flange

| Field | Choices |
|---|---|
| **Alignment** | **Outer**, **Inner**, **Middle** or **Bend outside**: where the flange lies against the picked edge. |
| **End** | **Length** (measured **To the outside corner** or **Flat wall only**) or **Up to** a plane, a flat face, a point or a vertex, with an **Offset**. |
| **Angle** | A number, or **Align to geometry**: the flange is turned to lie parallel to a plane or flat face, or along a straight edge or line. |
| **Offset ends** | Keeps the flange back from the edge's ends by a **Start offset** and an **End offset**: a partial flange. The ends are relieved. |
| **Ends** | **Square**, **Mitre where flanges meet** (two edges of one Flange that share a corner are cut to the plane that halves the corner, the minimal gap apart) or **Mitre angle** with a **Start mitre** and an **End mitre**. |

### Hem

**Hem type** is **Straight**, **Closed (flattened)**, **Rolled** or **Tear drop**. **Alignment** is **Inner (keep the edge)** or **Outer (add to the edge)**. A hem can be kept back from the edge's ends with **Offset ends**.

### Sheet metal table

**Sheet metal table** is a feature that changes bends by their id. Its **Rows** field is a grid, one bend a row:

| Column | What it does |
|---|---|
| **Bend** | The bend, chosen from the model's bends by the feature that made it and its number, with its angle and direction. |
| **Radius**, **K** | An inside radius and a K-factor of its own. Empty: the value its feature gave it. |
| **Joint** | **Bend**, **Rip** (the bend becomes a rip), or **Rip, open** (the corner is left open). |
| **×** | Takes the row out. The bend is as its feature made it. |

**Add row** adds a row for the next bend that has none. Hovering a row lights the bend in the model.

Under the grid, **Rows as text** takes the same rows typed one bend a line, applied before the grid:

```
fl.b2 radius=2 k=0.4
fl.b3 rip
```

The feature's note lists every bend with its id, angle, direction, radius, K-factor, allowance and deduction.

### Flat pattern and DXF

The **Flat pattern** panel shows each piece laid flat, its size, and a bend table: direction, angle, radius, K, joint, allowance, deduction and length. A piece that overlaps itself is marked.

The bend table can be edited:

- Type a **Radius** or a **K**-factor, or set **Joint** to **Rip** or **Rip open**. The change is written as that bend's row of a **Sheet metal table** feature. When the part studio has none, one is added after the last sheet metal feature.
- A changed value is shown in bold. **×** on its row takes the row out.
- A bend that a table made a rip is listed under **Rips from the table**, with **Bend again**.

Hovering a row lights the bend's faces in the model and its line in the flat view, with the two lines it lies between. Hovering a bend line in the flat view, or the bend in the model, lights its row.

**DXF** downloads the piece with its geometry on layers. **DXF options** under the pieces set **Bend extents**, **Bend table**, the **Scale** and the **File units** (mm, cm, m or in). They are remembered in this browser.

| Layer | What is on it |
|---|---|
| `CUT` | The outline. |
| `CUT_INNER` | Holes and inside cuts. |
| `BEND_UP`, `BEND_DOWN` | Bend lines, by direction. |
| `BEND_EXTENT` | The two lines each bend lies between. Only with **Bend extents** on. |
| `FORM` | The centre of each dimple or louver. |
| `BEND_TABLE` | The bend table as text, and a number at each bend line. Leave out with **Bend table** off. |

### Finish sheet metal

**Finish sheet metal** has **Check for the shop**: it warns when the flat pattern overlaps itself, a bend is tighter than **Least bend radius**, a wall beside a bend is shorter than **Least flange**, or a hole is too near a bend. The finish still happens.

### Limits

- A cut cannot be made in the flat pattern only.
- A rolled wall is a cone or a cylinder. There is no general sheet metal loft.
- Flange and Hem work on the edges of flat walls, not on the rim of a wall made by Roll.
- A cut in a wall made by Roll is not carried into the sheet metal part. Junction warns when that happens.
- The material tables give K-factors by radius over thickness. There are no tables of bend allowance or deduction by angle.

## Frames

**Frame** sweeps a profile along sketch segments or edges, one part per segment.

### Profiles

**Profile** is Square tube, Rectangular tube, Round tube, Angle, Channel, I-beam, T-slot, Flat bar, Round bar, Square bar, or **Custom (from a sketch)**.

- **Metric** sizes are the European ones: hollow sections, tubes, angles, UPN and UPE channels, IPE, HEA and HEB beams, and bars.
- **Inch** sizes are the AISC ones: HSS, schedule 40 pipe, L, C, W and S shapes.
- **T-slot** has the 20, 30, 40 and 45 mm series, each also two modules wide (20×40 to 45×90), and the 1 in and 1.5 in series. They are drawn to the nominal slot, not to one maker's section.

**Size** is a list grouped by standard (**Metric**, **Inch**) and, for channels and beams, by series (UPN, UPE; IPE, HEA, HEB; C; W, S). Type in its **Filter** box to narrow it: `hss 4`, `ipe`, `40x40`.

Sections are drawn with sharp corners: no root or corner radii and no flange taper.

### Custom profile

Choose **Custom (from a sketch)** and pick the **Profile sketch**: the regions of a sketch drawn as the cross-section, at full size. Where the sketch stands in the model does not matter. **Profile name** is what the cut list calls it.

### Position

- **Profile position** puts one of nine points of the profile's box on the path: Center, Top, Bottom, Left, Right and the four corners. **Sketch origin (custom profile)** uses the origin of the profile's sketch.
- **Angle** turns the profile about the path. **Mirror profile** flips it.

### Corners and Trim

- **Corners** is **Miter**, **Butt**, **Coped butt** or **None**. Coped butt cuts one member to the outside shape of the one that runs through, which is a saddle on a round tube. **Later member runs through** swaps which one runs through.
- **Trim** cuts members back to flat faces or to other parts. Trimming a tube to a round tube gives it the saddle that fits. **Keep the other side** keeps the smaller piece.

### Cut list

**Cut list** groups the members, gussets and end caps by profile, length, end cuts and tag. The **Cut list** panel shows, for each row, the item number, quantity, description, tag, length, **End 1** and **End 2** (square, mitre with its angle, cope or trim), mass each, total length and total mass, with a total row. The table scrolls sideways; the item, quantity and description stay.

Under it, **Stock** says what to buy: the members' total length for each profile and tag, with how many pieces and their mass.

**CSV** downloads the table with these columns: Item, Qty, Description, Type, Length (mm), Angle 1 (deg), Angle 2 (deg), Parts, End 1, End 2, Mass each (kg), Total length (mm), Total mass (kg) and Tag, and a last line of totals.

- **Material** in Frame sets the density for the mass: **Usual for the profile** (aluminium for T-slot, steel for the rest), steel, stainless steel or aluminium.
- **Tag** is a word of your own. Members with different tags are listed apart, and **Only tags** in Cut list keeps just those.
- Mass comes from the part's own volume, so it is a few per cent off a handbook's value for a rolled section.

### Limits

- A frame follows lines and arcs. Other curves are refused.
