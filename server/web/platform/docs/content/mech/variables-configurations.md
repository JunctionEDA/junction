---
title: Project variables, Derived and configurations
summary: Variables shared by every part studio of a project, parts brought in from another part studio that follow it, and one part studio in several variants.
section: mech
order: 8
new: true
where: In a part studio, the Variables and Configurations panels, and Derived in the toolbar
keywords: [variable, project variable, shared, expression, derived, derive, link, configuration, variant, size, table, suppress, option]
---
## Project variables

A **project variable** is defined once and can be used in every part studio of the project. In the **Variables** panel press **Add project variable**, give it a name and a value: a number or an expression such as `2.4 mm`.

- Use it by name in any number field or dimension, like a variable of the part studio.
- Changing it rebuilds every part studio that is open. One that is not open is right the next time it is built.
- A variable of the part studio with the same name hides the project variable there.
- Renaming a project variable is carried into the other project variables. Part studios that used the old name keep their last numbers until you change them.
- Deleting one leaves the features that used it at their last value.

## Derived

**Derived** brings parts, surfaces, sketches and reference geometry from **another part studio of the project** into this one. What it brings follows its source as the source is edited.

| Field | What to enter |
|---|---|
| **From** | The other part studio. |
| **Parts** | Names of the parts, separated by commas. Empty: every part. `none`: no parts. |
| **Surfaces too** | Bring surface bodies as well. |
| **Sketches** | Names of sketches, or `all`. |
| **Planes and connectors** | Names of planes, mate connectors, axes, points or curves, or `all`. |
| **Offset** and **Turn** | Where the copy is placed. |
| **Pinned at edit** | 0 follows the source live. A number pins it to the source as it was after that many edits. |

Parts and sketches are named by typing for now; a picker is coming. If a name is not found, the feature lists the names the source has.

Two part studios that derive from each other are not built: the feature says which documents make the circle. Compare and thumbnails do not yet show derived geometry.

## Configurations

Configurations let one part studio be several variants: sizes, options, left and right.

In the **Configurations** panel add an input:

- **Add list:** named options such as Small, Medium, Large.
- **Add checkbox:** on or off.
- **Add number:** a value in a range, used as a variable in any number field.

A list or checkbox has a table. **Add column** asks what the column drives: type `Extrude 1.depth` for a feature's parameter, `Rib.suppressed` to leave a feature out, a sketch's dimension, or `#variable` for a variable. Then fill in a value for each option. An empty cell leaves the part studio's own value.

The choice at the top of each input is **your own view**: picking Large shows you the large variant and changes nothing for anyone else. **Default** goes back to the default configuration.

Every input is also a variable, so an expression can follow it directly.

### What is not finished

- The column is chosen by typing its target into a plain prompt.
- An assembly instance can use a chosen configuration, but only the assistant can set it for now. The Insert dialog has no chooser yet.
- An assembly's own configurations are not wired in the editor.
