//! A vendor footprint's 3D model checked against the footprint's own pads and holes.
//!
//! `step_fit` lines a vendor's STEP file up the way EasyEDA places it, from the numbers in EasyEDA's 3D outline.
//! Those numbers are sometimes wrong: a model a quarter turn off, or standing a few tenths beside its pads.  The
//! `rectify` crate (vendor/rectify, MIT) reads the model's geometry instead: it tries KiCad's 24 axis-aligned turns, lays
//! each one's lowest surfaces (pins, terminations, leads through holes) over the copper pads and drills, and keeps
//! the turn and move that fit best.
//!
//! When that disagrees with where EasyEDA's numbers put the model, the *file* Junction serves is turned and moved,
//! not the footprint's (model …) entry: the entry is already written into every board the part was placed on, and
//! those boards are fixed with the file, in the web viewer, the desktop app and an exported library alike, without
//! a change to anyone's design.
//!
//! The correction is made only when it is plainly better, because a wrong "fix" is worse than none.  The solver's
//! own score is not comparable between parts, so the decision rests on how the model sits (`rectify::api::Seat`),
//! measured the same way for the entry Junction wrote and for the solved one:
//! * the stored entry must plainly miss: fewer than `MISS` of the pads have a contact or pin of the model on them,
//!   or fewer than `MISS` of the drilled holes have a pin in them; or any pad or hole is left untouched and the model
//!   lies `FAR_MM` or more from the solved fit;
//! * the solved entry must plainly sit: at least `SIT` of the pads touched, of the holes filled, and of the pin
//!   area inside holes;
//! * the stored turn must be axis-aligned (the solver only tries those), and the model must tessellate.
//! A part whose model the two place differently but that sits on its pads either way (a chip capacitor on its
//! side, a square package turned) keeps EasyEDA's placement.
//!
//! The result is kept with the model's name (part_model_names.fit_*), so each model is solved once.

use rectify::api::Fit;

use super::step_fit;

/// Below this share of pads touched (or holes filled) the stored entry plainly misses its footprint.
pub const MISS: f64 = 0.75;
/// A model this far from the solved fit misses when it leaves any pad or hole untouched (three leads of a SOT-223
/// still on the pads beside their own, the tab in the air).
pub const FAR_MM: f64 = 1.0;
/// From this share up, of pads touched, holes filled and pin area inside holes, the solved entry plainly sits.
pub const SIT: f64 = 0.95;

/// The (model …) path written into the footprint the solver reads: only its extension matters.
const MODEL_PATH: &str = "model.step";

/// Check `footprint` (a footprint's text with one STEP (model …) entry, as Junction writes it) against `step`, the
/// file served for that entry.  None when the model cannot be read or the solver finds no pose.
pub fn check(footprint: &str, step: &[u8]) -> Option<Fit> {
    let text = with_model_path(footprint)?;
    let step = step.to_vec();
    // the solver and the tessellator are third-party code reading vendor files: a panic must not take the request
    std::panic::catch_unwind(move || rectify::api::check(&text, Some(&step)).ok()).ok().flatten()
}

/// The (rotate, offset) to write instead of the footprint's own, when `fit` shows the stored entry misses the
/// footprint and the solved one sits on it.
pub fn correction(fit: &Fit) -> Option<([i32; 3], [f64; 3])> {
    if !fit.flagged || fit.kind == "other" {
        return None;
    }
    let (a, b) = (&fit.stored_seat, &fit.solved_seat);
    let far = fit.box_error_mm >= FAR_MM;
    let misses = a.pads_share() < MISS || a.holes_share() < MISS || (far && (a.pads_share() < 1.0 || a.holes_share() < 1.0));
    let sits = b.pads_share() >= SIT && b.holes_share() >= SIT && b.pins_in_holes >= SIT;
    let better = b.pads_touched >= a.pads_touched && b.holes_filled >= a.holes_filled;
    (misses && sits && better).then_some((fit.rotate, fit.offset))
}

/// A turn (KiCad's model rotation, quarter turns) and a move (mm) of the served file.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FileFix {
    pub rotate: [f64; 3],
    pub t: [f64; 3],
}

/// The turn and move of the file that make the footprint's own entry (stored rotate R, offset o) place it where the
/// solved entry (R', o') places the file as it is: R·p' + o = R'·p + o', so p' = R⁻¹R'·p + R⁻¹(o' − o).
pub fn file_fix(fit: &Fit) -> Option<FileFix> {
    let (rotate, offset) = correction(fit)?;
    let f = |v: [i32; 3]| [v[0] as f64, v[1] as f64, v[2] as f64];
    let (stored, solved) = (f(fit.stored_rotate), f(rotate));
    let q = |v: [f64; 3]| step_fit::turn(step_fit::turn(v, solved, false), stored, true);
    // the quarter-turn triple whose rotation is R⁻¹R'
    let axes = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    let want = axes.map(q);
    let quarter = [0.0, 90.0, 180.0, 270.0];
    let mut found = None;
    'search: for x in quarter {
        for y in quarter {
            for z in quarter {
                let got = axes.map(|a| step_fit::turn(a, [x, y, z], false));
                if (0..3).all(|i| (0..3).all(|k| (got[i][k] - want[i][k]).abs() < 1e-6)) {
                    found = Some([x, y, z]);
                    break 'search;
                }
            }
        }
    }
    let d = [offset[0] - fit.stored_offset[0], offset[1] - fit.stored_offset[1], offset[2] - fit.stored_offset[2]];
    let round = |v: f64| {
        let r = (v * 1e6).round() / 1e6;
        if r == 0.0 { 0.0 } else { r }
    };
    Some(FileFix { rotate: found?, t: step_fit::turn(d, stored, true).map(round) })
}

/// What a check of one model against its footprint came to.
#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    /// The model sits where the solver puts it, or sits on its pads either way: served as it is.
    Fits(String),
    /// The model missed its pads; the file is served turned and moved, and checked again to sit.
    Corrected(FileFix, String),
    /// The model could not be read, or the solver found no pose.
    Unreadable,
}

/// Check `fitted` (the lined-up file) against `footprint`, and when it plainly misses, work out the file's
/// correction and check the corrected file the same way before trusting it.
pub fn solve(footprint: &str, fitted: &[u8]) -> Outcome {
    let Some(fit) = check(footprint, fitted) else { return Outcome::Unreadable };
    let seat = |s: &rectify::api::Seat| format!("{} of {} pads, {} of {} holes", s.pads_touched, s.pads, s.holes_filled, s.holes);
    if !fit.flagged {
        return Outcome::Fits(format!("fits ({})", seat(&fit.stored_seat)));
    }
    let kept = |why: &str| Outcome::Fits(format!("placed {} mm from the solved fit, kept: {why} (as imported {}; solved {})", fit.box_error_mm, seat(&fit.stored_seat), seat(&fit.solved_seat)));
    let Some(fix) = file_fix(&fit) else { return kept("the import does not plainly miss, or the solved fit does not plainly sit") };
    let fixed = step_fit::corrected(fitted, fix.rotate, fix.t);
    // the corrected file under the footprint's own entry must now sit, and where the solver put it
    match check(footprint, &fixed) {
        Some(again) if !again.flagged && again.stored_seat.pads_share() >= SIT && again.stored_seat.holes_share() >= SIT => {
            Outcome::Corrected(fix, format!("corrected: {} before, {} after, moved {} mm", seat(&fit.stored_seat), seat(&again.stored_seat), fit.box_error_mm))
        }
        _ => kept("the corrected file did not check out"),
    }
}

/// What a kept result belongs to: the model, the entry it is placed by, and the footprint it was checked against.
/// `VERSION` goes up when the rules of this file change, so kept results are worked out again.
pub fn key(uuid: &str, offset: &str, rotate: &str, center: Option<[f64; 2]>, footprint: &str) -> String {
    use sha2::{Digest, Sha256};
    const VERSION: u32 = 1;
    let digest = Sha256::digest(footprint.as_bytes());
    let short: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
    format!("v{VERSION}|{uuid}|{offset}|{rotate}|{center:?}|{short}")
}

/// True when every stored turn is a multiple of 90°, the only turns the solver tries.
pub fn axis_aligned(rotate: [f64; 3]) -> bool {
    rotate.iter().all(|r| (r / 90.0 - (r / 90.0).round()).abs() < 1e-6)
}

/// The footprint with its first (model "…") path replaced by `MODEL_PATH`.
fn with_model_path(footprint: &str) -> Option<String> {
    let at = footprint.find("(model ")?;
    let rest = &footprint[at + 7..];
    let rest_trim = rest.trim_start();
    let lead = rest.len() - rest_trim.len();
    let end = if let Some(q) = rest_trim.strip_prefix('"') {
        let mut i = 0;
        let b = q.as_bytes();
        while i < b.len() && b[i] != b'"' {
            if b[i] == b'\\' {
                i += 1;
            }
            i += 1;
        }
        1 + i + 1
    } else {
        rest_trim.find(|c: char| c.is_whitespace() || c == ')').unwrap_or(rest_trim.len())
    };
    let start = at + 7 + lead;
    Some(format!("{}\"{MODEL_PATH}\"{}", &footprint[..start], &footprint[start + end..]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_model_path_is_replaced() {
        let fp = "(footprint \"X\"\n\t(model \"${KICAD_COLLAB_3DMODELS}/a b.3dshapes/C1.step\"\n\t\t(offset (xyz 0 0 0))\n\t)\n)";
        let out = with_model_path(fp).unwrap();
        assert!(out.contains("(model \"model.step\"\n\t\t(offset"), "{out}");
        let bare = with_model_path("(footprint X (model x.wrl (offset (xyz 0 0 0))))").unwrap();
        assert!(bare.contains("(model \"model.step\" (offset"), "{bare}");
    }

    #[test]
    fn only_quarter_turns_are_solved() {
        assert!(axis_aligned([0.0, 0.0, -90.0]));
        assert!(axis_aligned([90.0, 0.0, 180.0]));
        assert!(!axis_aligned([0.0, 0.0, 45.0]));
    }

    fn seat(pads_touched: usize, holes_filled: usize, pins_in_holes: f64) -> rectify::api::Seat {
        rectify::api::Seat { pads: 8, pads_touched, holes: 4, holes_filled, pins_in_holes, z_bottom: 0.0 }
    }

    fn fit(flagged: bool, stored: rectify::api::Seat, solved: rectify::api::Seat) -> Fit {
        Fit {
            kind: "mixed",
            stored_rotate: [0, 0, 0],
            stored_offset: [0.0; 3],
            rotate: [0, 0, 90],
            offset: [0.5, 0.0, 0.0],
            score: 1.0,
            rotation_match: "mismatch",
            box_error_mm: 0.5,
            flagged,
            stored_seat: stored,
            solved_seat: solved,
        }
    }

    #[test]
    fn corrections_need_a_plain_miss_and_a_plain_fit() {
        let good = seat(8, 4, 1.0);
        // the two agree: nothing to correct
        assert_eq!(correction(&fit(false, seat(2, 0, 0.0), good)), None);
        // the stored entry misses its pads, the solved one sits on all of them
        assert_eq!(correction(&fit(true, seat(2, 4, 1.0), good)), Some(([0, 0, 90], [0.5, 0.0, 0.0])));
        // the stored entry's pins miss the holes
        assert_eq!(correction(&fit(true, seat(8, 1, 0.2), good)), Some(([0, 0, 90], [0.5, 0.0, 0.0])));
        // both sit on the pads (a chip capacitor on its side): EasyEDA's placement is kept
        assert_eq!(correction(&fit(true, good, good)), None);
        // one pad untouched: a miss only when the model is far from the solved fit
        assert_eq!(correction(&fit(true, seat(7, 4, 1.0), good)), None);
        let mut far = fit(true, seat(7, 4, 1.0), good);
        far.box_error_mm = 3.0;
        assert!(correction(&far).is_some());
        // the solved entry does not plainly sit either: no correction
        assert_eq!(correction(&fit(true, seat(2, 4, 1.0), seat(7, 4, 1.0))), None);
        assert_eq!(correction(&fit(true, seat(2, 4, 1.0), seat(8, 4, 0.5))), None);
    }

    /// A SOT-223: three leads on one side, the tab on the other, so a turn or a move shows on the pads.
    const SOT223: &str = r#"(footprint "SOT-223"
	(layer "F.Cu")
	(attr smd)
	(fp_rect (start -1.75 -3.25) (end 1.75 3.25) (stroke (width 0.1) (type solid)) (fill no) (layer "F.Fab"))
	(pad "1" smd rect (at -3.15 -2.3) (size 2 1.5) (layers "F.Cu" "F.Mask" "F.Paste"))
	(pad "2" smd rect (at -3.15 0) (size 2 1.5) (layers "F.Cu" "F.Mask" "F.Paste"))
	(pad "3" smd rect (at -3.15 2.3) (size 2 1.5) (layers "F.Cu" "F.Mask" "F.Paste"))
	(pad "4" smd rect (at 3.15 0) (size 2 3.8) (layers "F.Cu" "F.Mask" "F.Paste"))
	(model "${KICAD_COLLAB_3DMODELS}/x.3dshapes/SOT-223.step"
		(offset (xyz 0 0 0))
		(scale (xyz 1 1 1))
		(rotate (xyz 0 0 0))
	)
)"#;

    fn centre(step: &[u8]) -> [f64; 2] {
        let b = rectify::api::model_box(step).unwrap();
        [(b[0] + b[3]) / 2.0, (b[1] + b[4]) / 2.0]
    }

    /// The whole chain without the network: a model drawn for the footprint (modelgen) is left alone; the same file
    /// moved or turned off its pads is corrected back onto them, and the corrected file checks out under the same entry.
    #[test]
    fn a_misplaced_model_is_put_back_on_its_pads() {
        let model = crate::modelgen::generate(SOT223, None).expect("a model for the footprint").step;
        assert!(matches!(solve(SOT223, &model), Outcome::Fits(_)), "{:?}", solve(SOT223, &model));
        let home = centre(&model);

        // (the drawn model lies flat on the board, so its whole underside is a contact: turned in place it still
        // touches every pad, which the check rightly cannot call a miss; each case here moves it off some pads)
        for (rotate, t) in [([0.0, 0.0, 0.0], [2.5, 1.0, 0.0]), ([0.0, 0.0, 90.0], [4.0, 1.0, 0.0]), ([0.0, 0.0, 180.0], [-5.0, 0.4, 0.0])] {
            let off = step_fit::corrected(&model, rotate, t);
            let Outcome::Corrected(fix, note) = solve(SOT223, &off) else { panic!("{rotate:?} {t:?}: {:?}", solve(SOT223, &off)) };
            let back = step_fit::corrected(&off, fix.rotate, fix.t);
            let c = centre(&back);
            // the solver seats the drawn model's leads on the pads to within a lead's length of where it was drawn
            assert!((c[0] - home[0]).abs() < 0.8 && (c[1] - home[1]).abs() < 0.8, "{rotate:?} {t:?}: {c:?} against {home:?} ({note})");
            let again = check(SOT223, &back).unwrap();
            assert_eq!((again.stored_seat.pads_touched, again.flagged), (4, false), "the corrected file sits on every pad, where the solver put it");
            assert!(matches!(solve(SOT223, &back), Outcome::Fits(_)), "and is not corrected a second time");
        }
    }

    /// FIT_BOX=<file.step>: the box this crate's STEP reader gives a file, to compare with OpenCascade's.
    #[test]
    #[ignore]
    fn model_box() {
        for path in std::env::var("FIT_BOX").unwrap_or_default().split(':').filter(|p| !p.is_empty()) {
            let b = rectify::api::model_box(&std::fs::read(path).unwrap()).unwrap();
            println!("BOX {path} {}", b.iter().map(|v| format!("{v:.3}")).collect::<Vec<_>>().join(" "));
        }
    }

    /// Two top views side by side, as stored and as corrected: pads grey, drills white rings, the model's shadow
    /// blue, its contacts and pins red.
    fn svg(a: &rectify::api::Picture, b: &rectify::api::Picture, title: &str) -> String {
        let mut lo = [f64::INFINITY; 2];
        let mut hi = [f64::NEG_INFINITY; 2];
        for p in [a, b] {
            lo = [lo[0].min(p.x0), lo[1].min(p.y0)];
            hi = [hi[0].max(p.x0 + p.w as f64 * p.res), hi[1].max(p.y0 + p.h as f64 * p.res)];
            for q in p.pads.iter().flatten() {
                lo = [lo[0].min(q[0]), lo[1].min(q[1])];
                hi = [hi[0].max(q[0]), hi[1].max(q[1])];
            }
        }
        let (w, h) = (hi[0] - lo[0] + 2.0, hi[1] - lo[1] + 2.0);
        let k = (420.0 / w.max(h)).min(60.0);
        let mut o = format!(
            "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{:.0}\" height=\"{:.0}\" font-family=\"sans-serif\" font-size=\"13\"><rect width=\"100%\" height=\"100%\" fill=\"#10151c\"/><text x=\"10\" y=\"18\" fill=\"#fff\">{title}</text>",
            2.0 * w * k + 30.0,
            h * k + 60.0
        );
        for (i, (p, label)) in [(a, "as imported"), (b, "corrected")].into_iter().enumerate() {
            let ox = 10.0 + i as f64 * (w * k + 10.0);
            o.push_str(&format!("<g transform=\"translate({ox:.1} 50) scale({k:.3}) translate({:.3} {:.3})\">", 1.0 - lo[0], 1.0 - lo[1]));
            let poly = |r: &Vec<[f64; 2]>| r.iter().map(|q| format!("{:.3},{:.3}", q[0], q[1])).collect::<Vec<_>>().join(" ");
            for r in &p.pads {
                o.push_str(&format!("<polygon points=\"{}\" fill=\"#8a8f98\"/>", poly(r)));
            }
            for r in 0..p.h {
                let mut c = 0;
                while c < p.w {
                    let v = p.cells[r * p.w + c];
                    let mut e = c + 1;
                    while e < p.w && p.cells[r * p.w + e] == v {
                        e += 1;
                    }
                    if v > 0 {
                        o.push_str(&format!(
                            "<rect x=\"{:.3}\" y=\"{:.3}\" width=\"{:.3}\" height=\"{:.3}\" fill=\"{}\" fill-opacity=\"{}\"/>",
                            p.x0 + c as f64 * p.res,
                            p.y0 + r as f64 * p.res,
                            (e - c) as f64 * p.res,
                            p.res,
                            if v == 2 { "#ff4d4d" } else { "#4da3ff" },
                            if v == 2 { "0.9" } else { "0.35" }
                        ));
                    }
                    c = e;
                }
            }
            for r in &p.drills {
                o.push_str(&format!("<polygon points=\"{}\" fill=\"none\" stroke=\"#fff\" stroke-width=\"0.05\"/>", poly(r)));
            }
            o.push_str(&format!("</g><text x=\"{ox:.1}\" y=\"40\" fill=\"#9fb3c8\">{label}</text>"));
        }
        o.push_str("</svg>");
        o
    }

    /// Real LCSC parts through the whole chain: EasyEDA drawings, Junction's conversion and fitted STEP, rectify.
    /// Needs the network: `cargo test --release model_fit::tests::lcsc_parts -- --ignored --nocapture`.
    /// FIT_PARTS="C1 C2" names parts; FIT_SEARCH="usb type-c;jst" searches LCSC (FIT_EACH results per search);
    /// FIT_PAUSE_MS waits between parts (EasyEDA stops answering a fast run); FIT_DUMP=<dir> writes each corrected
    /// model's files and a before/after picture; FIT_ALL prints the parts that fit too.
    #[tokio::test]
    #[ignore]
    async fn lcsc_parts() {
        use super::super::{easyeda, step_fit, vendors};
        let mut ids: Vec<String> = std::env::var("FIT_PARTS")
            .unwrap_or_else(|_| {
                // resistor, capacitor, LED, SOT-23, SOT-223 LDO, SOIC-8, QFN, LQFP, USB-C, crystal, inductor, pin header,
                // JST, button, ESP32 module, electrolytic, diode SOD-123, MOSFET SOT-23, SOT-23-6
                "C25804 C1525 C2286 C20917 C6186 C7593 C2040 C8734 C165948 C9002 C408412 C2337 C160390 C318884 C701342 C134722 C81598 C20526 C2827654".to_string()
            })
            .split_whitespace()
            .map(str::to_string)
            .collect();
        if let Ok(searches) = std::env::var("FIT_SEARCH") {
            ids.clear();
            let each: usize = std::env::var("FIT_EACH").ok().and_then(|v| v.parse().ok()).unwrap_or(8);
            for q in searches.split(';').map(str::trim).filter(|q| !q.is_empty()) {
                match vendors::search("lcsc", &Default::default(), q, each).await {
                    Ok(hits) => ids.extend(hits.into_iter().map(|h| h.vendor_id)),
                    Err(e) => println!("search {q}: {e:?}"),
                }
            }
            ids.sort();
            ids.dedup();
            println!("{} parts found", ids.len());
        }
        let (mut n, mut agree, mut fixes) = (0, 0, 0);
        let mut seen_models = std::collections::HashSet::new();
        let (mut skipped, mut no_model) = (Vec::new(), 0);
        for id in &ids {
            // EasyEDA answers a burst of requests with empty results: one part at a time, and once more after a pause
            let pause: u64 = std::env::var("FIT_PAUSE_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(350);
            tokio::time::sleep(std::time::Duration::from_millis(pause)).await;
            let mut raw = vendors::easyeda_component(id).await;
            if raw.is_err() {
                tokio::time::sleep(std::time::Duration::from_secs(4)).await;
                raw = vendors::easyeda_component(id).await;
            }
            let raw = match raw {
                Ok(r) => r,
                Err(e) => {
                    skipped.push(format!("{id}: {e:?}"));
                    continue;
                }
            };
            let Ok(conv) = easyeda::convert(&raw) else { continue };
            let Some(f) = conv.footprint.as_ref() else { continue };
            let Some(m) = f.model.as_ref() else {
                no_model += 1;
                continue;
            };
            if !seen_models.insert((m.uuid.clone(), f.name.clone())) {
                continue;
            }
            let Ok(bytes) = vendors::easyeda_step(&m.uuid).await else { continue };
            let fitted = step_fit::fitted(&bytes, m.offset, m.rotate, m.outline_center);
            let text = easyeda::footprint_sexpr(f, &conv.name, "", "", Some("x.step"));
            if !axis_aligned(m.rotate) {
                println!("{id} {}: rotate {:?} not axis-aligned", f.name, m.rotate);
                continue;
            }
            let t = std::time::Instant::now();
            match check(&text, &fitted) {
                Some(fit) => {
                    n += 1;
                    let outcome = solve(&text, &fitted);
                    let fix = matches!(outcome, Outcome::Corrected(..)).then(|| correction(&fit)).flatten();
                    if !fit.flagged {
                        agree += 1;
                    }
                    if fix.is_some() {
                        fixes += 1;
                    }
                    let seat = |s: &rectify::api::Seat| format!("pads {}/{} holes {}/{} pins {:.2} z {:.2}", s.pads_touched, s.pads, s.holes_filled, s.holes, s.pins_in_holes, s.z_bottom);
                    if fit.flagged || std::env::var("FIT_ALL").is_ok() {
                        println!(
                            "{id} {} [{}] box {:.2} {} | stored {:?}/{:?} {} | solved {:?}/{:?} {} | {} ({} ms)",
                            f.name,
                            fit.kind,
                            fit.box_error_mm,
                            fit.rotation_match,
                            fit.stored_rotate,
                            fit.stored_offset,
                            seat(&fit.stored_seat),
                            fit.rotate,
                            fit.offset,
                            seat(&fit.solved_seat),
                            match &outcome {
                                Outcome::Corrected(_, note) | Outcome::Fits(note) => note.clone(),
                                Outcome::Unreadable => "unreadable".to_string(),
                            },
                            t.elapsed().as_millis()
                        );
                        if let (Some((r, o)), Ok(dir)) = (fix, std::env::var("FIT_DUMP")) {
                            let _ = std::fs::create_dir_all(&dir);
                            let _ = std::fs::write(format!("{dir}/{id}.kicad_mod"), &text);
                            let _ = std::fs::write(format!("{dir}/{id}.step"), &fitted);
                            let _ = (r, o);
                            let Outcome::Corrected(file, _) = &outcome else { unreachable!() };
                            let fixed = step_fit::corrected(&fitted, file.rotate, file.t);
                            let _ = std::fs::write(format!("{dir}/{id}.fixed.step"), &fixed);
                            let before = rectify::api::picture(&with_model_path(&text).unwrap(), &fitted, fit.stored_rotate, fit.stored_offset).unwrap();
                            let after = rectify::api::picture(&with_model_path(&text).unwrap(), &fixed, fit.stored_rotate, fit.stored_offset).unwrap();
                            let _ = std::fs::write(format!("{dir}/{id}.svg"), svg(&before, &after, &format!("{id} {}", f.name)));
                        }
                    }
                }
                None => println!("{id} {}: solver found nothing", f.name),
            }
        }
        println!("{} parts had no drawings ({:?}), {no_model} no 3D model", skipped.len(), skipped.iter().take(3).collect::<Vec<_>>());
        println!("{n} models solved: {agree} agree with the stored entry, {} differ, {fixes} would be corrected", n - agree);
    }
}
