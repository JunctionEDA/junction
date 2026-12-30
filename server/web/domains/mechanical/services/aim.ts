// aim.ts — the "aim" service: where something picked in the model is, and which way it points (kernel/ops/aimed.ts),
// for a board part that is being lined up with it (boardmove/).
//
//   await kernel.call("aim", { target: { kind: "face", body, name } })      → { kind: "axis", at: [x, y, z], way: [x, y, z] }
//   target: a face, edge or vertex, a default plane, reference geometry, a sketch curve (features/_refs.ts RefTarget)
import type { Json } from "../../../shared/itemdoc/itemdoc";
import type { RefTarget } from "../features/_refs";
import { defineService } from "../kernel/service";
import { aimedAt } from "../kernel/ops/aimed";

export default defineService({
  name: "aim",
  run(ctx, args) {
    const t = (args as { target?: RefTarget } | null)?.target;
    if (!t || typeof t !== "object") throw ctx.fail("Pick something in the model.");
    return aimedAt(ctx, t) as unknown as Json;
  },
});
