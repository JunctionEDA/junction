//! Copy a sheet and just the files its sheet symbols name. No Sheetfile is rewritten,
//! so only the selected sheet can be renamed and every other path must be free.

use std::collections::{HashMap, HashSet};

use uuid::Uuid;

use super::below;
use crate::http::safe_zip_name;
use crate::mcp_folders::{base_of, dir_of, join};
use crate::persist::Document;
use crate::shell::{in_folder, valid_pcb_name};

/// The same file, a file in place of a folder, or two spellings of a shared
/// folder on a case-insensitive disk. A common prefix of whole folders is fine.
fn clashes(a: &str, b: &str) -> bool {
    for (left, right) in a.split('/').zip(b.split('/')) {
        if left != right {
            return left.to_lowercase() == right.to_lowercase();
        }
    }
    true
}

fn safe_name(name: &str) -> bool {
    valid_pcb_name(name)
        && !name.contains([':', '*', '?', '"', '<', '>', '|'])
        && !name.chars().any(char::is_control)
        && !name.contains("${") && !name.contains("$(")
}

fn sheet_path(path: &str) -> bool {
    base_of(path).rsplit_once('.').is_some_and(|(stem, ext)| !stem.trim().is_empty() && ext.eq_ignore_ascii_case("kicad_sch"))
        && safe_zip_name(path).as_deref() == Some(path)
        && path.split('/').all(safe_name)
}

/// Both paths are below the same folder. Only a project file *below* that
/// folder can put the child on a different PCB from the selected sheet.
fn check_pcb(docs: &[Document], folder: &str, path: &str) -> Result<(), String> {
    for pcb in docs.iter().filter(|d| d.doc_type == "kicad_pro").map(|d| dir_of(&d.path)) {
        if !pcb.is_empty() && in_folder(pcb, folder) && in_folder(path, pcb) {
            return Err(format!("“{path}” belongs to another PCB in “{pcb}”"));
        }
    }
    Ok(())
}

fn sheet<'a>(source: &'a [Document], path: &str) -> Result<&'a Document, String> {
    if !sheet_path(path) {
        return Err(format!("“{path}” is not a safe .kicad_sch path"));
    }
    let mut matches = source.iter().filter(|d| clashes(path, &d.path));
    let doc = matches.next();
    if matches.next().is_some() {
        return Err(format!("The source path “{path}” is ambiguous"));
    }
    doc.filter(|d| d.path == path && d.doc_type == "kicad_sch")
        .ok_or_else(|| format!("There is no schematic sheet at “{path}” in the source project"))
}

/// Shared by the live reader and the planner. Resolve from the parent's
/// position *within* the tree so an escape stays visible as a leading "..",
/// even when the link would walk back into the original folder by name.
pub(super) fn child<'a>(source: &'a [Document], root: &Document, parent: &Document, file: &str) -> Result<&'a Document, String> {
    let folder = dir_of(&root.path);
    let rel = file.replace('\\', "/");
    if !in_folder(&parent.path, folder) || rel.starts_with('/') || rel.starts_with("~/")
        || rel.split('/').any(|part| !matches!(part, "" | "." | "..") && !safe_name(part))
        || matches!(base_of(&rel), "" | "." | "..")
    {
        return Err(format!("“{}” names an unsafe sheet file “{file}”", parent.path));
    }
    let sub = crate::sheets::join(dir_of(below(&parent.path, folder)), &rel);
    if sub.starts_with("../") {
        return Err(format!("“{}” links outside the selected sheet folder via “{file}”", parent.path));
    }
    let path = join(folder, &sub);
    check_pcb(source, folder, &path)?;
    let doc = sheet(source, &path)?;
    if doc.project_id != root.project_id {
        return Err(format!("“{path}” belongs to another project"));
    }
    Ok(doc)
}

/// Source ids and their new paths, selected sheet first. Multiple sheet
/// symbols can name the same file, but no sheet can reach itself.
pub(super) fn plan(
    source: &[Document],
    into: &[Document],
    root: &Document,
    folder: &str,
    filename: Option<&str>,
    children: &HashMap<Uuid, Vec<String>>,
) -> Result<Vec<(Uuid, String)>, String> {
    let first = sheet(source, &root.path)?;
    if first.id != root.id || first.project_id != root.project_id || root.doc_type != "kicad_sch" {
        return Err("The selected sheet has changed. Select it again.".into());
    }
    let name = filename.unwrap_or_else(|| base_of(&root.path));
    if name.contains(['/', '\\']) || !sheet_path(name) {
        return Err("Choose a .kicad_sch filename without a folder".into());
    }
    let mut planned: Vec<(Uuid, String)> = Vec::new();
    let mut seen = HashMap::new();
    let mut active = HashSet::new();
    let mut stack = vec![(first, false)];
    while let Some((doc, leaving)) = stack.pop() {
        if leaving {
            active.remove(&doc.id);
            continue;
        }
        if active.contains(&doc.id) {
            return Err(format!("The sheet hierarchy contains a cycle at “{}”", doc.path));
        }
        if let Some(previous) = seen.insert(doc.id, &doc.path) {
            if previous != &doc.path {
                return Err(format!("“{previous}” and “{}” have the same document id", doc.path));
            }
            continue;
        }
        let rel = if doc.id == root.id { name } else { below(&doc.path, dir_of(&root.path)) };
        let path = join(folder, rel);
        if !sheet_path(&path) {
            return Err(format!("“{path}” is not a safe destination for a sheet"));
        }
        check_pcb(into, folder, &path)?;
        let mut occupied = into.iter().map(|d| &d.path).chain(planned.iter().map(|(_, p)| p));
        if let Some(other) = occupied.find(|p| clashes(&path, p)) {
            return Err(format!("“{path}” conflicts with “{other}”. Choose a different filename or folder."));
        }
        planned.push((doc.id, path));
        active.insert(doc.id);
        stack.push((doc, true));
        if let Some(files) = children.get(&doc.id) {
            for file in files.iter().rev() {
                stack.push((child(source, root, doc, file)?, false));
            }
        }
    }
    Ok(planned)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn docs(paths: &[&str]) -> Vec<Document> {
        let project_id = Uuid::new_v4();
        paths.iter().map(|path| Document {
            id: Uuid::new_v4(),
            project_id,
            path: path.to_string(),
            doc_type: crate::http::doc_type_for(path).into(),
        }).collect()
    }

    #[test]
    fn copies_only_reachable_files_and_keeps_every_relative_link() {
        let src = docs(&[
            "A/module/power.kicad_sch",
            "A/module/left/supply.kicad_sch",
            "A/module/right/supply.kicad_sch",
            "A/module/shared/filter.kicad_sch",
            "A/module/shared/sense.kicad_sch",
            "A/module/unused.kicad_sch",
            "A/A.kicad_pro",
            "A/A.kicad_pcb",
            "B/module/power.kicad_sch",
            "B/B.kicad_pro",
        ]);
        let into = docs(&["Robot/Robot.kicad_pro", "Robot/Robot.kicad_sch", "Robot/PSU/left/sibling.kicad_sch"]);
        let links = HashMap::from([
            (src[0].id, vec![r".\left\supply.kicad_sch".into(), "right/supply.kicad_sch".into(), "left/supply.kicad_sch".into()]),
            (src[1].id, vec!["../shared/filter.kicad_sch".into()]),
            (src[2].id, vec!["../shared/./filter.kicad_sch".into()]),
            (src[3].id, vec!["sense.kicad_sch".into()]),
            (src[5].id, vec!["missing.kicad_sch".into()]),
        ]);
        let paths = plan(&src, &into, &src[0], "Robot/PSU", Some("Main supply.kicad_sch"), &links).unwrap();
        assert_eq!(paths[0], (src[0].id, "Robot/PSU/Main supply.kicad_sch".into()));
        assert_eq!(paths.len(), 5);
        let copies: HashMap<_, _> = paths.into_iter().collect();
        for parent in &src[..5] {
            for file in links.get(&parent.id).into_iter().flatten() {
                let source_path = crate::sheets::join(dir_of(&parent.path), &file.replace('\\', "/"));
                let child = src.iter().find(|d| d.path == source_path).unwrap();
                let target_path = crate::sheets::join(dir_of(&copies[&parent.id]), &file.replace('\\', "/"));
                assert_eq!(copies[&child.id], target_path);
            }
        }
    }

    #[test]
    fn accepts_a_leaf_and_a_tree_at_the_project_root() {
        let src = docs(&["Root.kicad_sch", "io.kicad_sch"]);
        assert_eq!(plan(&src, &[], &src[0], "", None, &HashMap::new()).unwrap(), [(src[0].id, "Root.kicad_sch".into())]);
        let links = HashMap::from([(src[0].id, vec!["./io.kicad_sch".into()])]);
        assert_eq!(plan(&src, &[], &src[0], "", None, &links).unwrap(), [
            (src[0].id, "Root.kicad_sch".into()), (src[1].id, "io.kicad_sch".into()),
        ]);
    }

    #[test]
    fn never_falls_back_to_another_folder_case_or_project() {
        let mut src = docs(&["A/root.kicad_sch", "A/io.kicad_sch", "B/io.kicad_sch", "A/board.kicad_pcb"]);
        for file in ["sub/io.kicad_sch", "IO.kicad_sch", "board.kicad_pcb"] {
            assert!(child(&src, &src[0], &src[0], file).is_err(), "{file}");
        }
        src[1].doc_type = "other".into();
        assert!(child(&src, &src[0], &src[0], "io.kicad_sch").is_err());
        src[1].doc_type = "kicad_sch".into();
        src[1].project_id = Uuid::new_v4();
        assert!(child(&src, &src[0], &src[0], "io.kicad_sch").is_err());
    }

    #[test]
    fn rejects_an_ambiguous_source_or_a_stale_selection() {
        let mut src = docs(&["A/root.kicad_sch", "A/io.kicad_sch", "A/IO.kicad_sch"]);
        let links = HashMap::from([(src[0].id, vec!["io.kicad_sch".into()])]);
        assert!(plan(&src, &[], &src[0], "", None, &links).unwrap_err().contains("ambiguous"));
        src[2].path = src[1].path.clone();
        assert!(plan(&src, &[], &src[0], "", None, &links).is_err());
        let mut stale = src[0].clone();
        stale.id = Uuid::new_v4();
        assert!(plan(&src, &[], &stale, "", None, &HashMap::new()).is_err());
        assert!(plan(&src[1..], &[], &src[0], "", None, &HashMap::new()).is_err());
    }

    #[test]
    fn rejects_escapes_even_if_the_path_returns_to_the_same_folder() {
        let src = docs(&["A/root.kicad_sch", "A/io.kicad_sch", "io.kicad_sch", "A/nested/leaf.kicad_sch"]);
        for file in [
            "../io.kicad_sch", "../A/io.kicad_sch", "sub/../../A/io.kicad_sch", r"..\A\io.kicad_sch",
            "/io.kicad_sch", r"\\host\io.kicad_sch", "C:/../io.kicad_sch", "${KIPRJMOD}/../io.kicad_sch",
            ".git/../io.kicad_sch", "~/../io.kicad_sch", "io.kicad_sch/", "io.kicad_sch/.", "",
        ] {
            assert!(child(&src, &src[0], &src[0], file).is_err(), "{file}");
        }
        assert!(child(&src, &src[0], &src[3], "../../io.kicad_sch").is_err());
    }

    #[test]
    fn rejects_invalid_destination_folders_and_filenames() {
        let src = docs(&["root.kicad_sch"]);
        for name in ["", ".", ".kicad_sch", "copy", "x.kicad_pcb", "sub/x.kicad_sch", r"sub\x.kicad_sch", "nul.kicad_sch", "X:\nx.kicad_sch"] {
            assert!(plan(&src, &[], &src[0], "", Some(name), &HashMap::new()).is_err(), "{name}");
        }
        for folder in ["/", "a/../b", "a//b", ".GiT", "x.collab", "lib.kicad_block", "A/CON", "folder."] {
            assert!(plan(&src, &[], &src[0], folder, None, &HashMap::new()).is_err(), "{folder}");
        }
    }

    #[test]
    fn refuses_crossing_a_nested_pcb_in_either_project() {
        let src = docs(&["root.kicad_sch", "nested/io.kicad_sch", "main.kicad_pro", "nested/other.kicad_pro"]);
        let links = HashMap::from([(src[0].id, vec!["nested/io.kicad_sch".into()])]);
        assert!(plan(&src, &[], &src[0], "", None, &links).unwrap_err().contains("another PCB"));
        let into = docs(&["B/B.kicad_pro", "B/nested/other.kicad_pro"]);
        assert!(plan(&src[..3], &into, &src[0], "B", None, &links).unwrap_err().contains("another PCB"));
        assert!(plan(&src[..3], &into, &src[0], "B/nested", None, &links).is_ok());
    }

    #[test]
    fn refuses_direct_and_indirect_cycles_even_when_the_root_is_renamed() {
        let src = docs(&["root.kicad_sch", "sub/io.kicad_sch", "sub/power.kicad_sch"]);
        let mut links = HashMap::from([(src[0].id, vec!["root.kicad_sch".into()])]);
        assert!(plan(&src, &[], &src[0], "", Some("new.kicad_sch"), &links).unwrap_err().contains("cycle"));
        links.insert(src[0].id, vec!["sub/io.kicad_sch".into()]);
        links.insert(src[1].id, vec!["power.kicad_sch".into()]);
        links.insert(src[2].id, vec!["io.kicad_sch".into()]);
        assert!(plan(&src, &[], &src[0], "", None, &links).unwrap_err().contains("cycle"));
    }

    #[test]
    fn never_overwrites_reuses_or_renames_a_collision() {
        let src = docs(&["root.kicad_sch", "sub/io.kicad_sch", "power.kicad_sch"]);
        let links = HashMap::from([(src[0].id, vec!["sub/io.kicad_sch".into(), "power.kicad_sch".into()])]);
        for other in [
            "dst/root.kicad_sch", "dst/ROOT.KICAD_SCH", "dst", "dst/sub", "dst/sub/io.kicad_sch",
            "dst/sub/IO.kicad_sch", "dst/sub/io.kicad_sch/a.txt", "dst/Sub/other.txt",
        ] {
            assert!(plan(&src, &docs(&[other]), &src[0], "dst", None, &links).is_err(), "{other}");
        }
        assert!(plan(&src, &[], &src[0], "dst", Some("POWER.kicad_sch"), &links).is_err());
        assert!(plan(&src, &src, &src[0], "", Some("new.kicad_sch"), &links).is_err());
    }
}
