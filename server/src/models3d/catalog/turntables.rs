//! Turntables: two plates or rings that turn on one another, one screwed to what is below and one to what is above.
//!
//!   lazysusan      Lazy Susan bearings of pressed galvanised steel: two square plates, 2 to 12 inch
//!   lazysusanring  Lazy Susan bearings of aluminium: two rings one inside the other, 120 to 1000 mm
//!   slewing        slewing rings that slide on plastic: igus iglidur PRT-01-20 to PRT-01-300
//!   crossroller    crossed roller bearings: RB2008 to RB20025, and RU42 to RU297 with mounting holes
//!
//! A part of the catalogue is one body, so the halves are drawn joined where the balls run.  The lower one's
//! underside is Z = 0, the upper one's top face is the overall height, and every mounting hole can be reached
//! from outside: the square plates are set at 45° to each other, as they are turned to put the screws in.
//!
//! Square plates: hole spacing, opening and height of the 3 and 4 inch https://cherrytreetoys.com (lazy-susan-3-square-turntable,
//! lazy-susan-turntable-4-square), openings and loads https://bearwood.com/HARDWARE-LAZYSUSAN.HTML, height and mass
//! https://simplybearings.co.uk (LAZY/4), 22 gauge sheet https://www.triangleoshkosh.com.  A 1/4 inch ball between two
//! 22 gauge sheets makes the 5/16 inch height.  Aluminium rings: all of the ASL series of
//! https://www.lily-bearing.com/product/applications/lazy-susan-bearings/, whose masses the drawn rings have.
//! PRT-01: igus's catalogue, "Product range" of the iglidur PRT chapter.  RB and RU: the dimensions THK's models set and every maker keeps,
//! from memory.  Suppliers' titles confirm bore, outside diameter and width of RB2008, 3010, 3510, 5013, 14025, 15025, 16025 and RU42, 85, 178,
//! 297; the rest, and all of RU's hole circles, have not been held against a drawing (THK's RU table: https://tech.thk.com/en/products/pdf/en_a18_022.pdf).

use serde_json::{json, Map};

use super::draw::*;
use super::threads::inch_text;
use super::{found, num, Family, Found, Opt, Part, Query, EXACT, NAMED, SIZED};

const GALVANISED: &str = "#c2c8cc";
const BALLS: &str = "#7f868d";
/// iglidur J
const PLASTIC: &str = "#e8dba4";
/// g/cm³ over the drawn solid, balls and hollows together: the 4 inch one weighs its 0.149 kg
const PRESSED: f64 = 6.5;

/// To a tenth, for a description.
fn mm(v: f64) -> String { num((v * 10.0).round() / 10.0) }
/// 3.1875 → "3-3/16 in (81 mm)"
fn both(inches: f64) -> String { format!("{} in ({} mm)", inch_text(inches), mm(inches * 25.4)) }

/// `n` places on a circle about the axis, the first `from` degrees round.
fn around(n: usize, diameter: f64, from: f64) -> Vec<P> { (0..n).map(|i| polar([0.0; 2], diameter / 2.0, from + 360.0 * i as f64 / n as f64)).collect() }

/// Holes right through for flat heads of the diameter `head`, drilled from the height `z` down, or up when `up`: the kernel's own hole feature, one for all of them.
#[allow(clippy::too_many_arguments)]
fn sink(d: &mut Draw, id: &str, name: &str, at: &[P], diameter: f64, head: f64, z: f64, up: bool) {
    let mut places = Map::new();
    for (i, p) in at.iter().enumerate() {
        places.insert(format!("p{i}"), json!({ "type": "point", "x": round(p[0]), "y": round(p[1]) }));
        places.insert(format!("c{i}"), json!({ "type": "circle", "center": format!("p{i}"), "r": round(diameter / 2.0) }));
    }
    let (sketch, plane) = (format!("{id}-sketch"), format!("{id}-plane"));
    let on = if z.abs() < 1e-9 { json!({ "kind": "plane", "plane": "top" }) } else {
        d.feature(&plane, "plane", &format!("{name}: plane"), json!({ "method": "offset", "ref": { "kind": "plane", "plane": "top" }, "distance": round(z), "flip": false, "points": [], "faces": [], "axis": null, "angle": 45, "curve": null, "position": 0, "cylinder": null }));
        json!({ "kind": "datum", "feature": plane })
    };
    d.feature(&sketch, "sketch", &format!("{name}: places"), json!({ "plane": on, "sketch": { "version": 1, "entities": places, "constraints": {} } }));
    d.feature(id, "hole", name, json!({
        "points": { "sketch": sketch, "regions": null }, "locations": [], "direction": null, "startFrom": "sketch", "holeType": "csink", "series": "custom", "standard": "custom", "fit": "normal",
        "diameter": diameter, "cboreDiameter": head, "cboreDepth": 1.0, "csinkDiameter": head, "csinkAngle": 90, "endType": "through", "depth": 10, "endFace": null, "tipAngle": 118, "flip": up, "targets": [],
    }));
}

/// A ring from the radius `r[0]` to `r[1]`, between the heights `z[0]` and `z[1]`, with holes right through it, wider at the top for screw heads
/// when there is a `step` (diameter, depth).  The holes are in the outlines: cut out of the finished part, one by one, they take several times as long.
#[allow(clippy::too_many_arguments)]
fn pierced(d: &mut Draw, id: &str, name: &str, op: Op, r: P, z: P, at: &[P], diameter: f64, step: Option<P>) {
    let outline = |hole: f64| -> Vec<Loop> { [r[1], r[0]].iter().map(|r| circle([0.0; 2], *r)).chain(at.iter().map(|p| circle(*p, hole / 2.0))).collect() };
    let top = z[1] - step.map_or(0.0, |s| s[1]);
    d.prism(id, name, op, Axis::Z, z[0], top, &outline(diameter));
    if let Some(s) = step { d.prism(&format!("{id}-heads"), &format!("{name}, round the screw heads"), Op::Add, Axis::Z, top, z[1], &outline(s[0])); }
}

// ------------------------------------------------------------------ square, pressed steel

/// All in inches: side, spacing of the mounting holes along a side, clear opening; the holes' diameter in millimetres, the screw for
/// them, the load in pounds (0: not known), and whether spacing and opening are the makers' or only the usual ones
struct Square { id: &'static str, side: f64, pitch: f64, open: f64, hole: f64, screw: &'static str, load: u32, sure: bool }
/// The most usual first.
static SQUARE: &[Square] = &[
    Square { id: "4in", side: 4.0, pitch: 3.1875, open: 2.16, hole: 4.4, screw: "#6 or M4", load: 300, sure: true },
    Square { id: "6in", side: 6.0, pitch: 5.375, open: 4.6875, hole: 4.4, screw: "#6 or M4", load: 500, sure: false },
    Square { id: "3in", side: 3.0, pitch: 2.5625, open: 1.25, hole: 4.4, screw: "#6 or M4", load: 200, sure: true },
    Square { id: "12in", side: 12.0, pitch: 11.25, open: 10.5, hole: 5.0, screw: "#8 or M4", load: 0, sure: false },
    Square { id: "9in", side: 9.0, pitch: 8.25, open: 7.5, hole: 5.0, screw: "#8 or M4", load: 0, sure: false },
    Square { id: "2in", side: 2.0, pitch: 1.625, open: 0.6875, hole: 4.0, screw: "#6 or M3", load: 0, sure: false },
];
/// Overall height, the sheet's thickness, and the ball.
const HIGH: f64 = 0.3125 * 25.4;
const SHEET: f64 = 0.85;
const BALL: f64 = 6.35;

fn square_part(args: &[&str]) -> Option<Part> {
    let [size] = args else { return None };
    let s = SQUARE.iter().find(|s| s.id == *size)?;
    let (half, pitch, open) = (s.side * 12.7, s.pitch * 12.7, s.open * 12.7);
    let (h, t, corner) = (HIGH, SHEET, if s.side > 8.0 { 10.0 } else { 6.35 });
    // the pressing, from the opening outwards: a lip, the bead over the balls, and a step up to the flat of the plate
    let (dip, race) = (1.4, open + 1.6 + BALL * 0.75);
    let rim = race + BALL * 0.75 + 0.8 + dip;
    let mut d = Draw::mixed("Galvanised steel, pressed", PRESSED, GALVANISED);
    let plate = |turn: f64| rounded(-half, -half, half, half, corner).turned(turn);
    let holes = |turn: f64| [[-1.0, -1.0], [1.0, -1.0], [1.0, 1.0], [-1.0, 1.0]].map(|q| circle([q[0] * pitch, q[1] * pitch], s.hole / 2.0).turned(turn));
    d.prism("base", "Lower plate", Op::New, Axis::Z, 0.0, t, &[plate(0.0)]);
    // what is between the plates: the undersides of the two pressings, and the balls between them
    let under = rim + t * 0.41;
    d.turn("race", "Pressed races", Op::Add, Axis::Z, [0.0; 3], &[[open - 0.5, t / 2.0], [under, t / 2.0], [under, t], [under - dip, t + dip], [race, t + dip], [race, h - t - dip], [under - dip, h - t - dip], [under, h - t], [under, h - t / 2.0], [open - 0.5, h - t / 2.0]]);
    let (r, e) = (BALL / 2.0, h / 2.0 - t - dip + 0.3);
    let w = (r * r - e * e).sqrt();
    d.turn_loop("balls", "Balls", Op::Add, Axis::Z, [0.0; 3], &pen([race - 1.0, h / 2.0 - e]).line([race + w, h / 2.0 - e]).arc([race, h / 2.0], [race + w, h / 2.0 + e], true).line([race - 1.0, h / 2.0 + e]).close());
    d.paint("balls", BALLS);
    d.prism("top", "Upper plate", Op::Add, Axis::Z, h - t, h, &[plate(45.0)]);
    // the pressings' outer faces and the opening, as one cut; the bead stays a hair below the flat that is screwed down
    let (bead, crown, lip) = (BALL * 0.6, 0.15, 0.5);
    let below = [[0.0, -1.0], [rim + 1.0, -1.0], [rim - dip, dip], [race + bead, dip], [race + bead * 0.45, crown], [race - bead * 0.45, crown], [race - bead, dip], [open + lip, dip], [open, dip + lip]];
    let above = below.iter().rev().map(|p| [p[0], h - p[1]]);
    d.turn("pressing", "Pressings and opening", Op::Cut, Axis::Z, [0.0; 3], &below.iter().copied().chain(above).collect::<Vec<_>>());
    d.prism("base-holes", "Mounting holes, lower plate", Op::Cut, Axis::Z, 0.0, t, &holes(0.0));
    d.prism("top-holes", "Mounting holes, upper plate", Op::Cut, Axis::Z, h - t, h, &holes(45.0));
    // from above: the upper plate, the corners of the lower one that show beside it, the bead and the opening
    let (k, c) = (half * (2f64.sqrt() - 1.0), half - corner);
    let tip = pen([half, k]).line([half, c]).arc([c, c], [c, half], true).line([k, half]).close();
    let mut seen: Vec<Vec<P>> = vec![plate(45.0).points()];
    seen.extend([0.0, 90.0, 180.0, 270.0].map(|a| tip.turned(a).points()));
    seen.extend([race + bead, race - bead, open].map(|r| circle([0.0; 2], r).points()));
    seen.extend(holes(0.0).iter().chain(&holes(45.0)).map(Loop::points));
    d.picture(seen);
    let about = if s.sure { "" } else { "about " };
    let load = if s.load > 0 { format!(", for up to {} lb ({} kg)", s.load, num((s.load as f64 * 0.4536).round())) } else { String::new() };
    Some(Part {
        title: format!("Lazy Susan bearing, {} in square", num(s.side)),
        description: format!("Square Lazy Susan (turntable) bearing, galvanised steel: plates {0} × {0} in ({1} × {1} mm), {2} high, four holes {about}{3} apart in each plate for {4} screws, {about}{5} opening{load}", num(s.side), mm(s.side * 25.4), both(0.3125), both(s.pitch), s.screw, both(s.open)),
        note: format!("Drawn by Junction. The two plates turn on one another in use; here they are one body, set at 45° so that the screws of both can be reached. {}", if s.sure { "Plate size, height, hole spacing and opening are the makers'; the holes' own diameter and the shape of the pressing are typical, and the balls are not modelled." } else { "Plate size and height are the makers'; the hole spacing, the holes' diameter and the opening of this size are typical and differ from maker to maker, so check them against the bearing you buy. The balls are not modelled." }),
        draw: d,
    })
}

// ------------------------------------------------------------------ round, aluminium

/// size, outside diameter, opening, hole circle of the inner ring, hole circle of the outer ring, height, load and mass in pounds; the most usual first
type Ring = (&'static str, f64, f64, f64, f64, f64, u32, f64);
static RING: &[Ring] = &[
    ("300", 300.0, 246.0, 257.0, 286.0, 9.0, 330, 1.23),
    ("120", 119.8, 80.0, 88.0, 110.0, 8.5, 100, 0.30),
    ("140", 140.0, 89.0, 101.0, 128.0, 8.5, 120, 0.46),
    ("200", 200.0, 146.0, 159.0, 187.0, 9.0, 180, 0.77),
    ("250", 250.0, 196.0, 207.5, 238.0, 9.0, 260, 1.01),
    ("350", 350.0, 297.0, 307.0, 336.0, 9.0, 400, 1.43),
    ("400", 400.0, 337.0, 350.0, 383.0, 11.0, 520, 2.31),
    ("450", 449.0, 388.0, 401.5, 433.0, 11.0, 580, 2.53),
    ("500", 498.0, 430.0, 447.0, 481.0, 12.0, 630, 3.41),
    ("600", 600.0, 525.0, 542.0, 580.5, 12.0, 740, 4.62),
    ("800", 797.0, 704.0, 725.0, 772.5, 14.0, 990, 6.72),
    ("1000", 990.0, 878.0, 904.75, 961.0, 16.0, 1450, 8.82),
];
fn ring_part(args: &[&str]) -> Option<Part> {
    let [size] = args else { return None };
    let &(name, od, open, inner, outer, h, load, mass) = RING.iter().find(|r| r.0 == *size)?;
    // screws that fit between the edges of each ring, and how many
    let (hole, head, screw) = if od < 130.0 { (3.8, 7.2, "3.5 mm") } else if od < 380.0 { (4.5, 8.8, "M4") } else { (5.5, 10.4, "M5") };
    let n = if od < 180.0 { 4 } else if od < 280.0 { 6 } else { 8 };
    // the rings part half way between the two hole circles; each stands proud of the other on its own side, so only it touches what it is screwed to
    let (part, gap, proud) = ((inner + outer) / 4.0, 0.5, 0.8);
    let edge = |r0: f64, r1: f64, z0: f64, z1: f64| { let c = 0.8; [[r0 + c, z0], [r1 - c, z0], [r1, z0 + c], [r1, z1 - c], [r1 - c, z1], [r0 + c, z1], [r0, z1 - c], [r0, z0 + c]] };
    // the density that gives the maker's mass, steel balls and all: over the two rings and what joins them, in mm³
    let band = |r0: f64, r1: f64, z: f64| std::f64::consts::PI * (r1 * r1 - r0 * r0) * z;
    let volume = band(part + gap, od / 2.0, h - proud) + band(open / 2.0, part - gap, h - proud) + band(part - gap, part + gap, 3.2);
    let mut d = Draw::mixed("Aluminium with steel balls", (mass * 453.592 / (volume * 0.98) * 1000.0 * 100.0).round() / 100.0, "#d2d6da");
    d.turn("outer", "Outer ring", Op::New, Axis::Z, [0.0; 3], &edge(part + gap, od / 2.0, 0.0, h - proud));
    d.turn("balls", "Balls", Op::Add, Axis::Z, [0.0; 3], &[[part - 1.5, h / 2.0 - 1.6], [part + 1.5, h / 2.0 - 1.6], [part + 1.5, h / 2.0 + 1.6], [part - 1.5, h / 2.0 + 1.6]]);
    d.paint("balls", BALLS);
    d.turn("inner", "Inner ring", Op::Add, Axis::Z, [0.0; 3], &edge(open / 2.0, part - gap, proud, h));
    let (low, high) = (around(n, outer, 0.0), around(n, inner, 180.0 / n as f64));
    sink(&mut d, "outer-holes", "Mounting holes, outer ring", &low, hole, head, h - proud, false);
    sink(&mut d, "inner-holes", "Mounting holes, inner ring", &high, hole, head, proud, true);
    let mut seen: Vec<Vec<P>> = [od / 2.0, part + od * 0.004, part - od * 0.004, open / 2.0].map(|r| circle([0.0; 2], r).points()).to_vec();
    seen.extend(low.iter().chain(&high).map(|p| circle(*p, hole / 2.0).points()));
    d.picture(seen);
    Some(Part {
        title: format!("Lazy Susan bearing, {name} mm round aluminium"),
        description: format!("Round aluminium Lazy Susan (turntable) bearing: {} mm outside diameter, {} mm opening, {} mm high, mounting holes for {screw} countersunk screws on a {} mm circle in the outer ring and a {} mm circle in the inner ring, for up to {load} lb ({} kg)", num(od), num(open), num(h), num(outer), num(inner), num((load as f64 * 0.4536).round())),
        note: "Drawn by Junction from the ASL series' dimensions. The two rings turn on one another in use; here they are one body. The outer ring stands on Z = 0 and is screwed down from above, the inner ring carries what is on top and is screwed to it from below. Outside diameter, opening, height and both hole circles are the maker's; the number and size of the holes are typical, so check them against the bearing you buy. The balls are not modelled.".into(),
        draw: d,
    })
}

// ------------------------------------------------------------------ slewing rings on plastic

/// igus PRT-01, by the letters of igus's drawing: the bore d (the size), D outside, D1 hole circle of the outer ring, d1 of the inner ring,
/// d2 the inner ring's diameter, H its height, h the outer ring's; threads in the outer ring (how many, M), holes in the inner ring (how many, diameter),
/// where the slots of the sliding pieces begin (R2) and their width (B); then mass in kg and the static load along the axis in kN
struct Slew { size: &'static str, od: f64, outer: f64, inner: f64, hub: f64, high: f64, thin: f64, taps: (usize, f64), holes: (usize, f64), slot: (f64, f64), kg: f64, load: f64 }
static SLEW: &[Slew] = &[
    Slew { size: "100", od: 185.0, outer: 170.0, inner: 112.0, hub: 160.0, high: 34.0, thin: 12.0, taps: (12, 5.0), holes: (16, 5.5), slot: (69.0, 5.5), kg: 1.3, load: 55.0 },
    Slew { size: "20", od: 80.0, outer: 70.0, inner: 31.0, hub: 60.0, high: 24.0, thin: 8.0, taps: (6, 4.0), holes: (6, 4.5), slot: (20.0, 3.5), kg: 0.2, load: 15.0 },
    Slew { size: "30", od: 100.0, outer: 91.0, inner: 42.5, hub: 82.0, high: 29.0, thin: 10.0, taps: (8, 4.0), holes: (8, 4.5), slot: (29.0, 4.5), kg: 0.4, load: 27.0 },
    Slew { size: "50", od: 150.0, outer: 135.0, inner: 65.0, hub: 120.0, high: 33.0, thin: 10.0, taps: (8, 6.0), holes: (16, 6.6), slot: (46.5, 4.5), kg: 1.0, load: 40.0 },
    Slew { size: "60", od: 160.0, outer: 145.0, inner: 74.0, hub: 130.0, high: 33.0, thin: 10.0, taps: (10, 5.0), holes: (20, 5.5), slot: (51.5, 4.5), kg: 1.1, load: 50.0 },
    Slew { size: "150", od: 250.0, outer: 235.0, inner: 165.0, hub: 220.0, high: 35.0, thin: 12.0, taps: (12, 5.0), holes: (16, 5.5), slot: (96.5, 5.5), kg: 2.2, load: 80.0 },
    Slew { size: "200", od: 300.0, outer: 285.0, inner: 215.0, hub: 274.0, high: 38.0, thin: 15.0, taps: (12, 6.0), holes: (16, 6.6), slot: (124.0, 7.0), kg: 3.2, load: 100.0 },
    Slew { size: "300", od: 450.0, outer: 430.0, inner: 320.0, hub: 410.0, high: 42.0, thin: 15.0, taps: (12, 8.0), holes: (16, 9.0), slot: (186.6, 7.0), kg: 7.6, load: 150.0 },
];
fn slewing_part(args: &[&str]) -> Option<Part> {
    let [size] = args else { return None };
    let s = SLEW.iter().find(|s| s.size == *size)?;
    let (bore, rim, h) = (s.size.parse::<f64>().ok()? / 2.0, s.hub / 2.0, s.high);
    // the outer ring runs half way up between the two flanges of the inner one, on a plastic film above, below and inside it
    let (low, up) = ((h - s.thin) / 2.0, (h + s.thin) / 2.0);
    let (film, c) = (1.5, 0.5);
    let floor = rim - (rim - s.slot.0) * 0.8;
    let band = |r0: f64, r1: f64, z: f64| std::f64::consts::PI * (r1 * r1 - r0 * r0) * z;
    let volume = band(bore, rim, h) + band(rim, s.od / 2.0, s.thin);
    let mut d = Draw::mixed("Aluminium with iglidur J", (s.kg / volume * 1e8).round() / 100.0, "#cbd0d4");
    // the inner ring's screws are ISO 4762 for M5 and M6 and the low heads of DIN 7984 for M4 and M8
    let (screw, step) = match s.holes.1 { v if v < 5.0 => ("M4", (8.0, 3.2)), v if v < 6.0 => ("M5", (10.0, 5.4)), v if v < 7.0 => ("M6", (11.0, 6.4)), _ => ("M8", (15.0, 5.6)) };
    let (inner, outer) = (around(s.holes.0, s.inner, 0.0), around(s.taps.0, s.outer, 0.0));
    pierced(&mut d, "inner", "Inner ring", Op::New, [bore - 0.3, rim + 0.3], [0.0, h], &inner, s.holes.1, Some([step.0, step.1]));
    d.turn("bore", "Bore", Op::Cut, Axis::Z, [0.0; 3], &[[bore - 2.0, -1.0], [bore + c + 1.0, -1.0], [bore, c], [bore, h - c], [bore + c + 1.0, h + 1.0], [bore - 2.0, h + 1.0]]);
    d.turn("groove", "Groove for the outer ring", Op::Cut, Axis::Z, [0.0; 3], &[[rim + 2.0, -1.0], [rim - c - 1.0, -1.0], [rim, c], [rim, low - film], [floor, low - film], [floor, up + film], [rim, up + film], [rim, h - c], [rim - c - 1.0, h + 1.0], [rim + 2.0, h + 1.0]]);
    d.turn("slide", "Sliding pieces", Op::Add, Axis::Z, [0.0; 3], &[[floor - 0.3, low - film], [rim - 0.4, low - film], [rim - 0.4, up + film], [floor - 0.3, up + film]]);
    d.paint("slide", PLASTIC);
    pierced(&mut d, "outer", "Outer ring", Op::Add, [rim - 1.5, s.od / 2.0], [low, up], &outer, s.taps.1, None);
    let r = s.od / 2.0;
    d.turn("edges", "Outer ring's edges", Op::Cut, Axis::Z, [0.0; 3], &[[r + 2.0, low - 1.0], [r - c - 1.0, low - 1.0], [r, low + c], [r, up - c], [r - c - 1.0, up + 1.0], [r + 2.0, up + 1.0]]);
    // the ends of the sliding pieces show in slots at the inner ring's edge
    let n = if s.holes.0 < 8 { 6 } else { 8 };
    let slots: Vec<Loop> = (0..n).map(|i| rect(s.slot.0, -s.slot.1 / 2.0, rim + 1.0, s.slot.1 / 2.0).turned((i as f64 + 0.5) * 360.0 / n as f64)).collect();
    d.prism("slots", "Ends of the sliding pieces", Op::Cut, Axis::Z, h - 0.3, h + 1.0, &slots);
    d.paint("slots", PLASTIC);
    let mut seen: Vec<Vec<P>> = [s.od / 2.0, rim, rim - s.od * 0.012, bore].map(|r| circle([0.0; 2], r).points()).to_vec();
    seen.extend(inner.iter().map(|p| circle(*p, s.holes.1 / 2.0).points()));
    seen.extend(outer.iter().map(|p| circle(*p, s.taps.1 / 2.0).points()));
    d.picture(seen);
    Some(Part {
        title: format!("PRT-01-{size} slewing ring"),
        description: format!("Slewing ring igus iglidur PRT-01-{size}, aluminium on plastic sliding pieces, runs dry: {size} mm bore, {} mm outside diameter, {} mm high; {} holes for {screw} on a {} mm circle in the inner ring, {} × M{} threads on a {} mm circle in the outer ring, up to {} kN along the axis", num(s.od), num(h), s.holes.0, num(s.inner), s.taps.0, num(s.taps.1), num(s.outer), num(s.load)),
        note: "Drawn by Junction from igus's dimension table. The inner and the outer ring turn on one another in use; here they are one body. The steps for the screw heads, the outer ring standing half way up, and how many sliding pieces show are typical. The threads are drawn at their nominal diameter.".into(),
        draw: d,
    })
}

// ------------------------------------------------------------------ crossed roller bearings

const RING_STEEL: &str = "#b9bec4";
const RUBBER: &str = "#2c2f33";
/// size, bore, outside diameter, width, the rollers' circle, chamfer, width of the oil groove round the outer ring
type Rb = (&'static str, f64, f64, f64, f64, f64, f64);
static RB: &[Rb] = &[
    ("5013", 50.0, 80.0, 13.0, 64.0, 0.6, 2.5),
    ("2008", 20.0, 36.0, 8.0, 27.0, 0.5, 2.0),
    ("2508", 25.0, 41.0, 8.0, 32.0, 0.5, 2.0),
    ("3010", 30.0, 55.0, 10.0, 41.5, 0.6, 2.5),
    ("3510", 35.0, 60.0, 10.0, 46.5, 0.6, 2.5),
    ("4010", 40.0, 65.0, 10.0, 51.5, 0.6, 2.5),
    ("4510", 45.0, 70.0, 10.0, 56.5, 0.6, 2.5),
    ("6013", 60.0, 90.0, 13.0, 74.0, 0.6, 2.5),
    ("7013", 70.0, 100.0, 13.0, 84.0, 0.6, 2.5),
    ("8016", 80.0, 120.0, 16.0, 98.0, 0.6, 3.0),
    ("9016", 90.0, 130.0, 16.0, 108.0, 1.0, 3.0),
    ("10016", 100.0, 140.0, 16.0, 119.3, 1.0, 3.5),
    ("10020", 100.0, 150.0, 20.0, 123.0, 1.0, 3.5),
    ("11012", 110.0, 135.0, 12.0, 121.8, 0.6, 2.5),
    ("11015", 110.0, 145.0, 15.0, 126.5, 0.6, 3.5),
    ("11020", 110.0, 160.0, 20.0, 133.0, 1.0, 3.5),
    ("12016", 120.0, 150.0, 16.0, 134.2, 0.6, 3.5),
    ("12025", 120.0, 180.0, 25.0, 148.7, 1.5, 3.5),
    ("13015", 130.0, 160.0, 15.0, 144.5, 0.6, 3.5),
    ("13025", 130.0, 190.0, 25.0, 158.0, 1.5, 3.5),
    ("14016", 140.0, 175.0, 16.0, 154.8, 1.0, 2.5),
    ("14025", 140.0, 200.0, 25.0, 168.0, 1.5, 3.5),
    ("15013", 150.0, 180.0, 13.0, 164.0, 0.6, 2.5),
    ("15025", 150.0, 210.0, 25.0, 178.0, 1.5, 3.5),
    ("15030", 150.0, 230.0, 30.0, 188.0, 1.5, 4.5),
    ("16025", 160.0, 220.0, 25.0, 188.6, 1.5, 3.5),
    ("17020", 170.0, 220.0, 20.0, 191.0, 1.5, 3.5),
    ("18025", 180.0, 240.0, 25.0, 210.0, 1.5, 3.5),
    ("19025", 190.0, 240.0, 25.0, 211.9, 1.0, 3.5),
    ("20025", 200.0, 260.0, 25.0, 230.0, 2.0, 3.5),
];
/// size, bore, outside diameter, width, the rollers' circle, chamfer; how many holes in each ring; the inner ring's hole circle and its thread (0: bored like
/// the outer ring); the outer ring's hole circle; the bored hole's diameter and its step for the screw's head (diameter, depth), and that screw
struct Ru { size: &'static str, d: f64, od: f64, wide: f64, rollers: f64, c: f64, n: usize, inner: f64, tap: f64, outer: f64, hole: f64, step: (f64, f64), screw: &'static str }
const M3: (f64, (f64, f64), &str) = (3.4, (6.5, 3.3), "M3");
const M4: (f64, (f64, f64), &str) = (4.5, (8.0, 4.4), "M4");
const M5: (f64, (f64, f64), &str) = (5.5, (9.5, 5.4), "M5");
const M8: (f64, (f64, f64), &str) = (9.0, (14.0, 8.6), "M8");
const M10: (f64, (f64, f64), &str) = (11.0, (17.5, 10.8), "M10");
const M12: (f64, (f64, f64), &str) = (14.0, (20.0, 13.0), "M12");
#[allow(clippy::too_many_arguments)]
const fn ru(size: &'static str, d: f64, od: f64, wide: f64, rollers: f64, c: f64, n: usize, inner: f64, tap: f64, outer: f64, by: (f64, (f64, f64), &'static str)) -> Ru {
    Ru { size, d, od, wide, rollers, c, n, inner, tap, outer, hole: by.0, step: by.1, screw: by.2 }
}
static RU: &[Ru] = &[
    ru("66", 35.0, 95.0, 15.0, 66.0, 0.6, 8, 45.0, 4.0, 83.0, M4),
    ru("42", 20.0, 70.0, 12.0, 41.5, 0.6, 6, 28.0, 3.0, 57.0, M3),
    ru("85", 55.0, 120.0, 15.0, 85.0, 0.6, 8, 65.0, 5.0, 105.0, M5),
    ru("124", 80.0, 165.0, 22.0, 124.0, 1.0, 10, 97.0, 0.0, 148.0, M5),
    ru("124X", 80.0, 165.0, 22.0, 124.0, 1.0, 10, 97.0, 5.0, 148.0, M5),
    ru("148", 90.0, 210.0, 25.0, 147.5, 1.5, 12, 112.0, 0.0, 187.0, M8),
    ru("148X", 90.0, 210.0, 25.0, 147.5, 1.5, 12, 112.0, 8.0, 187.0, M8),
    ru("178", 115.0, 240.0, 28.0, 178.0, 1.5, 12, 139.0, 0.0, 217.0, M8),
    ru("178X", 115.0, 240.0, 28.0, 178.0, 1.5, 12, 139.0, 8.0, 217.0, M8),
    ru("228", 160.0, 295.0, 35.0, 227.5, 2.0, 12, 184.0, 0.0, 270.0, M10),
    ru("228X", 160.0, 295.0, 35.0, 227.5, 2.0, 12, 184.0, 10.0, 270.0, M10),
    ru("297", 210.0, 380.0, 40.0, 297.3, 2.5, 16, 240.0, 0.0, 350.0, M12),
    ru("297X", 210.0, 380.0, 40.0, 297.3, 2.5, 16, 240.0, 12.0, 350.0, M12),
];

const SMALL: f64 = 0.25;
fn bearing() -> Draw { Draw::mixed("Bearing steel, with rollers and seals", 7.2, RING_STEEL) }
/// Half the width the seals fill between the rings.
fn gap(wide: f64) -> f64 { (wide * 0.11).clamp(0.9, 3.5) }
fn seals(d: &mut Draw, wide: f64, circle: f64, gap: f64) {
    let (r0, r1) = (circle / 2.0 - gap - 0.4, circle / 2.0 + gap + 0.4);
    d.turn("seal", "Seals", Op::Add, Axis::Z, [0.0; 3], &[[r0, 0.5], [r1, 0.5], [r1, wide - 0.5], [r0, wide - 0.5]]);
    d.paint("seal", RUBBER);
}
/// The picture from above: the edges of the rings, and the holes.
fn rings_seen(bore: f64, od: f64, circle: f64, gap: f64, holes: &[Loop]) -> Vec<Vec<P>> {
    let rings = [od / 2.0, circle / 2.0 + gap, circle / 2.0 - gap, bore / 2.0].map(|r| super::draw::circle([0.0; 2], r));
    rings.iter().chain(holes).map(Loop::points).collect()
}

fn crossroller_part(args: &[&str]) -> Option<Part> {
    let [series, size] = args else { return None };
    match *series {
        "rb" => {
            let &(_, bore, od, wide, circle, c, groove) = RB.iter().find(|r| r.0 == *size)?;
            let (mut d, seal) = (bearing(), gap(wide));
            let ring = |r0: f64, r1: f64, a: f64, b: f64| [[r0 + a, 0.0], [r1 - b, 0.0], [r1, b], [r1, wide - b], [r1 - b, wide], [r0 + a, wide], [r0, wide - a], [r0, a]];
            d.turn("inner", "Inner ring", Op::New, Axis::Z, [0.0; 3], &ring(bore / 2.0, circle / 2.0 - seal, c, SMALL));
            seals(&mut d, wide, circle, seal);
            d.turn("outer", "Outer ring", Op::Add, Axis::Z, [0.0; 3], &ring(circle / 2.0 + seal, od / 2.0, SMALL, c));
            d.picture(rings_seen(bore, od, circle, seal, &[]));
            let (m, g) = (wide / 2.0, groove / 2.0);
            d.turn("groove", "Oil groove", Op::Cut, Axis::Z, [0.0; 3], &[[od / 2.0 - g * 0.6, m - g * 0.5], [od / 2.0, m - g], [od / 2.0 + 1.0, m - g], [od / 2.0 + 1.0, m + g], [od / 2.0, m + g], [od / 2.0 - g * 0.6, m + g * 0.5]]);
            Some(Part {
                title: format!("RB{size} crossed roller bearing"),
                description: format!("Crossed roller bearing RB{size}, for a housing (the outer ring is split, the inner ring turns): {} mm bore, {} mm outside diameter, {} mm wide, rollers on a {} mm circle, {} mm chamfer", num(bore), num(od), num(wide), num(circle), num(c)),
                note: "Drawn by Junction from the RB series' standard dimensions, with seals (UU). The two rings turn on one another in use; here they are one body. Bore and width are those the designation gives; outside diameter and chamfer are the series' usual ones, so check them against the maker's table before you bore a housing. The seals and the oil groove's depth are typical, and the rollers and oil holes are not modelled.".into(),
                draw: d,
            })
        }
        "ru" => {
            let r = RU.iter().find(|r| r.size == *size)?;
            let (inner, outer) = (around(r.n, r.inner, 0.0), around(r.n, r.outer, 180.0 / r.n as f64));
            let (into, step) = if r.tap > 0.0 { (r.tap, None) } else { (r.hole, Some([r.step.0, r.step.1])) };
            let (mut d, seal, r0, r1, c, w) = (bearing(), gap(r.wide), r.d / 2.0, r.od / 2.0, r.c, r.wide);
            pierced(&mut d, "inner", "Inner ring", Op::New, [r0 - 0.3, r.rollers / 2.0 - seal], [0.0, w], &inner, into, step);
            d.turn("bore", "Bore", Op::Cut, Axis::Z, [0.0; 3], &[[r0 - 2.0, -1.0], [r0 + c + 1.0, -1.0], [r0, c], [r0, w - c], [r0 + c + 1.0, w + 1.0], [r0 - 2.0, w + 1.0]]);
            seals(&mut d, w, r.rollers, seal);
            pierced(&mut d, "outer", "Outer ring", Op::Add, [r.rollers / 2.0 + seal, r1], [0.0, w], &outer, r.hole, Some([r.step.0, r.step.1]));
            d.turn("edges", "Outer ring's edges", Op::Cut, Axis::Z, [0.0; 3], &[[r1 + 2.0, -1.0], [r1 - c - 1.0, -1.0], [r1, c], [r1, w - c], [r1 - c - 1.0, w + 1.0], [r1 + 2.0, w + 1.0]]);
            let seen: Vec<Loop> = inner.iter().map(|p| circle(*p, into / 2.0)).chain(outer.iter().map(|p| circle(*p, r.hole / 2.0))).collect();
            d.picture(rings_seen(r.d, r.od, r.rollers, seal, &seen));
            let inside = if r.tap > 0.0 { format!("{} × M{} threads", r.n, num(r.tap)) } else { format!("{} holes for {}", r.n, r.screw) };
            Some(Part {
                title: format!("RU{size} crossed roller bearing"),
                description: format!("Crossed roller bearing RU{size} with mounting holes, both rings in one piece: {} mm bore, {} mm outside diameter, {} mm wide; {inside} on a {} mm circle in the inner ring, {} holes for {} on a {} mm circle in the outer ring", num(r.d), num(r.od), num(r.wide), num(r.inner), r.n, r.screw, num(r.outer)),
                note: format!("Drawn by Junction from the RU series' standard dimensions, with seals (UU). The two rings turn on one another in use; here they are one body. {} The hole circles and screw sizes are the series' usual ones and have not been held against a maker's drawing, so check them before you drill. The seals are typical, and the rollers and the grease hole are not modelled.", if r.tap > 0.0 { "Threads are drawn at their nominal diameter." } else { "The steps for the screw heads are drawn on the upper face of both rings: check which side they are on in the bearing you buy." }),
                draw: d,
            })
        }
        _ => None,
    }
}

// ------------------------------------------------------------------ finding them

/// What a turntable of any kind is called.
const TURNTABLE: &[&str] = &["lazy susan", "lazysusan", "lazy suzan", "turntable", "turn table", "swivel plate", "swivel bearing", "rotating plate", "rotating bearing", "rotary plate"];
/// Things that share a word with one and are something else.
const OTHER: &[&str] = &["caster", "castor", "wheel", "screw", "bolt", "motor", "pillow block"];

/// The sizes typed, in millimetres, those in inches first; a plain number up to `inches` is inches too.  A load ("500 lb"), a count, a
/// thickness ("5/16 inch") and "360 degrees" are no sizes.
fn asked(q: &Query, inches: f64) -> Vec<f64> {
    let mut out: Vec<f64> = q.inches().iter().filter(|v| **v >= 1.0).map(|v| v * 25.4).collect();
    for (i, w) in q.words.iter().enumerate() {
        let Some(v) = w.parse::<f64>().ok().filter(|v| v.is_finite() && *v > 1.0 && *v != 360.0) else { continue };
        if q.words.get(i + 1).is_some_and(|n| ["lb", "lbs", "pound", "pounds", "kg", "kn", "pack", "pcs", "pieces", "degree", "degrees", "deg", "holes"].contains(&n.as_str())) { continue; }
        out.push(if v <= inches { v * 25.4 } else { v });
    }
    out
}
/// Parts by a size of theirs: those of the size typed (EXACT within half a millimetre, SIZED within three in a hundred), else all of them,
/// the nearest first; as they stand when no size was typed.
fn by_size(typed: Option<f64>, sizes: &[(&'static str, f64)]) -> Vec<Found> {
    let Some(t) = typed else { return sizes.iter().map(|s| found(NAMED, &[s.0])).collect() };
    let mut near: Vec<_> = sizes.iter().map(|s| ((s.1 - t).abs(), s)).collect();
    near.sort_by(|a, b| a.0.total_cmp(&b.0));
    match near[0].0 {
        d if d <= 0.5 => vec![found(EXACT, &[near[0].1.0])],
        d if d <= t * 0.03 => vec![found(SIZED, &[near[0].1.0])],
        _ => near.iter().take(2).map(|n| found(NAMED, &[n.1.0])).collect(),
    }
}

const ALUMINIUM: &[&str] = &["aluminium", "aluminum", "alu", "alloy"];
const STEEL: &[&str] = &["steel", "galvanised", "galvanized", "zinc"];

fn find_square(q: &Query) -> Vec<Found> {
    if !q.any(TURNTABLE) || q.any(OTHER) || q.any(ALUMINIUM) || q.any(&["round", "ring", "circular"]) { return Vec::new(); }
    by_size(asked(q, 12.0).first().copied(), &SQUARE.iter().map(|s| (s.id, s.side * 25.4)).collect::<Vec<_>>())
}
fn find_ring(q: &Query) -> Vec<Found> {
    if !q.any(TURNTABLE) || q.any(OTHER) || q.any(STEEL) || q.has("square") { return Vec::new(); }
    let mut out = by_size(asked(q, 40.0).first().copied(), &RING.iter().map(|r| (r.0, r.0.parse().unwrap())).collect::<Vec<_>>());
    out.truncate(6);
    out
}

/// A size by one measure of it, then by another: a slewing ring or bearing is asked for by its bore, else by its outside diameter.
fn by_bore(typed: &[f64], sizes: &[(&'static str, f64, f64)]) -> Vec<Found> {
    let Some(t) = typed.first().copied() else { return sizes.iter().map(|s| found(NAMED, &[s.0])).collect() };
    for (score, outside) in [(EXACT, false), (SIZED, true)] {
        let hits: Vec<_> = sizes.iter().filter(|s| ((if outside { s.2 } else { s.1 }) - t).abs() <= 0.5).collect();
        // "50x80": the second number is the outside diameter
        let both: Vec<_> = hits.iter().filter(|s| typed.len() > 1 && !outside && (s.2 - typed[1]).abs() <= 0.5).collect();
        if !both.is_empty() { return both.iter().map(|s| found(score, &[s.0])).collect(); }
        if !hits.is_empty() { return hits.iter().map(|s| found(if typed.len() > 1 { SIZED } else { score }, &[s.0])).collect(); }
    }
    Vec::new()
}
fn find_slewing(q: &Query) -> Vec<Found> {
    if let Some(s) = SLEW.iter().find(|s| ["prt 01", "prt01", "prt"].iter().any(|p| q.has(&format!("{p} {}", s.size)))) { return vec![found(EXACT, &[s.size])]; }
    let named = q.any(&["slewing ring", "slewing bearing", "slew ring", "slew bearing", "slewring", "slewing", "rotary table bearing", "prt 01", "prt01"]) || (q.has("igus") && q.any(TURNTABLE));
    if !named || q.any(&["drive", "worm", "gear", "crane"]) || q.any(ROLLER) { return Vec::new(); }
    by_bore(&asked(q, 0.0), &SLEW.iter().map(|s| (s.size, s.size.parse().unwrap(), s.od)).collect::<Vec<_>>())
}
const ROLLER: &[&str] = &["crossed roller", "cross roller", "crossroller"];
fn find_crossroller(q: &Query) -> Vec<Found> {
    // "RB5013", "RB 5013 UUCC0", "RU66UUCC0-P5"
    let named = |prefix: &str| q.after(prefix).map(|n| { let digits = n.chars().take_while(char::is_ascii_digit).count(); (n[..digits].to_string(), n[digits..].starts_with('x')) });
    if let Some(r) = named("rb").and_then(|(n, _)| RB.iter().find(|r| r.0 == n)) { return vec![found(EXACT, &["rb", r.0])]; }
    if let Some((n, x)) = named("ru") {
        // the X of "RU124X" is taken for a times sign when a word follows it, and then stands alone
        let x = x || [format!(" ru{n} x "), format!(" ru {n} x ")].iter().any(|t| q.text().contains(t.as_str()));
        let of = |size: String| RU.iter().find(|r| r.size == size);
        if let Some(r) = (if x { of(format!("{n}X")) } else { None }).or_else(|| of(n)) { return vec![found(EXACT, &["ru", r.size])]; }
    }
    if !q.any(ROLLER) && !q.has("rotary table bearing") { return Vec::new(); }
    let holes = q.any(&["mounting hole", "hole", "holes", "flange", "flanged", "ru"]);
    let list = |series: &'static str, sizes: Vec<(&'static str, f64, f64)>, most: usize| by_bore(&asked(q, 0.0), &sizes).into_iter().take(most).map(move |f| Found { args: vec![series.to_string(), f.args[0].clone()], score: f.score }).collect::<Vec<_>>();
    let rb = if holes { Vec::new() } else { list("rb", RB.iter().map(|r| (r.0, r.1, r.2)).collect(), 6) };
    let ru = if q.has("rb") { Vec::new() } else { list("ru", RU.iter().map(|r| (r.size, r.d, r.od)).collect(), 6) };
    rb.into_iter().chain(ru).collect()
}

pub static FAMILIES: &[Family] = &[
    Family {
        key: "lazysusan", name: "Lazy Susan bearing, square", group: "Bearings", kind: "Turntables", standard: "",
        words: "lazy susan bearing turntable square swivel plate rotating rotary hardware pressed galvanised galvanized steel swivel base ball bearing",
        options: |_| vec![Opt { label: "Size", values: SQUARE.iter().map(|s| (s.id.to_string(), format!("{} in ({} mm)", num(s.side), num((s.side * 25.4).round())))).collect(), free: None }],
        find: find_square,
        part: square_part, samples: &[&["2in"], &["4in"], &["6in"], &["12in"]],
    },
    Family {
        key: "lazysusanring", name: "Lazy Susan bearing, round aluminium", group: "Bearings", kind: "Turntables", standard: "",
        words: "lazy susan bearing turntable round ring circular aluminium aluminum alloy swivel plate rotating rotary hardware dining table tv base ball bearing",
        options: |_| vec![Opt::nums("Outside diameter", &RING.iter().map(|r| r.0.parse().unwrap()).collect::<Vec<_>>(), "mm")],
        find: find_ring,
        part: ring_part, samples: &[&["120"], &["300"], &["1000"]],
    },
    Family {
        key: "slewing", name: "Slewing ring, igus PRT-01", group: "Bearings", kind: "Turntables", standard: "",
        words: "slewing ring slew bearing turntable igus iglidur prt prt-01 plain polymer sliding rotary table swivel lubrication free aluminium",
        options: |_| vec![Opt { label: "Bore", values: SLEW.iter().map(|s| (s.size.to_string(), format!("{} mm (PRT-01-{0})", s.size))).collect(), free: None }],
        find: find_slewing,
        part: slewing_part, samples: &[&["20"], &["100"], &["300"]],
    },
    Family {
        key: "crossroller", name: "Crossed roller bearings (RB, RU)", group: "Bearings", kind: "Turntables", standard: "",
        words: "crossed roller cross roller bearing rb ru rotary table robot joint slewing turntable precision mounting holes",
        options: |so_far| {
            let series = Opt { label: "Series", values: vec![("rb".into(), "RB, clamped in a housing".into()), ("ru".into(), "RU, with mounting holes".into())], free: None };
            let size = |size: &str, d: f64, od: f64, wide: f64| (size.to_string(), format!("{size} ({} × {} × {} mm)", num(d), num(od), num(wide)));
            let sizes = match so_far.first() { Some(&"ru") => RU.iter().map(|r| size(r.size, r.d, r.od, r.wide)).collect(), _ => RB.iter().map(|r| size(r.0, r.1, r.2, r.3)).collect() };
            vec![series, Opt { label: "Size", values: sizes, free: None }]
        },
        find: find_crossroller,
        part: crossroller_part, samples: &[&["rb", "2008"], &["rb", "20025"], &["ru", "42"], &["ru", "124"], &["ru", "228X"]],
    },
];

#[cfg(test)]
mod tests {
    use super::super::search;
    fn ids(q: &str) -> Vec<String> { search(q, 12).into_iter().map(|(_, i)| i.id).collect() }

    #[test]
    fn turntables_are_found() {
        assert_eq!(ids("lazy susan")[0], "lazysusan:4in");
        assert_eq!(ids("lazy susan bearing")[0], "lazysusan:4in");
        assert_eq!(ids("Lazy Susan bearing, 4 in square")[0], "lazysusan:4in");
        assert_eq!(ids("6 inch lazy susan")[0], "lazysusan:6in");
        assert_eq!(ids("lazy susan 12\"")[0], "lazysusan:12in");
        assert_eq!(ids("3\" x 3\" lazy susan turntable 200 lb")[0], "lazysusan:3in");
        assert_eq!(ids("lazy susan bearing 100mm")[0], "lazysusan:4in");
        assert_eq!(ids("150 x 150 swivel plate")[0], "lazysusan:6in");
        assert_eq!(ids("lazy susan 500 lb").len(), ids("lazy susan").len());
        assert_eq!(ids("turntable bearing")[0], "lazysusan:4in");
        assert_eq!(ids("rotating turntable hardware")[0], "lazysusan:4in");
        assert_eq!(ids("swivel plate bearing")[0], "lazysusan:4in");
        assert_eq!(ids("aluminium lazy susan 300mm")[0], "lazysusanring:300");
        assert_eq!(ids("round aluminum lazy susan turntable bearing 12 inch")[0], "lazysusanring:300");
        assert_eq!(ids("lazy susan bearing 400 mm")[0], "lazysusanring:400");
        assert_eq!(ids("16\" lazy susan")[0], "lazysusanring:400");
        assert_eq!(ids("lazy susan 12\"")[1], "lazysusanring:300");
        assert_eq!(ids("Lazy Susan bearing, 120 mm round aluminium")[0], "lazysusanring:120");
        assert!(ids("lazy susan").contains(&"lazysusanring:300".to_string()));
        assert_eq!(ids("360 degree swivel plate"), ids("swivel plate"));
        assert_eq!(ids("lazy susan 5/16\" thick 6\" square 500 lbs")[0], "lazysusan:6in");
        assert_eq!(ids("PRT-01-60")[0], "slewing:60");
        assert_eq!(ids("igus prt 01 100 slewing ring")[0], "slewing:100");
        assert_eq!(ids("slewing ring 30mm bore")[0], "slewing:30");
        assert_eq!(ids("slewing bearing 250 mm")[0], "slewing:150");
        assert_eq!(ids("RB5013")[0], "crossroller:rb:5013");
        assert_eq!(ids("RB5013UUCC0 crossed roller bearing")[0], "crossroller:rb:5013");
        assert_eq!(ids("ru 66")[0], "crossroller:ru:66");
        assert_eq!(ids("RU124X")[0], "crossroller:ru:124X");
        assert_eq!(ids("RU148X crossed roller bearing")[0], "crossroller:ru:148X");
        assert_eq!(ids("RU178XUUCC0 bearing")[0], "crossroller:ru:178X");
        assert_eq!(ids("RU124UUCC0-P5")[0], "crossroller:ru:124");
        assert_eq!(ids("cross roller bearing 50x80x13"), ["crossroller:rb:5013"]);
        assert_eq!(ids("crossed roller bearing with mounting holes 35mm bore"), ["crossroller:ru:66"]);
        assert!(ids("cross roller bearing").len() >= 8);
        assert!(ids("rotary table bearing 100 mm bore").contains(&"slewing:100".to_string()));
        assert!(ids("swivel plate caster 2 inch").iter().all(|i| !i.starts_with("lazysusan")));
        assert!(ids("ball bearing 6 inch").iter().all(|i| !i.starts_with("lazysusan")));
    }
}
