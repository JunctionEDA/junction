---
title: HDI boards
summary: Plan the build-up layers and sequential lamination, set the microvia limits and via-in-pad rule, and check that every via can be made.
section: design
order: 8
new: true
where: Place → HDI Setup...
keywords: [hdi, microvia, blind via, buried via, laser drill, sequential lamination, build-up, any-layer, elic, via in pad, ipc-2226, ipc-4761, stacked, staggered]
---
An HDI board is pressed in steps. A core is laminated first, then build-up layers are added one at a time on each side, and each is reached with laser-drilled microvias. A blind or buried via can only be drilled through a stack that exists at some step of that process.

KiCad draws through, blind/buried and micro vias, but it does not know how the board is pressed. **HDI Setup** adds that, and the DRC then tells you which vias cannot be made.

## Set up the structure

1. Set the layer count and dielectrics in **Board Setup > Physical Stackup**. Mark the center laminate's dielectric as *core* and the rest as *prepreg*.
2. Choose **Place > HDI Setup...**.
3. Pick **Build-up layers** per side. On a 6-layer board, 2 gives a *2+2+2* structure. Turn on **Any-layer** for an ELIC board, where every layer pair is a microvia layer.
4. Enter your fabricator's limits: laser drill range, the deepest dielectric the laser reaches, the aspect ratio (depth : drill), whether stacked microvias are allowed, and how many lamination cycles they offer.
5. Choose the **via in pad** rule.
6. Click **OK**. The settings are kept in the project file. KiCad ignores them, so the board still opens there.

## What the dialog shows

- The structure and its IPC-2226 type: Type I (microvias one layer deep), Type II (adds buried vias), Type III (two or more microvia layers on a side), or any-layer.
- The **presses** of the sequential lamination, with the sub-stack after each one.
- The mechanical drill spans and laser layer pairs the structure allows.
- Every via span on the board, how many vias use it, and after which press it is drilled. A span that no press allows is shown in red.
- The vias in pads and the stacked microvia columns, and a list of the problems. Click a problem to highlight its via.

## The HDI checks

These run with the DRC whenever the project has HDI settings. Each can be turned off in **Board Setup > Violation Severity** like any other check.

| Check | What it finds |
| --- | --- |
| `hdi_span_not_laminable` | A blind or buried via whose span no press ends at. It would need another lamination. |
| `hdi_microvia_outside_buildup` | A microvia between two core layers, where no laser can drill. |
| `hdi_microvia_drill` | A microvia drill outside the laser's range. |
| `hdi_microvia_aspect` | A microvia too deep for its drill, or through more dielectric than the laser reaches. |
| `hdi_stacked_microvia` | Stacked microvias where you asked for staggered, or a stack deeper than allowed. |
| `hdi_via_in_pad` | A via in an SMD pad that is not filled, or filled and capped, as the rule asks. |
| `hdi_lamination_cycles` | The structure needs more presses than the fabricator offers. |

## Via in pad

A via in a pad wicks solder away from the joint unless it is filled and plated over (IPC-4761 type VII). Choose **Filled and capped**, **Filled**, **Allowed as drilled** or **Forbidden**. Microvias count as filled when **Microvias are copper filled** is on, because HDI fabricators plate them shut.

**Fill and cap vias in pads** marks every via in a pad as filled (and capped) in one step that you can undo. The fabrication outputs then carry it.

## From the AI and Python

The `hdi` MCP tool has `report`, `check`, `set` (for example `{"build_up": 2, "stacked": "staggered"}`) and `fix_via_in_pad`. `run_checks` includes the HDI checks.
