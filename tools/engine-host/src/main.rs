//! junction-engine-host: Junction's KiCad engine modules (the same .wasm files the web editor runs) on the desktop.
//!
//!   junction-engine-host run --bundle <dir> --engine board|schematic [--bundled] [--abi N]
//!                            [--allow-read <dir>]... [--allow-write <dir>]... [--cache <dir>] [--verbose]
//!   junction-engine-host run --module <x.wasm> [--js <x.js>] ...
//!       One JSON request per line on stdin, one line of answer on stdout: the native twins' protocol
//!       (pcbnew/wasm_engine/engine_main.cpp main()), plus the host's own requests (fs_*, host, reset).
//!   junction-engine-host verify <bundle> [--bundled]
//!   junction-engine-host selftest <bundle> [--bundled] [--abi N] [--sch-abi N] [--cache <dir>]
//!   junction-engine-host manifest <dir> --version <name> [--built <ISO time>]
//!   junction-engine-host sign <dir> --key-file <file>      (or JX_ENGINE_SIGNING_KEY)
//!   junction-engine-host keygen
//!   junction-engine-host verify-update <dir> [--platform macos|windows|linux]
//!       Checks a downloaded desktop release (update.rs): update.json, update.sig and the file they name.
//!   junction-engine-host prepare-update <dir> --platform P --target T
//!   junction-engine-host install-update <folder of all updates> --platform P --target T --version V
//!                        [--wait-pid PID] [--relaunch] [--window HWND] [--wait-limit <s>] [--patience <s>]
//!   junction-engine-host update-busy --platform P --target T [--except-pid PID]...
//!       Gets such a release ready, puts it in place of the copy of Junction at T, and says what is open (install.rs).
//!   junction-engine-host describe-update <file> --platform P --version V --url U
//!   junction-engine-host sign-update <dir> --key-file <file>      (or JX_ENGINE_SIGNING_KEY)
//!       What the server does for a release, for tests.
//!
//!   The verify and update verbs also trust every --trust-key K (tests only).
//!
//! The engine never sees the computer's disk.  Its files live in memory (vfs.rs); the host copies files in
//! (fs_put / fs_import) only from folders named with --allow-read, and copies results out (fs_export) only into
//! folders named with --allow-write.  Neither may be a drive's root or the home folder itself.  Run as root, the host
//! takes no --allow-write at all.

mod asmconst;
mod bundle;
mod emhost;
mod install;
mod procs;
mod update;
mod vfs;

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use emhost::{Answer, Arg, Instance, Limits, Ret};
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

struct Opts {
    module: Option<PathBuf>,
    js: Option<PathBuf>,
    bundle: Option<PathBuf>,
    engine: String,
    bundled: bool,
    abi: Option<u32>,
    sch_abi: Option<u32>,
    allow_read: Vec<PathBuf>,
    allow_write: Vec<PathBuf>,
    cache: Option<PathBuf>,
    verbose: bool,
    trust: Vec<String>,
    memory_mb: usize,
    version: Option<String>,
    built: Option<String>,
    key_file: Option<PathBuf>,
    platform: Option<String>,
    target: Option<PathBuf>,
    url: String,
    wait_pid: Option<u32>,
    except_pid: Vec<u32>,
    relaunch: bool,
    window: isize,
    wait_limit: u64,
    patience: u64,
    positional: Vec<String>,
}

fn parse(args: &[String]) -> Result<Opts> {
    let mut o = Opts { module: None, js: None, bundle: None, engine: "board".into(), bundled: false, abi: None, sch_abi: None, allow_read: vec![], allow_write: vec![], cache: None, verbose: false, trust: vec![], memory_mb: 3584, version: None, built: None, key_file: None, platform: None, target: None, url: String::new(), wait_pid: None, except_pid: vec![], relaunch: false, window: 0, wait_limit: 600, patience: 15, positional: vec![] };
    let mut i = 0;
    let val = |i: &mut usize| -> Result<String> {
        *i += 1;
        args.get(*i).cloned().ok_or_else(|| anyhow!("{} needs a value", args[*i - 1]))
    };
    while i < args.len() {
        match args[i].as_str() {
            "--module" => o.module = Some(val(&mut i)?.into()),
            "--js" => o.js = Some(val(&mut i)?.into()),
            "--bundle" => o.bundle = Some(val(&mut i)?.into()),
            "--engine" => o.engine = val(&mut i)?,
            "--bundled" => o.bundled = true,
            "--abi" => o.abi = Some(val(&mut i)?.parse()?),
            "--sch-abi" => o.sch_abi = Some(val(&mut i)?.parse()?),
            "--allow-read" => o.allow_read.push(val(&mut i)?.into()),
            "--allow-write" => o.allow_write.push(val(&mut i)?.into()),
            "--cache" => o.cache = Some(val(&mut i)?.into()),
            "--verbose" => o.verbose = true,
            "--trust-key" => o.trust.push(val(&mut i)?),
            "--memory-mb" => o.memory_mb = val(&mut i)?.parse()?,
            "--version" => o.version = Some(val(&mut i)?),
            "--built" => o.built = Some(val(&mut i)?),
            "--key-file" => o.key_file = Some(val(&mut i)?.into()),
            "--platform" => o.platform = Some(val(&mut i)?),
            "--target" => o.target = Some(val(&mut i)?.into()),
            "--url" => o.url = val(&mut i)?,
            "--wait-pid" => o.wait_pid = Some(val(&mut i)?.parse()?),
            "--except-pid" => o.except_pid.push(val(&mut i)?.parse()?),
            "--relaunch" => o.relaunch = true,
            "--window" => o.window = val(&mut i)?.parse()?,
            "--wait-limit" => o.wait_limit = val(&mut i)?.parse()?,
            "--patience" => o.patience = val(&mut i)?.parse()?,
            x if x.starts_with("--") => bail!("unknown option {x}"),
            x => o.positional.push(x.to_string()),
        }
        i += 1;
    }
    Ok(o)
}

// ---------------------------------------------------------------- the folders the host may read and write

fn is_root_or_home(p: &Path) -> bool {
    if p.parent().is_none() {
        return true;
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from);
    if let Some(h) = home.and_then(|h| h.canonicalize().ok()) {
        if h == p {
            return true;
        }
    }
    false
}

#[cfg(unix)]
fn running_as_root() -> bool {
    unsafe { libc::geteuid() == 0 }
}
#[cfg(not(unix))]
fn running_as_root() -> bool {
    false
}

fn allowed_roots(dirs: &[PathBuf], write: bool) -> Result<Vec<PathBuf>> {
    let mut out = Vec::new();
    for d in dirs {
        let c = d.canonicalize().with_context(|| format!("{} does not exist", d.display()))?;
        if !c.is_dir() {
            bail!("{} is not a folder", c.display());
        }
        if is_root_or_home(&c) {
            bail!("{} is a drive's root or the home folder; give the engine a folder inside it", c.display());
        }
        if write && running_as_root() && std::env::var("JX_HOST_ALLOW_ROOT").as_deref() != Ok("1") {
            bail!("the engine host does not write files when it runs as root");
        }
        out.push(c);
    }
    Ok(out)
}

fn inside(roots: &[PathBuf], p: &Path) -> bool {
    roots.iter().any(|r| p.starts_with(r))
}

/// A file or folder the host may read: it exists, and its real path is inside a --allow-read folder.
fn readable(roots: &[PathBuf], p: &str) -> Result<PathBuf> {
    let c = Path::new(p).canonicalize().with_context(|| format!("{p} does not exist"))?;
    if !inside(roots, &c) {
        bail!("{p} is outside the folders the engine may read");
    }
    Ok(c)
}

/// The real folder a result goes to: an existing folder inside a --allow-write folder.
fn writable_dir(roots: &[PathBuf], p: &str) -> Result<PathBuf> {
    let c = Path::new(p).canonicalize().with_context(|| format!("{p} does not exist"))?;
    if !c.is_dir() {
        bail!("{p} is not a folder");
    }
    if !inside(roots, &c) {
        bail!("{p} is outside the folders the engine may write");
    }
    Ok(c)
}

/// One name of a path the engine made; nothing that climbs out or starts again from a root.
fn safe_rel(rel: &str) -> Result<Vec<&str>> {
    let parts: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
    for p in &parts {
        if *p == "." || *p == ".." || p.contains('\\') || p.contains(':') || p.contains('\0') {
            bail!("the engine made a file named {rel:?}, which is not written");
        }
    }
    Ok(parts)
}

/// Copies the engine's folder `from` into the real folder `to`: makes folders and writes files, never removes
/// anything, never follows a link.
fn export_tree(inst: &Instance, roots: &[PathBuf], from: &str, to: &str) -> Result<Value> {
    let base = writable_dir(roots, to)?;
    let vfs = &inst.store.data().vfs;
    let mut written = Vec::new();
    let single = vfs.lookup(from, true).map(|id| !vfs.is_dir(id)).unwrap_or(false);
    let entries: Vec<(String, u64)> = if single {
        let id = vfs.lookup(from, true).map_err(|e| anyhow!("errno {e}"))?;
        vec![(vfs.absolute(from).rsplit('/').next().unwrap_or("file").to_string(), id)]
    } else {
        vfs.walk(from).map_err(|e| anyhow!("{from}: errno {e}"))?
    };
    for (rel, id) in entries {
        let parts = safe_rel(&rel)?;
        let mut cur = base.clone();
        let is_dir = rel.ends_with('/');
        let dirs = if is_dir { &parts[..] } else { &parts[..parts.len().saturating_sub(1)] };
        for d in dirs {
            cur.push(d);
            match std::fs::symlink_metadata(&cur) {
                Ok(md) if md.file_type().is_symlink() => bail!("{} is a link; nothing is written through it", cur.display()),
                Ok(md) if md.is_dir() => {}
                Ok(_) => bail!("{} is a file, not a folder", cur.display()),
                Err(_) => std::fs::create_dir(&cur).with_context(|| format!("making {}", cur.display()))?,
            }
        }
        if is_dir {
            continue;
        }
        cur.push(parts.last().ok_or_else(|| anyhow!("empty name"))?);
        if let Ok(md) = std::fs::symlink_metadata(&cur) {
            if md.file_type().is_symlink() || md.is_dir() {
                bail!("{} is a link or a folder; it is not overwritten", cur.display());
            }
        }
        let bytes = vfs.file_bytes(id).map_err(|e| anyhow!("errno {e}"))?;
        std::fs::write(&cur, bytes).with_context(|| format!("writing {}", cur.display()))?;
        written.push(rel);
    }
    Ok(json!({ "ok": true, "files": written }))
}

fn import_tree(inst: &mut Instance, roots: &[PathBuf], from: &str, to: &str) -> Result<Value> {
    let src = readable(roots, from)?;
    let mut n = 0;
    fn walk(inst: &mut Instance, roots: &[PathBuf], dir: &Path, guest: &str, n: &mut usize) -> Result<()> {
        let mut names: Vec<_> = std::fs::read_dir(dir)?.flatten().collect();
        names.sort_by_key(|e| e.file_name());
        for e in names {
            let name = e.file_name().to_string_lossy().into_owned();
            let md = std::fs::symlink_metadata(e.path())?;
            let g = format!("{guest}/{name}");
            if md.file_type().is_symlink() {
                // a link is followed only when it lands inside a readable folder
                let Ok(real) = e.path().canonicalize() else { continue };
                if !inside(roots, &real) {
                    continue;
                }
                if real.is_dir() {
                    walk(inst, roots, &real, &g, n)?;
                } else {
                    inst.store.data_mut().vfs.write_file(&g, &std::fs::read(&real)?).map_err(|e| anyhow!("errno {e}"))?;
                    *n += 1;
                }
            } else if md.is_dir() {
                inst.store.data_mut().vfs.mkdir_tree(&g).map_err(|e| anyhow!("errno {e}"))?;
                walk(inst, roots, &e.path(), &g, n)?;
            } else if md.is_file() {
                inst.store.data_mut().vfs.write_file(&g, &std::fs::read(e.path())?).map_err(|e| anyhow!("errno {e}"))?;
                *n += 1;
            }
        }
        Ok(())
    }
    if src.is_dir() {
        inst.store.data_mut().vfs.mkdir_tree(to).map_err(|e| anyhow!("errno {e}"))?;
        walk(inst, roots, &src, &inst.store.data().vfs.absolute(to), &mut n)?;
    } else {
        inst.store.data_mut().vfs.write_file(to, &std::fs::read(&src)?).map_err(|e| anyhow!("errno {e}"))?;
        n = 1;
    }
    Ok(json!({ "ok": true, "files": n }))
}

// ---------------------------------------------------------------- the engine module of this process

struct Engine {
    engine: wasmtime::Engine,
    module: wasmtime::Module,
    js: Option<String>,
    name: String,
    verbose: bool,
    limits: Limits,
    inst: Option<Instance>,
    abi: Option<u32>,
    pub version: Value,
    ticker_started: bool,
}

impl Engine {
    fn open(wasm: &Path, js: Option<&Path>, cache: Option<&Path>, verbose: bool, memory_mb: usize, abi: Option<u32>) -> Result<Engine> {
        let engine = emhost::engine()?;
        let module = emhost::load_module(&engine, wasm, cache)?;
        let js = match js {
            Some(p) => Some(std::fs::read_to_string(p).with_context(|| format!("reading {}", p.display()))?),
            None => None,
        };
        let name = wasm.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        Ok(Engine { engine, module, js, name, verbose, limits: Limits { memory_bytes: memory_mb << 20 }, inst: None, abi, version: Value::Null, ticker_started: false })
    }

    /// The running module, started (and its jx_init run) when there is none.
    fn inst(&mut self) -> Result<&mut Instance> {
        if self.inst.is_none() {
            if !self.ticker_started {
                // the clock that lets a call be stopped after its time limit
                let e = self.engine.clone();
                std::thread::spawn(move || loop {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                    e.increment_epoch();
                });
                self.ticker_started = true;
            }
            let mut i = Instance::new(&self.engine, &self.module, self.js.as_deref(), &self.name, self.verbose, &self.limits)?;
            for d in ["/work", "/fonts", "/out"] {
                i.store.data_mut().vfs.mkdir_tree(d).ok();
            }
            match i.ccall("jx_init", &[Arg::Num(1.0)], Ret::Num)? {
                Answer::Num(v) if v != 0.0 => {}
                _ => bail!("the engine did not start"),
            }
            if let Answer::Str(v) = i.ccall("jx_version", &[], Ret::Str)? {
                self.version = serde_json::from_str(&v).unwrap_or(Value::Null);
            }
            let abi = self.version.get("abi").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
            if let Some(want) = self.abi {
                if abi != want {
                    bail!("the engine speaks interface {abi}; this desktop speaks {want}");
                }
            }
            self.inst = Some(i);
        }
        Ok(self.inst.as_mut().unwrap())
    }
}

fn s(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// One request: the twin's functions, a raw call, or the host's own.
fn handle(e: &mut Engine, read: &[PathBuf], write: &[PathBuf], cmd: &Value) -> Result<String> {
    let f = cmd.get("fn").and_then(|v| v.as_str()).unwrap_or("");
    let path = cmd.get("path").map(s).unwrap_or_default();
    let obj = |k: &str| cmd.get(k).cloned().unwrap_or_else(|| json!({})).to_string();
    let arr = |k: &str| cmd.get(k).cloned().unwrap_or_else(|| json!([])).to_string();
    let n = |k: &str, d: f64| cmd.get(k).and_then(|v| v.as_f64().or_else(|| v.as_bool().map(|b| b as i32 as f64))).unwrap_or(d);
    if let Some(ms) = cmd.get("timeout_ms").and_then(|v| v.as_u64()) {
        let i = e.inst()?;
        i.store.set_epoch_deadline(ms.div_ceil(10).max(1));
    } else if let Some(i) = e.inst.as_mut() {
        i.store.set_epoch_deadline(u64::MAX / 2);
    }
    let str_call = |e: &mut Engine, name: &str, args: Vec<Arg>| -> Result<String> {
        match e.inst()?.ccall(name, &args, Ret::Str)? {
            Answer::Str(s) => Ok(s),
            _ => Ok(String::new()),
        }
    };
    let num_call = |e: &mut Engine, name: &str, args: Vec<Arg>| -> Result<String> {
        match e.inst()?.ccall(name, &args, Ret::Num)? {
            Answer::Num(v) => Ok(format!("{}", v as i64)),
            _ => Ok("0".into()),
        }
    };
    Ok(match f {
        // ---- the twins' protocol
        "load" => num_call(e, "jx_load", vec![Arg::Str(path)])?,
        "apply" => str_call(e, "jx_apply", vec![Arg::Str(arr("changes"))])?,
        "route" => str_call(e, "jx_route", vec![Arg::Str(obj("cmd"))])?,
        "ratsnest" => str_call(e, "jx_ratsnest", vec![])?,
        "drag_ratsnest" => str_call(e, "jx_drag_ratsnest", vec![Arg::Str(obj("request"))])?,
        "teardrops" => str_call(e, "jx_teardrops", vec![Arg::Str(obj("request"))])?,
        "counts" => str_call(e, "jx_counts", vec![])?,
        "version" => str_call(e, "jx_version", vec![])?,
        "fill" => str_call(e, "jx_fill", vec![Arg::Num(n("teardrops", 1.0))])?,
        "zone_changes" => str_call(e, "jx_zone_changes", vec![])?,
        "markers" => str_call(e, "jx_markers", vec![])?,
        "drc" => str_call(e, "jx_drc", vec![Arg::Str(path), Arg::Num(n("allTrackErrors", 0.0)), Arg::Num(n("units", 0.0))])?,
        "save" => num_call(e, "jx_save", vec![Arg::Str(path)])?,
        "netlist" => str_call(e, "jx_netlist", vec![Arg::Str(obj("request"))])?,
        "job" => str_call(e, "jx_job", vec![Arg::Str(obj("request"))])?,
        "item" => json!({ "sexpr": str_call(e, "jx_item", vec![Arg::Str(cmd.get("id").map(s).unwrap_or_default())])? }).to_string(),
        "conn" => str_call(e, "jx_conn", vec![Arg::Str(cmd.get("id").map(s).unwrap_or_default())])?,
        "fonts_changed" => {
            e.inst()?.ccall("jx_fonts_changed", &[], Ret::Void)?;
            "{\"ok\":true}".into()
        }
        "call" => {
            let name = cmd.get("name").map(s).unwrap_or_default();
            if !name.starts_with("jx_") {
                bail!("only the engine's jx_ functions can be called");
            }
            let args = cmd.get("args").and_then(|v| v.as_array()).cloned().unwrap_or_default().iter().map(|a| match a {
                Value::Number(x) => Arg::Num(x.as_f64().unwrap_or(0.0)),
                Value::Bool(b) => Arg::Num(*b as i32 as f64),
                other => Arg::Str(s(other)),
            }).collect::<Vec<_>>();
            let ret = match cmd.get("ret").and_then(|v| v.as_str()).unwrap_or("string") {
                "number" => Ret::Num,
                "void" => Ret::Void,
                _ => Ret::Str,
            };
            match e.inst()?.ccall(&name, &args, ret)? {
                Answer::Str(x) => json!({ "ok": true, "value": x }).to_string(),
                Answer::Num(x) => json!({ "ok": true, "value": x }).to_string(),
                Answer::None => json!({ "ok": true }).to_string(),
            }
        }
        // ---- the host's own
        "fs_put" => {
            let data = if let Some(t) = cmd.get("text").and_then(|v| v.as_str()) {
                t.as_bytes().to_vec()
            } else if let Some(b) = cmd.get("b64").and_then(|v| v.as_str()) {
                base64::engine::general_purpose::STANDARD.decode(b)?
            } else if let Some(from) = cmd.get("from").and_then(|v| v.as_str()) {
                std::fs::read(readable(read, from)?)?
            } else {
                bail!("fs_put takes text, b64 or from");
            };
            e.inst()?.store.data_mut().vfs.write_file(&path, &data).map_err(|x| anyhow!("{path}: errno {x}"))?;
            json!({ "ok": true, "bytes": data.len() }).to_string()
        }
        "fs_get" => {
            let b = e.inst()?.store.data().vfs.read_file(&path).map_err(|x| anyhow!("{path}: errno {x}"))?;
            if cmd.get("b64").and_then(|v| v.as_bool()).unwrap_or(false) {
                json!({ "ok": true, "b64": base64::engine::general_purpose::STANDARD.encode(&b) }).to_string()
            } else {
                json!({ "ok": true, "text": String::from_utf8_lossy(&b) }).to_string()
            }
        }
        "fs_list" => {
            let v = &e.inst()?.store.data().vfs;
            let files = v.walk(&path).map_err(|x| anyhow!("{path}: errno {x}"))?.into_iter().map(|(r, id)| json!({ "path": r, "size": v.stat(id).size })).collect::<Vec<_>>();
            json!({ "ok": true, "files": files }).to_string()
        }
        "fs_mkdir" => {
            e.inst()?.store.data_mut().vfs.mkdir_tree(&path).map_err(|x| anyhow!("{path}: errno {x}"))?;
            "{\"ok\":true}".into()
        }
        "fs_rm" => {
            let v = &mut e.inst()?.store.data_mut().vfs;
            match v.remove_tree(&path) {
                Ok(()) | Err(vfs::ENOENT) => "{\"ok\":true}".into(),
                Err(x) => bail!("{path}: errno {x}"),
            }
        }
        "fs_import" => {
            let from = cmd.get("from").map(s).unwrap_or_default();
            import_tree(e.inst()?, read, &from, &path)?.to_string()
        }
        "fs_export" => {
            let to = cmd.get("to").map(s).unwrap_or_default();
            let i = e.inst()?;
            export_tree(i, write, &path, &to)?.to_string()
        }
        "host" => {
            let mem = e.inst.as_ref().map(|i| i.memory_bytes()).unwrap_or(0);
            json!({ "ok": true, "host": env!("CARGO_PKG_VERSION"), "runtime": "wasmtime 51", "engine": e.name, "version": e.version, "memory": mem, "running": e.inst.is_some() }).to_string()
        }
        "reset" => {
            e.inst = None;
            e.inst()?;
            "{\"ok\":true}".into()
        }
        _ => "{\"error\":\"unknown fn\"}".into(),
    })
}

fn files_of(o: &Opts) -> Result<(PathBuf, Option<PathBuf>)> {
    if let Some(b) = &o.bundle {
        let stem = if o.engine == "schematic" || o.engine == "sch" { bundle::SCHEMATIC } else { bundle::BOARD };
        let js = b.join(format!("{stem}.js"));
        return Ok((b.join(format!("{stem}.wasm")), js.is_file().then_some(js)));
    }
    let m = o.module.clone().ok_or_else(|| anyhow!("run needs --bundle or --module"))?;
    Ok((m.clone(), o.js.clone().or_else(|| {
        let j = m.with_extension("js");
        j.is_file().then_some(j)
    })))
}

fn run(o: &Opts) -> Result<()> {
    let read = allowed_roots(&o.allow_read, false)?;
    let write = allowed_roots(&o.allow_write, true)?;
    if let Some(b) = &o.bundle {
        bundle::verify(b, !o.bundled, &o.trust)?;
    }
    let (wasm, js) = files_of(o)?;
    let mut e = Engine::open(&wasm, js.as_deref(), o.cache.as_deref(), o.verbose, o.memory_mb, o.abi)?;
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let t = Instant::now();
        let answer = match serde_json::from_str::<Value>(&line) {
            Err(x) => json!({ "error": format!("not JSON: {x}") }).to_string(),
            Ok(cmd) => match handle(&mut e, &read, &write, &cmd) {
                Ok(a) => a,
                Err(x) => {
                    let msg = emhost::describe(&x);
                    let stopped = x.downcast_ref::<emhost::Stopped>().is_some() || x.downcast_ref::<wasmtime::Trap>().is_some() || msg.contains("exception");
                    if stopped {
                        // the module's state is gone with the call; the next request starts a fresh one
                        e.inst = None;
                    }
                    json!({ "error": msg, "stopped": stopped }).to_string()
                }
            },
        };
        if o.verbose {
            eprintln!("[host] {} {:.1} ms", line.chars().take(60).collect::<String>(), t.elapsed().as_secs_f64() * 1000.0);
        }
        writeln!(out, "{answer}")?;
        out.flush()?;
    }
    Ok(())
}

/// A board small enough to load in a moment, with one rule violation DRC must find (a track running over the board's
/// edge), to prove a bundle's board engine works before the desktop switches to it.
const SELFTEST_BOARD: &str = r#"(kicad_pcb (version 20240108) (generator "selftest") (generator_version "9.0")
  (general (thickness 1.6) (legacy_teardrops no))
  (paper "A4")
  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
  (setup (pad_to_mask_clearance 0))
  (net 0 "") (net 1 "A")
  (gr_rect (start 0 0) (end 20 20) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts") (uuid "6f1a7c55-0001-4000-8000-000000000001"))
  (segment (start 5 10) (end 25 10) (width 0.25) (layer "F.Cu") (net 1) (uuid "6f1a7c55-0001-4000-8000-000000000002"))
)
"#;

fn selftest(o: &Opts) -> Result<Value> {
    let dir = PathBuf::from(o.positional.get(1).ok_or_else(|| anyhow!("selftest <bundle>"))?);
    let m = bundle::verify(&dir, !o.bundled, &o.trust)?;
    let mut report = json!({ "ok": false, "version": m.version, "abi": m.abi, "sch_abi": m.sch_abi });
    let t = Instant::now();
    let mut b = Engine::open(&dir.join(format!("{}.wasm", bundle::BOARD)), Some(dir.join(format!("{}.js", bundle::BOARD))).filter(|p| p.is_file()).as_deref(), o.cache.as_deref(), o.verbose, o.memory_mb, o.abi)?;
    b.inst()?;
    report["board_start_ms"] = json!(t.elapsed().as_millis());
    let none: Vec<PathBuf> = vec![];
    let ask = |e: &mut Engine, v: Value| -> Result<String> { handle(e, &none, &none, &v) };
    ask(&mut b, json!({ "fn": "fs_put", "path": "/work/selftest.kicad_pcb", "text": SELFTEST_BOARD }))?;
    ask(&mut b, json!({ "fn": "fs_put", "path": "/work/selftest.kicad_pro", "text": "{}" }))?;
    if ask(&mut b, json!({ "fn": "load", "path": "/work/selftest.kicad_pcb" }))? != "1" {
        bail!("the board engine could not read a board");
    }
    let drc: Value = serde_json::from_str(&ask(&mut b, json!({ "fn": "drc", "path": "/work/drc.json" }))?)?;
    if drc.get("errors").and_then(|v| v.as_u64()).unwrap_or(0) == 0 {
        bail!("the board engine's DRC missed a track over the board's edge: {drc}");
    }
    report["board"] = b.version.clone();
    let t = Instant::now();
    let mut s = Engine::open(&dir.join(format!("{}.wasm", bundle::SCHEMATIC)), Some(dir.join(format!("{}.js", bundle::SCHEMATIC))).filter(|p| p.is_file()).as_deref(), o.cache.as_deref(), o.verbose, o.memory_mb, o.sch_abi)?;
    s.inst()?;
    report["schematic_start_ms"] = json!(t.elapsed().as_millis());
    report["schematic"] = s.version.clone();
    let bv = report["board"]["abi"].as_u64().unwrap_or(0) as u32;
    let sv = report["schematic"]["abi"].as_u64().unwrap_or(0) as u32;
    if bv != m.abi || sv != m.sch_abi {
        bail!("the manifest says interfaces {}/{} but the engines answer {bv}/{sv}", m.abi, m.sch_abi);
    }
    report["ok"] = json!(true);
    Ok(report)
}

/// The verbs that install a desktop release; None: not one of them.  They need no engine, and no thread but this one.
fn update_verb(verb: &str, o: &Opts) -> Option<Result<i32>> {
    let first = || o.positional.get(1).map(PathBuf::from).ok_or_else(|| anyhow!("{verb} needs a folder"));
    let platform = || o.platform.as_deref().ok_or_else(|| anyhow!("{verb} needs --platform"));
    let target = || o.target.as_deref().ok_or_else(|| anyhow!("{verb} needs --target"));
    let version = || o.version.clone().ok_or_else(|| anyhow!("{verb} needs --version"));
    let keys = || -> Vec<String> { bundle::built_in_keys().into_iter().chain(o.trust.iter().cloned()).collect() };
    // whoever started this may have stopped reading
    let say = |line: String| std::io::stdout().write_all(format!("{line}\n").as_bytes()).ok();
    let run = || -> Result<i32> {
        Ok(match verb {
            "prepare-update" => {
                let v = install::prepare(&first()?, platform()?, target()?, &keys(), !o.trust.is_empty());
                say(v.to_string());
                (v["ok"] != true) as i32
            }
            "install-update" => install::install(&install::Install {
                dir: first()?,
                platform: platform()?.into(),
                target: target()?.into(),
                version: version()?,
                pid: o.wait_pid,
                relaunch: o.relaunch,
                window: o.window,
                keys: keys(),
                test: !o.trust.is_empty(),
                limit: Duration::from_secs(o.wait_limit),
                patience: Duration::from_secs(o.patience),
            }),
            "update-busy" => {
                let (lines, code) = install::busy(platform()?, target()?, &o.except_pid).map_err(|e| anyhow!(e))?;
                lines.into_iter().for_each(|l| {
                    say(l);
                });
                code
            }
            "describe-update" => {
                say(serde_json::to_string(&update::describe(&first()?, &version()?, platform()?, &o.url)?)?);
                0
            }
            _ => {
                let public = update::sign(&first()?, &signing_key(o)?)?;
                say(json!({ "ok": true, "public": public }).to_string());
                0
            }
        })
    };
    ["prepare-update", "install-update", "update-busy", "describe-update", "sign-update"].contains(&verb).then(run)
}

fn signing_key(o: &Opts) -> Result<String> {
    match &o.key_file {
        Some(f) => Ok(std::fs::read_to_string(f)?),
        None => std::env::var("JX_ENGINE_SIGNING_KEY").map_err(|_| anyhow!("sign needs --key-file or JX_ENGINE_SIGNING_KEY")),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let o = match parse(&args) {
        Ok(o) => o,
        Err(e) => {
            eprintln!("{e:#}");
            std::process::exit(2);
        }
    };
    let verb = o.positional.first().cloned().unwrap_or_default();
    if let Some(r) = update_verb(&verb, &o) {
        std::process::exit(r.unwrap_or_else(|e| {
            let _ = writeln!(std::io::stderr(), "{e:#}");
            2
        }));
    }
    // Engines run deep (KiCad's parsers and the router recurse); give them a stack to match a browser's.
    let r = std::thread::Builder::new().stack_size(512 << 20).spawn(move || -> Result<()> {
        match verb.as_str() {
            "run" => run(&o),
            "verify" => {
                let dir = PathBuf::from(o.positional.get(1).ok_or_else(|| anyhow!("verify <bundle>"))?);
                match bundle::verify(&dir, !o.bundled, &o.trust) {
                    Ok(m) => println!("{}", json!({ "ok": true, "version": m.version, "abi": m.abi, "sch_abi": m.sch_abi })),
                    Err(e) => {
                        println!("{}", json!({ "ok": false, "error": format!("{e:#}") }));
                        std::process::exit(1);
                    }
                }
                Ok(())
            }
            "selftest" => match selftest(&o) {
                Ok(r) => {
                    println!("{r}");
                    Ok(())
                }
                Err(e) => {
                    println!("{}", json!({ "ok": false, "error": emhost::describe(&e) }));
                    std::process::exit(1);
                }
            },
            "manifest" => {
                let dir = PathBuf::from(o.positional.get(1).ok_or_else(|| anyhow!("manifest <dir> --version <name>"))?);
                let version = o.version.clone().ok_or_else(|| anyhow!("manifest needs --version"))?;
                // the interfaces are what the engines themselves answer
                let mut b = Engine::open(&dir.join(format!("{}.wasm", bundle::BOARD)), None, o.cache.as_deref(), false, o.memory_mb, None)?;
                b.inst()?;
                let mut s = Engine::open(&dir.join(format!("{}.wasm", bundle::SCHEMATIC)), None, o.cache.as_deref(), false, o.memory_mb, None)?;
                s.inst()?;
                let abi = b.version["abi"].as_u64().unwrap_or(0) as u32;
                let sch = s.version["abi"].as_u64().unwrap_or(0) as u32;
                let kicad = b.version["kicad"].as_str().unwrap_or("").to_string();
                let built = o.built.clone().unwrap_or_else(|| chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string());
                let m = bundle::write_manifest(&dir, &version, abi, sch, &kicad, &built)?;
                println!("{}", serde_json::to_string(&m)?);
                Ok(())
            }
            "sign" => {
                let dir = PathBuf::from(o.positional.get(1).ok_or_else(|| anyhow!("sign <dir>"))?);
                let public = bundle::sign(&dir, &signing_key(&o)?)?;
                println!("{}", json!({ "ok": true, "public": public }));
                Ok(())
            }
            "verify-update" => {
                let dir = PathBuf::from(o.positional.get(1).ok_or_else(|| anyhow!("verify-update <dir>"))?);
                let keys: Vec<String> = bundle::built_in_keys().into_iter().chain(o.trust.iter().cloned()).collect();
                match update::verify(&dir, &keys, o.platform.as_deref()) {
                    Ok(m) => println!("{}", json!({ "ok": true, "version": m.version, "file": m.file })),
                    Err(e) => {
                        println!("{}", json!({ "ok": false, "error": format!("{e:#}") }));
                        std::process::exit(1);
                    }
                }
                Ok(())
            }
            "keygen" => {
                let (secret, public) = bundle::keygen();
                println!("{}", json!({ "secret": secret, "public": public }));
                Ok(())
            }
            _ => {
                eprintln!("usage: junction-engine-host run|verify|selftest|manifest|sign|keygen|verify-update|prepare-update|install-update|update-busy|describe-update|sign-update ... (see the top of src/main.rs)");
                std::process::exit(2);
            }
        }
    });
    match r.map(|h| h.join()) {
        Ok(Ok(Ok(()))) => {}
        Ok(Ok(Err(e))) => {
            eprintln!("{}", emhost::describe(&e));
            std::process::exit(1);
        }
        _ => {
            eprintln!("the engine host failed to start");
            std::process::exit(1);
        }
    }
}
