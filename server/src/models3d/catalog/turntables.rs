//! Turntables: two plates or rings that turn on one another, one screwed to what is below and one to what is above.
//!
//!   lazysusan      Lazy Susan bearings of pressed galvanised steel: two square plates, 2 to 12 inch
//!   lazysusanring  Lazy Susan bearings of aluminium: two rings one inside the other, 120 to 1000 mm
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

use serde_json::{json, Map};

use super::draw::*;
use super::threads::inch_text;
use super::{found, num, Family, Found, Opt, Part, Query, EXACT, NAMED, SIZED};

const GALVANISED: &str = "#c2c8cc";
const BALLS: &str = "#7f868d";
/// g/cm³ over the drawn solid, balls and hollows together: the 4 inch one weighs its 0.149 kg
const PRESSED: f64 = 6.5;

/// To a tenth, for a description.
fn mm(v: f64) -> String { num((v * 10.0).round() / 10.0) }
/// 3.1875 → "3-3/16 in (81 mm)"
fn both(inches: f64) -> String { format!("{} in ({} mm)", inch_text(inches), mm(inches * 25.4)) }

/// `n` places on a circle about the axis, the first `from` degrees round.
fn around(n: usize, diameter: f64, from: f64) -> Vec<P> { (0..n).map(|i| polar([0.0; 2], diameter / 2.0, from + 360.0 * i as f64 / n as f64)).collect() }

/// How a hole begins: straight, with a cone of this diameter for a flat head, or with a step of this diameter and depth for a socket head.
#[derive(Clone, Copy)]
enum Mouth { Plain, Sunk(f64), Bored(f64, f64) }
/// Holes right through the ring they stand on, drilled from above or from below: the kernel's own hole feature, one for all of them.
fn drill(d: &mut Draw, id: &str, name: &str, at: &[P], diameter: f64, mouth: Mouth, from_below: bool) {
    let mut places = Map::new();
    for (i, p) in at.iter().enumerate() {
        places.insert(format!("p{i}"), json!({ "type": "point", "x": round(p[0]), "y": round(p[1]) }));
        places.insert(format!("c{i}"), json!({ "type": "circle", "center": format!("p{i}"), "r": round(diameter / 2.0) }));
    }
    let sketch = format!("{id}-sketch");
    d.feature(&sketch, "sketch", &format!("{name}: places"), json!({ "plane": { "kind": "plane", "plane": "top" }, "sketch": { "version": 1, "entities": places, "constraints": {} } }));
    let (kind, sink, (bore, deep)) = match mouth { Mouth::Plain => ("simple", diameter * 2.0, (diameter * 2.0, 1.0)), Mouth::Sunk(w) => ("csink", w, (w, 1.0)), Mouth::Bored(w, t) => ("cbore", w, (w, t)) };
    d.feature(id, "hole", name, json!({
        "points": { "sketch": sketch, "regions": null }, "locations": [], "direction": null, "startFrom": "part", "holeType": kind, "series": "custom", "standard": "custom", "fit": "normal",
        "diameter": diameter, "cboreDiameter": bore, "cboreDepth": deep, "csinkDiameter": sink, "csinkAngle": 90, "endType": "through", "depth": 10, "endFace": null, "tipAngle": 118, "flip": from_below, "targets": [],
    }));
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
    let (hole, sink, screw) = if od < 130.0 { (3.8, 7.2, "3.5 mm") } else if od < 380.0 { (4.5, 8.8, "M4") } else { (5.5, 10.4, "M5") };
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
    drill(&mut d, "outer-holes", "Mounting holes, outer ring", &low, hole, Mouth::Sunk(sink), false);
    drill(&mut d, "inner-holes", "Mounting holes, inner ring", &high, hole, Mouth::Sunk(sink), true);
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

// ------------------------------------------------------------------ finding them

/// What a turntable of any kind is called.
const TURNTABLE: &[&str] = &["lazy susan", "lazysusan", "lazy suzan", "turntable", "turn table", "swivel plate", "swivel bearing", "rotating plate", "rotating bearing", "rotary plate"];
/// Things that share a word with one and are something else.
const OTHER: &[&str] = &["caster", "castor", "wheel", "screw", "bolt", "motor", "pillow block"];

/// The sizes typed, in millimetres, the inches among them converted; a load ("500 lb") is not one, and a number up to `inches` is inches.
fn asked(q: &Query, inches: f64) -> Vec<f64> {
    let mut out: Vec<f64> = q.inches().iter().map(|v| v * 25.4).collect();
    for (i, w) in q.words.iter().enumerate() {
        let Some(v) = w.parse::<f64>().ok().filter(|v| v.is_finite() && *v > 0.0) else { continue };
        if q.words.get(i + 1).is_some_and(|n| ["lb", "lbs", "pound", "pounds", "kg", "pack", "pcs"].contains(&n.as_str())) { continue; }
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
        assert!(ids("swivel plate caster 2 inch").iter().all(|i| !i.starts_with("lazysusan")));
        assert!(ids("ball bearing 6 inch").iter().all(|i| !i.starts_with("lazysusan")));
    }
}
