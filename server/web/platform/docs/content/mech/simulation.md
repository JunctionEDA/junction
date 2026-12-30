---
title: Simulation
summary: Stress, deflection and safety factor of a part under load, or its natural frequencies. Hold faces, load faces, run, and see the answer as a colour map on the bent model.
section: mech
order: 14
new: true
where: In a part studio, Simulation opens the Simulation panel. Through the AI assistant, the stress and modal checks.
keywords: [simulation, colour map, color map, legend, deformed shape, mode shape, animate, fea, finite element, stress, von mises, deflection, displacement, safety factor, reaction, modal, natural frequency, study, constraint, load, force, pressure, moment, gravity, bearing]
---
A **study** says what holds the model and what pushes on it. Junction works out the stress, the deflection and the safety factor, or the frequencies the part rings at.

## Make a study

Open **Simulation** and choose **New stress study** or **New modal study**. A study is stored in the part studio, so everyone sees the same one. Its answer is not stored: each person runs it.

1. In **Add…**, choose a constraint or a load.
2. Click its faces in the model. The entry is marked while it takes faces: a click adds a face, a click on one it has takes it out. Press **Done** or Esc to stop. **Pick** on an entry starts again.
3. Type the values.
4. Press **Run**.

Faces selected before **Add…** go straight onto the new entry, and **Use selection** puts an entry on the faces selected now. Hover an entry to see its faces in the model. While the panel is open the model shows the study: an arrow for each force, pressure and moment, an arrow beside the model for gravity, and a mark on each held face (a cone for Fixed, a ball for Sliding, a double arrow for Held in one direction).

When the model, a material or the study changes, the panel says so and the button reads **Run again**.

## Constraints and loads

| Held | What it does |
|---|---|
| **Fixed** | The faces cannot move at all. |
| **Sliding** | The faces slide in their own plane and cannot leave it. |
| **Held in one direction** | The faces cannot move along one direction, given as X, Y, Z. |

| Load | Unit | What it is |
|---|---|---|
| **Force** | N | The total over the faces, spread evenly, as X, Y, Z. |
| **Pressure** | MPa | Pushes into the material. 1 bar is 0.1 MPa. |
| **Bearing load** | N | Pressed onto the side of a round face that faces the force, like a pin in a hole. |
| **Moment** | N·m | About the centre of the faces. |
| **Gravity** | m/s² | The parts' own weight. 9.80665 down −Z at first. |

Lengths are millimetres. [Materials](/docs/mech/materials) come from the parts (**Mass properties**), your own ones with the stiffness and strength you gave them. A part with no material, or one without a stiffness, is taken as steel, and the answer says so.

A frequency study has constraints only. With none, the part rings free and its rigid motions are left out.

## Results

The answer is drawn on the model: a colour map with its legend at the top left of the view (range and unit, and a line at the yield strength for stress), the bent shape, and a dot with its value at the largest stress and the largest deflection. Grey is where no material was found.

- **Colour by** chooses the field: von Mises stress, deflection, safety factor (red is low; 10 and over look alike), or the three principal stresses. Changing it does not run the study again.
- **Deformed** in the legend draws the bent shape or the rest shape. The bend is drawn larger than it is, so it shows: the legend and the results give the scale (×40 draws a 0.1 mm deflection 4 mm).
- For a frequency study, click a **Mode** row to see its shape; it swings back and forth, unless **Animate** is off. A mode's shape has no size of its own: its largest movement is drawn at the length the legend gives.
- **Show in model** in the results, or × on the legend, turns the colours off and on. A part rebuilt since the run keeps its own look until you run it again.

**Stress study:**

- **Largest stress**: von Mises, in MPa. Hover the row to see the part, the face and the place.
- **Largest deflection**.
- **Lowest safety factor**: yield strength over stress. It needs a material with a yield strength. Under 1, Junction says the part would bend for good.
- **Reaction** at each constraint, in N. The reactions cancel the loads.
- **Elements**: how many, and their size.

**Frequencies:** each mode in Hz, lowest first. **Modes** sets how many (6 at first, up to 20).

### Mesh quality

The **Mesh quality** row says Good, Fair or Coarse, with a dot, from how many elements the thinnest walls are across (the hint under it says more):

- About 3.5 or more: the stresses there are resolved.
- About 2 to 3.5: deflections are sound, peak stresses in those walls are approximate.
- Under about 2: stresses in those walls are rough. Raise **Elements**.

**Elements** is 60,000 for stress and 20,000 for frequencies at first, up to 400,000 and 60,000. More is sharper and slower. Deflections settle much sooner than stresses.

## Through the assistant

Ask for the stress or the frequencies of a part or an assembly. The assistant gives the faces as picks, can name a study stored in the panel, and can add a picture of the bent shape coloured by von Mises stress, displacement or safety factor. In an assembly, parts are bonded where they touch.

## Limits

- **Linear.** Small deflections, no yielding. A deflection that is not small beside the wall's thickness is beyond it.
- **Bonded only.** Parts that touch are joined there. There is no contact, no sliding between parts and no gap narrower than an element.
- **No buckling.**
- **Curved thin walls come out too stiff.** The mesh is a grid of bricks lined up with the model's flat faces. A thin wall that is curved or slanted is cut through the bricks, so with few elements across it its deflection is underestimated.
- **The peak stress at the rim of a fixed face, or at a sharp inside corner, depends on the mesh.** It keeps growing as the elements get smaller. Add the fillet the part will have, or read the stress a little away.
- A model that is not held in every direction is refused, with how many rigid motions are free.
- A nearly incompressible material (Poisson's ratio above 0.45) is too stiff in this element; Junction warns.

## Measured accuracy

From the tests that ship with Junction, on coarse meshes:

| Case | Result |
|---|---|
| Cantilever, tip deflection against beam theory | Within 1 %. |
| Plate with a hole in tension, stress concentration | 3.09 against 3.13 from the handbook formula. |
| Cantilever, first bending frequency | Within 1 %. |

These are simple shapes with walls square to the axes. Treat a result on your own part as a first estimate, not as proof of strength.
