// mate.ts — the Mate track of a motion study: one value of a mate through time, a hinge's angle or the distance a
// slide has gone.  Every other mate and relation holds while it moves, so one track turns a whole gear train.
//
// A key's value is what the mate's own dialog shows: degrees or millimetres.  Angles go straight from one number to
// the next, so 0 to 720 is two turns.
import { defineTrack, driveKey, type TrackContext, type TrackInput, type TrackMate, type TrackOffer } from "../core/track";
import { durationOf, tracksOf, type MotionTrack } from "../document/motion";
import { MATES } from "../generated/mates";
import type { MateValue } from "../solver/types";

const valuesOf = (m: TrackMate | undefined): readonly MateValue[] => (m && MATES.find((d) => d.type === m.mateType)?.solve?.values) || [];
const mateOf = (track: MotionTrack, ctx: TrackContext): TrackMate | undefined => ctx.mates().find((m) => m.id === track.mate);
const valueOf = (track: MotionTrack, ctx: TrackContext): MateValue | undefined => valuesOf(mateOf(track, ctx)).find((v) => v.key === track.key);
const tidy = (v: number): number => Math.round(v * 1000) / 1000 || 0;
const unitOf = (v: MateValue | undefined): string => (v && v.unit === "mm" ? " mm" : "°");

/** What a mate lets a value be, in its own unit; null where it is open. */
export function limitsOf(m: TrackMate | undefined, key: string): { min: number | null; max: number | null } {
  const p = m?.params || {}, at = (k: string): number | null => { const v = p[key + k]; return p.limits && typeof v === "number" && Number.isFinite(v) ? v : null; };
  const min = at("Min"), max = at("Max");
  return min !== null && max !== null && min > max ? { min: max, max: min } : { min, max };
}

/** Where a new track goes from where the mate stands: to the limit further off, else a quarter turn or 50 mm on. */
function reach(m: TrackMate, v: MateValue, now: number): number {
  const { min, max } = limitsOf(m, v.key), far = v.unit === "deg" ? 90 : 50;
  if (min !== null && max !== null) return max - now >= now - min ? max : min;
  if (max !== null) return max - now > 1e-6 ? max : now - far;
  if (min !== null) return now - min > 1e-6 ? min : now + far;
  return now + far;
}

export default defineTrack<number>({
  kind: "mate",
  title: "Mate",
  hint: "Move a mate through its range: a hinge's angle, how far a slide goes.",
  order: 10,
  icon: '<circle class="f" cx="7.5" cy="15.5" r="3"/><circle cx="7.5" cy="15.5" r="3"/><path d="M9.6 13.4L18 5"/><path d="M12.5 19a9 9 0 0 0 7.2-8.4"/><path d="M21.6 12.4l-1.9-2.2-2.4 1.7"/>',
  offers(ctx, study): TrackOffer[] {
    const have = new Set(tracksOf(study).filter((t) => t.track.kind === "mate").map((t) => driveKey(t.track.mate || "", t.track.key || "")));
    const out: TrackOffer[] = [], end = durationOf(study);
    for (const m of ctx.mates()) {
      if (m.suppressed) continue;
      const values = valuesOf(m), now = ctx.values(m.id);
      for (const v of values) {
        if (have.has(driveKey(m.id, v.key))) continue;
        const from = tidy(now?.[v.key] ?? 0);
        out.push({ label: values.length > 1 ? `${m.name}: ${v.label.toLowerCase()}` : m.name, track: { kind: "mate", mate: m.id, key: v.key }, keys: [{ t: 0, value: from }, { t: end, value: tidy(reach(m, v, from)), ease: "smooth" }] });
      }
    }
    return out;
  },
  label(track, ctx): string {
    const m = mateOf(track, ctx), values = valuesOf(m), v = values.find((x) => x.key === track.key);
    return !m || !v ? "" : values.length > 1 ? `${m.name}: ${v.label.toLowerCase()}` : m.name;
  },
  describe: (value, track, ctx) => `${tidy(Number(value))}${unitOf(valueOf(track, ctx))}`,
  at(value, track, frame): void {
    if (track.mate && track.key && Number.isFinite(value)) frame.drives.set(driveKey(track.mate, track.key), { mate: track.mate, key: track.key, value });
  },
  capture: (assembly, track) => { const v = track.mate && track.key ? assembly.getState().mateInfo[track.mate]?.values[track.key] : undefined; return v === undefined ? null : tidy(v); },
  input(track, ctx): TrackInput | null {
    const v = valueOf(track, ctx);
    if (!v) return null;
    const { min, max } = limitsOf(mateOf(track, ctx), v.key);
    return { unit: v.unit, ...(min !== null ? { min } : {}), ...(max !== null ? { max } : {}), step: v.unit === "deg" ? 1 : 0.5 };
  },
  read(value, track, ctx) {
    if (typeof value !== "number" || !Number.isFinite(value)) return "A mate's value is a number: degrees for an angle, millimetres for a distance.";
    const v = valueOf(track, ctx), { min, max } = limitsOf(mateOf(track, ctx), track.key || "");
    if ((min !== null && value < min - 1e-6) || (max !== null && value > max + 1e-6)) return `${value}${unitOf(v)} is outside the mate's own limits (${min === null ? "no lower limit" : `${min}${unitOf(v)}`} to ${max === null ? "no upper limit" : `${max}${unitOf(v)}`}).`;
    return { value };
  },
});
