---
title: Rule sets and the clearance matrix
summary: Group custom rules into named sets you can switch on and off, and set clearances between every pair of net classes in one grid.
section: design
order: 4
new: true
where: Inspect → Design Rule Sets..., Inspect → Clearance Matrix...
keywords: [design rule sets, rule sets, clearance matrix, net class clearance, custom rules, kicad_dru, altium, high voltage]
---
## Design Rule Sets

**Inspect → Design Rule Sets...** groups the project's custom rules into named sets: one for USB, one for the RF section, one per manufacturer. You can:

![Inspect → Design Rule Sets](design-rule-sets.webp)

- check a single set on its own;
- switch a set off (its rules stay in the file but are skipped, by desktop KiCad too);
- move rules between sets and add new ones.

Each set is a marked block in the `.kicad_dru`, so the file stays a normal KiCad rules file.

## Clearance Matrix

**Inspect → Clearance Matrix...** shows every net class against every other in one grid, the way Altium sets clearances. Fill a cell ("HV to Default: 1.5 mm") and Junction writes the matching custom rule. Empty cells add nothing; the net classes' own clearances apply.

![Inspect → Clearance Matrix](design-clearance-matrix.webp)

In the desktop board editor, **Inspect → Clearance Matrix...** shows the same grid and writes the same rules into the project's `.kicad_dru`, so a matrix set in either app opens in the other. An empty cell shows, greyed, the clearance the two net classes give on their own.

In the desktop board editor, **Inspect → Design Rule Sets...** has the same two lists: the sets with their **On** tick and rule count, and the rules of the set you pick, with **New Set...**, **Rename...**, **Delete** and **Move to**. **Check Set** and **Check Each Set** run KiCad's own DRC with one set's rules at a time and list what each set finds; click a row to go to it. Both apps read and write the sets as the same marked blocks of the `.kicad_dru`.
