// Fasten: click a hole, and a screw with its washers and nut goes into it and into every hole like it.
//
// The stack of parts the hole runs through is measured, a standard screw chosen (model/fasten.ts, which the
// assistant's `fasten` edit shares), and the hardware comes from the standard parts the server draws
// (suppliers/), placed where it belongs and fastened to the rims it sits on.
//
// The interaction (ui/FastenPane.tsx draws it in the Properties pane at the top of the right dock):
//   • while a hole is looked for, the one under the pointer shows its stack in the pane and a ghost of the screw
//     that would go in (ui/fasten-ghost.ts), before anything is clicked;
//   • a click takes that hole: size and head are chosen from HARDWARE (a head that size is not made in is
//     greyed), the length from STOCK_LENGTHS, washers and nut are check boxes, and every hole like it
//     (likeStacks) has a ghost too, with its place marked, until Accept places them all;
//   • a click where the parts have no hole offers the Hole features that would make one in each part
//     (offerHoles), written into each part's own part studio.
import { createElement } from "react";
import { applyChanges, type ItemChange, type ItemDoc } from "../../../shared/itemdoc/itemdoc";
import { ItemDocSession } from "../../../shared/itemdoc/sync";
import { PART_STUDIO_KIND, type Vec3 } from "../../mechanical/api";
import { planEdits } from "../../mechanical/mcp/model";
import { pickGeometry } from "../../mechanical/mcp/select";
import holeFeature from "../../mechanical/features/hole";
import pointFeature from "../../mechanical/features/point";
import { defineAssemblyTool } from "../core/tool";
import { addMate, insertInstances, setTransforms } from "../document/edits";
import { HARDWARE, STOCK_LENGTHS, likeStacks, sizeForHole, sizeForTapDrill, measureStack, offerHoles, planFasten, proposeFastener, type FastenOptions, type FastenPart, type FastenPiece, type FastenProposal, type FastenStack, type HeadType, type HoleOffer } from "../model/fasten";
import type { MateFrame } from "../solver/types";
import { searchModels } from "../suppliers/api";
import { placeModel } from "../suppliers/place";
import type { AssemblyEditor } from "../ui/assembly";
import { fastenGhosts } from "../ui/fasten-ghost";
import { FastenPane } from "../ui/FastenPane";
import type { AssemblyPick } from "../viewport/scene";

export const HEADS: { value: HeadType; label: string }[] = [{ value: "socket", label: "Socket" }, { value: "button", label: "Button" }, { value: "hex", label: "Hex" }, { value: "flat", label: "Flat" }];
export { HARDWARE, STOCK_LENGTHS };

const partsOf = (a: AssemblyEditor): FastenPart[] => a.placed().flatMap((p) => (p.status === "ready" ? p.pieces.map((piece) => ({ instance: p.item.id, name: p.item.name, body: piece.id, mesh: piece.mesh, transform: piece.transform, fixed: !!p.item.fixed })) : []));

/** What the person chose in the pane: the size and head as chosen, a length of 0 to have it chosen. */
export interface FastenChoice { size: string; head: HeadType; length: number; washer: boolean; nut: boolean; nut_washer: boolean; all: boolean }
/** Holes to add where the parts have none: along the line through the click, into the face. */
export interface FastenOffer { point: Vec3; direction: Vec3; size: string; tapped: boolean; offers: HoleOffer[]; why: string; busy: boolean }
export interface FastenUi {
  /** "pick": looking for a hole; "fasten": a hole is chosen; "offer": there was no hole where it was clicked */
  phase: "pick" | "fasten" | "offer";
  /** the stack under the pointer while looking, or the chosen one */
  stack: FastenStack | null;
  /** why there is no stack under the pointer */
  hoverWhy: string;
  choice: FastenChoice | null;
  proposal: FastenProposal | null;
  why: string;
  like: FastenStack[];
  offer: FastenOffer | null;
  busy: boolean;
}
const ui = new WeakMap<AssemblyEditor, FastenUi>();
export const fastenUi = (a: AssemblyEditor): FastenUi | null => ui.get(a) || null;
function put(a: AssemblyEditor, patch: Partial<FastenUi>): void {
  const was = ui.get(a); if (!was) return;
  ui.set(a, { ...was, ...patch });
  a.paneChanged();
}

const optionsOf = (c: FastenChoice, tapped: boolean): FastenOptions => ({ size: c.size, head: c.head, washer: c.washer, ...(tapped ? {} : { nut: c.nut, nut_washer: c.nut && c.nut_washer }), ...(c.length > 0 ? { length: c.length } : {}) });

/** A frame standing at a stack's head end, its Z out of the hole: where a hole like it is marked. */
function siteFrame(s: FastenStack): MateFrame {
  const z: Vec3 = [-s.into[0], -s.into[1], -s.into[2]];
  const t: Vec3 = Math.abs(z[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const x0: Vec3 = [t[1] * z[2] - t[2] * z[1], t[2] * z[0] - t[0] * z[2], t[0] * z[1] - t[1] * z[0]], l = Math.hypot(x0[0], x0[1], x0[2]) || 1;
  const x: Vec3 = [x0[0] / l, x0[1] / l, x0[2] / l], y: Vec3 = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
  return { o: s.origin, x, y, z, surface: "circle" };
}

/** Draw what the pane says: the ghost of the hardware in the stack (and in every hole like it), the like holes marked. */
function preview(a: AssemblyEditor): void {
  const u = ui.get(a);
  if (!u || !u.stack || !u.proposal) { a.setToolGhost([]); a.setToolMarks([]); return; }
  const stacks = [u.stack, ...(u.phase === "fasten" && u.choice?.all !== false ? u.like : [])];
  const plan = planFasten(partsOf(a), stacks, u.proposal);
  a.setToolGhost(fastenGhosts(plan.pieces, u.proposal));
  a.setToolMarks(u.phase === "fasten" ? u.like.map(siteFrame) : []);
}

/** Choose the hardware again from the pane's choice (or, with none yet, propose it and make that the choice). */
function choose(a: AssemblyEditor, patch: Partial<FastenChoice> | null): void {
  const u = ui.get(a); if (!u || !u.stack) return;
  let choice = u.choice;
  if (!choice || !patch) {
    const first = proposeFastener(u.stack), p = first.proposal;
    // with nothing proposed the form still offers every size: the one whose tap drill or clearance the hole is, to start from
    const d = u.stack.layers[0].diameter, stack = u.stack;
    const guesses = [sizeForTapDrill(d), sizeForHole(d)?.hw, ...HARDWARE.slice().reverse().filter((h) => h.d < d + 1e-6)].filter((h): h is NonNullable<typeof h> => !!h);
    const fits = guesses.map((h) => proposeFastener(stack, { size: h.size }).proposal).find((x) => !!x) || null, q = p || fits;
    choice = q ? { size: q.size, head: q.head, length: 0, washer: !!q.washer, nut: !!q.nut, nut_washer: !!q.nut_washer, all: true }
      : { size: (guesses[0] || HARDWARE[0]).size, head: "socket", length: 0, washer: false, nut: false, nut_washer: false, all: true };
  }
  if (patch) {
    choice = { ...choice, ...patch };
    // a head that size is not made with goes back to a socket head
    const hw = HARDWARE.find((h) => h.size === choice!.size);
    if (hw && !hw.head[choice.head]) choice = { ...choice, head: "socket" };
    if (patch.size || patch.head) choice = { ...choice, length: patch.length ?? 0 };
  }
  const tapped = !!proposeFastener(u.stack).proposal?.tapped;
  const got = proposeFastener(u.stack, optionsOf(choice, tapped));
  put(a, { choice, proposal: got.proposal, why: got.proposal ? "" : got.why || "No screw fits that hole." });
  preview(a);
}

/** The hole under the pointer (its wall says which; anything else, the nearest hole), or why there is none. */
function stackAt(a: AssemblyEditor, pick: AssemblyPick): { stack: FastenStack | null; why: string } {
  const parts = partsOf(a);
  let got = pick.kind === "face" ? measureStack(parts, { instance: pick.instance, face: pick.name, near: pick.point }) : { stack: null as FastenStack | null, why: "" };
  if (!got.stack) got = measureStack(parts, { point: pick.point });
  if (!got.stack) return { stack: null, why: got.why || "There is no round hole there" };
  if (got.stack.occupied) return { stack: null, why: "Something already sits in that hole" };
  return { stack: got.stack, why: "" };
}

let hoverKey = "";
/** Look for a hole: the pane follows the pointer until a hole (or a place for one) is clicked. */
function lookForHole(a: AssemblyEditor): void {
  hoverKey = "";
  a.pick("Fasten: click a hole (its wall or its rim), on the side the screw's head goes", (pick, frame) => {
    const got = stackAt(a, pick);
    if (got.stack) {
      put(a, { phase: "fasten", stack: got.stack, like: likeStacks(partsOf(a), got.stack), offer: null, hoverWhy: "" });
      choose(a, null);
      return false;
    }
    // no hole there: offer to make one, into the face that was clicked
    if (pick.kind !== "face") { a.host.toast(`${got.why}. Click the wall or the rim of a hole, or a flat face where one should go.`, 4000); return true; }
    const direction: Vec3 = [-frame.z[0], -frame.z[1], -frame.z[2]];
    const size = ui.get(a)?.choice?.size || "M3";
    put(a, { phase: "offer", stack: null, proposal: null, offer: offerFor(a, pick.point, direction, size, true), hoverWhy: "" });
    preview(a);
    return false;
  }, {
    hover: (pick) => {
      const key = pick ? `${pick.instance}|${pick.kind}|${pick.name}` : "";
      if (key === hoverKey) return;
      hoverKey = key;
      const u = ui.get(a); if (!u || u.phase !== "pick") return;
      if (!pick) { put(a, { stack: null, proposal: null, hoverWhy: "" }); preview(a); return; }
      const got = stackAt(a, pick);
      const p = got.stack ? proposeFastener(got.stack).proposal : null;
      put(a, { stack: got.stack, proposal: p, hoverWhy: got.stack ? "" : got.why });
      preview(a);
    },
  });
}

function offerFor(a: AssemblyEditor, point: Vec3, direction: Vec3, size: string, tapped: boolean): FastenOffer {
  const got = offerHoles(partsOf(a), point, direction, size, { tapped });
  return { point, direction, size, tapped, offers: got.offers, why: got.offers.length ? "" : got.why || "No part lies on that line", busy: false };
}

// ---------------------------------------------------------------- what the pane calls

export const fasten = {
  setChoice(a: AssemblyEditor, patch: Partial<FastenChoice>): void { choose(a, patch); },
  /** Pick the hole again. */
  repick(a: AssemblyEditor): void { put(a, { phase: "pick", stack: null, proposal: null, choice: ui.get(a)?.choice || null, like: [], offer: null, why: "" }); preview(a); lookForHole(a); },
  setOffer(a: AssemblyEditor, patch: { size?: string; tapped?: boolean }): void {
    const o = ui.get(a)?.offer; if (!o) return;
    put(a, { offer: offerFor(a, o.point, o.direction, patch.size ?? o.size, patch.tapped ?? o.tapped) });
  },
  /** Place the hardware in the chosen hole and, unless turned off, in every hole like it. */
  accept(a: AssemblyEditor): void {
    const u = ui.get(a);
    if (!u || u.busy) return;
    if (u.phase === "offer") { void addHoles(a); return; }
    if (!u.stack || !u.proposal || !u.choice) return;
    const parts = partsOf(a), p = u.proposal;
    const plan = planFasten(parts, [u.stack, ...(u.choice.all ? u.like : [])], p);
    if (plan.problems.length) { a.host.toast(plan.problems.join(" "), 6000); return; }
    put(a, { busy: true });
    place(a, plan.pieces).then(
      (n) => { a.host.toast(`${p.screw}${p.nut ? " with nut" : ""} in ${plan.sites.length} hole${plan.sites.length === 1 ? "" : "s"}: ${n} parts placed and fastened.${p.notes.length ? " " + p.notes.join(" ") : ""}`, 5000); a.closePane(); },
      (e) => { put(a, { busy: false }); a.host.toast(e instanceof Error ? e.message : String(e), 8000); },
    );
  },
  cancel(a: AssemblyEditor): void { a.closePane(); },
};

/** Start Fasten: its form in the Properties pane, looking for a hole. */
export function startFasten(a: AssemblyEditor): void {
  ui.set(a, { phase: "pick", stack: null, hoverWhy: "", choice: null, proposal: null, why: "", like: [], offer: null, busy: false });
  a.setPane({
    id: "fasten", title: "Fasten", render: (x) => createElement(FastenPane, { assembly: x }),
    close: () => { ui.delete(a); hoverKey = ""; a.setToolGhost([]); a.setToolMarks([]); if (a.getState().picking) a.pick(null); },
  });
  lookForHole(a);
}

// ---------------------------------------------------------------- placing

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

/** Write the offered Hole features into each part's own part studio (one session per studio, closed once sent). */
async function addHoles(a: AssemblyEditor): Promise<void> {
  const u = ui.get(a), o = u?.offer;
  if (!o || !o.offers.length) return;
  put(a, { offer: { ...o, busy: true } });
  const byDoc = new Map<string, HoleOffer[]>();
  for (const off of o.offers) {
    const inst = a.getState().instances.find((i) => i.id === off.instance);
    if (!inst || inst.source.kind !== "part") { a.host.toast(`${off.name} is not a part of a part studio: its hole is left out.`, 5000); continue; }
    byDoc.set(inst.source.docId, [...(byDoc.get(inst.source.docId) || []), off]);
  }
  const done: string[] = [], failed: string[] = [];
  for (const [docId, offers] of byDoc) {
    try { await editStudio(a, docId, offers.flatMap((x, i) => renamed(x.edits, `_${i + 1}`))); done.push(...offers.map((x) => x.name)); }
    catch (e) { failed.push(`${offers.map((x) => x.name).join(", ")}: ${e instanceof Error ? e.message : String(e)}`); }
  }
  if (done.length) a.host.toast(`${o.size} holes added to ${done.join(", ")}. Once ${done.length === 1 ? "it is" : "they are"} rebuilt, click the hole to fasten it.`, 6000);
  if (failed.length) a.host.toast(`The holes could not be added: ${failed.join("; ")}`, 8000);
  if (!ui.get(a)) return;
  if (done.length) fasten.repick(a); else put(a, { offer: { ...o, busy: false } });
}
/** Several offers for one studio: their "$ref" names kept apart. */
function renamed(edits: readonly { [k: string]: unknown }[], tag: string): { [k: string]: unknown }[] {
  return JSON.parse(JSON.stringify(edits).replace(/fasten_pt_(\d+)/g, `fasten_pt_$1${tag}`));
}

function editStudio(a: AssemblyEditor, docId: string, edits: unknown[]): Promise<void> {
  return new Promise((resolve, reject) => {
    let started = false, settled = false;
    const finish = (err?: Error) => { if (settled) return; settled = true; clearTimeout(timer); session.close(); if (err) reject(err); else resolve(); };
    const timer = setTimeout(() => finish(new Error("the part studio did not answer")), 20000);
    const session: ItemDocSession = new ItemDocSession({
      docId, signedIn: a.host.signedIn, expectKind: PART_STUDIO_KIND,
      onChange: () => {
        if (started || !session.doc) return;
        started = true;
        const plan = planEdits(session.doc, [pointFeature, holeFeature], edits);
        if (plan.problems.length) { finish(new Error(plan.problems.join("; "))); return; }
        if (!session.commit(plan.changes)) { finish(new Error("you may not change that part studio")); return; }
        // closed once the server has the edits
        const wait = () => { if (settled) return; if (!session.unsaved) finish(); else setTimeout(wait, 100); };
        wait();
      },
      onStatus: (st) => { if (st.state === "error") finish(new Error(st.text)); },
    });
    session.start();
  });
}

export default defineAssemblyTool({
  id: "fasten", title: "Fasten", hint: "Click a hole: a screw with its washers and nut goes into it, and into every hole like it.", section: "pattern", menu: "Pattern", order: 35, keep: 51,
  keywords: "screw bolt nut washer fastener hole stack hardware m3 m4 m5 join attach standard",
  icon: '<path class="f" d="M7 3h10v4H7z"/><path d="M7 3h10v4H7z"/><path d="M10 7v12l2 2 2-2V7"/><path class="t" d="M10 10.5h4M10 13.5h4M10 16.5h4"/>',
  disabled: (a) => (a.getState().canEdit ? null : "View-only access"),
  active: (a) => a.getState().pane?.id === "fasten",
  run: (a) => { if (a.getState().pane?.id === "fasten") { a.closePane(); return; } startFasten(a); },
});
