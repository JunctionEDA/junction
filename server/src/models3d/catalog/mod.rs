//! The catalogue of standard parts beyond the fasteners of `standard.rs`: bearing units, pulleys, lead screws,
//! motors, extrusions and the rest of what a machine is built from, drawn from their standard's (or their
//! usual maker's) dimensions.
//!
//! One file per family group, each with a list of `Family`.  A family knows which words name it (`find`), what
//! can be chosen about it (`options`, for the picker) and how a part of it is drawn (`part`).  A part's id is
//! the family's key and the chosen values: `ucp:205`, `nema:17:48`, `t8:8:300`.
//!
//! To add a family: write it in a file of its own beside this one, add its `FAMILIES` to `families()`, and
//! write its fixtures (see `tests::fixtures_are_current`), which the kernel test then builds
//! (static/tests/models3d-catalog.test.js).

pub mod draw;
pub mod threads;

pub mod ball_bearings;
pub mod ballscrews;
pub mod bearing_units;
pub mod boards;
pub mod chains;
pub mod couplings;
pub mod dc_motors;
pub mod electrical;
pub mod extrusions;
pub mod fans_power;
pub mod feet_wheels;
pub mod frame_hardware;
pub mod gears;
pub mod handles;
pub mod inserts;
pub mod leadscrews;
pub mod linear_rails;
pub mod linear_shafts;
pub mod modules;
pub mod nuts;
pub mod pins_rings;
pub mod plumbing;
pub mod pneumatics;
pub mod printer;
pub mod roller_bearings;
pub mod screws_inch;
pub mod screws_metric;
pub mod servos;
pub mod springs_seals;
pub mod steppers;
pub mod stock;
pub mod timing;
pub mod turntables;
pub mod washers;

use serde_json::{json, Value};

use draw::Draw;

/// One part, drawn.
pub struct Part {
    /// What it is called in a bill of materials and what its file in the project is named by: short, and no
    /// other part's.  "UCP205 pillow block bearing"
    pub title: String,
    /// One line: what it is, with the sizes somebody checks ("25 mm bore, 36.5 mm centre height, holes 105 mm apart").
    pub description: String,
    /// What the drawing leaves out or is not certain of, for whoever places it.
    pub note: String,
    pub draw: Draw,
}

/// One thing to choose about a part of a family.
pub struct Opt {
    /// "Size", "Length", "Bore"
    pub label: &'static str,
    /// the values to choose from, as they stand in the id, and how each is shown ("5" → "5 mm")
    pub values: Vec<(String, String)>,
    /// a number of one's own is taken too: the least, the most, and its unit
    pub free: Option<(f64, f64, &'static str)>,
}
impl Opt {
    pub fn of(label: &'static str, values: &[&str]) -> Opt { Opt { label, values: values.iter().map(|v| (v.to_string(), v.to_string())).collect(), free: None } }
    /// Numbers with a unit: `Opt::nums("Bore", &[5.0, 8.0], "mm")` shows "5 mm", "8 mm".
    pub fn nums(label: &'static str, values: &[f64], unit: &str) -> Opt { Opt { label, values: values.iter().map(|v| (num(*v), if unit.is_empty() { num(*v) } else { format!("{} {unit}", num(*v)) })).collect(), free: None } }
    pub fn free(mut self, min: f64, max: f64, unit: &'static str) -> Opt { self.free = Some((min, max, unit)); self }
}

/// A part a query names, and how surely.
pub struct Found { pub args: Vec<String>, pub score: u8 }
/// The designation itself was typed ("UCP205", "608"), or every choice was said.
pub const EXACT: u8 = 90;
/// The family was named and some of its sizes ("NEMA 17 stepper").
pub const SIZED: u8 = 70;
/// Only the family was named ("lazy susan"): its usual sizes.
pub const NAMED: u8 = 50;
pub fn found(score: u8, args: &[&str]) -> Found { Found { args: args.iter().map(|a| a.to_string()).collect(), score } }

pub struct Family {
    /// what its ids begin with; never changed once parts were placed with it
    pub key: &'static str,
    /// "Pillow block bearings"
    pub name: &'static str,
    /// the heading it is listed under: one of GROUPS
    pub group: &'static str,
    /// the heading within the group: "Screws and bolts", "Nuts", "Pillow blocks"
    pub kind: &'static str,
    /// the standard it is drawn to, if one ("ISO 4762", "DIN 985", "ASME B18.3")
    pub standard: &'static str,
    /// words people type for it, for a search that asks whether a result is what was asked for
    pub words: &'static str,
    /// The choices, in the order of the id's values, given the values chosen so far (a list may depend on an earlier one).
    pub options: fn(&[&str]) -> Vec<Opt>,
    /// The parts a query names, the likeliest first; none when it is about something else.
    pub find: fn(&Query) -> Vec<Found>,
    /// The part with these values; None when there is no such part.
    pub part: fn(&[&str]) -> Option<Part>,
    /// ids' values the kernel test builds: the smallest, the largest and one of each shape
    pub samples: &'static [&'static [&'static str]],
}

/// The headings of the catalogue, in order.
pub const GROUPS: &[&str] = &["Fasteners", "Bearings", "Linear motion", "Power transmission", "Motors and actuators", "Extrusions and framing", "Electronics", "Hardware", "Pneumatics and plumbing", "3D printers and CNC"];

pub fn families() -> impl Iterator<Item = &'static Family> {
    // In this order a search lists what it is equally sure of, and the picker its families.
    [
        screws_metric::FAMILIES, screws_inch::FAMILIES, nuts::FAMILIES, washers::FAMILIES, inserts::FAMILIES, pins_rings::FAMILIES,
        ball_bearings::FAMILIES, roller_bearings::FAMILIES, bearing_units::FAMILIES, turntables::FAMILIES,
        linear_rails::FAMILIES, linear_shafts::FAMILIES, leadscrews::FAMILIES, ballscrews::FAMILIES,
        timing::FAMILIES, gears::FAMILIES, chains::FAMILIES, couplings::FAMILIES,
        steppers::FAMILIES, servos::FAMILIES, dc_motors::FAMILIES,
        extrusions::FAMILIES, frame_hardware::FAMILIES, stock::FAMILIES,
        boards::FAMILIES, modules::FAMILIES, fans_power::FAMILIES, electrical::FAMILIES, printer::FAMILIES,
        handles::FAMILIES, feet_wheels::FAMILIES, springs_seals::FAMILIES, pneumatics::FAMILIES, plumbing::FAMILIES,
    ]
    .into_iter()
    .flatten()
}

/// 5 → "5", 6.35 → "6.35"
pub fn num(v: f64) -> String {
    let r = (v * 1000.0).round() / 1000.0;
    if (r - r.round()).abs() < 1e-9 { format!("{}", r.round() as i64) } else { format!("{r}") }
}
/// A value of an id as a number within a range.
pub fn value(s: &str, min: f64, max: f64) -> Option<f64> { s.parse::<f64>().ok().filter(|v| v.is_finite() && *v >= min && *v <= max && num(*v) == s) }

// ------------------------------------------------------------------ what was typed

/// A search, in lower case, with its words apart.
pub struct Query {
    /// the words joined by single spaces, one before and one after: " nema 17 stepper motor "
    text: String,
    pub words: Vec<String>,
}

impl Query {
    pub fn new(q: &str) -> Query {
        let c: Vec<char> = q.to_lowercase().chars().map(|c| match c { '×' | '*' => 'x', '”' | '″' | '“' => '"', '’' | '′' | '‘' => '\'', '–' | '—' => '-', c => c }).collect();
        let digit = |i: usize| c.get(i).is_some_and(|c| c.is_ascii_digit());
        let mut t = String::with_capacity(q.len() + 8);
        for (i, &ch) in c.iter().enumerate() {
            let before = i > 0 && digit(i - 1);
            match ch {
                // 6' is six feet
                '\'' if before && !c.get(i + 1).is_some_and(|n| n.is_alphanumeric()) => t.push_str("ft"),
                // 4" is 4in
                '"' if before => { t.push_str("in"); if c.get(i + 1).is_some_and(|n| n.is_alphanumeric()) { t.push(' '); } }
                // a fraction keeps its stroke ("1/4-20"), other strokes part words
                '/' if before && digit(i + 1) => t.push('/'),
                // "42x42x48", "m5x20", "5 x 20", "1/4in x 1": the x stands alone between two sizes
                'x' if (before || (i > 0 && (c[i - 1] == '"' || c[i - 1] == ' ' || (i > 1 && c[i - 1] == 'm' && c[i - 2] == 'm')))) && c[i + 1..].iter().find(|n| **n != ' ').is_some_and(|n| n.is_ascii_digit() || *n == '.' || *n == '#') => t.push_str(" x "),
                '"' | '\'' | '⌀' | 'ø' | ',' | ';' | '(' | ')' | '[' | ']' | '/' | '_' | ':' | '|' => t.push(' '),
                ch => t.push(ch),
            }
        }
        let mut words: Vec<String> = Vec::new();
        for w in t.split_whitespace() {
            let w = w.trim_matches('.').trim_matches('-');
            let number = |s: &str| s.starts_with(|c: char| c.is_ascii_digit()) && threads::inch_value(s).is_some();
            // millimetres are what a plain number means; inches are written against theirs: "4 inch", "4-inch", "4in" are "4in"
            if matches!(w, "mm" | "millimeter" | "millimeters" | "millimetre" | "millimetres") && words.last().is_some_and(|l| number(l)) { continue; }
            // feet are written in inches: "6 ft", "6ft" are "72in"
            let feet = |n: &str| threads::inch_value(n).map(|v| format!("{}in", num(v * 12.0)));
            if matches!(w, "ft" | "foot" | "feet") { if let Some(l) = words.last_mut().filter(|l| number(l)) { if let Some(v) = feet(l) { *l = v; continue; } } }
            if let Some(v) = ["-foot", "feet", "foot", "-ft", "ft"].iter().find_map(|u| w.strip_suffix(u)).filter(|n| number(n)).and_then(feet) { words.push(v); continue; }
            if matches!(w, "in" | "inch" | "inches") { if let Some(l) = words.last_mut().filter(|l| number(l)) { l.push_str("in"); continue; } }
            if let Some(n) = ["-inches", "-inch", "inches", "inch", "-in"].iter().find_map(|u| w.strip_suffix(u)).filter(|n| number(n)) { words.push(format!("{n}in")); continue; }
            if let Some(n) = w.strip_suffix("mm").map(|n| n.trim_end_matches('-')).filter(|n| number(n)) { words.push(n.to_string()); continue; }
            if !w.is_empty() { words.push(w.to_string()); }
        }
        Query { text: format!(" {} ", words.join(" ")), words }
    }
    /// The whole words of `phrase`, side by side; a plural s is not looked at.  Hyphens and spaces are the same.
    pub fn has(&self, phrase: &str) -> bool {
        let t = self.text.replace('-', " ");
        let p = phrase.to_lowercase().replace('-', " ");
        t.contains(&format!(" {p} ")) || t.contains(&format!(" {p}s ")) || t.contains(&format!(" {p}es "))
    }
    pub fn any(&self, phrases: &[&str]) -> bool { phrases.iter().any(|p| self.has(p)) }
    /// One word that starts with `prefix` and what follows it: "ucp205" → "205" for "ucp"; also "ucp 205" and "ucp-205".
    pub fn after(&self, prefix: &str) -> Option<String> {
        for (i, w) in self.words.iter().enumerate() {
            let Some(rest) = w.strip_prefix(prefix) else { continue };
            let rest = rest.trim_start_matches('-');
            if !rest.is_empty() { if rest.starts_with(|c: char| c.is_ascii_digit()) { return Some(rest.to_string()); } continue; }
            if let Some(next) = self.words.get(i + 1) { if next.starts_with(|c: char| c.is_ascii_digit()) { return Some(next.clone()); } }
        }
        None
    }
    /// A number with one of these words: "20t", "20 teeth", "20-tooth", "bore 5", "5mm bore".  Give the units a
    /// number may carry itself (`units`: "t") and the words beside it (`beside`: "tooth", "teeth", "bore").
    pub fn number_with(&self, units: &[&str], beside: &[&str]) -> Option<f64> {
        let plain = |w: &str| w.parse::<f64>().ok();
        for (i, w) in self.words.iter().enumerate() {
            for u in units { if let Some(v) = w.strip_suffix(u).and_then(|n| plain(n.trim_end_matches('-'))) { return Some(v); } }
            for b in beside {
                if let Some(v) = w.strip_suffix(b).and_then(|n| plain(n.trim_end_matches('-'))) { return Some(v); }
                if !(w == b || w.strip_suffix('s').is_some_and(|s| s == *b)) { continue; }
                // the number before the word is its own ("5mm bore"), else the one after ("bore 5")
                if let Some(v) = i.checked_sub(1).and_then(|j| plain(&self.words[j])).or_else(|| self.words.get(i + 1).and_then(|n| plain(n))) { return Some(v); }
            }
        }
        None
    }
    /// Every plain number typed, in order, in millimetres ("300mm" is 300); not one inside a designation ("m5", "ucp205", "20t") nor one in inches.
    pub fn numbers(&self) -> Vec<f64> { self.words.iter().filter_map(|w| w.parse::<f64>().ok()).filter(|v| v.is_finite()).collect() }
    /// Every size typed in inches ("4 inch", `4"`, "1-1/2in"), in inches.
    pub fn inches(&self) -> Vec<f64> { self.words.iter().filter_map(|w| w.strip_suffix("in").and_then(threads::inch_value)).collect() }
    /// The screw thread named, and the length after it: "m5x20", "1/4-20 x 1-3/4".
    pub fn screw(&self) -> Option<threads::Asked> { threads::asked(&self.words) }
    /// A standard by its number: `q.standard("iso", "4762")` for "ISO 4762", "iso4762", "DIN EN ISO 4762".
    pub fn standard(&self, body: &str, number: &str) -> bool { self.words.iter().enumerate().any(|(i, w)| w.strip_prefix(body).is_some_and(|n| n.trim_start_matches('-') == number) || (w == body && self.words.get(i + 1).is_some_and(|n| n == number))) }
    pub fn text(&self) -> &str { &self.text }
}

// ------------------------------------------------------------------ parts by id

/// A part of the catalogue, by its id.
pub struct Item { pub id: String, pub family: &'static Family, pub part: Part }

pub fn id_of(f: &Family, args: &[String]) -> String { std::iter::once(f.key.to_string()).chain(args.iter().cloned()).collect::<Vec<_>>().join(":") }

pub fn item(id: &str) -> Option<Item> {
    let mut it = id.split(':');
    let key = it.next()?;
    let family = families().find(|f| f.key == key)?;
    let args: Vec<&str> = it.collect();
    if args.iter().any(|a| a.is_empty()) { return None; }
    let part = (family.part)(&args)?;
    Some(Item { id: id.to_string(), family, part })
}

/// The catalogue's parts a query names, the likeliest first, and how surely.
pub fn search(q: &str, limit: usize) -> Vec<(u8, Item)> {
    if let Some(i) = item(q.trim()) { return vec![(100, i)]; }
    let query = Query::new(q);
    let mut hits: Vec<(u8, String)> = Vec::new();
    for f in families() { for h in (f.find)(&query) { hits.push((h.score, id_of(f, &h.args))); } }
    hits.sort_by_key(|h| std::cmp::Reverse(h.0));   // stable: a family's own order stands
    let mut out: Vec<(u8, Item)> = Vec::new();
    for (score, id) in hits {
        if out.len() >= limit.max(1) { break; }
        if out.iter().any(|(_, i)| i.id == id) { continue; }
        if let Some(i) = item(&id) { out.push((score, i)); }
    }
    // the title of a part, typed whole, is that part: how a result is found again by its name
    let want = q.trim().to_lowercase();
    if let Some(at) = out.iter().position(|(_, i)| i.part.title.to_lowercase() == want) { let (_, i) = out.remove(at); out.insert(0, (100, i)); }
    out
}

/// The part as a part studio (the text of a `.jpart`).
pub fn part_studio(i: &Item) -> String {
    let mut items = i.part.draw.items();
    items.push(json!({ "id": "studio", "type": "studio", "units": "mm", "rollback": null }));
    items.push(json!({ "id": "standard-part", "type": "standard-part", "spec": i.id, "title": i.part.title, "description": i.part.description, "link": "", "note": i.part.note }));
    items.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    let mut out = String::from("{\"junction\":\"part-studio\",\"version\":1,\"items\":[\n");
    for (n, it) in items.iter().enumerate() {
        if n > 0 { out.push_str(",\n"); }
        sorted(it, &mut out);
    }
    out.push_str("\n]}\n");
    out
}

/// JSON with every object's keys sorted, as an item document writes its items.
fn sorted(v: &Value, out: &mut String) {
    match v {
        Value::Object(m) => {
            let mut keys: Vec<&String> = m.keys().collect();
            keys.sort();
            out.push('{');
            for (i, k) in keys.iter().enumerate() {
                if i > 0 { out.push(','); }
                out.push_str(&Value::String((*k).clone()).to_string());
                out.push(':');
                sorted(&m[*k], out);
            }
            out.push('}');
        }
        Value::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() { if i > 0 { out.push(','); } sorted(x, out); }
            out.push(']');
        }
        other => out.push_str(&other.to_string()),
    }
}

/// The choices of one family given what was chosen so far, and the part they make: what the picker shows.
/// A value that no longer fits (its list depends on an earlier choice) is replaced by the first that does.
pub fn configure(key: &str, args: &[&str]) -> Option<Value> {
    let f = families().find(|f| f.key == key)?;
    let mut chosen: Vec<String> = Vec::new();
    let mut shown: Vec<Value> = Vec::new();
    loop {
        let so_far: Vec<&str> = chosen.iter().map(String::as_str).collect();
        let opts = (f.options)(&so_far);
        let Some(o) = opts.get(chosen.len()) else { break };
        let given = args.get(chosen.len()).copied().unwrap_or("");
        let fits = o.values.iter().any(|v| v.0 == given) || o.free.is_some_and(|(lo, hi, _)| value(given, lo, hi).is_some());
        let v = if fits { given.to_string() } else { o.values.first()?.0.clone() };
        shown.push(json!({ "label": o.label, "value": v, "values": o.values.iter().map(|(v, t)| json!([v, t])).collect::<Vec<_>>(), "free": o.free.map(|(min, max, unit)| json!({ "min": min, "max": max, "unit": unit })) }));
        chosen.push(v);
    }
    let i = item(&id_of(f, &chosen));
    Some(json!({ "family": f.key, "name": f.name, "group": f.group, "kind": f.kind, "standard": f.standard, "options": shown, "id": i.as_ref().map(|i| i.id.clone()) }))
}

/// Every family by group, in order, each with the part its first choices make: what a picker starts from.
pub fn listing() -> Value {
    let groups: Vec<Value> = GROUPS.iter().map(|g| {
        let list: Vec<Value> = families().filter(|f| f.group == *g).map(|f| {
            let id = configure(f.key, &[]).and_then(|c| c["id"].as_str().map(str::to_string)).unwrap_or_default();
            let i = item(&id);
            json!({ "key": f.key, "name": f.name, "kind": f.kind, "standard": f.standard, "words": f.words, "id": id,
                "title": i.as_ref().map(|i| i.part.title.clone()), "thumb": i.as_ref().map(|i| i.part.draw.thumbnail()) })
        }).collect();
        json!({ "name": g, "families": list })
    }).filter(|g| g["families"].as_array().is_some_and(|a| !a.is_empty())).collect();
    json!({ "groups": groups })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Ids the options of a family can make: the first and last value of every choice and a spread of those between, at most about `most`.
    fn every(f: &Family, most: usize) -> Vec<Vec<String>> {
        fn walk(f: &Family, so_far: Vec<String>, out: &mut Vec<Vec<String>>) {
            let s: Vec<&str> = so_far.iter().map(String::as_str).collect();
            let opts = (f.options)(&s);
            match opts.get(so_far.len()) {
                None => out.push(so_far),
                Some(o) => {
                    let n = o.values.len();
                    for (i, (v, _)) in o.values.iter().enumerate() {
                        // a long list of a later choice is thinned: every part of it is drawn the same way
                        if !so_far.is_empty() && n > 6 && i % (n / 5) != 0 && i != n - 1 { continue; }
                        let mut next = so_far.clone();
                        next.push(v.clone());
                        walk(f, next, out);
                    }
                }
            }
        }
        let mut out = Vec::new();
        walk(f, Vec::new(), &mut out);
        let step = out.len().div_ceil(most).max(1);
        out.into_iter().step_by(step).collect()
    }

    #[test]
    fn every_family_is_whole() {
        let mut keys: Vec<&str> = Vec::new();
        for f in families() {
            assert!(!keys.contains(&f.key), "two families are called {}", f.key);
            keys.push(f.key);
            assert!(GROUPS.contains(&f.group), "{}: \"{}\" is not a group", f.key, f.group);
            assert!(!f.samples.is_empty() && !f.words.is_empty() && !f.name.is_empty() && !f.kind.is_empty(), "{}", f.key);
            assert!(crate_free_of_standard_key(f.key), "{} is a key of standard.rs", f.key);
        }
    }
    /// The ids of standard.rs share the provider: no family may take one of its keys.
    fn crate_free_of_standard_key(key: &str) -> bool { !["shcs", "button", "flat", "hex", "set", "nut", "washer", "dowel", "standoff", "bearing", "linear", "tslot"].contains(&key) }

    /// Run a check of every family, several at a time.
    fn each_family<T: Send>(check: impl Fn(&'static Family) -> T + Sync) -> Vec<T> {
        let list: Vec<&'static Family> = families().collect();
        let next = std::sync::atomic::AtomicUsize::new(0);
        let out = std::sync::Mutex::new(Vec::new());
        std::thread::scope(|s| {
            for _ in 0..std::thread::available_parallelism().map_or(4, |n| n.get()).min(8) {
                s.spawn(|| while let Some(f) = list.get(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)) { let r = check(f); out.lock().unwrap().push(r); });
            }
        });
        out.into_inner().unwrap()
    }

    #[test]
    fn every_part_the_options_offer_is_drawn() {
        let named = each_family(|f| {
            every(f, 120).into_iter().map(|args| {
                let id = id_of(f, &args);
                let i = item(&id).unwrap_or_else(|| panic!("{id} is offered and is not a part"));
                let p = &i.part;
                assert!(p.draw.problems().is_empty(), "{id}: {:?}", p.draw.problems());
                assert_eq!(p.draw.bodies(), 1, "{id}: exactly one feature makes the body (Op::New), the others add to it");
                assert!(p.draw.extent().iter().all(|v| *v > 0.0), "{id} has no size");
                assert!(!p.title.is_empty() && p.title.len() <= 90 && !p.description.is_empty(), "{id}: title or description");
                assert!(!p.title.contains(['\\', ':', '*', '?', '"', '<', '>', '|']), "{id}: a title is a file's name: {}", p.title);
                assert!(!p.draw.thumbnail()["d"].as_str().unwrap().is_empty(), "{id} has no picture");
                assert!(serde_json::from_str::<Value>(&part_studio(&i)).is_ok(), "{id}");
                (p.title.clone(), id)
            }).collect::<Vec<_>>()
        });
        // across all families: a title is what a placed part is known by
        let mut titles = std::collections::HashMap::new();
        for (title, id) in named.into_iter().flatten() { if let Some(other) = titles.insert(title.clone(), id.clone()) { panic!("{id} and {other} are both called {title}"); } }
    }

    #[test]
    fn a_part_is_found_by_its_title_and_its_id() {
        each_family(|f| {
            for args in every(f, 25).into_iter().chain(f.samples.iter().map(|s| s.iter().map(|v| v.to_string()).collect())) {
                let id = id_of(f, &args);
                let i = item(&id).unwrap_or_else(|| panic!("{id}"));
                assert_eq!(search(&id, 5).first().map(|h| h.1.id.clone()), Some(id.clone()), "{id} by its id");
                let got = search(&i.part.title, 12);
                assert_eq!(got.first().map(|h| h.1.id.clone()), Some(id.clone()), "\"{}\" finds {:?} first", i.part.title, got.iter().take(3).map(|h| h.1.part.title.clone()).collect::<Vec<_>>());
            }
        });
    }

    #[test]
    fn nonsense_is_refused_and_other_things_are_not_answered() {
        for f in families() { for bad in [vec![], vec![""], vec!["nonsense"], vec!["-1"], vec!["0"], vec!["1e9"], vec!["1", "2", "3", "4", "5", "6", "7", "8"]] { assert!(item(&id_of(f, &bad.iter().map(|b| b.to_string()).collect::<Vec<_>>())).is_none(), "{}: {bad:?} was taken", f.key); } }
        for q in ["resistor 10k", "C8734", "0603", "10k", "91251A431", "capacitor 100nF", "SOT-23", "LM317", "quartz", "bracketology", "hello world"] {
            let got: Vec<String> = search(q, 5).into_iter().filter(|(s, _)| *s >= SIZED).map(|(_, i)| i.id).collect();
            assert!(got.is_empty(), "\"{q}\" answered with {got:?}");
        }
    }

    #[test]
    fn the_picker_settles_on_a_part() {
        for f in families() {
            let v = configure(f.key, &[]).unwrap();
            assert!(v["id"].is_string(), "{}: the first of every choice is no part", f.key);
            assert_eq!(configure(f.key, &["nonsense"]).unwrap()["id"], v["id"], "{}", f.key);
        }
    }

    // libm on macOS and Linux can differ in the last digits of a turned point or a volume.
    // Compare only such numbers with a tolerance, including those in the embedded part studio.
    fn same_fixture(a: &Value, b: &Value) -> bool {
        match (a, b) {
            (Value::Number(x), Value::Number(y)) if x.is_f64() && y.is_f64() =>
                (x.as_f64().unwrap() - y.as_f64().unwrap()).abs() < 1e-12,
            (Value::Array(x), Value::Array(y)) =>
                x.len() == y.len() && x.iter().zip(y).all(|(l, r)| same_fixture(l, r)),
            (Value::Object(x), Value::Object(y)) =>
                x.len() == y.len() && x.iter().all(|(k, l)| y.get(k).is_some_and(|r| {
                    if let ("studio", Value::String(left), Value::String(right)) = (k.as_str(), l, r) {
                        same_fixture(&serde_json::from_str(left).unwrap(), &serde_json::from_str(right).unwrap())
                    } else { same_fixture(l, r) }
                })),
            _ => a == b,
        }
    }

    #[test]
    fn fixture_slack_is_only_for_float_roundoff() {
        let sample = |x: f64| json!({"id": "m", "studio": json!({"x": x}).to_string()});
        assert!(same_fixture(&sample(1.0), &sample(1.0 + f64::EPSILON)));
        assert!(!same_fixture(&sample(1.0), &sample(1.0 + 1e-11)));
        assert!(!same_fixture(&json!({"id": "a"}), &json!({"id": "b"})));
        assert!(!same_fixture(&json!([1, 2]), &json!([1, 2, 3])));
    }

    /// The part studios the kernel test builds (static/tests/models3d-catalog.test.js), one file per family.
    /// Written with `MODELS3D_WRITE_FIXTURES=1 cargo test fixtures_are_current` (`ONLY=key,key` for some families) and compared otherwise.
    #[test]
    fn fixtures_are_current() {
        let root = std::env::var("MODELS3D_FIXTURES").map(std::path::PathBuf::from).unwrap_or_else(|_| std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("static/tests/fixtures/models3d/catalog"));
        let only = std::env::var("ONLY").ok();
        for f in families() {
            if only.as_ref().is_some_and(|o| !o.split(',').any(|k| k == f.key)) { continue; }
            let parts: Vec<Value> = f.samples.iter().map(|s| {
                let id = id_of(f, &s.iter().map(|v| v.to_string()).collect::<Vec<_>>());
                let i = item(&id).unwrap_or_else(|| panic!("the sample {id} is not a part"));
                json!({ "id": id, "title": i.part.title, "bbox": i.part.draw.bbox(), "studio": part_studio(&i) })
            }).collect();
            let text = serde_json::to_string_pretty(&Value::Array(parts)).unwrap() + "\n";
            let path = root.join(format!("{}.json", f.key));
            if std::env::var("MODELS3D_WRITE_FIXTURES").is_ok_and(|v| !v.is_empty()) { std::fs::create_dir_all(&root).unwrap(); std::fs::write(&path, &text).unwrap(); }
            else {
                let saved = std::fs::read_to_string(&path).unwrap_or_default();
                assert!(saved == text || serde_json::from_str(&saved).is_ok_and(|v| same_fixture(&v, &serde_json::from_str(&text).unwrap())),
                    "{}.json is stale: run MODELS3D_WRITE_FIXTURES=1 cargo test fixtures_are_current", f.key);
            }
        }
    }
}
