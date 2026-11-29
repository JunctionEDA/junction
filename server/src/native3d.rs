//! STEP and GLB export of a board without kicad-cli or OpenCASCADE, with Diode's pcb-step and pcb-gltf (MIT,
//! github.com/diodeinc/pcb).
//!
//! pcb-step began as a rewrite of KiCad's own exporter (pcbnew/exporters/step): the board body, the drills, the
//! component models placed with KiCad's transform, copper, silkscreen and solder mask come out as KiCad writes them,
//! the solids written directly instead of through boolean operations, which makes it far faster on a big board.
//! pcb-gltf writes the same assembly as triangle meshes.
//!
//! `kicad_jobs` uses it for File > Export > STEP and GLB when the options asked for are ones it has (`supports`);
//! anything else (the other formats, fused shapes, a net filter, a variant, substituted models, a chaining
//! tolerance of one's own) still goes to kicad-cli.

use std::path::Path;

use pcb_step::{Board, ModelResolver, Options, Origin, OutlinePolicy, ProxyMode, Report};

/// What File > Export > STEP/GLB asks for, as far as this exporter goes.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Ask {
    /// "step" or "glb"
    pub format: String,
    pub no_board_body: bool,
    pub no_components: bool,
    pub cut_vias_in_body: bool,
    pub include_pads: bool,
    pub include_tracks: bool,
    pub include_zones: bool,
    pub include_inner_copper: bool,
    pub include_silkscreen: bool,
    pub include_soldermask: bool,
    pub no_dnp: bool,
    pub no_unspecified: bool,
    /// KiCad's "substitute similarly named models": a VRML model entry is read as the STEP model beside it.
    pub subst_models: bool,
    /// reference designator globs, comma separated (kicad-cli's --component-filter)
    pub component_filter: String,
    /// "drill", "grid" or "user"
    pub origin: String,
    pub user_origin: (f64, f64),
}

/// The folders models may be read from: the project's own files (${KIPRJMOD} and relative paths) and a folder
/// of library models, under each variable name a board may use for it.
pub struct Models<'a> {
    pub project: &'a Path,
    pub library: Option<&'a Path>,
    pub library_vars: &'a [&'a str],
}

pub struct Exported {
    pub bytes: Vec<u8>,
    /// What could not be drawn as asked: a model that is missing or could not be read, an outline that does not close.
    pub warnings: Vec<String>,
}

fn options(ask: &Ask, name: &str, text_variables: Vec<(String, String)>, models: &Models) -> Result<Options, String> {
    let mut resolver = ModelResolver::default().define("KIPRJMOD", models.project).map_err(|e| format!("project folder: {e}"))?;
    if let Some(lib) = models.library.filter(|p| p.is_dir()) {
        for var in models.library_vars {
            resolver = resolver.define(var, lib).map_err(|e| format!("model folder: {e}"))?;
        }
    }
    Ok(Options {
        board_body: !ask.no_board_body,
        components: !ask.no_components,
        cut_vias: ask.cut_vias_in_body,
        visual: false,
        pads: ask.include_pads,
        tracks: ask.include_tracks,
        zones: ask.include_zones,
        inner_copper: ask.include_inner_copper,
        silkscreen: ask.include_silkscreen,
        soldermask: ask.include_soldermask,
        include_dnp: !ask.no_dnp,
        include_unspecified: !ask.no_unspecified,
        component_filter: ask.component_filter.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect(),
        origin: match ask.origin.as_str() {
            "" | "drill" => Origin::Drill,
            "grid" => Origin::Grid,
            "user" => Origin::User { x: ask.user_origin.0, y: ask.user_origin.1 },
            other => return Err(format!("bad origin '{other}'")),
        },
        name: name.to_string(),
        text_variables,
        models: resolver,
        outline: OutlinePolicy::Strict,
        proxies: ProxyMode::Off,
    })
}

/// A footprint's `(transform (translate X Y) (rotate R) (scale SX SY))`, which KiCad writes from board format
/// 20260616 on, as the `(at X Y R)` it wrote before, which is what the exporter reads. The two say the same
/// thing when the scale is 1 (the footprint's own items are stored in its frame in both, pad angles absolute in
/// both); a scaled footprint has no `(at)` form, so that is an error and KiCad's exporter takes the board.
/// Footprint zones, the one other thing the newer format stores differently, are not drawn by the exporter.
fn placed_with_at(data: &[u8]) -> Result<std::borrow::Cow<'_, [u8]>, String> {
    const OPEN: &[u8] = b"(transform";
    if !data.windows(OPEN.len()).any(|w| w == OPEN) {
        return Ok(std::borrow::Cow::Borrowed(data));
    }
    let mut out = Vec::with_capacity(data.len());
    let (mut i, mut quoted) = (0, false);
    while i < data.len() {
        let c = data[i];
        if quoted {
            out.push(c);
            if c == b'\\' && i + 1 < data.len() {
                out.push(data[i + 1]);
                i += 1;
            } else if c == b'"' {
                quoted = false;
            }
            i += 1;
            continue;
        }
        if c == b'"' {
            quoted = true;
        } else if data[i..].starts_with(OPEN) && data.get(i + OPEN.len()).is_some_and(|b| b.is_ascii_whitespace() || *b == b'(') {
            // to its closing bracket: three small lists of numbers, no strings
            let mut depth = 0usize;
            let mut end = None;
            for (k, b) in data[i..].iter().enumerate() {
                match b {
                    b'(' => depth += 1,
                    b')' => {
                        depth -= 1;
                        if depth == 0 {
                            end = Some(i + k + 1);
                            break;
                        }
                    }
                    _ => {}
                }
            }
            let end = end.ok_or("a footprint's transform is not closed")?;
            let text = String::from_utf8_lossy(&data[i + OPEN.len()..end - 1]).replace(['(', ')'], " ");
            let words: Vec<&str> = text.split_whitespace().collect();
            let numbers = |name: &str, n: usize| -> Option<Vec<f64>> {
                let at = words.iter().position(|w| *w == name)?;
                words.get(at + 1..at + 1 + n)?.iter().map(|w| w.parse::<f64>().ok()).collect()
            };
            let translate = numbers("translate", 2).unwrap_or(vec![0.0, 0.0]);
            let rotate = numbers("rotate", 1).unwrap_or(vec![0.0])[0];
            let scale = numbers("scale", 2).unwrap_or(vec![1.0, 1.0]);
            if scale.iter().any(|s| (s - 1.0).abs() > 1e-9) {
                return Err("the board has a scaled footprint, which this exporter does not draw".into());
            }
            out.extend_from_slice(format!("(at {} {} {})", translate[0], translate[1], rotate).as_bytes());
            i = end;
            continue;
        }
        out.push(c);
        i += 1;
    }
    Ok(std::borrow::Cow::Owned(out))
}

/// The board with each VRML model entry named as the STEP model beside it, which is KiCad's "substitute similarly
/// named models" (a STEP file cannot hold a VRML mesh, so KiCad's exporter looks for `name.step` next to
/// `name.wrl`). A library model always has one here: the server keeps the libraries' STEP models only. A model in
/// the project is renamed when `has` finds its STEP file among the project's files. A VRML model that stays is an
/// error, and KiCad's exporter takes the board: what it does with one is its own business.
fn with_step_models<'a>(data: &'a [u8], subst: bool, has: &dyn Fn(&str) -> bool) -> Result<std::borrow::Cow<'a, [u8]>, String> {
    const OPEN: &[u8] = b"(model \"";
    let mut out: Vec<u8> = Vec::new();
    let mut from = 0;
    let mut i = 0;
    while let Some(at) = data[i..].windows(OPEN.len()).position(|w| w == OPEN) {
        let start = i + at + OPEN.len();
        let Some(len) = data[start..].iter().position(|b| *b == b'"') else { break };
        i = start + len;
        let Ok(path) = std::str::from_utf8(&data[start..i]) else { continue };
        if !path.to_ascii_lowercase().ends_with(".wrl") {
            continue;
        }
        if !subst {
            return Err(format!("the board has a VRML model ({path}), which this exporter does not draw"));
        }
        let step = format!("{}.step", &path[..path.len() - 4]);
        let flat = step.replace('\\', "/");
        let local = flat.strip_prefix("${KIPRJMOD}/").or_else(|| flat.strip_prefix("$(KIPRJMOD)/"));
        let in_library = local.is_none() && (flat.starts_with("${") || flat.starts_with("$("));
        let in_project = match local {
            Some(rel) => has(rel),
            None => !in_library && !flat.starts_with('/') && !flat.contains(':') && has(&flat),
        };
        if !in_library && !in_project {
            return Err(format!("the board has a VRML model with no STEP model beside it ({path})"));
        }
        out.extend_from_slice(&data[from..start]);
        out.extend_from_slice(step.as_bytes());
        from = i;
    }
    if from == 0 {
        return Ok(std::borrow::Cow::Borrowed(data));
    }
    out.extend_from_slice(&data[from..]);
    Ok(std::borrow::Cow::Owned(out))
}

/// Whether this exporter can draw the board as asked: not one with a scaled footprint, nor with a VRML model that
/// has no STEP model to stand in for it (`has` says whether a path beside the board is one of the project's files).
pub fn can_draw(data: &[u8], ask: &Ask, has: &dyn Fn(&str) -> bool) -> bool {
    placed_with_at(data).is_ok() && with_step_models(data, ask.subst_models, has).is_ok()
}

/// The board in `data` (a .kicad_pcb file) as a STEP or GLB file named after `name`.
pub fn export(data: &[u8], ask: &Ask, name: &str, text_variables: Vec<(String, String)>, models: &Models) -> Result<Exported, String> {
    let options = options(ask, name, text_variables, models)?;
    let any_copper = options.pads || options.tracks || options.zones;
    let graphics = options.silkscreen || options.soldermask;
    let data = placed_with_at(data)?;
    let project = models.project;
    let data = with_step_models(&data, ask.subst_models, &|rel| project.join(rel).is_file())?;
    let board = Board::parse_with(&data, any_copper, graphics).map_err(|e| format!("the board could not be read: {e:?}"))?;
    let mut report = Report::default();
    let mut bytes: Vec<u8> = Vec::with_capacity(1 << 20);
    match ask.format.as_str() {
        "" | "step" => pcb_step::export(&board, &options, &mut bytes, &mut report).map_err(|e| format!("{e:?}"))?,
        "glb" => pcb_gltf::export(&board, &options, &mut bytes, &mut report).map_err(|e| format!("{e:#}"))?,
        other => return Err(format!("no native exporter for '{other}'")),
    }
    Ok(Exported { bytes, warnings: report.warnings })
}

/// The project's text variables (Board Setup > Text Variables), for `${NAME}` in silkscreen text.
pub fn text_variables(project_file: &[u8]) -> Vec<(String, String)> {
    let Ok(v) = serde_json::from_slice::<serde_json::Value>(project_file) else { return Vec::new() };
    v.get("text_variables")
        .and_then(|t| t.as_object())
        .map(|o| o.iter().filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string()))).collect())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A 20 x 10 mm two-layer board with a drilled pad, a track and one silkscreen line.
    const BOARD: &str = r#"(kicad_pcb (version 20241229) (generator "pcbnew") (generator_version "9.0")
	(general (thickness 1.6))
	(paper "A4")
	(layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user "F.Silkscreen") (1 "F.Mask" user) (3 "B.Mask" user) (25 "Edge.Cuts" user))
	(setup (aux_axis_origin 100 100) (grid_origin 105 100))
	(net 0 "")
	(net 1 "A")
	(footprint "TestPoint:TP" (layer "F.Cu") (uuid "11111111-1111-1111-1111-111111111111") (at 110 105)
		(property "Reference" "TP1" (at 0 -2 0) (layer "F.SilkS") (uuid "11111111-1111-1111-1111-111111111112") (effects (font (size 1 1) (thickness 0.15))))
		(pad "1" thru_hole circle (at 0 0) (size 2 2) (drill 1) (layers "*.Cu" "*.Mask") (net 1 "A") (uuid "11111111-1111-1111-1111-111111111113"))
	)
	(gr_rect (start 100 100) (end 120 110) (stroke (width 0.1) (type default)) (fill no) (layer "Edge.Cuts") (uuid "22222222-2222-2222-2222-222222222222"))
	(gr_line (start 102 102) (end 108 102) (stroke (width 0.15) (type default)) (layer "F.SilkS") (uuid "33333333-3333-3333-3333-333333333333"))
	(segment (start 110 105) (end 116 105) (width 0.25) (layer "F.Cu") (net 1) (uuid "44444444-4444-4444-4444-444444444444"))
)"#;

    fn models(dir: &Path) -> Models<'_> {
        Models { project: dir, library: None, library_vars: &[] }
    }

    #[test]
    fn a_board_is_written_as_step_and_as_glb() {
        let dir = std::env::temp_dir();
        let ask = Ask { format: "step".into(), include_tracks: true, include_pads: true, include_silkscreen: true, ..Ask::default() };
        let step = export(BOARD.as_bytes(), &ask, "demo", Vec::new(), &models(&dir)).expect("step");
        let text = String::from_utf8_lossy(&step.bytes);
        assert!(text.starts_with("ISO-10303-21;") && text.trim_end().ends_with("END-ISO-10303-21;"), "a whole STEP file");
        assert!(text.contains("'demo'") || text.contains("demo"), "the assembly is named after the board");
        assert!(text.contains("MANIFOLD_SOLID_BREP"), "the board body is a solid");
        assert!(text.contains("demo_copper") || text.contains("_copper"), "tracks were asked for");

        let glb = export(BOARD.as_bytes(), &Ask { format: "glb".into(), ..Ask::default() }, "demo", Vec::new(), &models(&dir)).expect("glb");
        assert_eq!(&glb.bytes[..4], b"glTF", "a binary glTF file");
        let len = u32::from_le_bytes(glb.bytes[8..12].try_into().unwrap()) as usize;
        assert_eq!(len, glb.bytes.len(), "its header gives its length");
    }

    #[test]
    fn the_origin_moves_the_board() {
        let dir = std::env::temp_dir();
        // the body's left edge against the origin asked for: the drill origin is the board's corner, the grid origin
        // 5 mm in, a user origin 10 mm in
        let corner = |origin: &str, user: (f64, f64)| {
            let ask = Ask { format: "step".into(), origin: origin.into(), user_origin: user, ..Ask::default() };
            let out = export(BOARD.as_bytes(), &ask, "demo", Vec::new(), &models(&dir)).expect("step");
            let text = String::from_utf8_lossy(&out.bytes).to_string();
            let mut min = f64::INFINITY;
            for part in text.split("CARTESIAN_POINT('',(").skip(1) {
                if let Some(x) = part.split(',').next().and_then(|x| x.trim().parse::<f64>().ok()) {
                    min = min.min(x);
                }
            }
            min
        };
        assert!((corner("drill", (0.0, 0.0)) - 0.0).abs() < 1e-6);
        assert!((corner("grid", (0.0, 0.0)) + 5.0).abs() < 1e-6);
        assert!((corner("user", (110.0, 0.0)) + 10.0).abs() < 1e-6);
        assert!(export(BOARD.as_bytes(), &Ask { origin: "nowhere".into(), ..Ask::default() }, "demo", Vec::new(), &models(&dir)).is_err());
    }

    /// A board file through the exporter, for comparing with kicad-cli's output by hand:
    /// `NATIVE3D_BOARD=x.kicad_pcb NATIVE3D_OUT=x.step [NATIVE3D_MODELS=dir] [NATIVE3D_FLAGS=pads,tracks,zones,inner,silk,mask,cutvias,nodnp,nounspec,nobody,nocomp]
    /// [NATIVE3D_ORIGIN=drill|grid|user:X,Y] cargo test --release native3d::tests::a_file -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn a_file() {
        let board = std::path::PathBuf::from(std::env::var("NATIVE3D_BOARD").expect("NATIVE3D_BOARD"));
        let out = std::path::PathBuf::from(std::env::var("NATIVE3D_OUT").expect("NATIVE3D_OUT"));
        let library = std::env::var("NATIVE3D_MODELS").ok().map(std::path::PathBuf::from);
        let flags = std::env::var("NATIVE3D_FLAGS").unwrap_or_default();
        let on = |f: &str| flags.split(',').any(|x| x.trim() == f);
        let origin = std::env::var("NATIVE3D_ORIGIN").unwrap_or_default();
        let user = origin.strip_prefix("user:").and_then(|v| v.split_once(',')).map(|(x, y)| (x.parse().unwrap(), y.parse().unwrap()));
        let ask = Ask {
            format: out.extension().and_then(|e| e.to_str()).unwrap_or("step").to_string(),
            include_pads: on("pads"),
            include_tracks: on("tracks"),
            include_zones: on("zones"),
            include_inner_copper: on("inner"),
            include_silkscreen: on("silk"),
            include_soldermask: on("mask"),
            cut_vias_in_body: on("cutvias"),
            no_dnp: on("nodnp"),
            no_unspecified: on("nounspec"),
            no_board_body: on("nobody"),
            no_components: on("nocomp"),
            origin: if user.is_some() { "user".into() } else { origin.clone() },
            user_origin: user.unwrap_or((0.0, 0.0)),
            ..Ask::default()
        };
        let vars = std::fs::read(board.with_extension("kicad_pro")).map(|p| text_variables(&p)).unwrap_or_default();
        let dir = board.parent().unwrap().to_path_buf();
        let model_vars = ["KICAD10_3DMODEL_DIR", "KICAD9_3DMODEL_DIR", "KICAD8_3DMODEL_DIR", "KICAD7_3DMODEL_DIR", "KICAD6_3DMODEL_DIR", "KISYS3DMOD", "KICAD_COLLAB_3DMODELS"];
        let models = Models { project: &dir, library: library.as_deref(), library_vars: &model_vars };
        let t = std::time::Instant::now();
        let done = export(&std::fs::read(&board).unwrap(), &ask, board.file_stem().unwrap().to_str().unwrap(), vars, &models).expect("export");
        println!("NATIVE {} bytes in {} ms, {} warnings", done.bytes.len(), t.elapsed().as_millis(), done.warnings.len());
        for w in done.warnings.iter().take(12) {
            println!("  {w}");
        }
        std::fs::write(out, done.bytes).unwrap();
    }

    #[test]
    fn a_newer_board_places_its_footprints_the_same() {
        let old = br#"(footprint "R" (layer "F.Cu") (at 10.5 -3 90) (property "Value" "(transform x)") (pad "1" smd rect (at 0 0 90)))"#;
        let new = br#"(footprint "R" (layer "F.Cu") (transform
            (translate 10.5 -3)
            (rotate 90)
            (scale 1 1)
        ) (property "Value" "(transform x)") (pad "1" smd rect (at 0 0 90)))"#;
        assert_eq!(String::from_utf8_lossy(&placed_with_at(new).unwrap()), String::from_utf8_lossy(old));
        // one written inside a string is text, not a placement
        assert_eq!(placed_with_at(old).unwrap().as_ref(), &old[..]);
        let scaled = br#"(footprint "R" (transform (translate 1 2) (rotate 0) (scale 2 1)))"#;
        assert!(placed_with_at(scaled).is_err());
        let ask = Ask::default();
        assert!(!can_draw(scaled, &ask, &|_| false) && can_draw(new, &ask, &|_| false));
    }

    #[test]
    fn a_vrml_model_is_read_as_the_step_model_beside_it() {
        let board = br#"(footprint "R" (model "${KICAD10_3DMODEL_DIR}/Resistor_SMD.3dshapes/R_0402.wrl") (model "${KIPRJMOD}/3d/part.wrl") (model "own/b.step"))"#;
        let subst = Ask { subst_models: true, ..Ask::default() };
        let has = |rel: &str| rel == "3d/part.step";
        let out = with_step_models(board, true, &has).unwrap();
        let text = String::from_utf8_lossy(&out);
        assert!(text.contains("Resistor_SMD.3dshapes/R_0402.step\"") && text.contains("${KIPRJMOD}/3d/part.step\"") && text.contains("own/b.step"), "{text}");
        assert!(can_draw(board, &subst, &has));
        // a project model with no STEP file, or a board asked for without substitution: KiCad's exporter
        assert!(!can_draw(board, &subst, &|_| false));
        assert!(!can_draw(board, &Ask::default(), &has));
        let plain = br#"(footprint "R" (model "own/b.step"))"#;
        assert!(matches!(with_step_models(plain, false, &|_| false).unwrap(), std::borrow::Cow::Borrowed(_)));
    }

    #[test]
    fn text_variables_come_from_the_project_file() {
        assert_eq!(text_variables(br#"{"text_variables": {"REV": "B", "n": 1}}"#), [("REV".to_string(), "B".to_string())]);
        assert!(text_variables(b"not json").is_empty());
    }
}
