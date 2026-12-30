//! Screw threads: the sizes, metric (ISO 261) and inch (ASME B1.1), how one is written in an id, a title and a
//! search, and the lengths screws are made in.  Shared by the families of fasteners and by every part that has a
//! threaded hole or stud.
//!
//! A thread is not cut into a drawn part: a bolt's shank and the hole it goes into are both drawn at the thread's
//! nominal diameter, so a screw fills its nut exactly and an interference check finds no overlap.

use super::num;

#[derive(Debug, Clone, PartialEq)]
pub struct Thread {
    /// as it stands in an id and a title: "M5", "M10x1.25", "1/4-20", "#8-32"
    pub name: String,
    /// the size alone: "M5", "M10", "1/4", "#8"
    pub size: &'static str,
    /// nominal diameter and pitch, millimetres
    pub d: f64,
    pub pitch: f64,
    pub inch: bool,
    /// the coarse thread of its size
    pub coarse: bool,
}

/// size, nominal diameter, coarse pitch, fine pitches
pub static METRIC: &[(&str, f64, f64, &[f64])] = &[
    ("M1", 1.0, 0.25, &[]), ("M1.2", 1.2, 0.25, &[]), ("M1.4", 1.4, 0.3, &[]), ("M1.6", 1.6, 0.35, &[]), ("M2", 2.0, 0.4, &[]), ("M2.5", 2.5, 0.45, &[]),
    ("M3", 3.0, 0.5, &[]), ("M3.5", 3.5, 0.6, &[]), ("M4", 4.0, 0.7, &[0.5]), ("M5", 5.0, 0.8, &[0.5]), ("M6", 6.0, 1.0, &[0.75]), ("M7", 7.0, 1.0, &[]), ("M8", 8.0, 1.25, &[1.0]),
    ("M10", 10.0, 1.5, &[1.25, 1.0]), ("M12", 12.0, 1.75, &[1.5, 1.25, 1.0]), ("M14", 14.0, 2.0, &[1.5]), ("M16", 16.0, 2.0, &[1.5]), ("M18", 18.0, 2.5, &[1.5]), ("M20", 20.0, 2.5, &[1.5]),
    ("M22", 22.0, 2.5, &[1.5]), ("M24", 24.0, 3.0, &[2.0]), ("M27", 27.0, 3.0, &[2.0]), ("M30", 30.0, 3.5, &[2.0]), ("M33", 33.0, 3.5, &[2.0]), ("M36", 36.0, 4.0, &[3.0]), ("M39", 39.0, 4.0, &[3.0]),
    ("M42", 42.0, 4.5, &[3.0]), ("M45", 45.0, 4.5, &[3.0]), ("M48", 48.0, 5.0, &[3.0]), ("M52", 52.0, 5.0, &[3.0]), ("M56", 56.0, 5.5, &[4.0]), ("M60", 60.0, 5.5, &[4.0]), ("M64", 64.0, 6.0, &[4.0]),
];
/// size, nominal diameter in inches, threads per inch: coarse, then fine
pub static INCH: &[(&str, f64, &[&str])] = &[
    ("#0", 0.060, &["80"]), ("#1", 0.073, &["64", "72"]), ("#2", 0.086, &["56", "64"]), ("#3", 0.099, &["48", "56"]), ("#4", 0.112, &["40", "48"]), ("#5", 0.125, &["40", "44"]),
    ("#6", 0.138, &["32", "40"]), ("#8", 0.164, &["32", "36"]), ("#10", 0.190, &["24", "32"]), ("#12", 0.216, &["24", "28"]),
    ("1/4", 0.25, &["20", "28"]), ("5/16", 0.3125, &["18", "24"]), ("3/8", 0.375, &["16", "24"]), ("7/16", 0.4375, &["14", "20"]), ("1/2", 0.5, &["13", "20"]), ("9/16", 0.5625, &["12", "18"]),
    ("5/8", 0.625, &["11", "18"]), ("3/4", 0.75, &["10", "16"]), ("7/8", 0.875, &["9", "14"]), ("1", 1.0, &["8", "12", "14"]), ("1-1/8", 1.125, &["7", "12"]), ("1-1/4", 1.25, &["7", "12"]),
    ("1-3/8", 1.375, &["6", "12"]), ("1-1/2", 1.5, &["6", "12"]), ("1-3/4", 1.75, &["5"]), ("2", 2.0, &["4.5"]),
];
/// Lengths metric screws are made in (ISO 888), millimetres.
pub static LENGTHS: &[f64] = &[2.0, 2.5, 3.0, 4.0, 5.0, 6.0, 8.0, 10.0, 12.0, 14.0, 16.0, 18.0, 20.0, 22.0, 25.0, 28.0, 30.0, 35.0, 40.0, 45.0, 50.0, 55.0, 60.0, 65.0, 70.0, 75.0, 80.0, 90.0, 100.0, 110.0, 120.0, 130.0, 140.0, 150.0, 160.0, 180.0, 200.0, 220.0, 240.0, 260.0, 280.0, 300.0];
/// Lengths inch screws are made in, inches.
pub static LENGTHS_IN: &[f64] = &[0.125, 0.1875, 0.25, 0.3125, 0.375, 0.4375, 0.5, 0.5625, 0.625, 0.75, 0.875, 1.0, 1.125, 1.25, 1.375, 1.5, 1.75, 2.0, 2.25, 2.5, 2.75, 3.0, 3.25, 3.5, 3.75, 4.0, 4.5, 5.0, 5.5, 6.0, 7.0, 8.0, 9.0, 10.0, 12.0];

fn metric(row: &'static (&'static str, f64, f64, &'static [f64]), pitch: Option<f64>) -> Option<Thread> {
    let &(size, d, coarse, fine) = row;
    match pitch {
        None => Some(Thread { name: size.into(), size, d, pitch: coarse, inch: false, coarse: true }),
        Some(p) if (p - coarse).abs() < 1e-9 => metric(row, None),
        Some(p) => fine.contains(&p).then(|| Thread { name: format!("{size}x{}", num(p)), size, d, pitch: p, inch: false, coarse: false }),
    }
}
fn inch(row: &'static (&'static str, f64, &'static [&'static str]), tpi: Option<&str>) -> Option<Thread> {
    let &(size, d, all) = row;
    let tpi = match tpi { None => all[0], Some(t) => all.iter().copied().find(|a| *a == t)? };
    Some(Thread { name: format!("{size}-{tpi}"), size, d: d * 25.4, pitch: 25.4 / tpi.parse::<f64>().ok()?, inch: true, coarse: tpi == all[0] })
}

/// The thread an id's value names: "M5", "M10x1.25", "1/4-20", "#8-32", "1-1/8-7".  Written in one way only, so a part has one id.
pub fn thread(name: &str) -> Option<Thread> {
    let t = if name.starts_with('M') {
        let (size, pitch) = name.split_once('x').map(|(a, b)| (a, Some(b))).unwrap_or((name, None));
        metric(METRIC.iter().find(|m| m.0 == size)?, match pitch { None => None, Some(p) => Some(p.parse().ok()?) })
    } else {
        let (size, tpi) = name.rsplit_once('-')?;
        inch(INCH.iter().find(|i| i.0 == size)?, Some(tpi))
    }?;
    (t.name == name).then_some(t)
}
/// Every thread of `sizes`, coarse first and then fine when `fine`: the values of a "Size" choice.
pub fn threads(sizes: &[&str], fine: bool) -> Vec<Thread> {
    let mut out = Vec::new();
    for s in sizes {
        if let Some(m) = METRIC.iter().find(|m| m.0 == *s) { out.extend(metric(m, None)); if fine { out.extend(m.3.iter().filter_map(|p| metric(m, Some(*p)))); } }
        if let Some(i) = INCH.iter().find(|i| i.0 == *s) { for (n, t) in i.2.iter().enumerate() { if n == 0 || fine { out.extend(inch(i, Some(t))); } } }
    }
    out
}

/// 1.75 → "1-3/4", 0.5 → "1/2", 2 → "2"; to the 64th, else the decimal.
pub fn inch_text(v: f64) -> String {
    let n = (v * 64.0).round();
    if (v * 64.0 - n).abs() > 1e-6 { return num(v); }
    let (whole, mut a, mut b) = ((n as i64) / 64, (n as i64) % 64, 64);
    if a == 0 { return whole.to_string(); }
    while a % 2 == 0 { a /= 2; b /= 2; }
    if whole == 0 { format!("{a}/{b}") } else { format!("{whole}-{a}/{b}") }
}
/// "3/4", "1-3/4", "1.5", "2" → inches
pub fn inch_value(s: &str) -> Option<f64> {
    let plain = |s: &str| -> Option<f64> { (!s.is_empty() && s.chars().all(|c| c.is_ascii_digit() || c == '.')).then(|| s.parse().ok()).flatten() };
    let frac = |f: &str| -> Option<f64> { let (a, b) = f.split_once('/')?; let (a, b) = (plain(a)?, plain(b)?); (b > 0.0).then_some(a / b) };
    if let Some(v) = plain(s) { return Some(v); }
    if let Some((w, f)) = s.split_once('-') { if let (Some(w), Some(f)) = (plain(w), frac(f)) { return Some(w + f); } }
    frac(s)
}

/// A length of a part as it stands in an id: "20" is millimetres, "1.75in" inches.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Length { pub mm: f64, pub inch: bool }
impl Length {
    pub fn mm(v: f64) -> Length { Length { mm: v, inch: false } }
    pub fn inches(v: f64) -> Length { Length { mm: v * 25.4, inch: true } }
    /// From an id's value; written in one way only.
    pub fn parse(s: &str) -> Option<Length> {
        let l = match s.strip_suffix("in") { Some(v) => Length::inches(v.parse().ok()?), None => Length::mm(s.parse().ok()?) };
        (l.mm.is_finite() && l.mm > 0.0 && l.id() == s).then_some(l)
    }
    pub fn id(&self) -> String { if self.inch { format!("{}in", num(self.mm / 25.4)) } else { num(self.mm) } }
    /// for a title: "20", "1-3/4"
    pub fn text(&self) -> String { if self.inch { inch_text(self.mm / 25.4) } else { num(self.mm) } }
    /// for a description: "20 mm", `1-3/4"`
    pub fn label(&self) -> String { if self.inch { format!("{}\"", self.text()) } else { format!("{} mm", self.text()) } }
}

/// The thread and the length a query names: "m5x20", "M5 x 0.8 x 20", "1/4-20 x 1-3/4", "#8-32 x 1/2", `1/4" x 1"`,
/// "m8 bolt 40mm long".  The length is in the thread's own unit unless the query says otherwise.
#[derive(Debug, Clone, PartialEq)]
pub struct Asked { pub thread: Thread, pub length: Option<Length> }

/// Read from a query's words (see `Query::screw`).
pub fn asked(words: &[String]) -> Option<Asked> {
    let unc = words.iter().any(|w| w == "unc" || w == "unf" || w == "tpi");
    for (i, w) in words.iter().enumerate() {
        let mut next = i + 1;
        let mut t = None;
        if let Some(rest) = w.strip_prefix('m').filter(|r| r.starts_with(|c: char| c.is_ascii_digit())) {
            let (size, pitch) = rest.split_once('-').map(|(a, b)| (a, Some(b))).unwrap_or((rest, None));
            let Some(row) = METRIC.iter().find(|m| m.0[1..] == *size) else { continue };
            t = metric(row, pitch.and_then(|p| p.parse().ok()));
            // "m5 x 0.8", "m10 x 1.25 x 40": a pitch, not a length
            if words.get(next).map(String::as_str) == Some("x") {
                if let Some(p) = words.get(next + 1).and_then(|v| v.parse::<f64>().ok()) {
                    let is_pitch = (p - row.2).abs() < 1e-9 || row.3.contains(&p);
                    let more = words.get(next + 2).map(String::as_str) == Some("x");
                    if is_pitch && (more || p < row.1 * 0.5) { t = metric(row, Some(p)); next += 2; }
                }
            }
        } else {
            // "1/4-20", "#8-32", "8-32", "10-24", "1/4in-20", and "1/4in", "#8" alone
            let bare = w.replace("in-", "-");
            if let Some((size, tpi)) = bare.rsplit_once('-') {
                let named = if size.starts_with('#') || size.contains('/') || size.len() > 2 { size.to_string() } else if INCH.iter().any(|r| r.0 == size && r.2.contains(&tpi)) { size.to_string() } else { format!("#{size}") };
                if let Some(row) = INCH.iter().find(|r| r.0 == named) { t = inch(row, Some(tpi)); }
            }
            if t.is_none() {
                let size = w.strip_suffix("in").unwrap_or(w);
                if w.starts_with('#') || size.contains('/') || (unc && size.parse::<f64>().is_ok()) {
                    if let Some(row) = INCH.iter().find(|r| r.0 == size) {
                        t = inch(row, None);
                        if words.iter().any(|w| w == "unf") { t = row.2.get(1).and_then(|f| inch(row, Some(f))).or(t); }
                    }
                }
            }
        }
        let Some(t) = t else { continue };
        // the length: after an x, or else a number on its own further on ("m8 bolt 40 long")
        let length = if words.get(next).map(String::as_str) == Some("x") { length_at(words, next + 1, t.inch) } else { None };
        let length = length.or_else(|| (0..words.len()).filter(|j| *j != i && *j >= next).find_map(|j| length_at(words, j, t.inch)));
        return Some(Asked { thread: t, length });
    }
    None
}
fn length_at(words: &[String], at: usize, inch: bool) -> Option<Length> {
    let w = words.get(at)?;
    if let Some(v) = w.strip_suffix("in").and_then(inch_value) { return Some(Length::inches(v)); }
    let v = inch_value(w)?;
    if v <= 0.0 { return None; }
    // "1 3/4": a whole number of inches and then a fraction
    if inch || w.contains('/') {
        if let (Ok(_), Some(f)) = (w.parse::<u32>(), words.get(at + 1).filter(|f| f.contains('/')).and_then(|f| inch_value(f.trim_end_matches("in")))) { return Some(Length::inches(v + f)); }
        return Some(Length::inches(v));
    }
    Some(Length::mm(v))
}

#[cfg(test)]
mod tests {
    use super::super::Query;
    use super::*;
    fn read(q: &str) -> Option<(String, Option<String>)> { Query::new(q).screw().map(|a| (a.thread.name, a.length.map(|l| l.id()))) }
    fn is(q: &str, t: &str, l: &str) { assert_eq!(read(q), Some((t.to_string(), (!l.is_empty()).then(|| l.to_string()))), "{q}"); }

    #[test]
    fn screws_are_read() {
        is("M5x20", "M5", "20");
        is("m5 x 20mm socket head", "M5", "20");
        is("M5 x 0.8 x 20", "M5", "20");
        is("M5x0.8", "M5", "");
        is("m6x1x30 button head", "M6", "30");
        is("M10x1.25x40 hex bolt", "M10x1.25", "40");
        is("M10-1.25 nut", "M10x1.25", "");
        is("M3×8", "M3", "8");
        is("m8 bolt 40 mm long", "M8", "40");
        is("M2.5 nut", "M2.5", "");
        is("ISO 4762 M4x12", "M4", "12");
        is("1/4-20 x 1-3/4", "1/4-20", "1.75in");
        is("1/4\"-20 x 1-3/4\" socket head cap screw", "1/4-20", "1.75in");
        is("1/4-28 x 1 3/4 shcs", "1/4-28", "1.75in");
        is("#8-32 x 1/2 button head", "#8-32", "0.5in");
        is("10-32x3/4 flat head", "#10-32", "0.75in");
        is("8-32 nut", "#8-32", "");
        is("1/4\" hex bolt 2 inch", "1/4-20", "2in");
        is("3/8 unf nut", "3/8-24", "");
        is("1-8 unc bolt x 4", "1-8", "4in");
        is("#10 washer", "#10-24", "");
        assert_eq!(read("608 bearing"), None);
        assert_eq!(read("20x20 extrusion 300mm"), None);
        assert_eq!(read("M99 nut"), None);
    }
    #[test]
    fn threads_have_one_name() {
        for t in ["M5", "M10x1.25", "1/4-20", "#8-32", "1-1/8-7", "2-4.5"] { assert_eq!(thread(t).unwrap().name, t); }
        for t in ["M5x0.8", "m5", "M99", "1/4", "1/4-99", "", "M", "#8"] { assert!(thread(t).is_none(), "{t}"); }
        assert_eq!(inch_text(1.75), "1-3/4");
        assert_eq!(inch_text(0.0625), "1/16");
        assert_eq!(Length::parse("1.75in").unwrap().text(), "1-3/4");
        assert_eq!(Length::parse("20").unwrap().id(), "20");
        for l in ["0", "-3", "20.0", "x", "", "1.750in"] { assert!(Length::parse(l).is_none(), "{l}"); }
        assert_eq!(threads(&["M10", "1/4"], true).iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), ["M10", "M10x1.25", "M10x1", "1/4-20", "1/4-28"]);
    }
}
