//! Turntables: two plates or rings that turn on one another, one screwed to what is below and one to what is above.
//!
//!   lazysusan      Lazy Susan bearings of pressed galvanised steel: two square plates, 2 to 12 inch
//!
//! A part of the catalogue is one body, so the halves are drawn joined where the balls run.  The lower one's
//! underside is Z = 0, the upper one's top face is the overall height, and every mounting hole can be reached
//! from outside: the square plates are set at 45° to each other, as they are turned to put the screws in.
//!
//! Square plates: hole spacing, opening and height of the 3 and 4 inch https://cherrytreetoys.com (lazy-susan-3-square-turntable,
//! lazy-susan-turntable-4-square), openings and loads https://bearwood.com/HARDWARE-LAZYSUSAN.HTML, height and mass
//! https://simplybearings.co.uk (LAZY/4), 22 gauge sheet https://www.triangleoshkosh.com.  A 1/4 inch ball between two
//! 22 gauge sheets makes the 5/16 inch height.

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

fn find_square(q: &Query) -> Vec<Found> {
    if !q.any(TURNTABLE) || q.any(OTHER) || q.any(&["round", "ring", "aluminium", "aluminum"]) { return Vec::new(); }
    by_size(asked(q, 12.0).first().copied(), &SQUARE.iter().map(|s| (s.id, s.side * 25.4)).collect::<Vec<_>>())
}

pub static FAMILIES: &[Family] = &[
    Family {
        key: "lazysusan", name: "Lazy Susan bearing, square", group: "Bearings", kind: "Turntables", standard: "",
        words: "lazy susan bearing turntable square swivel plate rotating rotary hardware pressed galvanised galvanized steel swivel base ball bearing",
        options: |_| vec![Opt { label: "Size", values: SQUARE.iter().map(|s| (s.id.to_string(), format!("{} in ({} mm)", num(s.side), num((s.side * 25.4).round())))).collect(), free: None }],
        find: find_square,
        part: square_part, samples: &[&["2in"], &["4in"], &["6in"], &["12in"]],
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
        assert!(ids("swivel plate caster 2 inch").iter().all(|i| !i.starts_with("lazysusan")));
        assert!(ids("ball bearing 6 inch").iter().all(|i| !i.starts_with("lazysusan")));
    }
}
