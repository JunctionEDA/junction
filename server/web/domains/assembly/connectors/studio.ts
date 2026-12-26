// studio.ts — the mate connectors a person made IN A PART STUDIO (mechanical/features/mate-connector.ts), offered
// on every instance of the part they sit on.
//
// A mate end that uses one stores `ref: { kind: "connector", body: <the part's body id>, name: <feature id> }`.
// Its frame is worked out here from the feature's parameters and the part's tessellation, the way an implicit
// connector's is (connectors/infer.ts), so it needs no kernel: it is there when the part came from the cache, in
// the tool host and in tests, and it follows the feature when its offset, turn or flip is edited.
//
// The OWNER of a connector is the body its origin names (`params.origin.body`); one whose origin is a datum or a
// sketch point has no owner and is not offered (the assembly has no geometry to hold it to).
import type { ItemDoc, JsonObject } from "../../../shared/itemdoc/itemdoc";
import type { BodyMesh, GeomRef } from "../../mechanical/api";
import { flipped, frameFromAxis, shifted, turned } from "../solver/frames";
import type { MateFrame } from "../solver/types";
import { connectorOf } from "./infer";

export const STUDIO_CONNECTOR = "connector";
export interface StudioConnector { /** the feature's id */ id: string; name: string; /** the body it sits on */ owner: string; origin: GeomRef; between?: GeomRef; flip?: boolean; turn?: number; offset?: [number, number, number] }

const geomRef = (v: unknown): GeomRef | null => {
  const r = v as JsonObject | null;
  return r && typeof r === "object" && typeof r.body === "string" && typeof r.name === "string" && (r.kind === "face" || r.kind === "edge" || r.kind === "vertex") ? (r as unknown as GeomRef) : null;
};

/** The mate connectors of a part studio's document that sit on a body, in the order of the feature list. */
export function studioConnectorsOf(doc: ItemDoc | null): StudioConnector[] {
  const out: (StudioConnector & { order: string })[] = [];
  if (!doc) return out;
  for (const f of doc.items.values()) {
    if (f.type !== "feature" || f.featureType !== "mate-connector" || f.suppressed) continue;
    const p = (f.params || {}) as JsonObject, origin = geomRef(p.origin);
    if (!origin) continue;
    const c: StudioConnector & { order: string } = { id: f.id, name: typeof f.name === "string" && f.name ? f.name : "Mate connector", owner: origin.body, origin, order: typeof f.order === "string" ? f.order : "" };
    const between = geomRef(p.between);
    if (between) c.between = between;
    if (p.flip === true) c.flip = true;
    if (typeof p.turn === "number" && p.turn) c.turn = p.turn;
    const o = [p.x, p.y, p.z].map((v) => (typeof v === "number" && Number.isFinite(v) ? v : 0)) as [number, number, number];
    if (o.some((v) => v)) c.offset = o;
    out.push(c);
  }
  out.sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
  return out.map(({ order: _order, ...c }) => c);
}

/** A studio connector's frame in the part's own space, from the part's meshes (`meshOf`: a body's mesh by its id). */
export function studioConnectorFrame(c: StudioConnector, meshOf: (body: string) => BodyMesh | null): MateFrame | null {
  const mesh = meshOf(c.origin.body);
  let f = mesh ? connectorOf(mesh, c.origin) : null;
  if (!f) return null;
  if (c.between) {
    const m2 = meshOf(c.between.body), g = m2 ? connectorOf(m2, c.between) : null;
    if (!g) return null;
    f = { ...frameFromAxis([(f.o[0] + g.o[0]) / 2, (f.o[1] + g.o[1]) / 2, (f.o[2] + g.o[2]) / 2], f.z, f.x), surface: "point" };
  }
  if (c.flip) f = flipped(f);
  if (c.turn) f = turned(f, (c.turn * Math.PI) / 180);
  if (c.offset) f = shifted(f, c.offset);
  return f;
}

/** What a mate end stores for a studio connector. */
export const studioRef = (c: StudioConnector): GeomRef => ({ kind: STUDIO_CONNECTOR, body: c.owner, name: c.id }) as unknown as GeomRef;
export const isStudioRef = (ref: { kind?: unknown } | null | undefined): boolean => !!ref && ref.kind === STUDIO_CONNECTOR;

/** The studio connectors an instance of a part offers: those owned by the body it shows. */
export const connectorsOfBody = (all: readonly StudioConnector[], body: string): StudioConnector[] => all.filter((c) => c.owner === body);

/** The frame of a mate end that names a studio connector (`ref.name` is the feature id); null when it is gone. */
export function studioFrameOf(all: readonly StudioConnector[] | undefined, ref: Pick<GeomRef, "name">, meshOf: (body: string) => BodyMesh | null): MateFrame | null {
  const c = (all || []).find((x) => x.id === ref.name);
  return c ? studioConnectorFrame(c, meshOf) : null;
}
