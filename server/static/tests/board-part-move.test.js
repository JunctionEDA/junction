// Node test for moving a board part from the mechanical model (web/domains/pcb/exports/board-move.ts and
// web/domains/mechanical/boardmove): what the move writes into the footprint, what it refuses and what it says
// about the rest of the board, on a small board made here.
// Run: node server/static/tests/board-part-move.test.js   (needs static/kicad-canvas.js and static/pcb-tools.js)
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { load } = require("./cad-load");

require(path.join(__dirname, "..", "kicad-canvas.js"));
require(path.join(__dirname, "..", "pcb-tools.js"));
const C = globalThis.KiCadCanvas;
const G = load("domains/pcb/exports/board-geometry.ts");
const B = load("domains/pcb/exports/board-move.ts");
const L = load("domains/mechanical/board/source.ts");
const P = load("domains/mechanical/boardmove/place.ts");
const F = load("domains/mechanical/board/placement.ts");
const { DEFAULT_PLANES } = load("domains/mechanical/core/geometry.ts");

const near = (a, b, eps = 1e-6, what = "") => assert.ok(Math.abs(a - b) <= eps, `${what} ${a} is not ${b}`);
const nearPt = (a, b, eps = 1e-6, what = "") => { near(a[0], b[0], eps, `${what} x`); near(a[1], b[1], eps, `${what} y`); };

// ---- a 60 × 40 board at (100, 50): J1 at the right edge (its courtyard is not centred on its anchor), R1 left of
// it, R2 locked, C1 in a locked group, U5 on the back, and tracks on two of J1's pads
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const eff = `(effects (font (size 1 1) (thickness 0.15)))`;
const fp = (n, ref, at, layer, { box, pads, extra = "", locked = false }) => {
  const s = layer === "B.Cu" ? "B" : "F";
  return `(footprint "Test:${ref}" ${locked ? "(locked yes) " : ""}(layer "${layer}") (uuid "${uuid(n)}") (at ${at})
  (property "Reference" "${ref}" (at 0 -3 ${at.split(" ")[2] || 0}) (layer "${s}.SilkS") (uuid "${uuid(n + 500)}") ${layer === "B.Cu" ? eff.replace("))", ") (justify mirror))") : eff})
  (attr smd)
  (fp_rect (start ${box[0]} ${box[1]}) (end ${box[2]} ${box[3]}) (stroke (width 0.05) (type default)) (fill no) (layer "${s}.CrtYd") (uuid "${uuid(n + 600)}"))
  ${pads.map(([num, x, y], i) => `(pad "${num}" smd rect (at ${x} ${y}${at.split(" ")[2] ? " " + at.split(" ")[2] : ""}) (size 1 0.6) (layers "${s}.Cu" "${s}.Mask") (net 1 "GND") (uuid "${uuid(n * 100 + i)}"))`).join("\n  ")}
  ${extra})`;
};
const line = (n, x1, y1, x2, y2) => `(gr_line (start ${x1} ${y1}) (end ${x2} ${y2}) (stroke (width 0.1) (type default)) (layer "Edge.Cuts") (uuid "${uuid(n)}"))`;
const track = (n, x1, y1, x2, y2, layer = "F.Cu") => `(segment (start ${x1} ${y1}) (end ${x2} ${y2}) (width 0.25) (layer "${layer}") (net 1) (uuid "${uuid(n)}"))`;
const BOARD = `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6))
 (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user) (7 "B.SilkS" user) (1 "F.Mask" user) (3 "B.Mask" user) (25 "Edge.Cuts" user) (31 "F.CrtYd" user) (29 "B.CrtYd" user) (35 "F.Fab" user) (33 "B.Fab" user))
 (net 0 "") (net 1 "GND")
${line(1, 100, 50, 160, 50)} ${line(2, 160, 50, 160, 90)} ${line(3, 160, 90, 100, 90)} ${line(4, 100, 90, 100, 50)}
${fp(21, "J1", "150 70 90", "F.Cu", { box: [-4, -2, 4, 6], pads: [["1", -3, -1], ["2", 0, -1], ["3", 3, -1]] })}
${fp(22, "R1", "120 60", "F.Cu", { box: [-1.5, -0.8, 1.5, 0.8], pads: [["1", -0.8, 0], ["2", 0.8, 0]] })}
${fp(23, "R2", "130 60", "F.Cu", { box: [-1.5, -0.8, 1.5, 0.8], pads: [["1", -0.8, 0], ["2", 0.8, 0]], locked: true })}
${fp(24, "C1", "130 80", "F.Cu", { box: [-1.5, -0.8, 1.5, 0.8], pads: [["1", -0.8, 0], ["2", 0.8, 0]] })}
${fp(25, "U5", "120 80 30", "B.Cu", { box: [-3, -1, 3, 4], pads: [["1", -2, 0], ["2", 2, 3]] })}
(group "Filter" (uuid "${uuid(30)}") (locked yes) (members "${uuid(24)}"))
${track(41, 149, 73, 140, 73)} ${track(42, 149, 70, 140, 70)} ${track(43, 149, 70, 149, 60, "B.Cu")} ${track(44, 110, 55, 112, 55)}
)`;
const read = () => G.parseBoard(BOARD);
const byRef = (doc, ref) => Array.from(doc.items.values()).find((i) => i.ref === ref);
const apply = (doc, change) => G.applyBoardChanges(doc, [change]);
/** Every pad on the board: number, position and copper side. */
const pads = (item) => G.localPads(item.node).map((p) => ({ n: p.num, at: B.onBoard(B.placeOf(item), [p.x, p.y]) }));

test("a part is read where it stands: its place, its outline and its middle in its own frame", () => {
  const doc = read(), j1 = byRef(doc, "J1");
  assert.deepEqual(B.placeOf(j1), { x: 150, y: 70, rot: 90, side: "front" });
  assert.equal(B.placeOf(byRef(doc, "U5")).side, "back");
  assert.deepEqual(B.partMiddle(j1), [0, 2]);
  // turned 90°, what is 2 mm along the footprint's own y is 2 mm to the right on the board
  nearPt(B.onBoard(B.placeOf(j1), [0, 2]), [152, 70]);
  nearPt(B.inPart(B.placeOf(j1), [152, 70]), [0, 2]);
  const box = G.footprintCourtyard(j1, "F");
  nearPt(B.onBoard(B.placeOf(j1), B.partMiddle(j1)), [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2], 1e-4);
});

test("a moved and turned part takes its pads and its texts with it, and nothing else of the board changes", () => {
  const doc = read(), j1 = byRef(doc, "J1"), before = new Map(Array.from(doc.items, ([id, it]) => [id, C.serialize(it.node)]));
  const r = B.movePart(doc, j1.id, { x: 140.5, y: 65.25, rot: 0, side: "front" });
  assert.equal(r.why, ""); assert.equal(r.change.kind, "MODIFIED"); assert.equal(r.change.id, j1.id);
  assert.equal(C.serialize(byRef(doc, "J1").node), before.get(j1.id), "asking for a move does not touch the document");
  apply(doc, r.change);
  const now = doc.items.get(j1.id);
  assert.deepEqual(B.placeOf(now), { x: 140.5, y: 65.25, rot: 0, side: "front" });
  assert.deepEqual(pads(now).map((p) => p.at.map((v) => Math.round(v * 1e6) / 1e6)), [[137.5, 64.25], [140.5, 64.25], [143.5, 64.25]]);
  const pad = now.node.find((c) => c[0] === "pad"), at = pad.find((c) => c[0] === "at");
  assert.equal(at.length, 3, "a pad that is not turned has no angle in the file, as KiCad writes it");
  for (const [id, text] of before) if (id !== j1.id) assert.equal(C.serialize(doc.items.get(id).node), text);
  // the same place again is no change
  assert.deepEqual(B.movePart(doc, j1.id, { x: 140.50001, y: 65.25, rot: 360, side: "front" }), { change: null, node: null, why: "" });
  // and back exactly as it was
  apply(doc, B.movePart(doc, j1.id, { x: 150, y: 70, rot: 90, side: "front" }).change);
  assert.equal(C.serialize(doc.items.get(j1.id).node), before.get(j1.id));
});

test("a part goes to the other side the way KiCad flips one, and comes back the same", () => {
  const doc = read(), j1 = byRef(doc, "J1"), was = C.serialize(j1.node), at = B.placeOf(j1);
  const middle = B.onBoard(at, B.partMiddle(j1));
  const r = B.movePart(doc, j1.id, { ...at, rot: B.flippedAngle(at.rot), side: "back" });
  apply(doc, r.change);
  const now = doc.items.get(j1.id);
  assert.equal(now.layer, "B.Cu"); assert.equal(B.placeOf(now).side, "back"); assert.equal(B.placeOf(now).rot, 90);
  // turned over about its anchor's vertical: left and right change places, up and down stay
  const old = read(), a = pads(byRef(old, "J1")), b = pads(now);
  a.forEach((p, i) => nearPt(b[i].at, [2 * at.x - p.at[0], p.at[1]], 1e-6, `pad ${p.n}`));
  assert.ok(now.node.filter((c) => c[0] === "pad").every((c) => c.find((k) => k[0] === "layers").slice(1).every((l) => String(l).startsWith("B."))));
  // the middle is the same spot of the part, found again in the flipped frame
  assert.deepEqual(B.partMiddle(now), B.flippedSpot(B.partMiddle(byRef(old, "J1"))));
  nearPt(B.onBoard(B.placeOf(now), B.partMiddle(now)), [2 * at.x - middle[0], middle[1]], 1e-4);
  const back = B.movePart(doc, j1.id, at);
  apply(doc, back.change);
  assert.equal(C.serialize(doc.items.get(j1.id).node), was);
});

test("a locked part stays: its own lock or its group's is the reason, and moving it anyway keeps the lock", () => {
  const doc = read(), r2 = byRef(doc, "R2"), c1 = byRef(doc, "C1");
  const r = B.movePart(doc, r2.id, { x: 131, y: 60, rot: 0, side: "front" });
  assert.equal(r.change, null); assert.equal(r.why, "R2 is locked.");
  assert.deepEqual(B.partLock(doc, r2.id), { by: "part" });
  assert.deepEqual(B.partLock(doc, c1.id), { by: "group", group: "Filter" });
  assert.equal(B.movePart(doc, c1.id, { x: 131, y: 80, rot: 0, side: "front" }).why, "C1 is in a locked group (Filter).");
  assert.equal(B.partLock(doc, byRef(doc, "R1").id), null);
  const any = B.movePart(doc, r2.id, { x: 131, y: 61, rot: 180, side: "back" }, { anyway: true });
  apply(doc, any.change);
  const now = doc.items.get(r2.id);
  assert.deepEqual(B.placeOf(now), { x: 131, y: 61, rot: 180, side: "back" });
  assert.deepEqual(B.partLock(doc, r2.id), { by: "part" }, "it is still locked");
  assert.equal(any.node.findIndex((c) => c[0] === "locked"), any.node.findIndex((c) => c[0] === "layer") - 1, "the lock is where KiCad writes it");
  const inGroup = B.movePart(doc, c1.id, { x: 131, y: 80, rot: 0, side: "front" }, { anyway: true });
  apply(doc, inGroup.change);
  assert.equal(B.placeOf(doc.items.get(c1.id)).x, 131);
  assert.equal(doc.items.get(c1.id).node.some((c) => c[0] === "locked"), false, "its group is locked, the part itself is not");
});

test("what is not a part, or no longer there, or not a place, is refused in words", () => {
  const doc = read();
  assert.equal(B.movePart(doc, uuid(41), { x: 1, y: 1, rot: 0, side: "front" }).why, "The part is no longer on the board.");
  assert.equal(B.movePart(doc, "gone", { x: 1, y: 1, rot: 0, side: "front" }).why, "The part is no longer on the board.");
  assert.equal(B.movePart(doc, byRef(doc, "R1").id, { x: NaN, y: 1, rot: 0, side: "front" }).why, "That is not a place on the board.");
  assert.equal(B.movedItem(doc, "gone", { x: 1, y: 1, rot: 0, side: "front" }), null);
});

test("undo puts the footprint back to the letter while nobody touched it since", () => {
  const doc = read(), j1 = byRef(doc, "J1"), old = C.cloneNode(j1.node);
  const r = B.movePart(doc, j1.id, { x: 120, y: 75, rot: -37.5, side: "back" });
  apply(doc, r.change);
  assert.equal(B.isPartAs(doc, j1.id, r.node), true);
  apply(doc, B.restorePart(doc, j1.id, old));
  assert.equal(C.serialize(doc.items.get(j1.id).node), C.serialize(old));
  assert.equal(B.isPartAs(doc, j1.id, r.node), false);
});

test("the notes: courtyards it would overlap on its own side, and pads over the edge", () => {
  const doc = read(), r1 = byRef(doc, "R1"), only = B.footprintsOf(doc);
  assert.equal(only.items.size, 5);
  const at = (x, y, side = "front", rot = 0) => B.moveNotes(doc, r1.id, { x, y, rot, side }, only);
  assert.deepEqual(at(125, 70), { overlaps: [], offBoard: 0, pads: 2 });
  assert.deepEqual(at(129, 60.2), { overlaps: ["R2"], offBoard: 0, pads: 2 });
  assert.deepEqual(at(120, 80), { overlaps: [], offBoard: 0, pads: 2 }, "U5 is on the other side");
  assert.deepEqual(at(120, 80, "back").overlaps, ["U5"]);
  assert.equal(at(100.2, 60).offBoard, 1);
  assert.equal(at(80, 60).offBoard, 2);
  assert.equal(byRef(doc, "R1").x, 120, "looking does not move it");
  // the tracks that end on its pads: two on the front; the one on the back passes under a surface-mount pad
  assert.equal(B.tracksOn(doc, byRef(doc, "J1").id), 2);
  assert.equal(B.tracksOn(doc, r1.id), 0);
});

test("angles are written as KiCad writes them", () => {
  assert.deepEqual([0, 360, -180, 180, 270, -90, 450, 180.0000001, -0].map(B.turn180), [0, 0, 180, 180, -90, -90, 90, 180, 0]);
  assert.deepEqual([0, 90, 45, 180, -90].map(B.flippedAngle), [180, 90, 135, 0, -90]);
});

// ---- the live board that can be written (mechanical/board/source.ts), against a scripted server

/** A collaboration server of one board, as far as BoardSource talks to it: roles, sequenced ops, acks. */
class Room {
  constructor(text = BOARD) { this.text = text; this.seq = 7; this.ops = []; this.socks = new Set(); this.role = "editor"; this.hold = false; this.held = []; this.seen = new Map(); this.log = []; }
  get Socket() {
    const room = this;
    return class {
      constructor() { this.readyState = 0; this.id = ""; room.socks.add(this); queueMicrotask(() => { this.readyState = 1; this.onopen && this.onopen(); }); }
      close() { this.readyState = 3; room.socks.delete(this); }
      drop() { this.close(); this.onclose && this.onclose({}); }
      say(m) { if (this.readyState === 1 && this.onmessage) this.onmessage({ data: JSON.stringify(m) }); }
      send(text) {
        const m = JSON.parse(text); room.log.push(m);
        if (m.type === "hello") { this.id = "7:" + m.clientId; this.quiet = m.quiet; this.say({ type: "hello_ok", clientId: this.id }); }
        else if (m.type === "join_doc" || m.type === "resync") {
          this.joined = true;
          this.say({ type: "doc_info", docId: "b1", role: room.role, headSeq: room.seq, peers: [] });
          if (m.sinceSeq) this.say({ type: "ops", docId: "b1", ops: room.ops.filter((o) => o.seq > m.sinceSeq) });
          else this.say({ type: "snapshot", docId: "b1", file: room.text, seq: 7, thenOps: room.ops });
        } else if (m.type === "op") {
          if (room.hold) room.held.push([this, m]); else room.take(this, m);
        }
      }
    };
  }
  take(sock, m) {
    if (this.role !== "editor") return sock.say({ type: "error", code: "permission_denied", docId: "b1", clientOpId: m.clientOpId, role: this.role });
    if (this.seen.has(m.clientOpId)) return sock.say({ type: "ack", docId: "b1", clientOpId: m.clientOpId, seq: this.seen.get(m.clientOpId) });
    const seq = ++this.seq; this.seen.set(m.clientOpId, seq);
    const op = { seq, changes: m.changes, author: { clientId: sock.id } };
    this.ops.push(op);
    for (const s of this.socks) if (s !== sock && s.joined) s.say({ type: "op", docId: "b1", ...op });
    if (!this.loseAck) sock.say({ type: "ack", docId: "b1", clientOpId: m.clientOpId, seq });
  }
  release() { this.hold = false; for (const [s, m] of this.held.splice(0)) this.take(s, m); }
  /** somebody in the board editor changes the board */
  push(changes) { const op = { seq: ++this.seq, changes, author: { clientId: "9:someone" } }; this.ops.push(op); for (const s of this.socks) if (s.joined) s.say({ type: "op", docId: "b1", ...op }); }
  /** the board as the server would store it now */
  doc() { const d = G.parseBoard(this.text); for (const o of this.ops) G.applyBoardChanges(d, o.changes); return d; }
}
const until = async (fn, what) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > 3000) throw new Error("timed out waiting for " + what); await new Promise((r) => setTimeout(r, 2)); } };
async function open(room, o = {}) {
  const deltas = [];
  const src = new L.BoardSource({ docId: "b1", signedIn: true, socketUrl: "ws://test", fetchTicket: async () => "t", WebSocketImpl: room.Socket, onChange: (d) => deltas.push(d), ...o });
  src.start();
  await until(() => src.reader && src.role !== null, "the board");
  return { src, deltas, at: (ref) => B.placeOf(byRef(src.reader.doc, ref)) };
}
const moveOf = (src, ref, to) => B.movePart(src.reader.doc, byRef(src.reader.doc, ref).id, to).change;

test("a moved part reaches everybody who has the board open, and is on the board here at once", async () => {
  const room = new Room(), a = await open(room), b = await open(room);
  assert.equal(room.log[0].quiet, true, "watching a board does not put anybody in its list of people");
  assert.equal(a.src.readOnly(), "");
  room.hold = true;
  const done = a.src.write([moveOf(a.src, "R1", { x: 141, y: 62, rot: 90, side: "front" })]);
  assert.deepEqual(a.at("R1"), { x: 141, y: 62, rot: 90, side: "front" }, "here before the server has answered");
  assert.deepEqual(Array.from(a.deltas.at(-1).components), [uuid(22)]);
  assert.equal(a.src.unsaved, 1); assert.equal(b.at("R1").x, 120);
  room.release();
  assert.deepEqual(await done, { ok: true, why: "" });
  assert.equal(a.src.unsaved, 0); assert.equal(a.src.seq, 8);
  assert.deepEqual(b.at("R1"), { x: 141, y: 62, rot: 90, side: "front" });
  assert.equal(a.src.reader.component(uuid(22)).x, 141);
  // what others do afterwards is in step on both
  room.push([moveOf(b.src, "R1", { x: 142, y: 62, rot: 90, side: "front" })]);
  assert.equal(a.at("R1").x, 142); assert.equal(b.at("R1").x, 142);
  a.src.close(); b.src.close();
});

test("somebody else's edit that arrives before ours is stored does not undo it here", async () => {
  const room = new Room(), a = await open(room);
  room.hold = true;
  const done = a.src.write([moveOf(a.src, "R1", { x: 141, y: 62, rot: 0, side: "front" })]);
  const far = room.doc();
  room.push([B.movePart(far, byRef(far, "R1").id, { x: 111, y: 61, rot: 0, side: "front" }).change, B.movePart(far, byRef(far, "J1").id, { x: 151, y: 70, rot: 90, side: "front" }).change]);
  assert.equal(a.at("R1").x, 141, "ours is stored after theirs, so it stays"); assert.equal(a.at("J1").x, 151);
  room.release(); await done;
  assert.equal(B.placeOf(byRef(room.doc(), "R1")).x, 141);
  a.src.close();
});

test("a connection lost between the move and its answer: it is sent again and stored once", async () => {
  const room = new Room(), a = await open(room);
  const realSet = globalThis.setTimeout;   // the reconnect waits a second: not here
  globalThis.setTimeout = (f, ms, ...r) => realSet(f, Math.min(ms, 5), ...r);
  try {
    // never arrived at the server
    room.hold = true;
    let done = a.src.write([moveOf(a.src, "R1", { x: 141, y: 62, rot: 0, side: "front" })]);
    room.held.length = 0; room.hold = false;
    Array.from(room.socks)[0].drop();
    assert.equal(a.src.readOnly(), "The board is not connected right now.");
    assert.deepEqual(await done, { ok: true, why: "" });
    assert.equal(room.ops.length, 1); assert.equal(a.at("R1").x, 141);
    // arrived, but the answer was lost, and somebody moved the part on since
    room.loseAck = true;
    done = a.src.write([moveOf(a.src, "R1", { x: 130, y: 65, rot: 0, side: "front" })]);
    assert.equal(room.ops.length, 2);
    room.loseAck = false;
    const sock = Array.from(room.socks)[0];
    sock.joined = false;
    const far = room.doc();
    room.push([B.movePart(far, uuid(22), { x: 125, y: 66, rot: 0, side: "front" }).change]);
    sock.drop();
    assert.deepEqual(await done, { ok: true, why: "" });
    await until(() => a.src.readOnly() === "", "the board to be back");
    assert.equal(room.ops.length, 3, "stored once"); assert.equal(a.at("R1").x, 125, "theirs came after ours");
  } finally { globalThis.setTimeout = realSet; a.src.close(); }
});

test("who may not edit the board is told so, and a refused move is taken back", async () => {
  const room = new Room(); room.role = "viewer";
  const v = await open(room);
  assert.equal(v.src.readOnly(), "You have view-only access to this board.");
  assert.deepEqual(await v.src.write([moveOf(v.src, "R1", { x: 141, y: 62, rot: 0, side: "front" })]), { ok: false, why: "You have view-only access to this board." });
  assert.equal(v.at("R1").x, 120); assert.equal(room.log.some((m) => m.type === "op"), false);
  v.src.close();
  // the access goes away between the pointer going down and coming up
  room.role = "editor";
  const e = await open(room);
  room.role = "commenter";
  const r = await e.src.write([moveOf(e.src, "R1", { x: 141, y: 62, rot: 0, side: "front" })]);
  assert.deepEqual(r, { ok: false, why: "You have view-only access to this board." });
  assert.equal(e.at("R1").x, 120, "the board is as the server has it"); assert.equal(e.src.unsaved, 0);
  assert.equal(e.src.readOnly(), "You can comment on this board, but not edit it.");
  e.src.close();
  const guest = await open(new Room(), { signedIn: false });
  assert.equal(guest.src.readOnly(), "Sign in to change the board.");
  guest.src.close();
});

test("closing the board answers whoever still waits", async () => {
  const room = new Room(), a = await open(room);
  room.hold = true;
  const done = a.src.write([moveOf(a.src, "R1", { x: 141, y: 62, rot: 0, side: "front" })]);
  a.src.close();
  assert.equal((await done).ok, false);
});

// ---- from the model to the board and back (mechanical/boardmove/place.ts)
const poseOn = (plane, o = {}) => ({ frame: F.boardFrame(DEFAULT_PLANES[plane].frame, { x: 0, y: 0, z: 0, angle: 0, flip: false, ...o }, 1.6), origin: [130, 70], thickness: 1.6 });
const nearV = (a, b, eps = 1e-9) => a.forEach((v, i) => near(v, b[i], eps));

test("a board point is where the board lies in the model, however the board was placed", () => {
  const flat = poseOn("top", { x: 10, y: 5, z: 3 });
  nearV(P.toModel(flat, [130, 70]), [10, 5, 3]);
  nearV(P.toModel(flat, [140, 60], 1.6), [20, 15, 4.6], 1e-9);   // right and up the sheet, on the front
  for (const pose of [flat, poseOn("front", { angle: 33, z: -4 }), poseOn("right", { flip: true, x: 7 }), poseOn("top", { flip: true, angle: -120 })]) {
    const { p, h } = P.toBoard(pose, P.toModel(pose, [141.5, 52.25], 0.7));
    nearPt(p, [141.5, 52.25], 1e-9); near(h, 0.7, 1e-9);
    // a line of sight from 50 mm over the front, straight down
    const eye = P.toModel(pose, [120, 80], 50), down = pose.frame.normal.map((v) => -v);
    nearPt(P.throughFace(pose, "front", eye, down), [120, 80], 1e-9);
    assert.equal(P.throughFace(pose, "back", eye, pose.frame.x), null, "along the board it meets no face");
  }
  // from an angle the two faces are met at different points: a millimetre and a half of board lies between them
  const slant = [0.6, 0, -0.8], from = P.toModel(flat, [130, 70], 1.6 + 8);
  nearPt(P.throughFace(flat, "front", from, slant), [136, 70], 1e-9); nearPt(P.throughFace(flat, "back", from, slant), [137.2, 70], 1e-9);
});

test("a part turns and turns over about the point of it that was chosen", () => {
  const p = { x: 150, y: 70, rot: 90, side: "front" }, spot = [0, 2];
  nearPt(B.onBoard(P.spotAt(p, spot, [140, 60]), spot), [140, 60], 1e-9);
  const t = P.turnedTo(p, spot, 180);
  assert.equal(t.rot, 180); nearPt(B.onBoard(t, spot), [152, 70], 1e-9); nearPt([t.x, t.y], [152, 72], 1e-9);
  const o = P.turnedOver(p, spot);
  assert.equal(o.place.side, "back"); assert.equal(o.place.rot, 90); assert.deepEqual(o.spot, [0, -2]);
  nearPt(B.onBoard(o.place, o.spot), [152, 70], 1e-9);
  const back = P.turnedOver(o.place, o.spot);
  assert.deepEqual(back.spot, spot); nearPt([back.place.x, back.place.y], [150, 70], 1e-9); assert.equal(back.place.rot, 90);
});

test("the board and the plan agree: a part turned over about its middle has its pads where the plan says", () => {
  const doc = read(), j1 = byRef(doc, "J1"), at = B.placeOf(j1), spot = B.partMiddle(j1), o = P.turnedOver(at, spot);
  apply(doc, B.movePart(doc, j1.id, o.place).change);
  const now = doc.items.get(j1.id);
  assert.deepEqual(B.partMiddle(now), o.spot);
  nearPt(B.onBoard(B.placeOf(now), B.partMiddle(now)), B.onBoard(at, spot), 1e-4);
});

test("what a picked hole, face, edge or point of the model means on the board", () => {
  const pose = poseOn("top", { z: 5 });      // the front face at z = 6.6, the sheet's (130, 70) over the origin
  // a hole in the lid, over the board: the part goes under it
  let a = P.aimOf(pose, "front", { kind: "axis", at: [12, 8, 30], way: [0, 0, -1] });
  nearPt(a.at, [142, 62], 1e-9); assert.equal(a.line, null); assert.equal(P.aimMode(a), "on");
  nearPt(P.aimed(a, "on", [1, 1]), [142, 62], 1e-9);
  // a tilted one: where its axis goes through the face the part stands on
  a = P.aimOf(pose, "front", { kind: "axis", at: [0, 0, 16.6], way: [0.6, 0, -0.8] });
  nearPt(a.at, [137.5, 70], 1e-9);
  a = P.aimOf(pose, "back", { kind: "axis", at: [0, 0, 15], way: [0.6, 0, -0.8] });
  nearPt(a.at, [137.5, 70], 1e-9);
  // a hole in the right-hand wall: in line with it, as far from the wall as the part is
  a = P.aimOf(pose, "front", { kind: "axis", at: [32, -6, 9], way: [1, 0, 0] });
  assert.equal(P.aimMode(a), "line"); nearPt(a.line, [1, 0], 1e-9);
  nearPt(P.aimed(a, "line", [152, 70]), [152, 76], 1e-9);
  nearPt(P.aimed(a, "on", [152, 70]), [162, 76], 1e-9);
  // the face of that wall says the same, and so does the lower edge of a square opening in it
  a = P.aimOf(pose, "front", { kind: "face", at: [32, -6, 9], way: [1, 0, 0] });
  nearPt(P.aimed(a, "line", [152, 70]), [152, 76], 1e-9);
  a = P.aimOf(pose, "front", { kind: "edge", at: [32, -6, 7], way: [0, 1, 0] });
  nearPt(P.aimed(a, P.aimMode(a), [152, 70]), [152, 76], 1e-9);
  // the top of a post, a corner of it, and an upright edge are places
  assert.equal(P.aimMode(P.aimOf(pose, "front", { kind: "face", at: [3, 4, 20], way: [0, 0, 1] })), "on");
  nearPt(P.aimOf(pose, "front", { kind: "point", at: [3, 4, 20], way: null }).at, [133, 66], 1e-9);
  nearPt(P.aimOf(pose, "front", { kind: "edge", at: [3, 4, 20], way: [0, 0, 1] }).at, [133, 66], 1e-9);
  // a wall at 30°: square to it is the nearest quarter turn from its direction
  a = P.aimOf(pose, "front", { kind: "axis", at: [30, 10, 9], way: [Math.cos(Math.PI / 6), Math.sin(Math.PI / 6), 0] });
  near(P.squareTo(0, a.line), 30, 1e-9); near(P.squareTo(100, a.line), 120, 1e-9); near(P.squareTo(-80, a.line), -60, 1e-9);
  assert.equal(P.isSquareTo(30, a.line), true); assert.equal(P.isSquareTo(-60, a.line), true); assert.equal(P.isSquareTo(0, a.line), false);
  assert.equal(P.isSquareTo(90, [1, 0]), true); assert.equal(P.isSquareTo(0, [0, -1]), true);
});

test("a dragged part stops at round places and round angles", () => {
  assert.equal(P.stopAt(12.34, 0.5, false), 12.5); assert.equal(P.stopAt(12.34567, 0.5, true), 12.346); assert.equal(P.stopAt(-0.01, 0.5, false), 0);
  assert.equal(P.stopTurn(87, false), 90); assert.equal(P.stopTurn(52, false), 50); assert.equal(P.stopTurn(184, false), 180); assert.equal(P.stopTurn(33.33, true), 33.3);
});

// ---- the points of a part, and the words (mechanical/boardmove/spots.ts, words.ts)
const S = load("domains/mechanical/boardmove/spots.ts");
const W = load("domains/mechanical/boardmove/words.ts");

test("a part is placed by its middle, its anchor, a pad or a hole, and each is found by its name", () => {
  const j1 = byRef(read(), "J1");
  assert.deepEqual(S.spotsOf(j1).map((s) => s.label), ["Its middle", "Its anchor", "Pad 1", "Pad 2", "Pad 3"]);
  assert.deepEqual(S.spotNamed(j1, "middle").at, [0, 2]); assert.deepEqual(S.spotNamed(j1, "Anchor").at, [0, 0]);
  assert.deepEqual(S.spotNamed(j1, "pad 3").at, [3, -1]); assert.deepEqual(S.spotNamed(j1, "3").at, [3, -1]); assert.equal(S.spotNamed(j1, "pad 9"), null);
  // two pads of one number, a hole without one, and a pad whose number is a word
  const doc = G.parseBoard(BOARD.replace('(pad "3" smd rect', '(pad "1" smd rect').replace(`(uuid "${uuid(2102)}"))`, `(uuid "${uuid(2102)}"))\n  (pad "" np_thru_hole circle (at 0 4 90) (size 2 2) (drill 2) (layers "*.Cu" "*.Mask") (uuid "${uuid(2109)}"))\n  (pad "SH" smd rect (at 5 5 90) (size 1 1) (layers "F.Cu") (uuid "${uuid(2110)}"))`));
  const k1 = byRef(doc, "J1");
  assert.deepEqual(S.spotsOf(k1).map((s) => s.label), ["Its middle", "Its anchor", "Pad 1", "Pad 2", "Pad 1 (2)", "Hole", "Pad SH"]);
  assert.deepEqual(S.spotNamed(k1, "pad 1 (2)").at, [3, -1]); assert.deepEqual(S.spotNamed(k1, "hole").at, [0, 4]); assert.deepEqual(S.spotNamed(k1, "sh").at, [5, 5]);
});

test("a move is said as it is seen on the sheet, and what is wrong with it in a sentence each", () => {
  const p = (x, y, rot = 0, side = "front") => ({ x, y, rot, side }), said = (a, b) => W.describeMove(a, b, [a.x, a.y], [b.x, b.y]);
  assert.equal(said(p(10, 10), p(13.2, 9)), "3.2 mm right and 1 mm up");
  assert.equal(said(p(10, 10), p(8, 10, 90)), "2 mm left, turned 90° counter-clockwise");
  assert.equal(said(p(10, 10), p(10, 12, -45)), "2 mm down, turned 45° clockwise");
  assert.equal(said(p(10, 10, 90), p(10, 10, -90)), "turned 180°");
  assert.equal(said(p(10, 10), p(10, 10, 180, "back")), "turned over to the back");
  const notes = (o) => ({ overlaps: [], offBoard: 0, pads: 3, ...o });
  assert.deepEqual(W.moveWarnings(null), []); assert.deepEqual(W.moveWarnings(notes({})), []);
  assert.deepEqual(W.moveWarnings(notes({ overlaps: ["R1", "R2"], offBoard: 1 })), ["It would overlap R1 and R2.", "1 of its 3 pads would be off the board."]);
  assert.deepEqual(W.moveWarnings(notes({ overlaps: ["C1", "R1", "R2", "R3", "R4"], offBoard: 3 }), true), ["It overlaps C1, R1, R2 and 2 more.", "It is off the board."]);
  assert.deepEqual(W.moveWarnings(notes({ offBoard: 1 }), true), ["1 of its 3 pads is off the board."]); assert.deepEqual(W.moveWarnings(notes({ offBoard: 2 }), true), ["2 of its 3 pads are off the board."]);
  assert.equal(W.tracksNote(0), ""); assert.match(W.tracksNote(1), /^One track end or via is on its pads\. It stays where it is, so that connection needs routing again\.$/); assert.match(W.tracksNote(3), /^3 track ends and vias are/);
  const g = (kind) => ({ kind, at: [0, 0, 0], way: null });
  assert.equal(W.describeAim("face", g("axis"), "Lid"), "Round face of Lid"); assert.equal(W.describeAim("face", g("face"), "Lid"), "Flat face of Lid"); assert.equal(W.describeAim("face", g("point"), ""), "Face");
  assert.equal(W.describeAim("edge", g("axis"), "Lid"), "Round edge of Lid"); assert.equal(W.describeAim("vertex", g("point"), "Lid"), "Corner of Lid"); assert.equal(W.describeAim("sketch", g("edge"), "Layout"), "Line of Layout"); assert.equal(W.describeAim("plane", g("face"), "Top plane"), "Top plane");
});

// ---- what an assistant asks for (mechanical/mcp/board-move.ts)
const A = load("domains/mechanical/mcp/board-move.ts");
/** A board standing flat on the top plane, its middle over the origin and its back 5 mm up; the front is at 6.6. */
const standing = (o = {}) => { const doc = o.doc || read(); return { key: "bf1", name: "Main board", docId: "b1", path: "hw/main.kicad_pcb", pose: poseOn("top", { z: 5 }), readOnly: () => "", write: async () => ({ ok: true, why: "" }), ...o, doc: () => doc }; };
const plan = (ask, target = null, boards = [standing()]) => A.planBoardMove(boards, ask, target, { space: "the part studio" });
const refused = (ask, re, target = null, boards = undefined) => assert.throws(() => plan(ask, target, boards), (e) => e instanceof A.MoveError && re.test(e.message) || assert.fail(`${e.name}: ${e.message}`));
const wallHole = { label: "Round face of Wall", geometry: { kind: "axis", at: [32, -6, 9], way: [1, 0, 0] } };
const lidHole = { label: "Round face of Lid", geometry: { kind: "axis", at: [-12, 8, 30], way: [0, 0, 1] } };

test("asked only for a part, it says where the part is and changes nothing", () => {
  const r = plan({ part: "j1" });
  assert.equal(r.change, null); assert.equal(r.after, null);
  assert.deepEqual({ ...r.said, units: 0 }, { board: "hw/main.kicad_pcb", part: "J1", at: { x: 150, y: 70, angle: 90, side: "front" }, middle: [152, 70], middle_in_model: [22, 0, 6.6], warnings: undefined, units: 0 });
  assert.match(r.said.units, /y down.*mm in the part studio/);
  assert.equal(plan({ part: "U5" }).said.middle_in_model[2], 5, "a part on the back is at the back face");
  assert.equal(plan({ part: "R2" }).said.locked, true); assert.equal(plan({ part: "C1" }).said.locked, true);
  assert.equal(plan({ part: uuid(22) }).said.part, "R1", "by its id");
});

test("a connector goes in line with a hole in the wall, as far from it as it was, or as far as asked", () => {
  // the wall's hole is 6 mm down the sheet from the middle, 32 mm to the right of it: (162, 76)
  let r = plan({ part: "J1" }, wallHole);
  assert.equal(r.said.mode, "line"); assert.deepEqual(r.said.middle, [152, 76]); assert.equal(r.said.distance, 10); assert.equal(r.said.moved, "6 mm down");
  assert.deepEqual(r.said.was, { x: 150, y: 70, angle: 90, side: "front" }); assert.deepEqual(r.said.at, { x: 150, y: 76, angle: 90, side: "front" });
  assert.equal(r.said.note_angle, undefined, "it is square to it already");
  assert.equal(r.title, "Move J1 on main.kicad_pcb"); assert.deepEqual(r.edits, ["J1: 6 mm down"]);
  const doc = read(); G.applyBoardChanges(doc, [r.change]);
  assert.deepEqual(B.placeOf(byRef(doc, "J1")), { x: 150, y: 76, rot: 90, side: "front" });
  assert.equal(C.serialize(byRef(doc, "J1").node), C.serialize(r.after)); assert.equal(C.serialize(r.before), C.serialize(byRef(read(), "J1").node));
  // 4 mm from the hole, on the side the part is on now; and on the other side of it when the part was there
  r = plan({ part: "J1", distance: 4 }, wallHole);
  assert.deepEqual(r.said.middle, [158, 76]); assert.equal(r.said.distance, 4);
  assert.deepEqual(plan({ part: "J1", distance: 4 }, { ...wallHole, geometry: { ...wallHole.geometry, way: [-1, 0, 0] } }).said.middle, [158, 76], "whichever way the axis points");
  assert.deepEqual(plan({ part: "J1", distance: 4 }, { ...wallHole, geometry: { ...wallHole.geometry, at: [-29, -6, 9] } }).said.middle, [105, 76]);
  // right on it when that is asked
  assert.deepEqual(plan({ part: "J1", mode: "on" }, wallHole).said.middle, [162, 76]);
  // by a pad, and by the anchor
  r = plan({ part: "J1", by: "pad 1" }, wallHole);
  nearPt(B.onBoard(r.to, [-3, -1]), [149, 76], 1e-9); assert.equal(r.said.distance, 13);
  assert.deepEqual(plan({ part: "J1", by: "anchor" }, wallHole).said.at, { x: 150, y: 76, angle: 90, side: "front" });
});

test("square turns the part to the wall, and a part that is not square says so", () => {
  const slant = { label: "Round face of Wall", geometry: { kind: "axis", at: [32, -6, 9], way: [Math.cos(Math.PI / 6), Math.sin(Math.PI / 6), 0] } };
  let r = plan({ part: "J1" }, slant);
  assert.equal(r.to.rot, 90); assert.match(r.said.note_angle, /square: true/);
  r = plan({ part: "J1", square: true }, slant);
  near(r.to.rot, 120, 1e-9); assert.equal(r.said.note_angle, undefined);
  // its middle is on the hole's line whatever the turn did to its anchor
  const mid = B.onBoard(r.to, B.partMiddle(byRef(read(), "J1")));
  near((mid[0] - 162) * Math.sin(Math.PI / 6) + (mid[1] - 76) * Math.cos(Math.PI / 6), 0, 1e-9);
  refused({ part: "J1", square: true }, /no direction along the board.*give angle/, lidHole);
  refused({ part: "J1", square: true, angle: 30 }, /angle or square, not both/, slant);
});

test("an LED goes right under its hole in the lid, and to a place on the board", () => {
  let r = plan({ part: "R1" }, lidHole);
  assert.equal(r.said.mode, "on"); assert.deepEqual(r.said.middle, [118, 62]); assert.equal(r.said.lined_up_with, "Round face of Lid"); assert.equal(r.said.distance, undefined);
  refused({ part: "R1", mode: "line" }, /no direction along the board, so nothing can be in line/, lidHole);
  refused({ part: "R1", distance: 3 }, /distance is measured along/, lidHole);
  r = plan({ part: "R1", x: 121.5, y: 64, angle: 90 });
  assert.deepEqual(r.said.at, { x: 121.5, y: 64, angle: 90, side: "front" }); assert.equal(r.said.lined_up_with, undefined);
  assert.deepEqual(plan({ part: "R1", x: 121.5 }).said.at, { x: 121.5, y: 60, angle: 0, side: "front" }, "x alone keeps y");
  // the middle of a part that is not centred on its anchor
  assert.deepEqual(plan({ part: "J1", x: 140, y: 60, by: "middle" }).said.middle, [140, 60]);
  assert.deepEqual(plan({ part: "J1", x: 140, y: 60 }).said.at, { x: 140, y: 60, angle: 90, side: "front" });
});

test("a part goes to the other side about the point it is placed by, and lines up there", () => {
  let r = plan({ part: "J1", side: "back" });
  assert.equal(r.to.side, "back"); assert.match(r.said.moved, /turned over to the back/);
  r = plan({ part: "J1", side: "back" }, { label: "Round face of Lid", geometry: { kind: "axis", at: [0, 0, 15], way: [0.6, 0, -0.8] } });
  assert.deepEqual(r.said.middle, [137.5, 70], "through a tilted hole the back is met somewhere else than the front"); assert.equal(r.said.middle_in_model[2], 5);
  const doc = read(); G.applyBoardChanges(doc, [r.change]);
  nearPt(B.onBoard(B.placeOf(byRef(doc, "J1")), B.partMiddle(byRef(doc, "J1"))), [137.5, 70], 1e-4);
});

test("what a move breaks is said: overlaps, pads off the board, tracks that stay", () => {
  const r = plan({ part: "J1", x: 122, y: 60 });
  assert.deepEqual(r.said.warnings, ["It overlaps R1.", "2 track ends and vias on its pads stay where they were: those connections have to be routed again."]);
  assert.match(plan({ part: "J1", x: 122, y: 60, dry_run: true }).said.warnings[0], /^It would overlap R1\.$/);
  assert.deepEqual(plan({ part: "R1", x: 99.5, y: 60 }).said.warnings, ["1 of its 2 pads is off the board."]);
  assert.equal(plan({ part: "R1", x: 121, y: 70 }).said.warnings, undefined);
});

test("a locked part is refused with what to do, and moved when that is said", () => {
  refused({ part: "R2", x: 131, y: 61 }, /R2 is locked.*Nothing was moved\. anyway: true.*ask the person first/);
  refused({ part: "C1", x: 131, y: 61 }, /locked/);
  const r = plan({ part: "R2", x: 131, y: 61, anyway: true });
  assert.equal(r.said.locked, true); assert.ok(r.change);
  const doc = read(); G.applyBoardChanges(doc, [r.change]);
  assert.ok(B.partLock(doc, uuid(23)), "it stays locked");
  assert.equal(plan({ part: "R2", x: 130, y: 60 }).said.note, "It stands there already: nothing was changed.");
});

test("a call that cannot be done says what to do instead", () => {
  refused({ part: "J9" }, /no part "J9" on Main board\. Its parts are: C1, J1, R1, R2, U5\./);
  refused({}, /part is the part's reference.*C1, J1/);
  refused({ part: "J1" }, /No circuit board stands in this model.*board-reference.*plane.*insert.*board:/, null, []);
  refused({ part: "J1", x: 1 }, /not both/, wallHole);
  refused({ part: "J1", x: "12" }, /x is a number/); refused({ part: "J1", side: "top" }, /side is "front" or "back"/); refused({ part: "J1", mode: "near" }, /mode is/, wallHole);
  refused({ part: "J1", square: true }, /give it as to/); refused({ part: "J1", distance: 3 }, /give it as to/);
  refused({ part: "J1", by: "pad 12", x: 1 }, /J1 has no "pad 12"\. by is "middle", "anchor" or one of its pads: pad 1, pad 2, pad 3\./);
  refused({ part: "J1", board: "Lid" }, /no board "Lid" in this model\. There is: Main board \(hw\/main\.kicad_pcb\)/);
  // two boards, and one board twice
  const other = standing({ key: "bf2", name: "Front panel", docId: "b2", path: "hw/panel.kicad_pcb" }), twice = [standing({ name: "Board 1" }), standing({ key: "i2", name: "Board 2" })];
  refused({ part: "J1" }, /more than one board here: say which \(board\): Main board, Front panel/, null, [standing(), other]);
  for (const word of ["bf2", "front panel", "hw/panel.kicad_pcb", "panel.kicad_pcb", "panel"]) assert.equal(plan({ part: "J1", board: word }, null, [standing(), other]).board.docId, "b2", word);
  assert.equal(plan({ part: "J1", board: "panel" }, null, [standing(), other]).said.stands_as, "Front panel");
  refused({ part: "J1" }, /stands here 2 times\. Say which one is lined up \(board\): Board 1, Board 2/, wallHole, twice);
  assert.equal(plan({ part: "J1", x: 140 }, null, twice).said.at.x, 140, "a place on the board is the same on both");
  // two parts of one name
  const doc = G.parseBoard(BOARD.replace('(property "Reference" "R2"', '(property "Reference" "R1"'));
  refused({ part: "R1" }, /2 parts of Main board are called R1\. Name one by its id: 0{8}-.*22, 0{8}-.*23/, null, [standing({ doc })]);
});

test("the assistant's move leaves what its undo needs, and is not undone over somebody's later edit", () => {
  const doc = read(), was = C.serialize(byRef(doc, "J1").node), r = plan({ part: "J1" }, wallHole, [standing({ doc })]);
  G.applyBoardChanges(doc, [r.change]);
  const u = B.undoOfMove(doc, r.id, r.before, r.after);
  assert.deepEqual(Object.keys(u.after), [uuid(21)]); assert.equal(u.after[uuid(21)], C.serialize(byRef(doc, "J1").node), "what the board host compares with before it undoes");
  assert.equal(B.isPartAs(doc, r.id, r.after), true);
  G.applyBoardChanges(doc, u.inverse);
  assert.equal(C.serialize(byRef(doc, "J1").node), was);
  assert.equal(B.undoOfMove(doc, uuid(99), r.before, r.after), null, "a part that is gone has nothing to undo");
});

// ---- the dialog without its window (mechanical/boardmove/session.ts), on the live board of the scripted server
const MS = load("domains/mechanical/boardmove/session.ts");
const { DEFAULT_UNITS } = load("domains/mechanical/document/units.ts");
/** A model with the board in it: what a session asks of the editor, and what it did to it. */
function model(src, o = {}) {
  const m = { said: [], steps: [], closed: 0, listening: null, shown: null, subs: new Set(), boards: null, pose: poseOn("top", { z: 5 }) };
  const board = { key: "bf", docId: "b1", name: "Main board", display: { tryPart: (part, place, shape) => { m.shown = part ? { part, place, shape } : null; } }, reader: () => src.reader, pose: () => m.pose, readOnly: () => src.readOnly(), write: (c) => src.write(c) };
  m.boards = [board];
  m.host = {
    viewport: { pixelSize: () => 0.05 }, boards: () => m.boards, subscribe: (fn) => { m.subs.add(fn); return () => m.subs.delete(fn); }, listen: (on) => { m.listening = on; }, hides: () => false,
    units: () => o.units || DEFAULT_UNITS, record: (s) => m.steps.push(s), toast: (t) => m.said.push(t), closed: () => { m.closed++; },
  };
  m.changed = () => { for (const fn of Array.from(m.subs)) fn(); };
  return m;
}
const soon = (ms = 90) => new Promise((r) => setTimeout(r, ms));
async function table(o = {}) {
  const room = new Room(); if (o.role) room.role = o.role;
  let m = null; const a = await open(room, { onChange: () => m && m.changed() });
  m = model(a.src, o); return { room, a, m, at: a.at };
}

test("a part is chosen, lined up with a hole, and OK makes one edit of the board and one step of the undo history", async () => {
  const { room, a, m, at } = await table();
  const s = new MS.MoveSession(m.host);
  assert.equal(s.getState().arm, "part"); assert.equal(m.listening, null); assert.match(s.why(), /Choose a part/);
  assert.deepEqual(s.parts().map((p) => p.name), ["C1", "J1", "R1", "R2", "U5"]);
  assert.equal(s.choose("bf", uuid(99)), false); assert.equal(s.choose("bf", uuid(21)), true);
  assert.equal(m.listening, true, "the next click in the model is what it lines up with"); assert.equal(s.getState().tracks, 2); assert.match(s.why(), /where it was/);
  assert.deepEqual(s.at(), [152, 70]);
  s.take(wallHole.label, wallHole.geometry, "the pick");
  assert.equal(s.getState().held.mode, "line"); assert.deepEqual(s.at(), [152, 76]); assert.equal(s.moved, true); assert.equal(s.why(), "");
  assert.equal(m.shown.part, uuid(21)); assert.equal(m.shown.place.y, 76); assert.equal(m.shown.shape().y, 76, "drawn there while nothing is stored"); assert.equal(at("J1").y, 70); assert.equal(room.ops.length, 0);
  // along the line it stays lined up; off it, it is not any more
  s.setX(150); assert.ok(s.getState().held); assert.deepEqual(s.at(), [150, 76]);
  s.setY(77); assert.equal(s.getState().held, null); assert.deepEqual(s.at(), [150, 77]);
  s.take(wallHole.label, wallHole.geometry, "the pick"); s.setMode("on"); assert.deepEqual(s.at(), [162, 76]);
  s.setMode("line"); s.setX(152);
  await soon(); assert.deepEqual(s.getState().notes, { overlaps: [], offBoard: 0, pads: 3 });
  assert.equal(await s.accept(), true);
  assert.equal(room.ops.length, 1); assert.deepEqual(at("J1"), { x: 150, y: 76, rot: 90, side: "front" });
  assert.equal(m.closed, 1); assert.equal(m.shown, null); assert.equal(m.listening, false); assert.equal(m.subs.size, 0); assert.match(m.said.at(-1), /J1 was moved on Main board/);
  // undo, redo
  assert.equal(m.steps.length, 1); assert.equal(m.steps[0].label, "Move J1 on the board");
  m.steps[0].undo(); await until(() => a.src.unsaved === 0, "the undo"); assert.equal(C.serialize(byRef(room.doc(), "J1").node), C.serialize(byRef(read(), "J1").node));
  m.steps[0].redo(); await until(() => a.src.unsaved === 0, "the redo"); assert.equal(at("J1").y, 76);
  a.src.close();
});

test("turned and turned over about its middle; back where it stood it is no move", async () => {
  const { a, m } = await table(), s = new MS.MoveSession(m.host, { board: "bf", part: uuid(21) });
  s.turnBy(90); assert.equal(s.getState().to.rot, 180); nearPt(s.at(), [152, 70], 1e-9);
  s.turnBy(-90); assert.equal(s.moved, false); assert.deepEqual(s.getState().to, s.getState().from); assert.equal(m.shown, null);
  s.flip(); assert.equal(s.getState().to.side, "back"); nearPt(s.at(), [152, 70], 1e-9); assert.equal(m.shown.shape().side, "back");
  s.flip(); assert.equal(s.moved, false);
  // by a pad: the pad stays while the part turns
  const pad = s.spots().find((x) => x.label === "Pad 1").value;
  s.setSpot(pad); const p0 = s.at(); s.turnBy(45); nearPt(s.at(), p0, 1e-9); s.setSpot("nothing"); assert.equal(s.getState().spot, pad);
  s.reset(); assert.equal(s.moved, false);
  // a slanted wall: the angle that is square to it
  s.setSpot("middle"); s.take("Wall", { kind: "axis", at: [32, -6, 9], way: [Math.cos(Math.PI / 6), Math.sin(Math.PI / 6), 0] }, null);
  near(s.squareAngle(), 120, 1e-9); s.setAngle(s.squareAngle()); assert.equal(s.squareAngle(), null); assert.ok(s.getState().held, "turning keeps it lined up");
  s.close(); assert.equal(m.closed, 1); assert.equal(m.shown, null); s.close(); assert.equal(m.closed, 1);
  a.src.close();
});

test("a locked part waits for its box to be ticked, and stays locked", async () => {
  const { room, a, m, at } = await table(), s = new MS.MoveSession(m.host, { board: "bf", part: uuid(23) });
  s.moveTo([131, 62]); assert.match(s.why(), /R2 is locked/); assert.equal(await s.accept(), false); assert.match(m.said.at(-1), /R2 is locked/); assert.equal(room.ops.length, 0); assert.equal(m.closed, 0);
  s.setAnyway(true); assert.equal(s.why(), ""); assert.equal(await s.accept(), true); assert.equal(at("R2").y, 62); assert.ok(B.partLock(a.src.reader.doc, uuid(23)));
  m.steps[0].undo(); await until(() => a.src.unsaved === 0, "the undo"); assert.equal(at("R2").y, 60, "undone without asking again");
  a.src.close();
});

test("somebody else at the board: their move is followed, a chosen place is kept, a deleted part ends it", async () => {
  const { room, a, m, at } = await table(), s = new MS.MoveSession(m.host, { board: "bf", part: uuid(22) });
  const theirs = (ref, x, y) => { const d = room.doc(); room.push([B.movePart(d, byRef(d, ref).id, { ...B.placeOf(byRef(d, ref)), x, y }).change]); };
  theirs("R1", 121, 61); assert.deepEqual([s.getState().from.x, s.getState().to.x, s.moved], [121, 121, false]);
  s.moveTo([125, 65]); theirs("R1", 122, 61); assert.deepEqual([s.getState().from.x, s.getState().to.x, s.moved], [122, 125, true]);
  assert.equal(await s.accept(), true); assert.equal(at("R1").x, 125);
  // undone after they moved it on: it is theirs
  theirs("R1", 126, 65); m.steps[0].undo(); await soon(5); assert.equal(at("R1").x, 126); assert.match(m.said.at(-1), /moved again since/);
  // something else of it was edited, not its place: only the place goes back
  const d = room.doc(), r1 = byRef(d, "R1"), back = B.movePart(d, r1.id, { ...B.placeOf(r1), x: 125 }); room.push([back.change]);
  const e = room.doc(), n = C.cloneNode(byRef(e, "R1").node); n.find((c) => c[0] === "property" && c[1] === "Reference")[2] = "R7";
  room.push([globalThis.PcbTools.replacedChange(byRef(e, "R1"), n)]);
  m.steps[0].undo(); await until(() => a.src.unsaved === 0, "the undo"); assert.equal(at("R7").x, 122); assert.equal(byRef(room.doc(), "R7").ref, "R7");
  // the part is deleted while it is being moved
  const t = new MS.MoveSession(m.host, { board: "bf", part: uuid(21) }); t.moveTo([140, 60]);
  room.push([{ id: uuid(21), kind: "REMOVED", item: "" }]);
  assert.match(m.said.at(-1), /J1 is no longer on the board/); assert.equal(m.shown, null); assert.equal(m.subs.size, 0);
  m.steps.length = 0; a.src.close();
});

test("a board that is no longer shown, and one that may not be changed", async () => {
  const { a, m } = await table(), s = new MS.MoveSession(m.host, { board: "bf", part: uuid(22) });
  s.moveTo([125, 65]); await s.accept();
  const t = new MS.MoveSession(m.host, { board: "bf", part: uuid(22) }), had = m.boards; m.boards = []; m.changed();
  assert.match(m.said.at(-1), /R1 was not moved: its board is no longer shown here/); assert.equal(t.getState().arm, null);
  m.steps[0].undo(); await soon(5); assert.match(m.said.at(-1), /its board is no longer shown here/);
  m.boards = had; a.src.close();
  const v = await table({ role: "viewer" }), w = new MS.MoveSession(v.m.host, { board: "bf", part: uuid(22) });
  w.moveTo([125, 65]); assert.match(w.why(), /view-only access/); assert.equal(await w.accept(), false); assert.equal(v.room.ops.length, 0);
  v.a.src.close();
});

test("a move the server refuses is taken back, said, and leaves nothing to undo", async () => {
  const { room, a, m, at } = await table(), s = new MS.MoveSession(m.host, { board: "bf", part: uuid(22) });
  s.moveTo([125, 65]); room.role = "viewer";
  assert.equal(await s.accept(), false); assert.match(m.said.at(-1), /^R1 was not moved\. You have view-only/); assert.equal(at("R1").x, 120);
  const n = m.said.length; m.steps[0].undo(); await soon(5); assert.equal(m.said.length, n, "nothing was stored, so nothing is undone"); assert.equal(room.ops.length, 0);
  a.src.close();
});
