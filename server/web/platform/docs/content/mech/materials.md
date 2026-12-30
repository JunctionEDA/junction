---
title: Materials
summary: Say what a part is made of, with a material from the list or one of your own, and get its mass, the bill of materials and simulations right.
section: mech
order: 17
new: true
where: In a part studio, right-click a part in the parts list and choose Assign material
keywords: [material, materials, custom material, density, mass, weight, steel, aluminium, petg, asa, tpu, pom, peek, nylon, carbon fibre, soft iron, magnet, silicone, glass, lifepo4, battery, young's modulus, stiffness, yield strength, poisson]
---
A part has a mass once it has a material. The parts list, **Mass properties**, the bill of materials of an assembly, drawings and [simulations](/docs/mech/simulation) all read the same one.

## Give a part a material

Right-click a part in the parts list, or several selected ones, and choose **Assign material…**. You can also pick it beside each part under **Mass properties**.

## A material of your own

Choose **A new material…** at the end of the list.

| Field | What it is for |
|---|---|
| **Name** | Shown in the parts list and the bill of materials. |
| **Density** | In g/cm³. Water is 1, steel 7.85. A value that looks like kg/m³ is refused. |
| **Colour** | How parts of it are drawn when they have no colour of their own. |
| **Young's modulus**, **Poisson's ratio**, **Yield strength** | For simulations, if you know them. Without a stiffness a simulation takes steel's, and says so. |

The material is kept in the part studio, for its other parts and everyone who works in it.

- **A name that is taken** never changes the material that has it. The same name with the same values is that material. With other values the new one goes beside it under a name of its own, such as "Steel (7 g/cm3)".
- **Change its values…** changes one of your own, for every part made of it. The dialog says how many that is. The materials below cannot be changed.

## The materials there are

Typical values at room temperature. For a part that has to hold, use your supplier's data sheet.

| Material | Density, g/cm³ | Young's modulus, GPa | Yield, MPa | |
|---|---|---|---|---|
| Steel | 7.85 | 200 | 250 | Mild steel |
| Stainless steel | 8 | 193 | 215 | 304 |
| Soft iron | 7.87 | 211 | 130 | For magnetic circuits |
| Aluminium 6061 | 2.7 | 68.9 | 276 | T6 |
| Titanium | 4.43 | 113.8 | 880 | Ti-6Al-4V |
| Brass | 8.5 | 97 | 124 | |
| Copper | 8.96 | 117 | 70 | Annealed |
| PLA | 1.24 | 3.5 | 50 | |
| PETG | 1.27 | 2.1 | 50 | |
| ABS | 1.04 | 2.3 | 40 | |
| ASA | 1.07 | 2.2 | 45 | |
| TPU 95A | 1.22 | 0.05 | | Has no yield point |
| Nylon 6 | 1.14 | 2.7 | 60 | |
| Nylon CF (PA6-CF) | 1.17 | 8.6 | 109 | Dry and along the print. Across the layers, or when it is damp, about half the strength |
| Polycarbonate | 1.2 | 2.4 | 62 | |
| POM (acetal) | 1.41 | 2.8 | 65 | |
| PEEK | 1.3 | 4 | 98 | |
| Acrylic | 1.18 | 3.1 | 70 | |
| FR-4 | 1.85 | 22 | 280 | In the plane of the board |
| Rubber | 1.1 | 0.01 | | Has no yield point |
| Silicone rubber | 1.15 | 0.0025 | | 50 Shore A. Has no yield point |
| Glass | 2.5 | 70 | 45 | Soda-lime. Breaks in bending at that stress |
| Oak | 0.75 | 11 | 45 | Along the grain |
| Neodymium magnet | 7.5 | 160 | 78 | Brittle: breaks at that stress |
| LiFePO4 cell (average) | 2.1 | | | The average of a whole prismatic cell with its can. A cylindrical cell is nearer 2.4 |

Printed parts weigh less than these values when they are not filled solid.

> [!note]
> A part studio from before a material was added to this list offers it too. The materials it already holds, and the mass of its parts, stay as they are.

## With the assistant

Ask for a material by any usual name: "mild steel", "6061", "304 stainless", "Delrin". The answer says which one was taken. A name that could be another alloy or grade, such as "spring steel" or "cast iron", is not guessed: the assistant is told the nearest ones and how to define its own.

Or give the values: "make the housing PETG-CF, 1.3 g/cm³, 4.5 GPa".
