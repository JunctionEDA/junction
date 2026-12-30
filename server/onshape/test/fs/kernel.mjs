// kernel.mjs: what stands behind the @builtins: bodies on OpenCascade (millimetres inside), their faces and edges with
// attributes and an identity that says where they come from (operation + sketch entity), and the operations on them.
// The identity (`hist`) is what a reference of another feature hangs on in Onshape, so the tests compare it.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { regions, arcThrough } from "./region.mjs";

let ocp = null;
/** OpenCascade, once per process. Null when it is not installed. */
export function occ() {
  return ocp || (ocp = (async () => {
    const req = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../package.json"));
    let main; try { main = req.resolve("replicad-opencascadejs"); } catch { return null; }
    const dir = main.slice(0, main.lastIndexOf("replicad-opencascadejs") + "replicad-opencascadejs".length), wasm = path.join(dir, "dist/replicad_single.wasm");
    const mod = await import(main); return (mod.default.default || mod.default)({ wasmBinary: fs.readFileSync(wasm) });
  })());
}
export class OpError extends Error { constructor(status) { super(status); this.status = status; } }
export const isUnder = (id, parent) => parent.every((p, i) => p === id[i]);

export class Kernel {
  constructor(oc) { this.oc = oc; this.bodies = []; this.n = 0; this.ops = []; this.sketches = new Map(); this.usedIds = new Set(); this.closed = new Set(); this.lastId = []; }
  tid(p) { return p + (++this.n).toString(36).toUpperCase(); }
  snapshot() { return { bodies: this.bodies.map((b) => ({ b, faces: b.faces, edges: b.edges, shape: b.shape, attrs: new Map(b.attrs), props: new Map(b.props) })), usedIds: new Set(this.usedIds), closed: new Set(this.closed), lastId: this.lastId }; }
  restore(s) { this.bodies = s.bodies.map((x) => Object.assign(x.b, { faces: x.faces, edges: x.edges, shape: x.shape, attrs: x.attrs, props: x.props })); this.usedIds = s.usedIds; this.closed = s.closed; this.lastId = s.lastId; }

  /** Notes an operation. Ids are used once, made of allowed characters, and a parent's operations stand together. */
  begin(kind, id) {
    for (const p of id) if (!/^\*?[a-zA-Z0-9_.+/-]+$/.test(p) || p.startsWith(".")) throw new OpError(`the operation id "${p}" has a character that is not allowed`);
    const key = id.join("|"); if (this.usedIds.has(key)) throw new OpError(`the operation id ${id.join(" + ")} is used twice`);
    let common = 0; while (common < id.length && common < this.lastId.length && id[common] === this.lastId[common]) common++;
    for (let i = this.lastId.length; i > common; i--) this.closed.add(this.lastId.slice(0, i).join("|"));
    for (let i = 1; i <= id.length; i++) if (this.closed.has(id.slice(0, i).join("|"))) throw new OpError(`the operations of ${id.slice(0, i).join(" + ")} do not stand together`);
    this.usedIds.add(key); this.lastId = id; this.ops.push({ kind, id: key }); if (this.failing && this.failing(kind, key)) throw new OpError("REGEN_ERROR");   // a test wants to see what happens then
  }

  // ---- topology
  explore(shape, kind) {
    const oc = this.oc, E = oc.TopAbs_ShapeEnum, k = { face: E.TopAbs_FACE, edge: E.TopAbs_EDGE, solid: E.TopAbs_SOLID, vertex: E.TopAbs_VERTEX, wire: E.TopAbs_WIRE }[kind], cast = { face: "Face", edge: "Edge", solid: "Solid", vertex: "Vertex", wire: "Wire" }[kind];
    const ex = new oc.TopExp_Explorer(shape, k, E.TopAbs_SHAPE), out = [], map = new ShapeMap(oc);
    for (; ex.More(); ex.Next()) { const s = oc.TopoDS[cast](ex.Current()); if (kind === "solid" || !map.has(s)) { map.set(s, true); out.push(s); } }
    ex.delete(); return out;
  }
  /** (Re)reads the faces and edges of a body; `from(faceShape)` says which earlier face(s) a face comes from. */
  read(body, from) {
    const oc = this.oc; body.faces = this.explore(body.shape, "face").map((shape) => { const f = from(shape) || {}; return { id: this.tid("F"), kind: "face", body, shape, created: f.created || body.created, hist: f.hist || "?", cap: f.cap || null, attrs: new Map(f.attrs || []) }; });
    const map = new ShapeMap(oc); body.edges = [];
    for (const f of body.faces) for (const e of this.explore(f.shape, "edge")) { let x = map.get(e); if (!x) { x = { id: this.tid("E"), kind: "edge", body, shape: e, created: body.created, faces: [], attrs: new Map() }; map.set(e, x); if (!oc.BRep_Tool.Degenerated(e)) body.edges.push(x); } if (!x.faces.includes(f)) x.faces.push(f); }
    for (const e of body.edges) e.hist = e.faces.map((f) => f.hist).sort().join(" ^ "); return body;
  }
  addSolid(shape, created, from, like) {
    const b = { id: this.tid("J"), kind: "body", type: "SOLID", sketch: false, shape, created, hist: like ? like.hist : created.join("|"), attrs: new Map(like ? like.attrs : []), props: new Map(like ? like.props : []) };
    this.read(b, from); this.bodies.push(b); return b;
  }

  // ---- sketches
  pnt(pl, u, v, w = 0) { return new this.oc.gp_Pnt(...[0, 1, 2].map((i) => pl.o[i] + u * pl.x[i] + v * pl.y[i] + w * pl.n[i])); }
  solveSketch(sk) {
    this.begin("sketch", sk.id);
    const curves = []; for (const e of sk.entities) if (!e.construction) {
      if (e.r !== undefined) { curves.push({ name: e.name, c: e.c, r: e.r }); continue; }
      if (e.m) { const a = arcThrough(e.a, e.m, e.b); if (!a) throw new OpError("SKETCH_SOLVE: the arc " + e.name + " is straight"); curves.push({ name: e.name, a: e.a, b: e.b, ...a }); continue; }
      if (Math.hypot(e.b[0] - e.a[0], e.b[1] - e.a[1]) < 1e-5) throw new OpError("SKETCH_SOLVE: the line " + e.name + " has no length"); curves.push({ name: e.name, a: e.a, b: e.b });
    }
    const body = { id: this.tid("J"), kind: "body", type: "WIRE", sketch: true, shape: null, created: sk.id, hist: sk.id.join("|"), attrs: new Map(), props: new Map(), edges: [], faces: [] };
    body.faces = regions(curves).map((r) => { const face = this.regionFace(sk.plane, r); return { id: this.tid("F"), kind: "face", body, shape: face.shape, region: face, plane: sk.plane, created: sk.id, hist: sk.id.join("|") + "|region:" + r.outer.map((p) => p.name).sort().join("+"), cap: null, attrs: new Map(), sketch: true }; });
    this.bodies.push(body); return body;
  }
  regionFace(pl, r) {
    const oc = this.oc, verts = new Map(), edges = new Map(), names = new ShapeMap(oc);
    const vert = (p) => { const k = p[0].toFixed(5) + "," + p[1].toFixed(5); if (!verts.has(k)) verts.set(k, new oc.BRepBuilderAPI_MakeVertex(this.pnt(pl, ...p)).Vertex()); return verts.get(k); };
    const edge = (p) => {   // one edge for both regions beside it, each in its own direction: a hole runs the other way round
      const was = edges.get(p.key); if (was) return (p.whole ? p.ccw === was.ccw : vert(p.from) === was.from) ? was.e : oc.TopoDS.Edge(was.e.Reversed()); let mk;
      if (p.whole) mk = new oc.BRepBuilderAPI_MakeEdge(new oc.gp_Circ(new oc.gp_Ax2(this.pnt(pl, ...p.c), new oc.gp_Dir(...pl.n), new oc.gp_Dir(...pl.x)), p.r));
      else if (p.c) mk = new oc.BRepBuilderAPI_MakeEdge(new oc.GC_MakeArcOfCircle(this.pnt(pl, ...p.from), this.pnt(pl, ...p.mid), this.pnt(pl, ...p.to)).Value(), vert(p.from), vert(p.to));
      else mk = new oc.BRepBuilderAPI_MakeEdge(vert(p.from), vert(p.to));
      if (!mk.IsDone()) throw new OpError("SKETCH_SOLVE: an edge could not be made"); const e = mk.Edge(); edges.set(p.key, { e, from: vert(p.from), ccw: true }); names.set(e, p.name); return p.whole && !p.ccw ? oc.TopoDS.Edge(e.Reversed()) : e;
    };
    const wire = (l) => { const mk = new oc.BRepBuilderAPI_MakeWire(); for (const p of l) mk.Add(edge(p)); if (!mk.IsDone()) throw new OpError("SKETCH_SOLVE: a loop could not be made"); return mk.Wire(); };
    const mk = new oc.BRepBuilderAPI_MakeFace(new oc.gp_Pln(this.pnt(pl, 0, 0), new oc.gp_Dir(...pl.n)), wire(r.outer), true); for (const h of r.inners) mk.Add(wire(h));
    if (!mk.IsDone()) throw new OpError("SKETCH_SOLVE: a region could not be made"); return { shape: mk.Face(), names };
  }

  // ---- operations
  extrude(id, faces, dir, z0, z1) {
    this.begin("extrude", id); if (!faces.length) throw new OpError("EXTRUDE_NO_SELECTED_REGION"); if (!(z1 - z0 > 1e-5)) throw new OpError("EXTRUDE_INVALID_DEPTH");
    const oc = this.oc, op = id.join("|"), out = [];
    for (const f of faces) {
      let shape = f.shape; if (Math.abs(z0) > 1e-9) shape = shape.Moved(this.location([[1, 0, 0], [0, 1, 0], [0, 0, 1]], dir.map((v) => v * z0)), false);
      const mk = new oc.BRepPrimAPI_MakePrism(shape, new oc.gp_Vec(...dir.map((v) => v * (z1 - z0))), false, true); mk.Build(new oc.Message_ProgressRange()); if (!mk.IsDone()) throw new OpError("EXTRUDE_FAILED");
      const from = new ShapeMap(oc), solid = this.explore(mk.Shape(), "solid")[0]; from.set(mk.FirstShape(), { created: id, hist: op + "|cap.START", cap: "START" }); from.set(mk.LastShape(), { created: id, hist: op + "|cap.END", cap: "END" });
      for (const e of this.explore(shape, "edge")) { const name = f.region ? f.region.names.get(e) : (f.body.edges.find((x) => x.shape.IsSame(e)) || { hist: "?" }).hist; for (const g of this.list(mk.Generated(e))) from.set(g, { created: id, hist: op + "|side." + name, cap: null }); }
      const b = this.addSolid(solid, id, (s) => from.get(s)); b.hist = op + "|" + (f.region ? "" : f.hist); out.push(b);
    }
    return out;
  }
  list(l) { const oc = this.oc, out = [], c = new oc.NCollection_List_TopoDS_Shape(l); while (!c.IsEmpty()) { out.push(c.First()); c.RemoveFirst(); } c.delete(); return out; }
  location(m, t) { const g = new this.oc.gp_Trsf(); g.SetValues(m[0][0], m[0][1], m[0][2], t[0], m[1][0], m[1][1], m[1][2], t[1], m[2][0], m[2][1], m[2][2], t[2]); return new this.oc.TopLoc_Location(g); }
  transform(id, bodies, m, t) {
    this.begin("transform", id); if (!bodies.length) throw new OpError("CANNOT_RESOLVE_ENTITIES"); const loc = this.location(m, t);
    for (const b of bodies) this.moveBody(b, b, loc, m, t);
  }
  moveBody(b, old, loc, m, t) {
    if (old.type === "MATE_CONNECTOR") { const c = old.cs; b.cs = { o: m.map((r, i) => r[0] * c.o[0] + r[1] * c.o[1] + r[2] * c.o[2] + t[i]), x: m.map((r) => r[0] * c.x[0] + r[1] * c.x[1] + r[2] * c.x[2]), z: m.map((r) => r[0] * c.z[0] + r[1] * c.z[1] + r[2] * c.z[2]) }; return; }
    const faces = old.faces; b.shape = old.shape.Moved(loc, false); let i = 0; this.read(b, () => faces[i++]);   // the same faces in the same order
  }
  pattern(id, bodies, transforms, names) {
    this.begin("pattern", id); transforms.forEach(({ m, t }, i) => { const loc = this.location(m, t); for (const old of bodies) { const b = { ...old, id: this.tid("J"), created: id, attrs: new Map(old.attrs), props: new Map(old.props), instance: names[i] }; this.moveBody(b, old, loc, m, t); b.hist = id.join("|") + "|" + names[i] + "|" + old.hist; for (const f of b.faces || []) { f.created = id; f.hist = b.hist + ":" + f.hist; } this.bodies.push(b); } });
  }
  remove(id, bodies) { this.begin("deleteBodies", id); if (!bodies.length) throw new OpError("CANNOT_RESOLVE_ENTITIES"); this.bodies = this.bodies.filter((b) => !bodies.includes(b) && !(b.owner && bodies.includes(b.owner))); }
  connector(id, cs, owner) { this.begin("mateConnector", id); if (!owner) throw new OpError("CANNOT_RESOLVE_ENTITIES"); const b = { id: this.tid("J"), kind: "body", type: "MATE_CONNECTOR", sketch: false, shape: null, cs, owner, created: id, hist: id.join("|"), attrs: new Map(), props: new Map(), faces: [], edges: [] }; this.bodies.push(b); return b; }

  boolean(id, kind, targets, tools, keepTools = false) {
    const oc = this.oc; this.begin("boolean", id); if (!tools.length || (kind !== "UNION" && !targets.length)) throw new OpError("BOOLEAN_INVALID"); const all = [...targets, ...tools];
    const shapes = (bs) => { const l = new oc.NCollection_List_TopoDS_Shape(); for (const b of bs) l.Append(b.shape); return l; };
    const run = (args, with_, cls) => {
      const op = new oc[cls](), P = new oc.Message_ProgressRange(); op.SetArguments(shapes(args)); op.SetTools(shapes(with_)); op.SetRunParallel(false); op.Build(P); if (!op.IsDone() || op.HasErrors()) throw new OpError("BOOLEAN_BAD_INPUT"); if (cls !== "BRepAlgoAPI_Cut") op.SimplifyResult(true, true, 1e-4);
      const from = new ShapeMap(oc), note = (s, f) => { if (!from.has(s)) from.set(s, f); };
      for (const b of [...args, ...with_]) for (const f of b.faces) { const mod = this.list(op.Modified(f.shape)); for (const m of mod) note(m, f); if (!mod.length && !op.IsDeleted(f.shape)) note(f.shape, f); }
      return { solids: this.explore(op.Shape(), "solid"), from: (s) => from.get(s) };
    };
    if (kind === "UNION") {
      const args = targets.length ? targets : [tools[0]], rest = targets.length ? tools : tools.slice(1), r = run(args, rest, "BRepAlgoAPI_Fuse"); if (r.solids.length === all.length) throw new OpError("BOOLEAN_UNION_NO_OP"); this.replace(args[0], r.solids, r.from, id); this.bodies = this.bodies.filter((b) => !all.includes(b) || b === args[0]);
    } else {
      let changed = false; const parts = kind === "SUBTRACTION" ? targets : [targets[0]];
      for (const b of parts) { const r = run([b], tools, kind === "SUBTRACTION" ? "BRepAlgoAPI_Cut" : "BRepAlgoAPI_Common"); if (r.solids.length !== 1 || this.volume(r.solids[0]) !== this.volume(b.shape)) changed = true; this.replace(b, r.solids, r.from, id); }
      if (!keepTools) this.bodies = this.bodies.filter((b) => !tools.includes(b)); this.noEffect = !changed;
    }
  }
  /** A body becomes these solids: the first one stays the body, the others are new ones with its attributes. */
  replace(body, solids, from, id) {
    if (!solids.length) { this.bodies = this.bodies.filter((b) => b !== body && b.owner !== body); return; }
    const like = { hist: body.hist, attrs: body.attrs, props: body.props }; body.shape = solids[0]; this.read(body, from); for (const s of solids.slice(1)) this.addSolid(s, id, from, like).hist = body.hist + "|part of " + id.join("|");
  }
  fillet(id, edges, r) {
    const oc = this.oc; this.begin("fillet", id); if (!edges.length) throw new OpError("CANNOT_RESOLVE_ENTITIES"); const body = edges[0].body, mk = new oc.BRepFilletAPI_MakeFillet(body.shape, oc.ChFi3d_FilletShape.ChFi3d_Rational); for (const e of edges) mk.Add(r, e.shape); mk.Build(new oc.Message_ProgressRange()); if (!mk.IsDone()) throw new OpError("FILLET_FAIL");
    const from = new ShapeMap(oc); for (const f of body.faces) { const mod = this.list(mk.Modified(f.shape)); for (const m of mod) from.set(m, f); if (!mod.length) from.set(f.shape, f); }
    for (const e of edges) for (const g of this.list(mk.Generated(e.shape))) from.set(g, { created: id, hist: id.join("|") + "|round:" + e.hist }); this.replace(body, this.explore(mk.Shape(), "solid"), (s) => from.get(s), id);
  }

  // ---- measuring
  volume(shape) { const g = new this.oc.GProp_GProps(); this.oc.BRepGProp.VolumeProperties(shape, g, true, false, false); const v = g.Mass(); g.delete(); return v; }
  area(face) { const g = new this.oc.GProp_GProps(); this.oc.BRepGProp.SurfaceProperties(face, g, false, false); const v = g.Mass(); g.delete(); return v; }
  box(shapes) { const b = new this.oc.Bnd_Box(); for (const s of shapes) this.oc.BRepBndLib.AddOptimal(s, b, false, false); if (b.IsVoid()) throw new OpError("CANNOT_RESOLVE_ENTITIES"); b.SetGap(0); const lo = b.CornerMin(), hi = b.CornerMax(); return [[lo.X(), lo.Y(), lo.Z()], [hi.X(), hi.Y(), hi.Z()]]; }
  surface(f) {
    if (f.surf) return f.surf; const oc = this.oc, a = new oc.BRepAdaptor_Surface(f.shape, true), T = oc.GeomAbs_SurfaceType, t = a.GetType(), back = f.shape.Orientation() === oc.TopAbs_Orientation.TopAbs_REVERSED, xyz = (p) => [p.X(), p.Y(), p.Z()];
    const type = t === T.GeomAbs_Plane ? "PLANE" : t === T.GeomAbs_Cylinder ? "CYLINDER" : t === T.GeomAbs_Cone ? "CONE" : t === T.GeomAbs_Sphere ? "SPHERE" : t === T.GeomAbs_Torus ? "TORUS" : "OTHER_SURFACE";
    f.surf = { type, uv: [a.FirstUParameter(), a.LastUParameter(), a.FirstVParameter(), a.LastVParameter()], at: (u, v) => { const p = new oc.gp_Pnt(), du = new oc.gp_Vec(), dv = new oc.gp_Vec(); a.D1(u, v, p, du, dv); let n = du.Crossed(dv); const l = n.Magnitude(), s = (back ? -1 : 1) / l, x = du.Magnitude(); return { p: xyz(p), n: xyz(n).map((c) => c * s), x: xyz(du).map((c) => c / x) }; } };
    return f.surf;
  }
  /** Is a point (mm) on a face / edge / in a body? */
  touches(e, p) {
    const v = new this.oc.BRepBuilderAPI_MakeVertex(new this.oc.gp_Pnt(...p)).Vertex();
    if (e.kind === "face") { const s = this.surface(e); if (s.type === "PLANE") { const q = s.at(0, 0); if (Math.abs(q.n[0] * (p[0] - q.p[0]) + q.n[1] * (p[1] - q.p[1]) + q.n[2] * (p[2] - q.p[2])) > 1e-5) return false; } }
    const d = new this.oc.BRepExtrema_DistShapeShape(); d.LoadS1(e.shape); d.LoadS2(v); d.Perform(new this.oc.Message_ProgressRange()); return d.IsDone() && d.Value() < 1e-5;
  }
  curve(e) {
    if (e.curve) return e.curve; const oc = this.oc, a = new oc.BRepAdaptor_Curve(e.shape), T = oc.GeomAbs_CurveType, t = a.GetType(), xyz = (p) => [p.X(), p.Y(), p.Z()], u0 = a.FirstParameter(), u1 = a.LastParameter();
    const at = (s) => { const p = new oc.gp_Pnt(), d = new oc.gp_Vec(); a.D1(u0 + (u1 - u0) * s, p, d); const l = d.Magnitude(); return { p: xyz(p), d: xyz(d).map((c) => c / l) }; };
    e.curve = { type: t === T.GeomAbs_Line ? "LINE" : t === T.GeomAbs_Circle ? "CIRCLE" : t === T.GeomAbs_Ellipse ? "ELLIPSE" : "OTHER_CURVE", at }; if (e.curve.type === "CIRCLE") { const c = a.Circle(), ax = c.Position(); e.curve.circle = { o: xyz(c.Location()), r: c.Radius(), z: xyz(ax.Direction()), x: xyz(ax.XDirection()) }; } return e.curve;
  }
}

/** Shapes as keys (the same face in another list is another object in JavaScript). */
export class ShapeMap {
  constructor(oc) { this.oc = oc; this.m = new Map(); }
  slot(s) { const h = this.oc.ReplicadShapeHasher.HashCode(s, 2147483647), l = this.m.get(h) || []; if (!l.length) this.m.set(h, l); return l; }
  get(s) { const e = this.slot(s).find((x) => x[0].IsSame(s)); return e && e[1]; }
  has(s) { return this.slot(s).some((x) => x[0].IsSame(s)); }
  set(s, v) { const l = this.slot(s), e = l.find((x) => x[0].IsSame(s)); if (e) e[1] = v; else l.push([s, v]); }
}
