//! Lead screws: trapezoidal and ACME screws and the nuts that run on them.
//!
//!   t8       T8 (Tr8) screws of printers and small machines: lead 8, 4 or 2 mm, any length
//!   t8nut    the brass flange nut of a T8 screw, plain or with a spring that takes up the play
//!   t8block  the aluminium block that a T8 flange nut is screwed into, and the plastic block that is a nut itself
//!   tr       the other trapezoidal screws, Tr8x1.5 to Tr40x7 and with two or four starts, any length
//!   trnut    their nuts: bronze with a flange, hexagonal and round steel
//!   acme     inch ACME screws, 1/4-16 to 2-4, any length in inches
//!   acmenut  their nuts: heavy hexagonal steel, and bronze with a flange
//!
//! A screw stands on Z = 0 with its axis on Z.  A flange nut is bolted against Z = 0: its flange lies on the plate
//! and its body goes down through the plate's hole.  A block stands on Z = 0 and its screw runs along Y.  A nut's
//! bore is the screw's outside diameter, so that a screw fills its nut and the two do not overlap.
//!
//! Dimensions: trapezoidal threads ISO 2904 / DIN 103.  T8 nut: https://www.zyltech.com (flange, holes) and
//! https://abra-electronics.com; block: https://ifuturetech.org and https://flyrobo.in (outside, M4 and M3 holes);
//! nut block: OpenBuilds' own, as measured in bd_warehouse (Apache-2.0).
//! Trapezoidal nuts: Mädler (https://www.maedler.de, C35Pb hexagonal and round nuts; flange nuts EFM as listed at
//! https://eshop.ameco.cz); the flange nut of a 10 mm screw is a typical one.  ACME: threads ASME B1.5, hexagonal nuts
//! the heavy pattern of ASME B18.2.2; there is no standard for their flange nuts, which are typical ones.

use super::draw::*;
use super::threads::{inch_text, inch_value};
use super::{found, num, value, Family, Found, Opt, Part, Query, EXACT, NAMED, SIZED};

// ------------------------------------------------------------------ a threaded rod

/// Faces a screw may have, near enough: what keeps an assembly of them light.
const FACES: f64 = 500.0;

/// A screw of diameter `dia` and thread pitch `pitch`, `length` long, standing on Z = 0, and what its note says of the
/// thread.  A thread is not cut (helical faces take the kernel a minute at 300 mm): it is shown as rings.  Up to 125
/// of them are grooves, half a pitch deep and a little over half of it wide, so that the screw also weighs what it
/// should; they stand at the thread's pitch, or up to twice as far apart when that is what it takes.  A longer screw
/// has lines round its outside instead, at the pitch.  Every face but the bevels of the ends is a cylinder on the axis
/// or a flat square to it, so that a mate takes the axis from wherever it is picked, and the outside is the full diameter.
fn rod(dia: f64, pitch: f64, length: f64, stainless: bool) -> (Draw, &'static str) {
    let r = dia / 2.0;
    let c = (dia / 8.0).min(length / 4.0);
    let free = length - 2.0 * c - 0.2 * pitch;
    let turns = free / pitch;
    let grooved = turns <= FACES / 4.0 * 2.0;
    let gap = if grooved { pitch.max(free / (FACES / 4.0)) } else { pitch.max(free / FACES) };
    let n = (free / gap + 1e-6).floor() as usize;
    let first = (length - n as f64 * gap) / 2.0;
    let mut outline: Vec<P> = vec![[0.0, 0.0], [r - c, 0.0], [r, c]];
    for i in 0..n {
        let mid = first + (i as f64 + 0.5) * gap;
        if grooved {
            let (half, root) = (gap * 0.275, r - pitch / 2.0);
            outline.extend([[r, mid - half], [root, mid - half], [root, mid + half], [r, mid + half]]);
        } else { outline.push([r, mid]); }
    }
    outline.extend([[r, length - c], [r - c, length], [0.0, length]]);
    // without its grooves the rod is heavier than the screw: the density makes up for it (a thread takes away what lies outside its pitch diameter)
    let solid = ((dia - pitch / 2.0) / dia).powi(2);
    let mut d = match (grooved, stainless) {
        (true, true) => Draw::new("stainless-steel"),
        (true, false) => Draw::new("steel"),
        (false, true) => Draw::mixed("Stainless steel, threaded rod", 8.0 * solid, "#b4b8bd"),
        (false, false) => Draw::mixed("Steel, threaded rod", 7.85 * solid, "#8c9198"),
    };
    d.turn("body", "Screw", Op::New, Axis::Z, [0.0; 3], &outline);
    let how = match (grooved, gap > pitch * 1.01) {
        (true, false) => "The thread is shown as rings at its pitch, not as a helix",
        (true, true) => "The thread is shown as rings, further apart than its pitch, not as a helix",
        _ => "The thread is shown as lines round the outside, not cut",
    };
    (d, how)
}

/// The picture of a screw in a list: a short piece of it, slanting, with its threads as bands that climb by the lead.
fn screw_picture(dia: f64, lead: f64) -> Vec<Vec<P>> {
    let (half, long, band) = (6.0, 20.0, 1.8);
    let climb = (lead / dia * half).clamp(0.8, 6.6) / 2.0;   // over half a turn, on the side that is seen
    let mut loops = vec![chamfered(-half, -long, half, long, 2.0)];
    for z in [-12.75, -4.25, 4.25, 12.75] { loops.push(poly(&[[-half, z - band - climb], [half, z - band + climb], [half, z + band + climb], [-half, z + band - climb]])); }
    loops.iter().map(|l| l.turned(-45.0).points()).collect()
}

// ------------------------------------------------------------------ what was asked for

/// Words for the screws themselves.
const LEAD: &[&str] = &["lead screw", "leadscrew", "lead rod", "trapezoidal", "trapezoid", "trapeze screw", "trapezgewinde", "trapezgewindespindel", "trapezspindel", "trapezgewindemutter", "trapezmutter", "spindelmutter", "acme", "power screw"];
/// A query with one of these is about something that goes with a screw, or about something else that is called T8.
const NOT_A_SCREW: &[&str] = &["coupler", "coupling", "bearing", "block", "bracket", "housing", "seat", "support", "mount", "holder", "torx", "driver", "screwdriver", "bit", "stepper", "motor", "actuator", "pulley", "knob", "wheel", "tube", "lamp", "light"];

/// What a query says about a metric screw: "T8", "tr8*8 400mm", "Tr 16 x 4", "10x2 lead screw", "T8 lead 2mm", "leadscrew 500".
#[derive(Default, Debug)]
struct Ask {
    /// the diameter, whether it was said as a designation ("T8", "Tr16"), and whether with the r that only a screw has ("T20" is a Torx too)
    dia: Option<f64>, named: bool, tr: bool,
    lead: Option<f64>, length: Option<f64>,
}

/// The largest lead there is here: a larger number is a length.
const LEADS: f64 = 14.0;
/// The diameters of the metric screws drawn here: what a plain number may mean ("10mm lead screw").
const METRIC: &[f64] = &[8.0, 10.0, 12.0, 14.0, 16.0, 18.0, 20.0, 22.0, 24.0, 26.0, 28.0, 30.0, 32.0, 36.0, 40.0];

fn ask(q: &Query) -> Ask {
    let w = &q.words;
    let plain = |s: &String| s.parse::<f64>().ok().filter(|v| v.is_finite() && *v > 0.0);
    let mut a = Ask::default();
    let mut used = vec![false; w.len()];
    // the size, and the numbers after its x: "tr8 x 8 x 300", "t8 x 2 x 8" (pitch, then lead), "t8 x 300"
    let head = (0..w.len()).find_map(|i| {
        let rest = w[i].strip_prefix("tr").or_else(|| w[i].strip_prefix('t'))?;
        if rest.is_empty() { return if w[i] == "tr" { w.get(i + 1).and_then(plain).map(|v| (i + 1, v, None)) } else { None }; }
        let (size, lead) = rest.split_once('-').map(|(a, b)| (a, b.parse::<f64>().ok())).unwrap_or((rest, None));
        size.parse::<f64>().ok().filter(|v| *v > 0.0 && size.starts_with(|c: char| c.is_ascii_digit())).map(|v| (i, v, lead))
    });
    a.named = head.is_some();
    a.tr = head.is_some_and(|h: (usize, f64, Option<f64>)| w[h.0].starts_with("tr") || (h.0 > 0 && w[h.0 - 1] == "tr"));
    let head = head.or_else(|| (0..w.len()).find_map(|i| plain(&w[i]).filter(|v| METRIC.contains(v) && w.get(i + 1).is_some_and(|x| x == "x")).map(|v| (i, v, None))));
    if let Some((i, v, lead)) = head {
        a.dia = Some(v); a.lead = lead; used[i] = true;
        let mut j = i + 1;
        while w.get(j).is_some_and(|x| x == "x") {
            let Some(v) = w.get(j + 1).and_then(|n| n.split('p').next().and_then(|n| n.parse::<f64>().ok())) else { break };
            used[j + 1] = true;
            if v > LEADS { a.length = a.length.or(Some(v)); } else { a.lead = Some(v); }
            j += 2;
        }
    }
    // "1m", "1.5 m", "50cm" is a length, and the number of "4 start" is nothing of the kind
    for i in 0..w.len() {
        for (unit, mm) in [("cm", 10.0), ("m", 1000.0), ("meter", 1000.0), ("metre", 1000.0)] {
            if let Some(v) = w[i].strip_suffix(unit).and_then(|n| plain(&n.to_string())) { a.length = Some(v * mm); }
            if i > 0 && !used[i - 1] && w[i].trim_end_matches('s') == unit { if let Some(v) = plain(&w[i - 1]) { a.length = Some(v * mm); used[i - 1] = true; } }
        }
        if i > 0 && matches!(w[i].as_str(), "start" | "starts") { used[i - 1] = true; }
        // the number of a standard
        if i + 1 < w.len() && matches!(w[i].as_str(), "din" | "iso" | "en") { used[i + 1] = true; }
    }
    // "lead 8", "8mm lead", but not "300mm lead screw"; a pitch is passed over (T8 has 2 mm whatever its lead)
    for i in 0..w.len() {
        if !matches!(w[i].as_str(), "lead" | "pitch") || w.get(i + 1).is_some_and(|n| n.starts_with("screw") || n == "rod" || n == "nut") { continue; }
        let Some(j) = i.checked_sub(1).filter(|j| !used[*j] && plain(&w[*j]).is_some()).or_else(|| Some(i + 1).filter(|j| w.get(*j).and_then(plain).is_some() && !used[*j])) else { continue };
        used[j] = true;
        if w[i] == "lead" { a.lead = plain(&w[j]); }
    }
    // what is left: a diameter or a lead that was not said yet, else the length. "Tr16x4 16mm lead screw" says the diameter
    // twice and no length; "Tr20x4 lead screw, 20 mm" ends in a length, as the titles do
    for (i, n) in w.iter().enumerate() {
        if used[i] { continue; }
        let Some(v) = plain(n) else { continue };
        let at_the_end = i + 1 == w.len() && i > 0 && w[i - 1] == "screw";
        if a.dia.is_none() && METRIC.contains(&v) { a.dia = Some(v); }
        else if a.lead.is_none() && v <= LEADS { a.lead = Some(v); }
        else if at_the_end || (a.dia != Some(v) && a.lead != Some(v)) { a.length = Some(a.length.map_or(v, |l| l.max(v))); }
    }
    a.length = a.length.or_else(|| q.inches().iter().find(|v| **v >= 2.0).map(|v| v * 25.4));
    a
}
/// A screw that is asked for with its nut is still a screw.
fn with_nut(q: &Query) -> bool { q.any(&["with nut", "with brass nut", "and nut", "with flange nut", "with copper nut", "with bronze nut"]) }
/// A ball screw, its nut, its housing or its end bearing, by its designation: "SFU1605", "DSG16H", "BK12".
fn ball_screw(q: &Query) -> bool {
    q.any(&["ball screw", "ballscrew", "ball nut", "ballnut"]) || q.words.iter().any(|w| ["sfu", "sfk", "sfe", "sfs", "dfu", "dsg", "bk", "bf", "ek", "ef", "fk", "ff"].iter().any(|p| w.strip_prefix(p).is_some_and(|n| n.starts_with(|c: char| c.is_ascii_digit()))))
}
/// A query that is not for a screw, whatever sizes it names.
fn about_something_else(q: &Query) -> bool { ((q.any(NUT) || q.any(NOT_A_SCREW)) && !with_nut(q)) || ball_screw(q) }
/// A query for a nut of one of these screws, not for what it is held in nor for another kind of nut.
fn for_a_nut(q: &Query) -> bool { q.any(NUT) && !q.any(BLOCK) && !q.any(NOT_THIS_NUT) && !ball_screw(q) }
/// How many starts a query names: "4 start", "2-start", "single start".
fn starts(q: &Query) -> Option<f64> {
    if q.any(&["single start", "one start"]) { return Some(1.0); }
    if q.any(&["double start", "two start", "twin start"]) { return Some(2.0); }
    if q.any(&["four start", "quad start"]) { return Some(4.0); }
    q.number_with(&[], &["start"])
}

// ------------------------------------------------------------------ T8

/// lead, starts; the pitch is 2 mm
static T8: &[(f64, f64)] = &[(8.0, 4.0), (2.0, 1.0), (4.0, 2.0)];
/// What they are sold in, the most usual first.
static T8_LENGTHS: &[f64] = &[300.0, 100.0, 150.0, 200.0, 250.0, 350.0, 400.0, 450.0, 500.0, 550.0, 600.0, 650.0, 700.0, 750.0, 800.0, 900.0, 1000.0];
/// The lengths a search without one offers.
static ASKED: &[f64] = &[300.0, 400.0, 500.0, 200.0, 250.0, 350.0, 600.0, 800.0, 1000.0, 100.0];
const SHORTEST: f64 = 10.0;
const LONGEST: f64 = 3000.0;

fn starts_text(n: f64) -> &'static str { match n as u32 { 1 => "single start", 2 => "2 starts", 3 => "3 starts", _ => "4 starts" } }

fn t8_part(args: &[&str]) -> Option<Part> {
    let [lead, length] = args else { return None };
    let &(lead, n) = T8.iter().find(|t| num(t.0) == *lead)?;
    let length = value(length, SHORTEST, LONGEST)?;
    let (mut d, how) = rod(8.0, 2.0, length, true);
    d.picture(screw_picture(8.0, lead));
    Some(Part {
        title: format!("T8x{} lead screw, {} mm", num(lead), num(length)),
        description: format!("Trapezoidal lead screw Tr8x{}{}: 8 mm outside diameter, {} mm of travel per turn ({}, 2 mm pitch), {} mm long, stainless steel", num(lead), if n > 1.0 { " (P2)" } else { "" }, num(lead), starts_text(n), num(length)),
        note: format!("Drawn by Junction. The outside diameter and the length are exact. {how}, so that the part stays light."),
        draw: d,
    })
}

fn t8_find(q: &Query) -> Vec<Found> {
    if about_something_else(q) { return Vec::new(); }
    let a = ask(q);
    let t8 = a.named && a.dia == Some(8.0);
    if !t8 && !(q.any(LEAD) && !a.named && a.dia.is_none_or(|d| d == 8.0) && !inch_size(q)) { return Vec::new(); }
    let sure = t8 || a.dia.is_some();
    let lead = a.lead.filter(|l| T8.iter().any(|t| t.0 == *l)).or_else(|| starts(q).and_then(|n| T8.iter().find(|t| t.1 == n)).map(|t| t.0));
    let length = a.length.filter(|l| *l >= SHORTEST && *l <= LONGEST);
    // "acme rod" alone is an inch screw first
    let score = match (sure, lead.is_some() && length.is_some()) { (true, true) => EXACT, (true, false) => SIZED, (false, _) if length.is_some() => SIZED, _ if q.has("acme") => NAMED - 10, _ => NAMED };
    let at = |l: f64, len: f64| found(score, &[&num(l), &num(len)]);
    match (lead, length) {
        (Some(l), Some(len)) => vec![at(l, len)],
        (None, Some(len)) => T8.iter().map(|t| at(t.0, len)).collect(),
        (Some(l), None) => ASKED.iter().map(|len| at(l, *len)).collect(),
        (None, None) => [(8.0, 300.0), (8.0, 400.0), (8.0, 500.0), (2.0, 300.0), (4.0, 300.0), (8.0, 200.0), (8.0, 250.0), (8.0, 350.0), (8.0, 600.0), (8.0, 1000.0)].iter().map(|(l, len)| at(*l, *len)).collect(),
    }
}

fn t8_options(_: &[&str]) -> Vec<Opt> {
    vec![
        t8_leads(),
        Opt::nums("Length", T8_LENGTHS, "mm").free(SHORTEST, LONGEST, "mm"),
    ]
}

// ------------------------------------------------------------------ T8 nuts

/// Brass and bronze as they look: said outright, since not every view asks a part's material for its colour.
const BRASS: &str = "#c9a44c";

/// The inside of a nut from `top` down to `bottom`, as part of a turned outline: a bore of radius `r` opened a little
/// at both ends, with a fine groove at each turn of the thread.  The grooves go outwards, as the thread's own do, so
/// that the bore stays the screw's outside diameter.
fn bore(r: f64, pitch: f64, top: f64, bottom: f64) -> Vec<P> {
    let c = (pitch * 0.2).clamp(0.3, 1.2);
    let (half, deep) = (pitch * 0.18, pitch * 0.125);
    let n = ((top - bottom - 2.0 * c) / pitch - 0.2).floor().max(0.0) as usize;
    let first = (top + bottom + (n as f64 - 1.0) * pitch) / 2.0;
    let mut out = vec![[r + c, top], [r, top - c]];
    for i in 0..n { let z = first - i as f64 * pitch; out.extend([[r, z + half], [r + deep, z + half], [r + deep, z - half], [r, z - half]]); }
    out.extend([[r, bottom + c], [r + c, bottom]]);
    out
}

/// A nut with a round flange, bolted against Z = 0.
struct Flanged {
    /// the screw's outside diameter and pitch
    dia: f64, pitch: f64,
    /// the body that goes through the plate: diameter, and how far it reaches below the flange
    body: f64, below: f64,
    /// diameter and thickness; how far the body stands out above it
    flange: f64, thick: f64, above: f64,
    /// how many bolt holes, their diameter and the circle they stand on, and the first one's direction
    holes: usize, hole: f64, circle: f64, facing: f64,
}
impl Flanged {
    fn bolts(&self) -> Vec<Loop> { (0..self.holes).map(|i| circle(polar([0.0, 0.0], self.circle / 2.0, self.facing + 360.0 / self.holes as f64 * i as f64), self.hole / 2.0)).collect() }
    fn draw(&self, d: &mut Draw) {
        let (b, f, top) = (self.body / 2.0, self.flange / 2.0, self.thick + self.above);
        let (c, e) = ((self.body * 0.03).max(0.3), (self.thick * 0.08).max(0.25));
        let mut outline = vec![[b - c, -self.below], [b, c - self.below], [b, 0.0], [f - e, 0.0], [f, e], [f, self.thick - e], [f - e, self.thick]];
        if self.above > 0.0 { outline.extend([[b, self.thick], [b, top - c], [b - c, top]]); }
        outline.extend(bore(self.dia / 2.0, self.pitch, top, -self.below));
        d.turn("body", "Nut", Op::New, Axis::Z, [0.0; 3], &outline);
        d.prism("holes", "Bolt holes", Op::Cut, Axis::Z, 0.0, self.thick, &self.bolts());
        let mut seen = vec![circle([0.0, 0.0], f).points(), circle([0.0, 0.0], self.dia / 2.0).points()];
        seen.extend(self.bolts().iter().map(Loop::points));
        d.picture(seen);
    }
}

const T8_NUT: Flanged = Flanged { dia: 8.0, pitch: 2.0, body: 10.2, below: 10.0, flange: 22.0, thick: 3.5, above: 1.5, holes: 4, hole: 3.5, circle: 16.0, facing: 45.0 };
const SPRING: &str = "#9aa0a6";
/// The kinds of T8 nut, as they stand in an id.
static T8_NUTS: &[(&str, &str)] = &[("flange", "Flange nut"), ("antibacklash", "Anti-backlash, with a spring")];

fn t8nut_part(args: &[&str]) -> Option<Part> {
    let [lead, kind] = args else { return None };
    let &(lead, n) = T8.iter().find(|t| num(t.0) == *lead)?;
    let mut d = Draw::new("brass");
    d.colour(BRASS);
    let thread = format!("Tr8x{}{}", num(lead), if n > 1.0 { " (P2)" } else { "" });
    if *kind == "flange" {
        T8_NUT.draw(&mut d);
        return Some(Part {
            title: format!("T8x{} flange nut, brass", num(lead)),
            description: format!("Brass flange nut for a T8 lead screw, {thread}, {} mm of travel per turn: 22 mm flange with four 3.5 mm holes (M3) on a 16 mm circle, 10.2 mm body, 15 mm long", num(lead)),
            note: "Drawn by Junction. The flange lies on the plate (Z = 0) and the body goes down through a hole of 10.5 mm or more. The flange's diameter and its holes are the usual ones; its thickness (3.5 mm), the body (10.2 mm) and the length (15 mm) are typical, so check them against your nut. POM nuts have the same flange and holes, and their length varies. The bore is drawn at the screw's outside diameter and the thread is not cut.".into(),
            draw: d,
        });
    }
    if *kind != "antibacklash" { return None; }
    // the nut upside down on its plate, so that the spring and the second nut stand clear of it
    let (body, collar, end, rise) = (5.1, 7.0, 26.5, 22.5);
    let mut outline = vec![[body - 0.3, -1.5], [body, -1.2], [body, 0.0], [10.75, 0.0], [11.0, 0.25], [11.0, 3.25], [10.75, 3.5], [body, 3.5], [body, rise], [collar - 0.3, rise], [collar, rise + 0.3], [collar, end - 0.3], [collar - 0.3, end]];
    outline.extend(bore(4.0, 2.0, end, -1.5));
    d.turn("body", "Nuts", Op::New, Axis::Z, [0.0; 3], &outline);
    // the spring as rings: a comb whose back is inside the nut
    let (wire, coils, radius) = (1.3, 7, 6.5);
    let gap = (rise - 3.5) / coils as f64;
    let mut comb = vec![[body - 0.3, 3.6]];
    for i in 0..coils {
        let z = 3.5 + gap * (i as f64 + 0.5);
        let (h, b) = (wire / 2.0, wire * 0.21);
        comb.extend([[body - 0.1, z - h], [radius - h + b, z - h], [radius, z - b], [radius, z + b], [radius - h + b, z + h], [body - 0.1, z + h]]);
    }
    comb.push([body - 0.3, rise - 0.1]);
    d.turn("spring", "Spring", Op::Add, Axis::Z, [0.0; 3], &comb);
    d.paint("spring", SPRING);
    d.prism("holes", "Bolt holes", Op::Cut, Axis::Z, 0.0, 3.5, &T8_NUT.bolts());
    let mut seen = vec![rect(-11.0, 0.0, 11.0, 3.5), rect(-body, -1.5, body, 0.0), rect(-collar, rise, collar, end)];
    seen.extend((0..5).map(|i| { let z = 5.3 + 3.55 * i as f64; poly(&[[-6.5, z - 0.6], [6.5, z + 0.8], [6.5, z + 2.4], [-6.5, z + 1.0]]) }));
    d.picture(seen.iter().map(Loop::points).collect());
    Some(Part {
        title: format!("T8x{} anti-backlash nut, spring loaded", num(lead)),
        description: format!("Spring-loaded brass anti-backlash nut for a T8 lead screw, {thread}, {} mm of travel per turn: 22 mm flange with four 3.5 mm holes (M3) on a 16 mm circle, about 28 mm long", num(lead)),
        note: "Drawn by Junction as one body: the flange nut, its spring (shown as rings) and the small second nut that the spring pushes away from it. The flange lies on the plate (Z = 0) with the spring standing up from it and a 1.5 mm collar of 10.2 mm in the plate's hole. The flange's diameter and its holes are the usual ones; the length is typical and depends on how far the spring is pressed together. The bore is drawn at the screw's outside diameter and the thread is not cut.".into(),
        draw: d,
    })
}

/// Words for a nut of a lead screw.
const NUT: &[&str] = &["nut", "leadnut", "anti backlash", "antibacklash", "backlash", "mutter", "sechskantmutter", "flanschmutter", "trapezgewindemutter", "trapezmutter", "spindelmutter"];
/// What such a nut is held in: a query with one of these is about that.
const BLOCK: &[&str] = &["block", "bracket", "housing", "seat", "holder", "mount", "conversion"];
/// Nuts of another kind that a "T8 nut" or an "8 mm nut" might also be, and things that have a nut.
const NOT_THIS_NUT: &[&str] = &["slot", "tslot", "t slot", "v slot", "hammer", "drop in", "roll in", "spring nut", "extrusion", "profile", "lock nut", "locknut", "nyloc", "wing", "cap nut", "acorn", "jam", "coupling", "coupler", "bearing", "torx", "lamp", "light"];
const SPRUNG: &[&str] = &["anti backlash", "antibacklash", "backlash", "spring", "spring loaded", "preloaded", "zero play"];

fn t8nut_find(q: &Query) -> Vec<Found> {
    // a motor with a screw in it comes with its nut
    if !for_a_nut(q) || q.any(&["nema", "stepper", "motor"]) { return Vec::new(); }
    let a = ask(q);
    let (t8, sprung) = (a.named && a.dia == Some(8.0), q.any(SPRUNG));
    if !t8 && !((q.any(LEAD) || q.any(&["lead nut", "leadnut", "backlash", "antibacklash"])) && !a.named && a.dia.is_none_or(|d| d == 8.0) && !inch_size(q)) { return Vec::new(); }
    let lead = a.lead.filter(|l| T8.iter().any(|t| t.0 == *l)).or_else(|| starts(q).and_then(|n| T8.iter().find(|t| t.1 == n)).map(|t| t.0));
    // a hexagonal or a round nut is one of another screw's
    let other = matches!(nut_kind(q), Some("hex" | "round"));
    if other && !t8 { return Vec::new(); }
    let score = match (t8, lead) { _ if other => NAMED, (true, Some(_)) => EXACT, (true, None) => SIZED, _ if a.dia.is_some() => SIZED, _ if q.has("acme") => NAMED - 10, _ => NAMED };
    let kinds: Vec<&str> = if sprung { vec!["antibacklash"] } else { T8_NUTS.iter().map(|k| k.0).collect() };
    kinds.iter().flat_map(|k| T8.iter().filter(|t| lead.is_none_or(|l| l == t.0)).map(move |t| found(if *k == "antibacklash" && !sprung { score - 5 } else { score }, &[&num(t.0), k]))).collect()
}

fn t8_leads() -> Opt { Opt { label: "Lead", values: T8.iter().map(|(l, n)| (num(*l), format!("{} mm ({})", num(*l), starts_text(*n)))).collect(), free: None } }
fn t8nut_options(_: &[&str]) -> Vec<Opt> { vec![t8_leads(), Opt { label: "Type", values: T8_NUTS.iter().map(|(k, t)| (k.to_string(), t.to_string())).collect(), free: None }] }

// ------------------------------------------------------------------ T8 nut housing

static T8_BLOCKS: &[(&str, &str)] = &[("housing", "Housing for the flange nut, 34 × 30 × 28 mm"), ("nutblock", "Anti-backlash nut block (OpenBuilds), 34 × 33 × 12 mm")];

/// OpenBuilds' plastic block that is the nut itself: a slot leaves one end of it springy, and a screw through that end
/// spreads the thread until it has no play.  It is bolted flat to a plate by two screws whose nuts sit in its far side.
fn t8_nut_block() -> Part {
    const BLACK: &str = "#3b3e43";
    let (high, axis) = (12.0, 6.0);
    let mut d = Draw::mixed("POM (acetal, Delrin)", 1.41, BLACK);
    d.colour(BLACK);
    let slot = pen([-17.5, 10.0]).line([9.0, 10.0]).arc([9.0, 12.5], [9.0, 15.0], true).line([-17.5, 15.0]).close();
    let two = |r: f64| [circle([-10.0, 0.0], r), circle([10.0, 0.0], r)];
    d.prism("body", "Block", Op::New, Axis::Z, 0.0, high, &[rounded(-17.0, -10.0, 17.0, 23.0, 3.0)]);
    d.prism("slot", "Slot", Op::Cut, Axis::Z, 0.0, high, &[slot.clone()]);
    d.prism("holes", "Mounting holes", Op::Cut, Axis::Z, 0.0, high, &two(2.55));
    d.prism("seats", "Seats for spacers", Op::Cut, Axis::Z, 0.0, 2.0, &two(4.5));
    d.prism("nuts", "Pockets for M5 nuts", Op::Cut, Axis::Z, high - 5.0, high, &[hexagon([-10.0, 0.0], 8.0, false), hexagon([10.0, 0.0], 8.0, false)]);
    d.prism("bore", "Thread", Op::Cut, Axis::Y, -10.0, 23.0, &[circle([0.0, axis], 4.0)]);
    d.prism("adjust", "Adjusting screw hole", Op::Cut, Axis::Y, 14.0, 23.0, &[circle([-10.0, axis], 2.5)]);
    let mut seen = vec![rounded(-17.0, -10.0, 17.0, 23.0, 3.0).points(), pen([-17.0, 10.0]).line([9.0, 10.0]).arc([9.0, 12.5], [9.0, 15.0], true).line([-17.0, 15.0]).close().points()];
    seen.extend(two(2.55).iter().map(Loop::points));
    d.picture(seen);
    Part {
        title: "T8x8 anti-backlash nut block, POM".into(),
        description: "Black POM (Delrin) anti-backlash nut block for a T8 lead screw, Tr8x8 (P2), 8 mm of travel per turn, OpenBuilds pattern: 34 × 33 mm, 12 mm high, screw axis 6 mm above the plate, two holes for M5 20 mm apart, M5 adjusting screw".into(),
        note: "Drawn by Junction. The face with the two round seats lies on the plate (Z = 0) and the M5 nuts sit in the hexagonal pockets on the far side. The screw runs along Y; its bore is drawn at the screw's outside diameter and the thread is not cut. The adjusting screw is not included.".into(),
        draw: d,
    }
}

fn t8block_part(args: &[&str]) -> Option<Part> {
    let [kind] = args else { return None };
    if *kind == "nutblock" { return Some(t8_nut_block()); }
    if *kind != "housing" { return None; }
    // across the screw, up, along the screw; the screw's height
    let (wide, high, long, axis) = (34.0, 30.0, 28.0, 15.0);
    let (w, l) = (wide / 2.0, long / 2.0);
    let mut d = Draw::new("aluminium");
    d.prism("body", "Block", Op::New, Axis::Y, -l, l, &[chamfered(-w, 0.0, w, high, 1.0)]);
    d.prism("bore", "Bore for the nut", Op::Cut, Axis::Y, -l, l, &[circle([0.0, axis], 5.25)]);
    let tapped: Vec<Loop> = [45.0, 135.0, 225.0, 315.0].iter().map(|a| circle(polar([0.0, axis], 8.0, *a), 1.5)).collect();
    d.prism("nut-holes", "M3 holes for the nut", Op::Cut, Axis::Y, -l, -l + 10.0, &tapped);
    d.prism("mounting", "Mounting holes", Op::Cut, Axis::Z, 0.0, high, &[[-12.0, -9.0], [12.0, -9.0], [12.0, 9.0], [-12.0, 9.0]].map(|c| circle(c, 2.25)));
    let mut seen = vec![chamfered(-w, 0.0, w, high, 1.0).points(), circle([0.0, axis], 5.25).points()];
    seen.extend(tapped.iter().map(Loop::points));
    d.picture(seen);
    Some(Part {
        title: "T8 nut housing block, 34 x 30 x 28 mm".into(),
        description: "Aluminium housing (bracket, conversion seat) for the 22 mm flange nut of a T8 lead screw: 34 mm wide, 30 mm high, 28 mm along the screw, 10.5 mm bore, four M3 holes on a 16 mm circle for the nut, four holes for M4 to mount it".into(),
        note: "Drawn by Junction. The outside and the nut's holes are the usual ones. The screw's height (15 mm above the base) and the mounting holes (24 × 18 mm apart, right through for M4) are typical and differ between sellers, so measure your block before drilling. The screw runs along Y; the nut's flange goes against the face at −Y with its body in the bore.".into(),
        draw: d,
    })
}

fn t8block_find(q: &Query) -> Vec<Found> {
    let own = q.has("openbuilds") && q.any(NUT);
    if !(q.any(BLOCK) || own) || ball_screw(q) || q.any(&["bearing", "pillow", "coupler", "coupling", "motor", "stepper", "lamp", "light", "led", "tube", "rail", "torx", "bit", "slot", "acme"]) { return Vec::new(); }
    let a = ask(q);
    let t8 = a.dia == Some(8.0) && (a.named || q.any(LEAD));
    if (a.dia.is_some() && !t8) || inch_size(q) { return Vec::new(); }
    let nut = q.any(NUT);
    let score = match (t8, nut) {
        (true, true) => EXACT,
        (true, false) => SIZED,
        _ if own => SIZED,
        (false, true) if q.any(LEAD) || q.any(&["nut housing", "nut block", "nut bracket", "nut seat", "nut holder", "nut mount", "backlash", "leadnut"]) => NAMED,
        (false, false) if q.any(LEAD) => NAMED - 10,
        _ => return Vec::new(),
    };
    // the plastic block is a nut itself: it comes first when that is what was said
    let plastic = q.any(SPRUNG) || q.any(&["openbuilds", "pom", "delrin", "acetal", "plastic"]);
    let metal = q.any(&["housing", "bracket", "seat", "conversion", "aluminium", "aluminum"]);
    [("nutblock", plastic, metal), ("housing", !plastic, false)].iter().map(|(k, first, out)| found(if *out { score - 10 } else if *first { score } else { score - 5 }, &[k])).collect()
}
fn t8block_options(_: &[&str]) -> Vec<Opt> { vec![Opt { label: "Type", values: T8_BLOCKS.iter().map(|(k, t)| (k.to_string(), t.to_string())).collect(), free: None }] }

// ------------------------------------------------------------------ DIN 103 screws

/// as it stands in an id, outside diameter, lead, pitch
type Tr = (&'static str, f64, f64, f64);
static TR: &[Tr] = &[
    ("10x2", 10.0, 2.0, 2.0), ("10x3", 10.0, 3.0, 3.0), ("12x3", 12.0, 3.0, 3.0), ("14x3", 14.0, 3.0, 3.0), ("14x4", 14.0, 4.0, 4.0), ("16x4", 16.0, 4.0, 4.0), ("18x4", 18.0, 4.0, 4.0),
    ("20x4", 20.0, 4.0, 4.0), ("22x5", 22.0, 5.0, 5.0), ("24x5", 24.0, 5.0, 5.0), ("26x5", 26.0, 5.0, 5.0), ("28x5", 28.0, 5.0, 5.0), ("30x6", 30.0, 6.0, 6.0), ("32x6", 32.0, 6.0, 6.0),
    ("36x6", 36.0, 6.0, 6.0), ("40x7", 40.0, 7.0, 7.0), ("8x1.5", 8.0, 1.5, 1.5),
    // with several starts
    ("10x4", 10.0, 4.0, 2.0), ("10x8", 10.0, 8.0, 2.0), ("12x6", 12.0, 6.0, 3.0), ("16x8", 16.0, 8.0, 4.0), ("20x8", 20.0, 8.0, 4.0), ("24x10", 24.0, 10.0, 5.0), ("30x12", 30.0, 12.0, 6.0), ("40x14", 40.0, 14.0, 7.0),
];
/// "Tr16x4", "Tr16x8 P4"
fn tr_name(t: &Tr) -> String { if t.2 > t.3 { format!("Tr{} P{}", t.0, num(t.3)) } else { format!("Tr{}", t.0) } }
fn tr_label(t: &Tr) -> String { if t.2 > t.3 { format!("{} ({})", tr_name(t), starts_text(t.2 / t.3)) } else { tr_name(t) } }
static TR_LENGTHS: &[f64] = &[500.0, 100.0, 200.0, 300.0, 400.0, 600.0, 750.0, 800.0, 1000.0, 1200.0, 1500.0, 2000.0, 3000.0];
const LONGEST_BAR: f64 = 6000.0;

fn tr_part(args: &[&str]) -> Option<Part> {
    let [size, length] = args else { return None };
    let t = TR.iter().find(|t| t.0 == *size)?;
    let length = value(length, SHORTEST, LONGEST_BAR)?;
    let (mut d, how) = rod(t.1, t.3, length, false);
    d.picture(screw_picture(t.1, t.2));
    Some(Part {
        title: format!("{} trapezoidal lead screw, {} mm", tr_name(t), num(length)),
        description: format!("Trapezoidal lead screw {}: {} mm outside diameter, {} mm of travel per turn{}, {} mm long, steel", tr_name(t), num(t.1), num(t.2), if t.2 > t.3 { format!(" ({}, {} mm pitch)", starts_text(t.2 / t.3), num(t.3)) } else { String::new() }, num(length)),
        note: format!("Drawn by Junction. The outside diameter and the length are exact. {how}, so that the part stays light. The ends are plain: turn them down for your bearings with a feature of your own."),
        draw: d,
    })
}

/// The screws a query names by their diameter and lead, and whether it did so for certain; None when it is about something else.
fn tr_asked(q: &Query, a: &Ask) -> Option<(Vec<&'static Tr>, u8)> {
    let din = q.standard("din", "103") || q.standard("iso", "2904") || q.standard("iso", "2901");
    let said = q.any(LEAD) || din;
    if inch_size(q) && !a.tr { return None; }
    let Some(dia) = a.dia else { return said.then(|| (["10x2", "12x3", "16x4", "20x4"].iter().filter_map(|n| TR.iter().find(|t| t.0 == *n)).collect(), if din { NAMED } else if q.has("acme") { NAMED - 12 } else { NAMED - 5 })) };
    // a T10 is a Torx until it has a lead or the word for a screw
    if !(a.tr || said || (a.named && a.lead.is_some())) { return None; }
    let of: Vec<&'static Tr> = TR.iter().filter(|t| t.1 == dia).collect();
    let lead = a.lead.or_else(|| starts(q).and_then(|n| of.iter().find(|t| t.2 == t.3 * n)).map(|t| t.2));
    let exact: Vec<&'static Tr> = of.iter().copied().filter(|t| lead == Some(t.2)).collect();
    // the 8 mm screws that people mean are those of `t8`
    if exact.is_empty() { return (!of.is_empty() && dia != 8.0).then_some((of, SIZED)); }
    Some((exact, EXACT))
}

fn tr_find(q: &Query) -> Vec<Found> {
    if about_something_else(q) { return Vec::new(); }
    let a = ask(q);
    let Some((of, score)) = tr_asked(q, &a) else { return Vec::new() };
    let length = a.length.filter(|l| *l >= SHORTEST && *l <= LONGEST_BAR);
    let at = |t: &Tr, len: f64| found(if score == EXACT && length.is_none() { SIZED + 5 } else { score }, &[t.0, &num(len)]);
    match length {
        Some(len) => of.iter().map(|t| at(t, len)).collect(),
        None => of.iter().map(|t| at(t, 500.0)).chain([300.0, 1000.0, 200.0, 400.0, 600.0, 800.0, 1500.0, 2000.0].iter().take(if a.dia.is_some() { 8 } else { 0 }).map(|len| at(of[0], *len))).collect(),
    }
}
fn tr_options(_: &[&str]) -> Vec<Opt> {
    vec![Opt { label: "Size", values: TR.iter().map(|t| (t.0.to_string(), tr_label(t))).collect(), free: None }, Opt::nums("Length", TR_LENGTHS, "mm").free(SHORTEST, LONGEST_BAR, "mm")]
}

// ------------------------------------------------------------------ nuts for them

const BRONZE: &str = "#b58748";

/// A hexagonal nut standing on Z = 0, its corners bevelled at both ends.
fn hex_nut(d: &mut Draw, across: f64, high: f64, dia: f64, pitch: f64) {
    d.prism("body", "Nut", Op::New, Axis::Z, 0.0, high, &[hexagon([0.0, 0.0], across, true)]);
    let (flat, out) = (across * 0.475, across * 0.62);
    let drop = (out - flat) * deg(30.0).tan();
    d.turn("bevel-top", "Bevel, top", Op::Cut, Axis::Z, [0.0; 3], &[[flat, high], [out, high - drop], [out, high + 1.0], [flat, high + 1.0]]);
    d.turn("bevel-bottom", "Bevel, bottom", Op::Cut, Axis::Z, [0.0; 3], &[[flat, 0.0], [flat, -1.0], [out, -1.0], [out, drop]]);
    let wall = bore(dia / 2.0, pitch, high, 0.0);
    let (first, last) = (wall[0], wall[wall.len() - 1]);
    let mut tool = vec![[0.0, high + 1.0], [first[0], high + 1.0]];
    tool.extend(wall);
    tool.extend([[last[0], -1.0], [0.0, -1.0]]);
    d.turn("bore", "Thread", Op::Cut, Axis::Z, [0.0; 3], &tool);
    d.picture(vec![hexagon([0.0, 0.0], across, true).points(), circle([0.0, 0.0], dia / 2.0).points()]);
}
/// A plain round nut standing on Z = 0.
fn round_nut(d: &mut Draw, outside: f64, high: f64, dia: f64, pitch: f64) {
    let (r, c) = (outside / 2.0, (outside * 0.02).max(0.5));
    let mut outline = vec![[r - c, 0.0], [r, c], [r, high - c], [r - c, high]];
    outline.extend(bore(dia / 2.0, pitch, high, 0.0));
    d.turn("body", "Nut", Op::New, Axis::Z, [0.0; 3], &outline);
    d.picture(vec![circle([0.0, 0.0], r).points(), circle([0.0, 0.0], dia / 2.0).points()]);
}

/// The screw's diameter; across the flats of its hexagonal nut, outside its round nut, and how long both are; its
/// flange nut: body, flange, bolt circle, hole, overall length, flange thickness (six holes)
static TR_NUTS: &[(f64, f64, f64, f64, [f64; 6])] = &[
    (10.0, 17.0, 22.0, 15.0, [25.0, 42.0, 34.0, 5.0, 25.0, 10.0]),
    (12.0, 19.0, 26.0, 18.0, [28.0, 48.0, 38.0, 6.0, 28.0, 12.0]),
    (14.0, 22.0, 30.0, 21.0, [28.0, 48.0, 38.0, 6.0, 35.0, 12.0]),
    (16.0, 27.0, 36.0, 24.0, [28.0, 48.0, 38.0, 6.0, 44.0, 12.0]),
    (18.0, 27.0, 40.0, 27.0, [28.0, 48.0, 38.0, 6.0, 44.0, 12.0]),
    (20.0, 30.0, 45.0, 30.0, [32.0, 55.0, 45.0, 7.0, 44.0, 12.0]),
    (24.0, 36.0, 50.0, 36.0, [32.0, 55.0, 45.0, 7.0, 44.0, 12.0]),
    (28.0, 46.0, 60.0, 42.0, [38.0, 62.0, 50.0, 7.0, 46.0, 14.0]),
    (30.0, 46.0, 60.0, 45.0, [38.0, 62.0, 50.0, 7.0, 46.0, 14.0]),
    (32.0, 46.0, 60.0, 48.0, [38.0, 62.0, 50.0, 7.0, 46.0, 14.0]),
    (36.0, 55.0, 75.0, 54.0, [45.0, 70.0, 58.0, 7.0, 59.0, 16.0]),
    (40.0, 65.0, 80.0, 60.0, [63.0, 95.0, 78.0, 9.0, 73.0, 16.0]),
];
/// The kinds of nut a screw has: hexagonal ones are made for a single start, and those of the 10 mm screws with several starts have no usual size.
fn tr_nut_kinds(t: &Tr) -> &'static [(&'static str, &'static str)] {
    if !TR_NUTS.iter().any(|n| n.0 == t.1) || (t.1 == 10.0 && t.2 > t.3) { return &[]; }
    if t.2 > t.3 { &[("flange", "Flange nut, bronze"), ("round", "Round nut, steel")] } else { &[("flange", "Flange nut, bronze"), ("hex", "Hexagonal nut, steel"), ("round", "Round nut, steel")] }
}

fn trnut_part(args: &[&str]) -> Option<Part> {
    let [size, kind] = args else { return None };
    let t = TR.iter().find(|t| t.0 == *size)?;
    let &(kind, _) = tr_nut_kinds(t).iter().find(|k| k.0 == *kind)?;
    let &(dia, across, outside, long, [body, flange, bolts, hole, high, thick]) = TR_NUTS.iter().find(|n| n.0 == t.1)?;
    let name = tr_name(t);
    let travel = format!("{} mm of travel per turn", num(t.2));
    let bored = "The bore is drawn at the screw's outside diameter and the thread is not cut.";
    if kind == "flange" {
        let mut d = Draw::mixed("Bronze (CuSn7Zn4Pb7)", 8.8, BRONZE);
        d.colour(BRONZE);
        Flanged { dia, pitch: t.3, body, below: high - thick, flange, thick, above: 0.0, holes: 6, hole, circle: bolts, facing: 0.0 }.draw(&mut d);
        let screw = match hole { h if h < 5.5 => "M4", h if h < 6.5 => "M5", h if h < 8.0 => "M6", _ => "M8" };
        return Some(Part {
            title: format!("{name} trapezoidal flange nut, bronze"),
            description: format!("Bronze flange nut for a trapezoidal lead screw {name}, {travel}: {} mm body, {} mm flange with six {} mm holes ({screw}) on a {} mm circle, {} mm long", num(body), num(flange), num(hole), num(bolts), num(high)),
            note: format!("Drawn by Junction. {} The flange lies on the plate (Z = 0) and the body goes down through a hole of its own diameter. {bored}", if dia == 10.0 { "The body, the flange and its holes are typical of nuts for this screw and not from a drawing: check them against the nut you buy." } else { "The dimensions are those of the usual ready-to-install nuts (EFM); other makers' flanges can differ." }),
            draw: d,
        });
    }
    let mut d = Draw::new("steel");
    if kind == "hex" { hex_nut(&mut d, across, long, dia, t.3); } else { round_nut(&mut d, outside, long, dia, t.3); }
    let (what, wide) = if kind == "hex" { ("hexagonal", format!("{} mm across the flats", num(across))) } else { ("round", format!("{} mm outside diameter", num(outside))) };
    Some(Part {
        title: format!("{name} trapezoidal {} nut, steel", if kind == "hex" { "hex" } else { "round" }),
        description: format!("Steel {what} nut for a trapezoidal lead screw {name}, {travel}: {wide}, {} mm long", num(long)),
        note: format!("Drawn by Junction with the usual sizes of steel nuts for DIN 103 screws, one and a half times the screw's diameter long. {}{bored}", if kind == "hex" { "" } else { "A round nut is welded or pressed in, so its length and outside may be turned to fit. " }),
        draw: d,
    })
}

/// Which kind of nut a query names.
fn nut_kind(q: &Query) -> Option<&'static str> {
    if q.any(&["flange", "flanged", "flanschmutter"]) { return Some("flange"); }
    if q.any(&["hex", "hexagon", "hexagonal", "sechskant", "sechskantmutter"]) { return Some("hex"); }
    if q.any(&["round", "cylindrical", "cylinder", "rund"]) { return Some("round"); }
    if q.any(&["bronze", "brass", "gunmetal"]) { return Some("flange"); }
    None
}

fn trnut_find(q: &Query) -> Vec<Found> {
    if !for_a_nut(q) || q.any(SPRUNG) || with_nut(q) { return Vec::new(); }
    let Some((of, score)) = tr_asked(q, &ask(q)) else { return Vec::new() };
    let kind = nut_kind(q);
    let mut out = Vec::new();
    for t in of { for (n, k) in tr_nut_kinds(t).iter().enumerate() { if kind.is_none_or(|w| w == k.0) { out.push((n, found(score, &[t.0, k.0]))); } } }
    // several screws: each one's first kind before the others
    if kind.is_none() { out.sort_by_key(|o| o.0); }
    out.into_iter().map(|o| o.1).take(12).collect()
}
fn trnut_options(so_far: &[&str]) -> Vec<Opt> {
    let sized = || TR.iter().filter(|t| !tr_nut_kinds(t).is_empty());
    let t = so_far.first().and_then(|s| sized().find(|t| t.0 == *s)).unwrap_or(&TR[0]);
    vec![Opt { label: "Screw", values: sized().map(|t| (t.0.to_string(), tr_label(t))).collect(), free: None }, Opt { label: "Type", values: tr_nut_kinds(t).iter().map(|(k, n)| (k.to_string(), n.to_string())).collect(), free: None }]
}

// ------------------------------------------------------------------ ACME

/// Diameter and threads per inch as they are written and stand in an id; the diameter, inches; threads per inch; across
/// the flats and height of its heavy hexagonal nut (ASME B18.2.2), inches
type Acme = (&'static str, f64, f64, f64, f64);
static ACME: &[Acme] = &[
    ("1/2-10", 0.5, 10.0, 0.875, 31.0 / 64.0), ("1/4-16", 0.25, 16.0, 0.5, 15.0 / 64.0), ("5/16-14", 0.3125, 14.0, 0.5625, 19.0 / 64.0), ("3/8-12", 0.375, 12.0, 0.6875, 23.0 / 64.0),
    ("7/16-12", 0.4375, 12.0, 0.75, 27.0 / 64.0), ("5/8-8", 0.625, 8.0, 1.0625, 39.0 / 64.0), ("3/4-6", 0.75, 6.0, 1.25, 47.0 / 64.0), ("7/8-6", 0.875, 6.0, 1.4375, 55.0 / 64.0),
    ("1-5", 1.0, 5.0, 1.625, 63.0 / 64.0), ("1-1/8-5", 1.125, 5.0, 1.8125, 71.0 / 64.0), ("1-1/4-5", 1.25, 5.0, 2.0, 78.0 / 64.0), ("1-1/2-4", 1.5, 4.0, 2.375, 94.0 / 64.0),
    ("1-3/4-4", 1.75, 4.0, 2.75, 110.0 / 64.0), ("2-4", 2.0, 4.0, 3.125, 126.0 / 64.0),
];
/// Flange nuts, inches: body, flange, bolt circle, hole, overall length, flange thickness, and the screws of its four holes.
static ACME_FLANGES: &[(&str, [f64; 6], &str)] = &[
    ("1/2-10", [1.0, 1.75, 1.375, 0.203, 1.25, 0.25], "#10"), ("1/4-16", [0.5, 1.0, 0.75, 0.144, 0.75, 0.1875], "#6"), ("3/8-12", [0.75, 1.5, 1.125, 0.203, 1.0, 0.25], "#10"),
    ("5/8-8", [1.125, 2.0, 1.5625, 0.203, 1.5, 0.3125], "#10"), ("3/4-6", [1.375, 2.375, 1.875, 0.266, 1.75, 0.375], "1/4"), ("1-5", [1.75, 3.0, 2.375, 0.328, 2.25, 0.5], "5/16"),
];
/// Bars as they are sold, inches, the most usual first.
static ACME_LENGTHS: &[f64] = &[36.0, 6.0, 12.0, 18.0, 24.0, 30.0, 48.0, 60.0, 72.0, 96.0, 120.0, 144.0];
const IN: f64 = 25.4;

/// Millimetres to two places, beside a size in inches.
fn mm(inches: f64) -> String { format!("{} mm", num((inches * IN * 100.0).round() / 100.0)) }

fn acme_part(args: &[&str]) -> Option<Part> {
    let [size, length] = args else { return None };
    let a = ACME.iter().find(|a| a.0 == *size)?;
    let length = value(length, 1.0, 144.0)?;
    let (mut d, how) = rod(a.1 * IN, IN / a.2, length * IN, false);
    d.picture(screw_picture(a.1, 1.0 / a.2));
    Some(Part {
        title: format!("{} ACME lead screw, {} in", a.0, num(length)),
        description: format!("ACME lead screw {}: {}\" ({}) outside diameter, {} threads per inch, {} of travel per turn, {}\" ({}) long, steel", a.0, inch_text(a.1), mm(a.1), num(a.2), mm(1.0 / a.2), inch_text(length), mm(length)),
        note: format!("Drawn by Junction, single start. The outside diameter and the length are exact. {how}, so that the part stays light. The ends are plain: turn them down for your bearings with a feature of your own."),
        draw: d,
    })
}

/// The ACME screw a query names and which of its words does: "1/2-10", `1/2"-10`, "1-5 acme", "3/4 acme", "1 inch acme".
fn acme_size(q: &Query) -> Option<(usize, &'static Acme)> {
    let (w, said) = (&q.words, q.any(LEAD) || q.has("tpi"));
    let whole = (0..w.len()).find_map(|i| { let bare = w[i].replace("in-", "-"); ACME.iter().find(|a| a.0 == bare).map(|a| (i, a)) });
    // "1-5" alone may be anything; "1/2-10" is no other thread
    if let Some(a) = whole.filter(|a| said || a.1.0.contains('/')) { return Some(a); }
    if !said { return None; }
    (0..w.len()).find_map(|i| {
        let v = w[i].strip_suffix("in").or_else(|| w[i].contains('/').then_some(w[i].as_str())).and_then(inch_value)?;
        ACME.iter().find(|a| (a.1 - v).abs() < 1e-6).map(|a| (i, a))
    })
}
/// A size in inches is typed: the metric screws are not meant.
fn inch_size(q: &Query) -> bool { acme_size(q).is_some() || q.has("tpi") || q.inches().iter().any(|v| *v < 2.0) || q.words.iter().any(|w| w.contains('/') && inch_value(w).is_some_and(|v| v < 2.0)) }

/// The length a query gives a screw in inches: "36", "36in", "3 ft", "6ft"; what is too long for inches is millimetres.
fn inches_long(q: &Query, but: Option<usize>) -> Option<f64> {
    let w = &q.words;
    for i in (0..w.len()).filter(|i| Some(*i) != but) {
        let next = w.get(i + 1).map_or("", String::as_str);
        if matches!(next, "tpi" | "start" | "starts" | "threads") { continue; }
        if let Some(v) = ["-ft", "ft", "-foot", "foot", "feet"].iter().find_map(|u| w[i].strip_suffix(u)).and_then(inch_value) { return Some(v * 12.0); }
        if let Some(v) = w[i].strip_suffix("in").and_then(inch_value) { return Some(v); }
        if let Some(v) = w[i].strip_suffix('m').and_then(|n| n.parse::<f64>().ok()) { return Some(v * 1000.0 / IN); }
        let Some(v) = inch_value(&w[i]) else { continue };
        return Some(if matches!(next, "ft" | "foot" | "feet") { v * 12.0 } else if v > 144.0 { v / IN } else { v });
    }
    None
}

/// The screws a query names in inches, the likeliest first, and how surely.
fn acme_asked(q: &Query) -> Option<(Vec<&'static Acme>, u8, Option<usize>)> {
    if let Some((at, a)) = acme_size(q) { return Some((vec![a], if q.any(LEAD) { EXACT } else { SIZED }, Some(at))); }
    let a = ask(q);
    // "trapezoidal" is said of the metric ones
    if !q.any(&["acme", "lead screw", "leadscrew", "lead rod", "power screw"]) || a.named || a.dia.is_some() || inch_size(q) { return None; }
    let usual = ["1/2-10", "3/8-12", "3/4-6", "1/4-16", "5/8-8", "1-5"].iter().filter_map(|n| ACME.iter().find(|a| a.0 == *n)).collect();
    Some((usual, if q.has("acme") { NAMED } else { NAMED - 12 }, None))
}
fn acme_find(q: &Query) -> Vec<Found> {
    if about_something_else(q) { return Vec::new(); }
    let Some((of, score, at)) = acme_asked(q) else { return Vec::new() };
    let length = inches_long(q, at).filter(|l| *l >= 1.0 && *l <= 144.0);
    let hit = |a: &Acme, len: f64| found(match length { Some(_) if score == NAMED => SIZED, None if score == EXACT => SIZED + 5, _ => score }, &[a.0, &num(len)]);
    match length {
        Some(l) => of.iter().map(|a| hit(a, l)).collect(),
        None if of.len() == 1 => [36.0, 12.0, 24.0, 72.0, 6.0, 18.0, 48.0].iter().map(|l| hit(of[0], *l)).collect(),
        None => of.iter().map(|a| hit(a, 36.0)).collect(),
    }
}
fn acme_options(_: &[&str]) -> Vec<Opt> {
    vec![Opt { label: "Size", values: ACME.iter().map(|a| (a.0.to_string(), format!("{} ACME", a.0))).collect(), free: None }, Opt::nums("Length", ACME_LENGTHS, "in").free(1.0, 144.0, "in")]
}

fn acme_nut_kinds(a: &Acme) -> &'static [(&'static str, &'static str)] {
    if ACME_FLANGES.iter().any(|f| f.0 == a.0) { &[("hex", "Heavy hex nut, steel"), ("flange", "Flange nut, bronze")] } else { &[("hex", "Heavy hex nut, steel")] }
}
fn acmenut_part(args: &[&str]) -> Option<Part> {
    let [size, kind] = args else { return None };
    let a = ACME.iter().find(|a| a.0 == *size)?;
    let &(kind, _) = acme_nut_kinds(a).iter().find(|k| k.0 == *kind)?;
    let bored = "The bore is drawn at the screw's outside diameter and the thread is not cut.";
    if kind == "hex" {
        let mut d = Draw::new("steel");
        hex_nut(&mut d, a.3 * IN, a.4 * IN, a.1 * IN, IN / a.2);
        return Some(Part {
            title: format!("{} ACME hex nut, steel", a.0),
            description: format!("Steel hexagonal nut for an ACME screw {}, {} of travel per turn: {}\" ({}) across the flats, {}\" ({}) high", a.0, mm(1.0 / a.2), inch_text(a.3), mm(a.3), inch_text(a.4), mm(a.4)),
            note: format!("Drawn by Junction to the heavy hexagonal pattern of ASME B18.2.2, which ACME nuts are usually made to; some makers' are a little higher, so check yours. {bored}"),
            draw: d,
        });
    }
    let &(_, [body, flange, bolts, hole, high, thick], screw) = ACME_FLANGES.iter().find(|f| f.0 == a.0)?;
    let mut d = Draw::mixed("Bronze", 8.8, BRONZE);
    d.colour(BRONZE);
    Flanged { dia: a.1 * IN, pitch: IN / a.2, body: body * IN, below: (high - thick) * IN, flange: flange * IN, thick: thick * IN, above: 0.0, holes: 4, hole: hole * IN, circle: bolts * IN, facing: 45.0 }.draw(&mut d);
    Some(Part {
        title: format!("{} ACME flange nut, bronze", a.0),
        description: format!("Bronze flange nut for an ACME screw {}, {} of travel per turn: {}\" body, {}\" flange with four holes for {screw} screws on a {}\" circle, {}\" long", a.0, mm(1.0 / a.2), inch_text(body), inch_text(flange), inch_text(bolts), inch_text(high)),
        note: format!("Drawn by Junction. No standard says how large the flange of an ACME nut is: its body, flange, bolt circle, holes and length are typical here and not from a drawing, so check them against the nut you buy. The flange lies on the plate (Z = 0) and the body goes down through a hole of its own diameter. {bored}"),
        draw: d,
    })
}
fn acmenut_find(q: &Query) -> Vec<Found> {
    if !for_a_nut(q) || q.any(SPRUNG) || with_nut(q) { return Vec::new(); }
    let Some((of, score, _)) = acme_asked(q) else { return Vec::new() };
    let kind = nut_kind(q);
    let mut out = Vec::new();
    for a in of { for (n, k) in acme_nut_kinds(a).iter().enumerate() { if kind.is_none_or(|w| w == k.0) { out.push((n, found(score, &[a.0, k.0]))); } } }
    if kind.is_none() { out.sort_by_key(|o| o.0); }
    out.into_iter().map(|o| o.1).collect()
}
fn acmenut_options(so_far: &[&str]) -> Vec<Opt> {
    let a = so_far.first().and_then(|s| ACME.iter().find(|a| a.0 == *s)).unwrap_or(&ACME[0]);
    vec![Opt { label: "Screw", values: ACME.iter().map(|a| (a.0.to_string(), format!("{} ACME", a.0))).collect(), free: None }, Opt { label: "Type", values: acme_nut_kinds(a).iter().map(|(k, n)| (k.to_string(), n.to_string())).collect(), free: None }]
}

pub static FAMILIES: &[Family] = &[
    Family {
        key: "t8", name: "T8 lead screws (Tr8)", group: "Linear motion", kind: "Lead screws", standard: "", words: "t8 tr8 t8x8 t8x4 t8x2 tr8x8 tr8x2 8mm lead screw leadscrew trapezoidal acme threaded rod spindle z axis 3d printer",
        options: t8_options, find: t8_find, part: t8_part, samples: &[&["8", "100"], &["2", "300"], &["4", "550"], &["8", "1000"]],
    },
    Family {
        key: "t8nut", name: "T8 lead screw nuts", group: "Linear motion", kind: "Lead screws", standard: "", words: "t8 tr8 t8x8 t8x4 t8x2 tr8x8 tr8x2 nut brass copper flange lead screw leadscrew nut lead nut trapezoidal acme anti backlash antibacklash spring loaded pom delrin 3d printer z axis",
        options: t8nut_options, find: t8nut_find, part: t8nut_part, samples: &[&["8", "flange"], &["2", "antibacklash"]],
    },
    Family {
        key: "t8block", name: "T8 nut housing block", group: "Linear motion", kind: "Lead screws", standard: "", words: "t8 tr8 nut housing bracket block seat holder mount conversion aluminium aluminum lead screw leadscrew trapezoidal flange nut anti backlash openbuilds pom delrin 3d printer cnc",
        options: t8block_options, find: t8block_find, part: t8block_part, samples: &[&["housing"], &["nutblock"]],
    },
    Family {
        key: "tr", name: "Trapezoidal lead screws (Tr)", group: "Linear motion", kind: "Lead screws", standard: "DIN 103", words: "tr10x2 tr12x3 tr16x4 tr20x4 tr24x5 tr30x6 t10 t12 t16 t20 trapezoidal lead screw leadscrew threaded rod spindle bar power screw acme metric din 103 iso 2904 cnc",
        options: tr_options, find: tr_find, part: tr_part, samples: &[&["10x2", "100"], &["16x8", "300"], &["30x6", "1000"], &["40x7", "3000"]],
    },
    Family {
        key: "trnut", name: "Trapezoidal nuts (Tr)", group: "Linear motion", kind: "Lead screws", standard: "DIN 103", words: "tr10x2 tr12x3 tr16x4 tr20x4 tr24x5 tr30x6 trapezoidal nut flange flanged hex hexagonal round cylindrical bronze steel lead screw nut leadscrew power screw din 103",
        options: trnut_options, find: trnut_find, part: trnut_part, samples: &[&["10x2", "flange"], &["40x7", "flange"], &["16x4", "hex"], &["20x8", "round"]],
    },
    Family {
        key: "acme", name: "ACME lead screws (inch)", group: "Linear motion", kind: "Lead screws", standard: "ASME B1.5", words: "acme 1/4-16 3/8-12 1/2-10 5/8-8 3/4-6 1-5 inch lead screw leadscrew threaded rod bar power screw trapezoidal tpi",
        options: acme_options, find: acme_find, part: acme_part, samples: &[&["1/4-16", "6"], &["1/2-10", "36"], &["2-4", "72"]],
    },
    Family {
        key: "acmenut", name: "ACME nuts (inch)", group: "Linear motion", kind: "Lead screws", standard: "", words: "acme nut 1/4-16 3/8-12 1/2-10 5/8-8 3/4-6 1-5 inch hex hexagonal heavy flange flanged bronze steel lead screw nut leadscrew power screw",
        options: acmenut_options, find: acmenut_find, part: acmenut_part, samples: &[&["1/4-16", "hex"], &["2-4", "hex"], &["1/4-16", "flange"], &["1-5", "flange"]],
    },
];

#[cfg(test)]
mod tests {
    use super::super::search;
    fn ids(q: &str) -> Vec<String> { search(q, 12).into_iter().map(|(_, i)| i.id).collect() }
    fn first(q: &str, id: &str) { assert_eq!(ids(q).first().map(String::as_str), Some(id), "\"{q}\" finds {:?}", ids(q)); }

    #[test]
    fn t8_screws_are_found() {
        first("T8 lead screw", "t8:8:300");
        first("T8", "t8:8:300");
        first("T8 leadscrew 300mm", "t8:8:300");
        first("Tr8x8", "t8:8:300");
        first("tr8*8 400mm", "t8:8:400");
        first("8mm lead screw", "t8:8:300");
        first("lead screw", "t8:8:300");
        first("acme rod 8mm", "t8:8:300");
        first("trapezoidal screw", "t8:8:300");
        first("leadscrew 500", "t8:8:500");
        first("T8x2 lead screw 250 mm", "t8:2:250");
        first("T8 lead 4mm 350mm", "t8:4:350");
        first("300mm lead screw", "t8:8:300");
        first("8mm lead screw 330mm", "t8:8:330");
        first("T8 x 2 x 8 x 600", "t8:8:600");
        first("Tr8x8(P2) 400", "t8:8:400");
        first("T8 single start 200mm", "t8:2:200");
        first("T8 2mm pitch 8mm lead 450mm", "t8:8:450");
        first("lead screw 8mm 12 inch", "t8:8:304.8");
        first("T8 lead screw with nut 300mm", "t8:8:300");
        first("T8 lead screw 1m", "t8:8:1000");
        first("T8 2 start lead screw 50 cm", "t8:4:500");
        assert_eq!(ids("T8x8 lead screw, 300 mm")[0], "t8:8:300");
        assert_eq!(ids("T8 400mm"), ["t8:8:400", "t8:2:400", "t8:4:400"]);
        for q in ["T8 torx driver", "T8 coupler", "KP08 bearing", "ball screw", "SFU1605 lead screw 500", "T8 lamp"] { assert!(!ids(q).iter().any(|i| i.starts_with("t8:")), "{q}: {:?}", ids(q)); }
    }

    #[test]
    fn t8_nuts_are_found() {
        assert_eq!(ids("T8 nut")[..3], ["t8nut:8:flange", "t8nut:2:flange", "t8nut:4:flange"]);
        first("T8 brass nut", "t8nut:8:flange");
        first("T8 lead screw nut", "t8nut:8:flange");
        first("lead screw nut", "t8nut:8:flange");
        first("8mm leadscrew nut", "t8nut:8:flange");
        first("Tr8x2 nut", "t8nut:2:flange");
        first("tr8*4 flange nut", "t8nut:4:flange");
        first("T8 POM nut 8mm lead", "t8nut:8:flange");
        first("T8 nut 2 start", "t8nut:4:flange");
        first("anti backlash nut", "t8nut:8:antibacklash");
        first("T8 anti-backlash nut 2mm", "t8nut:2:antibacklash");
        first("T8 spring loaded nut", "t8nut:8:antibacklash");
        for q in ["T8 slot nut", "M8 nut", "flange nut", "T nut", "ball nut", "T8 lead screw 300mm"] { assert!(!ids(q).iter().any(|i| i.starts_with("t8nut:")), "{q}: {:?}", ids(q)); }
    }

    #[test]
    fn t8_blocks_are_found() {
        for q in ["T8 nut housing", "T8 nut bracket", "T8 nut block", "lead screw nut housing", "T8 trapezoidal lead screw nut housing bracket aluminum", "nut seat T8", "T8 bracket"] { first(q, "t8block:housing"); }
        for q in ["anti backlash nut block", "T8 anti-backlash nut block", "openbuilds nut block", "openbuilds lead screw nut", "delrin nut block lead screw"] { first(q, "t8block:nutblock"); }
        for q in ["KP08 bearing block", "T8 lamp holder", "pillow block", "bracket", "ball screw nut housing", "SFU1204 nut housing", "motor mount"] { assert!(!ids(q).iter().any(|i| i.starts_with("t8block:")), "{q}: {:?}", ids(q)); }
    }

    #[test]
    fn din_103_screws_are_found() {
        first("Tr10x2 500mm", "tr:10x2:500");
        first("TR16x4 lead screw 750 mm", "tr:16x4:750");
        first("trapezoidal screw 12x3", "tr:12x3:500");
        first("10mm lead screw", "tr:10x2:500");
        first("20mm trapezoidal rod 1m", "tr:20x4:1000");
        first("Tr 24 x 5 x 1200", "tr:24x5:1200");
        first("Tr16x4 16mm lead screw 500mm", "tr:16x4:500");
        first("Tr20x4 trapezoidal lead screw, 20 mm", "tr:20x4:20");
        first("T12x3 lead screw 300", "tr:12x3:300");
        first("T10 lead screw 8mm lead 400mm", "tr:10x8:400");
        first("Tr20 x 8 P4 1000", "tr:20x8:1000");
        first("Tr16 two start 500mm", "tr:16x8:500");
        first("Tr8x1.5 300mm", "tr:8x1.5:300");
        first("trapezgewindespindel tr 30x6 2000", "tr:30x6:2000");
        first("DIN 103 screw", "tr:10x2:500");
        assert!(ids("trapezoidal screw").iter().any(|i| i.starts_with("tr:")));
        for q in ["T20 torx screw", "T10", "T10 bit", "16x4", "20mm shaft", "M10x2 rod"] { assert!(!ids(q).iter().any(|i| i.starts_with("tr:")), "{q}: {:?}", ids(q)); }
    }

    #[test]
    fn din_103_nuts_are_found() {
        first("Tr16x4 nut", "trnut:16x4:flange");
        first("Tr20x4 hex nut", "trnut:20x4:hex");
        first("trapezoidal nut 12x3", "trnut:12x3:flange");
        first("Tr30x6 round steel nut", "trnut:30x6:round");
        first("bronze trapezoidal nut tr24x5", "trnut:24x5:flange");
        first("10mm lead screw nut", "trnut:10x2:flange");
        first("T10x2 brass nut", "trnut:10x2:flange");
        first("Tr20x8 P4 nut", "trnut:20x8:flange");
        first("sechskantmutter trapezgewinde tr 16x4", "trnut:16x4:hex");
        assert!(ids("trapezoidal hex nut").iter().all(|i| i.starts_with("trnut:") && i.ends_with(":hex")), "{:?}", ids("trapezoidal hex nut"));
        for q in ["M16 nut", "hex nut", "T20 nut slot", "T8 nut", "round nut"] { assert!(!ids(q).iter().any(|i| i.starts_with("trnut:")), "{q}: {:?}", ids(q)); }
    }

    #[test]
    fn acme_screws_are_found() {
        first("1/2-10 acme rod 36 inch", "acme:1/2-10:36");
        first("1/2-10 ACME lead screw x 24\"", "acme:1/2-10:24");
        first("acme rod", "acme:1/2-10:36");
        first("ACME threaded rod 3/4-6 6 ft", "acme:3/4-6:72");
        first("3/8-12 acme screw", "acme:3/8-12:36");
        first("3/8\"-12 acme 12\"", "acme:3/8-12:12");
        first("1-5 acme 3ft", "acme:1-5:36");
        first("1 inch acme lead screw", "acme:1-5:36");
        first("1/4 acme rod 18in", "acme:1/4-16:18");
        first("5/8-8 x 40", "acme:5/8-8:40");
        first("1-1/2-4 acme screw", "acme:1-1/2-4:36");
        first("1/2-10 acme 300mm", "acme:1/2-10:11.811");
        first("acme rod 8mm", "t8:8:300");
        first("8mm lead screw 12 inch", "t8:8:304.8");
        assert!(!ids("1/2-10 acme lead screw 36").iter().any(|i| i.starts_with("t")), "{:?}", ids("1/2-10 acme lead screw 36"));
        for q in ["1/2-13 bolt", "1-5", "1/4-20 x 1", "1/2 inch rod", "acme anvil 1/2-13 nut"] { assert!(!ids(q).iter().any(|i| i.starts_with("acme:")), "{q}: {:?}", ids(q)); }
    }

    #[test]
    fn acme_nuts_are_found() {
        first("1/2-10 acme hex nut", "acmenut:1/2-10:hex");
        first("acme nut", "acmenut:1/2-10:hex");
        first("3/4-6 acme flange nut", "acmenut:3/4-6:flange");
        first("bronze acme nut 1-5", "acmenut:1-5:flange");
        first("1/2-10 nut", "acmenut:1/2-10:hex");
        first("3/8 acme lead screw nut", "acmenut:3/8-12:hex");
        first("acme flange nut", "acmenut:1/2-10:flange");
        for q in ["1/2-13 nut", "1/4-20 hex nut", "T8 nut", "hex nut"] { assert!(!ids(q).iter().any(|i| i.starts_with("acmenut:")), "{q}: {:?}", ids(q)); }
    }
}
