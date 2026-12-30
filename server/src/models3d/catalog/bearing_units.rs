//! Mounted ball bearings: a bearing in a housing that is bolted down.
//!
//!   ucp    UCP201–UCP208, the pillow block (JIS B 1559 dimensions, as FYH, Asahi, NSK and NTN make them)
//!   ucfl   UCFL204–UCFL208, the two-bolt oval flange
//!   ucf    UCF204–UCF208, the four-bolt square flange
//!   kp     KP08, KP000, KP001: the small zinc pillow blocks of 3D printers
//!   kfl    KFL08, KFL000, KFL001: their two-bolt flanges
//!
//! The shaft of a pillow block runs along Y, its base stands on Z = 0 and the bore's axis is at the unit's
//! centre height; a flange unit is bolted against Z = 0 and its shaft runs along Z.
//!
//! Dimensions: UCP https://shop.hpceurope.com/pdf/gbPDFauto/UCP.pdf, UCFL …/UCFL.pdf, UCF
//! https://www.ignera.lt/image/catalog/product/UCF-timken-bearings.pdf, insert widths NSK UC2; KP08 and KFL08
//! https://www.kugellager-express.de.  The casting's own outline (the boss, the web) differs from maker to maker.

use super::draw::*;
use super::{found, num, Family, Found, Opt, Part, Query, EXACT, NAMED, SIZED};

const HOUSING: &str = "#4d6b57";
const STEEL: &str = "#b9bec4";
const NOTE: &str = "Drawn by Junction from the standard's dimensions. The bore, centre height and bolt holes are the standard's; the casting's outline differs a little from maker to maker, and the balls are not modelled.";

/// designation, bore, centre height, base length, bolt spacing, base width, hole, overall height, insert width, insert outside diameter
type Ucp = (&'static str, f64, f64, f64, f64, f64, f64, f64, f64, f64);
static UCP: &[Ucp] = &[
    ("201", 12.0, 30.2, 127.0, 95.0, 38.0, 13.0, 60.0, 31.0, 47.0),
    ("202", 15.0, 30.2, 127.0, 95.0, 38.0, 13.0, 60.0, 31.0, 47.0),
    ("203", 17.0, 30.2, 127.0, 95.0, 38.0, 13.0, 60.0, 31.0, 47.0),
    ("204", 20.0, 33.3, 127.0, 95.0, 38.0, 13.0, 65.0, 31.0, 47.0),
    ("205", 25.0, 36.5, 140.0, 105.0, 38.0, 13.0, 71.0, 34.1, 52.0),
    ("206", 30.0, 42.9, 165.0, 121.0, 48.0, 17.0, 84.0, 38.1, 62.0),
    ("207", 35.0, 47.6, 167.0, 127.0, 48.0, 17.0, 93.0, 42.9, 72.0),
    ("208", 40.0, 49.2, 184.0, 137.0, 54.0, 17.0, 100.0, 49.2, 80.0),
];

/// From the middle of the race to the inner ring's short end, by the insert's width (UC204 … UC208): the ring sticks out further on its set screws' side.
fn short_side(width: f64) -> f64 { match width { w if w < 32.0 => 12.7, w if w < 35.0 => 14.3, w if w < 39.0 => 15.9, w if w < 44.0 => 17.5, _ => 19.0 } }

/// The insert bearing: an inner ring with its two set-screw collars, along `axis` through `at`, `width` long, centred.
fn insert(d: &mut Draw, axis: Axis, at: [f64; 3], mid: f64, bore: f64, width: f64, outside: f64) {
    let (ri, ring) = (bore / 2.0, bore / 2.0 + (outside - bore) / 2.0 * 0.32);
    let (w, face) = (width / 2.0, width * 0.26);
    let c = 0.6f64.min((ring - ri) * 0.2);
    d.turn("insert", "Inner ring", Op::Add, axis, at, &[[ri + 0.01, mid - w], [ring - c, mid - w], [ring, mid - w + c], [ring, mid + w - c], [ring - c, mid + w], [ri + 0.01, mid + w]]);
    d.turn("seal", "Seal", Op::Add, axis, at, &[[ring - 0.5, mid - face], [outside / 2.0 - 1.0, mid - face], [outside / 2.0 - 1.0, mid + face], [ring - 0.5, mid + face]]);
    d.paint("insert", STEEL);
    d.paint("seal", "#8c9198");
}

fn ucp_part(args: &[&str]) -> Option<Part> {
    let [size] = args else { return None };
    let &(name, bore, h, l, j, a, n, top, b, od) = UCP.iter().find(|u| u.0 == *size)?;
    let mut d = Draw::new("steel");
    d.colour(HOUSING);
    // the foot, then the body: tangent from the foot's top to the boss round the insert
    let foot = (h * 0.42).min(n + 3.0);
    let boss = top - h;
    d.prism("body", "Foot", Op::New, Axis::Z, 0.0, foot, &[rounded(-l / 2.0, -a / 2.0, l / 2.0, a / 2.0, a * 0.3)]);
    let half = b * 0.32;
    d.prism("boss", "Housing", Op::Add, Axis::Y, -half, half, &[housing(boss, h, (j / 2.0 - n).min(boss * 1.25), foot * 0.5)]);
    insert(&mut d, Axis::Y, [0.0, 0.0, h], b / 2.0 - short_side(b), bore, b, od);
    d.prism("bore", "Bore", Op::Cut, Axis::Y, -b, b, &[circle([0.0, h], bore / 2.0)]);
    let slot_half = n * 0.25;
    d.prism("bolts", "Bolt slots", Op::Cut, Axis::Z, 0.0, foot, &[-1.0, 1.0].map(|s| slot([s * j / 2.0 - slot_half, 0.0], [s * j / 2.0 + slot_half, 0.0], n / 2.0)));
    d.picture(vec![rect(-l / 2.0, 0.0, l / 2.0, foot).points(), housing(boss, h, (j / 2.0 - n).min(boss * 1.25), foot).points(), circle([0.0, h], bore / 2.0).points()]);
    Some(Part {
        title: format!("UCP{name} pillow block bearing"),
        description: format!("Pillow block (plummer block) bearing unit UCP{name}: {} mm bore, {} mm centre height, bolt holes {} mm apart for {}, base {} × {} mm", num(bore), num(h), num(j), if n > 14.0 { "M14" } else { "M10" }, num(l), num(a)),
        note: NOTE.into(),
        draw: d,
    })
}

/// The housing seen along the shaft: a round boss of radius `r` at height `h` that widens to `foot` each side at the height `z`.
fn housing(r: f64, h: f64, foot: f64, z: f64) -> Loop {
    // where the side from the foot touches the boss
    let (dx, dz) = (foot, z - h);
    let d = dx.hypot(dz);
    let a = dz.atan2(dx) + (r / d).clamp(-1.0, 1.0).acos();
    let t = [r * a.cos(), h + r * a.sin()];
    pen([-foot, z]).line([foot, z]).line(t).arc([0.0, h], [-t[0], t[1]], true).close()
}

/// designation, bore, overall length, bolt spacing, hole, flange plate thickness, housing depth, insert width, height across, insert outside diameter, depth over the inner ring
type Ucfl = (&'static str, f64, f64, f64, f64, f64, f64, f64, f64, f64, f64);
static UCFL: &[Ucfl] = &[
    ("204", 20.0, 113.0, 90.0, 12.0, 11.0, 25.5, 31.0, 64.0, 47.0, 33.3),
    ("205", 25.0, 130.0, 99.0, 16.0, 13.0, 27.0, 34.1, 70.0, 52.0, 35.8),
    ("206", 30.0, 148.0, 117.0, 16.0, 13.0, 31.0, 38.1, 80.0, 62.0, 40.2),
    ("207", 35.0, 161.0, 130.0, 16.0, 15.0, 34.0, 42.9, 90.0, 72.0, 44.4),
    ("208", 40.0, 175.0, 144.0, 16.0, 14.0, 36.0, 49.2, 98.0, 80.0, 51.2),
];
fn ucfl_part(args: &[&str]) -> Option<Part> {
    let [size] = args else { return None };
    let &(name, bore, l, j, n, t, a, b, across, od, a0) = UCFL.iter().find(|u| u.0 == *size)?;
    let mut d = Draw::new("steel");
    d.colour(HOUSING);
    let end = (l - j) / 2.0;
    let plate = hull(&[([-j / 2.0, 0.0], end), ([0.0, 0.0], across / 2.0), ([j / 2.0, 0.0], end), ([0.0, 0.0], across / 2.0)]);
    d.prism("body", "Flange", Op::New, Axis::Z, 0.0, t, &[plate]);
    let boss = od / 2.0 + 6.0;
    d.turn("boss", "Housing", Op::Add, Axis::Z, [0.0; 3], &[[0.0, t - 1.0], [boss, t - 1.0], [boss - (a - t) * 0.12, a], [0.0, a]]);
    insert(&mut d, Axis::Z, [0.0; 3], a0 - b / 2.0, bore, b, od);
    bore_and_bolts(&mut d, bore, a0 + b, t, &[[-j / 2.0, 0.0], [j / 2.0, 0.0]], n);
    Some(Part {
        title: format!("UCFL{name} two-bolt flange bearing"),
        description: format!("Oval two-bolt flange bearing unit UCFL{name}: {} mm bore, bolt holes {} mm apart for {}, {} mm long, {} mm deep", num(bore), num(j), if n > 13.0 { "M14" } else { "M10" }, num(l), num(a0)),
        note: NOTE.into(),
        draw: d,
    })
}

/// Flange units: the bore right through and the bolt holes through the plate.
fn bore_and_bolts(d: &mut Draw, bore: f64, reach: f64, plate: f64, holes: &[P], n: f64) {
    d.prism("bore", "Bore", Op::Cut, Axis::Z, -reach, reach, &[circle([0.0, 0.0], bore / 2.0)]);
    d.prism("bolts", "Bolt holes", Op::Cut, Axis::Z, 0.0, plate, &holes.iter().map(|h| circle(*h, n / 2.0)).collect::<Vec<_>>());
}

/// designation, bore, flange side, bolt spacing, hole, flange plate thickness, overall depth (insert included), insert width, insert outside diameter, bolt
type Ucf = (&'static str, f64, f64, f64, f64, f64, f64, f64, f64, &'static str);
static UCF: &[Ucf] = &[
    ("204", 20.0, 86.0, 64.0, 12.0, 11.0, 33.3, 31.0, 47.0, "M10"),
    ("205", 25.0, 95.0, 70.0, 12.0, 12.0, 35.8, 34.1, 52.0, "M10"),
    ("206", 30.0, 108.0, 83.0, 12.0, 13.0, 40.2, 38.1, 62.0, "M10"),
    ("207", 35.0, 117.0, 92.0, 14.0, 15.0, 44.4, 42.9, 72.0, "M12"),
    ("208", 40.0, 130.0, 102.0, 16.0, 16.0, 51.2, 49.2, 80.0, "M14"),
];
fn ucf_part(args: &[&str]) -> Option<Part> {
    let [size] = args else { return None };
    let &(name, bore, l, j, n, t, a0, b, od, bolt) = UCF.iter().find(|u| u.0 == *size)?;
    let mut d = Draw::new("steel");
    d.colour(HOUSING);
    let h = l / 2.0;
    d.prism("body", "Flange", Op::New, Axis::Z, 0.0, t, &[rounded(-h, -h, h, h, (l - j) / 2.0)]);
    let boss = od / 2.0 + 7.5;
    let a = a0 - b * 0.17;
    d.turn("boss", "Housing", Op::Add, Axis::Z, [0.0; 3], &[[0.0, t - 1.0], [boss, t - 1.0], [boss - (a - t) * 0.12, a], [0.0, a]]);
    insert(&mut d, Axis::Z, [0.0; 3], a0 - b / 2.0, bore, b, od);
    let q = j / 2.0;
    bore_and_bolts(&mut d, bore, a0 + b, t, &[[-q, -q], [q, -q], [q, q], [-q, q]], n);
    Some(Part {
        title: format!("UCF{name} four-bolt flange bearing"),
        description: format!("Square four-bolt flange bearing unit UCF{name}: {} mm bore, bolt holes {1} × {1} mm for {bolt}, flange {2} × {2} mm, {3} mm deep", num(bore), num(j), num(l), num(a0)),
        note: NOTE.into(),
        draw: d,
    })
}

const SMALL_NOTE: &str = "Drawn by Junction from the usual dimensions of these zinc units. The bore, centre height and hole spacing hold across makers; the housing's outline and the hole's own size vary, so check them against the unit you buy.";

/// designation, bore, centre height, base length, hole spacing, base width, hole, overall height, insert width
type Kp = (&'static str, f64, f64, f64, f64, f64, f64, f64, f64);
static KP: &[Kp] = &[("08", 8.0, 15.0, 55.0, 42.0, 13.0, 5.5, 29.0, 12.0), ("000", 10.0, 18.0, 67.0, 53.0, 16.0, 7.0, 35.0, 14.0), ("001", 12.0, 19.0, 71.0, 56.0, 16.0, 7.0, 38.0, 14.5)];
fn kp_part(args: &[&str]) -> Option<Part> {
    let [size] = args else { return None };
    let &(name, bore, h, l, j, a, n, top, b) = KP.iter().find(|u| u.0 == *size)?;
    let mut d = Draw::new("steel");
    d.colour("#a7abb0");
    let (foot, boss) = (h * 0.4, top - h);
    d.prism("body", "Foot", Op::New, Axis::Z, 0.0, foot, &[rounded(-l / 2.0, -a / 2.0, l / 2.0, a / 2.0, a * 0.35)]);
    let half = b * 0.36;
    d.prism("boss", "Housing", Op::Add, Axis::Y, -half, half, &[housing(boss, h, (j / 2.0 - n).min(boss * 1.2), foot * 0.5)]);
    insert(&mut d, Axis::Y, [0.0, 0.0, h], 0.0, bore, b, boss * 1.7);
    d.prism("bore", "Bore", Op::Cut, Axis::Y, -b, b, &[circle([0.0, h], bore / 2.0)]);
    d.prism("bolts", "Screw holes", Op::Cut, Axis::Z, 0.0, foot, &[circle([-j / 2.0, 0.0], n / 2.0), circle([j / 2.0, 0.0], n / 2.0)]);
    d.picture(vec![rect(-l / 2.0, 0.0, l / 2.0, foot).points(), housing(boss, h, (j / 2.0 - n).min(boss * 1.2), foot).points(), circle([0.0, h], bore / 2.0).points()]);
    Some(Part {
        title: format!("KP{name} pillow block bearing"),
        description: format!("Small zinc pillow block bearing KP{name}: {} mm bore, {} mm centre height, holes {} mm apart, base {} × {} mm", num(bore), num(h), num(j), num(l), num(a)),
        note: SMALL_NOTE.into(),
        draw: d,
    })
}

/// designation, bore, overall length, hole spacing, hole, plate thickness, overall depth, height across
type Kfl = (&'static str, f64, f64, f64, f64, f64, f64, f64);
static KFL: &[Kfl] = &[("08", 8.0, 48.0, 37.0, 4.8, 5.0, 13.0, 27.0), ("000", 10.0, 60.0, 45.0, 7.0, 5.5, 15.0, 36.0), ("001", 12.0, 63.0, 48.0, 7.0, 5.5, 15.5, 38.0)];
fn kfl_part(args: &[&str]) -> Option<Part> {
    let [size] = args else { return None };
    let &(name, bore, l, j, n, t, a, across) = KFL.iter().find(|u| u.0 == *size)?;
    let mut d = Draw::new("steel");
    d.colour("#a7abb0");
    let end = (l - j) / 2.0;
    d.prism("body", "Flange", Op::New, Axis::Z, 0.0, t, &[hull(&[([-j / 2.0, 0.0], end), ([0.0, 0.0], across / 2.0), ([j / 2.0, 0.0], end), ([0.0, 0.0], across / 2.0)])]);
    let boss = across / 2.0 * 0.86;
    d.turn("boss", "Housing", Op::Add, Axis::Z, [0.0; 3], &[[0.0, t - 0.5], [boss, t - 0.5], [boss, a * 0.68], [0.0, a * 0.68]]);
    insert(&mut d, Axis::Z, [0.0; 3], a / 2.0 + 0.25, bore, a - 0.5, boss * 1.8);
    bore_and_bolts(&mut d, bore, a * 2.0, t, &[[-j / 2.0, 0.0], [j / 2.0, 0.0]], n);
    Some(Part {
        title: format!("KFL{name} flange bearing"),
        description: format!("Small zinc two-bolt flange bearing KFL{name}: {} mm bore, holes {} mm apart, {} mm long, {} mm deep", num(bore), num(j), num(l), num(a)),
        note: SMALL_NOTE.into(),
        draw: d,
    })
}

// ------------------------------------------------------------------ finding them

/// A unit named by its designation ("ucp205", "ucp 205-16"), by its words and bore, or by its words alone.
fn by(q: &Query, prefix: &str, words: &[&str], not: &[&str], sizes: &[(&'static str, f64)]) -> Vec<Found> {
    if let Some(n) = q.after(prefix) { let n = n.split('-').next().unwrap_or("").to_string(); return sizes.iter().filter(|s| s.0 == n).map(|s| found(EXACT, &[s.0])).collect(); }
    let named = q.has(prefix);
    if !named && (!q.any(words) || q.any(not)) { return Vec::new(); }
    // the shaft it is for: "25mm pillow block", "pillow block 25 mm bore"
    let bore = q.number_with(&[], &["bore", "shaft", "id"]).or_else(|| q.numbers().first().copied());
    match bore { Some(b) => sizes.iter().filter(|s| s.1 == b).map(|s| found(SIZED, &[s.0])).collect(), None => sizes.iter().map(|s| found(NAMED, &[s.0])).collect() }
}
const PILLOW: &[&str] = &["pillow block", "pillow", "pillowblock", "plummer block", "bearing block", "mounted bearing", "bearing unit"];
const FLANGE2: &[&str] = &["flange bearing", "flange block", "flanged bearing unit", "oval flange", "two bolt flange", "2 bolt flange", "mounted bearing", "bearing unit"];
const FLANGE4: &[&str] = &["flange bearing", "flange block", "flanged bearing unit", "square flange", "four bolt flange", "4 bolt flange", "mounted bearing", "bearing unit"];

fn sizes(values: &[&'static str]) -> Vec<Opt> { vec![Opt::of("Size", values)] }

pub static FAMILIES: &[Family] = &[
    Family {
        key: "ucp", name: "Pillow block bearings (UCP)", group: "Bearings", kind: "Mounted bearings", standard: "", words: "ucp pillow block plummer block mounted bearing unit housing shaft",
        options: |_| sizes(&["204", "205", "206", "207", "208", "201", "202", "203"]),
        find: |q| by(q, "ucp", PILLOW, &["kp", "zinc"], &UCP.iter().map(|u| (u.0, u.1)).collect::<Vec<_>>()),
        part: ucp_part, samples: &[&["201"], &["205"], &["208"]],
    },
    Family {
        key: "ucfl", name: "Two-bolt flange bearings (UCFL)", group: "Bearings", kind: "Mounted bearings", standard: "", words: "ucfl oval flange two bolt flange mounted bearing unit housing block",
        options: |_| sizes(&["204", "205", "206", "207", "208"]),
        find: |q| by(q, "ucfl", FLANGE2, &["square", "four bolt", "4 bolt"], &UCFL.iter().map(|u| (u.0, u.1)).collect::<Vec<_>>()),
        part: ucfl_part, samples: &[&["204"], &["208"]],
    },
    Family {
        key: "ucf", name: "Four-bolt flange bearings (UCF)", group: "Bearings", kind: "Mounted bearings", standard: "", words: "ucf square flange four bolt flange mounted bearing unit housing block",
        options: |_| sizes(&["204", "205", "206", "207", "208"]),
        find: |q| by(q, "ucf", FLANGE4, &["oval", "two bolt", "2 bolt"], &UCF.iter().map(|u| (u.0, u.1)).collect::<Vec<_>>()),
        part: ucf_part, samples: &[&["204"], &["208"]],
    },
    Family {
        key: "kp", name: "Small pillow blocks (KP08)", group: "Bearings", kind: "Mounted bearings", standard: "", words: "kp08 kp000 kp001 pillow block small zinc mounted bearing unit 3d printer shaft lead screw support",
        options: |_| sizes(&["08", "000", "001"]),
        find: |q| by(q, "kp", PILLOW, &["ucp"], &KP.iter().map(|u| (u.0, u.1)).collect::<Vec<_>>()),
        part: kp_part, samples: &[&["08"], &["001"]],
    },
    Family {
        key: "kfl", name: "Small flange bearings (KFL08)", group: "Bearings", kind: "Mounted bearings", standard: "", words: "kfl08 kfl000 kfl001 flange bearing block small zinc mounted bearing unit 3d printer shaft lead screw support",
        options: |_| sizes(&["08", "000", "001"]),
        find: |q| by(q, "kfl", FLANGE2, &["ucfl", "square", "four bolt", "4 bolt"], &KFL.iter().map(|u| (u.0, u.1)).collect::<Vec<_>>()),
        part: kfl_part, samples: &[&["08"], &["001"]],
    },
];

#[cfg(test)]
mod tests {
    use super::super::search;
    fn ids(q: &str) -> Vec<String> { search(q, 12).into_iter().map(|(_, i)| i.id).collect() }

    #[test]
    fn units_are_found() {
        assert_eq!(ids("UCP205"), ["ucp:205"]);
        assert_eq!(ids("UCP205 pillow block bearing")[0], "ucp:205");
        assert_eq!(ids("ucp 206")[0], "ucp:206");
        assert_eq!(ids("25mm pillow block"), ["ucp:205"]);
        assert_eq!(ids("pillow block bearing 8mm bore"), ["kp:08"]);
        assert_eq!(ids("KFL08"), ["kfl:08"]);
        assert_eq!(ids("UCFL204 flange bearing")[0], "ucfl:204");
        assert_eq!(ids("four bolt flange bearing 25mm"), ["ucf:205"]);
        assert!(ids("pillow block").len() >= 8);
        assert!(ids("UCP299").is_empty());
    }
}
