// frame.ts — Frame: sweep a profile along sketch segments or edges, one part per segment.  The profile is a
// standard one from the library (kernel/ops/frame-profiles.ts: tubes, angles, channels, beams, bars and T-slot
// extrusions, metric and inch) or one drawn in a sketch of this part studio (its regions; a sketch brought in
// by Derived counts).  Where two segments meet, the members are mitred, butted (one runs through, the other
// stops square at its side), coped (the other is cut to the outside shape of the one that runs through: a
// saddle on a round tube) or left as they are.  Every member is recorded for Trim, Gusset, End cap and Cut
// list (kernel/ops/frame.ts), with its length, how its ends are cut, its material's density and its tag.
//
// Names: `<member>:start`, `<member>:end` for the end faces, `<member>:side@<angle>:<distance>` for the others,
// by where they lie around the member's axis; `<member>` is `<id>.m<n>`.
import { defineFeature } from "../core/feature";
import { isGeomRef } from "../core/geometry";
import type { EvalContext, Shape } from "../kernel/types";
import { buildMembers, customProfile, FAMILIES, localOf, profileDef, profileFrame, profileHalf, segmentOf, setItems, SIZES, type FrameItem, type MemberOptions, type ProfileDef, type Segment } from "../kernel/ops/frame";
import { LIBRARY, sizeGroup, sizeLabel } from "../kernel/ops/frame-profiles";
import { mframe, minv } from "../kernel/ops/sheetmetal";
import { chainOf, sketchEdge } from "../kernel/ops/sweep-path";
import type { RefTarget } from "./_refs";
import { FRAME_SECTION } from "./_frame";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface FrameParams {
  [key: string]: any;
  path: RefTarget[]; family: string;
  profileSketch: { sketch: string; regions: string[] | null } | null; profileName: string;
  angle: number; mirror: boolean; align: string; corner: "miter" | "butt" | "cope" | "none"; flipCorner: boolean;
  material: "auto" | "steel" | "stainless" | "aluminium"; tag: string;
}

/** g/cm³ */
export const FRAME_DENSITY: { [m: string]: number } = { steel: 7.85, stainless: 8, aluminium: 2.7 };
/** The caption a size sits under in the dialog's list: its standard, and for channels and beams its series (UPN, UPE; IPE, HEA, HEB). */
function groupOf(f: (typeof LIBRARY)[number], s: string): string {
  const std = sizeGroup(f, s) === "inch" ? "Inch" : "Metric", series = f.shape === "channel" || f.shape === "beam" ? /^[A-Z]+/.exec(s)?.[0] : undefined;
  return series ? `${std} · ${series}` : std;
}
/** A family's sizes as a person reads down them: metric before inch, small before large. */
function sizeOptions(family: string): { value: string; label: string }[] {
  const f = LIBRARY.find((x) => x.id === family)!;
  const rank = (s: string): number[] => [sizeGroup(f, s) === "inch" ? 1 : 0, /^(UPE|HEA|S\d)/.test(s) ? 1 : /^HEB/.test(s) ? 2 : 0, ...(f.shape === "tslot" ? [f.sizes[s][0] * f.sizes[s][7], f.sizes[s][0]] : f.sizes[s])];
  const cmp = (a: number[], b: number[]): number => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] || 0) - (b[i] || 0); if (Math.abs(d) > 1e-9) return d; } return 0; };
  return Object.keys(f.sizes).sort((a, b) => cmp(rank(a), rank(b))).map((s) => ({ value: s, label: f.shape === "tslot" || sizeGroup(f, s) === "inch" ? sizeLabel(f, s) : s.replace(/x/g, " × "), group: groupOf(f, s) }));
}

/** The parameter that holds the size of a family's profile (one per family, so each has its own list). */
export const sizeKey = (family: string): string => `size_${family.replace(/-/g, "_")}`;

export const FRAME_ICON = '<path class="f" d="M4 20V5h4v11h12v4z"/><path d="M4 20V5h4v11h12v4zM4 20l4-4"/>';

export default defineFeature<FrameParams>({
  type: "frame",
  title: "Frame",
  icon: FRAME_ICON,
  hint: "Sweep a standard profile, or one drawn in a sketch, along sketch segments or edges, one part per segment",
  keywords: "frame weldment structural member profile tube beam angle channel t-slot extrusion hss pipe custom profile cope miter",
  toolbarSection: FRAME_SECTION, toolbarOrder: 10, toolbarKeep: 60,
  defaults: () => ({ path: [], family: "square-tube", ...Object.fromEntries(FAMILIES.map((f) => [sizeKey(f.id), SIZES[f.id][0]])), profileSketch: null, profileName: "", angle: 0, mirror: false, align: "center", corner: "miter", flipCorner: false, material: "auto", tag: "" }),
  schema: [
    { key: "path", label: "Segments", kind: "refs", of: ["edge"], datums: ["curve"], sketch: true, hint: "Sketch segments (the segments joined to one come too) or edges." },
    { key: "family", label: "Profile", kind: "enum", options: [...FAMILIES.map((f) => ({ value: f.id, label: f.label })), { value: "custom", label: "Custom (from a sketch)" }] },
    ...FAMILIES.map((f) => ({ key: sizeKey(f.id), label: "Size", kind: "enum" as const, options: sizeOptions(f.id), visible: (p: any) => (p.family || "square-tube") === f.id })),
    { key: "profileSketch", label: "Profile sketch", kind: "profile", hint: "The regions of a sketch drawn as the member's cross-section, at full size. Where it stands in the model does not matter: it is centred on its box, or placed by the sketch's origin (Profile position: Sketch origin).", visible: (p) => p.family === "custom" },
    { key: "profileName", label: "Profile name", kind: "text", hint: "What the cut list calls a custom profile (\"Rail 30×20×2\").", visible: (p) => p.family === "custom" },
    { key: "align", label: "Profile position", kind: "enum", options: [...["center", "top", "bottom", "left", "right", "bottom-left", "top-left", "bottom-right", "top-right"].map((v) => ({ value: v, label: v[0].toUpperCase() + v.slice(1).replace("-", " ") })), { value: "origin", label: "Sketch origin (custom profile)" }], hint: "Which point of the profile lies on the path: one of the nine points of its box, or the origin of the sketch a custom profile was drawn in." },
    { key: "angle", label: "Angle", kind: "number", unit: "deg", step: 15, hint: "Turn the profile about the path." },
    { key: "mirror", label: "Mirror profile", kind: "boolean" },
    { key: "corner", label: "Corners", kind: "enum", options: [{ value: "miter", label: "Miter" }, { value: "butt", label: "Butt" }, { value: "cope", label: "Coped butt" }, { value: "none", label: "None" }], hint: "Butt: one member runs through and the other stops square at its side. Coped butt: the other is cut to the outside shape of the one that runs through (a saddle on a round tube)." },
    { key: "flipCorner", label: "Later member runs through", kind: "boolean", hint: "At a butt or coped corner the earlier segment of the path runs through; this makes it the later one.", visible: (p) => p.corner === "butt" || p.corner === "cope" },
    { key: "material", label: "Material", kind: "enum", options: [{ value: "auto", label: "Usual for the profile" }, { value: "steel", label: "Steel (7.85 g/cm³)" }, { value: "stainless", label: "Stainless steel (8.0 g/cm³)" }, { value: "aluminium", label: "Aluminium (2.70 g/cm³)" }], hint: "For the mass in the cut list. Usual: aluminium for T-slot extrusions, steel for the rest." },
    { key: "tag", label: "Tag", kind: "text", hint: "A word of your own for these members (a sub-assembly, a finish, a supplier): printed in the cut list, where members with different tags are listed apart." },
  ],

  evaluate(ctx: EvalContext, p: FrameParams) {
    const k = ctx.k, oc = ctx.oc as any, id = ctx.feature.id;
    const family = p.family || "square-tube";
    let prof: ProfileDef;
    if (family === "custom") {
      if (!p.profileSketch || !p.profileSketch.sketch) throw ctx.fail("Pick the sketch the profile is drawn in.");
      const ps = ctx.sketch(p.profileSketch.sketch), f = ps.frame, want = p.profileSketch.regions;
      const regions = ps.regions.filter((r) => !want || want.includes(r.id));
      if (!regions.length) throw ctx.fail("The profile sketch has no closed region. Draw the member's cross-section as a closed outline.");
      prof = customProfile(k, p.profileSketch.sketch, (p.profileName || "").trim() || "Custom profile", regions.map((r) => r.face), minv(mframe(f.origin, f.x, f.y, f.normal)), FRAME_DENSITY[p.material] || FRAME_DENSITY.steel, ctx.own);
    } else {
      const sizes = SIZES[family] || [];
      const want = p[sizeKey(family)] ?? p.size;
      prof = profileDef(family, sizes.includes(want) ? want : sizes[0]);
      if (FRAME_DENSITY[p.material]) prof = { ...prof, density: FRAME_DENSITY[p.material] };
    }
    const o: MemberOptions = { profile: prof, angle: p.angle || 0, mirror: !!p.mirror, align: p.align || "center", corner: p.corner || "miter", flip: !!p.flipCorner };
    const targets = Array.isArray(p.path) ? p.path : [];
    if (!targets.length) throw ctx.fail("Pick the sketch segments or edges the frame follows.");
    const segs: Segment[] = [];
    const bySketch = new Map<string, string[]>();
    for (const t of targets) {
      if (t.kind === "sketch") { bySketch.set(t.feature, [...(bySketch.get(t.feature) || []), t.entity]); continue; }
      if (t.kind === "datum") {
        const d = ctx.datum(t.feature);
        if (d.kind !== "curve" || !d.shape) throw ctx.fail("A frame follows curves and edges.");
        for (const e of k.sub(d.shape, "edge")) segs.push(segmentOf(k, e, null));
        continue;
      }
      if (isGeomRef(t) && t.kind === "edge") { segs.push(segmentOf(k, ctx.resolve(t).shape, null)); continue; }
      throw ctx.fail("A frame follows curves and edges.");
    }
    for (const [sk, picked] of bySketch) {
      const s = ctx.sketch(sk);
      for (const e of chainOf(s.data, picked)) {
        const edge = sketchEdge(ctx, sk, e);
        if (edge.ShapeType() === oc.TopAbs_ShapeEnum.TopAbs_WIRE) throw ctx.fail("A frame follows lines and arcs: that curve kind is not supported yet.");
        segs.push(segmentOf(k, edge, s.frame.normal));
      }
    }
    if (!segs.length) throw ctx.fail("None of the picked curves is there any more: pick the sketch segments or edges the frame follows again.");
    // closed curves (a circle) are one member of their own
    const members = buildMembers(k, segs, o, ctx.own);
    const items: FrameItem[] = [];
    members.forEach((mb, i) => {
      const pre = `${id}.m${i + 1}`, F = profileFrame(mb.seg, o);
      // An end face is a flat face that faces along the member where it is: at the start it is judged by the
      // direction the member sets off in, at the far end by the direction it arrives in (on a 90° arc those are
      // square to each other, and a mirrored profile's own z runs backwards, so neither end is judged by the start's).
      const s = mb.seg, dot = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      const names = (f: Shape): string => {
        const cw = k.centre(f, "face"), c = localOf(F, cw), fr = k.faceFrame(f as any);
        if (fr) {
          const atStart = s.straight
            ? dot([cw[0] - (s.a[0] + s.b[0]) / 2, cw[1] - (s.a[1] + s.b[1]) / 2, cw[2] - (s.a[2] + s.b[2]) / 2], s.ta) < 0
            : Math.hypot(cw[0] - s.a[0], cw[1] - s.a[1], cw[2] - s.a[2]) <= Math.hypot(cw[0] - s.b[0], cw[1] - s.b[1], cw[2] - s.b[2]);
          if (Math.abs(dot(fr.normal, atStart ? s.ta : s.tb)) > 0.3) return atStart ? `${pre}:start` : `${pre}:end`;
        }
        return `${pre}:side@${Math.round((Math.atan2(c[1], c[0]) * 180) / Math.PI)}:${Math.round(Math.hypot(c[0], c[1]) * 100) / 100}`;
      };
      const body = ctx.addBody(mb.shape, (f) => names(f), { suffix: `m${i + 1}`, name: `${prof.label} (${ctx.feature.name}, ${i + 1})` });
      items.push({ body: body.id, feature: id, kind: "member", label: prof.label, length: mb.length, angles: mb.angles, axis: mb.seg.straight ? [mb.seg.a, mb.seg.b] : undefined, half: profileHalf(prof), ends: mb.ends, density: prof.density, tag: (p.tag || "").trim() || undefined });
    });
    setItems(ctx, items);
  },
});
