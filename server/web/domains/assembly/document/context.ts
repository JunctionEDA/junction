// context.ts — what a part studio sees when one of its parts is edited in the context of an assembly
// ("Edit in context", mechanical features/assembly-context.ts).
//
// The other parts of the assembly, each with the placement that puts it where it stands relative to the part
// being edited: inverse(the edited instance's transform) × (the other's transform).  Sub-assemblies are opened
// (to a depth of 4) and their parts placed through them; a flexible one's parts stand where its `inner` puts
// them.  The placements are read from the stored, solved transforms (format.ts), so this needs no solver.  What
// cannot be shown is said: boards and model files (not parts of a part studio), parts of the same part studio
// as the edited one (they are in it already), sub-assemblies not read.
//
// Pure: the assembly page and the assistant's host both call it with their own way to read a sub-assembly.
import type { ItemDoc } from "../../../shared/itemdoc/itemdoc";
import { invert, multiply } from "../core/transform";
import { configurationOf, instancesOf, transformOf, type InstanceItem, type SourceConfiguration, type Transform } from "./format";

export interface ContextItem {
  /** the instance's path from the top assembly: `<id>` or `<sub-assembly instance id>/<id>` */
  instance: string;
  /** what the assembly calls it ("Lid <1>", "Hinge <1> / Leaf <2>") */
  name: string;
  /** the part studio and the body in it */
  docId: string;
  body: string;
  configuration?: SourceConfiguration;
  /** rows of a 3 × 4 matrix: where the part stands in the edited part's own space */
  matrix: number[];
}
export interface ContextResult { items: ContextItem[]; notes: string[] }

const round = (v: number) => (Math.abs(v) < 1e-12 ? 0 : Math.round(v * 1e9) / 1e9);

/**
 * The context of instance `instanceId` of `doc`: every other part, placed in the edited part's space.
 * `readAssembly` gives a sub-assembly's document, or null when it has not been read.
 */
export function contextItems(doc: ItemDoc, instanceId: string, readAssembly: (docId: string) => ItemDoc | null): ContextResult {
  const all = instancesOf(doc);
  const self = all.find((i) => i.id === instanceId);
  if (!self) throw new Error("That instance is not in the assembly any more.");
  if (self.source.kind !== "part") throw new Error("Only a part can be edited in context: open a sub-assembly, a board or a file by itself.");
  const studio = self.source.docId;
  const toSelf = invert(transformOf(self) as Transform);
  const items: ContextItem[] = [];
  let boards = 0, files = 0, same = 0;
  const unread = new Set<string>();
  /** `flex`: the nearest flexible sub-assembly above, whose `inner` says where the parts inside it stand (keyed by their path below it) */
  type Flex = { path: string; place: Transform; inner: { [p: string]: number[] } } | null;
  const visit = (list: readonly InstanceItem[], place: Transform, path: string, label: string, flex: Flex, chain: readonly string[], depth: number) => {
    for (const i of list) {
      if (i.suppressed || i.hidden) continue;
      if (!path && i.id === self.id) continue;
      const id = path ? `${path}/${i.id}` : i.id;
      const placed = flex ? flex.inner[id.slice(flex.path.length + 1)] : undefined;
      // a part inside a flexible sub-assembly stands where the parent put it, in the flexible instance's space
      const at = Array.isArray(placed) && placed.length === 12 ? multiply(flex!.place, placed as Transform) : multiply(place, transformOf(i) as Transform);
      const name = label ? `${label} / ${i.name}` : i.name;
      if (i.source.kind === "part") {
        if (i.source.docId === studio) { same++; continue; }
        const cfg = configurationOf(i.source);
        items.push({ instance: id, name, docId: i.source.docId, body: i.source.body, ...(cfg ? { configuration: cfg } : {}), matrix: multiply(toSelf, at).map(round) });
      } else if (i.source.kind === "assembly") {
        if (depth >= 4 || chain.includes(i.source.docId)) continue;
        const sub = readAssembly(i.source.docId);
        if (!sub) { unread.add(name); continue; }
        const inner = (i as { flexible?: boolean; inner?: { [p: string]: number[] } }).flexible ? (i as { inner?: { [p: string]: number[] } }).inner : undefined;
        visit(instancesOf(sub), at, id, name, inner && typeof inner === "object" ? { path: id, place: at, inner } : flex, [...chain, i.source.docId], depth + 1);
      } else if (i.source.kind === "board") boards++;
      else files++;
    }
  };
  visit(all, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], "", "", null, [], 0);
  const notes: string[] = [];
  if (same) notes.push(`${same} other instance${same === 1 ? "" : "s"} of this part studio ${same === 1 ? "is" : "are"} not shown: its parts are in it already.`);
  if (boards) notes.push(`${boards} board${boards === 1 ? " is" : "s are"} not shown: add a Board feature to see a board.`);
  if (files) notes.push(`${files} model file${files === 1 ? " is" : "s are"} not shown.`);
  if (unread.size) notes.push(`Sub-assemblies not read yet, so not shown: ${Array.from(unread).join(", ")}.`);
  return { items, notes };
}
