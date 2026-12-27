// Fasten: click a hole, and a screw with its washers and nut goes into it and into every hole like it.
//
// The stack of parts the hole runs through is measured, a standard screw chosen (model/fasten.ts, which the
// assistant's `fasten` edit shares), the form shows the choice to change, and the hardware comes from the
// standard parts the server draws (suppliers/), placed where it belongs and fastened to the rims it sits on.
import { applyChanges, type ItemChange, type ItemDoc } from "../../../shared/itemdoc/itemdoc";
import { pickGeometry } from "../../mechanical/mcp/select";
import { defineAssemblyTool } from "../core/tool";
import { addMate, insertInstances, setTransforms } from "../document/edits";
import { HARDWARE, likeStacks, measureStack, planFasten, proposeFastener, type FastenOptions, type FastenPart, type FastenPiece, type FastenStack, type HeadType } from "../model/fasten";
import { searchModels } from "../suppliers/api";
import { placeModel } from "../suppliers/place";
import type { AssemblyEditor } from "../ui/assembly";

const partsOf = (a: AssemblyEditor): FastenPart[] => a.placed().flatMap((p) => (p.status === "ready" ? p.pieces.map((piece) => ({ instance: p.item.id, name: p.item.name, body: piece.id, mesh: piece.mesh, transform: piece.transform, fixed: !!p.item.fixed })) : []));
const HEADS: HeadType[] = ["socket", "button", "hex", "flat"];

/** Bring the hardware in and mate it: one instance per piece where the plan stands it, fastened by its own round edge. */
async function place(a: AssemblyEditor, pieces: readonly FastenPiece[]): Promise<number> {
  // one model per standard part: the first of each is placed by the suppliers' own path (drawn, kept in the project, built)
  const first = new Map<string, string>();
  for (const standard of new Set(pieces.map((p) => p.standard))) {
    const found = await searchModels(standard);
    const hit = found.results.find((h) => h.generated && h.format && !h.upload) || found.results.find((h) => h.format && !h.upload);
    if (!hit) throw new Error(`There is no standard part “${standard}”.`);
    const ids = await placeModel(a, hit, (text) => a.host.toast(text, 2500));
    if (!ids.length) throw new Error(`${standard} could not be placed.`);
    first.set(standard, ids[0]);
  }
  const doc = a.doc;
  if (!doc) return 0;
  // the rest are more instances of the same source; every piece goes where the plan stands it
  const work: ItemDoc = { ...doc, head: { ...doc.head }, items: new Map(doc.items) }, changes: ItemChange[] = [];
  const take = (cs: ItemChange[]): void => { changes.push(...cs); applyChanges(work, cs); };
  const used = new Set<string>(), ids: string[] = [];
  const moved = new Map<string, readonly number[]>();
  for (const p of pieces) {
    const seed = a.getState().instances.find((i) => i.id === first.get(p.standard));
    if (!seed) throw new Error(`${p.standard} is no longer in the assembly.`);
    if (!used.has(seed.id)) { used.add(seed.id); ids.push(seed.id); moved.set(seed.id, p.transform); continue; }
    const made = insertInstances(work, [{ source: seed.source, name: seed.name.replace(/ \d+$/, ""), transform: p.transform }]);
    take(made.changes); ids.push(made.items[0].id);
  }
  take(setTransforms(work, moved));
  const placed = a.placed();
  pieces.forEach((p, n) => {
    const seed = placed.find((x) => x.item.id === first.get(p.standard)), piece = seed && seed.pieces[0];
    if (!piece) return;
    // the round edge of the piece in the plane it seats on, as the catalogue draws it
    let edge = "";
    try { edge = pickGeometry(piece.mesh, "edge", { type: "circle", nearest: [0, 0, p.zl] })[0].name; } catch (e) { return; }
    const made = addMate(work, { mateType: "fastened", name: `${p.standard} in ${a.getState().instances.find((i) => i.id === p.on.instance)?.name || "hole"}`, a: { instance: p.on.instance, ref: { kind: p.on.kind, body: p.on.body, name: p.on.name }, ...(p.on.flip ? { flip: true } : {}) }, b: { instance: ids[n], ref: { kind: "edge", body: piece.id, name: edge } }, params: { offset: p.offset, rotation: 0 } });
    take(made.changes);
  });
  if (a.commit(changes)) a.select(ids);
  return ids.length;
}

function offer(a: AssemblyEditor, stack: FastenStack): void {
  const first = proposeFastener(stack);
  if (!first.proposal) { a.host.toast(first.why || "No screw fits that hole.", 6000); return; }
  const p = first.proposal, more = likeStacks(partsOf(a), stack).length;
  a.ask({
    title: `Fasten: ${p.screw}`,
    acceptLabel: more ? `Fasten ${more + 1} holes` : "Fasten",
    note: [`${stack.layers.map((l) => `${l.name} ⌀${l.diameter}`).join(" + ")}; grip ${p.grip} mm; ${p.tapped ? `${p.engagement} mm of thread engaged` : `${p.fit}`}.`, ...p.notes, ...stack.notes].join(" "),
    fields: [
      { key: "size", label: `Size (${HARDWARE[0].size} to ${HARDWARE[HARDWARE.length - 1].size})`, kind: "text", value: p.size },
      { key: "head", label: `Head (${HEADS.join(", ")})`, kind: "text", value: p.head },
      { key: "length", label: "Length (0: chosen for you)", kind: "number", value: 0, unit: "mm" },
      { key: "washer", label: "Washer under the head", kind: "boolean", value: !!p.washer },
      ...(p.tapped ? [] : [{ key: "nut", label: "Nut", kind: "boolean" as const, value: !!p.nut }, { key: "nut_washer", label: "Washer under the nut", kind: "boolean" as const, value: !!p.nut_washer }]),
      ...(more ? [{ key: "all", label: `Every hole like it (${more} more)`, kind: "boolean" as const, value: true }] : []),
    ],
    accept: (v) => {
      const head = HEADS.find((h) => h === String(v.head || "").trim().toLowerCase());
      const options: FastenOptions = { size: String(v.size || "").trim() || undefined, ...(head ? { head } : {}), washer: v.washer === true, ...(p.tapped ? {} : { nut: v.nut === true, nut_washer: v.nut === true && v.nut_washer === true }), ...(Number(v.length) > 0 ? { length: Number(v.length) } : {}) };
      const parts = partsOf(a), chosen = proposeFastener(stack, options);
      if (!chosen.proposal) { a.host.toast(chosen.why || "No screw fits that hole.", 6000); return; }
      const plan = planFasten(parts, [stack, ...(v.all === false ? [] : likeStacks(parts, stack))], chosen.proposal);
      if (plan.problems.length) { a.host.toast(plan.problems.join(" "), 6000); return; }
      place(a, plan.pieces).then(
        (n) => a.host.toast(`${chosen.proposal!.screw}${chosen.proposal!.nut ? " with nut" : ""} in ${plan.sites.length} hole${plan.sites.length === 1 ? "" : "s"}: ${n} parts placed and fastened.${chosen.proposal!.notes.length ? " " + chosen.proposal!.notes.join(" ") : ""}`, 5000),
        (e) => a.host.toast(e instanceof Error ? e.message : String(e), 8000),
      );
    },
  });
}

export default defineAssemblyTool({
  id: "fasten", title: "Fasten", hint: "Click a hole: a screw with its washers and nut goes into it, and into every hole like it.", section: "pattern", menu: "Pattern", order: 35, keep: 51,
  keywords: "screw bolt nut washer fastener hole stack hardware m3 m4 m5 join attach standard",
  icon: '<path class="f" d="M7 3h10v4H7z"/><path d="M7 3h10v4H7z"/><path d="M10 7v12l2 2 2-2V7"/><path class="t" d="M10 10.5h4M10 13.5h4M10 16.5h4"/>',
  disabled: (a) => (a.getState().canEdit ? null : "View-only access"),
  active: (a) => !!a.getState().picking && a.getState().picking!.prompt.startsWith("Fasten"),
  run: (a) => {
    if (a.getState().picking) { a.pick(null); return; }
    a.pick("Fasten: click a hole (its wall or its rim), on the side the screw's head goes", (pick) => {
      const parts = partsOf(a);
      // the wall of a hole says which hole; anything else is a place, and the hole nearest it is taken
      let got = pick.kind === "face" ? measureStack(parts, { instance: pick.instance, face: pick.name, near: pick.point }) : { stack: null as FastenStack | null, why: "" };
      if (!got.stack) got = measureStack(parts, { point: pick.point });
      if (!got.stack) { a.host.toast(`${got.why || "There is no round hole there"}. Click the wall or the rim of a hole.`, 4000); return true; }
      if (got.stack.occupied) { a.host.toast("Something already sits in that hole.", 4000); return true; }
      a.pick(null);
      offer(a, got.stack);
      return false;
    });
  },
});
