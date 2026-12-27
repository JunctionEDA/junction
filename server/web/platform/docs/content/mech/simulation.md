---
title: Simulation
summary: Stress, deflection and safety factor of a part under load, or its natural frequencies. Hold faces, load faces, run. The answer is numbers for now; the colour map on the model is not drawn yet.
section: mech
order: 14
new: true
where: In a part studio, Simulation opens the Simulation panel. Through the AI assistant, the stress and modal checks.
keywords: [simulation, fea, finite element, stress, von mises, deflection, displacement, safety factor, reaction, modal, natural frequency, study, constraint, load, force, pressure, moment, gravity, bearing]
---
A **study** says what holds the model and what pushes on it. Junction works out the stress, the deflection and the safety factor, or the frequencies the part rings at.

> [!warn]
> The panel shows numbers only. The colour map on the model, its legend and the bent shape are not drawn in the editor yet. The assistant can make a picture of the bent shape coloured by stress.

## Make a study

Open **Simulation** and choose **New stress study** or **New modal study**. A study is stored in the part studio, so everyone sees the same one. Its answer is not stored: each person runs it.

1. Select faces in the model.
2. In **Add…**, choose a constraint or a load. It goes on the selected faces. **Use selection** on an entry puts it on other faces.
3. Type the values.
4. Press **Run**.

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

Lengths are millimetres. Materials come from the parts (**Mass properties**). A part with no material is taken as steel, and the answer says so.

A frequency study has constraints only. With none, the part rings free and its rigid motions are left out.

## Results

**Stress study:**

- **Largest stress**: von Mises, in MPa. Hover the row to see the part, the face and the place.
- **Largest deflection**.
- **Lowest safety factor**: yield strength over stress. It needs a material with a yield strength. Under 1, Junction says the part would bend for good.
- **Reaction** at each constraint, in N. The reactions cancel the loads.
- **Elements**: how many, and their size.

**Frequencies:** each mode in Hz, lowest first. **Modes** sets how many (6 at first, up to 20).

### The quality hint

Under the results a line says how many elements the thinnest walls are across:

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
