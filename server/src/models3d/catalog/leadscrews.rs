//! Lead screws: trapezoidal and ACME screws and the nuts that run on them.
//!
//!   t8       T8 (Tr8) screws of printers and small machines: lead 8, 4 or 2 mm, any length
//!   t8nut    the brass flange nut of a T8 screw, plain or with a spring that takes up the play
//!   t8block  the aluminium block that a T8 flange nut is screwed into
//!
//! A screw stands on Z = 0 with its axis on Z.  A flange nut is bolted against Z = 0: its flange lies on the plate
//! and its body goes down through the plate's hole.  A block stands on Z = 0 and its screw runs along Y.  A nut's
//! bore is the screw's outside diameter, so that a screw fills its nut and the two do not overlap.
//!
//! Dimensions: trapezoidal threads ISO 2904 / DIN 103.  T8 nut: https://www.zyltech.com (flange, holes) and
//! https://abra-electronics.com; block: https://ifuturetech.org and https://flyrobo.in (outside, M4 and M3 holes).

use super::draw::*;
use super::{found, num, value, Family, Found, Opt, Part, Query, EXACT, NAMED, SIZED};

// ------------------------------------------------------------------ a threaded rod

/// Faces a screw may have, near enough: what keeps an assembly of them light.
const FACES: f64 = 500.0;

/// A screw of diameter `dia` and thread pitch `pitch`, `length` long, standing on Z = 0, and what its note says of the
/// thread.  A thread is not cut (helical faces take the kernel a minute at 300 mm): it is shown as rings.  Up to 125
/// of them are grooves, half a pitch deep and a little over half of it wide, so that the screw also weighs what it
/// should; they stand at the thread's pitch, or up to twice as far apart when that is what it takes.  A longer screw
/// has lines round its outside instead, at the pitch.  Every face is a cylinder on the axis or a flat square to it, so
/// a mate takes the axis from wherever it is picked, and the outside is the full diameter.
fn rod(dia: f64, pitch: f64, length: f64) -> (Draw, &'static str) {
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
    let mut d = if grooved { Draw::new("stainless-steel") } else { Draw::mixed("Stainless steel, threaded rod", 8.0 * ((dia - pitch / 2.0) / dia).powi(2), "#b4b8bd") };
    d.turn("body", "Screw", Op::New, Axis::Z, [0.0; 3], &outline);
    let how = match (grooved, gap > pitch * 1.01) {
        (true, false) => "The thread is shown as rings at its pitch, not as a helix",
        (true, true) => "The thread is shown as rings, a little further apart than its pitch, not as a helix",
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
const LEAD: &[&str] = &["lead screw", "leadscrew", "lead rod", "trapezoidal", "trapezoid", "trapeze screw", "trapezgewinde", "trapezgewindespindel", "trapezspindel", "acme", "power screw"];
/// A query with one of these is about something that goes with a screw, or about something else that is called T8.
const NOT_A_SCREW: &[&str] = &["nut", "leadnut", "coupler", "coupling", "bearing", "block", "bracket", "housing", "seat", "support", "mount", "holder", "ball screw", "ballscrew", "torx", "driver", "screwdriver", "bit", "stepper", "motor", "actuator", "pulley", "knob", "wheel", "tube", "lamp", "light"];

/// What a query says about a metric screw: "T8", "tr8*8 400mm", "Tr 16 x 4", "10x2 lead screw", "T8 lead 2mm", "leadscrew 500".
#[derive(Default, Debug)]
struct Ask {
    /// the diameter, and whether it was said as a designation ("T8", "Tr16")
    dia: Option<f64>, named: bool,
    lead: Option<f64>, length: Option<f64>,
}

/// `dias`: the diameters a plain number may be.
fn ask(q: &Query, dias: &[f64]) -> Ask {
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
    let head = head.or_else(|| (0..w.len()).find_map(|i| plain(&w[i]).filter(|v| dias.contains(v) && w.get(i + 1).is_some_and(|x| x == "x")).map(|v| (i, v, None))));
    if let Some((i, v, lead)) = head {
        a.dia = Some(v); a.lead = lead; used[i] = true;
        let mut j = i + 1;
        while w.get(j).is_some_and(|x| x == "x") {
            let Some(v) = w.get(j + 1).and_then(|n| n.split('p').next().and_then(|n| n.parse::<f64>().ok())) else { break };
            used[j + 1] = true;
            if v > 40.0 { a.length = a.length.or(Some(v)); } else { a.lead = Some(v); }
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
    }
    // "lead 8", "8mm lead", but not "300mm lead screw"; a pitch is passed over (T8 has 2 mm whatever its lead)
    for i in 0..w.len() {
        if !matches!(w[i].as_str(), "lead" | "pitch") || w.get(i + 1).is_some_and(|n| n.starts_with("screw") || n == "rod" || n == "nut") { continue; }
        let Some(j) = i.checked_sub(1).filter(|j| !used[*j] && plain(&w[*j]).is_some()).or_else(|| Some(i + 1).filter(|j| w.get(*j).and_then(plain).is_some() && !used[*j])) else { continue };
        used[j] = true;
        if w[i] == "lead" { a.lead = plain(&w[j]); }
    }
    for (i, n) in w.iter().enumerate() {
        if used[i] { continue; }
        let Some(v) = plain(n) else { continue };
        if a.dia.is_none() && dias.contains(&v) { a.dia = Some(v); } else if v > 40.0 { a.length = a.length.or(Some(v)); } else { a.lead = a.lead.or(Some(v)); }
    }
    a.length = a.length.or_else(|| q.inches().iter().find(|v| **v >= 2.0).map(|v| v * 25.4));
    a
}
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
    let (mut d, how) = rod(8.0, 2.0, length);
    d.picture(screw_picture(8.0, lead));
    Some(Part {
        title: format!("T8x{} lead screw, {} mm", num(lead), num(length)),
        description: format!("Trapezoidal lead screw Tr8x{}{}: 8 mm outside diameter, {} mm of travel per turn ({}, 2 mm pitch), {} mm long, stainless steel", num(lead), if n > 1.0 { " (P2)" } else { "" }, num(lead), starts_text(n), num(length)),
        note: format!("Drawn by Junction. The outside diameter and the length are exact. {how}, so that the part stays light."),
        draw: d,
    })
}

fn t8_find(q: &Query) -> Vec<Found> {
    let kit = q.any(&["with nut", "with brass nut", "and nut", "with flange nut", "with copper nut"]);
    if q.any(NOT_A_SCREW) && !kit { return Vec::new(); }
    let a = ask(q, METRIC);
    let t8 = a.named && a.dia == Some(8.0);
    if !t8 && !(q.any(LEAD) && !a.named && a.dia.is_none_or(|d| d == 8.0) && q.inches().iter().all(|v| *v >= 2.0)) { return Vec::new(); }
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

/// The diameters of the metric screws drawn here.
const METRIC: &[f64] = &[8.0, 10.0, 12.0, 14.0, 16.0, 20.0, 24.0, 30.0];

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
const NUT: &[&str] = &["nut", "leadnut", "anti backlash", "antibacklash", "backlash"];
/// What such a nut is held in: a query with one of these is about that.
const BLOCK: &[&str] = &["block", "bracket", "housing", "seat", "holder", "mount", "conversion"];
/// Nuts of another kind that a "T8 nut" or an "8 mm nut" might also be, and things that have a nut.
const NOT_THIS_NUT: &[&str] = &["slot", "tslot", "t slot", "v slot", "hammer", "drop in", "roll in", "spring nut", "extrusion", "profile", "lock nut", "locknut", "nyloc", "wing", "cap nut", "acorn", "jam", "coupling", "coupler", "bearing", "ball screw", "ballscrew", "ball nut", "ballnut", "torx", "lamp", "light"];
const SPRUNG: &[&str] = &["anti backlash", "antibacklash", "backlash", "spring", "spring loaded", "preloaded", "zero play"];

fn t8nut_find(q: &Query) -> Vec<Found> {
    if !q.any(NUT) || q.any(BLOCK) || q.any(NOT_THIS_NUT) { return Vec::new(); }
    let a = ask(q, METRIC);
    let (t8, sprung) = (a.named && a.dia == Some(8.0), q.any(SPRUNG));
    if !t8 && !((q.any(LEAD) || q.any(&["lead nut", "leadnut", "backlash", "antibacklash"])) && !a.named && a.dia.is_none_or(|d| d == 8.0) && q.inches().is_empty()) { return Vec::new(); }
    let lead = a.lead.filter(|l| T8.iter().any(|t| t.0 == *l)).or_else(|| starts(q).and_then(|n| T8.iter().find(|t| t.1 == n)).map(|t| t.0));
    let score = match (t8, lead) { (true, Some(_)) => EXACT, (true, None) => SIZED, _ if a.dia.is_some() => SIZED, _ if q.has("acme") => NAMED - 10, _ => NAMED };
    let kinds: Vec<&str> = if sprung { vec!["antibacklash"] } else { T8_NUTS.iter().map(|k| k.0).collect() };
    kinds.iter().flat_map(|k| T8.iter().filter(|t| lead.is_none_or(|l| l == t.0)).map(move |t| found(if *k == "antibacklash" && !sprung { score - 5 } else { score }, &[&num(t.0), k]))).collect()
}

fn t8_leads() -> Opt { Opt { label: "Lead", values: T8.iter().map(|(l, n)| (num(*l), format!("{} mm ({})", num(*l), starts_text(*n)))).collect(), free: None } }
fn t8nut_options(_: &[&str]) -> Vec<Opt> { vec![t8_leads(), Opt { label: "Type", values: T8_NUTS.iter().map(|(k, t)| (k.to_string(), t.to_string())).collect(), free: None }] }

// ------------------------------------------------------------------ T8 nut housing

static T8_BLOCKS: &[(&str, &str)] = &[("housing", "Housing for the flange nut, 34 × 30 × 28 mm")];

fn t8block_part(args: &[&str]) -> Option<Part> {
    let [kind] = args else { return None };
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
    if !q.any(BLOCK) || q.any(&["bearing", "pillow", "ball screw", "ballscrew", "ball nut", "sfu", "sfk", "coupler", "coupling", "motor", "stepper", "lamp", "light", "led", "tube", "rail", "torx", "bit", "slot", "acme"]) { return Vec::new(); }
    let a = ask(q, METRIC);
    let t8 = a.dia == Some(8.0) && (a.named || q.any(LEAD));
    if (a.dia.is_some() && !t8) || q.inches().iter().any(|v| *v < 2.0) { return Vec::new(); }
    let nut = q.any(NUT);
    let score = match (t8, nut) {
        (true, true) => EXACT,
        (true, false) => SIZED,
        (false, true) if q.any(LEAD) || q.any(&["nut housing", "nut block", "nut bracket", "nut seat", "nut holder", "nut mount", "backlash", "leadnut"]) => NAMED,
        (false, false) if q.any(LEAD) => NAMED - 10,
        _ => return Vec::new(),
    };
    T8_BLOCKS.iter().map(|b| found(score, &[b.0])).collect()
}
fn t8block_options(_: &[&str]) -> Vec<Opt> { vec![Opt { label: "Type", values: T8_BLOCKS.iter().map(|(k, t)| (k.to_string(), t.to_string())).collect(), free: None }] }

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
        key: "t8block", name: "T8 nut housing block", group: "Linear motion", kind: "Lead screws", standard: "", words: "t8 tr8 nut housing bracket block seat holder mount conversion aluminium aluminum lead screw leadscrew trapezoidal flange nut 3d printer cnc",
        options: t8block_options, find: t8block_find, part: t8block_part, samples: &[&["housing"]],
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
        for q in ["T8 torx driver", "T8 coupler", "KP08 bearing", "ball screw", "T8 lamp"] { assert!(!ids(q).iter().any(|i| i.starts_with("t8:")), "{q}: {:?}", ids(q)); }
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
        for q in ["KP08 bearing block", "T8 lamp holder", "pillow block", "bracket", "ball screw nut housing", "motor mount"] { assert!(!ids(q).iter().any(|i| i.starts_with("t8block:")), "{q}: {:?}", ids(q)); }
    }
}
