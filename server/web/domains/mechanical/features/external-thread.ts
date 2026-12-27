// external-thread.ts — the External thread feature: a standard thread on a shaft, boss or pipe end.  Pick the
// round face; the size is the standard one of that diameter, or the one chosen, from the same tables as the
// Hole feature (features/_hole-standards.ts): ISO metric coarse and fine, UNC, UNF, NPT and BSPP (G).
//
// The thread is cosmetic (a light helix curve, this feature's reference curve), modelled (real helical faces,
// kernel/ops/cf-hw-thread.ts, as the library's Thread feature makes) or not drawn; in every case the face
// carries the thread's data (designation, pitch, length, class: THREAD_EXTRA, read by the `thread-attributes`
// service), so a drawing or an export can say what it is.
//
// Names: a cosmetic thread changes no face.  A modelled one names its faces `<id>:crest`, `<id>:root`,
// `<id>:flank`, `<id>:flank-back`, `<id>:start`, `<id>:end`; the rest of the body keeps its names.
import { defineFeature, type ParamField } from "../core/feature";
import { add, scale, type GeomRef } from "../core/geometry";
import type { EvalContext } from "../kernel/types";
import { cylinderOf } from "../kernel/ops/cf-hw";
import { threadEnds, threadOn } from "../kernel/ops/cf-hw-thread";
import { cosmeticThread } from "../kernel/ops/hole-place";
import { setCurve } from "../kernel/ops/curves";
import { form60 } from "./_cf-hw";
import { fmt, HOLE_SERIES, HOLE_SERIES_IDS, THREAD_EXTRA, threadCallout, type StdSize, type ThreadAttribute, type ThreadStore } from "./_hole-standards";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface ExternalThreadParams {
  [key: string]: any;
  face: GeomRef | null;
  /** "iso", "isoFine", "unc", "unf", "npt", "bspp" or "custom" */
  series: string;
  /** custom: the pitch (the major diameter is the cylinder's) */
  pitch: number;
  full: boolean; length: number; flip: boolean;
  threadClass: string;
  threadStyle: "cosmetic" | "modelled" | "none";
  leftHand: boolean;
  /** modelled: a 45° chamfer at the start, as deep as the thread */
  leadIn: boolean;
}

const sizeFields: ParamField[] = HOLE_SERIES_IDS.map((s): ParamField => ({
  key: `size_${s}`, label: "Size", kind: "enum", options: [{ value: "auto", label: "Fit the diameter" }, ...HOLE_SERIES[s].sizes.map((z) => ({ value: z.id, label: z.id }))], visible: (p) => p.series === s,
}));

export default defineFeature<ExternalThreadParams>({
  type: "external-thread",
  title: "External thread",
  hint: "A standard thread on a shaft or boss: cosmetic or modelled, with its designation, pitch and class kept on the face",
  keywords: "thread external male screw bolt shaft metric iso unc unf npt bspp pipe cosmetic modelled callout",
  icon: '<path class="f" d="M8 3h8v18H8z"/><path d="M8 3h8M8 21h8M8 3v18M16 3v18"/><path d="M8 8l8-2.5M8 12l8-2.5M8 16l8-2.5"/><path class="d t" d="M5.5 3v18M18.5 3v18"/>',
  toolbarOrder: 37, toolbarSection: "modify", toolbarKeep: 40,
  defaults: () => ({
    face: null, series: "iso", ...Object.fromEntries(HOLE_SERIES_IDS.map((s) => [`size_${s}`, "auto"])), pitch: 1.5, full: true, length: 10, flip: false,
    threadClass: "", threadStyle: "cosmetic", leftHand: false, leadIn: true,
  }) as ExternalThreadParams,
  schema: [
    { key: "face", label: "Cylinder", kind: "refs", of: ["face"], single: true, hint: "The round face of a shaft, a boss or a pipe's end, at the thread's major diameter." },
    { key: "series", label: "Standard", kind: "enum", options: [...HOLE_SERIES_IDS.map((s) => ({ value: s, label: HOLE_SERIES[s].label.replace("Pipe tap ", "Pipe thread ") })), { value: "custom", label: "Custom" }] },
    ...sizeFields,
    { key: "pitch", label: "Pitch", kind: "number", unit: "mm", min: 0.05, step: 0.25, visible: (p) => p.series === "custom" },
    { key: "full", label: "Whole length", kind: "boolean" },
    { key: "length", label: "Length", kind: "number", unit: "mm", min: 0.1, step: 1, visible: (p) => !p.full },
    { key: "flip", label: "Start at the other end", kind: "boolean" },
    { key: "threadClass", label: "Thread class", kind: "text", hint: "Empty for the standard's own: 6g (metric), 2A (unified).", visible: (p) => p.series !== "npt" },
    { key: "threadStyle", label: "Thread shown", kind: "enum", options: [{ value: "cosmetic", label: "Cosmetic" }, { value: "modelled", label: "Modelled" }, { value: "none", label: "Not drawn" }], hint: "Cosmetic: a light helix curve. Modelled: real helical faces (slower, for printing). Either way the face carries the thread's data." },
    { key: "leftHand", label: "Left-handed", kind: "boolean" },
    { key: "leadIn", label: "Chamfered start", kind: "boolean", visible: (p) => p.threadStyle === "modelled" },
  ],

  evaluate(ctx: EvalContext, p: ExternalThreadParams) {
    const id = ctx.feature.id;
    const cyl = cylinderOf(ctx, p.face, "the round face of a shaft");
    if (cyl.hole) throw ctx.fail("That is a hole, not a shaft. Use Hole with Tapped for a thread in a hole.");
    const d = cyl.radius * 2;
    let size: StdSize | null = null, designation: string, pitch: number, cls = String(p.threadClass || "").trim(), taper = 0;
    if (p.series === "custom") {
      pitch = Number(p.pitch);
      if (!(pitch > 0)) throw ctx.fail("The pitch must be more than zero.");
      designation = `∅${fmt(d)}×${fmt(pitch)}`;
    } else {
      const series = HOLE_SERIES[p.series];
      if (!series) throw ctx.fail("Pick a thread standard.");
      const want = p[`size_${p.series}`];
      if (want && want !== "auto") {
        size = series.sizes.find((z) => z.id === want) || null;
        if (!size) throw ctx.fail(`The ${series.label} table has no ${want}.`);
        if (Math.abs(size.d - d) > Math.max(0.3, 0.05 * size.d)) ctx.warn(`${size.designation} has a major diameter of ${fmt(size.d)} mm; the cylinder is ${fmt(d)} mm.`);
      } else {
        size = series.sizes.reduce((a, b) => (Math.abs(b.d - d) < Math.abs(a.d - d) ? b : a));
        if (Math.abs(size.d - d) > Math.max(0.15, 0.04 * d)) throw ctx.fail(`No ${series.label} size has a diameter near ${fmt(d)} mm. Pick a size, or Custom.`);
      }
      designation = size.designation; pitch = size.pitch; taper = size.taper || 0;
      if (!cls || p.series === "npt") cls = series.externalClass;
    }
    const span = cyl.hi - cyl.lo;
    const wanted = p.full ? (size && size.pipeLength ? Math.min(span, size.pipeLength) : span) : Number(p.length);
    if (!(wanted > 0)) throw ctx.fail("The thread's length must be more than zero.");
    if (wanted > span + 1e-6) ctx.warn(`The cylinder is ${fmt(span)} mm long: the thread stops at its end.`);
    const length = Math.min(wanted, span);
    const ends = threadEnds(ctx, cyl, !!p.flip, length);
    const from = add(cyl.origin, scale(cyl.dir, ends.fromHi ? cyl.hi : cyl.lo)), along = ends.fromHi ? scale(cyl.dir, -1) : cyl.dir;
    const style = p.threadStyle || "cosmetic";
    const whole = length >= span - 1e-6;
    const callout = threadCallout(designation, cls, whole ? null : length).replace("THRU", "").trim();
    const attr: ThreadAttribute = {
      feature: id, key: id, face: style === "modelled" ? `${id}:crest` : cyl.name, internal: false, designation, standard: p.series, major: size ? size.d : d, pitch, class: cls,
      depth: whole ? null : length, modelled: style === "modelled", hand: p.leftHand ? "left" : "right", at: from, dir: along, callout,
    };
    if (size && HOLE_SERIES[p.series] && (HOLE_SERIES[p.series].unified || HOLE_SERIES[p.series].pipe)) attr.tpi = Math.round((25.4 / pitch) * 100) / 100;
    if (style === "modelled") {
      const form = form60(pitch);
      // the thread never adds stock: it is cut into the cylinder as it is, its crests at the cylinder's surface
      threadOn(ctx, cyl, {
        pitch, starts: 1, left: !!p.leftHand, depth: form.depth, majorFlat: form.majorFlat, minorFlat: form.minorFlat,
        major: cyl.radius - (taper ? taper * length : 0), taper, length, fromHi: ends.fromHi,
        leadIn: p.leadIn !== false ? form.depth : 0, runout: ends.fades ? pitch : 0,
      });
    } else if (style === "cosmetic") {
      // drawn like an edge of the part (hidden behind it): a hair outside the shaft, so the straight pieces the
      // curve is drawn with do not dip under its surface
      const curve = cosmeticThread(ctx, from, along, cyl.x, cyl.radius * 1.015, pitch, length, !!p.leftHand, !whole);
      if (curve.length) setCurve(ctx, curve, { onSurface: true });
    }
    ctx.setExtra(THREAD_EXTRA, { ...(ctx.extra<ThreadStore>(THREAD_EXTRA) || {}), [id]: attr });
    ctx.info(callout);
  },
});
