//! Timing belts and what they run on.
//!
//!   gt2        GT2 (2GT, 2 mm pitch) pulleys, as sold for 3D printers and small machines: teeth, belt width, bore
//!   gt2idler   GT2 idlers with two ball bearings, toothed and smooth
//!
//! A pulley stands on Z = 0 with its toothed end down and its hub up, its axis on Z.  Its teeth are the kernel's own
//! (`cf-timing-pulley`): real grooves, so a belt drawn beside it meshes.
//!
//! What the belt fixes is exact: the pitch diameter is teeth × pitch / π, the tooth tips lie 0.508 mm inside it
//! (GT2), and the toothed part is a millimetre wider than the belt.  The flanges and hubs of these pulleys follow no
//! standard.  Those of 16, 20, 36, 40 and 60 teeth are the usual ones (Adafruit 1251 and 1253, 123-3D i2571, i2572 and
//! i4767).  The flanges of the other sizes are typical, not from a drawing: a millimetre or two under those MISUMI lists
//! for its 2GT pulleys, which is where the usual ones lie; its list ends at 60 teeth, and 72 and 80 go on in line.  A 20-tooth pulley for a 10 mm belt is
//! 19.5 to 20 mm long (Botland 18927).
//!
//! Idlers: 20 teeth with an 18 mm flange, 8.5 mm high for a 6 mm belt (VXB, Ooznest), 16 teeth with 13 mm (TinyTronics).

use serde_json::json;

use super::draw::*;
use super::{found, num, value, Family, Found, Opt, Part, Query, EXACT, NAMED, SIZED};

const ALUMINIUM: &str = "#cdd2d8";

/// A belt profile: the kernel's name for it, its pitch, how far the pitch line lies outside the tooth tips, how deep a groove is.
struct Profile { kernel: &'static str, pitch: f64, pld: f64, depth: f64 }
static GT2: Profile = Profile { kernel: "GT2", pitch: 2.0, pld: 0.254, depth: 0.75 };
/// What a groove is wider and deeper than the belt's tooth, so that the two do not overlap.
const CLEARANCE: f64 = 0.05;
impl Profile {
    fn pitch_d(&self, teeth: f64) -> f64 { teeth * self.pitch / std::f64::consts::PI }
    fn tip_d(&self, teeth: f64) -> f64 { self.pitch_d(teeth) - 2.0 * self.pld }
}

/// A pulley with two flanges and a hub that holds two set screws at 90°.
struct Pulley<'a> { profile: &'a Profile, teeth: f64, belt: f64, bore: f64, flange: f64, flange_t: f64, hub: f64, hub_l: f64, screw: f64 }
impl Pulley<'_> {
    fn toothed(&self) -> f64 { self.belt + 1.0 }
    fn length(&self) -> f64 { 2.0 * self.flange_t + self.toothed() + self.hub_l }

    fn draw(&self) -> Draw {
        let mut d = Draw::new("aluminium");
        d.colour(ALUMINIUM);
        let (rb, rf, rh, l) = (self.bore / 2.0, self.flange / 2.0, self.hub / 2.0, self.length());
        let foot = l - self.hub_l;
        // The hub first, with its holes, and the teeth joined to it last: every cut in a body with all those teeth takes
        // the kernel most of a second, and one that reaches between the flanges takes many.
        let (c, groove) = (0.4, 0.2);
        d.turn("hub", "Hub", Op::New, Axis::Z, [0.0; 3], &[[rb, foot], [rh - groove, foot], [rh, foot + groove], [rh, l - c], [rh - c, l], [rb, l]]);
        let z = l - self.hub_l / 2.0;
        d.prism("screw1", "Set screw hole", Op::Cut, Axis::X, 0.0, rh + 1.0, &[circle([0.0, z], self.screw / 2.0)]);
        d.prism("screw2", "Set screw hole at 90°", Op::Cut, Axis::Y, 0.0, rh + 1.0, &[circle([0.0, z], self.screw / 2.0)]);
        d.feature("teeth", "cf-timing-pulley", "Teeth and flanges", json!({
            "profile": self.profile.kernel, "teeth": self.teeth, "beltWidth": self.belt, "flanges": "both",
            "flangeHeight": round(rf - self.profile.tip_d(self.teeth) / 2.0), "flangeThickness": self.flange_t, "clearance": CLEARANCE,
            "bore": self.bore, "keyway": false, "hubDiameter": 0, "hubLength": 0,
            "plane": { "kind": "plane", "plane": "top" }, "x": 0, "y": 0, "angle": 0, "operation": "add",
        }));
        d.bounds([-rf, -rf, 0.0, rf, rf, l]);
        d.picture(self.side(z));
        d
    }

    /// The pulley from the side: flange, teeth, flange, hub and a set screw's hole.
    fn side(&self, screw_z: f64) -> Vec<Vec<P>> {
        let (rf, tf, rh, w, l) = (self.flange / 2.0, self.flange_t, self.hub / 2.0, self.toothed(), self.length());
        let mut out = vec![rect(-rf, 0.0, rf, tf).points(), rect(-rf, tf + w, rf, 2.0 * tf + w).points(), rect(-rh, 2.0 * tf + w, rh, l).points(), circle([0.0, screw_z], self.screw / 2.0).points()];
        out.extend(lands(self.profile, self.teeth, tf, tf + w));
        out
    }
}
/// For a picture from the side: the lands between the grooves on the near side, from `z0` to `z1`, narrower towards the edges; not more of them than can be told apart.
fn lands(profile: &Profile, teeth: f64, z0: f64, z1: f64) -> Vec<Vec<P>> {
    let r = profile.tip_d(teeth) / 2.0;
    let n = (teeth / (teeth / 24.0).ceil().max(1.0)).round();
    let at = |k: f64| (k / n * 360.0).to_radians();
    (0..n as usize).map(|i| (at(i as f64 - 0.28), at(i as f64 + 0.28))).filter(|(a, b)| a.cos() > 0.05 && b.cos() > 0.05).map(|(a, b)| rect(r * a.sin(), z0, r * b.sin(), z1).points()).collect()
}

// ------------------------------------------------------------------ GT2 pulleys

const BELTS: &[f64] = &[6.0, 9.0, 10.0, 15.0];
const BORES: &[f64] = &[5.0, 8.0, 6.35, 6.0, 4.0, 3.0, 3.175, 10.0, 12.0, 14.0];

/// teeth, flange diameter, flange thickness, hub diameter, least and largest bore; the most asked for first
type Gt2 = (f64, f64, f64, f64, f64, f64);
static GT2_PULLEYS: &[Gt2] = &[
    (20.0, 16.0, 1.0, 16.0, 3.0, 8.0),
    (16.0, 13.0, 1.0, 13.0, 3.0, 6.35),
    (36.0, 25.0, 1.0, 22.0, 4.0, 14.0),
    (40.0, 28.0, 1.5, 22.0, 5.0, 14.0),
    (60.0, 42.0, 1.5, 26.0, 5.0, 14.0),
    (30.0, 22.0, 1.0, 18.0, 4.0, 12.0),
    (80.0, 55.0, 1.5, 28.0, 5.0, 14.0),
    (32.0, 24.0, 1.0, 20.0, 4.0, 12.0),
    (24.0, 18.0, 1.0, 18.0, 4.0, 10.0),
    (48.0, 34.0, 1.5, 24.0, 5.0, 14.0),
    (18.0, 15.0, 1.0, 15.0, 3.0, 6.35),
    (25.0, 19.0, 1.0, 19.0, 4.0, 10.0),
    (28.0, 21.0, 1.0, 18.0, 4.0, 12.0),
    (44.0, 31.0, 1.5, 22.0, 5.0, 14.0),
    (50.0, 35.0, 1.5, 24.0, 5.0, 14.0),
    (72.0, 50.0, 1.5, 28.0, 5.0, 14.0),
];
fn gt2_row(teeth: f64) -> Option<&'static Gt2> { GT2_PULLEYS.iter().find(|p| p.0 == teeth) }
fn gt2_bores(p: &Gt2) -> Vec<f64> { BORES.iter().copied().filter(|b| *b >= p.4 && *b <= p.5).collect() }

fn gt2_part(args: &[&str]) -> Option<Part> {
    let [teeth, belt, bore] = args else { return None };
    let row = gt2_row(value(teeth, 1.0, 400.0)?)?;
    let belt = value(belt, 1.0, 100.0).filter(|b| BELTS.contains(b))?;
    let bore = value(bore, 1.0, 100.0).filter(|b| gt2_bores(row).contains(b))?;
    let &(teeth, flange, flange_t, hub, _, _) = row;
    let screw = if teeth <= 20.0 { 3.0 } else { 4.0 };
    let p = Pulley { profile: &GT2, teeth, belt, bore, flange, flange_t, hub, hub_l: if belt > 10.0 || (teeth == 36.0 && belt < 9.0) { 8.0 } else { 7.0 }, screw };
    Some(Part {
        title: format!("GT2 pulley {}T, {} mm belt, {} mm bore", num(teeth), num(belt), num(bore)),
        description: format!("GT2 (2GT) timing pulley, 2 mm pitch: {} teeth, {} mm bore, for a {} mm belt; pitch diameter {:.2} mm, flanges {} mm, {} mm long, two M{} set screws at 90°", num(teeth), num(bore), num(belt), GT2.pitch_d(teeth), num(flange), num(p.length()), num(screw)),
        note: "Drawn by Junction. The teeth, the bore and the width for the belt are exact. The flanges, the hub, the overall length and the set screws are the usual ones and vary from maker to maker: check them against the pulley you buy. The set screws are not drawn, only their holes.".into(),
        draw: p.draw(),
    })
}

// ------------------------------------------------------------------ GT2 idlers

const IDLER_BELTS: &[f64] = &[6.0, 9.0, 10.0];
/// teeth (of a smooth one: of the pulley it stands in for), flange diameter, diameter a smooth one's belt runs on, bores and the bearings' outside diameter, the usual one first
type Idler = (f64, f64, f64, &'static [(f64, f64)]);
static IDLERS: &[Idler] = &[(20.0, 18.0, 12.0, &[(5.0, 9.0), (3.0, 8.0), (4.0, 8.0)]), (16.0, 13.0, 9.7, &[(3.0, 7.0)])];
fn idler_row(teeth: f64) -> Option<&'static Idler> { IDLERS.iter().find(|i| i.0 == teeth) }

fn idler_part(args: &[&str]) -> Option<Part> {
    let [kind, teeth, belt, bore] = args else { return None };
    let toothed = match *kind { "toothed" => true, "smooth" => false, _ => return None };
    let &(teeth, flange, barrel, bores) = idler_row(value(teeth, 1.0, 400.0)?)?;
    let belt = value(belt, 1.0, 100.0).filter(|b| IDLER_BELTS.contains(b))?;
    let bore = value(bore, 1.0, 100.0)?;
    let &(_, bearing) = bores.iter().find(|b| b.0 == bore)?;
    let (tf, h) = (0.75, belt + 2.5);
    let (rf, rb, seat) = (flange / 2.0, bore / 2.0, bearing / 2.0);
    let barrel = if toothed { GT2.tip_d(teeth) } else { barrel };
    let mut d = Draw::new("aluminium");
    d.colour(ALUMINIUM);
    // the two bearings as one: a ring on the shaft as long as the idler, the shields and the outer rings a little inside
    // it.  They go first: few faces to join, and the outer rings reach 0.02 mm into the seat, so that nothing only touches
    let (ri, ro) = (rb + (seat - rb) * 0.36, rb + (seat - rb) * 0.78);
    d.turn("shield", "Bearing shields", Op::New, Axis::Z, [0.0; 3], &[[ri - 0.05, 0.4], [ro + 0.05, 0.4], [ro + 0.05, h - 0.4], [ri - 0.05, h - 0.4]]);
    d.turn("inner", "Bearing inner rings", Op::Add, Axis::Z, [0.0; 3], &[[rb, 0.0], [ri, 0.0], [ri, h], [rb, h]]);
    d.turn("outer", "Bearing outer rings", Op::Add, Axis::Z, [0.0; 3], &[[ro, 0.2], [seat + 0.02, 0.2], [seat + 0.02, h - 0.2], [ro, h - 0.2]]);
    for (id, c) in [("shield", "#7d8288"), ("inner", "#b9bec4"), ("outer", "#b9bec4")] { d.paint(id, c); }
    if toothed {
        d.feature("teeth", "cf-timing-pulley", "Teeth and flanges", json!({
            "profile": GT2.kernel, "teeth": teeth, "beltWidth": belt, "flanges": "both", "flangeHeight": round(rf - barrel / 2.0), "flangeThickness": tf, "clearance": CLEARANCE,
            "bore": bearing, "keyway": false, "hubDiameter": 0, "hubLength": 0, "plane": { "kind": "plane", "plane": "top" }, "x": 0, "y": 0, "angle": 0, "operation": "add",
        }));
        d.bounds([-rf, -rf, 0.0, rf, rf, h]);
    } else {
        let r = barrel / 2.0;
        d.turn("body", "Body", Op::Add, Axis::Z, [0.0; 3], &[[seat, 0.0], [rf, 0.0], [rf, tf], [r, tf], [r, h - tf], [rf, h - tf], [rf, h], [seat, h]]);
    }
    let mut side = vec![rect(-rf, 0.0, rf, tf).points(), rect(-rf, h - tf, rf, h).points(), rect(-barrel / 2.0, tf, barrel / 2.0, h - tf).points()];
    if toothed { side.pop(); side.extend(lands(&GT2, teeth, tf, h - tf)); }
    d.picture(side);
    let kind = if toothed { "toothed" } else { "smooth" };
    Some(Part {
        title: format!("GT2 idler {}T {kind}, {} mm belt, {} mm bore", num(teeth), num(belt), num(bore)),
        description: format!("GT2 (2GT) {kind} idler pulley with two ball bearings: {}, {} mm bore, for a {} mm belt; flanges {} mm, {} mm high", if toothed { format!("{} teeth", num(teeth)) } else { format!("{} mm running diameter, to match {} teeth", num(barrel), num(teeth)) }, num(bore), num(belt), num(flange), num(h)),
        note: format!("Drawn by Junction. {} The flanges and the height are the usual ones{}. The bearings' size varies from maker to maker, and their balls are not modelled.",
            if toothed { "The bore, the teeth and the width for the belt are exact." } else { "The bore and the width for the belt are exact; the diameter the belt runs on is typical." },
            if belt > 6.0 { ", the height worked out from that of the 6 mm idlers: check it" } else { "" }),
        draw: d,
    })
}
fn idler_options(so_far: &[&str]) -> Vec<Opt> {
    let row = so_far.get(1).and_then(|t| t.parse().ok()).and_then(idler_row).unwrap_or(&IDLERS[0]);
    let mut kind = Opt::of("Type", &["toothed", "smooth"]);
    for v in &mut kind.values { v.1 = if v.0 == "toothed" { "Toothed".into() } else { "Smooth".into() }; }
    vec![kind, Opt::nums("Size", &IDLERS.iter().map(|i| i.0).collect::<Vec<_>>(), "teeth"), Opt::nums("Belt width", IDLER_BELTS, "mm"), Opt::nums("Bore", &row.3.iter().map(|b| b.0).collect::<Vec<_>>(), "mm")]
}
fn idler_find(q: &Query) -> Vec<Found> {
    if other_pulley(q) || other_profile(q) { return Vec::new(); }
    let idler = q.any(&["idler", "idle pulley", "idler pulley", "idler wheel", "tensioner pulley", "guide pulley", "perlin wheel", "belt idler"]);
    let family = !idler && gt2_named(q) && !q.any(&["pulley", "belt", "loop", "clamp"]);   // "GT2" alone: after its pulleys
    if !(idler && (gt2_named(q) || q.any(&["belt", "timing", "toothed", "smooth"]) || idler_words_only(q))) && !family { return Vec::new(); }
    let a = asked(q);
    if a.pitch.is_some_and(|p| p != GT2.pitch) { return Vec::new(); }
    let (toothed, smooth) = (q.any(&["toothed", "with teeth"]), q.any(&["smooth", "flat", "plain", "no teeth", "without teeth", "toothless"]));
    if family && a != Asked::default() { return Vec::new(); }   // "GT2 20T 5 mm bore" is a pulley
    let mut hits: Vec<(f64, Found)> = Vec::new();
    for (k, kind) in ["toothed", "smooth"].iter().enumerate() {
        if (k == 0 && smooth) || (k == 1 && toothed) { continue; }
        for (t, i) in IDLERS.iter().enumerate() { for (w, belt) in IDLER_BELTS.iter().enumerate() { for (b, (bore, _)) in i.3.iter().enumerate() {
            let Some(score) = a.fits(i.0, *belt, *bore) else { continue };
            hits.push((k as f64 + 2.0 * t as f64 + 2.5 * b as f64 + 3.2 * w as f64, found(if toothed || smooth { score.max(SIZED) } else { score }, &[kind, &num(i.0), &num(*belt), &num(*bore)])));
        } } }
    }
    hits.sort_by(|x, y| x.0.total_cmp(&y.0));
    hits.into_iter().take(if family { 4 } else { 12 }).map(|h| h.1).collect()
}
/// "idler", "idler pulley", "idler 5 mm bore" say nothing of a chain or a rope.
fn idler_words_only(q: &Query) -> bool { q.words.iter().all(|w| matches!(w.as_str(), "idler" | "idlers" | "pulley" | "pulleys" | "bore" | "mm" | "bearing" | "with" | "wheel") || w.starts_with(|c: char| c.is_ascii_digit())) }

// ------------------------------------------------------------------ what was asked for

/// The sizes a search says, each by the word beside it, and the numbers said without one.
#[derive(Debug, Default, PartialEq)]
struct Asked { teeth: Option<f64>, belt: Option<f64>, bore: Option<f64>, pitch: Option<f64>, loose: Vec<f64> }

fn asked(q: &Query) -> Asked {
    // "GT2-20T-W6-B5", "20-tooth": a hyphen parts words here
    let words: Vec<&str> = q.text().split(|c: char| c.is_whitespace() || c == '-').filter(|w| !w.is_empty()).collect();
    let number = |w: &str| -> Option<f64> {
        if let Some(n) = w.strip_suffix("in") { return super::threads::inch_value(n).map(|v| v * 25.4); }
        if w.contains('/') { return super::threads::inch_value(w).map(|v| v * 25.4); }
        w.parse::<f64>().ok().filter(|v| v.is_finite())
    };
    #[derive(Clone, Copy, PartialEq)]
    enum Of { Teeth, Belt, Bore, Pitch, Other }
    let label = |w: &str| -> Option<Of> {
        Some(match w {
            "t" | "tooth" | "teeth" | "tooths" | "groove" | "grooves" => Of::Teeth,
            "belt" | "belts" | "wide" | "width" | "w" => Of::Belt,
            "bore" | "bores" | "shaft" | "shafts" | "id" | "hole" | "axle" | "bearing" => Of::Bore,
            "pitch" => Of::Pitch,
            "nema" => Of::Other,
            _ => return None,
        })
    };
    let mut a = Asked::default();
    let mut used = vec![false; words.len()];
    let set = |a: &mut Asked, of: Of, v: f64| match of { Of::Teeth => a.teeth = a.teeth.or(Some(v)), Of::Belt => a.belt = a.belt.or(Some(v)), Of::Bore => a.bore = a.bore.or(Some(v)), Of::Pitch => a.pitch = a.pitch.or(Some(v)), Of::Other => {} };
    // a number and what it is in one word: "20t", "w6", "b5", "20teeth"
    for (i, w) in words.iter().enumerate() {
        let n = w.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(w.len());
        if n > 0 && n < w.len() { if let (Ok(v), Some(of)) = (w[..n].parse::<f64>(), label(&w[n..])) { set(&mut a, of, v); used[i] = true; } }
        for (letter, of) in [("w", Of::Belt), ("b", Of::Bore)] { if let Some(v) = w.strip_prefix(letter).and_then(|n| n.parse::<f64>().ok()) { set(&mut a, of, v); used[i] = true; } }
    }
    // a word beside its number: the one before it ("5 mm bore"), else the one after ("bore 5", "bore diameter 5")
    for (i, w) in words.iter().enumerate() {
        let Some(of) = label(w) else { continue };
        let known = match of { Of::Teeth => a.teeth.is_some(), Of::Belt => a.belt.is_some(), Of::Bore => a.bore.is_some(), Of::Pitch => a.pitch.is_some(), Of::Other => false };
        if known { continue; }
        let filler = |w: &str| matches!(w, "dia" | "diameter" | "size" | "of" | "is" | "=");
        let before = i.checked_sub(1);
        let after = Some(i + 1).map(|j| if words.get(j).is_some_and(|w| filler(w)) { j + 1 } else { j });
        for j in [before.filter(|_| of != Of::Other), after].into_iter().flatten() {
            if let Some(v) = words.get(j).filter(|_| !used[j]).and_then(|w| number(w)) {
                used[j] = true;
                // the shaft of a stepper motor
                if of == Of::Other { if v == 17.0 { set(&mut a, Of::Bore, 5.0); } } else { set(&mut a, of, v); }
                break;
            }
        }
    }
    a.loose = words.iter().zip(&used).filter(|(_, u)| !**u).filter_map(|(w, _)| number(w)).collect();
    a
}
fn same(a: f64, b: f64) -> bool { (a - b).abs() < 0.011 }

impl Asked {
    /// How well a part of these sizes is what was asked for: None when it is not.
    fn fits(&self, teeth: f64, belt: f64, bore: f64) -> Option<u8> {
        let mut open: Vec<f64> = Vec::new();   // the sizes that no word spoke of
        let mut said = 0;
        for (want, has) in [(self.teeth, teeth), (self.belt, belt), (self.bore, bore)] { match want { Some(w) if same(w, has) => said += 1, Some(_) => return None, None => open.push(has) } }
        for l in &self.loose { let at = open.iter().position(|o| same(*o, *l))?; open.remove(at); said += 1; }
        Some(match said { 0 => NAMED, 3 => EXACT, _ => SIZED })
    }
}

/// Words that say another kind of pulley or belt is meant.
fn other_pulley(q: &Query) -> bool {
    q.any(&["v belt", "vee belt", "vbelt", "v pulley", "v groove", "v grooved", "poly v", "ribbed", "serpentine", "flat belt", "round belt", "conveyor", "cable", "rope", "wire", "wire rope", "sheave", "chain", "clothesline", "lifting", "hoist", "snatch", "pulley block", "crowned"])
}
const TIMING: &[&str] = &["timing pulley", "timing belt pulley", "belt pulley", "toothed pulley", "toothed belt pulley", "synchronous pulley", "synchronous belt pulley", "sync pulley", "timing wheel", "synchronous wheel", "timing gear"];
fn gt2_named(q: &Query) -> bool { q.any(&["gt2", "2gt", "gt 2", "2 gt", "gt2 2m", "2mgt", "gates gt2"]) }
/// Another belt profile is named.
fn other_profile(q: &Query) -> bool { q.any(&["htd", "gt3", "3gt", "gt5", "5gt", "gt8", "8gt", "mxl", "xl", "xxl", "at3", "at5", "at10", "t2.5", "t5", "t10", "t20", "3m", "5m", "8m", "14m", "s2m", "s3m", "s5m", "s8m"]) }

fn gt2_find(q: &Query) -> Vec<Found> {
    if other_pulley(q) || other_profile(q) || q.any(&["idler", "tensioner", "belt clamp", "belt loop", "closed loop"]) { return Vec::new(); }
    let pulley = q.any(&["pulley", "timing gear", "timing wheel", "synchronous wheel"]);
    let named = gt2_named(q);
    let alone = !q.any(&["belt", "loop", "clamp"]);   // "GT2 belt" asks for the belt
    if !(named && (pulley || alone) || q.any(TIMING) || (pulley && q.words.len() == 1)) { return Vec::new(); }
    let a = asked(q);
    if a.pitch.is_some_and(|p| p != GT2.pitch) { return Vec::new(); }
    let mut hits: Vec<(f64, Found)> = Vec::new();
    for (t, p) in GT2_PULLEYS.iter().enumerate() { for (w, belt) in BELTS.iter().enumerate() { for (b, bore) in BORES.iter().enumerate().filter(|b| *b.1 >= p.4 && *b.1 <= p.5) {
        let Some(score) = a.fits(p.0, *belt, *bore) else { continue };
        // the usual ones first: a 6 mm belt before all others, then the usual teeth and bores mixed
        hits.push((t as f64 + 2.5 * b as f64 + [0.0, 14.0, 12.0, 24.0][w], found(score, &[&num(p.0), &num(*belt), &num(*bore)])));
    } } }
    hits.sort_by(|x, y| x.0.total_cmp(&y.0));
    let most = if a == Asked::default() { 8 } else { 12 };
    hits.into_iter().take(most).map(|h| h.1).collect()
}

fn gt2_options(so_far: &[&str]) -> Vec<Opt> {
    let row = so_far.first().and_then(|t| t.parse().ok()).and_then(gt2_row).unwrap_or(&GT2_PULLEYS[0]);
    vec![Opt::nums("Teeth", &GT2_PULLEYS.iter().map(|p| p.0).collect::<Vec<_>>(), "teeth"), Opt::nums("Belt width", BELTS, "mm"), Opt::nums("Bore", &gt2_bores(row), "mm")]
}

pub static FAMILIES: &[Family] = &[
    Family {
        key: "gt2", name: "GT2 timing pulleys", group: "Power transmission", kind: "Timing pulleys", standard: "GT2 (2GT)",
        words: "gt2 2gt timing pulley belt pulley toothed pulley synchronous pulley 2 mm pitch teeth tooth bore flange hub set screw aluminium 3d printer stepper motor",
        options: gt2_options, find: gt2_find, part: gt2_part, samples: &[&["16", "6", "5"], &["20", "6", "5"], &["36", "9", "8"], &["80", "10", "12"]],
    },
    Family {
        key: "gt2idler", name: "GT2 idlers", group: "Power transmission", kind: "Timing pulleys", standard: "GT2 (2GT)",
        words: "gt2 2gt idler pulley toothed smooth bearing timing belt tensioner guide wheel 3d printer corexy bore teeth",
        options: idler_options, find: idler_find, part: idler_part, samples: &[&["toothed", "20", "6", "5"], &["toothed", "16", "6", "3"], &["smooth", "20", "10", "5"], &["smooth", "16", "9", "3"]],
    },
];

#[cfg(test)]
mod tests {
    use super::super::{search, NAMED};
    fn ids(q: &str) -> Vec<String> { search(q, 20).into_iter().map(|(_, i)| i.id).collect() }
    fn first(q: &str) -> String { ids(q).first().cloned().unwrap_or_default() }

    #[test]
    fn gt2_pulleys_are_found_as_people_type_them() {
        assert_eq!(first("GT2 timing pulley"), "gt2:20:6:5");
        assert_eq!(first("GT2 20T pulley 5mm bore"), "gt2:20:6:5");
        assert_eq!(first("20 tooth GT2 pulley"), "gt2:20:6:5");
        assert_eq!(first("2GT 60 teeth 8mm bore"), "gt2:60:6:8");
        assert_eq!(first("gt2 pulley 16t 6mm belt"), "gt2:16:6:5");
        assert_eq!(first("GT2 pulley 20T bore 8 belt 10"), "gt2:20:10:8");
        assert_eq!(first("GT2 pulley 36T 9mm wide belt 5mm shaft"), "gt2:36:9:5");
        assert_eq!(first("GT2-20T-W6-B5"), "gt2:20:6:5");
        assert_eq!(first("gt2 40 tooth 1/4 inch bore pulley"), "gt2:40:6:6.35");
        assert_eq!(first("2gt timing belt pulley 80 teeth 10mm belt 12mm bore"), "gt2:80:10:12");
        assert_eq!(first("GT2 pulley for NEMA 17"), "gt2:20:6:5");
        assert_eq!(first("gt2 16t 5mm"), "gt2:16:6:5");
        assert_eq!(first("GT2 pulley 20 teeth 6 mm 8 mm"), "gt2:20:6:8");
        // every size asked for is in every answer
        for (q, has) in [("GT2 60T", "gt2:60:"), ("GT2 pulley 20T", "gt2:20:")] { assert!(ids(q).iter().filter(|i| i.starts_with("gt2:")).all(|i| i.starts_with(has)), "{q}: {:?}", ids(q)); }
        // no such size
        for q in ["GT2 pulley 21 teeth", "GT2 16T pulley 10mm bore", "GT2 pulley 7mm belt"] { assert!(ids(q).is_empty(), "{q}: {:?}", ids(q)); }
    }

    #[test]
    fn the_family_alone_gives_its_usual_sizes() {
        for q in ["timing pulley", "belt pulley", "GT2", "pulley", "timing pulleys", "timing belt pulley", "toothed pulley", "synchronous pulley"] {
            let got = search(q, 20);
            assert_eq!(got.first().map(|g| (g.0, g.1.id.as_str())), Some((NAMED, "gt2:20:6:5")), "{q}");
            assert!(got.len() >= 8, "{q}");
        }
    }

    #[test]
    fn idlers_are_found_as_people_type_them() {
        assert_eq!(first("GT2 idler"), "gt2idler:toothed:20:6:5");
        assert_eq!(first("idler pulley"), "gt2idler:toothed:20:6:5");
        assert_eq!(first("GT2 idler pulley 20T 5mm bore"), "gt2idler:toothed:20:6:5");
        assert_eq!(first("GT2 smooth idler 5mm bore 6mm belt"), "gt2idler:smooth:20:6:5");
        assert_eq!(first("16T toothed idler 3mm"), "gt2idler:toothed:16:6:3");
        assert_eq!(first("2GT 20 tooth idler 9mm belt"), "gt2idler:toothed:20:9:5");
        assert_eq!(first("timing belt idler 10mm wide smooth"), "gt2idler:smooth:20:10:5");
        assert!(ids("GT2 idler").len() >= 8 && ids("GT2 idler").iter().all(|i| i.starts_with("gt2idler:")));
        assert!(!ids("GT2 20T 5mm bore").iter().any(|i| i.starts_with("gt2idler:")), "a size with GT2 is a pulley's");
        assert!(ids("GT2").iter().any(|i| i.starts_with("gt2idler:")), "GT2 alone shows idlers too");
        assert!(ids("chain idler sprocket").is_empty() && ids("GT2 idler 16T 5mm bore").is_empty());
    }

    #[test]
    fn other_pulleys_are_not_answered() {
        for q in ["v-belt pulley", "V belt pulley A section", "vee belt pulley 100mm", "cable pulley", "wire rope pulley", "rope pulley 6mm", "sheave", "flat belt pulley", "chain pulley", "poly-v pulley", "belt", "conveyor belt pulley", "20 tooth gear", "6mm belt", "5mm bore"] {
            let got: Vec<String> = ids(q).into_iter().filter(|i| super::FAMILIES.iter().any(|f| i.starts_with(&format!("{}:", f.key)))).collect();
            assert!(got.is_empty(), "\"{q}\" answered with {got:?}");
        }
    }
}
