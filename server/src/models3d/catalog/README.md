# The catalogue of standard parts: how to add a family

A family is a kind of part with a table of sizes ("UCP pillow blocks", "T8 lead screws"). Each file here holds one
group of families. `bearing_units.rs` is the example to copy; read it first, then `mod.rs` (what a family is, how a
search is read) and the comments at the top of `draw.rs` (how a part is drawn). `threads.rs` has every screw thread.

## What makes a good part

1. **It fits.** Everything that touches another part is exact: bores, shafts, bolt holes and their spacing, mounting
   faces, overall size, thread sizes. Take these from the standard or a maker's drawing. When a value is a typical one
   and not from a drawing, say so in the part's `note` ("the housing's outline varies by maker").
2. **It is recognised at a glance.** Someone who knows the part should name it from its picture. Model what gives it its
   look (a stepper's chamfered corners, end caps and round boss; a pulley's flanges, teeth and set-screw hub; a fan's
   blades and frame), in its usual colours (`colour`, `paint`). A bare box or tube is not enough where the real part
   has more to it.
3. **It is light.** At most about 30 features and 500 faces, and built in under 3 s; an assembly holds dozens of them.
   Threads are never cut: a stud and the hole for it are both drawn at the thread's nominal diameter. Balls, windings and
   insides that nobody sees are left out, and the note says so.
4. **It is one body.** One `Op::New`, then `Op::Add` and `Op::Cut`. What is added must overlap or share a face with what
   is there (overlap it by 0.01–0.5 mm rather than touching along a line).

## Where a part stands

Millimetres, Z up. These make parts drop into place, so keep to them:

| Part | Origin and direction |
| --- | --- |
| Screw, bolt | axis Z, underside of the head on Z = 0, shank down (−Z), head up; countersunk: top of the head on Z = 0 |
| Nut, washer, ring, bearing, bushing, pulley, gear, coupling, magnet | axis Z, standing on Z = 0 |
| Motor, servo | shaft along +Z, its mounting face on Z = 0, body below, shaft and pilot boss above |
| Rod, lead screw, extrusion, tube, bar, spring | axis Z, from Z = 0 up to its length |
| Block, bracket, carriage, foot, housing | its mounting face on Z = 0, centred on the bolt pattern; a shaft through it runs along Y, a rail along X |
| Rail | lying along X, centred, its underside on Z = 0 |
| Board, module | board flat, underside on Z = 0, centred, parts on top; a stated 3D view from the usual side |

## Writing the family

- `key` is what its ids begin with: short, lower case, never one of `standard.rs`'s, and it can never change later.
- `options` lists what a person chooses, in the order the id's values stand in. Put the most usual value first: the
  picker starts there. A length has the usual lengths and `.free(min, max, "mm")`, so any other can be typed.
  A choice may depend on the ones before it (it is given the values so far).
- `part` returns None for anything that is not a real size (the tests try nonsense). Parse numbers with `value` and
  threads with `threads::thread`, which take one spelling only, so one part has one id.
- `title`: the designation and the noun people use, short, no other part's, no double quote (it names a file):
  `NEMA 17 stepper motor, 48 mm`, `ISO 4762 M5x20`, `GT2 pulley 20T, 5 mm bore, 6 mm belt`.
- `description`: one line with the sizes somebody checks before buying.
- `words`: every word people use for the part, for the filter in the insert dialog and the MCP.
- `find` gets the query already taken apart (`has`, `any`, `after`, `number_with`, `numbers`, `inches`, `screw`,
  `standard`). Return the parts it names, likeliest first, with `EXACT`, `SIZED` or `NAMED`; return nothing when the
  query is about something else (never answer to a lone number or to a word that other parts share). Return at most
  about 12. **A part's own title must find that part first**: the tests check it for every family.
- `samples`: two to four parts the kernel test builds, one of each shape, small ones where size does not matter.
- Real mass matters for anything made of several materials (a motor, a board, a bearing unit): `Draw::mixed(name,
  density, colour)` with the density that gives the catalogue's mass. One material: `Draw::new("steel")`.
- Write a test in the file with ten or so searches the way people type them, and what each must find first.

## Drawing

`Draw` has `prism` (an outline pushed along an axis), `turn` (a half profile spun round an axis), `turn_loop` (the same
with arcs) and `feature` for any of the kernel's own features: timing pulleys, gears, racks, sprockets, chains, belts,
springs, splines, O-rings, knobs, hinges, patterns, fillets and so on. Their parameters are in
`static/tests/cad-mcp-every-feature.test.js`, one working recipe each. With `feature` also call `bounds`, since the
drawing cannot know its size.

- `prism`'s outline is in the other two axes, in order: along Z it is (x, y), along Y (x, z), along X (y, z).
- An outline inside another in the same `prism` is a hole in it (`&[rect(…), circle(bore)]`), which builds in half the
  time of a hole cut afterwards. Outlines of one `prism` must not cross, and a third one inside the hole would be a
  loose piece.
- `picture` sets the outline shown in the results list when the one made by itself (the first shape, from above or from
  the side) does not say what the part is. It is filled even-odd: a loop inside another shows as a hole. To show a boss
  or an edge inside an outline instead, give its loop twice, the second a hair smaller.

## Checking

    cargo test catalog                                             # the shared tests and the family's own
    MODELS3D_WRITE_FIXTURES=1 cargo test fixtures_are_current      # after any change to a drawing
    ONLY=ucp,ucfl SHOW=1 node static/tests/models3d-catalog.test.js   # the real kernel builds the samples
    node scripts/render-parts.mjs static/tests/fixtures/models3d/catalog/ucp.json /tmp/ucp.png iso,front,top

Look at the picture. A part that builds can still be wrong: a boss on the wrong side, a hole that misses, a shape
nobody would recognise.
