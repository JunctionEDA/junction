//! What a catalogue part is drawn with: outlines, prisms and turned bodies, written as the features of a
//! part studio (sketches, extrudes, revolves, and any other feature the kernel has).
//!
//! Everything is said in the part's own millimetres, x y z, Z up.  A prism runs along an axis from one
//! coordinate to another, so nothing has to be worked out about sketch planes and their normals:
//!
//!   d.prism("base", "Base", Op::New, Axis::Z, 0.0, 8.0, &[rounded(-20.0, -10.0, 20.0, 10.0, 3.0)]);
//!   d.prism("holes", "Mounting holes", Op::Cut, Axis::Z, 0.0, 8.0, &[circle([-12.0, 0.0], 2.0), circle([12.0, 0.0], 2.0)]);
//!   d.turn("shaft", "Shaft", Op::Add, Axis::Z, [0.0, 0.0, 0.0], &[[0.0, 8.0], [2.5, 8.0], [2.5, 28.0], [0.0, 28.0]]);
//!
//! The two coordinates of an outline are the other two axes in order: (x, y) for a prism along Z, (x, z)
//! along Y, (y, z) along X.  A turned profile is (radius, coordinate along the axis).
//!
//! A loop inside another loop of the same prism is a hole in it, and builds in half the time of a hole cut afterwards;
//! a loop inside that hole is a separate piece, so do not nest a third.  Loops of one prism must not cross.

use std::collections::BTreeMap;

use serde_json::{json, Map, Value};

pub type P = [f64; 2];
const TAU: f64 = std::f64::consts::TAU;

pub fn round(v: f64) -> f64 { let r = (v * 1e6).round() / 1e6; if r == 0.0 { 0.0 } else { r } }
pub fn deg(a: f64) -> f64 { a.to_radians() }
/// The point `r` from `c` at `a` degrees.
pub fn polar(c: P, r: f64, a: f64) -> P { [c[0] + r * deg(a).cos(), c[1] + r * deg(a).sin()] }

// ------------------------------------------------------------------ outlines

#[derive(Debug, Clone)]
pub enum Seg { Line(P), Arc { c: P, to: P, ccw: bool } }

/// A closed outline.
#[derive(Debug, Clone)]
pub enum Loop { Path { start: P, segs: Vec<Seg> }, Circle { c: P, r: f64 } }

/// A path being drawn; the last curve must end on the start (`close` adds the line that does).
pub struct Pen { start: P, at: P, segs: Vec<Seg> }
pub fn pen(start: P) -> Pen { Pen { start, at: start, segs: Vec::new() } }
impl Pen {
    pub fn line(mut self, to: P) -> Pen { if dist(self.at, to) > 1e-7 { self.segs.push(Seg::Line(to)); self.at = to; } self }
    /// An arc about `c` to `to`, counter-clockwise or not.  Both ends must be equally far from `c`.
    pub fn arc(mut self, c: P, to: P, ccw: bool) -> Pen {
        debug_assert!((dist(c, self.at) - dist(c, to)).abs() < 1e-4, "an arc's ends are {} and {} from its centre", dist(c, self.at), dist(c, to));
        self.segs.push(Seg::Arc { c, to, ccw });
        self.at = to;
        self
    }
    pub fn close(self) -> Loop { let s = self.start; let p = self.line(s); Loop::Path { start: p.start, segs: p.segs } }
}
fn dist(a: P, b: P) -> f64 { (a[0] - b[0]).hypot(a[1] - b[1]) }

pub fn circle(c: P, r: f64) -> Loop { Loop::Circle { c, r } }
pub fn poly(pts: &[P]) -> Loop { let mut p = pen(pts[0]); for q in &pts[1..] { p = p.line(*q); } p.close() }
pub fn rect(x0: f64, y0: f64, x1: f64, y1: f64) -> Loop { poly(&[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]) }
/// A rectangle with rounded corners.
pub fn rounded(x0: f64, y0: f64, x1: f64, y1: f64, r: f64) -> Loop {
    if r <= 1e-6 { return rect(x0, y0, x1, y1); }
    pen([x0 + r, y0]).line([x1 - r, y0]).arc([x1 - r, y0 + r], [x1, y0 + r], true).line([x1, y1 - r]).arc([x1 - r, y1 - r], [x1 - r, y1], true)
        .line([x0 + r, y1]).arc([x0 + r, y1 - r], [x0, y1 - r], true).line([x0, y0 + r]).arc([x0 + r, y0 + r], [x0 + r, y0], true).close()
}
/// A rectangle with its corners cut at 45°, `c` along each side.
pub fn chamfered(x0: f64, y0: f64, x1: f64, y1: f64, c: f64) -> Loop {
    if c <= 1e-6 { return rect(x0, y0, x1, y1); }
    poly(&[[x0 + c, y0], [x1 - c, y0], [x1, y0 + c], [x1, y1 - c], [x1 - c, y1], [x0 + c, y1], [x0, y1 - c], [x0, y0 + c]])
}
/// A round-ended slot between two centres.
pub fn slot(a: P, b: P, r: f64) -> Loop { hull(&[(a, r), (b, r)]) }
/// A regular hexagon by its width across flats; `pointed_x`: two corners on the x axis (two flats level).
pub fn hexagon(c: P, across: f64, pointed_x: bool) -> Loop {
    let r = across / 3f64.sqrt();
    let pts: Vec<P> = (0..6).map(|i| polar(c, r, 60.0 * i as f64 + if pointed_x { 0.0 } else { 30.0 })).collect();
    poly(&pts)
}
/// A round shaft with one flat: the distance from the axis to the flat is `flat`, facing `facing` degrees.
pub fn d_shaft(c: P, r: f64, flat: f64, facing: f64) -> Loop {
    let half = (flat / r).clamp(-1.0, 1.0).acos().to_degrees();
    let (a, b) = (polar(c, r, facing + half), polar(c, r, facing - half));
    pen(a).arc(c, b, true).close()
}
/// A flat ring with a gap `gap` degrees wide facing `facing`: a retaining ring.
pub fn open_ring(c: P, ri: f64, ro: f64, gap: f64, facing: f64) -> Loop {
    let (a, b) = (facing + gap / 2.0, facing - gap / 2.0);
    pen(polar(c, ro, a)).arc(c, polar(c, ro, b), true).line(polar(c, ri, b)).arc(c, polar(c, ri, a), false).close()
}
/// The outline round a set of circles as a taut band lies round them (an oval flange, a lever, a rounded triangle).
/// The circles are given counter-clockwise, each touching the band.
pub fn hull(circles: &[(P, f64)]) -> Loop {
    if circles.len() == 1 { return circle(circles[0].0, circles[0].1); }
    // the outer tangent from circle a to circle b, both on its left
    let tangent = |a: (P, f64), b: (P, f64)| -> (P, P) {
        let (dx, dy) = (b.0[0] - a.0[0], b.0[1] - a.0[1]);
        let d = dx.hypot(dy);
        let base = dy.atan2(dx);
        let off = ((a.1 - b.1) / d).clamp(-1.0, 1.0).acos();
        let n = base - off;
        ([a.0[0] + a.1 * n.cos(), a.0[1] + a.1 * n.sin()], [b.0[0] + b.1 * n.cos(), b.0[1] + b.1 * n.sin()])
    };
    let n = circles.len();
    let first = tangent(circles[0], circles[1]).0;
    let mut p = pen(first);
    for i in 0..n {
        let (a, b, c) = (circles[i], circles[(i + 1) % n], circles[(i + 2) % n]);
        let to = tangent(a, b).1;
        p = p.line(to);
        let next = tangent(b, c).0;
        if b.1 > 1e-9 && dist(to, next) > 1e-7 { p = p.arc(b.0, next, true); }
    }
    p.close()
}

impl Loop {
    fn map(&self, f: impl Fn(P) -> P, mirrored: bool) -> Loop {
        match self {
            Loop::Circle { c, r } => Loop::Circle { c: f(*c), r: *r },
            Loop::Path { start, segs } => Loop::Path { start: f(*start), segs: segs.iter().map(|s| match s { Seg::Line(p) => Seg::Line(f(*p)), Seg::Arc { c, to, ccw } => Seg::Arc { c: f(*c), to: f(*to), ccw: *ccw != mirrored } }).collect() },
        }
    }
    pub fn moved(&self, dx: f64, dy: f64) -> Loop { self.map(|p| [p[0] + dx, p[1] + dy], false) }
    /// Turned about the origin, degrees counter-clockwise.
    pub fn turned(&self, a: f64) -> Loop { let (c, s) = (deg(a).cos(), deg(a).sin()); self.map(|p| [p[0] * c - p[1] * s, p[0] * s + p[1] * c], false) }
    /// Mirrored left to right (x → −x).
    pub fn flipped_x(&self) -> Loop { self.map(|p| [-p[0], p[1]], true) }
    /// Mirrored top to bottom (y → −y).
    pub fn flipped_y(&self) -> Loop { self.map(|p| [p[0], -p[1]], true) }
    fn swapped(&self) -> Loop { self.map(|p| [p[1], p[0]], true) }
    /// As a polyline, for the picture and the box.
    pub fn points(&self) -> Vec<P> {
        match self {
            Loop::Circle { c, r } => (0..48).map(|i| polar(*c, *r, 7.5 * i as f64)).collect(),
            Loop::Path { start, segs } => {
                let (mut at, mut out) = (*start, vec![*start]);
                for s in segs {
                    match s {
                        Seg::Line(p) => { out.push(*p); at = *p; }
                        Seg::Arc { c, to, ccw } => {
                            let r = dist(*c, at);
                            let (a0, mut a1) = ((at[1] - c[1]).atan2(at[0] - c[0]), (to[1] - c[1]).atan2(to[0] - c[0]));
                            if *ccw { while a1 <= a0 + 1e-9 { a1 += TAU; } } else { while a1 >= a0 - 1e-9 { a1 -= TAU; } }
                            let n = ((a1 - a0).abs() / TAU * 48.0).ceil().max(1.0) as usize;
                            for i in 1..n { let a = a0 + (a1 - a0) * i as f64 / n as f64; out.push([c[0] + r * a.cos(), c[1] + r * a.sin()]); }
                            out.push(*to);
                            at = *to;
                        }
                    }
                }
                out.pop();   // the last point is the first again
                out
            }
        }
    }
    /// xmin, ymin, xmax, ymax: exact, arcs included.
    pub fn bounds(&self) -> [f64; 4] {
        let mut b = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
        let mut add = |p: P| { b[0] = b[0].min(p[0]); b[1] = b[1].min(p[1]); b[2] = b[2].max(p[0]); b[3] = b[3].max(p[1]); };
        match self {
            Loop::Circle { c, r } => { add([c[0] - r, c[1] - r]); add([c[0] + r, c[1] + r]); }
            Loop::Path { start, segs } => {
                let mut at = *start;
                add(at);
                for s in segs {
                    match s {
                        Seg::Line(p) => { add(*p); at = *p; }
                        Seg::Arc { c, to, ccw } => {
                            let r = dist(*c, at);
                            let (mut a0, mut a1) = ((at[1] - c[1]).atan2(at[0] - c[0]), (to[1] - c[1]).atan2(to[0] - c[0]));
                            if !*ccw { std::mem::swap(&mut a0, &mut a1); }
                            while a1 <= a0 + 1e-9 { a1 += TAU; }
                            for q in -4..=8 { let a = q as f64 * TAU / 4.0; if a > a0 && a < a1 { add([c[0] + r * a.cos(), c[1] + r * a.sin()]); } }
                            add(*to);
                            at = *to;
                        }
                    }
                }
            }
        }
        b
    }
    /// Every curve's end is where the next begins, and nothing is of no length.
    pub fn problem(&self) -> Option<String> {
        match self {
            Loop::Circle { r, .. } => (*r <= 1e-6).then(|| "a circle of no radius".to_string()),
            Loop::Path { start, segs } => {
                let mut at = *start;
                for (i, s) in segs.iter().enumerate() {
                    let to = match s { Seg::Line(p) => *p, Seg::Arc { c, to, .. } => { if (dist(*c, at) - dist(*c, *to)).abs() > 1e-4 { return Some(format!("curve {i}: an arc's ends are {:.4} and {:.4} from its centre", dist(*c, at), dist(*c, *to))); } *to } };
                    if dist(at, to) < 1e-5 { return Some(format!("curve {i} has no length")); }
                    at = to;
                }
                (dist(at, *start) > 1e-5 || segs.len() < 2).then(|| "the outline is not closed".to_string())
            }
        }
    }
}

// ------------------------------------------------------------------ sketches

#[derive(Default)]
struct Sk { ents: Map<String, Value>, n: usize }
impl Sk {
    fn pt(&mut self, p: P) -> String { self.n += 1; let id = format!("p{}", self.n); self.ents.insert(id.clone(), json!({ "type": "point", "x": p[0], "y": p[1] })); id }
    fn curve(&mut self, v: Value) { self.n += 1; self.ents.insert(format!("c{}", self.n), v); }
    fn add(&mut self, l: &Loop) {
        match l {
            Loop::Circle { c, r } => { let id = self.pt([round(c[0]), round(c[1])]); self.curve(json!({ "type": "circle", "center": id, "r": round(*r) })); }
            Loop::Path { start, segs } => {
                let first = self.pt(*start);
                let mut at = first.clone();
                for (i, s) in segs.iter().enumerate() {
                    let last = i + 1 == segs.len();
                    let to = match s { Seg::Line(p) => *p, Seg::Arc { to, .. } => *to };
                    let end = if last { first.clone() } else { self.pt(to) };
                    match s {
                        Seg::Line(_) => self.curve(json!({ "type": "line", "a": at, "b": end })),
                        // an arc of the sketch runs counter-clockwise from its start to its end
                        Seg::Arc { c, ccw, .. } => { let centre = self.pt(*c); let (a, b) = if *ccw { (&at, &end) } else { (&end, &at) }; self.curve(json!({ "type": "arc", "center": centre, "start": a, "end": b })); }
                    }
                    at = end;
                }
            }
        }
    }
    fn axis(&mut self, a: P, b: P) { let (a, b) = (self.pt(a), self.pt(b)); self.curve(json!({ "type": "line", "a": a, "b": b, "construction": true })); }
    fn data(self) -> Value { json!({ "version": 1, "entities": Value::Object(self.ents), "constraints": {} }) }
}

// ------------------------------------------------------------------ the part being drawn

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Axis { X, Y, Z }
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Op { New, Add, Cut }
impl Op { pub fn key(self) -> &'static str { match self { Op::New => "new", Op::Add => "add", Op::Cut => "remove" } } }

#[derive(Default)]
pub struct Draw {
    features: Vec<Value>,
    /// the body's material: a starter material's id ("steel", "aluminium", "brass", "abs", "rubber", …)
    material: String,
    /// a material of its own: name, density (g/cm³), colour
    own: Option<(String, f64, String)>,
    /// feature id → colour of the faces it made
    colours: BTreeMap<String, String>,
    body_colour: Option<String>,
    bbox: Option<[f64; 6]>,
    picture: Vec<Vec<P>>,
    /// what the picture is looked at along, set by the first body
    seen: Option<(Axis, bool)>,
    own_picture: bool,
    problems: Vec<String>,
}

impl Draw {
    /// `material`: "steel", "stainless-steel", "aluminium", "brass", "copper", "abs", "nylon", "acrylic", "fr4", "rubber", …
    pub fn new(material: &str) -> Draw { Draw { material: material.to_string(), ..Default::default() } }
    /// A part of several materials (a motor): one density for the whole of it, so that its mass is right, and a colour.
    pub fn mixed(name: &str, density: f64, colour: &str) -> Draw { Draw { material: "own".into(), own: Some((name.to_string(), density, colour.to_string())), ..Default::default() } }

    /// Any feature of the modelling kernel, with its parameters as a part studio stores them.  What it adds to the
    /// part's box is said with `bounds`.
    pub fn feature(&mut self, id: &str, kind: &str, name: &str, params: Value) {
        const D: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
        if self.features.iter().any(|f| f["id"] == id) { self.problems.push(format!("two features are called \"{id}\"")); }
        let n = self.features.len();
        let order = format!("{}{}", D[10 + n / 61] as char, D[1 + n % 61] as char);
        self.features.push(json!({ "id": id, "type": "feature", "featureType": kind, "name": name, "order": order, "params": params }));
    }
    /// The colour of the whole part ("#rrggbb"), in place of its material's.
    pub fn colour(&mut self, colour: &str) { self.body_colour = Some(colour.to_string()); }
    /// The colour of the faces one feature made.
    pub fn paint(&mut self, feature: &str, colour: &str) { self.colours.insert(feature.to_string(), colour.to_string()); }
    /// Make the part's box at least this: xmin, ymin, zmin, xmax, ymax, zmax.  Only for what `feature` draws.
    pub fn bounds(&mut self, b: [f64; 6]) { self.grow(b); }
    /// The picture of the part in the search results, in place of the one worked out: closed loops, y up.
    pub fn picture(&mut self, loops: Vec<Vec<P>>) { self.picture = loops; self.own_picture = true; }

    fn grow(&mut self, b: [f64; 6]) {
        let now = self.bbox.get_or_insert([f64::MAX, f64::MAX, f64::MAX, f64::MIN, f64::MIN, f64::MIN]);
        for i in 0..3 { now[i] = now[i].min(b[i]); now[i + 3] = now[i + 3].max(b[i + 3]); }
    }

    fn sketch(&mut self, id: &str, name: &str, plane: Value, sk: Sk) { self.feature(id, "sketch", name, json!({ "plane": plane, "sketch": sk.data() })); }

    /// `outline` swept along `axis` from the coordinate `from` to `to` (`from` < `to`).
    pub fn prism(&mut self, id: &str, name: &str, op: Op, axis: Axis, from: f64, to: f64, outline: &[Loop]) {
        if to - from <= 1e-6 { self.problems.push(format!("{id}: from {from} to {to} is no height")); return; }
        if outline.is_empty() { self.problems.push(format!("{id}: nothing to extrude")); return; }
        let mut sk = Sk::default();
        for (i, l) in outline.iter().enumerate() {
            if let Some(p) = l.problem() { self.problems.push(format!("{id}, outline {i}: {p}")); }
            sk.add(l);
            if op != Op::Cut {
                let b = l.bounds();
                self.grow(match axis { Axis::Z => [b[0], b[1], from, b[2], b[3], to], Axis::Y => [b[0], from, b[1], b[2], to, b[3]], Axis::X => [from, b[0], b[1], to, b[2], b[3]] });
            }
        }
        // the sketch planes: Top looks along +Z, Right along +X, Front along −Y (so a prism along +Y goes against it)
        let (plane, flip) = match axis { Axis::Z => ("top", false), Axis::Y => ("front", true), Axis::X => ("right", false) };
        let sid = format!("{id}-sketch");
        self.sketch(&sid, &format!("{name} outline"), json!({ "kind": "plane", "plane": plane }), sk);
        let start = round(from);
        self.feature(id, "extrude", name, json!({
            "bodyType": "solid", "profile": { "sketch": sid, "regions": null }, "operation": op.key(), "endType": "blind", "depth": round(to - from), "face": null, "flip": flip,
            "startType": if start == 0.0 { "sketch" } else { "offset" }, "startOffset": start,
            "second": false, "secondType": "blind", "secondDepth": 10, "draft": false, "draftAngle": 3, "thin": false, "thickness": 1, "thinSide": "inside", "targets": [],
        }));
        if !self.own_picture {
            let (seen, along) = *self.seen.get_or_insert((axis, true));
            if seen == axis && along { for l in outline { self.picture.push(l.points()); } }
        }
    }

    /// `profile`, a closed outline of (radius, coordinate along the axis), turned all the way about the line
    /// parallel to `axis` through `through`.
    pub fn turn_loop(&mut self, id: &str, name: &str, op: Op, axis: Axis, through: [f64; 3], profile: &Loop) {
        if let Some(p) = profile.problem() { self.problems.push(format!("{id}: {p}")); }
        let b = profile.bounds();
        if b[0] < -1e-6 { self.problems.push(format!("{id}: the profile crosses its axis")); }
        let (r, lo, hi) = (b[2], b[1], b[3]);
        let [x, y, z] = through;
        // the sketch: Front for Z and X, Right for Y; `shift` is how far the axis lies off that plane's own axis,
        // `off` how far the plane stands off the default one, along its normal
        let (plane, sk_profile, shift, off, a, c): (&str, Loop, P, f64, P, P) = match axis {
            Axis::Z => ("front", profile.clone(), [x, 0.0], -y, [x, lo], [x, hi]),
            Axis::X => ("front", profile.swapped(), [0.0, z], -y, [lo, z], [hi, z]),
            Axis::Y => ("right", profile.swapped(), [0.0, z], x, [lo, z], [hi, z]),
        };
        let mut sk = Sk::default();
        sk.add(&sk_profile.moved(shift[0], shift[1]));
        let centred = shift == [0.0, 0.0];
        if !centred { sk.axis(a, c); }
        let on = if off.abs() < 1e-9 { json!({ "kind": "plane", "plane": plane }) } else {
            let pid = format!("{id}-plane");
            self.feature(&pid, "plane", &format!("{name} plane"), json!({ "method": "offset", "ref": { "kind": "plane", "plane": plane }, "distance": round(off.abs()), "flip": off < 0.0, "points": [], "faces": [], "axis": null, "angle": 45, "curve": null, "position": 0, "cylinder": null }));
            json!({ "kind": "datum", "feature": pid })
        };
        let sid = format!("{id}-sketch");
        self.sketch(&sid, &format!("{name} profile"), on, sk);
        self.feature(id, "revolve", name, json!({
            "bodyType": "solid", "profile": { "sketch": sid, "regions": null }, "operation": op.key(), "axisType": if !centred { "line" } else if axis == Axis::Z { "y" } else { "x" },
            "axisEdge": null, "endType": "full", "angle": 360, "flip": false, "targets": [],
        }));
        if op != Op::Cut {
            self.grow(match axis { Axis::Z => [x - r, y - r, lo, x + r, y + r, hi], Axis::X => [lo, y - r, z - r, hi, y + r, z + r], Axis::Y => [x - r, lo, z - r, x + r, hi, z + r] });
        }
        if !self.own_picture {
            let (seen, along) = *self.seen.get_or_insert((axis, false));
            if seen == axis {
                if along {
                    // looked at along the axis: the outside circle
                    let c = match axis { Axis::Z => [x, y], Axis::Y => [x, z], Axis::X => [y, z] };
                    self.picture.push(circle(c, r).points());
                } else {
                    // from the side: the profile and its mirror image, upright for Z and lying for the others
                    let half = profile.points();
                    let side: Vec<P> = half.iter().copied().chain(half.iter().rev().map(|p| [-p[0], p[1]])).collect();
                    self.picture.push(side.iter().map(|p| match axis { Axis::Z => [p[0] + x, p[1]], Axis::X => [p[1], p[0] + z], Axis::Y => [p[1], p[0] + z] }).collect());
                }
            }
        }
    }
    /// The same from straight lines: (radius, coordinate along the axis) points of a closed outline.
    pub fn turn(&mut self, id: &str, name: &str, op: Op, axis: Axis, through: [f64; 3], profile: &[P]) { self.turn_loop(id, name, op, axis, through, &poly(profile)); }

    // -------------------------------------------------------------- what comes out

    pub fn problems(&self) -> &[String] { &self.problems }
    /// xmin, ymin, zmin, xmax, ymax, zmax
    pub fn bbox(&self) -> [f64; 6] { self.bbox.unwrap_or([0.0; 6]) }
    pub fn extent(&self) -> [f64; 3] { let b = self.bbox(); [0, 1, 2].map(|i| ((b[i + 3] - b[i]) * 1000.0).round() / 1000.0) }
    /// The body: the part has one, made by the first feature that makes a new body.
    fn body(&self) -> String { self.features.iter().find(|f| f["params"]["operation"] == "new").and_then(|f| f["id"].as_str()).unwrap_or("body").to_string() }
    pub fn bodies(&self) -> usize { self.features.iter().filter(|f| f["params"]["operation"] == "new").count() }

    /// The part studio's items, without the one that says which standard part it is.
    pub fn items(&self) -> Vec<Value> {
        let body = self.body();
        let mut items = self.features.clone();
        let mut materials = json!({ "id": "materials", "type": "materials", "assign": { body.clone(): self.material } });
        if let Some((name, density, colour)) = &self.own { materials["library"] = json!({ "own": { "name": name, "density": density, "color": colour } }); }
        items.push(materials);
        if self.body_colour.is_some() || !self.colours.is_empty() {
            let mut look = Map::new();
            if let Some(c) = &self.body_colour { look.insert("color".into(), json!(c)); }
            if !self.colours.is_empty() { look.insert("faces".into(), Value::Object(self.colours.iter().map(|(f, c)| (format!("{f}:*"), json!(c))).collect())); }
            items.push(json!({ "id": "appearance", "type": "appearance", "bodies": { body: Value::Object(look) } }));
        }
        items
    }

    /// The part's outline as an SVG path in a box of its own: `{ d, box: [x, y, w, h] }`, y down.
    pub fn thumbnail(&self) -> Value {
        let (mut x0, mut y0, mut x1, mut y1) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
        for p in self.picture.iter().flatten() { x0 = x0.min(p[0]); x1 = x1.max(p[0]); y0 = y0.min(-p[1]); y1 = y1.max(-p[1]); }
        if x0 > x1 { return json!({ "d": "", "box": [0, 0, 1, 1] }); }
        let r = |v: f64| (v * 100.0).round() / 100.0;
        let mut d = String::new();
        for l in &self.picture {
            for (i, p) in l.iter().enumerate() { d.push_str(&format!("{}{} {}", if i == 0 { "M" } else { "L" }, r(p[0]), r(-p[1]))); }
            d.push('Z');
        }
        json!({ "d": d, "box": [r(x0), r(y0), r(x1 - x0), r(y1 - y0)] })
    }
}
