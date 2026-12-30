//! Timing belts and what they run on.
//!
//!   gt2        GT2 (2GT, 2 mm pitch) pulleys, as sold for 3D printers and small machines: teeth, belt width, bore
//!   gt2idler   GT2 idlers with two ball bearings, toothed and smooth
//!   htd        HTD 3M, 5M and 8M pulleys
//!   tpulley    T2.5, T5 and T10 pulleys (DIN 7721)
//!   gt2belt    closed GT2 belts, as they lie round two equal pulleys
//!   gt2open    a straight stretch of GT2 belt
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
//!
//! HTD and T pulleys are drawn like the pilot bore ranges every maker has (Dunlop BTL lists the belt widths), but bored
//! and with set screws.  Their pitch and tip diameters are exact; the flanges, hubs and lengths are typical, not from a
//! drawing.  The length of a T pulley is the first number of its designation: 27 T5/20 is 27 mm long, for a 16 mm belt.
//!
//! A belt lies as the kernel's own belts and pulleys do: pulley 1 at the origin, pulley 2 along +X, a tooth where a pulley
//! of an even number of teeth has a groove.  Its pitch line is 0.63 − 0.254 mm inside its back.

use serde_json::json;

use super::draw::*;
use super::{found, num, value, Family, Found, Opt, Part, Query, EXACT, NAMED, SIZED};

const ALUMINIUM: &str = "#cdd2d8";

/// A belt profile: the kernel's name for it, its pitch, how far the pitch line lies outside the tooth tips, how deep a groove is and half of how wide it is between the tips.
struct Profile { kernel: &'static str, pitch: f64, pld: f64, depth: f64, half: f64 }
static GT2: Profile = Profile { kernel: "GT2", pitch: 2.0, pld: 0.254, depth: 0.75, half: 0.75 };
/// What a groove is wider and deeper than the belt's tooth, so that the two do not overlap.
const CLEARANCE: f64 = 0.05;
impl Profile {
    fn pitch_d(&self, teeth: f64) -> f64 { teeth * self.pitch / std::f64::consts::PI }
    fn tip_d(&self, teeth: f64) -> f64 { self.pitch_d(teeth) - 2.0 * self.pld }
}

/// A pulley and its hub, which holds two set screws at 90°.  Without flanges `flange_t` is 0.
struct Pulley<'a> { profile: &'a Profile, teeth: f64, toothed: f64, bore: f64, flange: f64, flange_t: f64, hub: f64, hub_l: f64, screw: f64, material: &'a str, colour: &'a str }
impl Pulley<'_> {
    fn face(&self) -> f64 { 2.0 * self.flange_t + self.toothed }
    fn length(&self) -> f64 { self.face() + self.hub_l }

    fn draw(&self) -> Draw {
        let mut d = Draw::new(self.material);
        d.colour(self.colour);
        let tip = self.profile.tip_d(self.teeth) / 2.0;
        let (rb, rf, rh, l) = (self.bore / 2.0, (self.flange / 2.0).max(tip), self.hub / 2.0, self.length());
        // The hub first, with its holes, and the teeth joined to it last: every cut in a body with all those teeth takes
        // the kernel most of a second, and one that reaches between the flanges takes many.  It is joined to a flat round
        // face, the flange's or, without flanges, that of a low neck on the wheel: set straight on the teeth's own outline
        // the kernel loses it on the large ones.
        let groove = 0.2;
        let neck = if self.flange_t > 0.0 { 0.0 } else { 0.3 };
        let foot = self.face() + neck;
        // the chamfer ends short of the screws' holes: edges that only touch do not make a sound part
        let c = (rh * 0.05).clamp(0.4, 1.0).min((l - foot - self.screw) / 2.0 - 0.3);
        d.turn("hub", "Hub", Op::New, Axis::Z, [0.0; 3], &[[rb, foot], [rh - groove, foot], [rh, foot + groove], [rh, l - c], [rh - c, l], [rb, l]]);
        let z = (foot + l) / 2.0;
        d.prism("screw1", "Set screw hole", Op::Cut, Axis::X, 0.0, rh + 1.0, &[circle([0.0, z], self.screw / 2.0)]);
        d.prism("screw2", "Set screw hole at 90°", Op::Cut, Axis::Y, 0.0, rh + 1.0, &[circle([0.0, z], self.screw / 2.0)]);
        toothed_wheel(&mut d, self.profile, self.teeth, self.toothed, self.bore, rf, self.flange_t, (rh - groove / 2.0, neck));
        // without flanges a groove stands on each axis (the teeth are a multiple of four), so the tips reach a little less far
        let reach = if self.flange_t > 0.0 { rf } else { (tip * (self.profile.half / tip).cos()).max(rh) };
        d.bounds([-reach, -reach, 0.0, reach, reach, l]);
        d.picture(self.side(z));
        d
    }

    /// The pulley from the side: flange, teeth, flange, hub and a set screw's hole.
    fn side(&self, screw_z: f64) -> Vec<Vec<P>> {
        let (rf, tf, rh, w, l) = (self.flange / 2.0, self.flange_t, self.hub / 2.0, self.toothed, self.length());
        let mut out = vec![rect(-rh, 2.0 * tf + w, rh, l).points(), circle([0.0, screw_z], self.screw / 2.0).points()];
        if tf > 0.0 { for z in [0.0, tf + w] { out.push(rect(-rf, z, rf, z + tf).points()); } }
        out.extend(lands(self.profile, self.teeth, tf, tf + w));
        out
    }
}
/// The kernel's own toothed wheel, standing on Z = 0 and joined to what is drawn: `rf` and `tf` are its flanges' radius and thickness (0: no flanges), `neck` the radius and height of a round step on top of it.
#[allow(clippy::too_many_arguments)]
fn toothed_wheel(d: &mut Draw, profile: &Profile, teeth: f64, toothed: f64, bore: f64, rf: f64, tf: f64, neck: (f64, f64)) {
    d.feature("teeth", "cf-timing-pulley", if tf > 0.0 { "Teeth and flanges" } else { "Teeth" }, json!({
        // the kernel makes the toothed part a millimetre wider than the belt
        "profile": profile.kernel, "teeth": teeth, "beltWidth": round(toothed - 1.0), "clearance": CLEARANCE,
        "flanges": if tf > 0.0 { "both" } else { "none" }, "flangeHeight": if tf > 0.0 { round(rf - profile.tip_d(teeth) / 2.0) } else { 1.0 }, "flangeThickness": if tf > 0.0 { tf } else { 1.0 },
        "bore": bore, "keyway": false, "hubDiameter": if neck.1 > 0.0 { round(2.0 * neck.0) } else { 0.0 }, "hubLength": neck.1,
        "plane": { "kind": "plane", "plane": "top" }, "x": 0, "y": 0, "angle": 0, "operation": "add",
    }));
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
/// For the picker: the most usual value first, the others by size.
fn listed(values: impl IntoIterator<Item = f64>) -> Vec<f64> {
    let mut v: Vec<f64> = values.into_iter().collect();
    if v.len() > 2 { v[1..].sort_by(f64::total_cmp); }
    v
}
fn gt2_row(teeth: f64) -> Option<&'static Gt2> { GT2_PULLEYS.iter().find(|p| p.0 == teeth) }
fn gt2_bores(p: &Gt2) -> Vec<f64> { BORES.iter().copied().filter(|b| *b >= p.4 && *b <= p.5).collect() }

fn gt2_part(args: &[&str]) -> Option<Part> {
    let [teeth, belt, bore] = args else { return None };
    let row = gt2_row(value(teeth, 1.0, 400.0)?)?;
    let belt = value(belt, 1.0, 100.0).filter(|b| BELTS.contains(b))?;
    let bore = value(bore, 1.0, 100.0).filter(|b| gt2_bores(row).contains(b))?;
    let &(teeth, flange, flange_t, hub, _, _) = row;
    let screw = if teeth <= 20.0 { 3.0 } else { 4.0 };
    let hub_l = if belt > 10.0 || (teeth == 36.0 && belt < 9.0) { 8.0 } else { 7.0 };
    let p = Pulley { profile: &GT2, teeth, toothed: belt + 1.0, bore, flange, flange_t, hub, hub_l, screw, material: "aluminium", colour: ALUMINIUM };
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
        toothed_wheel(&mut d, &GT2, teeth, belt + 1.0, bearing, rf, tf, (0.0, 0.0));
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
    let idler = q.any(&["idler", "idle pulley", "idler pulley", "idler wheel", "tensioner pulley", "guide pulley", "smooth pulley", "toothless pulley", "smooth timing pulley"]) || (q.has("pulley") && q.has("bearing"));
    let family = !idler && gt2_named(q) && !q.any(&["pulley", "belt", "loop", "clamp"]);   // "GT2" alone: after its pulleys
    if !(idler && (gt2_named(q) || q.any(&["belt", "timing", "toothed", "smooth"]) || plain(q, &["idler", "pulley", "bearing", "wheel"]))) && !family { return Vec::new(); }
    let a = asked(q);
    if a.pitch.is_some_and(|p| p != GT2.pitch) { return Vec::new(); }
    let (toothed, smooth) = (q.any(&["toothed", "with teeth"]), q.any(&["smooth", "flat", "plain", "no teeth", "without teeth", "toothless"]));
    if family && !a.only_a_width() { return Vec::new(); }   // "GT2 20T 5 mm bore" is a pulley
    let mut hits: Vec<(f64, Found)> = Vec::new();
    for (k, kind) in ["toothed", "smooth"].iter().enumerate() {
        if (k == 0 && smooth) || (k == 1 && toothed) { continue; }
        for (t, i) in IDLERS.iter().enumerate() { for (w, belt) in IDLER_BELTS.iter().enumerate() { for (b, (bore, _)) in i.3.iter().enumerate() {
            let Some(score) = a.fits(i.0, *belt, *bore) else { continue };
            hits.push((k as f64 + 2.0 * t as f64 + 2.5 * b as f64 + 3.2 * w as f64, found(if toothed || smooth { score.max(SIZED) } else { score }, &[kind, &num(i.0), &num(*belt), &num(*bore)])));
        } } }
    }
    hits.sort_by(|x, y| x.0.total_cmp(&y.0));
    hits.into_iter().take(if family { 2 } else { 12 }).map(|h| h.1).collect()
}

// ------------------------------------------------------------------ HTD and T pulleys

/// One pitch of an industrial range of pulleys.
struct Range {
    /// as it stands in an id and a title: "5M", "T5"
    name: &'static str,
    profile: Profile,
    /// belt width, width over the flanges, whole length; the usual one first
    belts: &'static [(f64, f64, f64)],
    flange_t: f64,
    material: (&'static str, &'static str),
    /// the usual one first
    bores: &'static [f64],
    /// teeth, flange diameter (0: too large to need flanges), hub diameter
    pulleys: &'static [(f64, f64, f64)],
}
const STEEL: (&str, &str) = ("steel", "#9aa0a6");
const ALU: (&str, &str) = ("aluminium", ALUMINIUM);

static HTD: &[Range] = &[
    Range {
        name: "5M", profile: Profile { kernel: "HTD5M", pitch: 5.0, pld: 0.5715, depth: 2.06, half: 1.97 }, belts: &[(15.0, 20.5, 26.0), (9.0, 14.5, 20.0), (25.0, 30.0, 36.0)], flange_t: 1.5, material: ALU,
        bores: &[8.0, 10.0, 12.0, 6.0, 5.0, 6.35, 14.0, 15.0, 16.0, 19.0, 20.0, 24.0, 25.0],
        pulleys: &[
            (12.0, 23.0, 14.0), (14.0, 26.0, 16.0), (15.0, 28.0, 16.0), (16.0, 28.0, 18.0), (18.0, 32.0, 20.0), (20.0, 36.0, 23.0), (21.0, 38.0, 24.0), (22.0, 38.0, 25.5), (24.0, 42.0, 27.0), (26.0, 44.0, 30.0),
            (28.0, 48.0, 30.5), (30.0, 51.0, 35.0), (32.0, 54.0, 38.0), (36.0, 60.0, 38.0), (40.0, 68.0, 38.0), (44.0, 0.0, 38.0), (48.0, 0.0, 45.0), (60.0, 0.0, 50.0), (72.0, 0.0, 50.0),
        ],
    },
    Range {
        name: "3M", profile: Profile { kernel: "HTD3M", pitch: 3.0, pld: 0.381, depth: 1.17, half: 1.17 }, belts: &[(9.0, 13.0, 20.5), (15.0, 19.0, 26.0)], flange_t: 1.0, material: ALU,
        bores: &[5.0, 8.0, 6.0, 6.35, 4.0, 10.0, 12.0, 14.0, 15.0],
        pulleys: &[
            (12.0, 15.0, 10.0), (14.0, 16.5, 11.0), (15.0, 18.0, 12.0), (16.0, 18.0, 12.0), (18.0, 20.0, 14.0), (20.0, 23.0, 15.0), (21.0, 25.0, 16.0), (22.0, 25.0, 16.0), (24.0, 28.0, 18.0), (26.0, 28.0, 20.0),
            (28.0, 32.0, 21.0), (30.0, 32.0, 22.0), (32.0, 36.0, 25.0), (36.0, 38.0, 28.0), (40.0, 42.0, 32.0), (44.0, 48.0, 35.0), (48.0, 0.0, 38.0), (60.0, 0.0, 38.0), (72.0, 0.0, 40.0),
        ],
    },
    Range {
        name: "8M", profile: Profile { kernel: "HTD8M", pitch: 8.0, pld: 0.6858, depth: 3.36, half: 3.21 }, belts: &[(20.0, 28.0, 38.0), (30.0, 38.0, 48.0), (50.0, 60.0, 70.0), (85.0, 95.0, 105.0)], flange_t: 2.0, material: STEEL,
        bores: &[20.0, 25.0, 15.0, 12.0, 14.0, 16.0, 19.0, 24.0, 28.0, 30.0, 32.0, 35.0, 38.0, 40.0],
        pulleys: &[
            (22.0, 61.0, 43.0), (24.0, 66.0, 45.0), (26.0, 71.0, 50.0), (28.0, 75.0, 50.0), (30.0, 83.0, 55.0), (32.0, 87.0, 60.0), (34.0, 91.0, 66.0), (36.0, 97.0, 70.0), (38.0, 102.0, 75.0), (40.0, 106.0, 75.0),
            (44.0, 119.0, 75.0), (48.0, 127.0, 75.0), (56.0, 148.0, 80.0), (64.0, 168.0, 80.0), (72.0, 192.0, 80.0),
        ],
    },
];
static T: &[Range] = &[
    Range {
        name: "T5", profile: Profile { kernel: "T5", pitch: 5.0, pld: 0.425, depth: 1.2, half: 1.83 }, belts: &[(10.0, 15.0, 21.0), (16.0, 21.0, 27.0), (25.0, 30.0, 36.0)], flange_t: 1.5, material: ALU,
        bores: &[8.0, 10.0, 6.0, 5.0, 6.35, 12.0, 14.0, 15.0, 16.0, 19.0, 20.0, 25.0],
        pulleys: &[
            (12.0, 23.0, 12.0), (14.0, 26.0, 14.0), (15.0, 28.0, 16.0), (16.0, 30.0, 18.0), (18.0, 32.0, 20.0), (19.0, 36.0, 22.0), (20.0, 36.0, 23.0), (22.0, 38.0, 24.0), (24.0, 42.0, 26.0), (25.0, 44.0, 26.0),
            (27.0, 48.0, 30.0), (28.0, 48.0, 32.0), (30.0, 51.0, 34.0), (32.0, 54.0, 38.0), (36.0, 62.0, 38.0), (40.0, 67.0, 40.0), (42.0, 71.0, 40.0), (44.0, 0.0, 45.0), (48.0, 0.0, 50.0), (60.0, 0.0, 65.0),
        ],
    },
    Range {
        name: "T2.5", profile: Profile { kernel: "T2.5", pitch: 2.5, pld: 0.3, depth: 0.7, half: 1.07 }, belts: &[(6.0, 10.0, 16.0)], flange_t: 1.0, material: ALU,
        bores: &[5.0, 6.0, 8.0, 4.0, 3.0, 6.35, 10.0, 12.0],
        pulleys: &[
            (12.0, 13.0, 8.0), (14.0, 15.0, 9.0), (15.0, 15.0, 9.0), (16.0, 16.0, 10.0), (18.0, 18.0, 11.0), (19.0, 18.5, 12.0), (20.0, 19.5, 13.0), (22.0, 21.0, 14.0), (24.0, 23.0, 15.0), (25.0, 23.0, 16.0),
            (28.0, 26.0, 18.0), (30.0, 28.0, 20.0), (32.0, 29.0, 20.0), (36.0, 32.0, 22.0), (40.0, 36.0, 26.0), (44.0, 39.0, 28.0), (48.0, 42.0, 30.0), (60.0, 52.0, 36.0),
        ],
    },
    Range {
        name: "T10", profile: Profile { kernel: "T10", pitch: 10.0, pld: 0.925, depth: 2.5, half: 3.63 }, belts: &[(16.0, 21.0, 31.0), (25.0, 30.0, 40.0), (32.0, 37.0, 47.0), (50.0, 56.0, 66.0)], flange_t: 1.5, material: ALU,
        bores: &[15.0, 20.0, 12.0, 10.0, 14.0, 16.0, 19.0, 24.0, 25.0, 28.0, 30.0, 35.0, 40.0],
        pulleys: &[
            (12.0, 42.0, 28.0), (14.0, 48.0, 32.0), (15.0, 51.0, 32.0), (16.0, 54.0, 35.0), (18.0, 60.0, 40.0), (19.0, 66.0, 44.0), (20.0, 66.0, 46.0), (22.0, 75.0, 52.0), (24.0, 83.0, 58.0), (25.0, 83.0, 60.0),
            (27.0, 91.0, 60.0), (28.0, 93.0, 60.0), (30.0, 98.0, 60.0), (32.0, 106.0, 65.0), (36.0, 119.0, 70.0), (40.0, 131.0, 80.0), (44.0, 0.0, 88.0), (48.0, 0.0, 95.0), (60.0, 0.0, 110.0),
        ],
    },
];
/// The teeth asked for most, across the ranges.
const USUAL_TEETH: &[f64] = &[20.0, 24.0, 30.0, 36.0, 16.0, 15.0, 40.0, 18.0, 32.0, 28.0, 48.0, 60.0];

impl Range {
    /// What a pulley can be bored to: a wall is left for the set screws and under the grooves; no smaller than a fifth of the hub, which is about its pilot bore.
    fn bores(&self, (teeth, _, hub): (f64, f64, f64)) -> Vec<f64> {
        let root = self.profile.tip_d(teeth) - 2.0 * (self.profile.depth + CLEARANCE);
        let most = (hub - (0.3 * hub).max(5.0)).min(root - 3.0);
        self.bores.iter().copied().filter(|b| *b <= most && *b >= 0.2 * hub).collect()
    }
    /// The teeth there are, the usual one first.
    fn teeth(&self) -> Vec<f64> {
        let first = USUAL_TEETH.iter().copied().find(|t| self.pulleys.iter().any(|p| p.0 == *t));
        listed(first.into_iter().chain(self.pulleys.iter().map(|p| p.0).filter(|t| Some(*t) != first)))
    }
}
fn range_of(ranges: &'static [Range], name: &str) -> Option<&'static Range> { ranges.iter().find(|r| r.name == name) }

fn range_part(ranges: &'static [Range], family: &str, args: &[&str]) -> Option<Part> {
    let [name, teeth, belt, bore] = args else { return None };
    let r = range_of(ranges, name)?;
    let teeth = value(teeth, 1.0, 400.0)?;
    let &row = r.pulleys.iter().find(|p| p.0 == teeth)?;
    let belt = value(belt, 1.0, 400.0)?;
    let &(_, face, length) = r.belts.iter().find(|b| b.0 == belt)?;
    let bore = value(bore, 1.0, 400.0).filter(|b| r.bores(row).contains(b))?;
    let (_, flange, hub) = row;
    let flange_t = if flange > 0.0 { r.flange_t } else { 0.0 };
    let hub_l = length - face;
    let wanted = match bore { b if b <= 5.0 => 3.0, b if b <= 8.0 => 4.0, b if b <= 14.0 => 5.0, b if b <= 22.0 => 6.0, _ => 8.0 };
    let screw = [8.0, 6.0, 5.0, 4.0, 3.0].into_iter().find(|s| *s <= wanted && *s <= hub_l - 1.5)?;
    let p = Pulley { profile: &r.profile, teeth, toothed: face - 2.0 * flange_t, bore, flange, flange_t, hub, hub_l, screw, material: r.material.0, colour: r.material.1 };
    let called = format!("{family}{name}");
    Some(Part {
        title: format!("{called} pulley {}T, {} mm belt, {} mm bore", num(teeth), num(belt), num(bore)),
        description: format!("{called} timing pulley, {} mm pitch: {} teeth, {} mm bore, for a {} mm belt; pitch diameter {:.2} mm, {}, hub {} mm, {} mm long, two M{} set screws at 90°", num(r.profile.pitch), num(teeth), num(bore), num(belt), r.profile.pitch_d(teeth), if flange > 0.0 { format!("flanges {} mm", num(flange)) } else { "no flanges".into() }, num(hub), num(length), num(screw)),
        note: "Drawn by Junction. The pitch, the teeth, the bore and the belt it is for are exact. The flanges, the hub, the widths and the set screws are typical of pilot bore pulleys and vary from maker to maker: check them against the pulley you buy. The set screws are not drawn, only their holes, and there is no keyway.".into(),
        draw: p.draw(),
    })
}
fn range_options(ranges: &'static [Range], so_far: &[&str]) -> Vec<Opt> {
    let r = so_far.first().and_then(|n| range_of(ranges, n)).unwrap_or(&ranges[0]);
    let teeth = r.teeth();
    let chosen = so_far.get(1).and_then(|t| t.parse::<f64>().ok()).filter(|t| teeth.contains(t)).unwrap_or(teeth[0]);
    let row = r.pulleys.iter().find(|p| p.0 == chosen).unwrap_or(&r.pulleys[0]);
    vec![Opt::of("Profile", &ranges.iter().map(|r| r.name).collect::<Vec<_>>()), Opt::nums("Teeth", &teeth, "teeth"), Opt::nums("Belt width", &r.belts.iter().map(|b| b.0).collect::<Vec<_>>(), "mm"), Opt::nums("Bore", &listed(r.bores(*row)), "mm")]
}
/// The pulleys of a range that a search names. `wanted`: its profiles that were named (all of them: only the family was).
fn range_find(wanted: &[&'static Range], a: &Asked, most: usize) -> Vec<Found> {
    let mut hits: Vec<(f64, Found)> = Vec::new();
    for (n, r) in wanted.iter().enumerate() { for row in r.pulleys { for (w, belt) in r.belts.iter().enumerate() { for bore in r.bores(*row) {
        if a.pitch.is_some_and(|p| p != r.profile.pitch) { continue; }
        let Some(score) = a.fits(row.0, belt.0, bore) else { continue };
        let teeth = USUAL_TEETH.iter().position(|t| *t == row.0).unwrap_or(USUAL_TEETH.len());
        let b = r.bores.iter().position(|b| *b == bore).unwrap_or(0);
        hits.push((teeth as f64 + 2.5 * b as f64 + 6.0 * w as f64 + 0.5 * n as f64, found(if wanted.len() == 1 { score.max(SIZED) } else { score }, &[r.name, &num(row.0), &num(belt.0), &num(bore)])));
    } } } }
    hits.sort_by(|x, y| x.0.total_cmp(&y.0));
    hits.into_iter().take(most).map(|h| h.1).collect()
}
fn pulley_said(q: &Query) -> bool { q.any(TIMING) || q.any(&["pulley", "timing", "synchronous wheel"]) }

fn htd_find(q: &Query) -> Vec<Found> {
    if other_pulley(q) || gt2_named(q) || q.any(&["idler", "tensioner", "clamp", "gt3", "3gt", "5gt", "8gt", "rpp", "std", "s3m", "s5m", "s8m"]) || (q.has("belt") && !q.has("pulley")) { return Vec::new(); }
    let named: Vec<&Range> = HTD.iter().filter(|r| q.any(&[r.name, &format!("htd{}", r.name), &format!("htd {}", r.name), &format!("hdt {}", r.name)])).collect();
    let htd = q.has("htd") || q.any(&["htd3m", "htd5m", "htd8m"]);
    let a = asked(q);
    if !named.is_empty() { return if htd || pulley_said(q) { range_find(&named, &a, 12) } else { Vec::new() }; }
    if htd { return range_find(&HTD.iter().collect::<Vec<_>>(), &a, 12); }
    // "timing pulley": two of these after the GT2 ones
    if q.any(TIMING) && !other_profile(q) && a == Asked::default() { return range_find(&[&HTD[0]], &a, 2).into_iter().map(|f| Found { score: NAMED, ..f }).collect(); }
    Vec::new()
}

fn tpulley_find(q: &Query) -> Vec<Found> {
    if other_pulley(q) || gt2_named(q) || q.any(&["idler", "tensioner", "clamp", "htd", "at5", "at10", "at3"]) || (q.has("belt") && !q.has("pulley")) { return Vec::new(); }
    // the designation of DIN 7721: "27 T5/20-2" is 27 mm long (for a 16 mm belt), T5, 20 teeth, two flanges
    for r in T {
        let p = r.name.to_lowercase();
        let t = q.text().replace(&format!("{p} / "), &format!("{p}/")).replace(&format!("{p} /"), &format!("{p}/"));
        let Some(at) = t.find(&format!("{p}/")) else { continue };
        let Some(teeth) = t[at + p.len() + 1..].split(|c: char| !c.is_ascii_digit()).next().and_then(|n| n.parse::<f64>().ok()) else { continue };
        let length = t[..at].trim_end().rsplit(' ').next().and_then(|n| n.parse::<f64>().ok());
        let belt = length.and_then(|l| r.belts.iter().find(|b| b.2 == l)).map(|b| b.0);
        if length.is_some() && belt.is_none() { return Vec::new(); }
        let words = asked(q);
        return range_find(&[r], &Asked { teeth: Some(teeth), belt: belt.or(words.belt), bore: words.bore, ..Asked::default() }, 12);
    }
    let named: Vec<&Range> = T.iter().filter(|r| q.has(r.name)).collect();
    let a = asked(q);
    if !named.is_empty() { return if pulley_said(q) { range_find(&named, &a, 12) } else { Vec::new() }; }
    if q.any(TIMING) && !other_profile(q) && a == Asked::default() { return range_find(&[&T[0]], &a, 1).into_iter().map(|f| Found { score: NAMED, ..f }).collect(); }
    Vec::new()
}

// ------------------------------------------------------------------ GT2 belts

/// A GT2 belt is 1.38 mm thick: this much from its back to the land between two teeth, the rest is the teeth.
const BACK: f64 = 0.63;
/// Half a tooth's width at the land.  A tooth is drawn as one arc through its tip, which stays inside a pulley's groove:
/// two faces a tooth, where the kernel's own belt has six.
const TOOTH: f64 = 0.62;
/// The same tooth in the small picture of the results: along the belt, and how deep.
const ROUGH: [P; 3] = [[-0.45, 0.56], [0.0, 0.75], [0.45, 0.56]];
/// A belt of more teeth than this is drawn without them (two faces a tooth, and a part is to stay under 500).
const MOST_TEETH: f64 = 240.0;
/// The teeth of the two pulleys a closed belt is drawn round.
const ROUND: f64 = 20.0;
const BLACK: &str = "#25272a";
/// Usual lengths of closed belts, the most asked for first; any whole number of teeth can be typed.
const LOOPS: &[f64] = &[
    200.0, 280.0, 400.0, 110.0, 610.0, 158.0, 300.0, 852.0, 112.0, 122.0, 130.0, 140.0, 150.0, 160.0, 170.0, 180.0, 188.0, 190.0, 202.0, 210.0, 220.0, 232.0, 240.0, 250.0, 260.0, 320.0, 340.0, 360.0, 380.0, 420.0, 440.0,
    460.0, 480.0, 500.0, 520.0, 560.0, 600.0, 640.0, 680.0, 700.0, 740.0, 760.0, 800.0, 900.0, 960.0, 1000.0, 1100.0, 1140.0, 1220.0, 1280.0, 1350.0, 1500.0,
];
const LOOP_LEAST: f64 = 80.0;
const LOOP_MOST: f64 = 3000.0;
/// Straight stretches to start from; any length can be typed.
const RUNS: &[f64] = &[300.0, 1000.0, 500.0, 100.0, 200.0, 150.0, 250.0, 400.0, 600.0, 800.0, 1500.0, 2000.0];
const RUN_LEAST: f64 = 10.0;
const RUN_MOST: f64 = 5000.0;

/// The pitch line of a belt round two equal pulleys of pitch radius `r`, the first at the origin, the second at (`c`, 0): counter-clockwise from the top of the first.
struct Way { r: f64, c: f64 }
impl Way {
    fn round(&self) -> f64 { std::f64::consts::PI * self.r }
    fn length(&self) -> f64 { 2.0 * (self.round() + self.c) }
    /// The point `out` outside the pitch line at the distance `s` along it, and the centre of the pulley it is on (none: it is between them).
    fn at(&self, s: f64, out: f64) -> (P, Option<P>) {
        let (s, half, r) = (s.rem_euclid(self.length()), self.round() + self.c, self.r + out);
        // the second half of the way is the first turned about the point between the pulleys
        let (first, s) = (s < half, s % half);
        let (p, wheel) = if s <= self.round() { let a = std::f64::consts::FRAC_PI_2 + s / self.r; ([r * a.cos(), r * a.sin()], Some([0.0, 0.0])) } else { ([s - self.round(), -r], None) };
        let turned = |p: P| if first { p } else { [self.c - p[0], -p[1]] };
        (turned(p), wheel.map(turned))
    }
    /// The outline `out` outside the pitch line.
    fn outline(&self, out: f64) -> Loop { let r = self.r + out; pen([0.0, r]).arc([0.0, 0.0], [0.0, -r], true).line([self.c, -r]).arc([self.c, 0.0], [self.c, r], true).close() }
    /// The inside of the belt: `n` teeth and the lands between them, a tooth on the −X side of the first pulley. `fine`: teeth as arcs, else roughly, for the picture.
    fn teeth(&self, n: usize, fine: bool) -> Loop {
        let land = -GT2.pld;
        let from = self.round() / 2.0;
        let mut p = pen(self.at(from - TOOTH, land).0);
        for i in 0..n {
            let s = from + GT2.pitch * i as f64;
            let (a, tip, (b, wheel)) = (self.at(s - TOOTH, land).0, self.at(s, land - GT2.depth).0, self.at(s + TOOTH, land));
            p = if fine { p.arc(centre(a, tip, b), b, false) } else { ROUGH.iter().fold(p, |p, [x, h]| p.line(self.at(s + x, land - h).0)).line(b) };
            let (next, there) = self.at(s + GT2.pitch - TOOTH, land);
            p = match (wheel, there) { (Some(c), Some(d)) if fine && c == d => p.arc(c, next, true), _ => p.line(next) };
        }
        p.close()
    }
}
/// The centre of the circle through three points.
fn centre(a: P, b: P, c: P) -> P {
    let q = |p: P| p[0] * p[0] + p[1] * p[1];
    let d = 2.0 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
    [(q(a) * (b[1] - c[1]) + q(b) * (c[1] - a[1]) + q(c) * (a[1] - b[1])) / d, (q(a) * (c[0] - b[0]) + q(b) * (a[0] - c[0]) + q(c) * (b[0] - a[0])) / d]
}

fn belt_part(args: &[&str]) -> Option<Part> {
    let [length, width] = args else { return None };
    let length = value(length, LOOP_LEAST, LOOP_MOST).filter(|l| l % GT2.pitch == 0.0)?;   // whole teeth
    let width = value(width, 1.0, 100.0).filter(|w| BELTS.contains(w))?;
    let n = length / GT2.pitch;
    let way = Way { r: GT2.pitch_d(ROUND) / 2.0, c: length / 2.0 - ROUND * GT2.pitch / 2.0 };
    let toothed = n <= MOST_TEETH;
    let mut d = Draw::new("rubber");
    d.colour(BLACK);
    d.prism("belt", "Belt", Op::New, Axis::Z, 0.0, width, &[way.outline(BACK - GT2.pld)]);
    d.prism("inside", if toothed { "Teeth" } else { "Inside" }, Op::Cut, Axis::Z, 0.0, width, &[if toothed { way.teeth(n as usize, true) } else { way.outline(-GT2.pld) }]);
    // in the results a short belt stands for all of them: a long one would be a line
    let short = Way { r: way.r, c: 24.0 };
    d.picture(vec![short.outline(BACK - GT2.pld).points(), short.teeth((short.length() / GT2.pitch).round() as usize, false).points()]);
    Some(Part {
        title: format!("GT2 belt loop {} mm, {} mm wide", num(length), num(width)),
        description: format!("Closed GT2 (2GT) timing belt {0}-2GT-{1}: {2} teeth, {0} mm long round the pitch line, {1} mm wide, 1.38 mm thick; drawn round two {3}-tooth pulleys {4} mm apart", num(length), num(width), num(n), num(ROUND), num(way.c)),
        note: format!("Drawn by Junction as it lies round two equal {}-tooth GT2 pulleys, the first with its axis at the part's origin and the second {} mm along X{}. Round other pulleys it has another shape, and their centres another distance. {}", num(ROUND), num(way.c), if n % 2.0 == 0.0 { "" } else { ", turned half a tooth" }, teeth_note(toothed)),
        draw: d,
    })
}
fn teeth_note(toothed: bool) -> &'static str { if toothed { "The teeth are a little simpler than the real ones, to keep the part light." } else { "Its teeth are left out, to keep the part light: it is drawn as thick as its back, 0.63 mm, which lies on the pulleys' teeth. With them it is 1.38 mm thick." } }

fn open_part(args: &[&str]) -> Option<Part> {
    let [width, length] = args else { return None };
    let width = value(width, 1.0, 100.0).filter(|w| BELTS.contains(w))?;
    let length = value(length, RUN_LEAST, RUN_MOST)?;
    let n = (length / GT2.pitch).floor();
    let toothed = n <= MOST_TEETH;
    let mut d = Draw::new("rubber");
    d.colour(BLACK);
    d.prism("belt", "Belt", Op::New, Axis::Z, 0.0, width, &[run(length, if toothed { n as usize } else { 0 }, true)]);
    d.picture(vec![run(14.0, 7, false).points()]);
    Some(Part {
        title: format!("GT2 belt {} mm straight, {} mm wide", num(length), num(width)),
        description: format!("Straight run of GT2 (2GT) timing belt, open at both ends: {} mm long, {} mm wide, 1.38 mm thick, {} teeth of 2 mm pitch", num(length), num(width), num(n)),
        note: format!("Drawn by Junction for the stretch of belt between two pulleys: it lies along X with its pitch line on Y = 0 and its teeth towards −Y. {}", teeth_note(toothed)),
        draw: d,
    })
}
/// A straight belt from the side, centred along x, its pitch line on y = 0 and `n` teeth downwards.
fn run(length: f64, n: usize, fine: bool) -> Loop {
    let (e, land) = (length / 2.0, -GT2.pld);
    let mut p = pen([-e, land]);
    for i in 0..n {
        let x = GT2.pitch * (i as f64 - (n as f64 - 1.0) / 2.0);
        let (a, tip, b) = ([x - TOOTH, land], [x, land - GT2.depth], [x + TOOTH, land]);
        p = p.line(a);
        p = if fine { p.arc(centre(a, tip, b), b, true) } else { ROUGH.iter().fold(p, |p, [dx, h]| p.line([x + dx, land - h])).line(b) };
    }
    p.line([e, land]).line([e, BACK - GT2.pld]).line([-e, BACK - GT2.pld]).close()
}

/// How many belts to answer with, closed and straight.
fn belts_asked(q: &Query, a: &Asked) -> (usize, usize) {
    let named = gt2_named(q);
    if q.any(NOT_A_BELT) || other_belt(q) || (!named && other_profile(q)) || a.pitch.is_some_and(|p| p != GT2.pitch) { return (0, 0); }
    // a length says a belt too: "200-2GT-6", "GT2 400mm" (no pulley has a size of more than 80)
    let belt = q.any(&["belt", "loop"]) || a.length.is_some() || a.loose.iter().any(|l| *l > 80.0);
    // "GT2", "GT2 6 mm": one of each, after the pulleys
    if named && !belt { return if a.only_a_width() { (1, 1) } else { (0, 0) }; }
    if !(named || q.any(&["timing belt", "synchronous belt", "toothed belt"]) || q.has("belt") && plain(q, &["belt"])) { return (0, 0); }
    let closed = q.any(&["closed", "loop", "endless", "continuous"]);
    let open = q.any(&["open", "straight", "strip", "cut", "roll", "run"]) || (a.metres && !closed);
    match (closed, open) { (true, false) => (12, 0), (false, true) => (0, 12), _ if a.teeth.is_some() => (12, 0), _ => (5, 5) }
}
/// With one of these words it is something for a belt.
const NOT_A_BELT: &[&str] = &["pulley", "idler", "bore", "shaft", "clamp", "clip", "holder", "tensioner", "gear", "wheel", "sprocket", "sander", "grinder", "cover", "guard", "mount", "bracket", "actuator", "module", "stage", "rail", "cutter"];
/// Belts without teeth.
fn other_belt(q: &Query) -> bool { q.any(&["v belt", "vee belt", "vbelt", "poly v", "ribbed", "serpentine", "flat belt", "round belt", "conveyor"]) }

/// The belts of the lengths and widths that were asked for, the usual ones first: `most` of them.
fn belt_hits(a: &Asked, most: usize, usual: &[f64], may: fn(f64) -> bool, found_as: fn(u8, &str, &str) -> Found) -> Vec<Found> {
    if most == 0 { return Vec::new(); }
    let length = a.length.or(a.teeth.map(|t| t * GT2.pitch));
    // besides the usual lengths one of the searcher's own; a small number is a length only when the width is known
    let own: Vec<f64> = length.into_iter().chain(a.loose.iter().copied().filter(|l| *l >= 30.0 || a.belt.is_some())).map(round).filter(|l| may(*l) && !usual.contains(l)).collect();
    let mut hits: Vec<(usize, Found)> = Vec::new();
    for (n, l) in own.iter().chain(usual).enumerate() { for (w, width) in BELTS.iter().enumerate() {
        if let Some(score) = a.matches(&[(length, *l), (a.belt, *width)]) { hits.push((n + 12 * w, found_as(score, &num(*l), &num(*width)))); }
    } }
    hits.sort_by_key(|h| h.0);
    hits.into_iter().take(most).map(|h| h.1).collect()
}
fn belt_find(q: &Query) -> Vec<Found> { let a = belt_asked(q); belt_hits(&a, belts_asked(q, &a).0, LOOPS, |l| (LOOP_LEAST..=LOOP_MOST).contains(&l) && l % GT2.pitch == 0.0, |s, l, w| found(s, &[l, w])) }
fn open_find(q: &Query) -> Vec<Found> { let a = belt_asked(q); belt_hits(&a, belts_asked(q, &a).1, RUNS, |l| (RUN_LEAST..=RUN_MOST).contains(&l), |s, l, w| found(s, &[w, l])) }

// ------------------------------------------------------------------ what was asked for

/// The sizes a search says, each by the word beside it, and the numbers said without one.
#[derive(Debug, Default, PartialEq)]
struct Asked {
    teeth: Option<f64>, belt: Option<f64>, bore: Option<f64>, length: Option<f64>, pitch: Option<f64>,
    /// the shafts of the motor it is for
    motor: &'static [f64],
    /// the length was said in metres, as of belt from the roll
    metres: bool,
    loose: Vec<f64>,
}
#[derive(Clone, Copy, PartialEq)]
enum Of { Teeth, Belt, Bore, Length, Metres, Pitch, Nema }
impl Asked {
    fn set(&mut self, of: Of, v: f64) {
        let to = match of {
            Of::Teeth => &mut self.teeth, Of::Belt => &mut self.belt, Of::Bore => &mut self.bore, Of::Length => &mut self.length, Of::Pitch => &mut self.pitch,
            Of::Metres => { self.length.get_or_insert(v * 1000.0); self.metres = true; return; }
            Of::Nema => { self.motor = match v as i64 { 8 => &[4.0], 11 | 14 | 16 | 17 => &[5.0], 23 => &[6.35, 8.0, 10.0], 24 => &[8.0, 10.0], 34 => &[14.0, 12.7], _ => &[] }; return; }
        };
        to.get_or_insert(v);
    }
    fn knows(&self, of: Of) -> bool { match of { Of::Teeth => self.teeth.is_some(), Of::Belt => self.belt.is_some(), Of::Bore => self.bore.is_some(), Of::Length | Of::Metres => self.length.is_some(), Of::Pitch => self.pitch.is_some(), Of::Nema => !self.motor.is_empty() } }
    /// Nothing is said but, at most, a belt's width: that fits pulleys, idlers and belts.
    fn only_a_width(&self) -> bool { *self == Asked { belt: self.belt, pitch: self.pitch, loose: self.loose.clone(), ..Asked::default() } && self.loose.iter().all(|l| BELTS.contains(l)) }
}

/// For a pulley: "belt" is the word beside its width ("6 mm belt").
fn asked(q: &Query) -> Asked { read(q, |w| match w {
    "t" | "tooth" | "teeth" | "groove" | "grooves" => Some(Of::Teeth),
    "belt" | "belts" | "wide" | "width" | "w" => Some(Of::Belt),
    "bore" | "bores" | "shaft" | "shafts" | "id" | "hole" | "axle" | "bearing" | "b" => Some(Of::Bore),
    "pitch" => Some(Of::Pitch),
    "nema" => Some(Of::Nema),
    _ => None,
}) }
/// For a belt: "belt" is what is asked for, and a number beside it may be any of its sizes.
fn belt_asked(q: &Query) -> Asked {
    let mut a = read(q, |w| match w {
        "t" | "tooth" | "teeth" => Some(Of::Teeth),
        "wide" | "width" | "w" => Some(Of::Belt),
        "long" | "length" | "perimeter" | "circumference" => Some(Of::Length),
        "m" | "meter" | "meters" | "metre" | "metres" => Some(Of::Metres),
        "pitch" => Some(Of::Pitch),
        _ => None,
    });
    if q.any(&["gt2 2m", "2gt 2m"]) && a.length == Some(2000.0) { a.length = None; a.metres = false; }   // the profile's name, not two metres
    a
}
/// A number in millimetres: "6", "6mm" (in "GT2-6mm"), "1/4", "0.25in".
fn millimetres(w: &str) -> Option<f64> {
    if let Some(n) = w.strip_suffix("in") { return super::threads::inch_value(n).map(|v| v * 25.4); }
    if w.contains('/') { return super::threads::inch_value(w).map(|v| v * 25.4); }
    w.strip_suffix("mm").unwrap_or(w).parse::<f64>().ok().filter(|v| v.is_finite())
}
/// Does the word after the number at `j` say what it is?  "belt 20 teeth": yes.  "bore 8 belt 10": no, "belt" has a number of its own.
fn claimed(words: &[&str], j: usize, label: fn(&str) -> Option<Of>) -> bool {
    words.get(j + 1).is_some_and(|w| label(w).is_some()) && !(words.get(j + 2).is_some_and(|w| millimetres(w).is_some()) && !claimed(words, j + 2, label))
}
fn read(q: &Query, label: fn(&str) -> Option<Of>) -> Asked {
    // "GT2-20T-W6-B5", "20-tooth": a hyphen parts words here
    let words: Vec<&str> = q.text().split(|c: char| c.is_whitespace() || c == '-').filter(|w| !w.is_empty()).collect();
    let mut a = Asked::default();
    let mut used = vec![false; words.len()];
    // a number and what it is in one word: "20t", "20teeth", "w6", "b5", "nema17"
    for (i, w) in words.iter().enumerate() {
        let n = w.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(w.len());
        let said = if n > 0 { label(&w[n..]).zip(w[..n].parse::<f64>().ok()) } else { ["w", "b", "nema"].iter().find_map(|l| label(l).zip(w.strip_prefix(l).and_then(|n| n.parse::<f64>().ok()))) };
        if let Some((of, v)) = said { a.set(of, v); used[i] = true; }
    }
    // a word beside its number: the one before it ("5 mm bore"), else the one after ("bore 5", "bore diameter 5")
    for (i, w) in words.iter().enumerate() {
        let Some(of) = label(w).filter(|of| !a.knows(*of)) else { continue };
        let before = i.checked_sub(1).filter(|_| of != Of::Nema);
        let after = i + 1 + usize::from(words.get(i + 1).is_some_and(|w| matches!(*w, "dia" | "diameter" | "size" | "of" | "is" | "=")));
        let at = before.into_iter().chain((!claimed(&words, after, label)).then_some(after)).find_map(|j| words.get(j).filter(|_| !used[j]).and_then(|w| millimetres(w)).map(|v| (j, v)));
        if let Some((j, v)) = at { used[j] = true; a.set(of, v); }
    }
    a.loose = words.iter().zip(&used).filter(|(_, u)| !**u).filter_map(|(w, _)| millimetres(w)).collect();
    // "2 mm GT2 belt": nothing here has a size of 2, so it is the pitch
    if let Some(i) = a.loose.iter().position(|l| *l == GT2.pitch).filter(|_| a.pitch.is_none()) { a.loose.remove(i); a.pitch = Some(GT2.pitch); }
    a
}
fn same(a: f64, b: f64) -> bool { (a - b).abs() < 0.011 }

impl Asked {
    /// How well a pulley of these sizes is what was asked for: None when it is not.
    fn fits(&self, teeth: f64, belt: f64, bore: f64) -> Option<u8> {
        let motor = self.motor.iter().any(|s| same(*s, bore));
        if self.bore.is_none() && !self.motor.is_empty() && !motor { return None; }
        let want = self.bore.or((motor && !self.loose.iter().any(|l| same(*l, bore))).then_some(bore));
        self.matches(&[(self.teeth, teeth), (self.belt, belt), (want, bore)])
    }
    /// Each size that was said, and what the part has. A number that no word spoke of may be any size not said otherwise.
    fn matches(&self, sizes: &[(Option<f64>, f64)]) -> Option<u8> {
        let mut open: Vec<f64> = Vec::new();
        for (want, has) in sizes { match want { Some(w) if same(*w, *has) => {} Some(_) => return None, None => open.push(*has) } }
        for l in &self.loose { let at = open.iter().position(|o| same(*o, *l))?; open.remove(at); }
        Some(match open.len() { 0 => EXACT, n if n == sizes.len() => NAMED, _ => SIZED })
    }
}

/// Words that say another kind of pulley or belt is meant.
fn other_pulley(q: &Query) -> bool {
    q.any(&["v belt", "vee belt", "vbelt", "v pulley", "v groove", "v grooved", "poly v", "ribbed", "serpentine", "flat belt", "round belt", "conveyor", "cable", "rope", "wire", "wire rope", "sheave", "chain", "clothesline", "lifting", "hoist", "snatch", "pulley block", "crowned"])
}
/// With a pulley, belt or idler named and nothing beside it but sizes and words like these, the timing ones are meant: the catalogue has no others.
const SAYS_NOTHING: &[&str] = &[
    "a", "an", "and", "for", "of", "the", "with", "x", "m", "w", "b", "t", "printer", "printers", "cnc", "motor", "stepper", "drive", "transmission", "power", "small", "aluminium", "aluminum", "metal", "rubber", "black",
    "teeth", "tooth", "toothed", "bore", "shaft", "hole", "wide", "width", "long", "length", "dia", "diameter", "pitch", "flange", "flanges", "flanged", "hub", "set", "screw", "screws", "closed", "loop", "endless", "open", "straight", "strip", "belt", "meter", "meters", "metre", "metres",
];
fn plain(q: &Query, nouns: &[&str]) -> bool {
    q.text().split(|c: char| c.is_whitespace() || c == '-').all(|w| w.is_empty() || w.starts_with(|c: char| c.is_ascii_digit()) || w.starts_with("nema") || nouns.contains(&w.trim_end_matches('s')) || SAYS_NOTHING.contains(&w))
}
const TIMING: &[&str] = &["timing pulley", "timing belt pulley", "belt pulley", "toothed pulley", "toothed belt pulley", "synchronous pulley", "synchronous belt pulley", "sync pulley", "timing wheel", "synchronous wheel", "timing gear"];
fn gt2_named(q: &Query) -> bool { q.any(&["gt2", "2gt", "gt 2", "2 gt", "gt2 2m", "2mgt", "gates gt2"]) }
/// Another belt profile is named.
fn other_profile(q: &Query) -> bool { q.any(&["htd", "gt3", "3gt", "gt5", "5gt", "gt8", "8gt", "mxl", "xl", "xxl", "at3", "at5", "at10", "t2.5", "t5", "t10", "t20", "3m", "5m", "8m", "14m", "s2m", "s3m", "s5m", "s8m"]) }

fn gt2_find(q: &Query) -> Vec<Found> {
    if other_pulley(q) || other_profile(q) || q.any(&["idler", "tensioner", "bearing", "smooth", "toothless", "belt clamp", "belt loop", "closed loop"]) { return Vec::new(); }
    let pulley = q.any(&["pulley", "timing gear", "timing wheel", "synchronous wheel"]);
    let (named, timing) = (gt2_named(q), q.any(TIMING));
    let a = asked(q);
    // "GT2 belt" asks for the belt; "GT2 belt 20T" and "GT2 belt 5 mm bore" cannot
    let belt = q.any(&["belt", "loop", "clamp"]) && a.bore.is_none() && !a.teeth.is_some_and(|t| t * GT2.pitch < LOOP_LEAST);
    // "pulley 50 mm" may be a diameter
    if !(named && (pulley || !belt) || timing || q.has("pulley") && plain(q, &["pulley"]) && a.loose.iter().all(|l| *l <= 15.0)) { return Vec::new(); }
    if a.pitch.is_some_and(|p| p != GT2.pitch) { return Vec::new(); }
    let mut hits: Vec<(f64, Found)> = Vec::new();
    for (t, p) in GT2_PULLEYS.iter().enumerate() { for (w, belt) in BELTS.iter().enumerate() { for (b, bore) in BORES.iter().enumerate().filter(|b| *b.1 >= p.4 && *b.1 <= p.5) {
        let Some(score) = a.fits(p.0, *belt, *bore) else { continue };
        // the usual ones first: a 6 mm belt before all others, then the usual teeth and bores mixed
        hits.push((t as f64 + 2.5 * b as f64 + [0.0, 14.0, 12.0, 24.0][w], found(score, &[&num(p.0), &num(*belt), &num(*bore)])));
    } } }
    hits.sort_by(|x, y| x.0.total_cmp(&y.0));
    // a search shows eight: leave places for the idlers and belts, or for the other pulleys, when nothing says which
    let most = if !pulley && a.only_a_width() { 4 } else if timing && !named && a == Asked::default() { 5 } else { 12 };
    hits.into_iter().take(most).map(|h| h.1).collect()
}

fn gt2_options(so_far: &[&str]) -> Vec<Opt> {
    let row = so_far.first().and_then(|t| t.parse().ok()).and_then(gt2_row).unwrap_or(&GT2_PULLEYS[0]);
    vec![Opt::nums("Teeth", &listed(GT2_PULLEYS.iter().map(|p| p.0)), "teeth"), Opt::nums("Belt width", BELTS, "mm"), Opt::nums("Bore", &listed(gt2_bores(row)), "mm")]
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
    Family {
        key: "htd", name: "HTD timing pulleys", group: "Power transmission", kind: "Timing pulleys", standard: "HTD",
        words: "htd 3m 5m 8m timing pulley belt pulley toothed pulley synchronous pulley curvilinear teeth tooth bore flange hub pilot set screw cnc",
        options: |a| range_options(HTD, a), find: htd_find, part: |a| range_part(HTD, "HTD ", a), samples: &[&["3M", "12", "9", "5"], &["5M", "20", "15", "8"], &["5M", "72", "15", "12"], &["8M", "24", "20", "30"]],
    },
    Family {
        key: "tpulley", name: "T2.5, T5 and T10 timing pulleys", group: "Power transmission", kind: "Timing pulleys", standard: "DIN 7721",
        words: "t2.5 t5 t10 timing pulley belt pulley toothed pulley synchronous pulley trapezoidal metric teeth tooth bore flange hub pilot set screw aluminium din 7721",
        options: |a| range_options(T, a), find: tpulley_find, part: |a| range_part(T, "", a), samples: &[&["T2.5", "20", "6", "5"], &["T5", "20", "10", "8"], &["T10", "20", "16", "30"], &["T10", "60", "16", "40"]],
    },
    Family {
        key: "gt2belt", name: "GT2 belts, closed", group: "Power transmission", kind: "Timing belts", standard: "GT2 (2GT)",
        words: "gt2 2gt timing belt closed loop endless synchronous toothed belt rubber 2 mm pitch length width teeth 3d printer",
        options: |_| vec![Opt::nums("Length", &listed(LOOPS.iter().copied()), "mm").free(LOOP_LEAST, LOOP_MOST, "mm"), Opt::nums("Belt width", BELTS, "mm")],
        find: belt_find, part: belt_part, samples: &[&["110", "6"], &["200", "6"], &["480", "10"], &["852", "9"]],
    },
    Family {
        key: "gt2open", name: "GT2 belt, straight", group: "Power transmission", kind: "Timing belts", standard: "GT2 (2GT)",
        words: "gt2 2gt timing belt open straight run strip cut length synchronous toothed belt rubber 2 mm pitch width teeth 3d printer",
        options: |_| vec![Opt::nums("Belt width", BELTS, "mm"), Opt::nums("Length", &listed(RUNS.iter().copied()), "mm").free(RUN_LEAST, RUN_MOST, "mm")],
        find: open_find, part: open_part, samples: &[&["6", "100"], &["10", "33.5"], &["6", "1000"]],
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
        assert_eq!(first("GT2 belt 20 teeth 5mm bore"), "gt2:20:6:5");
        // a pulley of no kind named, and one for a motor
        assert_eq!(first("20T pulley"), "gt2:20:6:5");
        assert_eq!(first("pulley 16 teeth 5mm bore"), "gt2:16:6:5");
        assert_eq!(first("3D printer pulley"), "gt2:20:6:5");
        assert_eq!(first("NEMA 17 pulley"), "gt2:20:6:5");
        assert_eq!(first("nema17 stepper motor pulley 16T"), "gt2:16:6:5");
        assert!(ids("NEMA 23 pulley").len() >= 8 && ids("NEMA 23 pulley").iter().all(|i| ["6.35", "8", "10"].contains(&i.rsplit(':').next().unwrap())), "{:?}", ids("NEMA 23 pulley"));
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
            assert!(got.len() >= 5, "{q}: {}", got.len());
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
        assert_eq!(first("GT2 pulley with bearing"), "gt2idler:toothed:20:6:5");
        assert_eq!(first("GT2 16T pulley with 3mm bearing"), "gt2idler:toothed:16:6:3");
        assert_eq!(first("GT2 smooth pulley 5mm"), "gt2idler:smooth:20:6:5");
        assert_eq!(first("3D printer idler pulley"), "gt2idler:toothed:20:6:5");
        assert!(ids("GT2 idler").len() >= 8 && ids("GT2 idler").iter().all(|i| i.starts_with("gt2idler:")));
        assert!(!ids("GT2 20T 5mm bore").iter().any(|i| i.starts_with("gt2idler:")), "a size with GT2 is a pulley's");
        assert!(ids("GT2").iter().any(|i| i.starts_with("gt2idler:")), "GT2 alone shows idlers too");
        assert!(ids("chain idler sprocket").is_empty() && ids("GT2 idler 16T 5mm bore").is_empty());
    }

    #[test]
    fn industrial_pulleys_are_found_as_people_type_them() {
        assert_eq!(first("HTD 5M pulley 20 teeth"), "htd:5M:20:15:8");
        assert_eq!(first("HTD5M pulley 24T 25mm belt 14mm bore"), "htd:5M:24:25:14");
        assert_eq!(first("20-5M-15 pulley"), "htd:5M:20:15:8");
        assert_eq!(first("HTD 3M pulley"), "htd:3M:20:9:5");
        assert_eq!(first("htd 8m 24 tooth pulley bore 25"), "htd:8M:24:20:25");
        assert_eq!(first("5M timing pulley 15 teeth 8mm bore"), "htd:5M:15:15:8");
        assert_eq!(first("HTD pulley"), "htd:5M:20:15:8");
        assert_eq!(first("T5 pulley"), "tpulley:T5:20:10:8");
        assert_eq!(first("T5 timing pulley 20 teeth 16mm belt 10mm bore"), "tpulley:T5:20:16:10");
        assert_eq!(first("27 T5/20-2"), "tpulley:T5:20:16:8");
        assert_eq!(first("T10 pulley 24T"), "tpulley:T10:24:16:15");
        assert_eq!(first("T2.5 belt pulley 16 teeth 4mm bore"), "tpulley:T2.5:16:6:4");
        // the names alone mean other things too
        for q in ["T5", "T10 torx", "6063-T5 extrusion", "5M", "8M cable", "HTD belt", "T5 belt", "AT5 pulley", "XL pulley 20 teeth", "MXL timing pulley"] { assert!(ids(q).is_empty(), "{q}: {:?}", ids(q)); }
        // a profile that is named is the only one answered
        for (q, has) in [("HTD 5M timing pulley", "htd:5M:"), ("T5 timing pulley", "tpulley:T5:"), ("GT2 timing pulley", "gt2:"), ("HTD timing pulley", "htd:")] { assert!(ids(q).len() >= 8 && ids(q).iter().all(|i| i.starts_with(has)), "{q}: {:?}", ids(q)); }
        // one that is not: the GT2 ones first, some of the others among the eight a search shows
        let eight: Vec<String> = ids("timing pulley").into_iter().take(8).collect();
        assert!(eight[0].starts_with("gt2:") && eight.iter().any(|i| i.starts_with("htd:")) && eight.iter().any(|i| i.starts_with("tpulley:")), "{eight:?}");
    }

    #[test]
    fn belts_are_found_as_people_type_them() {
        assert_eq!(first("GT2 belt"), "gt2belt:200:6");
        assert_eq!(first("GT2 belt 280mm"), "gt2belt:280:6");
        assert_eq!(first("GT2 closed loop belt 400mm 10mm wide"), "gt2belt:400:10");
        assert_eq!(first("closed loop timing belt 610mm 6mm"), "gt2belt:610:6");
        assert_eq!(first("200-2GT-6"), "gt2belt:200:6");
        assert_eq!(first("GT2 400mm 10mm"), "gt2belt:400:10");
        assert_eq!(first("GT2 80 6"), "gt2:80:6:5");   // teeth
        assert_eq!(first("GT2 belt length 852 width 9"), "gt2belt:852:9");
        assert_eq!(first("GT2 belt 6mm wide 158mm long"), "gt2belt:158:6");
        assert_eq!(first("GT2 belt 100 teeth"), "gt2belt:200:6");
        assert_eq!(first("GT2 belt loop 274mm"), "gt2belt:274:6");   // not in the list, but whole teeth
        assert_eq!(first("GT2 open belt 500mm"), "gt2open:6:500");
        assert_eq!(first("straight GT2 belt 10mm wide 345mm long"), "gt2open:10:345");
        assert_eq!(first("GT2 belt 12 mm straight, 6 mm wide"), "gt2open:6:12");
        assert_eq!(first("GT2 belt 1 meter"), "gt2open:6:1000");
        assert_eq!(first("GT2 belt 5m"), "gt2open:6:5000");
        assert_eq!(first("GT2 timing belt 15mm"), "gt2belt:200:15");
        assert_eq!(first("GT2-2M belt 2 mm pitch 9mm wide"), "gt2belt:200:9");
        assert_eq!(first("GT2 belt loop 6mm wide 610mm long"), "gt2belt:610:6");
        assert_eq!(first("GT2 200x10"), "gt2belt:200:10");
        assert_eq!(first("GT2 10 inch belt"), "gt2belt:254:6");
        for q in ["belt", "belts", "drive belt", "belt drive", "rubber belt", "6mm belt", "3D printer belt", "GT2-6mm belt", "toothed belt", "GT2 belt 10mm"] {
            let eight: Vec<String> = ids(q).into_iter().take(8).collect();
            assert!(eight.len() == 8 && eight.iter().all(|i| i.starts_with("gt2belt:") || i.starts_with("gt2open:")) && eight[0].starts_with("gt2belt:200:") && eight[7].starts_with("gt2open:"), "{q}: {eight:?}");
        }
        for q in ["GT2 belt clamp", "belt tensioner", "belt sander", "seat belt", "tool belt", "belt buckle", "timing belt cover", "belt 5mm pitch", "HTD 5M belt", "XL timing belt", "belt 5m"] { assert!(!ids(q).iter().any(|i| i.starts_with("gt2belt:") || i.starts_with("gt2open:")), "{q}: {:?}", ids(q)); }
        assert!(ids("timing belt").iter().any(|i| i.starts_with("gt2belt:")) && ids("timing belt").iter().any(|i| i.starts_with("gt2open:")));
        assert!(ids("timing belt").iter().all(|i| i.starts_with("gt2belt:") || i.starts_with("gt2open:")), "a belt is not a pulley");
        assert!(ids("GT2 closed loop belt 275mm").is_empty(), "half a tooth");
        // the eight a search shows for the name alone: pulleys first, then the rest that runs with them
        for q in ["GT2", "2GT", "GT2 6mm"] {
            let eight: Vec<String> = ids(q).into_iter().take(8).collect();
            for key in ["gt2:", "gt2idler:", "gt2belt:", "gt2open:"] { assert!(eight[0].starts_with("gt2:") && eight.iter().any(|i| i.starts_with(key)), "{q}: {key} is not among {eight:?}"); }
        }
    }

    #[test]
    fn a_belt_is_as_long_as_it_says() {
        for l in [80.0, 110.0, 200.0, 480.0, 852.0] {
            let way = super::Way { r: super::GT2.pitch_d(super::ROUND) / 2.0, c: l / 2.0 - super::ROUND };
            assert!((way.length() - l).abs() < 1e-9, "{l}: {}", way.length());
            // where it closes, and where it leaves and meets a pulley, the way has no step
            for s in [0.0, way.round(), way.round() + way.c, l] { let (a, b) = (way.at(s - 1e-7, 0.3).0, way.at(s + 1e-7, 0.3).0); assert!((a[0] - b[0]).hypot(a[1] - b[1]) < 1e-5, "{l} at {s}: {a:?} {b:?}"); }
        }
    }

    #[test]
    fn other_pulleys_are_not_answered() {
        for q in ["v-belt pulley", "V belt pulley A section", "vee belt pulley 100mm", "cable pulley", "wire rope pulley", "rope pulley 6mm", "sheave", "flat belt pulley", "chain pulley", "poly-v pulley", "v-belt", "V belt A 40", "flat belt", "round belt 5mm", "conveyor belt", "conveyor belt pulley", "pulley 50mm", "20 tooth gear", "5mm bore", "clothesline pulley", "pulley block", "gear 20 teeth 5mm bore"] {
            let got: Vec<String> = ids(q).into_iter().filter(|i| super::FAMILIES.iter().any(|f| i.starts_with(&format!("{}:", f.key)))).collect();
            assert!(got.is_empty(), "\"{q}\" answered with {got:?}");
        }
    }
}
