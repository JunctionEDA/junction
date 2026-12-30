// Node test for motion studies (web/domains/assembly/document/motion.ts, core/track.ts, tracks/mate.ts,
// model/motion.ts): the item as two people edit it, easing, what a delete and a restructuring do to it, and the
// player: a study's parts at a moment, the same however it is reached, through gears, linkages and whole turns,
// and what happens when a mate will not go where a key wants it.
// Run: node server/static/tests/assembly-motion.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { load } = require("./cad-load");
const M = load("domains/assembly/solver/math.ts");
const FR = load("domains/assembly/solver/frames.ts");
const G = load("domains/assembly/generated/page.ts");
const T = load("domains/assembly/generated/tracks.ts");
const P = load("domains/assembly/model/problem.ts");
const E = load("domains/assembly/document/edits.ts");
const X = load("domains/assembly/document/extras.ts");
const F = load("domains/assembly/document/format.ts");
const FX = load("domains/assembly/model/flexible.ts");
const MO = load("domains/assembly/document/motion.ts");
const RUN = load("domains/assembly/model/motion.ts");
const D = load("shared/itemdoc/itemdoc.ts");

const mate = (type) => G.MATES.find((m) => m.type === type);
const frame = (o, z = [0, 0, 1], extra = {}) => ({ ...FR.frameFromAxis(o, z), ...extra });
const near = (a, b, eps = 1e-6, what = "") => assert.ok(Math.abs(a - b) <= eps, `${what} ${a} is not ${b}`);
const nearV = (a, b, eps = 1e-6, what = "") => a.forEach((v, i) => near(v, b[i], eps, `${what}[${i}]`));
const rad = (d) => (d * Math.PI) / 180;
const GEOM = { frame: (inst, ref) => (inst.frames && inst.frames[ref.name]) || null };
const at = (x, y, z, deg = 0) => { const c = Math.cos(rad(deg)), s = Math.sin(rad(deg)); return [c, -s, 0, x, s, c, 0, y, 0, 0, 1, z]; };
const inst = (id, name, t, frames, extra = {}) => ({ id, type: "instance", name, order: id, source: { kind: "part", docId: "d", body: id }, transform: t || F.IDENTITY.slice(), frames, ...extra });
const docOf = (items) => D.newItemDoc("assembly", [{ id: "assembly", type: "assembly", units: "mm" }, ...items]);
const apply = (doc, changes) => { D.applyChanges(doc, changes); return doc; };
const ref = (i, n) => ({ instance: i, ref: { kind: "face", body: i, name: n } });
const join = (doc, id, type, name, a, b, params = {}) => apply(doc, E.addMate(doc, { mateType: type, name, a, b, params: { ...mate(type).defaults(), ...params } }, id).changes);
/** a study with these tracks: { mate, key, keys: [[t, value, ease?], …], off? } */
function study(doc, tracks, o = {}) {
  const made = MO.addMotion(doc, o); apply(doc, made.changes);
  const ids = tracks.map((x) => { const r = MO.addTrack(doc, made.item.id, { track: { kind: "mate", mate: x.mate, key: x.key || "angle", ...(x.off ? { off: true } : {}) }, keys: x.keys.map(([t, value, ease]) => ({ t, value, ease })) }); apply(doc, r.changes); return r.track; });
  return { get: () => doc.items.get(made.item.id), id: made.item.id, ids };
}
const problemOf = (doc, extras = {}) => P.buildProblem(F.instancesOf(doc), F.matesOf(doc), new Map(), G.MATES, GEOM, undefined, { relations: X.relationsOf(doc), patterns: X.patternsOf(doc), rigids: X.rigidsOf(doc), ...extras });
function runOf(doc, item, extras) {
  const p = problemOf(doc, extras), now = P.measureMates(p, new Map(p.bodies.map((b) => [b.id, b.pose])));
  return new RUN.MotionRun(item, p, T.TRACKS, RUN.trackContext(doc, (m) => now.get(m)));
}
const valueAt = (run, t, m, key = "angle") => run.values(run.at(t)).get(m)[key];
const poseGap = (a, b) => Math.max(...Array.from(a).map(([id, p]) => M.poseDistance(p, b.get(id))));

/** a door on a hinge, and a rack the door's pinion drives */
function door(params = {}, slide = {}) {
  const doc = docOf([
    inst("base", "Base", at(0, 0, 0), { h: frame([0, 0, 0]), s: frame([0, 40, 0], [1, 0, 0]) }, { fixed: true }),
    inst("door", "Door", at(0, 0, 0), { c: frame([0, 0, 0]) }), inst("bar", "Bar", at(0, 40, 0), { c: frame([0, 0, 0], [1, 0, 0]) }),
  ]);
  join(doc, "hinge", "revolute", "Hinge", ref("base", "h"), ref("door", "c"), params);
  join(doc, "slide", "slider", "Slide", ref("base", "s"), ref("bar", "c"), slide);
  return doc;
}

test("a study: tracks and keys by id, added, changed, moved and removed, and the study grows with its keys", () => {
  const doc = door();
  const s = study(doc, [{ mate: "hinge", keys: [[0, 0], [2, 90, "smooth"]] }]);
  let m = s.get();
  assert.equal(m.name, "Motion study 1"); assert.equal(m.duration, 4); assert.ok(MO.isMotion(m));
  assert.deepEqual(MO.keysOf(m.tracks[s.ids[0]]).map((k) => [k.key.t, k.key.value, k.key.ease]), [[0, 0, undefined], [2, 90, "smooth"]]);
  // a key past the end makes it longer; one at the time of another takes its place
  let r = MO.setKey(doc, s.id, s.ids[0], { t: 6, value: 45 }); apply(doc, r.changes);
  assert.equal(s.get().duration, 6);
  r = MO.setKey(doc, s.id, s.ids[0], { t: 2.0002, value: 80 }); apply(doc, r.changes);
  let keys = MO.keysOf(s.get().tracks[s.ids[0]]);
  assert.deepEqual(keys.map((k) => [k.key.t, k.key.value]), [[0, 0], [2, 80], [6, 45]]); assert.equal(keys[1].key.ease, "smooth", "its easing stays");
  // moved in time, eased back to steady, moved onto another key's time
  apply(doc, MO.setKey(doc, s.id, s.ids[0], { key: keys[2].id, t: 3, ease: "linear" }).changes);
  apply(doc, MO.setKey(doc, s.id, s.ids[0], { key: keys[0].id, t: 3 }).changes);
  keys = MO.keysOf(s.get().tracks[s.ids[0]]);
  assert.deepEqual(keys.map((k) => [k.key.t, k.key.value]), [[2, 80], [3, 0]]);
  apply(doc, MO.removeKeys(doc, s.id, s.ids[0], [keys[1].id]));
  assert.equal(MO.keysOf(s.get().tracks[s.ids[0]]).length, 1);
  // tracks: another, put first, muted, taken out
  const t2 = MO.addTrack(doc, s.id, { track: { kind: "mate", mate: "slide", key: "distance" }, keys: [{ t: 0, value: 0 }, { t: 1, value: 10 }] }); apply(doc, t2.changes);
  apply(doc, MO.moveTrack(doc, s.id, t2.track, s.ids[0]));
  assert.deepEqual(MO.tracksOf(s.get()).map((x) => x.track.mate), ["slide", "hinge"]);
  apply(doc, MO.muteTrack(doc, s.id, t2.track, true)); assert.equal(s.get().tracks[t2.track].off, true);
  apply(doc, MO.muteTrack(doc, s.id, t2.track, false)); assert.equal("off" in s.get().tracks[t2.track], false);
  // slower as a whole, a copy, repeat
  apply(doc, MO.stretchMotion(doc, s.id, 12));
  assert.equal(s.get().duration, 12); assert.deepEqual(MO.keysOf(s.get().tracks[t2.track]).map((k) => k.key.t), [0, 2]);
  apply(doc, MO.updateMotion(doc, s.id, { repeat: "back", duration: 5 })); assert.equal(s.get().repeat, "back"); assert.equal(s.get().duration, 5);
  apply(doc, MO.updateMotion(doc, s.id, { repeat: null })); assert.equal("repeat" in s.get(), false);
  const c = MO.copyMotion(doc, s.id); apply(doc, c.changes);
  assert.deepEqual(MO.motionsOf(doc).map((x) => x.name), ["Motion study 1", "Motion study 2"]); assert.deepEqual(doc.items.get(c.item.id).tracks, s.get().tracks);
  apply(doc, MO.removeTrack(doc, s.id, t2.track)); assert.equal(MO.tracksOf(s.get()).length, 1);
  // it survives the file, and a document that has one is read by the parts that do not know it
  const round = D.parseItemDoc(D.serializeItemDoc(doc), "assembly");
  assert.deepEqual(round.items.get(s.id), s.get()); assert.equal(F.matesOf(round).length, 2);
});

test("two people work on one study: keys and tracks both add are all there", () => {
  const doc = door(), s = study(doc, [{ mate: "hinge", keys: [[0, 0]] }]);
  const a = D.parseItemDoc(D.serializeItemDoc(doc), "assembly"), b = D.parseItemDoc(D.serializeItemDoc(doc), "assembly");
  const one = MO.setKey(a, s.id, s.ids[0], { t: 1, value: 30 }).changes, two = [...MO.setKey(b, s.id, s.ids[0], { t: 2, value: 60 }).changes, ...MO.addTrack(b, s.id, { track: { kind: "mate", mate: "slide", key: "distance" }, keys: [{ t: 0, value: 0 }] }).changes];
  for (const list of [one, two]) apply(doc, list);
  assert.deepEqual(MO.keysOf(s.get().tracks[s.ids[0]]).map((k) => k.key.value), [0, 30, 60]); assert.equal(MO.tracksOf(s.get()).length, 2);
});

test("easing, holding before the first key and after the last, and the clock at the end", () => {
  const track = (keys) => ({ kind: "mate", order: "a", keys: Object.fromEntries(keys.map(([t, value, ease], i) => ["k" + i, { t, value, ...(ease ? { ease } : {}) }])) });
  const v = (keys, t) => MO.trackValue(track(keys), t);
  assert.equal(v([[1, 10], [3, 30]], 0), 10); assert.equal(v([[1, 10], [3, 30]], 2), 20); assert.equal(v([[1, 10], [3, 30]], 9), 30);
  assert.equal(v([[0, 0], [2, 100, "smooth"]], 1), 50); assert.equal(v([[0, 0], [2, 100, "smooth"]], 0.5), 15.625);
  assert.equal(v([[0, 0], [2, 100, "in"]], 1), 25); assert.equal(v([[0, 0], [2, 100, "out"]], 1), 75);
  assert.equal(v([[0, 0], [2, 100, "hold"]], 1.999), 0); assert.equal(v([[0, 0], [2, 100, "hold"]], 2), 100);
  assert.equal(v([], 1), undefined);
  assert.deepEqual(MO.EASES.map((e) => e.id), ["linear", "smooth", "in", "out", "hold"]);
  const m = (repeat) => ({ type: "motion", duration: 4, tracks: {}, ...(repeat ? { repeat } : {}) });
  assert.deepEqual(RUN.playhead(m(), 3), { t: 3, done: false }); assert.deepEqual(RUN.playhead(m(), 9), { t: 4, done: true });
  assert.deepEqual(RUN.playhead(m("loop"), 9), { t: 1, done: false }); assert.deepEqual(RUN.playhead(m("back"), 5), { t: 3, done: false }); assert.deepEqual(RUN.playhead(m("back"), 9), { t: 1, done: false });
});

test("what goes with a delete: a mate's track, an instance's mates' tracks; a new id is followed", () => {
  const doc = door(), s = study(doc, [{ mate: "hinge", keys: [[0, 0]] }, { mate: "slide", key: "distance", keys: [[0, 0]] }]);
  apply(doc, MO.addTrack(doc, s.id, { track: { kind: "fade", instances: ["door", "bar"] }, keys: [{ t: 0, value: 1 }] }).changes);
  apply(doc, MO.followInMotions(doc, (id) => ({ hinge: "sub/hinge", door: "sub" })[id]));
  assert.deepEqual(MO.tracksOf(s.get()).map((x) => x.track.mate || x.track.instances), ["sub/hinge", "slide", ["sub", "bar"]]);
  apply(doc, MO.followInMotions(doc, (id) => ({ "sub/hinge": "hinge", sub: ["door", "bar"] })[id]));
  assert.deepEqual(MO.tracksOf(s.get())[2].track.instances, ["door", "bar"], "an instance taken apart is its parts, each once");
  apply(doc, E.deleteItems(doc, ["door"]));   // its hinge goes with it
  assert.deepEqual(MO.tracksOf(s.get()).map((x) => x.track.mate || x.track.instances), ["slide", ["bar"]]);
  apply(doc, E.deleteItems(doc, ["bar"]));
  assert.equal(MO.tracksOf(s.get()).length, 0, "an empty list has nothing to fade");
  apply(doc, E.deleteItems(doc, [s.id])); assert.equal(MO.motionsOf(doc).length, 0);
});

test("the Mate track: what it offers, how it reads and what it says of a value", () => {
  const doc = door({ limits: true, angleMin: -10, angleMax: 110 }), kind = T.TRACKS.find((k) => k.kind === "mate"), s = study(doc, []);
  const ctx = RUN.trackContext(doc, () => ({ angle: 0, distance: 5 }));
  const offers = kind.offers(ctx, s.get());
  assert.deepEqual(offers.map((o) => [o.label, o.track.mate, o.track.key, o.keys.map((k) => [k.t, k.value])]), [["Hinge", "hinge", "angle", [[0, 0], [4, 110]]], ["Slide", "slide", "distance", [[0, 5], [4, 55]]]]);
  const r = MO.addTrack(doc, s.id, offers[0]); apply(doc, r.changes);
  assert.deepEqual(kind.offers(ctx, s.get()).map((o) => o.label), ["Slide"], "what is in the study is not offered again");
  const track = s.get().tracks[r.track];
  assert.equal(kind.label(track, ctx), "Hinge"); assert.equal(kind.describe(33.33333, track, ctx), "33.333°"); assert.deepEqual(kind.input(track, ctx), { unit: "deg", min: -10, max: 110, step: 1 });
  assert.equal(kind.label({ ...track, mate: "gone" }, ctx), "");
  assert.deepEqual(kind.read(45, track, ctx), { value: 45 }); assert.match(kind.read(170, track, ctx), /outside the mate's own limits \(-10° to 110°\)/); assert.match(kind.read("open", track, ctx), /is a number/);
});

test("a hinge through a study: eased, held, and back; the rest of the assembly stays", () => {
  const doc = door(), s = study(doc, [{ mate: "hinge", keys: [[0, 0], [2, 90, "smooth"], [3, 90], [4, 30]] }]), run = runOf(doc, s.get());
  for (const [t, want] of [[0, 0], [0.5, 90 * 0.15625], [1, 45], [2, 90], [2.5, 90], [3.5, 60], [4, 30], [9, 30]]) near(valueAt(run, t, "hinge"), want, 1e-4, `at ${t} s:`);
  near(run.at(1).poses.get("bar").p[1], 40); assert.deepEqual(run.at(1).stopped, []);
  assert.deepEqual(F.instancesOf(doc).find((i) => i.id === "door").transform, at(0, 0, 0), "the document is as it was");
  // muted, or of a kind nobody knows: nothing moves
  apply(doc, MO.muteTrack(doc, s.id, s.ids[0], true)); near(valueAt(runOf(doc, s.get()), 2, "hinge"), 0);
  const odd = study(doc, []); apply(doc, MO.addTrack(doc, odd.id, { track: { kind: "from-the-future", mate: "hinge" }, keys: [{ t: 0, value: { a: 1 } }] }).changes);
  near(valueAt(runOf(doc, odd.get()), 2, "hinge"), 0);
});

test("a study starts from its own first key, wherever the assembly was left, and a jump gets there", () => {
  const doc = door(); apply(doc, E.setTransforms(doc, new Map([["door", at(0, 0, 0, 170)]])));
  const s = study(doc, [{ mate: "hinge", keys: [[0, -170], [1, 0], [2, 175, "hold"]] }]), run = runOf(doc, s.get());
  near(valueAt(run, 0, "hinge"), -170, 1e-4, "20° the short way round, not 340° back:"); near(valueAt(run, 0.5, "hinge"), -85, 1e-4);
  near(valueAt(run, 1.99, "hinge"), 0, 1e-4); near(valueAt(run, 2, "hinge"), 175, 1e-4);
});

test("a gear train: the driven wheel turns many times, and a moment is the same however it is reached", () => {
  const doc = docOf([
    inst("base", "Base", at(0, 0, 0), { h1: frame([0, 0, 0]), h2: frame([30, 0, 0]), s: frame([0, 60, 0], [1, 0, 0]) }, { fixed: true }),
    inst("big", "Big", at(0, 0, 0), { c: frame([0, 0, 0]) }), inst("small", "Small", at(30, 0, 0), { c: frame([0, 0, 0]) }), inst("bar", "Bar", at(0, 60, 0), { c: frame([0, 0, 0], [1, 0, 0]) }),
  ]);
  join(doc, "m1", "revolute", "Slow", ref("base", "h1"), ref("big", "c")); join(doc, "m2", "revolute", "Fast", ref("base", "h2"), ref("small", "c")); join(doc, "m3", "slider", "Rack", ref("base", "s"), ref("bar", "c"));
  apply(doc, X.addRelation(doc, { relationType: "gear", title: "Gear", a: { mate: "m2", key: "angle" }, b: { mate: "m1", key: "angle" }, params: { ratio: 5, reverse: true } }).changes);
  apply(doc, X.addRelation(doc, { relationType: "rack", title: "Rack", a: { mate: "m3", key: "distance" }, b: { mate: "m1", key: "angle" }, params: { travel: 36, reverse: false } }).changes);
  const s = study(doc, [{ mate: "m1", keys: [[0, 0], [4, 720]] }]), run = runOf(doc, s.get());
  near(valueAt(run, 4, "m1"), 720, 1e-3, "counted through its turns:"); near(valueAt(run, 4, "m3", "distance"), 72, 1e-3, "two turns of 36 mm:");
  for (const t of [0.37, 1.234, 3.999]) {
    const small = valueAt(run, t, "m2"), want = -5 * 180 * t;
    near(Math.cos(rad(small - want)), 1, 1e-8, `the small wheel at ${t} s`); near(valueAt(run, t, "m3", "distance"), 18 * t, 1e-3);
  }
  // played to in frames of 1/24 s, scrubbed back and forth, or asked for alone: to the last digit the same
  const played = runOf(doc, s.get()); for (let k = 0; k <= 60; k++) played.at(k / 24);
  const scrubbed = runOf(doc, s.get()); for (const t of [3.7, 0.2, 3.1, 1.9]) scrubbed.at(t);
  const alone = runOf(doc, s.get());
  for (const t of [2.5, 1.777]) { const want = alone.at(t).poses; assert.equal(poseGap(want, played.at(t).poses), 0); assert.equal(poseGap(want, scrubbed.at(t).poses), 0); }
});

test("a four-bar linkage keeps the way it is closed through whole turns of its crank", () => {
  // ground 100, crank 30, coupler 90, rocker 70: a crank that goes right round; closed with the rocker's pin above
  const pin = (x, y) => frame([x, y, 0]), g = 100, a = 30, b = 90, c = 70;
  const close = (deg) => { const px = a * Math.cos(rad(deg)), py = a * Math.sin(rad(deg)), dx = g - px, dy = -py, d = Math.hypot(dx, dy), u = (b * b - c * c + d * d) / (2 * d), h = Math.sqrt(b * b - u * u); return [px + (u * dx) / d - (h * -dy) / d * -1 * -1, py + (u * dy) / d + (h * dx) / d]; };
  const [qx, qy] = close(0);
  const doc = docOf([
    inst("base", "Ground", at(0, 0, 0), { o: pin(0, 0), g: pin(g, 0) }, { fixed: true }), inst("crank", "Crank", at(0, 0, 0), { o: pin(0, 0), e: pin(a, 0) }),
    inst("coupler", "Coupler", at(a, 0, 0, (Math.atan2(qy, qx - a) * 180) / Math.PI), { o: pin(0, 0), e: pin(b, 0) }), inst("rocker", "Rocker", at(g, 0, 0, (Math.atan2(qy, qx - g) * 180) / Math.PI), { o: pin(0, 0), e: pin(c, 0) }),
  ]);
  join(doc, "j1", "revolute", "Crank pin", ref("base", "o"), ref("crank", "o")); join(doc, "j2", "revolute", "Pin A", ref("crank", "e"), ref("coupler", "o")); join(doc, "j3", "revolute", "Pin B", ref("rocker", "e"), ref("coupler", "e")); join(doc, "j4", "revolute", "Rocker pin", ref("base", "g"), ref("rocker", "o"));
  const s = study(doc, [{ mate: "j1", keys: [[0, 0], [2, 1080]] }]), run = runOf(doc, s.get());
  for (let k = 0; k <= 40; k++) {
    const m = run.at(k / 20), tip = M.applyPose(m.poses.get("rocker"), [c, 0, 0]);
    assert.deepEqual(m.stopped, []); assert.ok(tip[1] > 20, `the rocker's pin stays above the ground link (${tip[1].toFixed(2)} at ${k / 20} s)`);
    nearV(M.applyPose(m.poses.get("coupler"), [b, 0, 0]), tip, 1e-4, "closed");
  }
  nearV(M.applyPose(run.at(2).poses.get("rocker"), [c, 0, 0]), [qx, qy, 0], 1e-3, "back where it began after three turns");
});

test("a value the mates stop goes as far as it can, says what is in its way, and goes on when it may", () => {
  // the rack the hinge drives has 30 mm of travel, 60 mm a turn: the hinge stops at 180°
  const doc = door({}, { limits: true, distanceMin: 0, distanceMax: 30 });
  apply(doc, X.addRelation(doc, { relationType: "rack", title: "Rack", a: { mate: "slide", key: "distance" }, b: { mate: "hinge", key: "angle" }, params: { travel: 60, reverse: false } }).changes);
  const s = study(doc, [{ mate: "hinge", keys: [[0, 0], [2, 240], [4, 60]] }]), run = runOf(doc, s.get());
  near(valueAt(run, 1, "hinge"), 120, 1e-3); assert.deepEqual(run.at(1).stopped, []);
  const m = run.at(1.8);   // wanted at 216°
  near(run.values(m).get("hinge").angle, 180, 0.01); near(run.values(m).get("slide").distance, 30, 2e-3);
  assert.equal(m.stopped.length, 1); assert.deepEqual(m.stopped[0].by, ["slide"]); near(m.stopped[0].wanted, 216, 1e-6); near(m.stopped[0].reached, 180, 0.01);
  near(valueAt(run, 2.3, "hinge"), 180, 0.01, "wanted at 213°, on its way back:"); near(valueAt(run, 3, "hinge"), 150, 1e-3, "and moving again:"); near(valueAt(run, 4, "hinge"), 60, 1e-3);
  const [stop, ...more] = run.stops(); assert.deepEqual(more, []); assert.equal(stop.mate, "hinge"); near(stop.from, 1.5, 0.1); near(stop.to, 2.67, 0.1);
  // a key beyond the mate's own limit: it stays at the limit and names itself
  const own = door({ limits: true, angleMin: 0, angleMax: 70 }), o = study(own, [{ mate: "hinge", keys: [[0, 0], [1, 140]] }]), r = runOf(own, o.get());
  near(valueAt(r, 0.25, "hinge"), 35, 1e-4); near(valueAt(r, 1, "hinge"), 70, 1e-4); assert.deepEqual(r.at(1).stopped, [{ mate: "hinge", key: "angle", wanted: 140, reached: 70, by: ["hinge"] }]);
});

test("one value stopped, the others go on; a second one in the way lets it through later", () => {
  const doc = door({}, { limits: true, distanceMin: 0, distanceMax: 30 });
  apply(doc, D.applyChanges ? [D.addedChange(inst("lid", "Lid", at(0, 0, 80), { c: frame([0, 0, 0]) }))] : []);
  apply(doc, [{ id: "base", kind: "MODIFIED", typeName: "instance", props: [{ path: ["frames", "top"], value: frame([0, 0, 80]) }] }]);
  join(doc, "top", "revolute", "Lid hinge", ref("base", "top"), ref("lid", "c"));
  apply(doc, X.addRelation(doc, { relationType: "rack", title: "Rack", a: { mate: "slide", key: "distance" }, b: { mate: "hinge", key: "angle" }, params: { travel: 60, reverse: false } }).changes);
  const s = study(doc, [{ mate: "hinge", keys: [[0, 0], [2, 360]] }, { mate: "top", keys: [[0, 0], [2, -100]] }]), run = runOf(doc, s.get());
  const v = run.values(run.at(2)); near(v.get("hinge").angle, 180, 0.01); near(v.get("top").angle, -100, 1e-3);
  assert.deepEqual(run.at(2).stopped.map((x) => x.mate), ["hinge"]); near(valueAt(run, 1.5, "top"), -75, 1e-3);
});

test("limits wider than a turn: a knob of three turns is counted, and stops at the end of the third", () => {
  const doc = door({ limits: true, angleMin: 0, angleMax: 1080 }), s = study(doc, [{ mate: "hinge", keys: [[0, 720], [1, 1200]] }]), run = runOf(doc, s.get());
  near(valueAt(run, 0, "hinge"), 720, 1e-3); near(valueAt(run, 0.5, "hinge"), 960, 1e-3); near(valueAt(run, 1, "hinge"), 1080, 1e-3); assert.equal(run.at(1).stopped[0].by[0], "hinge");
});

test("a mate in conflict is left out, so the rest of the study still plays", () => {
  const doc = door(); join(doc, "bad", "fastened", "Fastened", ref("base", "h"), ref("bar", "c"));
  const s = study(doc, [{ mate: "hinge", keys: [[0, 0], [1, 50]] }]), p = problemOf(doc), solved = P.solveProblem(p, { analyze: true });
  const off = new Set(Array.from(solved.mates).filter(([, i]) => i.state === "conflict").map(([id]) => id)); assert.deepEqual(Array.from(off), ["bad"]);
  const run = new RUN.MotionRun(s.get(), p, T.TRACKS, RUN.trackContext(doc, () => undefined), off);
  near(valueAt(run, 1, "hinge"), 50, 1e-4);
});

test("a mate inside a flexible sub-assembly is offered by its path and driven from the parent's study", () => {
  const sub = door(), top = docOf([{ id: "H", type: "instance", name: "Hinge unit", order: "a", source: { kind: "assembly", docId: "dSub" }, transform: at(0, 0, 0), fixed: true, flexible: true }]);
  const provider = (i) => (i.source.docId === "dSub" ? FX.flexChildOf(sub, GEOM) : null), docs = (id) => (id === "dSub" ? sub : null);
  const ctx = RUN.trackContext(top, () => undefined, docs);
  assert.deepEqual(ctx.mates().map((m) => [m.id, m.name]), [["H/hinge", "Hinge unit/Hinge"], ["H/slide", "Hinge unit/Slide"]]);
  const s = study(top, [{ mate: "H/hinge", keys: [[0, 0], [1, 60]] }]);
  const p = P.buildProblem(F.instancesOf(top), F.matesOf(top), new Map(), G.MATES, GEOM, undefined, { flexible: provider });
  const run = new RUN.MotionRun(s.get(), p, T.TRACKS, ctx);
  near(valueAt(run, 0.5, "H/hinge"), 30, 1e-4); near(M.qlog(run.at(1).poses.get("H/door").q)[2], rad(60), 1e-6);
  apply(top, E.deleteItems(top, ["H"])); assert.equal(MO.tracksOf(s.get()).length, 0, "deleting the instance takes the track of its inner mate");
});

test("Move to sub-assembly and Dissolve: the study drives the same hinge, inside and out again", () => {
  const doc = door(), s = study(doc, [{ mate: "hinge", keys: [[0, 0], [1, 60]] }]);
  apply(doc, MO.addTrack(doc, s.id, { track: { kind: "fade", instances: ["door"] }, keys: [{ t: 0, value: 1 }] }).changes);
  const moved = FX.moveToSubassembly(doc, ["base", "door", "bar"], "Unit"), sub = D.newItemDoc("assembly", [{ id: "assembly", type: "assembly", units: "mm" }, ...moved.items]);
  apply(doc, moved.changes("dSub"));
  assert.deepEqual(MO.tracksOf(s.get()).map((x) => x.track.mate || x.track.instances), [moved.instance + "/hinge", [moved.instance]]);
  const ctx = RUN.trackContext(doc, () => undefined, () => sub), kind = T.TRACKS.find((k) => k.kind === "mate");
  assert.equal(kind.label(s.get().tracks[s.ids[0]], ctx), "Unit/Hinge");
  const out = FX.dissolveSubassembly(doc, moved.instance, sub); apply(doc, out.changes);
  const now = MO.tracksOf(s.get()), hinge = F.matesOf(doc).find((m) => m.name === "Hinge");
  assert.equal(now[0].track.mate, hinge.id); assert.deepEqual(now[1].track.instances, F.instancesOf(doc).map((i) => i.id));
  near(valueAt(runOf(doc, s.get()), 1, hinge.id), 60, 1e-4);
});

test("a study of 150 parts plays faster than it is watched", () => {
  const items = [inst("base", "Base", at(0, 0, 0), Object.fromEntries(Array.from({ length: 150 }, (_, i) => ["h" + i, frame([i * 10, 0, 0])])), { fixed: true })], doc = docOf(items);
  for (let i = 0; i < 150; i++) apply(doc, [D.addedChange(inst("w" + i, "Wheel " + i, at(i * 10, 0, 0), { c: frame([0, 0, 0]) }))]);
  for (let i = 0; i < 150; i++) join(doc, "m" + i, "revolute", "Hinge " + i, ref("base", "h" + i), ref("w" + i, "c"));
  const s = study(doc, Array.from({ length: 20 }, (_, i) => ({ mate: "m" + i, keys: [[0, 0], [2, 180 + i]] }))), run = runOf(doc, s.get());
  const t0 = performance.now(); for (let k = 0; k <= 48; k++) run.at(k / 24); const ms = performance.now() - t0;
  assert.ok(ms < 2000, `two seconds of it took ${Math.round(ms)} ms`);
});
