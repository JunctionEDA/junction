//! BOM push to a PLM: Arena (REST, api.arenasolutions.com/v1) and Duro (GraphQL, mfg.duro.app/graphql).
//!
//! `POST /api/projects/{id}/plm/push` {system, assembly: {number, name, revision, description}, lines: [...],
//! dry_run, create_missing}.  The browser and the MCP send the BOM lines they collected (web/domains/pcb/parts
//! bom-templates.ts plmLines); the server signs in with the project's secrets (secrets.rs, editors only) and:
//!
//! - Arena: logs in (`POST /login` {email, password, workspaceId}, the session id goes in `arena_session_id`), finds
//!   each part by its internal number (`GET /items?number=`), creates the missing ones in the configured category
//!   (`POST /items`), finds or creates the assembly, takes its working revision (`GET /items/{guid}/revisions`), and
//!   adds or updates one BOM line per part (`POST /items/{working}/bom`, `PUT /items/{working}/bom/{line}`) with the
//!   quantity and reference designators.  Secrets: ARENA_EMAIL, ARENA_PASSWORD, ARENA_WORKSPACE_ID,
//!   ARENA_CATEGORY_GUID (new parts), ARENA_ASSEMBLY_CATEGORY_GUID (optional), ARENA_API_URL (another region).
//! - Duro: asks the GraphQL schema which input fields this workspace takes (introspection), finds components by CPN
//!   or name in the library, creates the missing ones (`createComponent`), then sets the assembly's children with
//!   `updateComponent` when the schema has a children input; when it has none the reply says so and the CSV template
//!   for Duro's import is the way.  Secrets: DURO_API_TOKEN (header apiToken), DURO_API_URL, DURO_LIBRARY_ID
//!   (the sandbox library while testing), DURO_ASSEMBLY_CATEGORY.
//!
//! dry_run (the default) signs in and looks everything up but writes nothing: the reply is the plan, line by line.

use std::collections::HashMap;
use std::time::Duration;

use axum::extract::{Path, State};
use axum::routing::post;
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{AppError, AppResult};
use crate::AppState;

pub fn routes() -> Router<AppState> {
    Router::new().route("/api/projects/{id}/plm/push", post(push))
}

fn bad(msg: impl Into<String>) -> AppError {
    AppError::BadRequest(msg.into())
}

#[derive(Deserialize, Clone, Default)]
#[serde(default)]
pub struct Assembly {
    pub number: String,
    pub name: String,
    pub revision: String,
    pub description: String,
}

#[derive(Deserialize, Clone, Default)]
#[serde(default)]
pub struct Line {
    pub line: i64,
    pub refs: Vec<String>,
    pub qty: f64,
    /// the company's own part number (a symbol's "Part Number", "IPN" or "CPN" field)
    pub ipn: String,
    pub mpn: String,
    pub manufacturer: String,
    pub description: String,
    pub value: String,
    pub footprint: String,
}

impl Line {
    fn name(&self) -> String {
        let n = if !self.description.trim().is_empty() { self.description.trim().to_string() } else if !self.value.is_empty() && !self.mpn.is_empty() { format!("{} {}", self.value, self.mpn) } else if !self.mpn.is_empty() { self.mpn.clone() } else { self.value.clone() };
        n.chars().take(250).collect()
    }
    fn refdes(&self) -> String {
        self.refs.join(",")
    }
    fn label(&self) -> String {
        if !self.ipn.is_empty() { self.ipn.clone() } else if !self.mpn.is_empty() { self.mpn.clone() } else { self.value.clone() }
    }
}

#[derive(Deserialize)]
struct PushBody {
    system: String,
    #[serde(default)]
    assembly: Assembly,
    #[serde(default)]
    lines: Vec<Line>,
    #[serde(default = "yes")]
    dry_run: bool,
    #[serde(default = "yes")]
    create_missing: bool,
}
fn yes() -> bool {
    true
}

/// One line's outcome in the reply.
fn outcome(l: &Line, action: &str, item: Option<&str>, message: &str) -> Value {
    json!({ "line": l.line, "refs": l.refdes(), "part": l.label(), "action": action, "item": item, "message": if message.is_empty() { Value::Null } else { json!(message) } })
}

pub struct Ctx {
    pub client: reqwest::Client,
    pub base: String,
    pub secrets: HashMap<String, String>,
    pub dry_run: bool,
    pub create_missing: bool,
}

impl Ctx {
    fn secret(&self, name: &str) -> Option<&str> {
        self.secrets.get(name).map(String::as_str).filter(|s| !s.trim().is_empty())
    }
    fn need(&self, name: &str) -> AppResult<&str> {
        self.secret(name).ok_or_else(|| bad(format!("The project has no secret {name}: add it in Project Secrets (File > Project Secrets, or database_libraries set_secret).")))
    }
}

async fn read(res: Result<reqwest::Response, reqwest::Error>, what: &str) -> AppResult<(u16, Value)> {
    let res = res.map_err(|e| bad(format!("{what} could not be reached: {}", e.without_url())))?;
    let status = res.status().as_u16();
    let text = res.text().await.unwrap_or_default();
    let v = serde_json::from_str(&text).unwrap_or(Value::Null);
    Ok((status, v))
}

fn api_error(what: &str, status: u16, v: &Value) -> AppError {
    // Arena: {status, errors: [{code, message}]}; GraphQL: {errors: [{message}]}
    let msgs: Vec<String> = v.get("errors").and_then(Value::as_array).map(|a| a.iter().filter_map(|e| e.get("message").and_then(Value::as_str).map(str::to_string)).collect()).unwrap_or_default();
    bad(format!("{what} answered {status}{}", if msgs.is_empty() { String::new() } else { format!(": {}", msgs.join("; ")) }))
}

// ------------------------------------------------------------------ Arena

const ARENA_DEFAULT: &str = "https://api.arenasolutions.com/v1";

struct Arena<'a> {
    c: &'a Ctx,
    session: String,
}

impl Arena<'_> {
    fn url(&self, path: &str) -> String {
        format!("{}{}", self.c.base.trim_end_matches('/'), path)
    }
    async fn call(&self, method: reqwest::Method, path: &str, body: Option<Value>) -> AppResult<Value> {
        let mut req = self.c.client.request(method, self.url(path)).header("arena_session_id", &self.session).header("Arena-Usage-Reason", "Junction BOM push");
        if let Some(b) = body {
            req = req.json(&b);
        }
        let (status, v) = read(req.send().await, "Arena").await?;
        if status == 401 {
            return Err(bad("Arena ended the session (401): check ARENA_EMAIL, ARENA_PASSWORD and ARENA_WORKSPACE_ID."));
        }
        if status >= 400 {
            return Err(api_error("Arena", status, &v));
        }
        Ok(v)
    }
    async fn item_by_number(&self, number: &str) -> AppResult<Option<Value>> {
        let v = self.call(reqwest::Method::GET, &format!("/items?number={}&limit=5", urlencode(number)), None).await?;
        Ok(v.get("results").and_then(Value::as_array).and_then(|a| a.iter().find(|i| i.get("number").and_then(Value::as_str).is_some_and(|n| n.eq_ignore_ascii_case(number))).cloned()))
    }
    async fn create_item(&self, category: &str, number: &str, name: &str, description: &str) -> AppResult<Value> {
        let mut body = json!({ "category": { "guid": category }, "name": name, "description": description });
        if !number.is_empty() {
            body["number"] = json!(number);
        }
        self.call(reqwest::Method::POST, "/items", Some(body)).await
    }
    /// The working revision of an item (the only one whose BOM can change).
    async fn working(&self, guid: &str) -> AppResult<Option<String>> {
        let v = self.call(reqwest::Method::GET, &format!("/items/{guid}/revisions"), None).await?;
        let list = v.get("results").and_then(Value::as_array).cloned().unwrap_or_default();
        let is_working = |r: &Value| {
            r.get("status").is_some_and(|s| s.as_i64() == Some(0) || s.as_str().is_some_and(|t| t.to_ascii_uppercase().contains("WORK")))
                || r.get("revisionStatus").and_then(Value::as_str).is_some_and(|t| t.to_ascii_uppercase().contains("WORK"))
        };
        Ok(list.iter().find(|r| is_working(r)).and_then(|r| r.get("guid").and_then(Value::as_str)).map(str::to_string))
    }
}

pub async fn arena_push(c: &Ctx, asm: &Assembly, lines: &[Line]) -> AppResult<Value> {
    let email = c.need("ARENA_EMAIL")?;
    let password = c.need("ARENA_PASSWORD")?;
    let workspace = c.need("ARENA_WORKSPACE_ID")?;
    let workspace_id: Value = workspace.trim().parse::<i64>().map(|n| json!(n)).unwrap_or_else(|_| json!(workspace.trim()));
    let (status, v) = read(c.client.post(format!("{}/login", c.base.trim_end_matches('/'))).json(&json!({ "email": email, "password": password, "workspaceId": workspace_id })).send().await, "Arena").await?;
    if status >= 400 {
        return Err(api_error("Arena's login", status, &v));
    }
    let session = v.get("arenaSessionId").and_then(Value::as_str).ok_or_else(|| bad("Arena's login answered without a session id."))?.to_string();
    let a = Arena { c, session };
    let result = arena_run(&a, asm, lines).await;
    let _ = c.client.put(a.url("/logout")).header("arena_session_id", &a.session).send().await;
    result
}

async fn arena_run(a: &Arena<'_>, asm: &Assembly, lines: &[Line]) -> AppResult<Value> {
    let c = a.c;
    let category = c.secret("ARENA_CATEGORY_GUID").unwrap_or("").to_string();
    let asm_category = c.secret("ARENA_ASSEMBLY_CATEGORY_GUID").map(str::to_string).unwrap_or_else(|| category.clone());
    let mut out: Vec<Value> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    // the parts
    let mut guids: Vec<Option<String>> = Vec::new();
    for l in lines {
        if l.ipn.is_empty() && !c.create_missing {
            out.push(outcome(l, "skip", None, "no internal part number (Part Number / IPN field) to find it by"));
            guids.push(None);
            continue;
        }
        let found = if l.ipn.is_empty() { None } else { a.item_by_number(&l.ipn).await? };
        if let Some(it) = found {
            guids.push(it.get("guid").and_then(Value::as_str).map(str::to_string));
            out.push(outcome(l, "found", it.get("number").and_then(Value::as_str), ""));
            continue;
        }
        if !c.create_missing {
            out.push(outcome(l, "missing", None, "not in Arena (create_missing is off)"));
            guids.push(None);
            continue;
        }
        if category.is_empty() {
            out.push(outcome(l, "missing", None, "not in Arena, and ARENA_CATEGORY_GUID is not set to create it"));
            guids.push(None);
            continue;
        }
        let desc = [if l.mpn.is_empty() { String::new() } else { format!("MPN {}{}", l.mpn, if l.manufacturer.is_empty() { String::new() } else { format!(" ({})", l.manufacturer) }) }, l.footprint.clone()]
            .into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("; ");
        if c.dry_run {
            out.push(outcome(l, "create", None, &format!("would create \"{}\"", l.name())));
            guids.push(None);
            continue;
        }
        match a.create_item(&category, &l.ipn, &l.name(), &desc).await {
            Ok(it) => {
                guids.push(it.get("guid").and_then(Value::as_str).map(str::to_string));
                out.push(outcome(l, "created", it.get("number").and_then(Value::as_str), ""));
            }
            Err(e) => {
                guids.push(None);
                out.push(outcome(l, "error", None, &e.to_string()));
            }
        }
    }
    // the assembly
    if asm.number.is_empty() {
        warnings.push("No assembly number: the parts were looked up but no BOM was written. Give assembly.number (the PCBA's item number).".into());
        return Ok(json!({ "system": "arena", "dry_run": c.dry_run, "lines": out, "warnings": warnings }));
    }
    let mut asm_created = false;
    let asm_item = match a.item_by_number(&asm.number).await? {
        Some(it) => Some(it),
        None if c.dry_run || !c.create_missing || asm_category.is_empty() => None,
        None => {
            asm_created = true;
            Some(a.create_item(&asm_category, &asm.number, if asm.name.is_empty() { &asm.number } else { &asm.name }, &asm.description).await?)
        }
    };
    let Some(asm_item) = asm_item else {
        let why = if c.dry_run { "would be created" } else if asm_category.is_empty() { "is not in Arena and ARENA_ASSEMBLY_CATEGORY_GUID / ARENA_CATEGORY_GUID is not set" } else { "is not in Arena" };
        return Ok(json!({ "system": "arena", "dry_run": c.dry_run, "assembly": { "number": asm.number, "action": if c.dry_run { "create" } else { "missing" } }, "lines": out, "warnings": [format!("The assembly {} {why}.", asm.number)] }));
    };
    let asm_guid = asm_item.get("guid").and_then(Value::as_str).unwrap_or("").to_string();
    let working = if asm_created { Some(asm_guid.clone()) } else { a.working(&asm_guid).await? };
    let Some(working) = working else {
        warnings.push(format!("{} has no working revision: start one in Arena (a change), then push again. Only the working revision's BOM can change.", asm.number));
        return Ok(json!({ "system": "arena", "dry_run": c.dry_run, "assembly": { "number": asm.number, "guid": asm_guid }, "lines": out, "warnings": warnings }));
    };
    // the lines already on the BOM, by child item
    let have = a.call(reqwest::Method::GET, &format!("/items/{working}/bom"), None).await?;
    let mut existing: HashMap<String, String> = HashMap::new();
    for r in have.get("results").and_then(Value::as_array).cloned().unwrap_or_default() {
        if let (Some(item), Some(line)) = (r.get("item").and_then(|i| i.get("guid")).and_then(Value::as_str), r.get("guid").and_then(Value::as_str)) {
            existing.insert(item.to_string(), line.to_string());
        }
    }
    for (i, l) in lines.iter().enumerate() {
        let Some(g) = guids[i].as_ref() else { continue };
        let body = json!({ "item": { "guid": g }, "quantity": l.qty, "refDes": l.refdes(), "lineNumber": l.line });
        let slot = &mut out[i];
        if c.dry_run {
            slot["bom"] = json!(if existing.contains_key(g) { "update" } else { "add" });
            continue;
        }
        let res = if let Some(line) = existing.get(g) {
            a.call(reqwest::Method::PUT, &format!("/items/{working}/bom/{line}"), Some(json!({ "quantity": l.qty, "refDes": l.refdes() }))).await.map(|_| "updated")
        } else {
            a.call(reqwest::Method::POST, &format!("/items/{working}/bom"), Some(body)).await.map(|_| "added")
        };
        match res {
            Ok(w) => slot["bom"] = json!(w),
            Err(e) => {
                slot["bom"] = json!("error");
                slot["message"] = json!(e.to_string());
            }
        }
    }
    Ok(json!({ "system": "arena", "dry_run": c.dry_run, "assembly": { "number": asm.number, "guid": asm_guid, "working_revision": working, "created": asm_created }, "lines": out, "warnings": warnings }))
}

fn urlencode(s: &str) -> String {
    let mut o = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            o.push(b as char);
        } else {
            o.push_str(&format!("%{b:02X}"));
        }
    }
    o
}

// ------------------------------------------------------------------ Duro

const DURO_DEFAULT: &str = "https://mfg.duro.app/graphql";

struct Duro<'a> {
    c: &'a Ctx,
    token: String,
}

impl Duro<'_> {
    async fn gql(&self, query: &str, vars: Value) -> AppResult<Value> {
        let (status, v) = read(self.c.client.post(&self.c.base).header("apiToken", &self.token).json(&json!({ "query": query, "variables": vars })).send().await, "Duro").await?;
        if status == 401 || status == 403 {
            return Err(bad("Duro did not accept DURO_API_TOKEN (tokens last 90 days; make a new one in Duro's settings)."));
        }
        if status >= 400 || v.get("errors").and_then(Value::as_array).is_some_and(|a| !a.is_empty()) {
            return Err(api_error("Duro", status, &v));
        }
        Ok(v.get("data").cloned().unwrap_or(Value::Null))
    }
    /// The input fields of a GraphQL input type: name → the named type under any NON_NULL / LIST wrapping.
    async fn fields(&self, ty: &str) -> AppResult<HashMap<String, String>> {
        let d = self.gql("query($n: String!) { __type(name: $n) { inputFields { name type { name kind ofType { name kind ofType { name kind ofType { name } } } } } } }", json!({ "n": ty })).await?;
        let mut out = HashMap::new();
        for f in d.get("__type").and_then(|t| t.get("inputFields")).and_then(Value::as_array).cloned().unwrap_or_default() {
            let mut t = f.get("type").cloned().unwrap_or(Value::Null);
            let mut named = String::new();
            for _ in 0..4 {
                if let Some(n) = t.get("name").and_then(Value::as_str) {
                    named = n.to_string();
                    break;
                }
                t = t.get("ofType").cloned().unwrap_or(Value::Null);
            }
            if let Some(n) = f.get("name").and_then(Value::as_str) {
                out.insert(n.to_string(), named);
            }
        }
        Ok(out)
    }
}

/// A Duro category for a part from its reference prefix.
fn duro_category(l: &Line) -> &'static str {
    let p: String = l.refs.first().map(|r| r.chars().take_while(|c| c.is_ascii_alphabetic()).collect()).unwrap_or_default();
    match p.to_ascii_uppercase().as_str() {
        "R" | "RN" => "Resistor",
        "C" => "Capacitor",
        "L" | "FB" => "Inductor",
        "D" | "LED" => "Diode",
        "Q" => "Transistor",
        "U" | "IC" => "Integrated Circuit",
        "Y" | "X" => "Crystal",
        "J" | "P" | "CN" => "Connector",
        "SW" | "S" => "Switch",
        "F" => "Fuse",
        _ => "Electrical Component",
    }
}

pub async fn duro_push(c: &Ctx, asm: &Assembly, lines: &[Line]) -> AppResult<Value> {
    let d = Duro { c, token: c.need("DURO_API_TOKEN")?.to_string() };
    let library = c.secret("DURO_LIBRARY_ID").map(str::to_string);
    let create = d.fields("CreateComponentInput").await?;
    let update = d.fields("UpdateComponentInput").await?;
    if create.is_empty() {
        return Err(bad("Duro's schema has no CreateComponentInput: check DURO_API_URL."));
    }
    // the library's components, by CPN and by name (Duro's components connection, 1000 at a time)
    let mut by_cpn: HashMap<String, String> = HashMap::new();
    let mut by_name: HashMap<String, String> = HashMap::new();
    let mut after: Option<String> = None;
    let lib_type = if library.is_some() { "PERSONAL" } else { "GENERAL" };
    for _ in 0..20 {
        let q = format!("query($after: String) {{ components(libraryType: {lib_type}) {{ connection(first: 1000, after: $after) {{ pageInfo {{ hasNextPage endCursor }} edges {{ node {{ id name cpn {{ displayValue }} }} }} }} }} }}");
        let page = d.gql(&q, json!({ "after": after })).await?;
        let conn = page.get("components").and_then(|x| x.get("connection")).cloned().unwrap_or(Value::Null);
        for e in conn.get("edges").and_then(Value::as_array).cloned().unwrap_or_default() {
            let n = e.get("node").cloned().unwrap_or(Value::Null);
            let id = n.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            if let Some(cpn) = n.get("cpn").and_then(|x| x.get("displayValue")).and_then(Value::as_str) {
                by_cpn.insert(cpn.to_ascii_lowercase(), id.clone());
            }
            if let Some(name) = n.get("name").and_then(Value::as_str) {
                by_name.insert(name.to_ascii_lowercase(), id.clone());
            }
        }
        let info = conn.get("pageInfo").cloned().unwrap_or(Value::Null);
        if info.get("hasNextPage").and_then(Value::as_bool) != Some(true) {
            break;
        }
        after = info.get("endCursor").and_then(Value::as_str).map(str::to_string);
    }
    let find = |l: &Line| -> Option<String> {
        (!l.ipn.is_empty()).then(|| by_cpn.get(&l.ipn.to_ascii_lowercase()).cloned()).flatten().or_else(|| by_name.get(&l.name().to_ascii_lowercase()).cloned())
    };
    let mut out: Vec<Value> = Vec::new();
    let mut ids: Vec<Option<String>> = Vec::new();
    for l in lines {
        if let Some(id) = find(l) {
            out.push(outcome(l, "found", Some(&id), ""));
            ids.push(Some(id));
            continue;
        }
        if !c.create_missing {
            out.push(outcome(l, "missing", None, "not in the Duro library (create_missing is off)"));
            ids.push(None);
            continue;
        }
        if c.dry_run {
            out.push(outcome(l, "create", None, &format!("would create \"{}\" ({})", l.name(), duro_category(l))));
            ids.push(None);
            continue;
        }
        let mut input = json!({ "name": l.name(), "category": duro_category(l) });
        if let Some(lib) = &library {
            input["libraryId"] = json!(lib);
        }
        let mut unset: Vec<&str> = Vec::new();
        let desc = format!("{}{}", l.value, if l.footprint.is_empty() { String::new() } else { format!(", {}", l.footprint) });
        for (key, val) in [("description", desc.as_str()), ("mpn", l.mpn.as_str()), ("manufacturer", l.manufacturer.as_str())] {
            if val.is_empty() {
                continue;
            }
            if create.contains_key(key) && matches!(create[key].as_str(), "String" | "") {
                input[key] = json!(val);
            } else {
                unset.push(key);
            }
        }
        match d.gql("mutation($input: CreateComponentInput) { createComponent(input: $input) { id name } }", json!({ "input": input })).await {
            Ok(r) => {
                let id = r.get("createComponent").and_then(|x| x.get("id")).and_then(Value::as_str).map(str::to_string);
                out.push(outcome(l, "created", id.as_deref(), &if unset.is_empty() { String::new() } else { format!("Duro's create input has no plain {} field; set them in Duro", unset.join(", ")) }));
                ids.push(id);
            }
            Err(e) => {
                out.push(outcome(l, "error", None, &e.to_string()));
                ids.push(None);
            }
        }
    }
    let mut warnings: Vec<String> = Vec::new();
    let asm_name = if asm.name.is_empty() { asm.number.clone() } else { asm.name.clone() };
    if asm_name.is_empty() {
        warnings.push("No assembly name or number: the parts were handled but no assembly was written.".into());
        return Ok(json!({ "system": "duro", "dry_run": c.dry_run, "lines": out, "warnings": warnings }));
    }
    // children: an UpdateComponentInput field holding a list of an input type with a quantity
    let child_field = ["children", "childComponents", "bom"].into_iter().find(|k| update.contains_key(*k));
    let child_fields = match child_field {
        Some(k) => d.fields(&update[k]).await.unwrap_or_default(),
        None => HashMap::new(),
    };
    let id_key = ["component", "componentId", "id", "childId"].into_iter().find(|k| child_fields.contains_key(*k));
    let asm_id = (!asm.number.is_empty()).then(|| by_cpn.get(&asm.number.to_ascii_lowercase()).cloned()).flatten().or_else(|| by_name.get(&asm_name.to_ascii_lowercase()).cloned());
    if c.dry_run {
        if child_field.is_none() || id_key.is_none() {
            warnings.push("This Duro workspace's API takes no assembly children: push creates the parts; add them to the assembly with Duro's BOM import (the Duro CSV template).".into());
        }
        return Ok(json!({ "system": "duro", "dry_run": true, "assembly": { "name": asm_name, "action": if asm_id.is_some() { "update" } else { "create" } }, "lines": out, "warnings": warnings }));
    }
    let asm_id = match asm_id {
        Some(id) => id,
        None => {
            let mut input = json!({ "name": asm_name, "category": c.secret("DURO_ASSEMBLY_CATEGORY").unwrap_or("PCBA") });
            if let Some(lib) = &library {
                input["libraryId"] = json!(lib);
            }
            let r = d.gql("mutation($input: CreateComponentInput) { createComponent(input: $input) { id name } }", json!({ "input": input })).await?;
            r.get("createComponent").and_then(|x| x.get("id")).and_then(Value::as_str).unwrap_or("").to_string()
        }
    };
    let (Some(field), Some(id_key)) = (child_field, id_key) else {
        warnings.push("This Duro workspace's API takes no assembly children: the parts and the assembly are in Duro; add the parts to it with Duro's BOM import (the Duro CSV template).".into());
        return Ok(json!({ "system": "duro", "dry_run": false, "assembly": { "name": asm_name, "id": asm_id }, "lines": out, "warnings": warnings }));
    };
    let qty_key = ["quantity", "qty"].into_iter().find(|k| child_fields.contains_key(*k)).unwrap_or("quantity");
    let ref_key = ["refDes", "referenceDesignators", "refDesignators"].into_iter().find(|k| child_fields.contains_key(*k));
    let item_key = ["itemNumber", "lineNumber"].into_iter().find(|k| child_fields.contains_key(*k));
    let children: Vec<Value> = lines
        .iter()
        .zip(ids.iter())
        .filter_map(|(l, id)| {
            let id = id.as_ref()?;
            let mut ch = json!({});
            ch[id_key] = json!(id);
            ch[qty_key] = json!(l.qty);
            if let Some(k) = ref_key {
                ch[k] = json!(l.refdes());
            }
            if let Some(k) = item_key {
                ch[k] = json!(l.line);
            }
            Some(ch)
        })
        .collect();
    let mut input = json!({ "id": asm_id });
    input[field] = json!(children);
    d.gql("mutation($input: UpdateComponentInput) { updateComponent(input: $input) { id name } }", json!({ "input": input })).await?;
    for (i, slot) in out.iter_mut().enumerate() {
        if ids[i].is_some() {
            slot["bom"] = json!("set");
        }
    }
    Ok(json!({ "system": "duro", "dry_run": false, "assembly": { "name": asm_name, "id": asm_id, "children": children.len() }, "lines": out, "warnings": warnings }))
}

// ------------------------------------------------------------------ the endpoint

async fn push(State(state): State<AppState>, AuthUser(user): AuthUser, Path(id): Path<Uuid>, Json(body): Json<PushBody>) -> AppResult<Json<Value>> {
    crate::secrets::editor(&state, &user, id).await?;
    if body.lines.is_empty() {
        return Err(bad("The BOM has no lines."));
    }
    if body.lines.len() > 2000 {
        return Err(bad("At most 2000 BOM lines at a time."));
    }
    let names: &[&str] = match body.system.as_str() {
        "arena" => &["ARENA_EMAIL", "ARENA_PASSWORD", "ARENA_WORKSPACE_ID", "ARENA_CATEGORY_GUID", "ARENA_ASSEMBLY_CATEGORY_GUID", "ARENA_API_URL"],
        "duro" => &["DURO_API_TOKEN", "DURO_API_URL", "DURO_LIBRARY_ID", "DURO_ASSEMBLY_CATEGORY"],
        _ => return Err(bad("system is arena or duro.")),
    };
    let mut secrets = HashMap::new();
    for n in names {
        if let Some(v) = crate::secrets::secret_value(&state, id, n).await? {
            secrets.insert(n.to_string(), v);
        }
    }
    let raw_base = secrets.get(if body.system == "arena" { "ARENA_API_URL" } else { "DURO_API_URL" }).cloned().unwrap_or_else(|| (if body.system == "arena" { ARENA_DEFAULT } else { DURO_DEFAULT }).to_string());
    let base = crate::secrets::vet_url(&raw_base).await?.to_string();
    let client = reqwest::Client::builder().timeout(Duration::from_secs(30)).redirect(reqwest::redirect::Policy::none()).user_agent("Junction-PLM/1").build().map_err(|e| bad(e.to_string()))?;
    let c = Ctx { client, base: base.trim_end_matches('/').to_string(), secrets, dry_run: body.dry_run, create_missing: body.create_missing };
    let r = if body.system == "arena" { arena_push(&c, &body.assembly, &body.lines).await? } else { duro_push(&c, &body.assembly, &body.lines).await? };
    Ok(Json(r))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::Query;
    use axum::routing::{get, put};
    use std::sync::{Arc, Mutex};

    type Log = Arc<Mutex<Vec<String>>>;

    async fn serve(app: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        format!("http://{addr}")
    }

    fn lines() -> Vec<Line> {
        vec![
            Line { line: 1, refs: vec!["R1".into(), "R2".into()], qty: 2.0, ipn: "100-0001".into(), mpn: "RC0402FR-0710KL".into(), manufacturer: "Yageo".into(), value: "10k".into(), ..Default::default() },
            Line { line: 2, refs: vec!["U1".into()], qty: 1.0, ipn: "200-0001".into(), mpn: "RP2040".into(), manufacturer: "Raspberry Pi".into(), value: "RP2040".into(), ..Default::default() },
        ]
    }

    fn ctx(base: String, secrets: &[(&str, &str)], dry_run: bool) -> Ctx {
        Ctx { client: reqwest::Client::new(), base, secrets: secrets.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(), dry_run, create_missing: true }
    }

    /// A stand-in Arena: item 100-0001 and assembly PCBA-1 (with a working revision) exist, 200-0001 does not.
    fn fake_arena(log: Log) -> Router {
        let l1 = log.clone();
        let l2 = log.clone();
        let l3 = log.clone();
        let l4 = log.clone();
        Router::new()
            .route("/login", post(|Json(b): Json<Value>| async move {
                if b["email"] == "a@b.c" && b["password"] == "pw" && b["workspaceId"] == 7 { Json(json!({ "arenaSessionId": "S1" })).into_response() } else { (axum::http::StatusCode::UNAUTHORIZED, Json(json!({ "errors": [{ "message": "bad login" }] }))).into_response() }
            }))
            .route("/logout", put(|| async { "" }))
            .route("/items", get(|headers: axum::http::HeaderMap, Query(q): Query<HashMap<String, String>>| async move {
                assert_eq!(headers.get("arena_session_id").unwrap(), "S1");
                let n = q.get("number").cloned().unwrap_or_default();
                let known = [("100-0001", "G100"), ("PCBA-1", "GASM")];
                Json(json!({ "count": 1, "results": known.iter().filter(|(k, _)| *k == n).map(|(k, g)| json!({ "guid": g, "number": k })).collect::<Vec<_>>() }))
            }).post(move |Json(b): Json<Value>| async move { l1.lock().unwrap().push(format!("create {}", b["number"].as_str().unwrap_or(""))); Json(json!({ "guid": "GNEW", "number": b["number"] })) }))
            .route("/items/{g}/revisions", get(|Path(g): Path<String>| async move { assert_eq!(g, "GASM"); Json(json!({ "results": [{ "guid": "GASM-A", "status": 1 }, { "guid": "GASM-W", "status": 0 }] })) }))
            .route("/items/{g}/bom", get(move |Path(g): Path<String>| async move { l2.lock().unwrap().push(format!("read bom {g}")); Json(json!({ "results": [{ "guid": "L1", "item": { "guid": "G100" } }] })) })
                .post(move |Path(g): Path<String>, Json(b): Json<Value>| async move { l3.lock().unwrap().push(format!("add {g} {} {} {}", b["item"]["guid"].as_str().unwrap(), b["quantity"], b["refDes"].as_str().unwrap())); Json(json!({ "guid": "L2" })) }))
            .route("/items/{g}/bom/{l}", put(move |Path((g, l)): Path<(String, String)>, Json(b): Json<Value>| async move { l4.lock().unwrap().push(format!("update {g} {l} {} {}", b["quantity"], b["refDes"].as_str().unwrap())); Json(json!({})) }))
    }
    use axum::response::IntoResponse;

    const ARENA_SECRETS: [(&str, &str); 4] = [("ARENA_EMAIL", "a@b.c"), ("ARENA_PASSWORD", "pw"), ("ARENA_WORKSPACE_ID", "7"), ("ARENA_CATEGORY_GUID", "CAT")];

    #[tokio::test]
    async fn arena_pushes_the_bom_onto_the_working_revision() {
        let log: Log = Arc::default();
        let base = serve(fake_arena(log.clone())).await;
        let asm = Assembly { number: "PCBA-1".into(), name: "Main board".into(), ..Default::default() };
        // dry run: the plan, nothing written
        let r = arena_push(&ctx(base.clone(), &ARENA_SECRETS, true), &asm, &lines()).await.unwrap();
        assert_eq!(r["lines"][0]["action"], "found");
        assert_eq!(r["lines"][1]["action"], "create");
        assert_eq!(r["lines"][0]["bom"], "update");
        assert!(!log.lock().unwrap().iter().any(|e| e.starts_with("create") || e.starts_with("add") || e.starts_with("update")));
        // for real
        let r = arena_push(&ctx(base, &ARENA_SECRETS, false), &asm, &lines()).await.unwrap();
        assert_eq!(r["assembly"]["working_revision"], "GASM-W");
        assert_eq!(r["lines"][1]["action"], "created");
        assert_eq!(r["lines"][0]["bom"], "updated");
        assert_eq!(r["lines"][1]["bom"], "added");
        let log = log.lock().unwrap();
        assert!(log.contains(&"create 200-0001".to_string()), "{log:?}");
        assert!(log.contains(&"update GASM-W L1 2.0 R1,R2".to_string()), "{log:?}");
        assert!(log.contains(&"add GASM-W GNEW 1.0 U1".to_string()), "{log:?}");
    }

    #[tokio::test]
    async fn arena_names_a_missing_secret() {
        let e = arena_push(&ctx("http://127.0.0.1:9".into(), &[("ARENA_EMAIL", "a@b.c")], true), &Assembly::default(), &lines()).await.unwrap_err();
        assert!(e.to_string().contains("ARENA_PASSWORD"), "{e}");
    }

    /// A stand-in Duro GraphQL endpoint: introspection, the components connection, create and update.
    fn fake_duro(log: Log) -> Router {
        Router::new().route("/graphql", post(move |headers: axum::http::HeaderMap, Json(b): Json<Value>| {
            let log = log.clone();
            async move {
                assert_eq!(headers.get("apiToken").unwrap(), "T");
                let q = b["query"].as_str().unwrap_or("");
                let field = |n: &str, t: &str| json!({ "name": n, "type": { "name": t, "kind": "SCALAR" } });
                let list = |n: &str, t: &str| json!({ "name": n, "type": { "name": null, "kind": "LIST", "ofType": { "name": t, "kind": "INPUT_OBJECT" } } });
                if q.contains("__type") {
                    let fields = match b["variables"]["n"].as_str().unwrap() {
                        "CreateComponentInput" => vec![field("name", "String"), field("category", "String"), field("libraryId", "ID"), field("description", "String")],
                        "UpdateComponentInput" => vec![field("id", "ID"), list("children", "ChildInput")],
                        "ChildInput" => vec![field("component", "ID"), field("quantity", "Float"), field("refDes", "String"), field("itemNumber", "Int")],
                        _ => vec![],
                    };
                    return Json(json!({ "data": { "__type": { "inputFields": fields } } }));
                }
                if q.contains("components(") {
                    return Json(json!({ "data": { "components": { "connection": { "pageInfo": { "hasNextPage": false }, "edges": [{ "node": { "id": "C100", "name": "10k RC0402FR-0710KL", "cpn": { "displayValue": "100-0001" } } }] } } } }));
                }
                if q.contains("createComponent") {
                    log.lock().unwrap().push(format!("create {} {}", b["variables"]["input"]["name"].as_str().unwrap(), b["variables"]["input"]["category"].as_str().unwrap()));
                    return Json(json!({ "data": { "createComponent": { "id": format!("N{}", log.lock().unwrap().len()), "name": "x" } } }));
                }
                if q.contains("updateComponent") {
                    log.lock().unwrap().push(format!("children {}", b["variables"]["input"]["children"]));
                    return Json(json!({ "data": { "updateComponent": { "id": b["variables"]["input"]["id"], "name": "asm" } } }));
                }
                Json(json!({ "errors": [{ "message": "unknown" }] }))
            }
        }))
    }

    #[tokio::test]
    async fn duro_creates_parts_and_sets_the_children_its_schema_takes() {
        let log: Log = Arc::default();
        let base = format!("{}/graphql", serve(fake_duro(log.clone())).await);
        let asm = Assembly { number: "PCBA-1".into(), name: "Main board".into(), ..Default::default() };
        let r = duro_push(&ctx(base, &[("DURO_API_TOKEN", "T")], false), &asm, &lines()).await.unwrap();
        assert_eq!(r["lines"][0]["action"], "found");
        assert_eq!(r["lines"][1]["action"], "created");
        assert_eq!(r["assembly"]["children"], 2);
        let log = log.lock().unwrap();
        assert!(log.iter().any(|e| e == "create RP2040 RP2040 Integrated Circuit"), "{log:?}");
        assert!(log.iter().any(|e| e.starts_with("create Main board PCBA")), "{log:?}");
        let ch = log.iter().find(|e| e.starts_with("children")).unwrap();
        assert!(ch.contains("\"component\":\"C100\"") && ch.contains("\"refDes\":\"R1,R2\"") && ch.contains("\"quantity\":2.0"), "{ch}");
    }
}
