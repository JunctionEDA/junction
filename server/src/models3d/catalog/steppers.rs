//! Stepper motors and what they are mounted with.
//!
//!   nema            NEMA 8, 11, 14, 16, 17, 23, 24 and 34 hybrid stepper motors, by body length and shaft
//!   byj48           28BYJ-48, the small geared 5 V or 12 V stepper with a blue wire cover
//!   nemaplanetary   NEMA 17 and 23 motors with a planetary gearbox, by ratio and motor length
//!   nemalinear      NEMA 11, 17 and 23 motors with a T8 or Tr6.35 lead screw for a shaft, by motor, screw and its length
//!   nemamount       bent steel L brackets with a slotted foot, for NEMA 14, 17, 23 and 34
//!   nemaplate       flat plates that hold a NEMA 17 or 23 motor beside a V-slot rail
//!   nemadamper      steel and rubber vibration dampers for NEMA 17 and 23
//!
//! A motor's mounting face is on Z = 0, its body below and its shaft up; the connector or the leads are at the back, on −Y.
//! A bracket's foot is on Z = 0 and the shaft runs along Y; a plate or a damper lies on Z = 0 with the shaft on Z.
//!
//! Dimensions: the mounting faces (square, hole spacing, pilot, shaft) are those of NEMA ICS 16 and of the metric
//! motors sold as such; lengths, shafts and masses from the makers' lists: https://www.omc-stepperonline.com
//! (17HS…, 23HS45-4204S: 113 mm, Ø10 × 24, 1.6 kg; 34HS31-5504S: 80 mm, Ø14 × 35, key 25 long, 2.3 kg) and
//! https://cdn.shopify.com/s/files/1/0058/3145/8904/files/nema-34-stepper-motor-specs.pdf (NEMA 34 masses).
//! The end caps, the depth of the tapped holes and the length of a shaft's flat are typical.  Gearboxes (length by
//! stages, shaft, mass): …/nema-17-stepper-motor-bipolar-l-48mm-w-gear-ratio-5-1-planetary-gearbox-17hs19-1684s-pg5
//! and …/nema-23-stepper-motor-bipolar-l-56mm-w-gear-ratio-4-1-planetary-gearbox-23hs22-2804s-pg4; their front holes
//! and pilot are the usual ones of 36 and 56 mm gearboxes.  28BYJ-48: its data sheet's drawing.
//! Motors with a screw: the lengths of motor and screw and the leads that StepperOnline sells (17E19S1684MB4-300RS: 48 mm,
//! lead 8 mm, 300 mm; 23E22S2004AJ-300RS: lead 2 mm; 11E18S1004FD5-150RS: lead 1.27 mm); the screws as in `leadscrews.rs`.
//! Brackets, plates and dampers fit the motors' faces; for the rest only these were found: NEMA 34 bracket 100 × 100 mm
//! (https://botland.store, 16953), OpenBuilds' NEMA 23 plate 96.5 × 60 × 3 mm (https://3dprintingcanada.com), NEMA 23
//! damper 56 × 56 × 6 mm (https://robu.in).  Everything else about them is typical, and their notes say so.

use super::draw::*;
use super::{found, num, value, Family, Found, Opt, Part, Query, EXACT, NAMED, SIZED};

const CAP: &str = "#c2c6cb";
const CORE: &str = "#24262a";
const MACHINED: &str = "#d6d9dd";
const STEEL: &str = "#aab0b7";
const SCREW: &str = "#7d838b";
const NYLON: &str = "#efece0";
const BLACK: &str = "#1c1d20";
const PAINTED: &str = "#3b3e44";   // black paint or anodising, light enough for its edges to show

// ------------------------------------------------------------------ the frames

/// How a frame is screwed down.
#[derive(Clone, Copy)]
enum Fix {
    /// four tapped holes in the face: the thread, its nominal diameter, how deep
    Tapped(&'static str, f64, f64),
    /// four holes through a flange, the corners behind it cut away for the screws: hole, flange thickness, how far round the hole's axis, the screw it takes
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
    Frame { nema: "23", metric: 57.0, side: 56.4, holes: 47.14, fix: Fix::Flange(5.0, 4.8, 5.0, "M4 or M5"), pilot: (38.1, 1.6), corner: 4.6, caps: (13.8, 11.0), range: (38.0, 160.0),
        lengths: &[(56.0, 700.0), (41.0, 450.0), (51.0, 600.0), (76.0, 1000.0), (82.0, 1100.0), (100.0, 1350.0), (112.0, 1600.0)],
        shafts: &[(6.35, 21.0, Cut::Flat(5.8, 15.0)), (8.0, 21.0, Cut::Flat(7.5, 15.0)), (10.0, 24.0, Cut::Flat(9.5, 20.0))] },
    Frame { nema: "24", metric: 60.0, side: 60.0, holes: 47.14, fix: Fix::Flange(5.0, 6.5, 5.2, "M4 or M5"), pilot: (38.1, 1.6), corner: 5.5, caps: (15.5, 12.0), range: (40.0, 130.0),
        lengths: &[(88.0, 1400.0), (56.0, 770.0), (65.0, 950.0), (100.0, 1600.0)], shafts: &[(8.0, 21.0, Cut::Flat(7.5, 15.0)), (10.0, 24.0, Cut::Flat(9.5, 20.0))] },
    Frame { nema: "34", metric: 86.0, side: 86.0, holes: 69.6, fix: Fix::Flange(6.5, 10.0, 7.5, "M6"), pilot: (73.025, 1.6), corner: 8.0, caps: (19.0, 17.0), range: (60.0, 200.0),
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
/// A square of half side `a` with its corners cut away for the mounting screws: `r` clear about the points (±h, ±h), open to both sides.
fn notched(a: f64, h: f64, r: f64) -> Loop {
    let mut p = pen([a, r - h]);
    for i in 0..4 {
        // the corner at the upper right, turned a quarter each time
        let t = |[x, y]: P| match i { 0 => [x, y], 1 => [-y, x], 2 => [-x, -y], _ => [y, -x] };
        p = p.line(t([a, h - r])).line(t([h, h - r])).arc(t([h, h]), t([h - r, h]), false).line(t([h - r, a]));
    }
    p.close()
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
/// `leads`: the four coloured leads of a bare motor, else one short cable.
fn back(d: &mut Draw, f: &Frame, l: f64, z: f64, leads: bool) {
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
        if !leads { d.prism("cable", "Cable", Op::Add, Axis::Y, side - 1.6 - 9.0 * k.max(0.6), side - 1.0, &[circle([0.0, mid], h * 0.4)]); d.paint("cable", "#33363b"); return; }
        for (i, (id, name, colour)) in [("black", "Black lead", "#2b2d31"), ("green", "Green lead", "#2f8f4e"), ("red", "Red lead", "#c8322b"), ("blue", "Blue lead", "#2c5fb3")].into_iter().enumerate() {
            d.prism(id, name, Op::Add, Axis::Y, side - 1.6 - 9.0 * k.max(0.6), side - 1.0, &[circle([(i as f64 - 1.5) * pitch, mid], r)]);
            d.paint(id, colour);
        }
    }
}
/// An edge in a picture.  Pictures are filled by the even-odd rule, so a loop inside another is a hole in it; given twice it is only a line.
fn edge(l: &Loop) -> [Vec<P>; 2] { [l.points(), l.points()] }
/// The picture of a motor in the results: its face, from the front.
fn front_view(f: &Frame, &(dia, _, cut): &Shaft) -> Vec<Vec<P>> {
    let hole = match f.fix { Fix::Tapped(_, d, _) | Fix::Flange(d, ..) => d / 2.0 };
    let outline = if matches!(f.fix, Fix::Tapped(..)) { f.outline(0.0) } else { f.flange() };
    let end = match cut { Cut::Flat(across, _) => d_shaft([0.0, 0.0], dia / 2.0, across - dia / 2.0, 90.0), Cut::Key(..) => circle([0.0, 0.0], dia / 2.0) };
    let mut v = vec![outline.points()];
    v.extend(f.at_holes().map(|p| circle(p, hole).points()));
    v.extend(edge(&circle([0.0, 0.0], f.pilot.0 / 2.0)));
    v.extend(edge(&end));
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
    back(&mut d, f, l, -l, true);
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

// ------------------------------------------------------------------ 28BYJ-48

/// The geared 28 mm stepper: `5` or `12` volts.  Its shaft is on the Z axis, so the can's middle is 8 mm to −Y and the wires leave at −Y.
fn byj_part(args: &[&str]) -> Option<Part> {
    let [volts @ ("5" | "12")] = args else { return None };
    const OFF: f64 = -8.0;
    let (r, h) = (14.0, 19.0);
    let mut d = Draw::mixed("28BYJ-48 stepper motor", 2.95, "#c3c7cb");
    d.colour("#c3c7cb");
    d.turn("can", "Can", Op::New, Axis::Z, [0.0, OFF, 0.0], &[[0.0, -h], [r - 0.7, -h], [r, -h + 0.7], [r, -0.6], [r - 0.6, 0.0], [0.0, 0.0]]);
    d.prism("ears", "Mounting ears", Op::Add, Axis::Z, -0.8, 0.0, &[slot([-17.5, OFF], [17.5, OFF], 3.5)]);
    d.prism("holes", "Mounting holes", Op::Cut, Axis::Z, -0.8, 0.0, &[-17.5, 17.5].map(|x| circle([x, OFF], 2.1)));
    d.turn("boss", "Shaft boss", Op::Add, Axis::Z, [0.0; 3], &[[0.0, -0.5], [4.5, -0.5], [4.5, 1.2], [4.2, 1.5], [0.0, 1.5]]);
    d.turn("shaft", "Shaft", Op::Add, Axis::Z, [0.0; 3], &[[0.0, 0.0], [2.5, 0.0], [2.5, 9.6], [2.1, 10.0], [0.0, 10.0]]);
    d.prism("flats", "Shaft flats", Op::Cut, Axis::Z, 4.0, 10.0, &[rect(1.5, -3.0, 3.5, 3.0), rect(-3.5, -3.0, -1.5, 3.0)]);
    d.prism("cover", "Wire cover", Op::Add, Axis::Z, -h + 0.3, -2.1, &[rounded(-7.3, OFF - 17.0, 7.3, OFF - 9.0, 1.2)]);
    for f in ["shaft", "flats"] { d.paint(f, "#c8a14a"); }
    d.paint("cover", "#2f6fc4");
    for (i, (id, name, colour)) in [("blue", "Blue wire", "#2a58b8"), ("pink", "Pink wire", "#e58aa6"), ("yellow", "Yellow wire", "#e8c532"), ("orange", "Orange wire", "#e27a24"), ("red", "Red wire", "#c8322b")].into_iter().enumerate() {
        d.prism(id, name, Op::Add, Axis::Y, OFF - 25.0, OFF - 16.0, &[circle([(i as f64 - 2.0) * 2.2, -h + 3.2], 0.75)]);
        d.paint(id, colour);
    }
    // the picture: can, ears and wire cover in one outline
    let (c, ear, wire) = ([0.0, OFF], (r * r - 3.5f64.powi(2)).sqrt(), (r * r - 7.3f64.powi(2)).sqrt());
    let outline = pen([ear, OFF + 3.5]).line([17.5, OFF + 3.5]).arc([17.5, OFF], [17.5, OFF - 3.5], false).line([ear, OFF - 3.5]).arc(c, [7.3, OFF - wire], false).line([7.3, OFF - 17.0]).line([-7.3, OFF - 17.0]).line([-7.3, OFF - wire])
        .arc(c, [-ear, OFF - 3.5], false).line([-17.5, OFF - 3.5]).arc([-17.5, OFF], [-17.5, OFF + 3.5], false).line([-ear, OFF + 3.5]).arc(c, [ear, OFF + 3.5], false).close();
    let end = pen([1.5, -2.0]).line([1.5, 2.0]).arc([0.0, 0.0], [-1.5, 2.0], true).line([-1.5, -2.0]).arc([0.0, 0.0], [1.5, -2.0], true).close();
    let mut v = vec![outline.points()];
    v.extend([-17.5, 17.5].map(|x| circle([x, OFF], 2.1).points()));
    v.extend(edge(&circle([0.0, 0.0], 4.5)));
    v.extend(edge(&end));
    d.picture(v);
    Some(Part {
        title: format!("28BYJ-48 stepper motor, {volts} V"),
        description: format!("28BYJ-48 geared stepper motor, {volts} V DC, 64 to 1 reduction: 28 mm can 19 mm deep, two 4.2 mm holes 35 mm apart, 5 mm shaft 10 mm long with two flats 3 mm apart, 8 mm off the can's centre, about 37 g"),
        note: "Drawn by Junction from the data sheet's dimensions. The shaft is on the Z axis, so the can's centre is 8 mm beside it. The shape of the wire cover is typical, and the five wires are cut short.".into(),
        draw: d,
    })
}

// ------------------------------------------------------------------ with a planetary gearbox

struct Gearbox {
    nema: &'static str,
    dia: f64,
    /// how long it is with one, two and three stages, and how much it adds to the motor's grams
    stages: [(f64, f64); 3],
    /// the ratios it is made in, and in how many stages
    ratios: &'static [(&'static str, usize)],
    /// the motors it is sold on
    motors: &'static [f64],
    shaft: Shaft,
    pilot: (f64, f64),
    /// the tapped holes in its face: thread, diameter, depth, the circle they lie on
    bolts: (&'static str, f64, f64, f64),
    /// the square plate between it and the motor, and the socket screws through it: thickness, head diameter, head height
    plate: (f64, f64, f64),
}
static GEARBOXES: &[Gearbox] = &[
    Gearbox { nema: "17", dia: 36.0, stages: [(27.3, 120.0), (35.0, 170.0), (42.7, 220.0)], ratios: &[("5.18", 1), ("13.73", 2), ("19.2", 2), ("26.85", 2), ("50.9", 3), ("99.5", 3)], motors: &[48.0, 34.0, 39.0],
        shaft: (8.0, 20.0, Cut::Flat(7.0, 15.0)), pilot: (22.0, 2.0), bolts: ("M3", 3.0, 7.0, 28.0), plate: (4.0, 5.5, 3.0) },
    Gearbox { nema: "23", dia: 56.0, stages: [(48.0, 600.0), (60.0, 750.0), (72.0, 900.0)], ratios: &[("4.25", 1), ("15.3", 2), ("46.656", 3)], motors: &[56.0, 76.0],
        shaft: (12.0, 30.0, Cut::Key(4.0, 4.0, 2.5, 20.0)), pilot: (32.0, 3.0), bolts: ("M5", 5.0, 10.0, 44.0), plate: (7.0, 8.5, 5.0) },
];

/// `17:5.18:48`: the frame, the ratio, the motor's own length.
fn geared_part(args: &[&str]) -> Option<Part> {
    let [nema, ratio, long] = args else { return None };
    let g = GEARBOXES.iter().find(|g| g.nema == *nema)?;
    let f = frame(nema)?;
    let &(ratio, stage) = g.ratios.iter().find(|r| r.0 == *ratio)?;
    let l = value(long, 20.0, f.range.1)?;
    let (box_long, box_grams) = g.stages[stage - 1];
    let grams = f.grams(l) + box_grams;
    let (thick, head, tall) = g.plate;
    let (top, r) = (-box_long + thick, g.dia / 2.0);
    let cover = 6.0;
    let body = slabs(f, l, -box_long);
    let plate = if matches!(f.fix, Fix::Tapped(..)) { f.outline(0.0) } else { f.flange() };
    let solid = volume(&body) + area(&plate) * thick + area(&circle([0.0, 0.0], r)) * (box_long - thick) + area(&circle([0.0, 0.0], g.shaft.0 / 2.0)) * g.shaft.1;
    let mut d = Draw::mixed("Geared stepper motor", grams / solid * 1000.0, CAP);
    d.colour(CAP);
    stack(&mut d, &body, true);
    back(&mut d, f, l, -box_long - l, false);
    d.prism("plate", "Gearbox flange", Op::Add, Axis::Z, -box_long, top, &[plate.clone()]);
    d.prism("heads", "Flange screws", Op::Add, Axis::Z, top - 0.5, top + tall, &f.at_holes().map(|p| circle(p, head / 2.0)));
    d.prism("sockets", "Screw sockets", Op::Cut, Axis::Z, top + tall * 0.45, top + tall, &f.at_holes().map(|p| hexagon(p, head * 0.46, true)));
    d.turn("gearbox", "Ring gear", Op::Add, Axis::Z, [0.0; 3], &[[0.0, top - 0.5], [r - 0.4, top - 0.5], [r - 0.4, -cover], [0.0, -cover]]);
    d.turn("cover", "Gearbox cover", Op::Add, Axis::Z, [0.0; 3], &[[0.0, -cover - 0.5], [r - 0.4, -cover - 0.5], [r, -cover], [r, -0.5], [r - 0.5, 0.0], [0.0, 0.0]]);
    d.paint("plate", MACHINED);
    d.paint("heads", BLACK);
    d.paint("sockets", BLACK);
    d.paint("gearbox", "#8f959d");
    d.paint("cover", MACHINED);
    let (pr, ph) = (g.pilot.0 / 2.0, g.pilot.1);
    d.turn("pilot", "Pilot boss", Op::Add, Axis::Z, [0.0; 3], &[[0.0, -0.5], [pr, -0.5], [pr, ph - 0.3], [pr - 0.3, ph], [g.shaft.0 / 2.0 + 2.5, ph], [g.shaft.0 / 2.0 + 2.5, 0.4], [0.0, 0.4]]);
    d.paint("pilot", MACHINED);
    let (thread, dia, deep, pcd) = g.bolts;
    let at = [45.0, 135.0, 225.0, 315.0].map(|a| polar([0.0, 0.0], pcd / 2.0, a));
    d.prism("holes", "Mounting holes", Op::Cut, Axis::Z, -deep, 0.0, &at.map(|p| circle(p, dia / 2.0)));
    shaft(&mut d, &g.shaft);
    let mut v = vec![plate.points()];
    v.extend(at.map(|p| circle(p, dia / 2.0).points()));
    for round in [r, pr, g.shaft.0 / 2.0] { v.extend(edge(&circle([0.0, 0.0], round))); }
    d.picture(v);
    Some(Part {
        title: format!("NEMA {nema} planetary gear stepper motor, {ratio} to 1, {} mm motor", num(l)),
        description: format!("NEMA {nema} stepper motor {} mm long with a {ratio} to 1 planetary gearbox: gearbox {} mm round and {} mm long, {} mm in all, four {thread} holes on a {} mm circle, {} mm deep, {} mm pilot, {}, about {}", num(l), num(g.dia), num(box_long), num(box_long + l), num(pcd), num(deep), num(g.pilot.0), shaft_text(&g.shaft), mass(grams)),
        note: "Drawn by Junction. The gearbox's length, its ratio and the shaft are those of the usual PG gearboxes; the holes and the pilot of its face are the usual ones for this diameter, and the flange between gearbox and motor differs from maker to maker: check them against your motor's drawing. The mounting face is the gearbox's; the gears are not modelled.".into(),
        draw: d,
    })
}

// ------------------------------------------------------------------ with a lead screw for a shaft

/// A motor whose shaft is a lead screw ("external linear"): the motors, the screws and the usual lengths of screw it is sold with.
struct Linear { nema: &'static str, motors: &'static [f64], screws: &'static [&'static str], lengths: &'static [f64] }
static LINEARS: &[Linear] = &[
    Linear { nema: "17", motors: &[48.0, 34.0, 40.0], screws: &["T8x8", "T8x2", "T8x4", "Tr6.35x1.27"], lengths: &[300.0, 100.0, 150.0, 200.0, 250.0, 350.0, 400.0, 500.0] },
    Linear { nema: "23", motors: &[56.0, 76.0, 45.0, 66.0], screws: &["T8x8", "T8x2", "T8x4", "Tr6.35x1.27"], lengths: &[300.0, 100.0, 150.0, 200.0, 250.0, 400.0, 500.0] },
    Linear { nema: "11", motors: &[45.0, 32.0, 51.0], screws: &["Tr6.35x1.27"], lengths: &[100.0, 150.0, 200.0, 250.0, 300.0] },
];
/// A screw's name, diameter, lead, pitch.
static SCREWS: &[(&str, f64, f64, f64)] = &[("T8x8", 8.0, 8.0, 2.0), ("T8x2", 8.0, 2.0, 2.0), ("T8x4", 8.0, 4.0, 2.0), ("Tr6.35x1.27", 6.35, 1.27, 1.27)];
const SHORTEST: f64 = 50.0;
const LONGEST: f64 = 1000.0;
/// How many rings the thread may be shown with: four faces each.
const RINGS: f64 = 80.0;

/// Half the profile of the screw, from the face of the motor to `long`, and the volume that makes.  Its thread is shown
/// as rings half a pitch deep, at its pitch or, on a longer screw, as far apart as the most of them takes.  (Mere lines
/// round it would not last: the kernel joins them when the screw is added to the motor.)
fn lead_screw(boss: f64, dia: f64, pitch: f64, long: f64) -> (Vec<P>, f64) {
    let (r, root, c) = (dia / 2.0, (dia - pitch) / 2.0, pitch * 0.5);
    let start = boss + 2.0;   // the journal shows a little before the thread begins
    let free = long - start - c - pitch * 0.4;
    let gap = pitch.max(free / RINGS);
    let n = (free / gap + 1e-6).floor() as usize;
    let first = start + (long - start - c - n as f64 * gap) / 2.0;
    let mut o: Vec<P> = vec![[0.0, -0.2], [root - 0.1, -0.2], [root - 0.1, start], [r, start]];
    for i in 0..n {
        let (mid, half) = (first + (i as f64 + 0.5) * gap, gap * 0.275);
        o.extend([[r, mid - half], [root, mid - half], [root, mid + half], [r, mid + half]]);
    }
    o.extend([[r, long - c], [r - c, long], [0.0, long]]);
    (o, std::f64::consts::PI * long * (r * r - 0.55 * (r * r - root * root)))
}

/// `17:48:T8x8:300`: the frame, the motor's length, the screw, and how far it stands out from the mounting face.
fn linear_part(args: &[&str]) -> Option<Part> {
    let [nema, l, screw, long] = args else { return None };
    let g = LINEARS.iter().find(|g| g.nema == *nema)?;
    let f = frame(nema)?;
    let l = value(l, f.range.0, f.range.1)?;
    let &(screw, dia, lead, pitch) = g.screws.iter().find(|s| *s == screw).and_then(|s| SCREWS.iter().find(|x| x.0 == *s))?;
    let long = value(long, SHORTEST, LONGEST)?;
    let body = slabs(f, l, 0.0);
    // the thread takes away what lies outside its pitch diameter
    let grams = f.grams(l) + 7.85e-3 * std::f64::consts::PI / 4.0 * (dia - pitch / 2.0).powi(2) * long;
    let (thread, solid) = lead_screw(f.pilot.1, dia, pitch, long);
    let solid = solid + volume(&body) + area(&circle([0.0, 0.0], f.pilot.0 / 2.0)) * f.pilot.1;
    let mut d = Draw::mixed("Linear stepper motor", grams / solid * 1000.0, CAP);
    d.colour(CAP);
    stack(&mut d, &body, true);
    face(&mut d, f, dia - pitch);
    back(&mut d, f, l, -l, true);
    // last, so that only one step has all its faces to look at
    d.turn("screw", "Lead screw", Op::Add, Axis::Z, [0.0; 3], &thread);
    d.paint("screw", "#b4b8bd");
    // the picture: the motor from the side with a piece of its screw, the threads climbing
    let (h, (front, rear), r) = (f.half(), f.caps_at(l), dia / 2.0 * 1.25);
    let up = f.side * 1.5;
    let mut v = vec![rect(-h, -front, h, 0.0), rect(-h + 0.6, rear - l, h - 0.6, -front), rect(-h, -l, h, rear - l), rect(-f.pilot.0 / 2.0, 0.0, f.pilot.0 / 2.0, f.pilot.1), rect(-r, f.pilot.1, r, up)];
    let step = f.side / 9.0;
    v.extend((1..((up - f.pilot.1) / step - 0.5) as usize).map(|i| { let z = f.pilot.1 + i as f64 * step; poly(&[[-r, z - step * 0.3], [r, z], [r, z + step * 0.4], [-r, z + step * 0.1]]) }));
    d.picture(v.iter().map(|l| l.points()).collect());
    let starts = match (lead / pitch).round() as u32 { 1 => "single start".to_string(), n => format!("{n} starts") };
    Some(Part {
        title: format!("NEMA {nema} linear stepper motor, {} mm, {screw} screw {} mm", num(l), num(long)),
        description: format!("NEMA {nema} external linear stepper motor {} mm long with a {screw} lead screw for a shaft: {} mm screw, {} mm lead ({starts}), {} mm from the mounting face to its end; {} mm square, {}, {} mm pilot, about {}", num(l), num(dia), num(lead), num(long), num(f.side), fixing(f), num(f.pilot.0), mass(grams)),
        note: "Drawn by Junction. The face is that of NEMA ICS 16. The screw's length is counted from the mounting face; its end is drawn plain, and some makers turn it down for a bearing. The thread is shown as rings, not cut, and the nut is left out: place one on the screw and give it its travel there. The body can be 1 or 2 mm longer, and the end caps, the holes' depth and the place of the leads are typical: check them against your motor's datasheet.".into(),
        draw: d,
    })
}

// ------------------------------------------------------------------ brackets, plates and dampers

/// A bent steel L bracket: an upright the motor is screwed to and a foot with four slots along the shaft.
struct Bracket {
    nema: &'static str,
    wide: f64,
    /// the length of the foot, from the upright's outer face
    foot: f64,
    high: f64,
    thick: f64,
    /// the shaft above the underside of the foot
    centre: f64,
    /// the hole for the motor's pilot boss, and those for its screws
    bore: f64,
    hole: f64,
    /// the slots: from the middle to each side, width, length, and between the two of one side
    slots: (f64, f64, f64, f64),
}
static BRACKETS: &[Bracket] = &[
    Bracket { nema: "17", wide: 50.0, foot: 50.0, high: 51.0, thick: 3.0, centre: 26.0, bore: 22.5, hole: 3.4, slots: (17.0, 4.5, 12.0, 20.0) },
    Bracket { nema: "23", wide: 60.0, foot: 60.0, high: 65.0, thick: 3.0, centre: 35.0, bore: 38.6, hole: 5.5, slots: (21.0, 5.5, 15.0, 24.0) },
    Bracket { nema: "34", wide: 100.0, foot: 100.0, high: 100.0, thick: 5.0, centre: 52.0, bore: 73.5, hole: 6.6, slots: (37.0, 8.5, 24.0, 40.0) },
    Bracket { nema: "14", wide: 42.0, foot: 42.0, high: 43.0, thick: 2.5, centre: 22.0, bore: 22.5, hole: 3.4, slots: (14.0, 4.5, 9.0, 16.0) },
];
impl Bracket {
    /// The outer radius of the bend: twice the steel's thickness, or as much as leaves a motor over the foot flat on the upright.
    fn bend(&self, f: &Frame) -> f64 { (self.thick * 2.0).min(self.centre - f.half() - 0.2) }
}
/// What a corner at `c` with sides towards −x·`sx` and −y·`sy` loses to be round.
fn corner(c: P, r: f64, sx: f64, sy: f64) -> Loop { pen(c).line([c[0], c[1] - sy * r]).arc([c[0] - sx * r, c[1] - sy * r], [c[0] - sx * r, c[1]], sx * sy > 0.0).close() }

/// `17`: its foot on Z = 0 with the slots about the origin, the shaft along Y, the upright at +Y.
fn bracket_part(args: &[&str]) -> Option<Part> {
    let [nema] = args else { return None };
    let b = BRACKETS.iter().find(|b| b.nema == *nema)?;
    let f = frame(nema)?;
    let (t, w) = (b.thick, b.wide / 2.0);
    let bend = b.bend(f);
    let front = (bend + b.foot).round() / 2.0;   // the slots lie in the middle of what is flat
    let end = front - b.foot;
    let mut d = Draw::new("steel");
    d.colour(PAINTED);
    d.prism("angle", "Bent plate", Op::New, Axis::X, -w, w, &[pen([end, 0.0]).line([front - bend, 0.0]).arc([front - bend, bend], [front, bend], true).line([front, b.high]).line([front - t, b.high]).line([front - t, bend]).arc([front - bend, bend], [front - bend, t], false).line([end, t]).close()]);
    let round = b.wide * 0.08;
    d.prism("top", "Rounded top corners", Op::Cut, Axis::Y, front - t, front, &[corner([w, b.high], round, 1.0, 1.0), corner([-w, b.high], round, -1.0, 1.0)]);
    d.prism("toe", "Rounded foot corners", Op::Cut, Axis::Z, 0.0, t, &[corner([w, end], round, 1.0, -1.0), corner([-w, end], round, -1.0, -1.0)]);
    let at = f.at_holes().map(|p| [p[0], p[1] + b.centre]);
    d.prism("bore", "Pilot hole", Op::Cut, Axis::Y, front - t, front, &[circle([0.0, b.centre], b.bore / 2.0)]);
    d.prism("holes", "Motor holes", Op::Cut, Axis::Y, front - t, front, &at.map(|p| circle(p, b.hole / 2.0)));
    let (x, wide, long, apart) = b.slots;
    let half = (long - wide) / 2.0;
    let slots: Vec<Loop> = [[-x, -apart / 2.0], [x, -apart / 2.0], [-x, apart / 2.0], [x, apart / 2.0]].iter().map(|p| slot([p[0], p[1] - half], [p[0], p[1] + half], wide / 2.0)).collect();
    d.prism("slots", "Foot slots", Op::Cut, Axis::Z, 0.0, t, &slots);
    // the picture: the upright from the front, and the foot folded down below it
    let mut v = vec![rounded(-w, 0.0, w, b.high, round).points(), rounded(-w, -b.foot, w, -1.5, round).points(), circle([0.0, b.centre], b.bore / 2.0).points()];
    v.extend(at.map(|p| circle(p, b.hole / 2.0).points()));
    v.extend(slots.iter().map(|s| s.moved(0.0, -b.foot / 2.0).points()));
    d.picture(v);
    Some(Part {
        title: format!("NEMA {nema} stepper motor L bracket"),
        description: format!("Bent steel L bracket for a NEMA {nema} stepper motor: {} × {} × {} mm, {} mm thick, shaft {} mm above the foot, {} mm pilot hole, four {} mm holes {} mm apart, four {} × {} mm slots in the foot", num(b.wide), num(b.foot), num(b.high), num(t), num(b.centre), num(b.bore), num(b.hole), num(f.holes), num(wide), num(long)),
        note: "Drawn by Junction. The motor's holes and the pilot hole fit every motor of this NEMA size. The bracket is a typical one: its width, height, thickness, the height of the shaft and the slots differ by a few millimetres from maker to maker, so check them against yours. The origin is midway between the four slots.".into(),
        draw: d,
    })
}

/// A flat plate that holds a motor beside a 20 mm V-slot rail: its length, its width, and the holes for the motor.
struct Plate { nema: &'static str, long: f64, wide: f64, bore: f64, hole: f64 }
static PLATES: &[Plate] = &[
    Plate { nema: "17", long: 82.5, wide: 60.0, bore: 22.5, hole: 3.4 },
    Plate { nema: "23", long: 96.5, wide: 60.0, bore: 38.6, hole: 5.1 },
];
/// `17`: flat on Z = 0 with the motor's axis on Z, the rail's holes towards −Y.
fn plate_part(args: &[&str]) -> Option<Part> {
    let [nema] = args else { return None };
    let p = PLATES.iter().find(|p| p.nema == *nema)?;
    let f = frame(nema)?;
    let thick = 3.0;
    // the motor's side lies along the far edge, so its other side is level with the face of a 40 mm rail
    let (top, w) = (f.half() + 0.05, p.wide / 2.0);
    let low = top - p.long;
    let outline = rounded(-w, low, w, top, 5.0);
    let rail: Vec<P> = [10.0, 30.0].iter().flat_map(|y| [-20.0, 0.0, 20.0].map(|x| [x, low + y])).collect();
    let mut d = Draw::new("aluminium");
    d.colour(PAINTED);
    d.prism("plate", "Plate", Op::New, Axis::Z, 0.0, thick, &[outline.clone()]);
    d.prism("bore", "Pilot hole", Op::Cut, Axis::Z, 0.0, thick, &[circle([0.0, 0.0], p.bore / 2.0)]);
    d.prism("holes", "Motor holes", Op::Cut, Axis::Z, 0.0, thick, &f.at_holes().map(|c| circle(c, p.hole / 2.0)));
    d.prism("rail", "Rail holes", Op::Cut, Axis::Z, 0.0, thick, &rail.iter().map(|c| circle(*c, 2.55)).collect::<Vec<_>>());
    let mut v = vec![outline.points(), circle([0.0, 0.0], p.bore / 2.0).points()];
    v.extend(f.at_holes().map(|c| circle(c, p.hole / 2.0).points()));
    v.extend(rail.iter().map(|c| circle(*c, 2.55).points()));
    d.picture(v);
    Some(Part {
        title: format!("NEMA {nema} motor plate for V-slot"),
        description: format!("Flat aluminium plate that holds a NEMA {nema} stepper motor beside a 20 mm V-slot rail: {} × {} × {} mm, {} mm pilot hole, four {} mm holes {} mm apart, six 5.1 mm holes for M5 on the rail's 20 mm grid", num(p.long), num(p.wide), num(thick), num(p.bore), num(p.hole), num(f.holes)),
        note: format!("Drawn by Junction. The motor's holes and the 20 mm grid of the rail's holes are exact; {} how far the motor stands from the rail are typical, so check them against your plate. The motor's axis is the Z axis and its face lies on Z = 0.", if *nema == "23" { "the plate's size is that of the OpenBuilds plate; the place of the holes on it and" } else { "the plate's size and" }),
        draw: d,
    })
}

/// A square of half side `a`: two opposite corners rounded by `round`, the other two cut away `r` clear about the points (±h, ∓h).
fn two_eared(a: f64, h: f64, r: f64, round: f64) -> Loop {
    let mut p = pen([a, r - h]);
    for i in 0..4 {
        let t = |[x, y]: P| match i { 0 => [x, y], 1 => [-y, x], 2 => [-x, -y], _ => [y, -x] };
        p = if i % 2 == 0 { p.line(t([a, a - round])).arc(t([a - round, a - round]), t([a - round, a]), true) } else { p.line(t([a, h - r])).line(t([h, h - r])).arc(t([h, h]), t([h - r, h]), false).line(t([h - r, a])) };
    }
    p.close()
}
/// A steel and rubber damper: its thickness, the thickness of each steel plate, and what is cut in it: the bore, the holes the motor's screws go through, the thread of the others.
struct Damper { nema: &'static str, high: f64, steel: f64, bore: f64, hole: f64, thread: (&'static str, f64), clear: f64 }
static DAMPERS: &[Damper] = &[
    Damper { nema: "17", high: 7.0, steel: 1.5, bore: 22.6, hole: 3.4, thread: ("M3", 3.0), clear: 4.4 },
    Damper { nema: "23", high: 6.0, steel: 1.5, bore: 38.6, hole: 5.2, thread: ("M4", 4.0), clear: 4.6 },
];
/// `17`: the motor's plate on Z = 0, the frame's above it, the rubber between; the shaft's axis on Z.
fn damper_part(args: &[&str]) -> Option<Part> {
    let [nema] = args else { return None };
    let m = DAMPERS.iter().find(|m| m.nema == *nema)?;
    let f = frame(nema)?;
    let (a, h) = (f.half(), f.holes / 2.0);
    let (low, high) = (m.steel, m.high - m.steel);
    let lower = two_eared(a, h, m.clear, 3.5);
    let upper = lower.turned(90.0);
    let rubber = notched(a - 0.6, h, m.clear + 0.6);
    let hole = area(&circle([0.0, 0.0], m.bore / 2.0));
    let (steel, soft) = ((area(&lower) - hole) * 2.0 * m.steel, (area(&rubber) - hole) * (high - low));
    let mut d = Draw::mixed("Steel and rubber", (steel * 7.85 + soft * 1.2) / (steel + soft), "#b9bdc2");
    d.colour("#b9bdc2");
    d.prism("lower", "Motor's plate", Op::New, Axis::Z, 0.0, low, &[lower.clone()]);
    d.prism("rubber", "Rubber", Op::Add, Axis::Z, low, high, &[rubber]);
    d.paint("rubber", "#1f2023");
    d.prism("upper", "Frame's plate", Op::Add, Axis::Z, high, m.high, &[upper.clone()]);
    d.prism("bore", "Pilot hole", Op::Cut, Axis::Z, 0.0, m.high, &[circle([0.0, 0.0], m.bore / 2.0)]);
    d.prism("inside", "Rubber's edge", Op::Cut, Axis::Z, low, high, &[circle([0.0, 0.0], m.bore / 2.0 + 0.6)]);
    d.paint("inside", "#1f2023");
    d.prism("clearance", "Motor's screw holes", Op::Cut, Axis::Z, 0.0, low, &[[h, h], [-h, -h]].map(|p| circle(p, m.hole / 2.0)));
    d.prism("tapped", "Frame's tapped holes", Op::Cut, Axis::Z, high, m.high, &[[-h, h], [h, -h]].map(|p| circle(p, m.thread.1 / 2.0)));
    let mut v = vec![rounded(-a, -a, a, a, 3.5).points(), circle([0.0, 0.0], m.bore / 2.0).points()];
    for (x, y, dia) in [(h, h, m.hole), (-h, -h, m.hole), (-h, h, m.thread.1), (h, -h, m.thread.1)] { v.push(circle([x, y], dia / 2.0).points()); }
    v.extend(edge(&upper));
    d.picture(v);
    Some(Part {
        title: format!("NEMA {nema} stepper motor vibration damper"),
        description: format!("Steel and rubber vibration damper for a NEMA {nema} stepper motor: {0} × {0} × {1} mm, {2} mm pilot hole, two {3} mm holes for the motor's screws and two {4} holes for the frame's, {5} mm apart", num(f.side), num(m.high), num(m.bore), num(m.hole), m.thread.0, num(f.holes)),
        note: "Drawn by Junction. It goes between motor and frame: the plate on Z = 0 is screwed to the motor by one diagonal, the other plate to the frame by the other. The spacing of the holes and the pilot hole fit the motor; the thickness (6 to 8 mm), the thread of the frame's holes and the shape of the plates are typical, so check them against yours.".into(),
        draw: d,
    })
}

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
const GEARED: &[&str] = &["planetary", "gearbox", "geared", "gear", "reducer", "gear reduction", "gear ratio"];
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
    if q.any(NOT_A_MOTOR) || q.any(GEARED) || q.any(LINEAR) || q.any(CLOSED) || q.words.iter().any(|w| ["-pg", "-hg", "-mg", "-eg", "28byj"].iter().any(|g| w.contains(g))) { return Vec::new(); }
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
        for (n, l) in [("17", 48.0), ("17", 40.0), ("23", 56.0), ("17", 34.0), ("23", 76.0), ("17", 20.0), ("14", 34.0), ("11", 45.0), ("8", 28.0), ("34", 80.0), ("23", 112.0)] { let f = frame(n).unwrap(); let s = f.shafts(l)[0].0; id(f, l, Some(s), NAMED, &mut out); }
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

fn byj_find(q: &Query) -> Vec<Found> {
    let named = q.words.iter().any(|w| w.starts_with("28byj") || w.starts_with("byj48") || w.starts_with("byj-48")) || q.has("28 byj");
    let twelve = q.words.iter().enumerate().any(|(i, w)| w == "12v" || (w == "12" && q.words.get(i + 1).is_some_and(|v| v.starts_with('v'))));
    let both = |score: u8, other: u8| if twelve { vec![found(score, &["12"]), found(other, &["5"])] } else { vec![found(score, &["5"]), found(other, &["12"])] };
    if named { return both(EXACT, SIZED); }
    if !q.any(STEPPER) || q.after("nema").is_some() || q.any(LINEAR) || q.any(CLOSED) || q.any(&["mount", "bracket", "plate", "damper", "servo"]) { return Vec::new(); }
    if q.has("5v") || q.has("uln2003") || (q.any(GEARED) && q.numbers().contains(&28.0)) { return both(SIZED, NAMED); }
    if q.any(NOT_A_MOTOR) || !q.numbers().is_empty() || !only(q, &["stepper", "motor", "stepping", "step", "small", "mini", "geared", "tiny", "arduino", "cheap"]) { return Vec::new(); }
    vec![found(NAMED, &["5"])]
}

/// The ratio of a gearbox nearest to the one asked for ("5:1" is 5.18 to 1).
fn ratio(g: &Gearbox, asked: f64) -> Option<&'static str> {
    let off = |r: &str| (r.parse::<f64>().unwrap_or(1.0) / asked).ln().abs();
    g.ratios.iter().map(|r| r.0).min_by(|a, b| off(a).total_cmp(&off(b))).filter(|r| off(r) < 0.08)
}
fn geared_find(q: &Query) -> Vec<Found> {
    let number = q.words.iter().find_map(|w| { let (m, r) = w.split_once("-pg")?; Some((model(m)?, r.trim_end_matches(|c: char| !c.is_ascii_digit()).parse::<f64>().ok()?)) });
    if let Some(((f, l), r)) = number {
        let Some((g, r)) = GEARBOXES.iter().find(|g| g.nema == f.nema).and_then(|g| Some((g, ratio(g, r)?))) else { return Vec::new() };
        return vec![found(EXACT, &[g.nema, r, &num(l)])];
    }
    if !q.any(GEARED) || q.any(&["servo", "dc motor", "dc", "brushless", "bldc", "mount", "bracket", "plate", "driver", "worm", "28byj-48", "28byj48"]) || q.any(LINEAR) { return Vec::new(); }
    let (f, left) = asked(q);
    let named = q.any(STEPPER) || f.is_some();
    // "planetary gearbox" is these too, though others have them
    if !named && !(q.has("planetary") && only(q, &["planetary", "gear", "gearbox", "motor", "geared", "to", "ratio"])) { return Vec::new(); }
    if f.is_none() && q.after("nema").is_some() { return Vec::new(); }
    // "5:1", "5 to 1", "PG5", "ratio 5"
    let plain = |i: usize| q.words.get(i).and_then(|w| w.parse::<f64>().ok());
    let one = |i: usize| q.words.get(i).is_some_and(|w| w == "1");
    let r = (0..q.words.len()).find_map(|i| plain(i).filter(|_| one(i + 1) || (q.words.get(i + 1).is_some_and(|w| w == "to") && one(i + 2)))).or_else(|| q.after("pg").and_then(|r| r.parse().ok())).or_else(|| q.number_with(&[], &["ratio"]));
    let mut out = Vec::new();
    for g in GEARBOXES.iter().filter(|g| f.is_none_or(|f| f.nema == g.nema)) {
        let rest: Vec<f64> = left.iter().copied().filter(|v| Some(*v) != r && *v != 1.0).collect();
        // a number that is no motor's length may be the ratio ("nema 17 planetary 27")
        let r = r.or_else(|| rest.iter().copied().find(|v| !g.motors.contains(v) && ratio(g, *v).is_some()));
        let l = rest.iter().copied().find(|v| Some(*v) != r && *v >= 20.0 && *v <= frame(g.nema).map(|f| f.range.1).unwrap_or(0.0));
        match r {
            Some(r) => { let Some(r) = ratio(g, r) else { continue }; match l { Some(l) => out.push(found(EXACT, &[g.nema, r, &num(l)])), None => for l in g.motors { out.push(found(SIZED, &[g.nema, r, &num(*l)])); } } }
            None => for r in g.ratios { out.push(found(if f.is_some() { SIZED } else { NAMED }, &[g.nema, r.0, &num(l.unwrap_or(g.motors[0]))])); },
        }
    }
    out
}

/// Words that make a stepper with a screw something else: other kinds of it, and what runs on or beside one.
const NOT_LINEAR: &[&str] = &["captive", "non captive", "noncaptive", "rail", "bearing", "guide", "slide", "stage", "module", "ball screw", "ballscrew", "coupler", "coupling", "bracket", "mount", "mounting", "plate", "damper", "driver", "servo", "dc", "pulley", "gearbox", "planetary", "geared"];

/// The screws of a list that a query names: by the designation ("T8x8", "tr8x8", "Tr6.35x1.27"), by the diameter alone or by the lead ("lead 2mm").
fn screws_asked(q: &Query, screws: &[&'static str]) -> Vec<&'static str> {
    let w = &q.words;
    let plain = |i: usize| w.get(i).and_then(|n| n.parse::<f64>().ok());
    let head = (0..w.len()).find_map(|i| w[i].strip_prefix("tr").or_else(|| w[i].strip_prefix('t')).and_then(|n| n.parse::<f64>().ok()).map(|d| (i, d)));
    let said = |i: usize| w[i] == "lead" && !w.get(i + 1).is_some_and(|n| n.starts_with("screw") || matches!(n.as_str(), "rod" | "length" | "wire"));
    let lead = head.filter(|h| w.get(h.0 + 1).is_some_and(|x| x == "x")).and_then(|h| plain(h.0 + 2)).filter(|v| *v < 20.0)
        .or_else(|| (0..w.len()).filter(|i| said(*i)).find_map(|i| plain(i + 1).or_else(|| i.checked_sub(1).and_then(plain))));
    SCREWS.iter().filter(|s| screws.contains(&s.0) && head.is_none_or(|h| (h.1 - s.1).abs() < 0.4) && lead.is_none_or(|l| (l - s.2).abs() < 0.02)).map(|s| s.0).collect()
}
/// StepperOnline's numbers for them: 17E19S1684MB4-300RS is NEMA 17, 1.9 inches of motor, MB a lead of 8 mm, 300 mm of screw.
fn linear_model(w: &str) -> Option<(&'static Linear, f64, Option<&'static str>, f64)> {
    let g = LINEARS.iter().find(|g| w.starts_with(g.nema))?;
    let r = w[2..].strip_prefix('e').or_else(|| w[2..].strip_prefix("ls"))?;
    let l = [("17", "13", 34.0), ("17", "16", 40.0), ("17", "19", 48.0), ("23", "18", 45.0), ("23", "22", 56.0), ("23", "26", 66.0), ("23", "30", 76.0), ("11", "13", 32.0), ("11", "18", 45.0), ("11", "20", 51.0)].iter().find(|x| x.0 == g.nema && r.starts_with(x.1))?.2;
    let long = w.rsplit('-').next()?.trim_end_matches(|c: char| !c.is_ascii_digit()).parse::<f64>().ok().filter(|v| (SHORTEST..=LONGEST).contains(v))?;
    let screw = if g.screws.len() == 1 { Some(g.screws[0]) } else { [("mb", "T8x8"), ("aj", "T8x2")].iter().find(|c| r.contains(c.0)).map(|c| c.1) };
    Some((g, l, screw, long))
}
fn linear_find(q: &Query) -> Vec<Found> {
    if let Some((g, l, screw, long)) = q.words.iter().find_map(|w| linear_model(w)) {
        return g.screws.iter().filter(|s| screw.is_none_or(|x| x == **s)).map(|s| found(if screw.is_some() { EXACT } else { SIZED }, &[g.nema, &num(l), s, &num(long)])).collect();
    }
    if !q.any(LINEAR) || q.any(NOT_LINEAR) { return Vec::new(); }
    let (f, left) = asked(q);
    if f.is_none() && (q.after("nema").is_some() || !q.any(STEPPER)) { return Vec::new(); }
    let mut out = Vec::new();
    for g in LINEARS.iter().filter(|g| f.is_none_or(|f| f.nema == g.nema)) {
        let range = frame(g.nema).map(|f| f.range).unwrap_or((20.0, 80.0));
        // of two lengths the first is the motor's; one alone is the screw's unless it is that of a motor
        let mut rest: Vec<f64> = left.iter().copied().filter(|v| *v >= 20.0).collect();
        let usual = |v: &f64| g.motors.iter().any(|m| (m - v).abs() <= 1.1);
        let motor = if rest.len() > 1 { rest.iter().position(|v| *v >= range.0 && *v <= range.1) } else { rest.iter().position(usual) }.map(|i| rest.remove(i));
        let long = rest.into_iter().find(|v| (SHORTEST..=LONGEST).contains(v));
        let screws = screws_asked(q, g.screws);
        let Some(&screw) = screws.first() else { continue };
        let every = f.is_some() && motor.is_some() && long.is_some() && screws.len() == 1;
        let score = if every { EXACT } else if f.is_some() { SIZED } else { NAMED };
        let (m, s) = (motor.unwrap_or(g.motors[0]), long.unwrap_or(g.lengths[0]));
        let mut add = |m: f64, screw: &str, s: f64| out.push(found(if (Some(m), Some(s)) == (motor, long) || !every { score } else { SIZED }, &[g.nema, &num(m), screw, &num(s)]));
        add(m, screw, s);
        // the size asked for in the other screws, in the usual lengths, on the other motors
        for x in &screws[1..] { add(m, x, s); }
        if long.is_none() { for x in &g.lengths[1..] { add(m, screw, *x); } }
        if motor.is_none() { for x in &g.motors[1..] { add(*x, screw, s); } }
    }
    out.truncate(12);
    out
}

/// What a motor is held by.
const MOUNT: &[&str] = &["mount", "mounting", "bracket", "holder", "halterung", "motorhalterung"];
const PLATE: &[&str] = &["plate", "motorplate"];
const DAMPER: &[&str] = &["damper", "dampener", "vibration isolator", "anti-vibration mount"];
/// The rails a plate is for.
const RAIL: &[&str] = &["v-slot", "vslot", "openbuilds", "2020", "2040", "2060", "2080", "extrusion", "aluminium profile", "aluminum profile"];
/// Things whose mounts these are not.
const NOT_HELD: &[&str] = &["servo", "dc", "brushless", "bldc", "driver", "fan", "pulley", "coupler", "coupling", "bearing", "spindle", "router", "heatsink", "hub", "collar", "28byj-48", "28byj48", "camera", "vesa", "gantry", "wheel", "cable"];

/// The sizes of something a motor is held by that a query names, all of them when it only says it is for a stepper or a motor.
fn held(q: &Query, nemas: impl Iterator<Item = &'static str>, named: u8, sized: u8) -> Vec<Found> {
    if q.any(NOT_HELD) { return Vec::new(); }
    let f = asked(q).0;
    if f.is_none() && (q.after("nema").is_some() || !(q.any(STEPPER) || q.has("motor") || q.has("nema"))) { return Vec::new(); }
    nemas.filter(|n| f.is_none_or(|f| f.nema == *n)).map(|n| found(if f.is_some() { sized } else { named }, &[n])).collect()
}
fn bracket_find(q: &Query) -> Vec<Found> {
    if !q.any(MOUNT) || q.any(DAMPER) { return Vec::new(); }
    // a plate, or a mount for a rail, is the other family first
    let less = if q.any(PLATE) || q.any(RAIL) { 20 } else { 0 };
    held(q, BRACKETS.iter().map(|b| b.nema), NAMED - less, EXACT - less)
}
fn plate_find(q: &Query) -> Vec<Found> {
    if !(q.any(PLATE) || q.any(MOUNT)) || q.any(DAMPER) || q.any(&["l bracket", "angle bracket", "l-shaped", "l shape"]) { return Vec::new(); }
    let less = if q.any(PLATE) || q.any(RAIL) { 0 } else { 20 };
    held(q, PLATES.iter().map(|p| p.nema), NAMED - less, EXACT - less)
}
fn damper_find(q: &Query) -> Vec<Found> {
    if !q.any(DAMPER) { return Vec::new(); }
    // "vibration damper" may be another's too
    if q.has("vibration damper") && q.words.iter().all(|w| ["anti", "vibration", "damper", "dampers", "rubber", "steel", "and", "a"].contains(&w.as_str())) { return DAMPERS.iter().map(|m| found(NAMED, &[m.nema])).collect(); }
    held(q, DAMPERS.iter().map(|m| m.nema), NAMED, EXACT)
}

fn mm(values: impl Iterator<Item = f64>) -> Vec<f64> { values.collect() }
fn sizes(nemas: &[&str]) -> Opt { Opt { label: "Size", values: nemas.iter().map(|n| (n.to_string(), format!("NEMA {n}"))).collect(), free: None } }

pub static FAMILIES: &[Family] = &[
    Family {
        key: "nema", name: "NEMA stepper motors", group: "Motors and actuators", kind: "Stepper motors", standard: "NEMA ICS 16",
        words: "nema stepper motor stepping step motor hybrid bipolar 1.8 degree nema8 nema11 nema14 nema16 nema17 nema23 nema24 nema34 pancake 42 57 86 17hs4401 17hs19 17hs8401 17hs4023 23hs22 23hs30 42bygh 57bygh 3d printer cnc extruder",
        options: |so_far| {
            let f = so_far.first().and_then(|n| frame(n)).unwrap_or(&FRAMES[4]);
            let mut o = vec![
                sizes(&["17", "23", "34", "14", "11", "8", "16", "24"]),
                Opt::nums("Length", &mm(f.lengths.iter().map(|l| l.0)), "mm").free(f.range.0, f.range.1, "mm"),
            ];
            if f.shafts.len() > 1 { let l = so_far.get(1).and_then(|l| l.parse().ok()).unwrap_or(f.lengths[0].0); o.push(Opt::nums("Shaft", &mm(f.shafts(l).iter().map(|s| s.0)), "mm")); }
            o
        },
        find: nema_find, part: nema_part, samples: &[&["8", "28"], &["17", "48"], &["23", "56", "6.35"], &["34", "80", "14"]],
    },
    Family {
        key: "byj48", name: "28BYJ-48 geared stepper", group: "Motors and actuators", kind: "Stepper motors", standard: "",
        words: "28byj-48 28byj48 byj48 geared stepper motor stepping small 5v 12v uln2003 arduino blue",
        options: |_| vec![Opt { label: "Voltage", values: vec![("5".into(), "5 V".into()), ("12".into(), "12 V".into())], free: None }],
        find: byj_find, part: byj_part, samples: &[&["5"], &["12"]],
    },
    Family {
        key: "nemaplanetary", name: "Planetary geared steppers", group: "Motors and actuators", kind: "Stepper motors", standard: "",
        words: "nema 17 23 planetary gearbox geared gear stepper motor reducer reduction ratio pg5 pg14 pg27 pg51 pg100 5:1 14:1 19:1 27:1 51:1 100:1 17hs19-1684s-pg5",
        options: |so_far| {
            let g = so_far.first().and_then(|n| GEARBOXES.iter().find(|g| g.nema == *n)).unwrap_or(&GEARBOXES[0]);
            vec![
                sizes(&["17", "23"]),
                Opt { label: "Ratio", values: g.ratios.iter().map(|r| (r.0.to_string(), format!("{} to 1", r.0))).collect(), free: None },
                Opt::nums("Motor length", g.motors, "mm").free(20.0, frame(g.nema).map(|f| f.range.1).unwrap_or(80.0), "mm"),
            ]
        },
        find: geared_find, part: geared_part, samples: &[&["17", "5.18", "48"], &["17", "50.9", "34"], &["23", "15.3", "56"]],
    },
    Family {
        key: "nemalinear", name: "Linear steppers with a lead screw", group: "Motors and actuators", kind: "Stepper motors", standard: "NEMA ICS 16",
        words: "nema 11 17 23 nema11 nema17 nema23 external linear stepper motor lead screw leadscrew integrated threaded shaft actuator t8 tr8x8 tr8x2 tr8x4 tr6.35x1.27 acme trapezoidal z axis 17e19s1684mb4-300rs",
        options: |so_far| {
            let g = so_far.first().and_then(|n| LINEARS.iter().find(|g| g.nema == *n)).unwrap_or(&LINEARS[0]);
            let range = frame(g.nema).map(|f| f.range).unwrap_or((20.0, 80.0));
            vec![
                sizes(&["17", "23", "11"]),
                Opt::nums("Motor length", g.motors, "mm").free(range.0, range.1, "mm"),
                Opt::of("Screw", g.screws),
                Opt::nums("Screw length", g.lengths, "mm").free(SHORTEST, LONGEST, "mm"),
            ]
        },
        find: linear_find, part: linear_part, samples: &[&["11", "32", "Tr6.35x1.27", "100"], &["17", "48", "T8x8", "300"], &["23", "56", "T8x2", "400"]],
    },
    Family {
        key: "nemamount", name: "Stepper motor L brackets", group: "Motors and actuators", kind: "Motor mounts", standard: "",
        words: "nema 14 17 23 34 nema14 nema17 nema23 nema34 stepper motor mount mounting bracket l bracket angle bent steel holder slotted foot 35 42 57 86",
        options: |_| vec![sizes(&["17", "23", "34", "14"])],
        find: bracket_find, part: bracket_part, samples: &[&["14"], &["17"], &["34"]],
    },
    Family {
        key: "nemaplate", name: "Motor plates for V-slot", group: "Motors and actuators", kind: "Motor mounts", standard: "",
        words: "nema 17 23 nema17 nema23 stepper motor mount mounting plate flat v-slot vslot openbuilds aluminium extrusion 2020 2040 rail belt drive",
        options: |_| vec![sizes(&["17", "23"])],
        find: plate_find, part: plate_part, samples: &[&["17"], &["23"]],
    },
    Family {
        key: "nemadamper", name: "Stepper motor dampers", group: "Motors and actuators", kind: "Motor mounts", standard: "",
        words: "nema 17 23 nema17 nema23 stepper motor vibration damper dampener anti-vibration rubber steel noise isolator 3d printer",
        options: |_| vec![sizes(&["17", "23"])],
        find: damper_find, part: damper_part, samples: &[&["17"], &["23"]],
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
    fn geared_steppers_are_found() {
        for (q, id) in [
            ("28BYJ-48", "byj48:5"), ("28byj48 stepper motor", "byj48:5"), ("28BYJ-48 12V", "byj48:12"), ("28BYJ-48 5V stepper motor with ULN2003 driver", "byj48:5"), ("5v stepper motor", "byj48:5"),
            ("nema 17 planetary", "nemaplanetary:17:5.18:48"), ("geared stepper motor nema17", "nemaplanetary:17:5.18:48"), ("NEMA 17 5:1 planetary gearbox stepper", "nemaplanetary:17:5.18:48"), ("nema17 stepper 27:1 gearbox", "nemaplanetary:17:26.85:48"),
            ("17HS19-1684S-PG5", "nemaplanetary:17:5.18:48"), ("17HS19-1684S-PG51", "nemaplanetary:17:50.9:48"), ("nema 23 planetary gearbox 15:1", "nemaplanetary:23:15.3:56"), ("23HS22-2804S-PG4", "nemaplanetary:23:4.25:56"), ("nema 17 geared stepper 100:1 34mm", "nemaplanetary:17:99.5:34"),
        ] { assert_eq!(first(q), id, "{q}: {:?}", ids(q)); }
        assert!(ids("stepper motor").contains(&"byj48:5".to_string()), "{:?}", ids("stepper motor"));
        for q in ["spur gear", "dc gear motor", "geared dc motor", "planetary gear servo", "nema 34 planetary", "gearbox"] { assert!(ids(q).iter().all(|i| !i.starts_with("nema") && !i.starts_with("byj")), "{q}: {:?}", ids(q)); }
    }

    #[test]
    fn mounts_are_found() {
        for (q, id) in [
            ("NEMA 17 mount", "nemamount:17"), ("nema17 bracket", "nemamount:17"), ("NEMA 23 L bracket", "nemamount:23"), ("nema 34 mounting bracket", "nemamount:34"), ("nema 14 stepper motor bracket", "nemamount:14"), ("stepper motor bracket", "nemamount:17"), ("stepper mount", "nemamount:17"), ("motor mount", "nemamount:17"), ("57 stepper motor bracket", "nemamount:23"), ("NEMA 17 mounting bracket with screws and nuts", "nemamount:17"), ("nema 23 bracket 8mm shaft", "nemamount:23"),
            ("NEMA 17 mounting plate", "nemaplate:17"), ("nema 23 plate v-slot", "nemaplate:23"), ("openbuilds motor mount plate", "nemaplate:17"), ("nema17 mount for 2020 extrusion", "nemaplate:17"), ("nema 23 motor plate", "nemaplate:23"), ("vslot nema 17 mount", "nemaplate:17"),
            ("NEMA 17 damper", "nemadamper:17"), ("stepper damper", "nemadamper:17"), ("vibration damper nema 23", "nemadamper:23"), ("stepper motor vibration dampener", "nemadamper:17"), ("nema 17 vibration damper", "nemadamper:17"),
        ] { assert_eq!(first(q), id, "{q}: {:?}", ids(q)); }
        for q in ["servo bracket", "dc motor mount", "fan mount", "corner bracket", "mounting plate", "plate", "bracket", "NEMA 17", "stepper motor", "stepper driver mount", "nema 8 bracket", "motor shaft hub", "shaft support bracket", "nut bracket", "bearing mount", "damper cylinder", "gas damper"] { assert!(ids(q).iter().all(|i| !["nemamount", "nemaplate", "nemadamper"].iter().any(|k| i.starts_with(k))), "{q}: {:?}", ids(q)); }
    }

    #[test]
    fn linear_steppers_are_found() {
        for (q, id) in [
            ("NEMA 17 linear stepper", "nemalinear:17:48:T8x8:300"), ("linear stepper motor", "nemalinear:17:48:T8x8:300"), ("stepper motor with lead screw", "nemalinear:17:48:T8x8:300"), ("NEMA 17 stepper motor with T8 lead screw 300mm and brass nut", "nemalinear:17:48:T8x8:300"), ("nema17 linear actuator 200mm", "nemalinear:17:48:T8x8:200"),
            ("NEMA 23 external linear stepper 76mm 400mm", "nemalinear:23:76:T8x8:400"), ("nema 11 linear stepper 150mm", "nemalinear:11:45:Tr6.35x1.27:150"), ("NEMA 17 lead screw stepper T8x2 250mm", "nemalinear:17:48:T8x2:250"), ("nema 17 linear stepper tr8x4 34mm 150mm", "nemalinear:17:34:T8x4:150"),
            ("nema 17 external linear tr6.35x1.27", "nemalinear:17:48:Tr6.35x1.27:300"), ("nema 17 linear stepper lead 2mm", "nemalinear:17:48:T8x2:300"), ("17E19S1684MB4-300RS", "nemalinear:17:48:T8x8:300"), ("11E18S1004FD5-150RS", "nemalinear:11:45:Tr6.35x1.27:150"), ("42 linear stepper 40mm", "nemalinear:17:40:T8x8:300"),
        ] { assert_eq!(first(q), id, "{q}: {:?}", ids(q)); }
        for q in ["NEMA 17 non-captive linear stepper", "linear rail", "linear bearing", "linear actuator", "T8 lead screw", "lead screw 300mm", "nema 17 coupler 5mm to 8mm lead screw", "NEMA 17", "stepper motor", "nema 34 linear stepper", "nema 17 linear rail"] { assert!(ids(q).iter().all(|i| !i.starts_with("nemalinear")), "{q}: {:?}", ids(q)); }
    }

    /// A motor goes in every bracket from either side: its pilot in the hole, its body clear of the foot and of the bend, its screws clear of the edges.
    #[test]
    fn motors_fit_their_brackets_and_plates() {
        for b in super::BRACKETS {
            let f = super::frame(b.nema).unwrap();
            let (low, side) = (b.centre - f.half(), (b.wide - f.holes - b.hole) / 2.0);
            assert!(b.bend(f) < low && b.bend(f) >= b.thick * 1.5, "NEMA {}: the bend is {} round under a motor {low} up", b.nema, b.bend(f));
            assert!(b.bore > f.pilot.0 && b.bore < f.pilot.0 + 1.0 && side > 2.0 && b.high - b.centre - (f.holes + b.hole) / 2.0 > 2.0 && b.wide >= f.side, "NEMA {}", b.nema);
            assert!((b.centre - (f.holes + b.hole) / 2.0) > b.bend(f), "NEMA {}: a hole in the bend", b.nema);
        }
        for (nema, bore) in super::PLATES.iter().map(|p| (p.nema, p.bore)).chain(super::DAMPERS.iter().map(|d| (d.nema, d.bore))) { let f = super::frame(nema).unwrap(); assert!(bore > f.pilot.0 && bore < f.pilot.0 + 1.0, "NEMA {nema}"); }
    }

    #[test]
    fn a_stepper_has_one_id() {
        for id in ["nema:17:48", "nema:17:33.5", "nema:23:56:8", "nema:34:98:12.7"] { assert!(item(id).is_some(), "{id}"); }
        for id in ["nema:17", "nema:17:48:5", "nema:23:56", "nema:23:56:10", "nema:17:500", "nema:17:48.0", "nema:9:40", "nema:34:80:8", "nemalinear:17:48:T8x8", "nemalinear:11:45:T8x8:100", "nemalinear:17:48:t8x8:300", "nemalinear:17:48:T8x8:3000"] { assert!(item(id).is_none(), "{id}"); }
    }
}
