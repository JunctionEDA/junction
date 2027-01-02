//! The MCP endpoint: `POST /mcp` (Streamable HTTP), where an AI assistant (any model or service that speaks MCP) works on a person's online
//! projects.
//!
//! A tool call here does what the design assistant in the web editor does (web/domains/pcb/ai), with the
//! same tool definitions and the same code: the assistant's tool list (web/domains/pcb/ai/tools.json) is
//! the base of the catalog, and the calls are run by the same modules in a headless editor
//! (mcp_host.rs, web/domains/pcb/mcp/host.ts) that has the document open over the collaboration socket.
//! An edit therefore travels the ordinary op pipeline and appears live for everybody in the
//! document.  The one difference from the assistant is deliberate: in the editor a person
//! accepts a proposal card, here the person approves the tool call in their own AI client, so
//! `apply_changes` applies.  Every change is recorded with its inverse and can be taken back
//! with `undo_changes`.
//!
//! Sign-in is OAuth (oauth.rs).  The endpoint keeps no session of its own: every request
//! carries a bearer token and stands alone, so any replica can answer it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::Json;
use base64::Engine;
use serde_json::{json, Map, Value};
use sqlx::Row;
use uuid::Uuid;

use futures_util::future::{BoxFuture, FutureExt, Shared};

use crate::error::AppResult;
use crate::mcp_host::{Call, HostError, HostPool, Turn, Work, TAKEN_BACK, TURN};
use crate::oauth::{self, Caller};
use crate::{persist, AppState};
mod schematic_review;

const ASSISTANT_TOOLS: &str = include_str!("../web/domains/pcb/ai/tools.json");
const MCP_TOOLS: &str = include_str!("../web/domains/pcb/mcp/tools.json");
const GUIDE: &str = include_str!("../web/domains/pcb/mcp/guide.md");
/// The tools of the other domains, each from its own folder (web/domains/<id>/mcp/tools.json, the same
/// shape as the electronics list).  They all run in the headless editor, which has the same folders'
/// code (web/domains/pcb/mcp/host.ts takes each domain's tool table).
const DOMAIN_TOOLS: &[(&str, &str)] = &[
    ("mechanical", include_str!("../web/domains/mechanical/mcp/tools.json")),
    // custom features: the cad_script_* tools (web/domains/mechanical/mcp/script-host.ts)
    ("mechanical", include_str!("../web/domains/mechanical/mcp/script-tools.json")),
    ("assembly", include_str!("../web/domains/assembly/mcp/tools.json")),
];
/// The domains whose tools are Mechanical CAD's (`cad_*`): shown only to a person who has it turned on.
const CAD_DOMAINS: &[&str] = &["mechanical", "assembly"];

const PROTOCOL_VERSIONS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_PROTOCOL: &str = "2025-06-18";
/// What a tool may return as text before it is cut (the assistant's own limit).
const MAX_RESULT_CHARS: usize = 120_000;
/// The same for a file asked for inside the answer (`mcad_exchange` with `inline`): a CAD add-in reads it, no model.
const MAX_INLINE_CHARS: usize = 32 * 1024 * 1024;
/// One request: a CAD add-in sends the whole board's changes inside the call.
pub const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;
/// An undo is not kept for a change whose inverse is larger than this (a deleted pour with its fill).
const MAX_UNDO_BYTES: usize = 6 * 1024 * 1024;

const INSTRUCTIONS: &str = "Junction: the person's online KiCad projects (schematics and boards), shared live with their collaborators. \
Start with list_projects, then get_design_overview for the project. Every design tool takes the project (id or exact name) and usually a document (a path from get_project, or \"board\"). \
Read the design with the tools instead of guessing: coordinates are millimetres with Y down, schematic items sit on a 1.27 mm grid, and pins connect only when a wire end or label lands exactly on the pin's connection point. \
render_view shows a sheet or the board as a picture; scope it (area, refs, nets, layers, view_of a person) to keep it small. \
Cross-project copies work in this session. Inspect both projects with get_project. Use copy_to_project with sheet for one schematic and its children, documents for a whole PCB. Preview with dry_run first. If that tool is unavailable, use the single apply_changes edit copy_sheet_from_project. Never clear a destination sheet to make room. \
Before drawing, read get_design_guide (schematic). Apply its formatting rules during generation and cleanup. \
After any schematic change and before starting PCB design, run check_layout with verify true for every schematic sheet of that PCB. Request each verification_page through verification_pages. Inspect the full render and each section and dense detail, compare connectivity and part data, and resolve formatting issues and ERC errors. \
Review every warning, correct problems and repeat until clean. Only then repeat check_layout with verify true and inspection describing the actual checks. Wait for pcb_review.passed. Any later edit invalidates review. \
The people in the project see you as a collaborator: when you talk about a place in the design, call highlight so it is outlined on their canvas with a short note, and when they say \"this\" or \"here\", call get_selection to see what they have selected and where they are looking. When the person wants to review a change first, or you offer something they did not ask for, pass propose: true to apply_changes: they see it drawn over the design and Accept or Reject it (list_proposals gives the outcome; propose_fixes offers fixes for rule violations the same way). apply_changes edits the design at once and everyone in the project sees it live, so change only what the person asked for, use dry_run when unsure, check the result with run_checks and render_view, and take a wrong change back with undo_changes. \
Before drawing or rearranging a schematic, laying out or routing a board, or reviewing a design, read get_design_guide once (topic \"quick\" when the job is to lay out or route a whole board: one harness call, board.design(), does it and holds the rules); its schematic drawing rules are the owner's and are not optional. Plan first, draw once: try a run_python script with dry_run: true until its result is clean, then run it once for real; never clear a sheet or board to start again, and never type coordinates for small parts.";
/// Added to the instructions for a person who has Mechanical CAD turned on (`users.cad_enabled`), who is also
/// the only one shown the `cad_*` tools.
const CAD_INSTRUCTIONS: &str = " \
A project can also hold mechanical designs, worked on with the cad_ tools (lengths are millimetres, angles degrees, Z is up; they run on the server, so nothing has to be open in a browser). \
A part studio (a .jpart document, listed by get_project) is a list of features (sketch, extrude, fillet, hole and about 170 more) that the modelling kernel builds in order into solid bodies; an assembly (.jasm) places those bodies as instances and ties them with mates. \
Read cad_reference topic \"guide\" once before modelling (it has a whole part in one call), and topic \"mates\" before the first mate. \
Look cheaply first: cad_describe says what is there in a few lines, cad_get_features gives the tree and one feature in full, cad_feature_types searches the feature types and gives one type's parameters with an example. \
Change a part studio with cad_edit_features (several edits in one call; dry_run to try, atomic to refuse a call that would break a feature; every result says what each feature reports) and an assembly with cad_edit_assembly (insert parts, standard hardware from cad_search_models, mates; every result has the solve report). \
Refer to a face or an edge by a pick instead of guessing its name ({ kind: \"face\", body, pick: \"top\" }); cad_find_geometry lists the candidates. \
Check your work: cad_measure, cad_check (interference, clearance, thin walls), and cad_render_view to see it (views puts several in one picture, highlight shows a face, section cuts it open). cad_export writes STEP, STL, 3MF or DXF. undo_changes takes back a cad_ change by its change_id.";

// ------------------------------------------------------------------ the catalog

struct Tool {
    def: Value,
    /// One of the Mechanical CAD tools: listed only to a person who has CAD turned on.
    cad: bool,
    write: bool,
    /// Runs in the headless editor (false: answered here).
    host: bool,
    /// Takes a `project`.
    project: bool,
}

/// How an assistant tool is offered here: its name there, whether it takes a document,
/// its title, and a description when the assistant's speaks of the editor it runs in.
const REUSED: &[(&str, bool, &str, Option<&str>)] = &[
    ("get_design_overview", false, "Design overview", Some(
        "Summary of a project and of one of its documents: the project's schematic sheets and board, the person's role, and for the document its title block, how many symbols or footprints, wires or tracks and nets it has, its libraries and sub-sheets. Describes the root schematic sheet unless document names another sheet or the board. Call this first when you do not yet know what the design is.")),
    ("list_components", true, "List components", Some(
        "List the components of a schematic sheet (symbols) or of the board (footprints): reference, value, footprint, library id, position, and whether a Datasheet link and part number fields are present. Power symbols are left out unless include_power is true.")),
    ("get_component", true, "Get component", None),
    ("list_nets", true, "List nets", None),
    ("run_checks", true, "Run ERC or DRC", None),
    ("get_board_info", false, "Board info", None),
    ("get_items", true, "Get items", None),
    ("find_datasheets", true, "Find datasheets", Some(
        "For the parts of a schematic sheet or the board, grouped by part: the references that use it, value, footprint, the Datasheet field and any manufacturer, part number or distributor fields. Fetch the link to read the datasheet, or search the web for the part number when there is no usable link.")),
    ("read_datasheet", false, "Read datasheet", Some(
        "Read a PDF datasheet, application note or hardware design guide by its https address. The server downloads and indexes the file once and returns only the pages that answer the query, with page numbers, so a question costs a few thousand tokens instead of the whole document. Ask one focused question per call in the datasheet's own words (\"crystal load capacitance\", \"absolute maximum ratings\", a pin name), or give pages to read by number (up to 6). find_datasheets lists the datasheet links of a design's parts.")),
    ("find_parts", false, "Find parts", None),
    ("get_library_part", false, "Get library part", None),
];

const APPLY_HEAD: &str = "Change a schematic sheet or the board. The edits are validated against the live document and applied together as one change, through the same collaboration pipeline as a person's own edits: everyone who has the project open sees them at once, marked as made by the person through this app. If any edit is invalid nothing is applied and each problem is reported with its reason, so correct it and call again. With dry_run nothing is applied and the result says what the edits would do. Returns what each edit did, for a schematic how pin connections changed (a tidy-up must leave them unchanged), the engines' reports for placement and routing, and a change_id that undo_changes takes to revert the whole call. Only make changes the person asked for. Before drawing on a schematic read get_design_guide (topic schematic): the site's owner has firm drawing rules (a hierarchy of sub-sheets with one function each and the block diagram on the root sheet, wires inside a block and labels only between blocks, horizontal labels, supplies up and ground down, decoupling capacitors in a row on shared rails). ";

fn project_prop() -> Value {
    json!({ "type": "string", "description": "Project id or exact name, as listed by list_projects." })
}

/// What the `document` argument is, as everybody is told it.
const DOCUMENT_DESC: &str = "Which document: its path as listed by get_project or get_design_overview (for example \"power.kicad_sch\"), or \"board\" for the board.";
/// Added for a person who has Mechanical CAD on, whose projects may hold several PCBs (the project shell comes
/// with CAD: web/shared/cad.ts).  A project of somebody else's that has several still works for anybody: each
/// call's answer says which PCB it worked on (web/domains/pcb/mcp/host.ts scopeToPcb).
const DOCUMENT_DESC_PCBS: &str = " In a project with several PCBs (each a folder, as get_project lists them) say which PCB: \"Motor driver/board\", \"Motor driver/schematic\" or the full path \"Motor driver/power.kicad_sch\"; a call that names none works on the PCB used last.";

fn document_prop() -> Value {
    json!({ "type": "string", "description": format!("{DOCUMENT_DESC}{DOCUMENT_DESC_PCBS}") })
}

/// A tool as tools/list shows it to a person with Mechanical CAD on or off: off, the `document` argument is
/// described as the PCB editor alone has it (one PCB per project).
fn def_for(t: &Tool, cad: bool) -> Value {
    let mut def = t.def.clone();
    if !cad {
        if let Some(doc) = def.pointer_mut("/inputSchema/properties/document") {
            doc["description"] = json!(DOCUMENT_DESC);
        }
    }
    def
}

fn annotations(title: &str, write: bool, destructive: bool) -> Value {
    json!({ "title": title, "readOnlyHint": !write, "destructiveHint": write && destructive, "idempotentHint": !write, "openWorldHint": false })
}

/// The annotations of a domain's tool: its tools.json may say `idempotent` (a write that is safe to repeat, a
/// read that leaves a file behind) and `open_world` (it asks services outside this server).
fn domain_annotations(title: &str, t: &Value) -> Value {
    let write = t["write"].as_bool().unwrap_or(false);
    let mut a = annotations(title, write, t["destructive"].as_bool().unwrap_or(false));
    if let Some(v) = t["idempotent"].as_bool() {
        a["idempotentHint"] = json!(v);
    }
    if let Some(v) = t["open_world"].as_bool() {
        a["openWorldHint"] = json!(v);
    }
    a
}

fn build_catalog() -> Vec<Tool> {
    let assistant: Vec<Value> = serde_json::from_str(ASSISTANT_TOOLS).expect("web/domains/pcb/ai/tools.json is valid JSON");
    let find = |name: &str| -> &Value {
        assistant.iter().find(|t| t["name"] == name).unwrap_or_else(|| panic!("web/domains/pcb/ai/tools.json has no tool {name}"))
    };
    let mut out = Vec::new();

    for (name, document, title, description) in REUSED {
        let src = find(name);
        let mut schema = src["input_schema"].clone();
        let takes_project = !matches!(*name, "find_parts" | "get_library_part" | "read_datasheet");
        {
            let props = schema["properties"].as_object_mut().expect("tool schema has properties");
            // The assistant reads "the open document" unless told otherwise; here every call names its own.
            props.remove("doc");
            let mut ordered = Map::new();
            if takes_project {
                ordered.insert("project".into(), project_prop());
            }
            if *document || *name == "get_design_overview" {
                ordered.insert("document".into(), document_prop());
            }
            ordered.extend(std::mem::take(props));
            *props = ordered;
        }
        let mut required: Vec<Value> = schema["required"].as_array().cloned().unwrap_or_default();
        if *document {
            required.insert(0, json!("document"));
        }
        if takes_project {
            required.insert(0, json!("project"));
        }
        if !required.is_empty() {
            schema["required"] = Value::Array(required);
        }
        let description = description
            .map(str::to_string)
            .unwrap_or_else(|| src["description"].as_str().unwrap_or("").replace("in the same proposal", "in the same apply_changes call"));
        out.push(Tool {
            def: json!({ "name": name, "title": title, "description": description, "inputSchema": schema, "annotations": annotations(title, false, false) }),
            write: false,
            host: true,
            project: takes_project,
            cad: false,
        });
    }

    // apply_changes is the assistant's propose_changes: the same edits, applied instead of parked on a card.
    {
        let src = find("propose_changes");
        let text = src["description"].as_str().unwrap_or("");
        let ops = text.find("Edits, by `op`:").map(|at| &text[at..]).expect("propose_changes describes its edits");
        let ops = ops
            .replace("run the board autorouter over the missing connections of these nets (every unrouted net when nets is omitted) and propose the tracks and vias it finds", "run the board autorouter over the missing connections of these nets (every unrouted net when nets is omitted) and add the tracks and vias it finds")
            .replace("put it in a proposal of its own", "put it in a call of its own")
            .replace("so wires in the same proposal end exactly on the pins", "so wires in the same call end exactly on the pins")
            .replace("written to the project file when accepted", "written to the project file");
        debug_assert!(!ops.contains("proposal") && !ops.contains("propose"), "apply_changes still speaks of proposals");
        let mut schema = src["input_schema"].clone();
        {
            let props = schema["properties"].as_object_mut().expect("propose_changes has properties");
            let mut ordered = Map::new();
            ordered.insert("project".into(), project_prop());
            ordered.insert("document".into(), document_prop());
            ordered.insert("title".into(), json!({ "type": "string", "description": "A few words naming the change. It is what the person sees in the list of changes." }));
            ordered.insert("rationale".into(), json!({ "type": "string", "description": "One or two sentences on why, for someone who has not read the conversation." }));
            ordered.insert("edits".into(), props["edits"].clone());
            // Some clients only surface the editor tools. Keep this operation on
            // the MCP server so both projects go through the transfer permissions.
            let edit = &mut ordered["edits"]["items"]["properties"];
            edit["op"]["enum"].as_array_mut().unwrap().push(json!("copy_sheet_from_project"));
            edit["source_project"] = json!({"type":"string", "description":"copy_sheet_from_project: source project ID or exact name."});
            edit["source_sheet"] = json!({"type":"string", "description":"copy_sheet_from_project: exact source .kicad_sch path."});
            ordered.insert("dry_run".into(), json!({ "type": "boolean", "description": "Validate and describe the edits without applying them." }));
            ordered.insert("propose".into(), json!({ "type": "boolean", "description": "Do not apply: show the change to the people in the document, drawn over the design, to Accept or Reject. Use it when the person asked to review changes first, for anything you are unsure of, and for fixes you offer unasked. list_proposals gives the outcome." }));
            ordered.insert("live".into(), json!({ "type": "boolean", "description": "Draw the change a few items at a time with your cursor on them, so people in the document can follow (default false: applied at once)." }));
            *props = ordered;
        }
        schema["required"] = json!(["project", "document", "title", "edits"]);
        out.push(Tool {
            def: json!({ "name": "apply_changes", "title": "Apply changes", "description": format!("{APPLY_HEAD}{ops}\n- copy_sheet_from_project: {{source_project, source_sheet}} alone. Set project to the destination and document to a NEW .kicad_sch path there. Copies current files including child sheets. Preview with dry_run. Creates files only, without undo_changes or linking. Follow with add_sheet on the parent using the relative file."), "inputSchema": schema, "annotations": annotations("Apply changes", true, true) }),
            write: true,
            host: true,
            project: true,
            cad: false,
        });
    }

    let extra: Vec<Value> = serde_json::from_str(MCP_TOOLS).expect("web/domains/pcb/mcp/tools.json is valid JSON");
    for t in extra {
        let name = t["name"].as_str().expect("tool name").to_string();
        let title = t["title"].as_str().unwrap_or(&name).to_string();
        let write = t["write"].as_bool().unwrap_or(false);
        let project = t["input_schema"]["properties"].get("project").is_some();
        let host = !matches!(name.as_str(), "list_projects" | "get_project" | "list_changes" | "get_design_guide" | "get_run" | "cancel_run" | "view_datasheet" | "folders" | "copy_to_project");
        out.push(Tool {
            def: json!({ "name": name, "title": title, "description": t["description"], "inputSchema": t["input_schema"],
                         "annotations": annotations(&title, write, name == "undo_changes" || name == "redo_changes") }),
            write,
            host,
            project,
            cad: false,
        });
    }

    for (domain, list) in DOMAIN_TOOLS {
        let tools: Vec<Value> = serde_json::from_str(list).unwrap_or_else(|e| panic!("web/domains/{domain}/mcp/tools.json is not valid JSON: {e}"));
        for t in tools {
            let name = t["name"].as_str().expect("tool name").to_string();
            let title = t["title"].as_str().unwrap_or(&name).to_string();
            let write = t["write"].as_bool().unwrap_or(false);
            let project = t["input_schema"]["properties"].get("project").is_some();
            out.push(Tool {
                def: json!({ "name": name, "title": title, "description": t["description"], "inputSchema": t["input_schema"],
                             "annotations": domain_annotations(&title, &t) }),
                write,
                host: true,
                project,
                cad: CAD_DOMAINS.contains(domain),
            });
        }
    }

    // The order a model reads them in: find the project, read, look, change, then the rest.
    let order = [
        "list_projects", "get_project", "get_design_overview", "get_design_guide", "list_components", "get_component", "list_nets", "copy_to_project",
        "get_items", "run_checks", "review_design", "check_layout", "hand_route", "layout_reuse", "layout_candidates", "design_assertions", "get_board_info", "render_view", "highlight", "get_selection", "trace_net", "compare_versions", "get_bom", "bom_export", "plan_routes", "main_paths", "simulate", "simulate_em", "export_fab", "kicad_export", "drawings", "systems", "harnesses", "get_constraints", "set_constraints", "find_datasheets", "read_datasheet", "view_datasheet", "find_parts", "get_library_part", "run_python", "get_run", "cancel_run", "apply_changes", "propose_fixes", "list_proposals",
        "undo_changes", "redo_changes", "list_changes", "read_document", "list_comments", "add_comment", "resolve_comment", "list_checkpoints",
        "create_checkpoint", "branches", "releases", "database_libraries", "requirements", "part_libraries", "part_revisions", "mcad_exchange", "hdi", "design_blocks", "footprint_wizard", "part_from_datasheet", "enclosure_from_board", "footprint_libraries", "pin_planning", "split_symbol_units", "import_gerbers", "git_sync", "teams", "team_integrations", "enterprise", "jira", "ideas", "crash_reports", "email_addresses", "create_project", "create_pcb", "folders", "get_geometry",
    ];
    out.sort_by_key(|t| order.iter().position(|n| t.def["name"] == *n).unwrap_or(order.len()));
    out
}

/// What tools/list shows: an app that was allowed to read only is not shown the tools that change things, and a
/// person who has Mechanical CAD turned off is not shown the `cad_*` tools.
fn listed(can_write: bool, cad: bool) -> impl Iterator<Item = &'static Tool> {
    catalog().iter().filter(move |t| (can_write || !t.write) && (cad || !t.cad))
}

/// Whether the caller has Mechanical CAD turned on (users.cad_enabled).  A failed read counts as off.
async fn cad_on(state: &AppState, caller: &Caller) -> bool {
    crate::persist::cad_enabled(&state.pool, caller.user.id).await.unwrap_or_else(|e| {
        tracing::error!("mcp: reading the CAD setting: {e}");
        false
    })
}

const CAD_OFF: &str = "Mechanical CAD is turned off for this account. The person can turn it on in Junction (the account menu on the projects page, or the Junction menu in the editor: Mechanical CAD); the cad_ tools are listed once it is on.";

fn catalog() -> &'static [Tool] {
    static CATALOG: OnceLock<Vec<Tool>> = OnceLock::new();
    CATALOG.get_or_init(build_catalog)
}

pub(crate) fn hosts() -> &'static HostPool {
    static POOL: OnceLock<HostPool> = OnceLock::new();
    POOL.get_or_init(HostPool::new)
}

// ------------------------------------------------------------------ prompts

const PROMPTS: &[(&str, &str, &str, &str)] = &[
    ("review_design", "Review a design", "Review a project's schematic and board and report the problems, ranked.",
     "Review the KiCad project {project} on Junction. Read get_design_guide (topic review) first and follow it: no evidence, no finding. Read the design itself (the overview, the components and nets of every sheet, a picture of each sheet and of the board), run the ERC, the DRC and review_design on every sheet and on the board, then hold each IC against its datasheet using the datasheets list review_design returns. Report each finding with the references, pins and nets it concerns, the evidence you read for it (a tool result or a datasheet page), its severity (critical: will not work or damages a part; warning: may not work reliably; note: polish) and the fix, critical first. End with what you checked and what you could not check. Do not change anything unless I ask."),
    ("tidy_schematic", "Tidy a schematic", "Rearrange a schematic sheet so it reads cleanly, without changing any connection.",
     "Tidy the schematic of the KiCad project {project} on Junction so it reads like a careful engineer drew it. Read get_design_guide (topic schematic) first. Work one functional block per change, look at the sheet with render_view before and after, and make sure every change reports connectivity unchanged; undo any that does not."),
    ("design_board", "Design a board from a description", "Take a design from a description to a placed and routed board, in stages.",
     "Design this on Junction in project {project} (create it if needed). {description}. Read get_design_guide first. Work through requirements, parts with their datasheets and the schematic block by block. Stop before PCB design. Verify each sheet using check_layout with verify true, inspect the returned overview and detail images, fix all issues and repeat. Submit inspection notes and wait for pcb_review.passed before starting the board. Then update from schematic, outline, place, route and check the board. Report what to look at before ordering."),
];

/// The prompts of Mechanical CAD: listed to a person who has it turned on.
const CAD_PROMPTS: &[(&str, &str, &str, &str)] = &[
    ("design_part", "Design a mechanical part", "Model a part (a bracket, an enclosure, a knob) in a part studio from a description, and check it.",
     "Design this mechanical part on Junction, in the project {project} (create it if it does not exist): {description}. Read cad_reference topic \"guide\" first. Make a part studio with cad_create_part_studio, then build the part with cad_edit_features in a few calls: the base solid first, then cuts and holes, then fillets and chamfers last. Use variables for the dimensions that matter and refer to faces by a pick, not by a guessed name. After each call read the result: fix a failed feature before adding more. When it is built, give the part a name and a material (set_part), check it with cad_check (thickness too if it is to be printed or moulded), look at it with cad_render_view (views: iso, top, front, right in one picture), and tell me its size, mass and anything I should decide."),
    ("design_bracket", "Design a bracket", "An L-bracket or mounting plate with holes, from the loads and fasteners you describe.",
     "Design a bracket on Junction, in the project {project} (create it if it does not exist): {description}. Read cad_reference topic \"guide\" first. Sketch the profile on the front plane and extrude it to the width (or sketch the plate on top and add the upright), drill the mounting holes with the hole feature at sketch points (clearance holes for the screws named, counterbored when the heads must sit flush), then fillet the inside corner and break the outer edges. Keep the wall at least 3 mm unless told otherwise, and holes at least one and a half diameters from an edge. Give it a material, then report its size and mass with a four-view picture."),
    ("make_assembly", "Make an assembly from parts", "Put the parts of a project together with mates and standard fasteners, and check that nothing collides.",
     "Make an assembly on Junction in the project {project}: {description}. Read cad_reference topic \"mates\" first, and cad_describe each part studio so you know the parts. Create the assembly with cad_create_assembly, insert the base part fixed, then each other part with one mate per joint (fastened for what is bolted down, revolute for a hinge, slider for a slide), picking connectors by description (the hole of a given diameter, the top face). Add the screws, nuts and washers as standard parts (cad_search_models, then insert with standard). After each call read the solve report: fix a conflicting mate before adding more. Finish with cad_check (interference), cad_get_bom, a picture (and an exploded one), and tell me the freedoms that are left and whether they are the ones intended."),
];

fn prompt_json(p: &(&str, &str, &str, &str)) -> Value {
    let (name, title, description, text) = p;
    let mut args = vec![json!({ "name": "project", "description": "The project's name", "required": true })];
    if text.contains("{description}") {
        args.push(json!({ "name": "description", "description": "What to build", "required": true }));
    }
    json!({ "name": name, "title": title, "description": description, "arguments": args })
}

/// `cad`: the caller has Mechanical CAD on, and is offered its prompts too.
fn prompts_list(cad: bool) -> Value {
    json!({ "prompts": PROMPTS.iter().chain(CAD_PROMPTS.iter().filter(|_| cad)).map(prompt_json).collect::<Vec<_>>() })
}

fn prompt_get(params: &Value) -> Result<Value, (i64, String)> {
    let name = params["name"].as_str().unwrap_or("");
    let Some((_, _, description, text)) = PROMPTS.iter().chain(CAD_PROMPTS.iter()).find(|p| p.0 == name) else {
        return Err((-32602, format!("unknown prompt {name}")));
    };
    let arg = |k: &str| params["arguments"][k].as_str().unwrap_or("").trim().to_string();
    let project = arg("project");
    let text = text
        .replace("{project}", if project.is_empty() { "(ask me which project)" } else { &project })
        .replace("{description}", &arg("description"));
    Ok(json!({ "description": description, "messages": [{ "role": "user", "content": { "type": "text", "text": text } }] }))
}

// ------------------------------------------------------------------ resources

/// The pages of the Mechanical CAD reference (web/domains/mechanical/mcp/reference.ts): uri, topic, title, description.
const CAD_RESOURCES: &[(&str, &str, &str, &str)] = &[
    ("junction://cad/guide", "guide", "How to model in Junction", "The workflow of the cad_ tools, a whole part in one call, and the rules that save time. Read it before modelling."),
    ("junction://cad/sketch", "sketch", "Sketch shapes and constraints", "The shapes a sketch is drawn with, entity ids, constraints and dimensions."),
    ("junction://cad/references", "references", "Naming and picking geometry", "How faces, edges and vertices are named, and picking them by description."),
    ("junction://cad/variables", "variables", "Variables, parts and materials", "Variables and expressions, part names, materials and their densities."),
    ("junction://cad/reading", "reading", "Reading the model back", "Where a plane, axis, point, curve or sketch is, as numbers; cut lists and bend tables."),
    ("junction://cad/boards", "boards", "Circuit boards in a model", "Placing a board in a part studio or an assembly, and moving a part of it from there."),
    ("junction://cad/mates", "mates", "Assemblies and mates", "Inserting parts, connectors, every mate type with its parameters, and a hinge in one call."),
    ("junction://cad/features", "features", "The feature catalogue", "Every feature type of a part studio, one line each, by family."),
];

/// What resources/list shows: the electronics design guide for everybody, the CAD pages with Mechanical CAD on.
fn resources(cad: bool) -> Vec<Value> {
    let mut out = vec![json!({ "uri": "junction://guide/electronics", "name": "electronics-guide", "title": "Designing electronics in Junction",
        "description": "How to draw a schematic, lay out and route a board, and review a design (what get_design_guide returns, whole).", "mimeType": "text/markdown" })];
    if cad {
        out.extend(CAD_RESOURCES.iter().map(|(uri, topic, title, description)| json!({ "uri": uri, "name": format!("cad-{topic}"), "title": title, "description": description, "mimeType": "text/markdown" })));
    }
    out
}

fn export_mime(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "step" | "stp" => "model/step",
        "stl" => "model/stl",
        "3mf" => "model/3mf",
        "obj" => "model/obj",
        "glb" => "model/gltf-binary",
        "dxf" => "image/vnd.dxf",
        "svg" => "image/svg+xml",
        "zip" => "application/zip",
        "csv" => "text/csv",
        _ => "application/octet-stream",
    }
}

/// The largest export handed over inside a resources/read answer; a larger one is fetched by its link.
const MAX_RESOURCE_BYTES: usize = 12 * 1024 * 1024;

async fn resource_read(state: &AppState, caller: &Caller, uri: &str) -> Result<Value, (i64, String)> {
    let text = |body: String| Ok(json!({ "contents": [{ "uri": uri, "mimeType": "text/markdown", "text": body }] }));
    if uri == "junction://guide/electronics" {
        return text(GUIDE.to_string());
    }
    if let Some((_, topic, _, _)) = CAD_RESOURCES.iter().find(|r| r.0 == uri) {
        if !cad_on(state, caller).await {
            return Err((-32002, CAD_OFF.to_string()));
        }
        // the pages are the tool host's own (one text for the tool and the resource)
        let request = json!({
            "base": own_address(), "token": internal_token(state, caller), "agent": if caller.client.is_empty() { "AI assistant" } else { caller.client.as_str() },
            "canWrite": false, "user": { "id": caller.user.id, "login": caller.user.login, "name": caller.user.login },
            "tool": "cad_reference", "project": Value::Null, "args": { "topic": topic },
        });
        let reply = hosts().call(caller.user.id, request, Duration::from_secs(60), Call::quick()).await.map_err(|e| (-32603, e.to_string()))?;
        return match reply["result"].as_str() {
            Some(body) if reply["ok"] == true => text(body.to_string()),
            _ => Err((-32603, reply["error"].as_str().unwrap_or("The page could not be read.").to_string())),
        };
    }
    if let Some(id) = uri.strip_prefix("junction://exports/").and_then(|s| Uuid::parse_str(s).ok()) {
        let gone = || (-32002, "There is no such export: exports are kept for two weeks, and only the newest few of a project. Run the export again.".to_string());
        let row = sqlx::query("SELECT project_id, name, bytes FROM project_exports WHERE id = $1").bind(id).fetch_optional(&state.pool).await
            .map_err(|e| { tracing::error!("mcp: reading an export: {e}"); (-32603, "The export could not be read.".to_string()) })?
            .ok_or_else(gone)?;
        // a member of the export's project, as the download link asks
        let role = persist::effective_role(&state.pool, caller.user.id, row.get("project_id")).await.map_err(|_| gone())?;
        if role.is_none() {
            return Err(gone());
        }
        let name: String = row.get("name");
        let bytes: Vec<u8> = row.get("bytes");
        if bytes.len() > MAX_RESOURCE_BYTES {
            return Err((-32603, format!("{name} is {} MB, too large to hand over here. Give the person the download link from the tool's result.", bytes.len() / 1024 / 1024)));
        }
        let mime = export_mime(&name);
        let textual = matches!(mime, "model/step" | "image/vnd.dxf" | "image/svg+xml" | "model/obj" | "text/csv");
        return Ok(match (textual, String::from_utf8(bytes)) {
            (true, Ok(body)) => json!({ "contents": [{ "uri": uri, "name": name, "mimeType": mime, "text": body }] }),
            (_, Ok(body)) => json!({ "contents": [{ "uri": uri, "name": name, "mimeType": mime, "blob": base64::engine::general_purpose::STANDARD.encode(body.as_bytes()) }] }),
            (_, Err(e)) => json!({ "contents": [{ "uri": uri, "name": name, "mimeType": mime, "blob": base64::engine::general_purpose::STANDARD.encode(e.as_bytes()) }] }),
        });
    }
    Err((-32002, format!("There is no resource {uri}. resources/list shows them.")))
}

// ------------------------------------------------------------------ HTTP

fn unauthorized(state: &AppState, headers: &HeaderMap) -> Response {
    let challenge = format!("Bearer resource_metadata=\"{}\"", oauth::resource_metadata_url(state, headers));
    (
        StatusCode::UNAUTHORIZED,
        [(header::WWW_AUTHENTICATE, HeaderValue::from_str(&challenge).unwrap_or(HeaderValue::from_static("Bearer")))],
        Json(json!({ "error": "unauthorized", "message": "Sign in to use this MCP server: your client will send you to the sign-in page." })),
    )
        .into_response()
}

/// `GET /mcp`: a browser gets the page that explains how to connect; an MCP client asking
/// for a server-to-client stream is told there is none (the endpoint only answers requests).
pub async fn get(headers: HeaderMap) -> Response {
    let accept = headers.get(header::ACCEPT).and_then(|v| v.to_str().ok()).unwrap_or("");
    if accept.contains("text/html") {
        return Redirect::to("/connect").into_response();
    }
    (StatusCode::METHOD_NOT_ALLOWED, [(header::ALLOW, "POST")]).into_response()
}

/// `DELETE /mcp`: there is no session to end.
pub async fn delete() -> Response {
    (StatusCode::METHOD_NOT_ALLOWED, [(header::ALLOW, "POST")]).into_response()
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// `POST /mcp`: one JSON-RPC message (or a batch of them, for clients of the older revision).
pub async fn post(State(state): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    let caller = match oauth::caller(&state, &headers).await {
        Ok(Some(c)) => c,
        Ok(None) => return unauthorized(&state, &headers),
        Err(e) => {
            tracing::error!("mcp: authentication failed: {e}");
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };
    let Ok(message) = serde_json::from_slice::<Value>(&body) else {
        return (StatusCode::BAD_REQUEST, Json(rpc_error(Value::Null, -32700, "the body is not JSON"))).into_response();
    };
    let caller = std::sync::Arc::new(caller);
    let site = oauth::origin_of(&state, &headers);

    if let Value::Array(batch) = message {
        let mut replies = Vec::new();
        for m in batch {
            if let Some(reply) = handle(&state, &caller, &site, m).await {
                replies.push(reply);
            }
        }
        return if replies.is_empty() { StatusCode::ACCEPTED.into_response() } else { Json(Value::Array(replies)).into_response() };
    }

    // A tool call can compute for minutes (the autorouter).  When the client takes a stream,
    // answer with one and keep it warm, so nothing in between gives up on a silent connection.
    let accept = headers.get(header::ACCEPT).and_then(|v| v.to_str().ok()).unwrap_or("");
    let slow = message["method"] == "tools/call" && message.get("id").is_some() && accept.contains("text/event-stream");
    if !slow {
        return match handle(&state, &caller, &site, message).await {
            Some(reply) => Json(reply).into_response(),
            None => StatusCode::ACCEPTED.into_response(),
        };
    }

    let progress = message["params"]["_meta"].get("progressToken").cloned();
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Bytes, std::io::Error>>(8);
    tokio::spawn(async move {
        let turn = Arc::new(Turn::default());
        let work = TURN.scope(turn.clone(), handle(&state, &caller, &site, message));
        tokio::pin!(work);
        let mut tick = tokio::time::interval(Duration::from_secs(10));
        tick.tick().await;
        let mut n = 0u64;
        let reply = loop {
            let gone = tokio::select! {
                reply = &mut work => break reply,
                _ = tx.closed() => true,
                _ = tick.tick() => {
                    n += 1;
                    let frame = match &progress {
                        Some(token) => format!("event: message\ndata: {}\n\n", json!({
                            "jsonrpc": "2.0", "method": "notifications/progress",
                            "params": { "progressToken": token, "progress": n, "message": format!("Working ({} s)", n * 10) } })),
                        None => ": working\n\n".to_string(),
                    };
                    tx.send(Ok(Bytes::from(frame))).await.is_err()
                }
            };
            if gone {
                // The client went away.  A call that has begun is left to finish, and what it changed goes into the
                // list of changes; one still waiting for its turn is not made at all: nobody would hear of it, and
                // the client may well send it again.
                if !turn.take_back() {
                    let _ = work.await;
                }
                return;
            }
        };
        if let Some(reply) = reply {
            if tx.send(Ok(Bytes::from(format!("event: message\ndata: {reply}\n\n")))).await.is_err() {
                // it was handed a run to collect and never learned its id: the same goes for that one
                turn.take_back();
            }
        }
    });
    let stream = futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|item| (item, rx)) });
    (
        [
            (header::CONTENT_TYPE, "text/event-stream"),
            (header::CACHE_CONTROL, "no-cache, no-transform"),
            (header::HeaderName::from_static("x-accel-buffering"), "no"),
        ],
        Body::from_stream(stream),
    )
        .into_response()
}

/// Answer one JSON-RPC message.  `None` for a notification or a response, which get no reply.
async fn handle(state: &AppState, caller: &Arc<Caller>, site: &str, message: Value) -> Option<Value> {
    let method = message.get("method").and_then(Value::as_str)?.to_string();
    let id = message.get("id").cloned()?;
    let params = message.get("params").cloned().unwrap_or(Value::Null);
    let result: Result<Value, (i64, String)> = match method.as_str() {
        "initialize" => {
            let asked = params["protocolVersion"].as_str().unwrap_or("");
            let version = if PROTOCOL_VERSIONS.contains(&asked) { asked } else { DEFAULT_PROTOCOL };
            Ok(json!({
                "protocolVersion": version,
                "capabilities": { "tools": { "listChanged": false }, "prompts": { "listChanged": false }, "resources": { "subscribe": false, "listChanged": false } },
                "serverInfo": { "name": "junction", "title": "Junction", "version": env!("CARGO_PKG_VERSION"),
                    "websiteUrl": site,
                    "icons": [
                        { "src": format!("{site}/brand/{v}/icon-192.png", v = crate::pages::ICON_V), "mimeType": "image/png", "sizes": ["192x192"] },
                        { "src": format!("{site}/brand/{v}/icon-512.png", v = crate::pages::ICON_V), "mimeType": "image/png", "sizes": ["512x512"] },
                        { "src": format!("{site}/brand/{v}/icon.svg", v = crate::pages::ICON_V), "mimeType": "image/svg+xml", "sizes": ["any"] },
                    ] },
                "instructions": if cad_on(state, caller).await { format!("{INSTRUCTIONS}{CAD_INSTRUCTIONS}") } else { INSTRUCTIONS.to_string() },
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => {
            let cad = cad_on(state, caller).await;
            Ok(json!({ "tools": listed(caller.can_write, cad).map(|t| def_for(t, cad)).collect::<Vec<_>>() }))
        }
        "tools/call" => {
            let name = params["name"].as_str().unwrap_or("").to_string();
            let args = match params.get("arguments") {
                Some(Value::Object(o)) => Value::Object(o.clone()),
                None | Some(Value::Null) => json!({}),
                Some(_) => return Some(rpc_error(id, -32602, "arguments must be an object")),
            };
            match catalog().iter().find(|t| t.def["name"] == name.as_str()) {
                None => Err((-32602, format!("unknown tool {name}"))),
                Some(tool) if tool.cad && !cad_on(state, caller).await => Ok(json!({ "content": [{ "type": "text", "text": CAD_OFF }], "isError": true })),
                Some(tool) => Ok(match run_tool(state, caller, site, tool, &name, args).await {
                    Ok(content) => json!({ "content": content, "isError": false }),
                    // every failure in one shape: the sentence for the model to read, and beside it a stable code (and the field at fault)
                    Err(message) => json!({ "content": [{ "type": "text", "text": message }], "isError": true, "structuredContent": error_envelope(&message) }),
                }),
            }
        }
        "prompts/list" => Ok(prompts_list(cad_on(state, caller).await)),
        "prompts/get" => {
            let name = params["name"].as_str().unwrap_or("");
            if CAD_PROMPTS.iter().any(|p| p.0 == name) && !cad_on(state, caller).await {
                Err((-32602, CAD_OFF.to_string()))
            } else {
                prompt_get(&params)
            }
        }
        "resources/list" => Ok(json!({ "resources": resources(cad_on(state, caller).await) })),
        "resources/templates/list" => Ok(json!({ "resourceTemplates": [{
            "uriTemplate": "junction://exports/{id}", "name": "export", "title": "An exported file",
            "description": "A file a tool made for a project (cad_export, export_fab, kicad_export), by the id in the tool's result. Kept for two weeks.",
        }] })),
        "resources/read" => resource_read(state, caller, params["uri"].as_str().unwrap_or("")).await,
        "logging/setLevel" => Ok(json!({})),
        _ => Err((-32601, format!("method {method} is not supported"))),
    };
    Some(match result {
        Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        Err((code, message)) => rpc_error(id, code, &message),
    })
}

// ------------------------------------------------------------------ failures

/// The codes a tool failure can carry.  A tool that knows its failure names it in front of the
/// sentence ("INVALID_PARAM [field]: ..."); the rest are told from who refused.
const ERROR_CODES: [&str; 9] = ["INVALID_PARAM", "CANCELLED", "RUN_NOT_FOUND", "TIMEOUT", "BUSY", "HOST_DIED", "UNAVAILABLE", "QUOTA", "FORBIDDEN"];

/// A failure as { ok: false, error: { code, message, field? } }.
fn error_envelope(message: &str) -> Value {
    for code in ERROR_CODES {
        let Some(at) = message.find(code) else { continue };
        let rest = &message[at + code.len()..];
        let (field, tail) = match rest.strip_prefix(" [").and_then(|r| r.split_once(']')) {
            Some((f, t)) => (Some(f.to_string()), t),
            None => (None, rest),
        };
        let Some(text) = tail.strip_prefix(": ") else { continue };
        let mut error = json!({ "code": code, "message": format!("{}{}", &message[..at], text) });
        if let Some(f) = field.filter(|f| !f.is_empty()) {
            error["field"] = json!(f);
        }
        return json!({ "ok": false, "error": error });
    }
    let code = if message.starts_with("The tool ran out of time") {
        "TIMEOUT"
    } else if message.starts_with("The server is working on too many designs") {
        "BUSY"
    } else if message.starts_with("The design tools stopped unexpectedly") || message.starts_with("The run stopped unexpectedly") {
        "HOST_DIED"
    } else if message.starts_with("The design tools cannot run on this server") {
        "UNAVAILABLE"
    } else if message.contains("compute credits are used up") {
        "QUOTA"
    } else if message.contains(" is required") || message.contains("must be ") || message.contains("needs a") || message.contains("needs an ") {
        "INVALID_PARAM"
    } else {
        "TOOL_ERROR"
    };
    json!({ "ok": false, "error": { "code": code, "message": message } })
}

// ------------------------------------------------------------------ long calls

tokio::task_local! {
    /// The run a tool call is part of: the host is told, so that what the call says while it computes finds its run.
    static RUN_ID: String;
}

/// A tool call that outlived the wait its caller was given: it goes on, and get_run collects it.  Any number of
/// get_run calls may wait for one run, and its result stays a while after it was given: an answer lost on the way
/// (a client that was cut off) can be asked for again.
#[derive(Clone)]
struct Run {
    user: i64,
    started: Instant,
    /// Whether it has begun.  Until then it waits for a process, or for a change of the same thing, and can be taken back.
    turn: Arc<Turn>,
    end: Shared<BoxFuture<'static, Result<Value, String>>>,
    /// When its result was given.
    given: Option<Instant>,
    /// The script the call stored with the project before it waited for its turn.
    stored: Option<String>,
}

/// A call whose caller is waiting for it and does not know of the run yet.  When the caller goes away before the
/// call has begun it is not made at all: nobody would hear of it, and they may well send it again.
struct Unheard<'a>(Option<&'a Turn>);

impl Drop for Unheard<'_> {
    fn drop(&mut self) {
        if let Some(turn) = self.0.take() {
            turn.take_back();
        }
    }
}

/// The log of a run (mcp_host.rs `job_begin`), closed however the run ends.
struct Job(String);

impl Drop for Job {
    fn drop(&mut self) {
        crate::mcp_host::job_end(&self.0);
    }
}

/// How long a call may take before it is answered with a run to collect.  Claude's connectors give
/// up on a tool call after a minute, and a script that lays out and routes a board takes several.
const RUN_WAIT: Duration = Duration::from_secs(45);
/// A run nobody collected is forgotten after this long (its edits stay; only the report is lost).
const RUN_KEPT: Duration = Duration::from_secs(3600);
/// And one whose result was given after this long.
const RUN_GIVEN: Duration = Duration::from_secs(600);

fn runs() -> &'static Mutex<HashMap<String, Run>> {
    static RUNS: OnceLock<Mutex<HashMap<String, Run>>> = OnceLock::new();
    RUNS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// A call to the design tools runs as a task of its own, so that a caller who stops waiting (or is
/// cut off) does not stop the work, and the change records are stored whatever happens.  One that takes
/// longer than a client waits is answered with a run to collect: no call leaves its client to give up on it.
async fn run_tool(state: &AppState, caller: &Arc<Caller>, site: &str, tool: &'static Tool, name: &str, args: Value) -> Result<Value, String> {
    if name == "get_run" {
        let id = args["run_id"].as_str().unwrap_or("").to_string();
        let run = runs().lock().unwrap().get(&id).filter(|r| r.user == caller.user.id).cloned();
        let Some(run) = run else {
            return Err("RUN_NOT_FOUND: There is no run with that id: the id is wrong, its result was given more than ten minutes ago (or never asked for in an hour), or the server was updated meanwhile, which ends what was running. list_changes shows what it changed.".into());
        };
        // wait_s 0 only looks: where the run is and the end of its log, at once
        let wait = Duration::from_secs(args["wait_s"].as_u64().unwrap_or(45).min(50));
        let tail = args["log_lines"].as_u64().unwrap_or(12).min(200) as usize;
        let end = settle(&id, &run, wait, tail).await;
        return end.unwrap_or_else(|still| Ok(still));
    }
    if name == "cancel_run" {
        let id = args["run_id"].as_str().unwrap_or("").to_string();
        let keep = args["keep"].as_bool().unwrap_or(false);
        // a call that has not begun is simply taken back
        let waiting = runs().lock().unwrap().get(&id).filter(|r| r.user == caller.user.id).cloned();
        if let Some(run) = waiting.filter(|r| r.turn.take_back()) {
            let stored = run.stored.map(|name| format!(" The script \"{name}\" had been stored with the project before that, and stays.")).unwrap_or_default();
            return Ok(json!([text_content(&json!({
                "ok": true, "run_id": id, "asked": "cancel", "state": "cancelled",
                "note": format!("The call was still waiting for its turn and was taken back. It changed nothing in the design and there is nothing to collect.{stored}"),
            }))]));
        }
        if !crate::mcp_host::job_control(&id, caller.user.id, keep) {
            return Err("RUN_NOT_FOUND: There is no run with that id still working: it has finished (get_run returns its result), or the id is wrong.".into());
        }
        return Ok(json!([text_content(&json!({
            "ok": true, "run_id": id, "asked": if keep { "stop" } else { "cancel" },
            "note": if keep {
                "The run was asked to stop and keep its best state so far: an autoroute lays down what it has routed. Call get_run for the result."
            } else {
                "The run was asked to cancel: a route or placement still computing lays nothing down, and a script's further edits are refused. Edits it had already made stay (undo_changes takes them back). Call get_run for how it ended."
            },
        }))]));
    }
    // the event stream's own where the call came over one, so that both know when it has begun
    let turn = TURN.try_with(Clone::clone).unwrap_or_default();
    if !tool.host {
        turn.begin();
        return call_tool(state, caller, site, tool, name, args).await;
    }
    let stored = args["script"].as_str().filter(|_| name == "run_python" && (args["code"].is_string() || args["edits"].is_array())).map(|n| n.trim().to_string());
    let (state, caller, site, name) = (state.clone(), caller.clone(), site.to_string(), name.to_string());
    let user = caller.user.id;
    let id = Uuid::new_v4().simple().to_string()[..12].to_string();
    crate::mcp_host::job_begin(&id, user);
    let job = Job(id.clone());
    let task = tokio::spawn(TURN.scope(turn.clone(), RUN_ID.scope(id.clone(), async move {
        let _job = job;
        call_tool(&state, &caller, &site, tool, &name, args).await
    })));
    turn.runs_in(task.abort_handle());
    let end = async move {
        task.await.unwrap_or_else(|e| {
            if e.is_cancelled() {
                return Err(TAKEN_BACK.into());
            }
            tracing::error!("mcp: a run stopped: {e}");
            Err("The run stopped unexpectedly. list_changes shows what it changed before that.".into())
        })
    };
    let run = Run { user, started: Instant::now(), turn, end: end.boxed().shared(), given: None, stored };
    // KC_MCP_RUN_WAIT (seconds) shortens the wait, for tests of the hand-over
    let wait = std::env::var("KC_MCP_RUN_WAIT").ok().and_then(|v| v.parse().ok()).map(Duration::from_secs).unwrap_or(RUN_WAIT);
    let mut unheard = Unheard(Some(&run.turn));
    let end = settle(&id, &run, wait, 6).await;
    unheard.0 = None;
    end.unwrap_or_else(|still| {
        let mut all = runs().lock().unwrap();
        all.retain(|_, r| r.given.map_or(r.started.elapsed() < RUN_KEPT, |at| at.elapsed() < RUN_GIVEN));
        all.insert(id.clone(), run.clone());
        Ok(still)
    })
}

/// The run's result when it comes within `wait`; otherwise (`Err`) what to say of a run that is still going: where it
/// is and how to collect it.
async fn settle(id: &str, run: &Run, wait: Duration, tail: usize) -> Result<Result<Value, String>, Value> {
    if let Ok(end) = tokio::time::timeout(wait, run.end.clone()).await {
        if let Some(r) = runs().lock().unwrap().get_mut(id) {
            r.given.get_or_insert_with(Instant::now);
        }
        return Ok(end);
    }
    let seconds = run.started.elapsed().as_secs();
    if !run.turn.begun() {
        let ahead: Vec<Value> = hosts().running(run.user).into_iter().map(|(tool, s)| json!({ "tool": tool, "running_s": s })).collect();
        return Err(json!([text_content(&json!({
            "running": true, "run_id": id, "state": "waiting", "seconds": seconds, "waiting_for": ahead,
            "note": "This call has not begun. It waits for an earlier call of yours: one that changes the same thing, or a free process when several long ones are at work (waiting_for lists what is running). It goes ahead by itself; call get_run with this run_id for its result, or cancel_run to take it back. Do not send the same call again.",
        }))]));
    }
    // where it is and the end of its log, from what the call has told so far (an autoroute, a placement)
    let told = crate::mcp_host::job_snapshot(id, run.user, tail).unwrap_or(Value::Null);
    Err(json!([text_content(&json!({
        "running": true, "run_id": id, "state": "running", "seconds": seconds,
        "progress": told["progress"], "log_lines": told["log_lines"], "log": told["log"], "asked": told["asked"],
        "note": "Still working (what a script or a change draws appears in the document as each part of it is ready). Call get_run with this run_id to wait for the result (wait_s 0 only looks at the progress and the log); cancel_run stops it (keep: true keeps what an autoroute has routed so far). Do not start the same call again.",
    }))]))
}

// ------------------------------------------------------------------ projects

struct ProjectCtx {
    id: Uuid,
    name: String,
    role: String,
    docs: Vec<persist::Document>,
}

impl ProjectCtx {
    fn to_json(&self) -> Value {
        json!({ "projectId": self.id, "name": self.name, "role": self.role,
                "docs": self.docs.iter().map(|d| json!({ "docId": d.id, "path": d.path, "docType": d.doc_type })).collect::<Vec<_>>() })
    }
}

fn internal(e: impl std::fmt::Display) -> String {
    tracing::error!("mcp: {e}");
    "The server had a problem answering. Try again.".to_string()
}

/// The project a tool call names, if the person may see it.
async fn resolve_project(state: &AppState, caller: &Caller, key: &Value) -> Result<ProjectCtx, String> {
    let key = key.as_str().map(str::trim).filter(|k| !k.is_empty()).ok_or("project is required: its id or exact name, from list_projects.")?;
    let mine = persist::list_projects_for_user(&state.pool, caller.user.id).await.map_err(internal)?;
    let found = if let Ok(id) = key.parse::<Uuid>() {
        match mine.iter().find(|p| p.id == id) {
            Some(p) => Some((p.id, p.name.clone(), p.role.clone())),
            // Not in the person's list, but perhaps public: readable, never writable.
            None => match persist::effective_role(&state.pool, caller.user.id, id).await.map_err(internal)? {
                Some(role) => persist::get_project(&state.pool, id).await.map_err(internal)?.map(|p| (p.id, p.name, role)),
                None => None,
            },
        }
    } else {
        let lower = key.to_lowercase();
        let exact: Vec<_> = mine.iter().filter(|p| p.name.to_lowercase() == lower).collect();
        match exact.len() {
            1 => Some((exact[0].id, exact[0].name.clone(), exact[0].role.clone())),
            0 => None,
            _ => {
                return Err(format!(
                    "{} projects are named \"{key}\". Use the id of the one you mean: {}.",
                    exact.len(),
                    exact.iter().map(|p| format!("{} (owner {})", p.id, p.owner_login)).collect::<Vec<_>>().join(", ")
                ))
            }
        }
    };
    let Some((id, name, role)) = found else {
        let names: Vec<_> = mine.iter().take(30).map(|p| p.name.as_str()).collect();
        return Err(format!(
            "There is no project \"{key}\" this person can open. Their projects: {}.",
            if names.is_empty() { "(none yet; create_project starts one)".to_string() } else { names.join(", ") }
        ));
    };
    let docs = persist::project_documents(&state.pool, id).await.map_err(internal)?;
    Ok(ProjectCtx { id, name, role, docs })
}

async fn list_projects(state: &AppState, caller: &Caller, site: &str, args: &Value) -> Result<Value, String> {
    let q = args["query"].as_str().unwrap_or("").to_lowercase();
    let mut rows = persist::list_projects_for_user(&state.pool, caller.user.id).await.map_err(internal)?;
    rows.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    let rows: Vec<_> = rows
        .iter()
        .filter(|p| q.is_empty() || p.name.to_lowercase().contains(&q) || p.description.to_lowercase().contains(&q))
        .collect();
    let cap = 100;
    Ok(json!({
        "account": caller.user.login,
        "count": rows.len(),
        "projects": rows.iter().take(cap).map(|p| json!({
            "id": p.id, "name": p.name, "role": p.role, "owner": p.owner_login,
            "description": if p.description.is_empty() { None } else { Some(&p.description) },
            "documents": p.doc_count, "members": p.member_count, "starred": if p.starred { Some(true) } else { None },
            "updated": p.updated_at.to_rfc3339(), "url": format!("{site}/p/{}/edit", p.id),
        })).collect::<Vec<_>>(),
        "truncated": if rows.len() > cap { Some(format!("showing {cap} of {}; narrow with query", rows.len())) } else { None },
    }))
}

/// `cad`: the caller has Mechanical CAD on (the note then speaks of the cad_ tools too).
async fn get_project(state: &AppState, site: &str, p: &ProjectCtx, cad: bool) -> Result<Value, String> {
    let members = persist::list_members(&state.pool, p.id).await.map_err(internal)?;
    let kind = |t: &str| crate::dockind::of(t).name;
    let empty = crate::mcp_folders::empty_folders(state, &p.docs).await;
    let mut out = json!({
        "id": p.id, "name": p.name, "your_role": p.role, "url": format!("{site}/p/{}/edit", p.id),
        "documents": p.docs.iter().map(|d| json!({ "path": d.path, "type": kind(&d.doc_type) })).collect::<Vec<_>>(),
        "members": members.iter().map(|m| json!({ "login": m.login, "role": m.role })).collect::<Vec<_>>(),
        "scripts": script_list(state, p).await,
        "note": if cad {
            "Schematic sheets and the board are what the document parameter of the electronics tools takes; a part studio or an assembly is what the cad_ tools take."
        } else {
            "Schematic sheets and the board are what the document parameter of the other tools takes."
        },
    });
    if !empty.is_empty() {
        out["empty_folders"] = json!(empty);
    }
    Ok(out)
}

async fn list_changes(state: &AppState, caller: &Caller, p: &ProjectCtx, args: &Value) -> Result<Value, String> {
    let only = match args["document"].as_str().filter(|d| !d.trim().is_empty()) {
        Some(name) => Some(find_doc(p, name)?.id),
        None => None,
    };
    let rows = sqlx::query(
        "SELECT id, doc_id, title, edits, client, undo IS NOT NULL AS can_undo, undone_at, created_at
         FROM mcp_changes WHERE project_id = $1 AND user_id = $2 AND ($3::uuid IS NULL OR doc_id = $3)
         ORDER BY id DESC LIMIT 50",
    )
    .bind(p.id)
    .bind(caller.user.id)
    .bind(only)
    .fetch_all(&state.pool)
    .await
    .map_err(internal)?;
    let changes: Vec<Value> = rows
        .iter()
        .map(|r| {
            let doc_id: Uuid = r.get("doc_id");
            let edits: Value = r.get("edits");
            let edits = edits.as_array().cloned().unwrap_or_default();
            json!({
                "change_id": r.get::<i64, _>("id"),
                "title": r.get::<String, _>("title"),
                "document": p.docs.iter().find(|d| d.id == doc_id).map(|d| d.path.clone()),
                "edits": edits.iter().take(12).collect::<Vec<_>>(),
                "more_edits": if edits.len() > 12 { Some(edits.len() - 12) } else { None },
                "made_with": Some(r.get::<String, _>("client")).filter(|c| !c.is_empty()).unwrap_or_else(|| "AI assistant".into()),
                "at": r.get::<chrono::DateTime<chrono::Utc>, _>("created_at").to_rfc3339(),
                "undone": r.get::<Option<chrono::DateTime<chrono::Utc>>, _>("undone_at").map(|t| t.to_rfc3339()),
                "can_undo": r.get::<Option<chrono::DateTime<chrono::Utc>>, _>("undone_at").is_none() && r.get::<bool, _>("can_undo"),
                "can_redo": r.get::<Option<chrono::DateTime<chrono::Utc>>, _>("undone_at").is_some() && r.get::<bool, _>("can_undo"),
            })
        })
        .collect();
    Ok(json!({ "project": p.name, "count": changes.len(), "changes": changes }))
}

fn find_doc<'a>(p: &'a ProjectCtx, name: &str) -> Result<&'a persist::Document, String> {
    let q = name.trim().to_lowercase();
    let base = |path: &str| path.rsplit('/').next().unwrap_or(path).to_lowercase();
    p.docs
        .iter()
        .find(|d| d.path.to_lowercase() == q)
        .or_else(|| p.docs.iter().find(|d| base(&d.path) == q))
        .or_else(|| if matches!(q.as_str(), "board" | "pcb") { p.docs.iter().find(|d| d.doc_type == "kicad_pcb") } else { None })
        // "<PCB folder>/board": the board of that PCB, in a project that has several
        .or_else(|| {
            let folder = q.strip_suffix("/board").or_else(|| q.strip_suffix("/pcb"))?;
            p.docs.iter().find(|d| d.doc_type == "kicad_pcb" && d.path.to_lowercase().starts_with(&format!("{folder}/")))
        })
        .ok_or_else(|| format!("There is no document \"{name}\" in {}.", p.name))
}

// ------------------------------------------------------------------ calling a tool

fn guide(topic: &str) -> Result<String, String> {
    let heading = match topic {
        "" | "all" => return Ok(GUIDE.to_string()),
        // The short way to a finished board: one harness call that holds the rules, so this topic comes alone.
        "quick" => {
            let start = GUIDE.find("## A board in one call").unwrap_or(0);
            let rest = &GUIDE[start..];
            let end = rest[2..].find("\n## ").map(|i| i + 2).unwrap_or(rest.len());
            return Ok(format!("{}\n", rest[..end].trim_end()));
        }
        "schematic" => "## Drawing schematics",
        "board" => "## Designing a board from a prompt",
        "routing" => "## Routing a board",
        "layout" => "## Laying out a board by the physics",
        "review" => "## Reviewing a design",
        "python" => "## Scripting with Python",
        "shortcuts" => "## Keyboard shortcuts and keymaps",
        other => return Err(format!("There is no topic \"{other}\". Topics: all, quick, python, schematic, board, routing, layout, review, shortcuts.")),
    };
    // Every topic comes with the opening section: how changes work here applies to all of them.
    let section = |h: &str| -> &str {
        let start = GUIDE.find(h).unwrap_or(0);
        let rest = &GUIDE[start..];
        let end = rest[2..].find("\n## ").map(|i| i + 2).unwrap_or(rest.len());
        rest[..end].trim_end()
    };
    // A board is laid out by the physics: the board and routing topics bring that section with them.
    if topic == "board" || topic == "routing" {
        return Ok(format!("{}\n\n{}\n\n{}\n", section("## Working on a design"), section(heading), section("## Laying out a board by the physics")));
    }
    Ok(format!("{}\n\n{}\n", section("## Working on a design"), section(heading)))
}

fn text_content(result: &Value) -> Value {
    text_up_to(result, MAX_RESULT_CHARS)
}

fn text_up_to(result: &Value, most: usize) -> Value {
    let mut text = match result {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    if text.len() > most {
        let mut cut = most;
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
        text.push_str("… (cut: too long; ask for less with a filter)");
    }
    json!({ "type": "text", "text": text })
}

/// A token for the headless editor to act as the person against this server: short lived, it
/// never leaves the machine.
fn internal_token(state: &AppState, caller: &Caller) -> String {
    let now = chrono::Utc::now().timestamp();
    let claims = crate::auth::Claims { sub: caller.user.id, login: caller.user.login.clone(), iat: now, exp: now + 2 * 3600 };
    jsonwebtoken::encode(&jsonwebtoken::Header::default(), &claims, &jsonwebtoken::EncodingKey::from_secret(state.cfg.jwt_secret.as_bytes()))
        .expect("jwt encode")
}

fn own_address() -> String {
    let port: u16 = std::env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(8080);
    format!("http://127.0.0.1:{port}")
}

/// Run a tool as this person for the server itself (onshape.rs: a board's sync) and give its result as the tool wrote it.
pub(crate) async fn run_for(state: &AppState, user: &persist::User, name: &str, args: Value) -> Result<Value, String> {
    let tool = catalog().iter().find(|t| t.def["name"] == name).ok_or_else(|| format!("This server has no tool {name}."))?;
    let caller = Caller { user: user.clone(), can_write: true, client: "Junction".into() };
    let content = call_tool(state, &caller, state.cfg.site_url.trim_end_matches('/'), tool, name, args).await?;
    let text = content.as_array().into_iter().flatten().find(|c| c["type"] == "text").and_then(|c| c["text"].as_str()).unwrap_or("null");
    Ok(serde_json::from_str(text).unwrap_or_else(|_| json!({ "text": text })))
}

/// Run a tool and return its MCP content, or the message of a failure the model can act on.
/// The kind of server compute a tool call is billed as, if any.
fn metered_kind(name: &str, args: &Value) -> Option<&'static str> {
    match name {
        "run_python" => Some("run_python"),
        "simulate_em" => Some("em"),
        "simulate" => Some("spice"),
        "apply_changes" if args.to_string().contains("\"autoroute\"") => Some("autoroute"),
        _ => None,
    }
}

/// What a call that got no answer from its process says. A mechanical tool runs out of time in one feature that is too
/// heavy to build (nothing can interrupt the modelling kernel within a feature), so it says what became of the edit
/// and how to get out of a part studio that holds such a feature.
fn stopped(name: &str, e: &HostError) -> String {
    match e {
        HostError::TimedOut if name.starts_with("cad_") => "The call ran out of time and was stopped: a feature of the model takes longer to build than one call may run. An edit is saved only after it was built, so one that ended like this changed nothing (an edit that only deletes or suppresses features is saved first, and is in the document). Make the edit lighter, for example a pattern with fewer copies. If every call on this part studio ends like this, a feature in it is too heavy: delete or suppress it with cad_edit_features.".into(),
        e => e.to_string(),
    }
}

/// How long a call may be expected to compute (mcp_host.rs: long work keeps off the lanes quick calls need).
fn work_of(name: &str, args: &Value) -> Work {
    const LONG_EDITS: &[&str] = &["autoroute", "auto_place", "route", "sketch_route", "route_bus", "route_multiple", "active_route", "sketch_place", "tune", "tune_flight", "retrace"];
    let long = match name {
        "run_python" | "simulate_em" | "simulate" | "simulate_power" | "layout_candidates" => true,
        "apply_changes" => args["edits"].as_array().is_some_and(|l| l.iter().any(|e| e["op"].as_str().is_some_and(|op| LONG_EDITS.contains(&op)))),
        _ => false,
    };
    if long { Work::Long } else { Work::Quick }
}

/// A PCB of a project: a KiCad project in a folder of its own, with the documents that belong to it
/// (web/platform/doctabs/pcbs.ts `pcbsOf`, where the rules are written out).
struct Pcb<'a> {
    folder: String,
    name: String,
    docs: Vec<&'a persist::Document>,
}

fn pcbs_of(p: &ProjectCtx) -> Vec<Pcb<'_>> {
    let sheet_or_board = |d: &persist::Document| matches!(d.doc_type.as_str(), "kicad_sch" | "kicad_pcb");
    let folder_of = |path: &str| path.rsplit_once('/').map(|(folder, _)| folder.to_string()).unwrap_or_default();
    let within = |path: &str, folder: &str| folder.is_empty() || path.strip_prefix(folder).is_some_and(|rest| rest.starts_with('/'));
    let owner = |path: &str, folders: &[String]| folders.iter().filter(|f| within(path, f)).max_by_key(|f| f.len()).cloned();
    let mut folders: Vec<String> = Vec::new();
    for d in p.docs.iter().filter(|d| d.doc_type == "kicad_pro") {
        let folder = folder_of(&d.path);
        if !folders.contains(&folder) {
            folders.push(folder);
        }
    }
    // a sheet or a board outside every such folder rides with the only PCB there is; otherwise they are one more, at the root
    let adopt = folders.len() == 1;
    if !adopt && p.docs.iter().any(|d| sheet_or_board(d) && owner(&d.path, &folders).is_none()) {
        folders.push(String::new());
    }
    let mut out = Vec::new();
    for folder in &folders {
        let docs: Vec<_> = p.docs.iter().filter(|d| match owner(&d.path, &folders) {
            Some(own) => own == *folder,
            None => adopt && sheet_or_board(d),
        }).collect();
        if !docs.iter().any(|d| sheet_or_board(d) || d.doc_type == "kicad_pro") {
            continue;
        }
        let name = match folder.rsplit('/').next().filter(|n| !n.is_empty()) {
            Some(name) => name.to_string(),
            None => docs.iter().filter(|d| d.doc_type == "kicad_pro").map(|d| d.path.trim_end_matches(".kicad_pro")).min().unwrap_or(&p.name).to_string(),
        };
        out.push(Pcb { folder: folder.clone(), name, docs });
    }
    out
}

/// The PCB a call works on and the document's name inside it, as the tools read them (web/domains/pcb/mcp/host.ts
/// `scopeToPcb`).  None: it names none of several, and gets the one that was used last.
fn pcb_named<'a, 'p>(p: &ProjectCtx, pcbs: &'a [Pcb<'p>], pcb: &str, document: &str) -> Option<(&'a Pcb<'p>, String)> {
    let plain = |s: &str| s.trim().replace('\\', "/").to_lowercase();
    let (asked, said) = (plain(pcb).trim_end_matches('/').to_string(), plain(document));
    // Keep document aliases intact even if a PCB has the same name (scopeToPcb).
    let alias = matches!(said.as_str(), "board" | "pcb" | "the board" | "schematic" | "sch" | "root" | "the schematic");
    let begins = |name: &str| !alias && !name.is_empty() && said.strip_prefix(name).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
    let fits = |x: &Pcb| [&x.folder, &x.name].into_iter().map(|n| n.to_lowercase()).find(|n| begins(n)).map(|n| n.len());
    let whole = p.docs.iter().find(|d| d.id.to_string() == said || d.path.to_lowercase() == said).filter(|_| !said.is_empty());
    let chosen = if !asked.is_empty() {
        let mut hits = pcbs.iter().filter(|x| x.name.to_lowercase() == asked || x.folder.to_lowercase() == asked);
        hits.next().filter(|_| hits.next().is_none())
    } else {
        whole.and_then(|w| pcbs.iter().find(|x| x.docs.iter().any(|d| d.id == w.id)))
            .or_else(|| pcbs.iter().filter(|x| fits(x).is_some()).max_by_key(|x| fits(x)))
            .or_else(|| pcbs.first().filter(|_| pcbs.len() == 1))
    }?;
    let inside = match (whole, fits(chosen)) {
        (Some(d), _) => d.path.to_lowercase(),
        (None, Some(n)) => said[n..].trim_start_matches('/').to_string(),
        (None, None) => said,
    };
    Some((chosen, inside))
}

/// How much of the PCB it names a call reaches.
#[derive(Clone, Copy, PartialEq)]
enum Reach {
    /// The document it names.
    Document,
    /// The board, whatever document it names, and with it the rules in the project file.
    Board,
    Pcb,
}

/// The key of a design document, however the call names it ("board", "Motor/board" and "Motor/Motor.kicad_pcb" are
/// one document).  When it cannot be told which one is meant it is everything it may be: the PCB, or every PCB.
fn design_key(p: &ProjectCtx, args: &Value, reach: Reach) -> String {
    let pcbs = pcbs_of(p);
    let Some((pcb, said)) = pcb_named(p, &pcbs, args["pcb"].as_str().unwrap_or(""), args["document"].as_str().unwrap_or("")) else {
        return format!("{}/design/*", p.id);
    };
    // the order web/domains/pcb/mcp/host.ts `findDocument` looks in
    let path = |d: &persist::Document| d.path.to_lowercase();
    let file = |d: &persist::Document| path(d).rsplit('/').next().unwrap_or("").to_string();
    let stem = |s: &str| s.trim_end_matches(".kicad_sch").trim_end_matches(".kicad_pcb").to_string();
    let docs: Vec<&persist::Document> = pcb.docs.iter().copied().filter(|d| matches!(d.doc_type.as_str(), "kicad_sch" | "kicad_pcb")).collect();
    let in_folder = if pcb.folder.is_empty() { said.clone() } else { format!("{}/{said}", pcb.folder.to_lowercase()) };
    let find = |f: &dyn Fn(&persist::Document) -> bool| docs.iter().copied().find(|d| f(d));
    let named = || find(&|d| path(d) == said || path(d) == in_folder || d.id.to_string() == said)
        .or_else(|| find(&|d| file(d) == said))
        .or_else(|| match said.as_str() {
            "board" | "pcb" | "the board" => find(&|d| d.doc_type == "kicad_pcb"),
            "schematic" | "sch" | "root" | "the schematic" => {
                let root = pcb.docs.iter().find(|d| d.doc_type == "kicad_pro").map(|d| path(d).replace(".kicad_pro", ".kicad_sch"));
                find(&|d| Some(path(d)) == root)
            }
            _ => find(&|d| stem(&file(d)) == stem(&said)).filter(|_| docs.iter().filter(|d| stem(&file(d)) == stem(&said)).count() == 1),
        });
    let doc = match reach {
        Reach::Document => named(),
        Reach::Board => named().filter(|d| d.doc_type == "kicad_pcb").or_else(|| find(&|d| d.doc_type == "kicad_pcb")),
        Reach::Pcb => None,
    };
    match doc {
        Some(d) => format!("{}/design/{}/{}", p.id, pcb.folder.to_lowercase(), path(d)),
        None => format!("{}/design/{}/*", p.id, pcb.folder.to_lowercase()),
    }
}

/// The key of a part studio or an assembly (web/domains/mechanical/mcp/host.ts `findDocument`).
fn cad_key(p: &ProjectCtx, said: &str, kinds: &[&str]) -> String {
    let said = said.trim().to_lowercase();
    let docs: Vec<(&persist::Document, String)> = p.docs.iter().filter(|d| kinds.contains(&d.doc_type.as_str())).map(|d| (d, d.path.to_lowercase())).collect();
    let file = |path: &str| path.rsplit('/').next().unwrap_or("").to_string();
    let stem = |s: &str| s.trim_end_matches(".jpart").trim_end_matches(".jasm").to_string();
    let hit = docs.iter().find(|(d, path)| *path == said || d.id.to_string() == said)
        .or_else(|| docs.iter().find(|(_, path)| file(path) == said))
        .or_else(|| docs.iter().find(|(_, path)| stem(&file(path)) == stem(&said)))
        .or_else(|| docs.first().filter(|_| said.is_empty() && docs.len() == 1));
    format!("{}/cad/{}", p.id, hit.map(|(_, path)| path.as_str()).unwrap_or(&said))
}

/// What the pool has to know of a call (mcp_host.rs `Call`): how long it may take, what it changes or copies, and
/// what it finds in the process that had the last one like it.
fn call_of(tool: &Tool, name: &str, args: &Value, project: Option<&ProjectCtx>, undone: Option<Uuid>) -> Call {
    const PART: &[&str] = &["part_studio"];
    const ASSEMBLY: &[&str] = &["assembly"];
    const MODEL: &[&str] = &["part_studio", "assembly"];
    // what these actions and modes of a tool do is look
    const LOOKS: &[&str] = &[
        "list", "get", "show", "read", "find", "search", "info", "status", "report", "check", "nets", "bom", "wires", "render", "view_geometry", "templates", "revisions", "where_used",
        "library", "public", "community", "webhooks", "part", "test", "list_secrets", "coverage", "run", "try", "parse",
    ];
    let mut call = Call { work: work_of(name, args), ..Call::quick() };
    let Some(p) = project else { return call };
    let said = args["document"].as_str().unwrap_or("");
    let has = |k: &str| tool.def["inputSchema"]["properties"][k].is_object();
    // a tool that takes an action looks when none is given (create_pcb creates, and the mode of a move is how it lines up)
    let action = args["action"].as_str().or_else(|| args["mode"].as_str()).unwrap_or(if !matches!(name, "create_pcb" | "cad_move_board_part") && (has("action") || has("mode")) { "list" } else { "" });
    let everything = || format!("{}/*", p.id);
    let own = || format!("{}/{name}", p.id);
    if name == "highlight" {
        call.home = Some(own());   // `clear` takes off what that process marked
    }
    if name.starts_with("cad_") && has("document") {
        call.home = Some(cad_key(p, said, match name { "cad_edit_features" => PART, "cad_edit_assembly" => ASSEMBLY, _ => MODEL }));
    }
    // told no place it only says where the part is
    let moves = ["to", "x", "y", "angle", "side"].iter().any(|k| !args[*k].is_null());
    call.after = match (name, action) {
        ("export_fab" | "kicad_export", _) | ("bom_export", "export" | "push") => Some(design_key(p, args, Reach::Pcb)),
        ("create_checkpoint", _) | ("releases" | "branches", "create") | ("git_sync", "push") => Some(everything()),
        ("cad_export", _) => call.home.clone(),
        // lined up with the model as the edits before it left it
        ("cad_move_board_part", _) if moves => call.home.clone(),
        ("drawings" | "systems" | "harnesses", "export") => Some(own()),
        _ => None,
    };
    // A script that is only tried still writes the rules of the board and puts them back; nothing else that is only
    // tried or proposed changes anything.  A comment has no order to keep with what is drawn.
    let tried = args["propose"] == true || (args["dry_run"] == true && name != "run_python");
    if tried || LOOKS.contains(&action) || matches!(name, "add_comment" | "resolve_comment" | "propose_fixes") {
        return call;
    }
    let does = |op: &str| args["edits"].as_array().is_some_and(|l| l.iter().any(|e| e["op"] == op));
    call.writes = match name {
        // a sheet's title and paper stand apart from what is drawn on it: naming a sheet does not wait for a script
        "apply_changes" if args["edits"].as_array().is_some_and(|l| !l.is_empty() && l.iter().all(|e| e["op"] == "set_page")) => Some(design_key(p, args, Reach::Document).replacen("/design/", "/page/", 1)),
        // the board is brought up to date with every sheet: with what was drawn on them before this call
        "apply_changes" => Some(design_key(p, args, if does("update_from_schematic") { Reach::Pcb } else { Reach::Document })),
        "run_python" => Some(design_key(p, args, Reach::Pcb)),
        "set_constraints" | "layout_reuse" | "layout_candidates" | "hdi" | "mcad_exchange" => Some(design_key(p, args, Reach::Board)),
        "run_checks" if ["exclude", "unexclude"].iter().any(|k| args[*k].as_array().is_some_and(|l| !l.is_empty())) => Some(design_key(p, args, Reach::Board)),
        "cad_edit_features" | "cad_edit_assembly" => call.home.clone(),
        // an edit of the board that stands in the model: `board` is its path, or what it is called there
        "cad_move_board_part" => Some(design_key(p, &json!({ "document": args["board"].as_str().unwrap_or("board") }), Reach::Board)).filter(|_| moves),
        "cad_script_write" if args["add_to"].is_string() => Some(cad_key(p, args["add_to"].as_str().unwrap_or(""), PART)),
        // a name that is taken is refused: two of these at once must not both find it free
        "cad_create_part_studio" | "cad_create_assembly" | "cad_import" | "cad_trash" | "import_gerbers" => Some(format!("{}/documents", p.id)),
        "enclosure_from_board" if args["part_studio"] == true => Some(format!("{}/documents", p.id)),
        // what goes away or is replaced as a whole is not taken from under a call that works on it
        "cad_remove_documents" => Some(format!("{}/cad/*", p.id)),
        "create_pcb" if action == "remove" => Some(format!("{}/design/*", p.id)),
        "create_pcb" => Some(format!("{}/documents", p.id)),
        "branches" | "git_sync" if matches!(action, "merge" | "pull") => Some(everything()),
        "undo_changes" | "redo_changes" => p.docs.iter().find(|d| Some(d.id) == undone).map(|d| match d.doc_type.as_str() {
            "part_studio" | "assembly" => format!("{}/cad/{}", p.id, d.path.to_lowercase()),
            "drawing" | "model_drawing" => format!("{}/drawings", p.id),
            "system" => format!("{}/systems", p.id),
            "harness" => format!("{}/harnesses", p.id),
            _ => design_key(p, &json!({ "document": d.path }), Reach::Document),
        }),
        // whatever else changes something: two calls of one tool keep their order
        _ if tool.write => Some(own()),
        _ => None,
    };
    call
}

/// Names an edit is often given by mistake, and the op that does it.
const MEANT: &[(&str, &str)] = &[
    ("title", "set_page"), ("paper", "set_page"), ("title_block", "set_page"), ("sheet_title", "set_page"), ("page_size", "set_page"), ("revision", "set_page"), ("rename_sheet", "set_page"),
    ("value", "set_field"), ("reference", "set_field"), ("footprint", "set_field"), ("property", "set_field"),
    ("delete", "remove"), ("delete_item", "remove"), ("rotate", "move"), ("flip", "move"), ("position", "move"),
    ("symbol", "add_symbol"), ("component", "add_symbol"), ("part", "add_symbol"), ("place", "add_symbol"), ("wire", "add_wire"), ("connect", "add_wire"),
    ("label", "add_label"), ("net_label", "add_label"), ("global_label", "add_label"), ("no_connect", "add_no_connect"), ("junction", "add_junction"), ("text", "add_text"),
    ("track", "add_track"), ("via", "add_via"), ("zone", "add_item"), ("pour", "add_item"), ("subsheet", "add_sheet"), ("sub_sheet", "add_sheet"),
    ("auto_route", "autoroute"), ("autoplace", "auto_place"), ("sync", "update_from_schematic"), ("update_pcb", "update_from_schematic"), ("rules", "set_rules"),
    ("type", "add"), ("feature", "add"), ("sketch", "add"), ("extrude", "add"), ("delete_feature", "delete"), ("variable", "set_variable"), ("material", "set_part"), ("name", "set_part"), ("color", "set_part"),
];

/// The op of this list an edit named `said` was meant to be, if it can be told.
fn meant_op<'a>(said: &str, ops: &[&'a str]) -> Option<&'a str> {
    let said = said.trim().to_lowercase().replace(['-', ' '], "_");
    let known = |op: &str| ops.iter().copied().find(|o| *o == op);
    // "set_title", "add_title", "change_title" and "title" are one thing to say
    let bare = ["set_", "add_", "change_", "create_", "update_", "edit_"].iter().find_map(|p| said.strip_prefix(p)).unwrap_or(&said);
    known(&said)
        .or_else(|| known(bare))
        .or_else(|| [said.as_str(), bare].iter().find_map(|s| MEANT.iter().find(|(a, op)| a == s && known(op).is_some()).and_then(|(_, op)| known(op))))
        .or_else(|| ops.iter().copied().find(|o| ["set_", "add_"].iter().any(|p| o.strip_prefix(p) == Some(bare))))
        .or_else(|| ops.iter().copied().map(|o| (o, strsim(&said, o))).filter(|(o, d)| *d <= 1 + o.len() / 5).min_by_key(|(_, d)| *d).map(|(o, _)| o))
}

/// How many letters apart two words are.
fn strsim(a: &str, b: &str) -> usize {
    let b: Vec<char> = b.chars().collect();
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for (i, x) in a.chars().enumerate() {
        let mut diagonal = std::mem::replace(&mut row[0], i + 1);
        for (j, y) in b.iter().enumerate() {
            let next = (diagonal + usize::from(x != *y)).min(row[j] + 1).min(row[j + 1] + 1);
            diagonal = std::mem::replace(&mut row[j + 1], next);
        }
    }
    row[b.len()]
}

/// What is wrong with a call whose edits name no `op`, or one the tool does not have.  Told at once, before a
/// document is opened or another call waited for: the client learns what to send instead of running into its own
/// time limit.
fn misnamed_edits(tool: &Tool, args: &Value) -> Option<String> {
    let ops: Vec<&str> = tool.def["inputSchema"]["properties"]["edits"]["items"]["properties"]["op"]["enum"].as_array()?.iter().filter_map(Value::as_str).collect();
    let text = tool.def["description"].as_str().unwrap_or("");
    // the line of the description that says what an op takes: "- set_page (schematic): {paper?, title?, ...}"
    let usage = |op: &str| -> String {
        let line = text.lines().find(|l| l.strip_prefix("- ").is_some_and(|l| l.split([':', '(']).next().unwrap_or("").split(',').any(|w| w.trim() == op)));
        match line.and_then(|l| l.find('{').and_then(|a| l[a..].find('}').map(|b| &l[a..a + b + 1]))) {
            Some(takes) => format!(" {op} takes {takes}."),
            None => String::new(),
        }
    };
    let mut wrong = Vec::new();
    for (i, e) in args["edits"].as_array()?.iter().enumerate() {
        let n = i + 1;
        let Some(fields) = e.as_object() else {
            wrong.push(format!("edit {n} is not an object"));
            continue;
        };
        let said = fields.get("op").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
        if said.is_some_and(|op| ops.contains(&op)) {
            continue;
        }
        let (what, meant) = match said {
            Some(op) => (format!("edit {n}: there is no op \"{op}\""), meant_op(op, &ops)),
            // { "set_title": "Main" }: the name of the edit was given as a field
            None => (format!("edit {n} has no op"), fields.keys().find_map(|k| meant_op(k, &ops))),
        };
        wrong.push(match meant {
            Some(op) => format!("{what}. Did you mean {{ \"op\": \"{op}\", ... }}?{}", usage(op)),
            None => what,
        });
    }
    if wrong.is_empty() {
        return None;
    }
    let more = wrong.len().saturating_sub(6);
    wrong.truncate(6);
    Some(format!("Nothing was changed. Every edit is an object that names what it does in `op`.\n- {}{}\nThe ops are: {}.", wrong.join("\n- "), if more > 0 { format!("\n- and {more} more") } else { String::new() }, ops.join(", ")))
}

/// Translate the destination-first editor form into the same copy request.
/// Never target an existing sheet or silently discard other edits.
fn sheet_copy_edit(args: &Value) -> Result<Option<Value>, String> {
    let Some(edits) = args["edits"].as_array() else { return Ok(None) };
    let Some(edit) = edits.iter().find(|e| e["op"] == "copy_sheet_from_project") else { return Ok(None) };
    if edits.len() != 1 || ["live", "propose"].iter().any(|k| args.get(k).is_some_and(|v| v != false)) {
        return Err("Use copy_sheet_from_project alone, without live or propose. Preview with dry_run first.".into());
    }
    if edit.as_object().is_some_and(|obj| obj.keys().any(|k| !matches!(k.as_str(), "op" | "source_project" | "source_sheet"))) {
        return Err("copy_sheet_from_project takes only source_project and source_sheet. Set document to the new destination file.".into());
    }
    let path = args["document"].as_str().map(str::trim).filter(|p| {
        crate::http::safe_zip_name(p).as_deref() == Some(*p) && p.to_ascii_lowercase().ends_with(".kicad_sch")
    }).ok_or("Set document to the new .kicad_sch path in the destination project, including its folder.")?;
    Ok(Some(json!({
        "project": edit["source_project"], "sheet": edit["source_sheet"], "to_project": args["project"],
        "folder": crate::mcp_folders::dir_of(path), "filename": crate::mcp_folders::base_of(path),
        "history": false, "dry_run": args.get("dry_run").cloned().unwrap_or(json!(false)),
    })))
}

async fn call_tool(state: &AppState, caller: &Caller, site: &str, tool: &Tool, name: &str, mut args: Value) -> Result<Value, String> {
    // listing the folders asks no more of the connection and the person than reading the project does
    let writes = tool.write && !(name == "folders" && args["action"] == "list");
    if writes && !caller.can_write {
        return Err("This connection was allowed to read only. To let it make changes, disconnect it under Connected apps and connect again with \"Let it make changes\" ticked.".into());
    }
    if let Some(wrong) = misnamed_edits(tool, &args) {
        return Err(wrong);
    }
    let copy = if name == "apply_changes" { sheet_copy_edit(&args)? } else { None };
    let name = if let Some(copy) = copy {
        args = copy;
        "copy_to_project"
    } else {
        name
    };
    let project = if tool.project { Some(resolve_project(state, caller, &args["project"]).await?) } else { None };

    // The person's role on the project decides, whatever the connection was allowed: a
    // commenter's assistant may comment, a viewer's may only read.  The endpoints the tools
    // go through refuse as well (http.rs, ws.rs); this is the answer a model can act on.
    // A copy into another project changes nothing here: transfer.rs asks who may make one.
    let changes = writes && !(name == "copy_to_project" && args["move"] != true);
    if let (true, Some(p)) = (changes, &project) {
        let commenting = matches!(name, "add_comment" | "resolve_comment");
        let allowed = match p.role.as_str() {
            "editor" => true,
            "commenter" => commenting,
            _ => false,
        };
        if !allowed {
            return Err(match (p.role.as_str(), commenting) {
                ("commenter", _) => format!(
                    "This person can comment on \"{}\" but not change it. add_comment and resolve_comment work; to make changes they need the owner to give them the editor role.",
                    p.name
                ),
                (_, true) => format!(
                    "This person can only view \"{}\", not comment on it. They need the owner to give them the commenter or editor role.",
                    p.name
                ),
                _ => format!(
                    "This person can only view \"{}\". To change it they need the owner to give them the editor role.",
                    p.name
                ),
            });
        }
    }

    match name {
        "list_projects" => return Ok(json!([text_content(&list_projects(state, caller, site, &args).await?)])),
        "get_project" => {
            let cad = cad_on(state, caller).await;
            return Ok(json!([text_content(&get_project(state, site, project.as_ref().expect("project"), cad).await?)]));
        }
        "list_changes" => return Ok(json!([text_content(&list_changes(state, caller, project.as_ref().expect("project"), &args).await?)])),
        "folders" => {
            let p = project.as_ref().expect("project");
            return Ok(json!([text_content(&crate::mcp_folders::run(state, &caller.user, p.id, &p.name, &p.docs, &args).await?)]));
        }
        "copy_to_project" => {
            let p = project.as_ref().expect("project");
            if args["to_project"].as_str().is_none_or(|k| k.trim().is_empty()) {
                return Err("to_project is required: the id or exact name of the project it goes into, from list_projects (create_project makes a new one).".into());
            }
            let to = resolve_project(state, caller, &args["to_project"]).await?;
            let mut done = crate::transfer::run(state, &caller.user, p.id, to.id, &args).await?;
            done["to"]["url"] = json!(format!("{site}/p/{}/edit", to.id));
            return Ok(json!([text_content(&done)]));
        }
        "get_design_guide" => return Ok(json!([{ "type": "text", "text": guide(args["topic"].as_str().unwrap_or(""))? }])),
        "view_datasheet" => {
            let url = args["url"].as_str().unwrap_or("").trim().to_string();
            if url.is_empty() || url.len() > 2000 { return Err("Give the https address of the PDF as url.".into()); }
            let pages: Option<Vec<usize>> = args["pages"].as_array().map(|l| l.iter().filter_map(Value::as_u64).map(|n| n as usize).collect());
            let px = args["width_px"].as_u64().unwrap_or(1300).clamp(600, 2000) as u32;
            let (pics, total, note) = crate::datasheet::page_images(state, &url, pages, args["query"].as_str(), px).await?;
            let mut content: Vec<Value> = pics.iter().map(|(_, png)| json!({ "type": "image", "data": base64::engine::general_purpose::STANDARD.encode(png), "mimeType": "image/png" })).collect();
            content.push(text_content(&json!({ "url": url, "pages_shown": pics.iter().map(|(n, _)| *n).collect::<Vec<_>>(), "page_count": total, "note": note })));
            return Ok(Value::Array(content));
        }
        _ => {}
    }
    debug_assert!(tool.host);

    // undo_changes and redo_changes: the record of what to take back (or, once undone, what to put
    // back) is kept here; the editor does it, and hands over the record for the opposite direction.
    let mut undoing: Option<(i64, bool, Uuid)> = None;
    if name == "undo_changes" || name == "redo_changes" {
        let redo = name == "redo_changes";
        let p = project.as_ref().expect("project");
        let row = sqlx::query(
            "SELECT id, doc_id, title, undo, undone_at FROM mcp_changes
             WHERE project_id = $1 AND user_id = $2 AND ($3::bigint IS NULL OR id = $3)
               AND ($3::bigint IS NOT NULL OR (undone_at IS NOT NULL) = $4)
             ORDER BY CASE WHEN $4 THEN undone_at END DESC NULLS LAST, id DESC LIMIT 1",
        )
        .bind(p.id)
        .bind(caller.user.id)
        .bind(args["change_id"].as_i64())
        .bind(redo)
        .fetch_optional(&state.pool)
        .await
        .map_err(internal)?;
        let Some(row) = row else {
            return Err(match args["change_id"].as_i64() {
                Some(id) => format!("There is no change {id} of yours in {}. list_changes shows them.", p.name),
                None if redo => format!("There is no undone change of yours in {} to redo.", p.name),
                None => format!("There is no change of yours in {} left to undo.", p.name),
            });
        };
        let id: i64 = row.get("id");
        let title: String = row.get("title");
        let undone = row.get::<Option<chrono::DateTime<chrono::Utc>>, _>("undone_at").is_some();
        if undone != redo {
            return Err(if redo { format!("\"{title}\" (change {id}) has not been undone, so there is nothing to redo.") }
                       else { format!("\"{title}\" (change {id}) has already been undone. redo_changes puts it back.") });
        }
        let Some(undo) = row.get::<Option<Value>, _>("undo") else {
            return Err(format!("\"{title}\" (change {id}) is too large or too old to {} as a whole. Make a new change instead.", if redo { "redo" } else { "undo" }));
        };
        args["__record"] = json!({ "docId": row.get::<Uuid, _>("doc_id"), "title": title, "undo": undo });
        undoing = Some((id, redo, row.get("doc_id")));
    }
    if name == "create_project" {
        // Every other tool finds a project by its name, so a second one of the same name is a trap.
        let wanted = args["name"].as_str().unwrap_or("").trim().to_string();
        let taken: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM projects WHERE owner_id = $1 AND deleted_at IS NULL AND lower(name) = lower($2) LIMIT 1")
            .bind(caller.user.id).bind(&wanted).fetch_optional(&state.pool).await.map_err(|e| { tracing::error!("mcp create_project: {e}"); "The server could not check the project name.".to_string() })?;
        if let Some(id) = taken {
            return Err(format!("This person already has a project named \"{wanted}\" (id {id}). Work on that one, or choose another name."));
        }
        args["__site"] = json!(site);
    }
    // cad_import takes an earlier export by the name it was written under: whichever process wrote it
    if let ("cad_import", Some(file), Some(p)) = (name, args["file"].as_str().map(str::to_string), project.as_ref()) {
        let id: Option<Uuid> = sqlx::query_scalar("SELECT id FROM project_exports WHERE project_id = $1 AND lower(name) = lower($2) ORDER BY created_at DESC LIMIT 1")
            .bind(p.id).bind(file.trim()).fetch_optional(&state.pool).await.map_err(internal)?;
        args["__export"] = json!(id);
    }
    if name == "export_fab" || name == "kicad_export" || name == "cad_export" || name == "drawings" || name == "systems" || name == "harnesses" {
        args["__site"] = json!(site);
    }

    // run_python: a script kept with the project is run by its name, changed by a few replacements, or saved from
    // `code`, so the whole text crosses the wire once.
    let mut script_note: Option<Value> = None;
    if name == "run_python" {
        let p = project.as_ref().expect("project");
        match stored_script(state, caller, p, &mut args).await? {
            ScriptStep::Run(note) => script_note = note,
            ScriptStep::Done(answer) => return Ok(json!([text_content(&answer)])),
        }
    }

    let reviewing = name == "check_layout" && args["verify"] == true;
    let inspection = args["inspection"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
    if name == "check_layout" && inspection.is_some() && !reviewing {
        return Err("Set verify to true to record an inspection.".into());
    }
    let width_px = args["width_px"].as_u64().unwrap_or(1500).clamp(400, 2000) as u32;
    let mut request = json!({
        "base": own_address(),
        // the origin the client reached us on: every link a tool gives a person starts with it (the host puts it in
        // args.__site), never with `base`, which is this machine's loopback address
        "site": site,
        "token": internal_token(state, caller),
        "agent": if caller.client.is_empty() { "AI assistant" } else { caller.client.as_str() },
        "canWrite": caller.can_write,
        "user": { "id": caller.user.id, "login": caller.user.login, "name": caller.user.name.clone().unwrap_or_else(|| caller.user.login.clone()) },
        "tool": name,
        "project": project.as_ref().map(ProjectCtx::to_json),
        "args": args,
    });
    if matches!(name, "apply_changes" | "run_python" | "hdi" | "set_constraints" | "layout_reuse"
        | "layout_candidates" | "mcad_exchange" | "run_checks" | "redo_changes" | "cad_move_board_part") {
        if let Some(p) = project.as_ref() {
            request["pendingSheets"] = json!(schematic_review::pending(&state.pool, p).await?);
        }
    }
    if let Ok(run) = RUN_ID.try_with(|r| r.clone()) {
        request["run"] = json!(run);
    }
    // The autorouter may be given up to five minutes by the call itself.
    let limit = Duration::from_secs(if name == "apply_changes" { 420 } else if name == "run_python" { 480 } else { 300 });
    let most = if name == "mcad_exchange" && request["args"]["inline"] == true { MAX_INLINE_CHARS } else { MAX_RESULT_CHARS };
    // Server compute is metered on the hosted service (billing.rs); off on self-hosted servers.
    let metered = metered_kind(name, &request["args"]);
    let project_id = project.as_ref().map(|p| p.id);
    if metered.is_some() {
        if let Err(e) = crate::billing::check_credits(state, caller.user.id, project_id).await {
            return Err(e.to_string());
        }
    }
    let started = std::time::Instant::now();
    let call = call_of(tool, name, &request["args"], project.as_ref(), undoing.as_ref().map(|u| u.2));
    let reply = hosts().call(caller.user.id, request, limit, call).await.map_err(|e| stopped(name, &e))?;
    if let Some(kind) = metered {
        // from when it began: a call that waited for its turn computed nothing meanwhile
        let began = TURN.try_with(|t| t.since()).ok().flatten().unwrap_or(started);
        let cost = crate::billing::credit_cost(kind, began.elapsed().as_secs_f64());
        crate::billing::record_usage(state, caller.user.id, project_id, kind, cost).await;
    }
    if reply["ok"] != true {
        return Err(reply["error"].as_str().unwrap_or("The tool failed.").to_string());
    }
    let mut result = reply["result"].clone();
    if let (Some(note), Some(obj)) = (script_note, result.as_object_mut()) {
        obj.insert("script".into(), note);
    }

    if let (Some(record), Some(p)) = (reply.get("record"), project.as_ref()) {
        match store_change(state, caller, p, record).await {
            Ok(id) => {
                result["change_id"] = json!(id);
                result["undo"] = json!(format!("undo_changes with change_id {id} takes this back."));
            }
            Err(e) => {
                tracing::error!("mcp: change record not stored: {e}");
                result["undo"] = json!("The change was applied, but no undo record could be stored for it.");
            }
        }
    }
    // run_python: one record per document the script changed
    if let (Some(records), Some(p)) = (reply.get("records").and_then(Value::as_array), project.as_ref()) {
        let mut ids = Vec::new();
        for record in records {
            match store_change(state, caller, p, record).await {
                Ok(id) => ids.push(id),
                Err(e) => tracing::error!("mcp: change record not stored: {e}"),
            }
        }
        if ids.len() == records.len() && !ids.is_empty() {
            result["change_ids"] = json!(ids);
            result["undo"] = json!("undo_changes takes the script's edits back, one document per call, newest first.");
        } else if !records.is_empty() {
            result["undo"] = json!("The edits were applied, but no undo record could be stored for all of them.");
        }
    }
    if let Some((id, redo, _)) = undoing {
        // The record now runs the other way: what this call did, to be taken back by the opposite tool.
        let back = reply.get("swap").filter(|u| u.to_string().len() <= MAX_UNDO_BYTES);
        if let Err(e) = sqlx::query("UPDATE mcp_changes SET undone_at = CASE WHEN $2 THEN NULL ELSE now() END, undo = $3 WHERE id = $1")
            .bind(id).bind(redo).bind(back).execute(&state.pool).await {
            tracing::error!("mcp: undo not recorded: {e}");
        }
        result["change_id"] = json!(id);
    }

    if reviewing && inspection.is_some() {
        schematic_review::record(state, caller, project.as_ref().expect("project"), &reply,
                                 &mut result, inspection.as_deref(), 0).await?;
    }
    if let Some(svgs) = reply["svgs"].as_array() {
        let mut content = Vec::new();
        for svg in svgs.iter().filter_map(Value::as_str).take(4) {
            let svg = svg.to_string();
            let png = match tokio::task::spawn_blocking(move || rasterize(&svg, width_px)).await.map_err(internal).and_then(|r| r) {
                Ok(png) => png,
                Err(error) if matches!(name, "apply_changes" | "run_python") => {
                    result["preview_error"] = json!(format!("The edits succeeded but a preview failed. Run check_layout with verify true. {error}"));
                    continue;
                }
                Err(error) => return Err(error),
            };
            content.push(json!({ "type": "image", "data": base64::engine::general_purpose::STANDARD.encode(&png.0), "mimeType": "image/png" }));
        }
        if reviewing && inspection.is_none() {
            schematic_review::record(state, caller, project.as_ref().expect("project"), &reply,
                                     &mut result, None, content.len()).await?;
        }
        content.push(text_content(&result));
        return Ok(Value::Array(content));
    }
    // a picture the tool drew itself (a shaded view of a part)
    if let Some(png) = reply["png"].as_str() {
        return Ok(json!([{ "type": "image", "data": png, "mimeType": "image/png" }, text_content(&result)]));
    }
    // files the tool made, as links to resources the client can read (an export)
    if let Some(links) = reply["links"].as_array().filter(|l| !l.is_empty()) {
        let mut content = vec![text_up_to(&result, most)];
        for l in links.iter().take(8) {
            if let (Some(uri), Some(name)) = (l["uri"].as_str(), l["name"].as_str()) {
                let mut link = json!({ "type": "resource_link", "uri": uri, "name": name });
                if let Some(m) = l["mimeType"].as_str() {
                    link["mimeType"] = json!(m);
                }
                content.push(link);
            }
        }
        return Ok(Value::Array(content));
    }
    if let Some(svg) = reply["svg"].as_str() {
        let svg = svg.to_string();
        let png = tokio::task::spawn_blocking(move || rasterize(&svg, width_px)).await.map_err(internal)??;
        result["image_px"] = json!([png.1, png.2]);
        return Ok(json!([
            { "type": "image", "data": base64::engine::general_purpose::STANDARD.encode(&png.0), "mimeType": "image/png" },
            text_content(&result),
        ]));
    }
    Ok(json!([text_up_to(&result, most)]))
}

enum ScriptStep {
    /// run the code now in `args["code"]`; the note, if any, goes into the result
    Run(Option<Value>),
    /// nothing to run: this is the answer
    Done(Value),
}

/// The scripts kept with a project, newest first, for get_project.
async fn script_list(state: &AppState, p: &ProjectCtx) -> Vec<Value> {
    sqlx::query("SELECT name, length(code) AS n, updated_at FROM project_scripts WHERE project_id = $1 ORDER BY updated_at DESC LIMIT 100")
        .bind(p.id).fetch_all(&state.pool).await.unwrap_or_default().iter()
        .map(|r| json!({ "name": r.get::<String, _>("name"), "characters": r.get::<i32, _>("n"), "updated": r.get::<chrono::DateTime<chrono::Utc>, _>("updated_at").to_rfc3339() }))
        .collect()
}

/// run_python's `script`, `edits`, `run` and `show`: load, change and save the named script, and leave the code to
/// run in `args["code"]`.
async fn stored_script(state: &AppState, caller: &Caller, p: &ProjectCtx, args: &mut Value) -> Result<ScriptStep, String> {
    const MAX: usize = 200_000;
    let run = args["run"].as_bool().unwrap_or(true);
    let show = args["show"].as_bool().unwrap_or(false);
    let given = args["code"].as_str().filter(|c| !c.trim().is_empty()).map(str::to_string);
    let edits = args["edits"].as_array().cloned().unwrap_or_default();
    let Some(script) = args["script"].as_str().map(str::trim).filter(|n| !n.is_empty()).map(str::to_string) else {
        if !edits.is_empty() || !run || show {
            return Err("edits, run and show work on a stored script: give its name as `script`.".into());
        }
        return Ok(ScriptStep::Run(None));
    };
    if script.len() > 64 || !script.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')) {
        return Err("A script name is up to 64 letters, digits, dots, dashes or underscores, for example \"schematic\" or \"board.v2\".".into());
    }
    let stored: Option<String> = sqlx::query_scalar("SELECT code FROM project_scripts WHERE project_id = $1 AND name = $2")
        .bind(p.id).bind(&script).fetch_optional(&state.pool).await.map_err(internal)?;
    let mut what = "run as stored";
    let mut code = match (given, stored) {
        (Some(code), old) => { what = if old.is_some() { "replaced" } else { "saved" }; code }
        (None, Some(old)) => old,
        (None, None) => {
            let names: Vec<String> = script_list(state, p).await.iter().filter_map(|s| s["name"].as_str().map(str::to_string)).collect();
            return Err(format!("{} has no script named \"{script}\".{} Send it once as `code` with this `script` name to store it.", p.name,
                if names.is_empty() { String::new() } else { format!(" Its scripts: {}.", names.join(", ")) }));
        }
    };
    let mut already: Vec<usize> = Vec::new();
    for (i, e) in edits.iter().enumerate() {
        let (Some(old), Some(new)) = (e["old"].as_str().filter(|o| !o.is_empty()), e["new"].as_str()) else {
            return Err(format!("edit {}: give `old` (text now in the script) and `new` (what replaces it).", i + 1));
        };
        // The same call sent once more, by a client that did not hear of the first: what it replaces is replaced
        // already.  Where the new text holds the old one, the old is still found, but only inside the new.
        let there = code.matches(new).count();
        if !new.is_empty() && there > 0 && code.matches(old).count() == there * new.matches(old).count() {
            already.push(i + 1);
            continue;
        }
        match code.matches(old).count() {
            0 => return Err(format!("edit {}: the script \"{script}\" has no text {:?}. Nothing was changed; run_python with show: true and run: false prints the script.", i + 1, clip_chars(old, 80))),
            1 => code = code.replacen(old, new, 1),
            n => return Err(format!("edit {}: {:?} occurs {n} times in \"{script}\"; give more of the text around it so it names one place. Nothing was changed.", i + 1, clip_chars(old, 80))),
        }
        what = "edited";
    }
    if code.len() > MAX {
        return Err("The script is too long (200,000 characters at most).".into());
    }
    if what != "run as stored" {
        sqlx::query("INSERT INTO project_scripts (project_id, name, code, updated_by) VALUES ($1, $2, $3, $4)
                     ON CONFLICT (project_id, name) DO UPDATE SET code = EXCLUDED.code, updated_by = EXCLUDED.updated_by, updated_at = now()")
            .bind(p.id).bind(&script).bind(&code).bind(caller.user.id).execute(&state.pool).await.map_err(internal)?;
    }
    let mut note = json!({ "name": script, "characters": code.chars().count(), "state": what });
    if !already.is_empty() {
        note["edits_already_there"] = json!(already);
    }
    if show {
        note["code"] = json!(code);
    }
    if !run {
        return Ok(ScriptStep::Done(json!({ "ok": true, "ran": false, "script": note })));
    }
    args["code"] = json!(code);
    for k in ["script", "edits", "run", "show"] {
        if let Some(o) = args.as_object_mut() { o.remove(k); }
    }
    Ok(ScriptStep::Run(Some(note)))
}

fn clip_chars(s: &str, n: usize) -> String {
    if s.chars().count() <= n { s.to_string() } else { format!("{}...", s.chars().take(n).collect::<String>()) }
}

async fn store_change(state: &AppState, caller: &Caller, p: &ProjectCtx, record: &Value) -> AppResult<i64> {
    let doc_id: Uuid = record["docId"].as_str().and_then(|s| s.parse().ok()).ok_or_else(|| anyhow::anyhow!("change record without a document"))?;
    let undo = Some(&record["undo"]).filter(|u| u.to_string().len() <= MAX_UNDO_BYTES);
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO mcp_changes (user_id, project_id, doc_id, title, edits, undo, client) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
    )
    .bind(caller.user.id)
    .bind(p.id)
    .bind(doc_id)
    .bind(record["title"].as_str().unwrap_or(""))
    .bind(&record["edits"])
    .bind(undo)
    .bind(&caller.client)
    .fetch_one(&state.pool)
    .await?;
    trim_undo(&state.pool).await?;
    Ok(id)
}

/// How many of a person's newest changes to a project can still be taken back, and for how long.
const UNDO_KEPT: i64 = 20;
const UNDO_DAYS: i32 = 7;

/// An undo is for the recent past; the record of what was changed stays.  A whole-board change keeps
/// about a megabyte of undo, so only each person's newest changes to a project hold theirs.
pub(crate) async fn trim_undo(pool: &sqlx::PgPool) -> sqlx::Result<u64> {
    let done = sqlx::query(
        "UPDATE mcp_changes SET undo = NULL
         WHERE undo IS NOT NULL
           AND (created_at < now() - make_interval(days => $2)
                OR id IN (SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY user_id, project_id ORDER BY id DESC) AS n
                                          FROM mcp_changes) newest WHERE n > $1))",
    )
    .bind(UNDO_KEPT)
    .bind(UNDO_DAYS)
    .execute(pool)
    .await?;
    Ok(done.rows_affected())
}

/// SVG to PNG, the longest side `longest` pixels.  The picture carries its text as paths
/// (web/domains/pcb/mcp/picture.ts), so no fonts are needed.
pub(crate) fn rasterize(svg: &str, longest: u32) -> Result<(Vec<u8>, u32, u32), String> {
    use resvg::{tiny_skia, usvg};
    let tree = usvg::Tree::from_str(svg, &usvg::Options::default()).map_err(|e| format!("The picture could not be drawn ({e})."))?;
    let size = tree.size();
    let scale = longest as f32 / size.width().max(size.height()).max(1.0);
    let (w, h) = (((size.width() * scale).ceil() as u32).max(1), ((size.height() * scale).ceil() as u32).max(1));
    let mut pixmap = tiny_skia::Pixmap::new(w, h).ok_or("The picture is too large to draw.")?;
    resvg::render(&tree, tiny_skia::Transform::from_scale(scale, scale), &mut pixmap.as_mut());
    let png = pixmap.encode_png().map_err(|e| format!("The picture could not be encoded ({e})."))?;
    Ok((png, w, h))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project_of(paths: &[&str]) -> ProjectCtx {
        let kind = |path: &str| match path.rsplit('.').next().unwrap() {
            "jpart" => "part_studio".to_string(),
            "jasm" => "assembly".to_string(),
            "jdrw" => "drawing".to_string(),
            other => other.to_string(),
        };
        let docs = paths.iter().map(|path| persist::Document { id: Uuid::new_v4(), project_id: Uuid::nil(), path: path.to_string(), doc_type: kind(path) }).collect();
        ProjectCtx { id: Uuid::nil(), name: "cookie".into(), role: "editor".into(), docs }
    }

    /// The keys of a call as "what it changes" or "after what it copies", without the project's id.
    fn keys_of(p: &ProjectCtx, name: &str, args: Value, undone: Option<Uuid>) -> String {
        let tool = catalog().iter().find(|t| t.def["name"] == name).unwrap_or_else(|| panic!("there is no tool {name}"));
        let call = call_of(tool, name, &args, Some(p), undone);
        let short = |k: Option<String>| k.map(|k| k.replacen(&format!("{}/", Uuid::nil()), "", 1));
        [short(call.writes), short(call.after).map(|k| format!("after {k}"))].into_iter().flatten().collect::<Vec<_>>().join(", ")
    }

    #[test]
    fn which_calls_keep_an_order() {
        let p = project_of(&["cookie.kicad_pro", "cookie.kicad_sch", "cookie.kicad_pcb", "fpga.kicad_sch", "cookie.kicad_dru",
            "Module Driver/Module Driver.kicad_pro", "Module Driver/Module Driver.kicad_sch", "Module Driver/Module Driver.kicad_pcb", "Module Driver/sheets/Power.kicad_sch", "Plate.jpart", "case/Lid.jpart", "Plate.jasm", "Fab.jdrw"]);
        let w = |name: &str, args: Value| keys_of(&p, name, args, None);
        let edit = json!([{ "op": "move" }]);
        // one board, whatever it is called
        let driver = "design/module driver/module driver/module driver.kicad_pcb";
        for said in ["Module Driver/board", "module driver/Module Driver.kicad_pcb", "Module Driver\\pcb", "Module Driver/module driver.kicad_pcb", &p.docs[7].id.to_string()] {
            assert_eq!(w("apply_changes", json!({ "document": said, "edits": edit })), driver, "{said}");
        }
        for (said, key) in [("cookie.kicad_pcb", "design//cookie.kicad_pcb"), ("cookie/board", "design//cookie.kicad_pcb"), ("cookie/schematic", "design//cookie.kicad_sch"), ("fpga.kicad_sch", "design//fpga.kicad_sch"), ("cookie/FPGA", "design//fpga.kicad_sch"),
                            ("Module Driver/schematic", "design/module driver/module driver/module driver.kicad_sch"), ("Module Driver/power", "design/module driver/module driver/sheets/power.kicad_sch"), ("Module Driver/sheets/Power.kicad_sch", "design/module driver/module driver/sheets/power.kicad_sch"),
                            ("Module Driver/nothing", "design/module driver/*"), ("Module Driver", "design/module driver/*"),
                            // of two PCBs the one used last: it may be either
                            ("board", "design/*"), ("schematic", "design/*"), ("FPGA", "design/*")] {
            assert_eq!(w("apply_changes", json!({ "document": said, "edits": edit })), key, "{said}");
        }
        assert_eq!(w("apply_changes", json!({ "document": "Module Driver/board", "edits": [{ "op": "update_from_schematic" }] })), "design/module driver/*");
        assert_eq!(w("run_python", json!({ "pcb": "Module Driver" })), "design/module driver/*");
        assert_eq!(w("run_python", json!({ "pcb": "cookie" })), "design//*");
        assert_eq!(w("run_python", json!({ "pcb": "module driver", "dry_run": true })), "design/module driver/*", "it writes the rules and puts them back");
        assert_eq!(w("run_python", json!({})), "design/*");
        for (name, args) in [("set_constraints", json!({ "document": "Module Driver/schematic" })), ("hdi", json!({ "action": "set", "pcb": "Module Driver" })), ("layout_reuse", json!({ "mode": "apply", "document": "Module Driver/board" })), ("run_checks", json!({ "document": "Module Driver/board", "exclude": ["a"] }))] {
            assert!(clash_with(&w(name, args), driver), "{name}");
        }
        // a sheet's title does not wait for the script that draws on it, and two of them keep their order
        assert_eq!(w("apply_changes", json!({ "document": "fpga.kicad_sch", "edits": [{ "op": "set_page", "title": "Main" }] })), "page//fpga.kicad_sch");
        // models: a part and an assembly may share a name
        for (name, said, key) in [("cad_edit_features", "plate", "cad/plate.jpart"), ("cad_edit_features", "Plate.jpart", "cad/plate.jpart"), ("cad_edit_assembly", "Plate", "cad/plate.jasm"), ("cad_edit_features", "Lid", "cad/case/lid.jpart"), ("cad_edit_features", "case/lid.jpart", "cad/case/lid.jpart")] {
            assert_eq!(w(name, json!({ "document": said })), key, "{said}");
        }
        assert_eq!(w("cad_edit_assembly", json!({})), "cad/plate.jasm", "the only one");
        // a board part moved from a model is an edit of that board, after the edits of the model it is lined up with
        for (args, key) in [(json!({ "document": "Plate.jasm", "part": "J1", "x": 5, "board": "Module Driver/Module Driver.kicad_pcb" }), format!("{driver}, after cad/plate.jasm")),
                            (json!({ "document": "Lid", "part": "J1", "to": { "kind": "face" }, "board": "Main board" }), "design/*, after cad/case/lid.jpart".to_string()),
                            (json!({ "document": "Lid", "part": "J1", "angle": 90 }), "design/*, after cad/case/lid.jpart".to_string()),
                            (json!({ "document": "Lid", "part": "J1" }), String::new())] {
            assert_eq!(w("cad_move_board_part", args), key);
        }
        assert_eq!(w("cad_script_write", json!({ "source": "", "add_to": "Lid" })), "cad/case/lid.jpart");
        assert_eq!(w("cad_create_part_studio", json!({ "name": "A" })), w("cad_import", json!({ "file": "a.step" })));
        assert_eq!(w("cad_remove_documents", json!({ "documents": ["Plate.jpart"] })), "cad/*");
        // what is taken back is what was changed
        for (n, key) in [(7, driver), (3, "design//fpga.kicad_sch"), (4, "design//*"), (9, "cad/plate.jpart"), (12, "drawings")] {
            assert_eq!(keys_of(&p, "undo_changes", json!({}), Some(p.docs[n].id)), key, "{}", p.docs[n].path);
        }
        // a copy goes after the changes before it
        for (name, args, key) in [("export_fab", json!({}), "after design/*"), ("kicad_export", json!({ "document": "Module Driver/board" }), "after design/module driver/*"), ("cad_export", json!({ "document": "Lid" }), "after cad/case/lid.jpart"),
                                  ("create_checkpoint", json!({ "name": "A" }), "create_checkpoint, after *"), ("git_sync", json!({ "action": "push" }), "git_sync, after *"), ("git_sync", json!({ "action": "pull" }), "*"), ("drawings", json!({ "action": "add" }), "drawings")] {
            assert_eq!(w(name, args), key, "{name}");
        }
        // nothing is changed, or nothing another edit could get in the way of
        for (name, args) in [("render_view", json!({ "document": "board" })), ("apply_changes", json!({ "document": "board", "dry_run": true, "edits": edit })), ("apply_changes", json!({ "document": "board", "propose": true, "edits": edit })),
                             ("add_comment", json!({ "document": "board" })), ("run_checks", json!({ "document": "board" })), ("hdi", json!({})), ("layout_reuse", json!({ "ref": "U3" })), ("layout_candidates", json!({ "mode": "find" })), ("mcad_exchange", json!({ "action": "status" })),
                             ("cad_edit_features", json!({ "document": "Plate", "dry_run": true })), ("cad_get_features", json!({ "document": "Plate" })), ("requirements", json!({ "action": "list" })), ("enclosure_from_board", json!({ "document": "board" }))] {
            assert_eq!(w(name, args), "", "{name}");
        }
        assert_eq!(work_of("run_python", &json!({})), Work::Long);
        assert_eq!(work_of("apply_changes", &json!({ "edits": [{ "op": "autoroute" }] })), Work::Long);
        assert_eq!(work_of("apply_changes", &json!({ "edits": [{ "op": "set_page" }] })), Work::Quick);
        assert_eq!(work_of("cad_edit_features", &json!({})), Work::Quick);
        // the process that has the model built is asked first, whatever the call calls it
        let home = |name: &str, args: Value| call_of(catalog().iter().find(|t| t.def["name"] == name).unwrap(), name, &args, Some(&p), None).home;
        assert!(home("cad_get_features", json!({ "document": "plate.jpart" })).is_some());
        assert_eq!(home("cad_get_features", json!({ "document": "plate.jpart" })), home("cad_edit_features", json!({ "document": "Plate" })));
        assert_eq!(home("render_view", json!({ "document": "board" })), None);
    }

    /// Two keys as the pool compares them.
    fn clash_with(a: &str, b: &str) -> bool {
        crate::mcp_host::clash(&Some(a.to_string()), &Some(b.to_string()))
    }

    /// In a project with one PCB every way to call its board is that board, whether or not the PCB is named.
    #[test]
    fn one_pcb_is_one_key() {
        let edit = json!([{ "op": "move" }]);
        for (paths, folder) in [
            (vec!["Motor driver/Motor driver.kicad_pro", "Motor driver/Motor driver.kicad_sch", "Motor driver/Motor driver.kicad_pcb", "Motor driver/power.kicad_sch", "Case.jpart"], "motor driver"),
            (vec!["Motor driver.kicad_pro", "Motor driver.kicad_sch", "Motor driver.kicad_pcb", "power.kicad_sch", "Case.jpart"], ""),
            // its board lies beside the folder of the project file
            (vec!["hw/Motor driver.kicad_pro", "Motor driver.kicad_sch", "Motor driver.kicad_pcb", "power.kicad_sch"], "hw"),
            // no project file at all
            (vec!["Motor driver.kicad_sch", "Motor driver.kicad_pcb", "power.kicad_sch"], ""),
        ] {
            let p = project_of(&paths);
            let w = |name: &str, args: Value| keys_of(&p, name, args, None);
            let board = p.docs.iter().find(|d| d.doc_type == "kicad_pcb").unwrap();
            let key = format!("design/{folder}/{}", board.path.to_lowercase());
            for said in ["board", "pcb", "Motor driver/board", "Motor driver.kicad_pcb", &board.path, &board.id.to_string()] {
                let got = w("apply_changes", json!({ "document": said, "edits": edit }));
                assert!(got == key || got == format!("design/{folder}/*"), "{paths:?} {said}: {got}");
            }
            assert_eq!(w("apply_changes", json!({ "document": "board", "edits": edit })), key, "{paths:?}");
            assert_eq!(w("apply_changes", json!({ "document": "power", "edits": edit })), key.replace(&board.path.to_lowercase(), &p.docs.iter().find(|d| d.path.ends_with("power.kicad_sch")).unwrap().path.to_lowercase()));
            // a script finds the board whether its PCB is named or not
            for args in [json!({}), json!({ "pcb": "Motor driver" })] {
                assert!(clash_with(&w("run_python", args), &key), "{paths:?}");
            }
            assert_eq!(w("hdi", json!({ "action": "set" })), key);
            assert_eq!(w("cad_move_board_part", json!({ "document": "Case", "part": "J1", "x": 5 })).split(", after").next(), Some(key.as_str()));
            assert_eq!(keys_of(&p, "undo_changes", json!({}), Some(board.id)), key);
        }
        let p = project_of(&["Board/Board.kicad_pro", "Board/Board.kicad_pcb", "Board/Board.kicad_sch"]);
        assert_eq!(keys_of(&p, "apply_changes", json!({ "document": "board", "edits": edit }), None), "design/board/board/board.kicad_pcb");
        let p = project_of(&["Board/Board.kicad_pro", "Board/Board.kicad_pcb", "B/B.kicad_pro", "B/B.kicad_pcb"]);
        assert_eq!(keys_of(&p, "apply_changes", json!({ "document": "board", "edits": edit }), None), "design/*");
        assert_eq!(keys_of(&p, "apply_changes", json!({ "document": "Board/board", "edits": edit }), None), "design/board/board/board.kicad_pcb");
        // sheets of no PCB in a project with two: one more, at the root
        let p = project_of(&["A/A.kicad_pro", "A/A.kicad_pcb", "B/B.kicad_pro", "B/B.kicad_pcb", "old.kicad_pcb"]);
        let names: Vec<_> = pcbs_of(&p).iter().map(|x| (x.folder.clone(), x.name.clone(), x.docs.len())).collect();
        assert_eq!(names, [("A".into(), "A".into(), 2), ("B".into(), "B".into(), 2), (String::new(), "cookie".into(), 1)]);
        // a name whose small letters take more room than its capitals
        let p = project_of(&["İzmir/İzmir.kicad_pro", "İzmir/İzmir.kicad_pcb", "B/B.kicad_pro", "B/B.kicad_pcb", "B/second.kicad_pcb"]);
        assert_eq!(keys_of(&p, "apply_changes", json!({ "document": "İzmir/board", "edits": edit }), None), "design/İzmir/İzmir/İzmir.kicad_pcb".to_lowercase());
        // the rules of the board that is named
        assert_eq!(keys_of(&p, "set_constraints", json!({ "document": "B/second.kicad_pcb" }), None), "design/b/b/second.kicad_pcb");
    }

    /// Every way of a tool to change something has a key, but for the few that have no order to keep.
    #[test]
    fn a_tool_that_changes_something_has_a_key() {
        let p = project_of(&["cookie.kicad_pro", "cookie.kicad_sch", "cookie.kicad_pcb", "Plate.jpart", "Plate.jasm"]);
        for t in catalog().iter().filter(|t| t.write && t.host && t.project) {
            let name = t.def["name"].as_str().unwrap();
            let actions = ["action", "mode"].iter().find_map(|k| t.def["inputSchema"]["properties"][*k]["enum"].as_array().cloned()).unwrap_or(vec![Value::Null]);
            let changes = actions.iter().filter(|a| {
                let mut args = json!({ "document": "board", "edits": [{ "op": "add" }], "x": 1 });
                if a.is_string() {
                    args["action"] = (*a).clone();
                }
                !keys_of(&p, name, args, Some(p.docs[2].id)).is_empty()
            }).count();
            assert_eq!(changes > 0, !matches!(name, "add_comment" | "resolve_comment" | "propose_fixes"), "{name}");
        }
    }

    #[test]
    fn edits_without_a_known_op_are_told_at_once() {
        let said = |name: &str, edits: Value| misnamed_edits(catalog().iter().find(|t| t.def["name"] == name).unwrap(), &json!({ "edits": edits }));
        // what an assistant sent, and waited over two minutes on
        let e = said("apply_changes", json!([{ "set_title": "FPGA" }])).unwrap();
        assert!(e.contains("edit 1 has no op") && e.contains(r#"{ "op": "set_page", ... }"#) && e.contains("set_page takes {paper?, width?, height?, title?"), "{e}");
        for (tool, wrong, right) in [
            ("apply_changes", "set_title", "set_page"), ("apply_changes", "rename_sheet", "set_page"), ("apply_changes", "delete", "remove"), ("apply_changes", "add_component", "add_symbol"),
            ("apply_changes", "auto_route", "autoroute"), ("apply_changes", "set_value", "set_field"), ("apply_changes", "add_wires", "add_wire"), ("apply_changes", "Set-Layers", "set_layers"),
            ("apply_changes", "stackup", "set_stackup"), ("cad_edit_features", "set_material", "set_part"), ("cad_edit_features", "variable", "set_variable"), ("cad_edit_features", "add_sketch", "add"),
            ("cad_edit_assembly", "add_mate", "mate"), ("cad_edit_assembly", "inserts", "insert"),
        ] {
            let e = said(tool, json!([{ "op": wrong }])).unwrap();
            assert!(e.contains(&format!("there is no op \"{wrong}\". Did you mean {{ \"op\": \"{right}\", ... }}?")), "{tool} {wrong}: {e}");
        }
        assert!(said("cad_edit_features", json!([{ "type": "sketch", "plane": "top" }])).unwrap().contains(r#"{ "op": "add", ... }"#));
        // nothing near it: the list is still there to choose from
        let e = said("apply_changes", json!([{ "op": "set_page", "title": "A" }, { "op": "frobnicate" }, 7])).unwrap();
        assert!(e.contains("- edit 2: there is no op \"frobnicate\"\n- edit 3 is not an object\nThe ops are: set_field, "), "{e}");
        // good edits pass, and what is not a list of edits is the tool's own to refuse
        assert!(said("apply_changes", json!([{ "op": "set_page", "title": "FPGA" }, { "op": "annotate" }, { "op": "set_net", "ids": [], "net": "GND" }])).is_none());
        assert!(said("cad_edit_features", json!([{ "op": "add", "type": "sketch" }])).is_none());
        assert!(said("apply_changes", json!("[]")).is_none() && said("run_python", json!([{}])).is_none());
    }

    #[test]
    fn a_file_asked_for_inside_the_answer_is_not_cut() {
        let long = json!({ "idx": "x".repeat(MAX_RESULT_CHARS) });
        assert!(text_content(&long)["text"].as_str().unwrap().ends_with("(cut: too long; ask for less with a filter)"));
        let whole = text_up_to(&long, MAX_INLINE_CHARS);
        assert_eq!(serde_json::from_str::<Value>(whole["text"].as_str().unwrap()).unwrap(), long);
    }

    #[test]
    fn catalog_is_complete_and_well_formed() {
        let tools = catalog();
        let names: Vec<&str> = tools.iter().map(|t| t.def["name"].as_str().unwrap()).collect();
        for want in ["list_projects", "get_design_overview", "list_components", "run_checks", "render_view", "apply_changes", "undo_changes", "add_comment", "highlight", "get_selection", "trace_net", "export_fab", "kicad_export", "drawings", "systems", "harnesses", "get_constraints", "set_constraints", "branches", "mcad_exchange", "design_blocks", "footprint_wizard", "part_from_datasheet", "split_symbol_units", "enclosure_from_board", "layout_reuse", "layout_candidates", "design_assertions", "releases", "requirements", "part_revisions", "database_libraries", "hdi", "bom_export", "import_gerbers", "git_sync", "teams", "team_integrations", "enterprise", "jira", "ideas", "crash_reports", "email_addresses", "plan_routes", "main_paths", "folders", "copy_to_project"] {
            assert!(names.contains(&want), "{want} is missing");
        }
        // What only makes sense inside the editor is not offered.
        for gone in ["focus_view", "open_document", "propose_changes", "list_plugin_tools", "call_plugin_tool"] {
            assert!(!names.contains(&gone), "{gone} should not be offered");
        }
        let mut seen = std::collections::HashSet::new();
        for t in tools {
            let name = t.def["name"].as_str().unwrap();
            assert!(seen.insert(name), "{name} is listed twice");
            assert!(t.def["description"].as_str().is_some_and(|d| d.len() > 40), "{name} needs a real description");
            assert_eq!(t.def["inputSchema"]["type"], "object", "{name}");
            assert!(t.def["inputSchema"]["properties"].get("doc").is_none(), "{name} still takes doc");
            assert_eq!(t.project, t.def["inputSchema"]["properties"].get("project").is_some(), "{name}");
            if t.project {
                assert!(t.def["inputSchema"]["required"].as_array().is_some_and(|r| r.contains(&json!("project"))), "{name} must require project");
            }
            assert_eq!(t.def["annotations"]["readOnlyHint"], !t.write, "{name}");
        }
    }

    #[test]
    fn cad_tools_are_listed_only_with_cad_on() {
        let names = |write: bool, cad: bool| listed(write, cad).map(|t| t.def["name"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        let (off, on) = (names(true, false), names(true, true));
        assert!(on.iter().any(|n| n == "cad_get_features") && on.iter().any(|n| n == "cad_edit_features"), "{on:?}");
        assert!(!off.iter().any(|n| n.starts_with("cad_")), "{off:?}");
        // nothing else changes with the setting
        assert_eq!(off, on.iter().filter(|n| !n.starts_with("cad_")).cloned().collect::<Vec<_>>());
        assert!(!names(false, true).contains(&"cad_edit_features".to_string()), "a read-only app is not shown a CAD edit");
        for t in catalog() {
            assert_eq!(t.cad, t.def["name"].as_str().unwrap().starts_with("cad_"), "{}", t.def["name"]);
        }
        assert!(!INSTRUCTIONS.contains("cad_") && CAD_INSTRUCTIONS.contains("cad_get_features"));
        // the assembly's tools are Mechanical CAD's too, and every cad tool the instructions name exists
        assert!(on.iter().any(|n| n == "cad_edit_assembly") && on.iter().any(|n| n == "cad_render_view"), "{on:?}");
        for word in CAD_INSTRUCTIONS.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).filter(|w| w.starts_with("cad_") && w.len() > 4) {
            assert!(on.iter().any(|n| n == word), "the instructions name {word}, which is not a tool");
        }
        // the document argument speaks of several PCBs only to a person with CAD on (the project shell comes with it)
        let doc_desc = |cad: bool| listed(true, cad).find(|t| t.def["name"] == "get_component").map(|t| def_for(t, cad)).unwrap()["inputSchema"]["properties"]["document"]["description"].as_str().unwrap().to_string();
        assert_eq!(doc_desc(false), DOCUMENT_DESC);
        assert!(doc_desc(true).starts_with(DOCUMENT_DESC) && doc_desc(true).contains("several PCBs"));
    }

    #[test]
    fn apply_changes_carries_every_edit_of_the_assistant() {
        let apply = catalog().iter().find(|t| t.def["name"] == "apply_changes").unwrap();
        let text = apply.def["description"].as_str().unwrap();
        for op in ["set_field", "add_symbol", "add_wire", "update_from_schematic", "auto_place", "autoroute", "set_rules", "add_item"] {
            assert!(text.contains(op), "{op}");
        }
        assert!(!text.contains("proposal") && !text.contains("propose") && !text.contains("card"), "apply_changes must not speak of proposals");
        assert!(apply.def["inputSchema"]["properties"]["edits"]["items"]["properties"]["op"]["enum"].as_array().unwrap().len() >= 16);
        assert!(apply.write);
    }

    #[test]
    fn guide_topics() {
        assert!(guide("").unwrap().contains("## Reviewing a design"));
        let routing = guide("routing").unwrap();
        assert!(routing.starts_with("## Working on a design") && routing.contains("## Routing a board") && !routing.contains("## Reviewing a design"));
        assert!(routing.contains("## Laying out a board by the physics"));
        let layout = guide("layout").unwrap();
        assert!(layout.contains("board.plan(") && layout.contains("board.stackup(") && !layout.contains("## Routing a board"));
        let quick = guide("quick").unwrap();
        assert!(quick.starts_with("## A board in one call") && quick.contains("board.design(") && !quick.contains("## Drawing schematics") && quick.contains("project.new_sheet(") && quick.len() < 4200, "{}", quick.len());
        let keys = guide("shortcuts").unwrap();
        assert!(keys.contains("P T Route Single Track") && keys.contains("P W Draw Wires") && !keys.contains("## Reviewing a design"));
        assert!(guide("nope").is_err());
    }

    #[test]
    fn picture_is_rasterised_to_the_asked_size() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="40mm" height="20mm" viewBox="0 0 40 20"><rect width="40" height="20" fill="#001023"/><path d="M2 2L38 18" stroke="#C83434" stroke-width="1" fill="none"/></svg>"##;
        let (png, w, h) = rasterize(svg, 800).unwrap();
        assert_eq!((w, h), (800, 400));
        assert_eq!(&png[1..4], b"PNG");
    }

    #[test]
    fn prompts_fill_in_their_arguments() {
        let p = prompt_get(&json!({ "name": "review_design", "arguments": { "project": "amp" } })).unwrap();
        assert!(p["messages"][0]["content"]["text"].as_str().unwrap().contains("project amp"));
        assert!(prompt_get(&json!({ "name": "nope" })).is_err());
    }

    #[test]
    fn cad_prompts_and_resources_follow_the_setting() {
        let names = |cad: bool| prompts_list(cad)["prompts"].as_array().unwrap().iter().map(|p| p["name"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert!(names(true).contains(&"design_bracket".to_string()) && names(true).contains(&"make_assembly".to_string()));
        assert!(!names(false).iter().any(|n| CAD_PROMPTS.iter().any(|p| p.0 == n)), "CAD prompts are not offered with CAD off");
        assert_eq!(names(false), PROMPTS.iter().map(|p| p.0.to_string()).collect::<Vec<_>>());
        let p = prompt_get(&json!({ "name": "design_bracket", "arguments": { "project": "rig", "description": "an L bracket for two M5 screws" } })).unwrap();
        let text = p["messages"][0]["content"]["text"].as_str().unwrap();
        assert!(text.contains("project rig") && text.contains("two M5 screws") && text.contains("cad_reference"));
        let uris = |cad: bool| resources(cad).iter().map(|r| r["uri"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert!(uris(true).contains(&"junction://cad/guide".to_string()) && uris(true).contains(&"junction://cad/features".to_string()));
        assert_eq!(uris(false), vec!["junction://guide/electronics".to_string()]);
        assert_eq!(export_mime("Hinged box.step"), "model/step");
        assert_eq!(export_mime("plate.DXF"), "image/vnd.dxf");
        assert_eq!(export_mime("thing"), "application/octet-stream");
    }

    #[test]
    fn domain_tools_say_what_they_do() {
        let find = |name: &str| catalog().iter().find(|t| t.def["name"] == name).unwrap_or_else(|| panic!("{name} is missing"));
        assert_eq!(find("cad_edit_assembly").def["annotations"]["destructiveHint"], true);
        assert_eq!(find("cad_get_assembly").def["annotations"]["readOnlyHint"], true);
        assert_eq!(find("cad_export").def["annotations"]["idempotentHint"], false, "an export leaves a file behind each time");
        assert_eq!(find("cad_search_models").def["annotations"]["openWorldHint"], true);
        assert!(find("cad_search_models").cad && !find("cad_search_models").project);
    }
}
