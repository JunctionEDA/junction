// thumbnail.ts — the assembly's picture for the project page, the project's card and the document tabs.
//
// Drawn as the part studio's is (mechanical/thumbnail.ts): the instances where the mates put them, each part
// in the colour the viewport tells it apart by, in an isometric view framed on the assembly, into a render
// target on the viewport's own WebGL context.  Sent through web/platform/documents/thumbnail.ts shortly after
// the assembly settles; only by someone who may edit, and never while parts are still being built, while a
// drag, an exploded view or an animation has the parts somewhere the document does not.
//
// `thumbnailParts` is the pure half (which solids, where, in which colour); the assistant's host draws the same
// list with the software renderer (thumbnail-host.ts).
import { ThumbnailPusher } from "../../platform/documents/thumbnail";
import { drawPlaced, type ThumbnailPart } from "../mechanical/thumbnail";
import type { BodyMesh } from "../mechanical/api";
import type { AssemblyEditor } from "./ui/assembly";

/** An instance as a thumbnail needs it (ui/assembly.ts PlacedInstance has this shape). */
export interface PlacedForThumbnail { item: { id: string; hidden?: boolean; suppressed?: boolean }; pieces: readonly { mesh: BodyMesh; transform: readonly number[] | null }[] }

/** The solids of a thumbnail: every shown instance's pieces where they stand; pieces of one mesh share a colour. */
export function thumbnailParts(placed: readonly PlacedForThumbnail[]): ThumbnailPart[] {
  const shades = new Map<BodyMesh, number>();
  const out: ThumbnailPart[] = [];
  for (const p of placed) {
    if (p.item.hidden || p.item.suppressed) continue;
    for (const piece of p.pieces) {
      if (!piece.mesh || !piece.mesh.indices || !piece.mesh.indices.length) continue;
      let shade = shades.get(piece.mesh);
      if (shade === undefined) { shade = shades.size; shades.set(piece.mesh, shade); }
      out.push({ mesh: piece.mesh, transform: piece.transform, shade });
    }
  }
  return out;
}

const ids = new WeakMap<object, number>();
let nextId = 1;
const idOf = (o: object): number => { let n = ids.get(o); if (!n) { n = nextId++; ids.set(o, n); } return n; };
/** What tells one picture from another: which meshes stand where. */
export function thumbnailKey(parts: readonly ThumbnailPart[]): string {
  return parts.map((p) => `${idOf(p.mesh)}@${p.transform ? p.transform.map((v) => Math.round(v * 1000)).join(",") : ""}`).join("|");
}

/** Keep the assembly's picture on the server current while it is open.  Returns what stops it. */
export function attachThumbnail(assembly: AssemblyEditor): () => void {
  const settled = (): boolean => {
    const s = assembly.getState();
    return s.loaded && s.canEdit && !s.building && !s.exploding && !s.explode && !s.animating && !s.mating && !s.readout
      && s.instances.every((i) => i.suppressed || (s.instanceInfo[i.id] && s.instanceInfo[i.id].status !== "loading"));
  };
  let parts: ThumbnailPart[] = [];
  const pusher = new ThumbnailPusher(
    assembly.host.doc.docId,
    () => {
      if (!settled() || !parts.length) return null;
      const canvas = drawPlaced(assembly.viewport.renderer, parts);
      assembly.viewport.invalidate();          // the render target shared the viewport's context: draw its frame again
      return canvas;
    },
    () => { if (settled()) parts = thumbnailParts(assembly.placed()); return thumbnailKey(parts); },
  );
  let instances: unknown = null, info: unknown = null, building = -1;
  const off = assembly.subscribe(() => {
    const s = assembly.getState();
    if (!s.canEdit) return;
    // the document, a part or where the solver put something changed (not a hover, a selection, a panel)
    if (s.instances === instances && s.instanceInfo === info && s.building === building) return;
    instances = s.instances; info = s.instanceInfo; building = s.building;
    if (s.instances.length) pusher.dirty();
  });
  (assembly as unknown as { thumbnail?: ThumbnailPusher }).thumbnail = pusher;   // for tests: `await assembly.thumbnail.send()`
  return () => { off(); pusher.stop(); };
}
