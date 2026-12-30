//! Stepper motors and what they are mounted with.
//!
//!   nema    NEMA 8, 11, 14, 16, 17, 23, 24 and 34 hybrid stepper motors, by body length and shaft
//!
//! A motor's mounting face is on Z = 0, its body below and its shaft up; the connector or the leads are at the back, on −Y.
//!
//! Dimensions: the mounting faces (square, hole spacing, pilot, shaft) are those of NEMA ICS 16 and of the metric
//! motors sold as such; lengths, shafts and masses from the makers' lists: https://www.omc-stepperonline.com
//! (17HS…, 23HS45-4204S: 113 mm, Ø10 × 24, 1.6 kg; 34HS31-5504S: 80 mm, Ø14 × 35, key 25 long, 2.3 kg) and
//! https://cdn.shopify.com/s/files/1/0058/3145/8904/files/nema-34-stepper-motor-specs.pdf (NEMA 34 masses).
//! The end caps, the depth of the tapped holes and the length of a shaft's flat are typical.

use super::draw::*;
use super::{found, num, value, Family, Found, Opt, Part, Query, EXACT, NAMED, SIZED};

const CAP: &str = "#c2c6cb";
const CORE: &str = "#24262a";
const MACHINED: &str = "#d6d9dd";
const STEEL: &str = "#aab0b7";
const SCREW: &str = "#7d838b";
const NYLON: &str = "#efece0";
const BLACK: &str = "#1c1d20";

// ------------------------------------------------------------------ the frames

/// How a frame is screwed down.
#[derive(Clone, Copy)]
enum Fix {
    /// four tapped holes in the face: the thread, its nominal diameter, how deep
    Tapped(&'static str, f64, f64),
    /// four holes through a flange, the corners behind it cut away for the screws: hole, flange thickness, cut-away radius, the screw it takes
    Flange(f64, f64, f64, &'static str),
}
#[derive(Clone, Copy)]
enum Cut {
    /// a flat: across it to the far side, and how long
    Flat(f64, f64),
    /// a key in its seat: width, height, how deep it sits, how long
    Key(f64, f64, f64, f64),
}
/// diameter, length beyond the mounting face, what is cut into it
type Shaft = (f64, f64, Cut);

struct Frame {
    nema: &'static str,
    /// what the size is called in millimetres ("42 stepper")
    metric: f64,
    side: f64,
    /// between the mounting holes, both ways
    holes: f64,
    fix: Fix,
    /// the round boss on the face: diameter, height
    pilot: (f64, f64),
    /// how much is taken off each corner of a tapped frame's end caps; the corner radius of a flange
    corner: f64,
    /// the thickness of the front and the rear end cap of all but the shortest
    caps: (f64, f64),
    /// the usual lengths and what each weighs in grams, the most usual first
    lengths: &'static [(f64, f64)],
    /// the shortest and longest that are made
    range: (f64, f64),
    /// the shafts it comes with; which of them at a length is `shafts`
    shafts: &'static [Shaft],
}
static FRAMES: &[Frame] = &[
    Frame { nema: "8", metric: 20.0, side: 20.3, holes: 16.0, fix: Fix::Tapped("M2", 2.0, 2.5), pilot: (16.0, 1.5), corner: 1.6, caps: (7.5, 6.5), range: (24.0, 50.0),
        lengths: &[(28.0, 60.0), (30.0, 60.0), (33.0, 70.0), (38.0, 80.0), (42.0, 100.0)], shafts: &[(4.0, 15.0, Cut::Flat(3.5, 10.0))] },
    Frame { nema: "11", metric: 28.0, side: 28.2, holes: 23.0, fix: Fix::Tapped("M2.5", 2.5, 2.5), pilot: (22.0, 2.0), corner: 2.0, caps: (8.5, 7.5), range: (26.0, 60.0),
        lengths: &[(45.0, 140.0), (32.0, 110.0), (40.0, 130.0), (51.0, 200.0)], shafts: &[(5.0, 20.0, Cut::Flat(4.5, 15.0))] },
    Frame { nema: "14", metric: 35.0, side: 35.2, holes: 26.0, fix: Fix::Tapped("M3", 3.0, 4.5), pilot: (22.0, 2.0), corner: 3.6, caps: (9.5, 8.5), range: (18.0, 65.0),
        lengths: &[(34.0, 180.0), (20.0, 90.0), (26.0, 130.0), (28.0, 140.0), (40.0, 220.0), (52.0, 320.0)], shafts: &[(5.0, 22.0, Cut::Flat(4.5, 15.0))] },
    Frame { nema: "16", metric: 39.0, side: 39.3, holes: 31.0, fix: Fix::Tapped("M3", 3.0, 4.5), pilot: (22.0, 2.0), corner: 3.4, caps: (10.5, 9.0), range: (18.0, 60.0),
        lengths: &[(34.0, 180.0), (20.0, 120.0), (25.0, 150.0), (38.0, 200.0), (44.0, 250.0)], shafts: &[(5.0, 22.0, Cut::Flat(4.5, 15.0))] },
    Frame { nema: "17", metric: 42.0, side: 42.3, holes: 31.0, fix: Fix::Tapped("M3", 3.0, 4.5), pilot: (22.0, 2.0), corner: 4.4, caps: (11.0, 9.5), range: (18.0, 80.0),
        lengths: &[(48.0, 400.0), (20.0, 130.0), (23.0, 150.0), (25.0, 170.0), (28.0, 200.0), (34.0, 220.0), (38.0, 270.0), (40.0, 280.0), (60.0, 500.0)], shafts: &[(5.0, 24.0, Cut::Flat(4.5, 15.0))] },
    Frame { nema: "23", metric: 57.0, side: 56.4, holes: 47.14, fix: Fix::Flange(5.0, 4.8, 5.6, "M4 or M5"), pilot: (38.1, 1.6), corner: 4.6, caps: (13.8, 11.0), range: (38.0, 160.0),
        lengths: &[(56.0, 700.0), (41.0, 450.0), (51.0, 600.0), (76.0, 1000.0), (82.0, 1100.0), (100.0, 1350.0), (112.0, 1600.0)],
        shafts: &[(6.35, 21.0, Cut::Flat(5.8, 15.0)), (8.0, 21.0, Cut::Flat(7.5, 15.0)), (10.0, 24.0, Cut::Flat(9.5, 20.0))] },
    Frame { nema: "24", metric: 60.0, side: 60.0, holes: 47.14, fix: Fix::Flange(5.0, 6.5, 7.6, "M4 or M5"), pilot: (38.1, 1.6), corner: 5.5, caps: (15.5, 12.0), range: (40.0, 130.0),
        lengths: &[(88.0, 1400.0), (56.0, 770.0), (65.0, 950.0), (100.0, 1600.0)], shafts: &[(8.0, 21.0, Cut::Flat(7.5, 15.0)), (10.0, 24.0, Cut::Flat(9.5, 20.0))] },
    Frame { nema: "34", metric: 86.0, side: 86.0, holes: 69.6, fix: Fix::Flange(6.5, 10.0, 9.6, "M6"), pilot: (73.025, 1.6), corner: 8.0, caps: (19.0, 17.0), range: (60.0, 200.0),
        lengths: &[(80.0, 2300.0), (66.0, 1700.0), (98.0, 2900.0), (118.0, 3900.0), (150.0, 5300.0), (156.0, 5500.0)],
        shafts: &[(14.0, 35.0, Cut::Key(5.0, 5.0, 3.0, 25.0)), (12.7, 32.0, Cut::Flat(11.7, 25.0))] },
];
fn frame(nema: &str) -> Option<&'static Frame> { FRAMES.iter().find(|f| f.nema == nema) }

impl Frame {
    fn half(&self) -> f64 { self.side / 2.0 }
    fn at_holes(&self) -> [P; 4] { let h = self.holes / 2.0; [[-h, -h], [h, -h], [h, h], [-h, h]] }
    /// The mass at any length, between those of the usual ones.
    fn grams(&self, l: f64) -> f64 {
        let mut t: Vec<(f64, f64)> = self.lengths.to_vec();
        t.sort_by(|a, b| a.0.total_cmp(&b.0));
        let i = t.windows(2).position(|w| l <= w[1].0).unwrap_or(t.len() - 2);
        let (a, b) = (t[i], t[i + 1]);
        a.1 + (b.1 - a.1) * (l - a.0) / (b.0 - a.0)
    }
    /// The shafts a motor this long is sold with, the most usual first: the long NEMA 23s come with 8 and 10 mm.
    fn shafts(&self, l: f64) -> Vec<&'static Shaft> {
        let mut s: Vec<&'static Shaft> = self.shafts.iter().collect();
        if self.nema == "23" { if l > 90.0 { s.rotate_left(1); } else { s.truncate(2); } }
        s
    }
    /// The thickness of the front and of the rear end cap of a motor this long.
    fn caps_at(&self, l: f64) -> (f64, f64) {
        match self.fix {
            Fix::Tapped(_, _, deep) => ((l * 0.27).max(deep + 1.0).min(self.caps.0), (l * 0.24).max(5.5).min(self.caps.1)),
            Fix::Flange(_, t, _, _) => ((t + (l * 0.15).max(5.0)).min(self.caps.0), (l * 0.2).max(9.0).min(self.caps.1)),
        }
    }
    /// What the body looks like from the front, `inset` smaller all round, behind the flange if it has one.
    fn outline(&self, inset: f64) -> Loop {
        let a = self.half() - inset;
        match self.fix {
            Fix::Tapped(..) => chamfered(-a, -a, a, a, self.corner + inset * 4.0),
            Fix::Flange(_, _, r, _) => notched(a, self.holes / 2.0, r + inset),
        }
    }
    fn flange(&self) -> Loop { let a = self.half(); rounded(-a, -a, a, a, self.corner) }
}
/// A square of half side `a` with its corners cut away round the points (±h, ±h) by `r`.
fn notched(a: f64, h: f64, r: f64) -> Loop {
    let y = h - (r * r - (a - h) * (a - h)).sqrt();
    pen([a, -y]).line([a, y]).arc([h, h], [y, a], false).line([-y, a]).arc([-h, h], [-a, y], false)
        .line([-a, -y]).arc([-h, -h], [-y, -a], false).line([y, -a]).arc([h, -h], [a, -y], false).close()
}
fn area(l: &Loop) -> f64 {
    let p = l.points();
    (0..p.len()).map(|i| { let (a, b) = (p[i], p[(i + 1) % p.len()]); a[0] * b[1] - b[0] * a[1] }).sum::<f64>().abs() / 2.0
}

// ------------------------------------------------------------------ drawing one

/// One slice of a motor's body: feature, name, from, to, outline, colour.
struct Slab { id: &'static str, name: &'static str, lo: f64, hi: f64, outline: Loop, colour: &'static str }

/// The body of a motor `l` long whose front is at `z`, from the front to the back.
fn slabs(f: &Frame, l: f64, z: f64) -> Vec<Slab> {
    let (front, rear) = f.caps_at(l);
    let mut s = Vec::new();
    let mut top = z;
    if let Fix::Flange(_, t, _, _) = f.fix { s.push(Slab { id: "flange", name: "Flange", lo: z - t, hi: z, outline: f.flange(), colour: CAP }); top = z - t; }
    s.push(Slab { id: "front", name: "Front end cap", lo: z - front, hi: top, outline: f.outline(0.0), colour: CAP });
    s.push(Slab { id: "core", name: "Laminations", lo: z - l + rear, hi: z - front, outline: f.outline(0.35), colour: CORE });
    s.push(Slab { id: "rear", name: "Rear end cap", lo: z - l, hi: z - l + rear, outline: f.outline(0.0), colour: CAP });
    s
}
fn volume(s: &[Slab]) -> f64 { s.iter().map(|s| area(&s.outline) * (s.hi - s.lo)).sum() }
/// Draw them, each on the one before; the first makes the body unless there is one already.
fn stack(d: &mut Draw, slabs: &[Slab], new: bool) {
    for (i, s) in slabs.iter().enumerate() {
        d.prism(s.id, s.name, if new && i == 0 { Op::New } else { Op::Add }, Axis::Z, s.lo, s.hi, &[s.outline.clone()]);
        d.paint(s.id, s.colour);
    }
}

/// The pilot boss with the bearing's seat in it, and the four mounting holes, on a face at Z = 0.
fn face(d: &mut Draw, f: &Frame, shaft: f64) {
    let (r, h) = (f.pilot.0 / 2.0, f.pilot.1);
    let seat = (shaft / 2.0 + 2.2).min(r - 2.0);
    d.turn("pilot", "Pilot boss", Op::Add, Axis::Z, [0.0; 3], &[[0.0, -0.5], [r, -0.5], [r, h - 0.3], [r - 0.3, h], [seat, h], [seat, 0.3], [0.0, 0.3]]);
    d.paint("pilot", MACHINED);
    match f.fix {
        Fix::Tapped(_, dia, deep) => d.prism("holes", "Mounting holes", Op::Cut, Axis::Z, -deep, 0.0, &f.at_holes().map(|p| circle(p, dia / 2.0))),
        Fix::Flange(dia, t, _, _) => d.prism("holes", "Mounting holes", Op::Cut, Axis::Z, -t, 0.0, &f.at_holes().map(|p| circle(p, dia / 2.0))),
    }
}
/// A shaft from the face up, its flat or key towards +Y.
fn shaft(d: &mut Draw, &(dia, long, cut): &Shaft) {
    let (r, c) = (dia / 2.0, dia * 0.08);
    d.turn("shaft", "Shaft", Op::Add, Axis::Z, [0.0; 3], &[[0.0, -0.2], [r, -0.2], [r, long - c], [r - c, long], [0.0, long]]);
    d.paint("shaft", STEEL);
    match cut {
        Cut::Flat(across, flat) => { d.prism("flat", "Shaft flat", Op::Cut, Axis::Z, long - flat, long, &[rect(-r - 1.0, across - r, r + 1.0, r + 1.0)]); d.paint("flat", STEEL); }
        Cut::Key(w, h, deep, key) => { let top = long - 4.0; d.prism("key", "Key", Op::Add, Axis::Y, r - deep, r - deep + h, &[slot([0.0, top - key + w / 2.0], [0.0, top - w / 2.0], w / 2.0)]); d.paint("key", SCREW); }
    }
}
/// The back of a motor whose rear cap ends at `z`: the screws that hold it together, the bearing's end, and the connector or the leads on −Y.
fn back(d: &mut Draw, f: &Frame, l: f64, z: f64) {
    let (k, (_, rear)) = (f.side / 42.3, f.caps_at(l));
    // the screws run in the mounting holes' line where those are tapped, inside the cut-away corners of a flange
    let (at, head) = match f.fix {
        Fix::Tapped(_, dia, _) => { let h = f.holes / 2.0; let room = (f.half() - h).min((f.side - f.corner - f.holes) / 2f64.sqrt()); (h, (dia * 0.95).min(room - 0.7)) }
        Fix::Flange(_, _, r, _) => ((f.holes / 2f64.sqrt() - r) / 2f64.sqrt() - 2.9 * k, 2.6 * k),
    };
    let screws = [[-at, -at], [at, -at], [at, at], [-at, at]];
    let mut recess: Vec<Loop> = screws.iter().map(|p| circle(*p, head + 0.35)).collect();
    recess.push(circle([0.0, 0.0], f.half() * 0.3));
    d.prism("recess", "Recesses", Op::Cut, Axis::Z, z, z + 1.8, &recess);
    d.paint("recess", CAP);
    d.prism("screws", "Tie screws", Op::Add, Axis::Z, z + 0.3, z + 2.0, &screws.map(|p| circle(p, head)));
    d.paint("screws", SCREW);
    let (side, mid) = (-f.half(), z + rear / 2.0);
    if matches!(f.nema, "14" | "16" | "17") {
        // the usual white six-pin socket, looking away from the motor
        let (w, h, out) = (16.4 * k.max(0.85), (rear - 1.2).min(7.4), 2.4);
        d.prism("socket", "Connector", Op::Add, Axis::Y, side - out, side + 1.0, &[rect(-w / 2.0, mid - h / 2.0, w / 2.0, mid + h / 2.0)]);
        d.prism("mouth", "Connector mouth", Op::Cut, Axis::Y, side - out, side + 3.4, &[rect(-w / 2.0 + 1.0, mid - h / 2.0 + 0.9, w / 2.0 - 1.0, mid + h / 2.0 - 0.9)]);
        d.prism("pins", "Connector pins", Op::Add, Axis::Y, side - out + 1.2, side + 3.6, &[-5.0, -3.0, -1.0, 1.0, 3.0, 5.0].map(|x| rect(x - 0.28, mid - 0.28, x + 0.28, mid + 0.28)));
        for part in ["socket", "mouth"] { d.paint(part, NYLON); }
        d.paint("pins", MACHINED);
    } else {
        // the leads, cut short, through a plastic exit
        let (r, pitch) = (0.85 * k.max(0.65), 3.0 * k.max(0.6));
        let (w, h) = (pitch * 4.0 + 1.5, (r * 2.0 + 3.0).min(rear - 1.5));
        d.prism("exit", "Lead exit", Op::Add, Axis::Y, side - 1.6, side + 1.0, &[rounded(-w / 2.0, mid - h / 2.0, w / 2.0, mid + h / 2.0, h * 0.3)]);
        d.paint("exit", BLACK);
        for (i, (id, name, colour)) in [("black", "Black lead", "#2b2d31"), ("green", "Green lead", "#2f8f4e"), ("red", "Red lead", "#c8322b"), ("blue", "Blue lead", "#2c5fb3")].into_iter().enumerate() {
            d.prism(id, name, Op::Add, Axis::Y, side - 1.6 - 9.0 * k.max(0.6), side - 1.0, &[circle([(i as f64 - 1.5) * pitch, mid], r)]);
            d.paint(id, colour);
        }
    }
}
/// The picture of a motor in the results: its face, from the front.
fn front_view(f: &Frame, &(dia, _, cut): &Shaft) -> Vec<Vec<P>> {
    let hole = match f.fix { Fix::Tapped(_, d, _) | Fix::Flange(d, ..) => d / 2.0 };
    let outline = if matches!(f.fix, Fix::Tapped(..)) { f.outline(0.0) } else { f.flange() };
    let end = match cut { Cut::Flat(across, _) => d_shaft([0.0, 0.0], dia / 2.0, across - dia / 2.0, 90.0), Cut::Key(..) => circle([0.0, 0.0], dia / 2.0) };
    let mut v = vec![outline.points(), circle([0.0, 0.0], f.pilot.0 / 2.0).points(), end.points()];
    v.extend(f.at_holes().map(|p| circle(p, hole).points()));
    v
}

const NOTE: &str = "Drawn by Junction. The face (size, hole spacing, pilot boss, shaft diameter) is that of NEMA ICS 16 and holds across makers. The length of the shaft and of its flat or key, the depth of the holes, the end caps and the place of the connector or leads are typical, and one maker's body can be 1 or 2 mm longer than another's: check them against your motor's datasheet. The leads are cut short.";

/// `17:48`, or `23:56:6.35` where a frame comes with several shafts.
fn nema_part(args: &[&str]) -> Option<Part> {
    let (f, l, s) = nema_args(args)?;
    let grams = f.grams(l);
    let body = slabs(f, l, 0.0);
    let solid = volume(&body) + area(&circle([0.0, 0.0], f.pilot.0 / 2.0)) * f.pilot.1 + area(&circle([0.0, 0.0], s.0 / 2.0)) * s.1;
    let mut d = Draw::mixed("Stepper motor", grams / solid * 1000.0, CAP);
    d.colour(CAP);
    stack(&mut d, &body, true);
    face(&mut d, f, s.0);
    shaft(&mut d, s);
    back(&mut d, f, l, -l);
    d.picture(front_view(f, s));
    let several = f.shafts.len() > 1;
    Some(Part {
        title: format!("NEMA {} stepper motor, {} mm{}", f.nema, num(l), if several { format!(", {} mm shaft", num(s.0)) } else { String::new() }),
        description: format!("NEMA {} ({} mm) stepper motor, {} mm long: {} mm square, {}, {} mm pilot, {}, about {}{}", f.nema, num(f.metric), num(l), num(f.side), fixing(f), num(f.pilot.0), shaft_text(s), mass(grams), like(f.nema, l)),
        note: NOTE.into(),
        draw: d,
    })
}
/// A motor's frame, length and shaft from an id's values.
fn nema_args(args: &[&str]) -> Option<(&'static Frame, f64, &'static Shaft)> {
    let f = frame(args.first()?)?;
    let l = value(args.get(1)?, f.range.0, f.range.1)?;
    let shafts = f.shafts(l);
    let s = match (args.len(), f.shafts.len()) { (2, 1) => shafts[0], (3, n) if n > 1 => shafts.into_iter().find(|s| num(s.0) == args[2])?, _ => return None };
    Some((f, l, s))
}
fn fixing(f: &Frame) -> String {
    match f.fix {
        Fix::Tapped(m, _, deep) => format!("four {m} holes {} mm apart, {} mm deep", num(f.holes), num(deep)),
        Fix::Flange(d, t, _, screw) => format!("four {} mm holes {} mm apart for {screw} through a {} mm flange", num(d), num(f.holes), num(t)),
    }
}
fn shaft_text(&(d, l, cut): &Shaft) -> String { match cut { Cut::Flat(..) => format!("{} mm D-cut shaft {} mm long", num(d), num(l)), Cut::Key(w, h, _, k) => format!("{} mm shaft {} mm long with a {} × {} × {} key", num(d), num(l), num(w), num(h), num(k)) } }
fn mass(g: f64) -> String { if g < 1000.0 { format!("{} g", (g / 10.0).round() as i64 * 10) } else { format!("{} kg", num((g / 100.0).round() / 10.0)) } }

// ------------------------------------------------------------------ finding them

/// Model numbers people type, and the body length behind them: StepperOnline's (the first letters and digits, up to
/// the dash) and the generic ones that many factories share.
static MODELS: &[(&str, &str, f64)] = &[
    ("8hs11", "8", 28.0), ("8hs15", "8", 38.0),
    ("11hs12", "11", 33.0), ("11hs18", "11", 45.0), ("11hs20", "11", 51.0),
    ("14hs10", "14", 26.0), ("14hs11", "14", 28.0), ("14hs13", "14", 34.0), ("14hs17", "14", 42.0), ("14hs20", "14", 52.0),
    ("16hs08", "16", 20.0), ("16hm09", "16", 22.0), ("16hm10", "16", 25.0), ("16hs13", "16", 34.0), ("16hm13", "16", 34.0), ("16hm17", "16", 44.0),
    ("17hs19", "17", 48.0), ("17he19", "17", 48.0), ("17hm19", "17", 48.0), ("17hs16", "17", 40.0), ("17hs15", "17", 39.0), ("17he15", "17", 39.0), ("17hs13", "17", 34.0), ("17hs10", "17", 25.0), ("17hs08", "17", 20.0), ("17hs24", "17", 60.0), ("17he24", "17", 60.0), ("17hs26", "17", 67.0),
    ("17hs4401", "17", 40.0), ("17hs4402", "17", 40.0), ("17hs4417", "17", 40.0), ("17hs4602", "17", 40.0), ("17hs4630", "17", 40.0), ("17hs4023", "17", 23.0), ("17hs2408", "17", 28.0), ("17hs3401", "17", 34.0), ("17hs3410", "17", 34.0), ("17hs3430", "17", 34.0), ("17hs3616", "17", 34.0), ("17hs3630", "17", 34.0),
    ("17hs8401", "17", 48.0), ("17hs8402", "17", 48.0), ("17hs8403", "17", 48.0), ("17hs8630", "17", 48.0), ("17hs6401", "17", 60.0), ("17hs6402", "17", 60.0),
    ("42bygh34", "17", 34.0), ("42bygh40", "17", 40.0), ("42bygh48", "17", 48.0), ("42byghw609", "17", 40.0), ("42byghw811", "17", 48.0), ("42byghm809", "17", 48.0),
    ("23hs16", "23", 41.0), ("23hs22", "23", 56.0), ("23he22", "23", 56.0), ("23hm22", "23", 56.0), ("23hs30", "23", 76.0), ("23he30", "23", 76.0), ("23hs32", "23", 82.0), ("23hs33", "23", 84.0), ("23hs39", "23", 100.0), ("23hs41", "23", 104.0), ("23hs45", "23", 113.0), ("23he45", "23", 113.0),
    ("23hs4128", "23", 41.0), ("23hs5628", "23", 56.0), ("23hs7628", "23", 76.0), ("23hs7630", "23", 76.0), ("23hs8430", "23", 84.0), ("23hs10030", "23", 100.0), ("23hs11230", "23", 112.0),
    ("24hs34", "24", 88.0), ("24hs39", "24", 100.0), ("24hs40", "24", 100.0),
    ("34hs26", "34", 66.0), ("34hs31", "34", 80.0), ("34he31", "34", 80.0), ("34hs38", "34", 97.0), ("34hs39", "34", 98.0), ("34hs45", "34", 114.0), ("34hs46", "34", 118.0), ("34hs59", "34", 150.0), ("34hs61", "34", 156.0),
];
/// A model number of this size, for the description.
fn like(nema: &str, l: f64) -> String {
    let names: Vec<String> = MODELS.iter().filter(|m| m.1 == nema && m.2 == l && m.0.contains("hs")).take(2).map(|m| m.0.to_uppercase()).collect();
    if names.is_empty() { String::new() } else { format!(" (as {})", names.join(", ")) }
}
/// The motor a word names: "17hs19-2004s1", "17hs4401s", "42sth48-2004mah", "jk57hs76-2804": frame and length.
fn model(word: &str) -> Option<(&'static Frame, f64)> {
    let digits = |s: &str| s.len() - s.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    // "5-17hs19-2004s1" is a pack of five
    let w = word.split_once('-').filter(|(n, r)| n.len() == digits(n) && r.contains("hs")).map(|(_, r)| r).unwrap_or(word);
    let head = w.split('-').next()?;
    // the whole of the head, or the head and letters after its digits ("17hs4401s")
    if let Some(m) = MODELS.iter().find(|m| head.strip_prefix(m.0).is_some_and(|r| !r.starts_with(|c: char| c.is_ascii_digit()))) { return Some((frame(m.1)?, m.2)); }
    // the makers that write the millimetres: 42STH48, 57HS76, 42BYGH40, with their own letters before (SY, JK, LDO-)
    let w = w.trim_start_matches("ldo-").trim_start_matches(|c: char| c.is_ascii_alphabetic());
    let n = digits(w);
    let f = FRAMES.iter().find(|f| w[..n] == num(f.metric))?;
    let rest = ["sth", "byghm", "bygh", "hs"].iter().find_map(|l| w[n..].strip_prefix(l))?;
    let l: f64 = rest[..digits(rest)].parse().ok()?;
    // 42STH47 is the 48 mm motor
    let near = f.lengths.iter().map(|x| x.0).filter(|x| (x - l).abs() <= 1.1).min_by(|a, b| (a - l).abs().total_cmp(&(b - l).abs())).unwrap_or(l);
    (near >= f.range.0 && near <= f.range.1).then_some((f, near))
}

const STEPPER: &[&str] = &["stepper", "stepper motor", "stepping motor", "step motor", "steppermotor", "stepmotor", "schrittmotor"];
/// Things that go with a stepper and are not one, or are other motors.
const NOT_A_MOTOR: &[&str] = &["driver", "mount", "mounting", "bracket", "plate", "damper", "dampener", "pulley", "coupler", "coupling", "hub", "servo", "servo motor", "dc motor", "brushless", "bldc", "cable", "heatsink", "controller", "cnc shield", "28byj-48", "28byj", "byj48", "uln2003", "belt", "sprocket", "adapter", "adaptor", "gasket", "spacer", "holder", "clamp"];
const GEARED: &[&str] = &["planetary", "gearbox", "geared", "gear", "reducer", "gear ratio"];
const LINEAR: &[&str] = &["linear", "lead screw", "leadscrew", "t8", "tr8", "captive", "non captive", "linear actuator"];
const CLOSED: &[&str] = &["closed loop", "encoder", "closedloop"];

/// Words said of a motor that name nothing else.
const SAID_OF_A_MOTOR: &[&str] = &["nema", "x", "shaft", "d-shaft", "d", "cut", "d-cut", "key", "keyed", "keyway", "round", "long", "length", "body", "frame", "size", "bipolar", "unipolar", "hybrid", "high", "torque", "low", "profile", "short", "slim", "thin", "standard", "a", "with", "and", "of", "for", "deg", "degree", "wire", "lead", "phase", "2-phase", "holding"];
/// Every word of the query is a number, a NEMA size or one of these.
fn only(q: &Query, words: &[&str]) -> bool { q.words.iter().all(|w| w.starts_with(|c: char| c.is_ascii_digit()) || w.starts_with("nema") || words.contains(&w.as_str()) || w.strip_suffix('s').is_some_and(|w| words.contains(&w))) }

/// What a query says of a motor: its frame, by its NEMA number or, when it says stepper, by its millimetres ("42 stepper", "57x57x76 stepper"); and the numbers left over.
fn asked(q: &Query) -> (Option<&'static Frame>, Vec<f64>) {
    let mut n = q.numbers();
    if let Some(a) = q.after("nema") {
        let a = a.trim_end_matches(|c: char| !c.is_ascii_digit());
        let Some(f) = frame(a) else { return (None, n) };
        if let Some(i) = n.iter().position(|v| num(*v) == f.nema) { n.remove(i); }
        n.retain(|v| *v != f.metric && *v != f.side);   // "NEMA 17 42x42x48"
        return (Some(f), n);
    }
    if !q.any(STEPPER) { return (None, n); }
    // printer makers write it "42-40": the frame and the length
    for w in &q.words { if let Some((Ok(a), Ok(b))) = w.split_once('-').map(|(a, b)| (a.parse::<f64>(), b.parse::<f64>())) { n.extend([a, b]); } }
    let size = |v: f64| FRAMES.iter().find(|f| f.metric == v || f.side == v);
    match n.iter().position(|v| size(*v).is_some()) {
        Some(i) => { let v = n[i]; n.retain(|x| *x != v); (size(v), n) }
        None => (None, n),
    }
}
/// The shaft a query names: "8mm shaft", `1/4" shaft`.
fn shaft_asked(q: &Query) -> Option<f64> { q.number_with(&[], &["shaft", "bore"]).or_else(|| q.has("shaft").then(|| q.inches().first().map(|v| v * 25.4)).flatten()) }

fn nema_find(q: &Query) -> Vec<Found> {
    if q.any(NOT_A_MOTOR) || q.any(GEARED) || q.any(LINEAR) || q.any(CLOSED) { return Vec::new(); }
    let mut out: Vec<Found> = Vec::new();
    let id = |f: &Frame, l: f64, s: Option<f64>, score: u8, out: &mut Vec<Found>| {
        if value(&num(l), f.range.0, f.range.1).is_none() { return; }
        if f.shafts.len() == 1 { out.push(found(score, &[f.nema, &num(l)])); return; }
        for sh in f.shafts(l) { if s.is_none_or(|s| (s - sh.0).abs() < 0.02) { out.push(found(score, &[f.nema, &num(l), &num(sh.0)])); } }
    };
    let shaft = shaft_asked(q);
    if let Some((f, l)) = q.words.iter().find_map(|w| model(w)) {
        // the largest StepperOnline NEMA 23 comes with 10 mm, its S1 with 8
        let s = shaft.or_else(|| q.words.iter().any(|w| w.starts_with("23hs45") && !w.contains("s1")).then_some(10.0));
        id(f, l, s, EXACT, &mut out);
        id(f, l, None, SIZED, &mut out);
        return out;
    }
    let (f, numbers) = asked(q);
    let stepper = q.any(STEPPER);
    let short = q.has("pancake") || q.has("flat");
    let Some(f) = f else {
        // a stepper of no size, or a flat one: the ones most used
        if !stepper { return out; }
        if short { return [("17", 20.0), ("17", 23.0), ("17", 25.0), ("14", 20.0), ("16", 20.0)].iter().map(|(n, l)| found(SIZED, &[n, &num(*l)])).collect(); }
        for (n, l) in [("17", 48.0), ("17", 40.0), ("23", 56.0), ("17", 34.0), ("23", 76.0), ("14", 34.0), ("11", 45.0), ("8", 28.0), ("34", 80.0), ("17", 20.0), ("17", 60.0), ("23", 112.0)] { let f = frame(n).unwrap(); let s = f.shafts(l)[0].0; id(f, l, Some(s), NAMED, &mut out); }
        return out;
    };
    // a NEMA size means the motor, unless something else is asked for that fits one
    if !stepper && !q.has("motor") && !short && !only(q, SAID_OF_A_MOTOR) { return out; }
    let left: Vec<f64> = numbers.into_iter().filter(|v| shaft != Some(*v)).collect();
    let length = left.iter().copied().find(|v| *v >= f.range.0 && *v <= f.range.1);
    if let Some(l) = length {
        id(f, l, shaft, EXACT, &mut out);
        // a length nobody makes is most likely the nearest that is made
        for x in f.lengths.iter().filter(|x| x.0 != l && (x.0 - l).abs() <= 2.0) { id(f, x.0, shaft, SIZED, &mut out); }
        return out;
    }
    // the ones most used first
    let mut lengths: Vec<f64> = match f.nema {
        "17" => vec![48.0, 40.0, 34.0, 60.0, 20.0, 23.0, 28.0, 38.0, 25.0],
        "23" => vec![56.0, 76.0, 112.0, 82.0, 100.0, 51.0, 41.0],
        "34" => vec![80.0, 118.0, 98.0, 150.0, 66.0, 156.0],
        _ => f.lengths.iter().map(|l| l.0).collect(),
    };
    if short { lengths.sort_by(f64::total_cmp); lengths.truncate(3); }
    for l in lengths { let first = shaft.or_else(|| Some(f.shafts(l)[0].0)); id(f, l, first, SIZED, &mut out); }
    out.truncate(12);
    out
}

fn mm(values: impl Iterator<Item = f64>) -> Vec<f64> { values.collect() }

pub static FAMILIES: &[Family] = &[
    Family {
        key: "nema", name: "NEMA stepper motors", group: "Motors and actuators", kind: "Stepper motors", standard: "NEMA ICS 16",
        words: "nema stepper motor stepping step motor hybrid bipolar 1.8 degree nema8 nema11 nema14 nema16 nema17 nema23 nema24 nema34 pancake 42 57 86 17hs4401 17hs19 17hs8401 17hs4023 23hs22 23hs30 42bygh 57bygh 3d printer cnc extruder",
        options: |so_far| {
            let f = so_far.first().and_then(|n| frame(n)).unwrap_or(&FRAMES[4]);
            let mut o = vec![
                Opt { label: "Size", values: ["17", "23", "34", "14", "11", "8", "16", "24"].iter().map(|n| (n.to_string(), format!("NEMA {n}"))).collect(), free: None },
                Opt::nums("Length", &mm(f.lengths.iter().map(|l| l.0)), "mm").free(f.range.0, f.range.1, "mm"),
            ];
            if f.shafts.len() > 1 { let l = so_far.get(1).and_then(|l| l.parse().ok()).unwrap_or(f.lengths[0].0); o.push(Opt::nums("Shaft", &mm(f.shafts(l).iter().map(|s| s.0)), "mm")); }
            o
        },
        find: nema_find, part: nema_part, samples: &[&["8", "28"], &["17", "48"], &["23", "56", "6.35"], &["34", "80", "14"]],
    },
];

#[cfg(test)]
mod tests {
    use super::super::{item, search};
    fn ids(q: &str) -> Vec<String> { search(q, 12).into_iter().map(|(_, i)| i.id).collect() }
    fn first(q: &str) -> String { ids(q).into_iter().next().unwrap_or_default() }

    #[test]
    fn steppers_are_found() {
        for (q, id) in [
            ("NEMA 17", "nema:17:48"), ("nema17 stepper motor", "nema:17:48"), ("NEMA 17 stepper 48mm", "nema:17:48"), ("nema-17 stepper 40 mm", "nema:17:40"), ("nema17 47mm stepper", "nema:17:47"),
            ("nema23 motor 76mm", "nema:23:76:6.35"), ("nema 23 stepper 8mm shaft 76mm", "nema:23:76:8"), ("nema 23 1/4\" shaft stepper", "nema:23:56:6.35"), ("nema 17 5mm shaft", "nema:17:48"), ("NEMA 34 12.7mm shaft", "nema:34:80:12.7"), ("NEMA 23 8mm shaft", "nema:23:56:8"), ("nema 34 118mm", "nema:34:118:14"), ("NEMA 34 stepper 1/2 inch shaft", "nema:34:80:12.7"),
            ("stepper motor", "nema:17:48"), ("stepper", "nema:17:48"), ("NEMA17 pancake", "nema:17:20"), ("pancake stepper", "nema:17:20"), ("42 stepper", "nema:17:48"), ("42mm stepper motor", "nema:17:48"), ("42x42x34 stepper", "nema:17:34"), ("42-40 stepper motor", "nema:17:40"), ("57 stepper motor", "nema:23:56:6.35"), ("86 stepper", "nema:34:80:14"),
            ("17HS4401", "nema:17:40"), ("17HS4401S", "nema:17:40"), ("17HS4023", "nema:17:23"), ("17HS8401", "nema:17:48"), ("17HS19-2004S1", "nema:17:48"), ("17HS19-2004S", "nema:17:48"), ("5-17HS19-2004S1", "nema:17:48"), ("17HS13-0404S1", "nema:17:34"), ("17HS2408", "nema:17:28"),
            ("23HS22-2804S", "nema:23:56:6.35"), ("23HS30-2804S", "nema:23:76:6.35"), ("23HS5628", "nema:23:56:6.35"), ("23HS45-4204S", "nema:23:113:10"), ("23HS45-4204S1", "nema:23:113:8"), ("34HS31-5504S", "nema:34:80:14"),
            ("42STH48-1684", "nema:17:48"), ("SY42STH47-1504A", "nema:17:48"), ("LDO-42STH40-1684", "nema:17:40"), ("JK57HS76-2804", "nema:23:76:6.35"),
        ] { assert_eq!(first(q), id, "{q}: {:?}", ids(q)); }
        for q in ["servo motor", "dc motor", "nema 23 servo motor", "stepper driver", "42", "nema", "nema 99", "motor", "17hs99", "stepper motor driver tmc2209", "GT2 pulley for NEMA 17", "nema 17 bracket", "NEMA 23 fan"] { assert!(!ids(q).iter().any(|i| i.starts_with("nema:")), "{q}: {:?}", ids(q)); }
        assert!(ids("stepper motor").len() >= 10);
        assert!(ids("NEMA 17").iter().all(|i| i.starts_with("nema:17:")));
    }

    #[test]
    fn a_stepper_has_one_id() {
        for id in ["nema:17:48", "nema:17:33.5", "nema:23:56:8", "nema:34:98:12.7"] { assert!(item(id).is_some(), "{id}"); }
        for id in ["nema:17", "nema:17:48:5", "nema:23:56", "nema:23:56:10", "nema:17:500", "nema:17:48.0", "nema:9:40", "nema:34:80:8"] { assert!(item(id).is_none(), "{id}"); }
    }
}
