// compare/solids.ts — which solids the Compare picture of two versions of an assembly holds, and how each is
// marked.  Pure: the scene (scene.ts) draws them, a test reads them.
import type { PastAssembly } from "../history/past-sources";
import type { Category } from "./diff";
import type { PlacedSolid } from "./scene";

/** The solids of both versions, each in a group "<side>:<mark>:<instance id>" the painter colours and fades. */
export function compareSolids(a: PastAssembly, b: PastAssembly, marks: ReadonlyMap<string, Category>): PlacedSolid[] {
  const out: PlacedSolid[] = [];
  const add = (side: "a" | "b", list: PastAssembly) => {
    for (const i of list.instances) {
      if (i.item.hidden) continue;
      const mark = marks.get(i.item.id) || "same";
      // an instance neither version changed is drawn once
      if (mark === "same" && side === "a") continue;
      if ((mark === "added" && side === "a") || (mark === "removed" && side === "b")) continue;
      for (const p of i.pieces) {
        const t = i.transform, q = p.transform;
        const world = q ? [
          t[0] * q[0] + t[1] * q[4] + t[2] * q[8], t[0] * q[1] + t[1] * q[5] + t[2] * q[9], t[0] * q[2] + t[1] * q[6] + t[2] * q[10], t[0] * q[3] + t[1] * q[7] + t[2] * q[11] + t[3],
          t[4] * q[0] + t[5] * q[4] + t[6] * q[8], t[4] * q[1] + t[5] * q[5] + t[6] * q[9], t[4] * q[2] + t[5] * q[6] + t[6] * q[10], t[4] * q[3] + t[5] * q[7] + t[6] * q[11] + t[7],
          t[8] * q[0] + t[9] * q[4] + t[10] * q[8], t[8] * q[1] + t[9] * q[5] + t[10] * q[9], t[8] * q[2] + t[9] * q[6] + t[10] * q[10], t[8] * q[3] + t[9] * q[7] + t[10] * q[11] + t[11],
        ] : t;
        out.push({ mesh: p.mesh, transform: world, group: `${side}:${mark}:${i.item.id}` });
      }
    }
  };
  add("a", a); add("b", b);
  return out;
}
