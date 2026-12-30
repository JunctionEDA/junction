//! Lead screws: trapezoidal and ACME screws and the nuts that run on them.
//!
//!   t8       T8 (Tr8) screws of printers and small machines: lead 8, 4 or 2 mm, any length
//!
//! A screw stands on Z = 0 with its axis on Z.
//!
//! Dimensions: trapezoidal threads ISO 2904 / DIN 103.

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
        Opt { label: "Lead", values: T8.iter().map(|(l, n)| (num(*l), format!("{} mm ({})", num(*l), starts_text(*n)))).collect(), free: None },
        Opt::nums("Length", T8_LENGTHS, "mm").free(SHORTEST, LONGEST, "mm"),
    ]
}

pub static FAMILIES: &[Family] = &[
    Family {
        key: "t8", name: "T8 lead screws (Tr8)", group: "Linear motion", kind: "Lead screws", standard: "", words: "t8 tr8 t8x8 t8x4 t8x2 tr8x8 tr8x2 8mm lead screw leadscrew trapezoidal acme threaded rod spindle z axis 3d printer",
        options: t8_options, find: t8_find, part: t8_part, samples: &[&["8", "100"], &["2", "300"], &["4", "550"], &["8", "1000"]],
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
        assert_eq!(ids("T8x8 lead screw, 300 mm")[0], "t8:8:300");
        assert_eq!(ids("T8 400mm"), ["t8:8:400", "t8:2:400", "t8:4:400"]);
        for q in ["T8 torx driver", "T8 coupler", "KP08 bearing", "ball screw", "T8 lamp"] { assert!(!ids(q).iter().any(|i| i.starts_with("t8:")), "{q}: {:?}", ids(q)); }
    }
}
