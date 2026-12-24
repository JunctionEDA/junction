//! `/download/mcad/{fusion|freecad}`: the MCAD add-ins (server/mcad) as zips to install, built from the files in
//! this repository at compile time, so the site always hands out the add-ins of the running server.
//!
//! Fusion 360: unzip into the AddIns folder (or Utilities > Add-Ins > Scripts and Add-Ins > +).  FreeCAD: unzip into
//! the Mod folder.  Both hold the shared core (junction_mcad: the IDX reader and writer, sign-in, push and pull).

use std::io::Write;

use axum::extract::Path;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};

type Files = &'static [(&'static str, &'static [u8])];

const CORE: Files = &[
    ("junction_mcad/__init__.py", include_bytes!("../mcad/junction_mcad/__init__.py")),
    ("junction_mcad/cadmath.py", include_bytes!("../mcad/junction_mcad/cadmath.py")),
    ("junction_mcad/client.py", include_bytes!("../mcad/junction_mcad/client.py")),
    ("junction_mcad/idx.py", include_bytes!("../mcad/junction_mcad/idx.py")),
    ("junction_mcad/sync.py", include_bytes!("../mcad/junction_mcad/sync.py")),
];

const FUSION: Files = &[
    ("Junction.manifest", include_bytes!("../mcad/fusion/Junction/Junction.manifest")),
    ("Junction.py", include_bytes!("../mcad/fusion/Junction/Junction.py")),
    ("resources/JunctionMcadPull/16x16.png", include_bytes!("../mcad/fusion/Junction/resources/JunctionMcadPull/16x16.png")),
    ("resources/JunctionMcadPull/16x16@2x.png", include_bytes!("../mcad/fusion/Junction/resources/JunctionMcadPull/16x16@2x.png")),
    ("resources/JunctionMcadPull/32x32.png", include_bytes!("../mcad/fusion/Junction/resources/JunctionMcadPull/32x32.png")),
    ("resources/JunctionMcadPull/32x32@2x.png", include_bytes!("../mcad/fusion/Junction/resources/JunctionMcadPull/32x32@2x.png")),
    ("resources/JunctionMcadPush/16x16.png", include_bytes!("../mcad/fusion/Junction/resources/JunctionMcadPush/16x16.png")),
    ("resources/JunctionMcadPush/16x16@2x.png", include_bytes!("../mcad/fusion/Junction/resources/JunctionMcadPush/16x16@2x.png")),
    ("resources/JunctionMcadPush/32x32.png", include_bytes!("../mcad/fusion/Junction/resources/JunctionMcadPush/32x32.png")),
    ("resources/JunctionMcadPush/32x32@2x.png", include_bytes!("../mcad/fusion/Junction/resources/JunctionMcadPush/32x32@2x.png")),
    ("resources/JunctionMcadSettings/16x16.png", include_bytes!("../mcad/fusion/Junction/resources/JunctionMcadSettings/16x16.png")),
    ("resources/JunctionMcadSettings/16x16@2x.png", include_bytes!("../mcad/fusion/Junction/resources/JunctionMcadSettings/16x16@2x.png")),
    ("resources/JunctionMcadSettings/32x32.png", include_bytes!("../mcad/fusion/Junction/resources/JunctionMcadSettings/32x32.png")),
    ("resources/JunctionMcadSettings/32x32@2x.png", include_bytes!("../mcad/fusion/Junction/resources/JunctionMcadSettings/32x32@2x.png")),
];

const FREECAD: Files = &[
    ("Init.py", include_bytes!("../mcad/freecad/Junction/Init.py")),
    ("InitGui.py", include_bytes!("../mcad/freecad/Junction/InitGui.py")),
    ("Resources/icons/junction-pull.png", include_bytes!("../mcad/freecad/Junction/Resources/icons/junction-pull.png")),
    ("Resources/icons/junction-push.png", include_bytes!("../mcad/freecad/Junction/Resources/icons/junction-push.png")),
    ("Resources/icons/junction-settings.png", include_bytes!("../mcad/freecad/Junction/Resources/icons/junction-settings.png")),
    ("Resources/icons/junction.png", include_bytes!("../mcad/freecad/Junction/Resources/icons/junction.png")),
    ("junction_freecad.py", include_bytes!("../mcad/freecad/Junction/junction_freecad.py")),
    ("package.xml", include_bytes!("../mcad/freecad/Junction/package.xml")),
];

const LICENSE: &[u8] = include_bytes!("../mcad/LICENSE");

/// The add-in as a zip: everything under one "Junction" folder, the core inside it.
pub fn zip_for(kind: &str) -> Option<(Vec<u8>, &'static str)> {
    let (own, name) = match kind {
        "fusion" | "fusion360" => (FUSION, "Junction-Fusion360-AddIn.zip"),
        "freecad" => (FREECAD, "Junction-FreeCAD-Workbench.zip"),
        _ => return None,
    };
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated).unix_permissions(0o644);
    for (path, bytes) in own.iter().chain(CORE.iter()).chain(std::iter::once(&("LICENSE", LICENSE))) {
        zip.start_file(format!("Junction/{path}"), opts).ok()?;
        zip.write_all(bytes).ok()?;
    }
    Some((zip.finish().ok()?.into_inner(), name))
}

/// `GET /download/mcad/{kind}`
pub async fn download(Path(kind): Path<String>) -> Response {
    match zip_for(&kind) {
        Some((bytes, name)) => (
            [
                (header::CONTENT_TYPE, "application/zip".to_string()),
                (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}\"")),
                (header::CACHE_CONTROL, "no-cache".to_string()),
            ],
            bytes,
        )
            .into_response(),
        None => (StatusCode::NOT_FOUND, "There are add-ins for fusion and freecad.").into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every file of the add-ins is in its zip (a file added under server/mcad must be listed here too).
    #[test]
    fn every_addin_file_is_in_the_zip() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("mcad");
        let listed = |files: Files, base: &str| -> Vec<String> { files.iter().map(|(p, _)| format!("{base}/{p}")).collect() };
        let mut want: Vec<String> = Vec::new();
        for (dir, base) in [("junction_mcad", "junction_mcad"), ("fusion/Junction", "fusion"), ("freecad/Junction", "freecad")] {
            let mut stack = vec![root.join(dir)];
            while let Some(d) = stack.pop() {
                for e in std::fs::read_dir(&d).unwrap() {
                    let p = e.unwrap().path();
                    if p.is_dir() {
                        if p.file_name().unwrap() != "__pycache__" { stack.push(p); }
                        continue;
                    }
                    let rel = p.strip_prefix(root.join(dir)).unwrap().to_string_lossy().replace('\\', "/");
                    if rel.ends_with(".pyc") { continue; }
                    want.push(if base == "junction_mcad" { format!("core/junction_mcad/{rel}") } else { format!("{base}/{rel}") });
                }
            }
        }
        let mut have = listed(CORE, "core");
        have.extend(listed(FUSION, "fusion"));
        have.extend(listed(FREECAD, "freecad"));
        want.sort();
        have.sort();
        assert_eq!(want, have);
        for kind in ["fusion", "freecad"] {
            let (bytes, _) = zip_for(kind).unwrap();
            let mut z = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
            assert!(z.by_name("Junction/junction_mcad/idx.py").is_ok());
            assert!(z.by_name("Junction/LICENSE").is_ok());
        }
        assert!(zip_for("solidworks").is_none());
    }
}
