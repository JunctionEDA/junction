//! Runs the update verbs of the real program against small stand-ins for Junction, on macOS, Linux and Windows:
//! `cargo test --release --test update [part of a name]`.
//!
//! This one program plays every part.  A release is made of copies of it: `Junction`, `pcbnew` and `kicad-cli` in a
//! folder, a tarball (Linux) or a signed app in a disk image (macOS), and on Windows the installer itself.  A copy knows what
//! to be by its file's name (`stand_in`), and leaves a note of how it was started in the scratch folder of its test.

use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const HOST: &str = env!("CARGO_BIN_EXE_junction-engine-host");
const PLATFORM: &str = if cfg!(target_os = "macos") { "macos" } else if cfg!(windows) { "windows" } else { "linux" };
const EXE: &str = std::env::consts::EXE_SUFFIX;
const MARK: &str = ".jx-scratch";

// ---------------------------------------------------------------- the stand-ins

fn stand_in(name: &str) {
    let exe = std::env::current_exe().unwrap();
    let mark = exe.ancestors().map(|d| d.join(MARK)).find(|m| m.is_file()).expect("not in a test's folder");
    let scratch = PathBuf::from(fs::read_to_string(&mark).unwrap());
    let args: Vec<String> = std::env::args().skip(1).collect();
    let env: BTreeMap<String, String> = std::env::vars_os().map(|(k, v)| (k.to_string_lossy().into(), v.to_string_lossy().into())).collect();
    let note = json!({ "name": name, "exe": exe, "pid": std::process::id(), "args": args, "env": env, "cwd": std::env::current_dir().ok() });
    let tmp = scratch.join(format!("note-{}.tmp", std::process::id()));
    fs::write(&tmp, note.to_string()).unwrap();
    fs::rename(&tmp, scratch.join(format!("started-{name}-{}.json", std::process::id()))).unwrap();
    if name.starts_with("junction-") {
        #[cfg(windows)]
        std::process::exit(installer(&scratch));
    }
    if name == "kicad-cli" && args.first().is_some_and(|a| !a.starts_with("--")) {
        // what the trial start asks of it; a release that does not run says so in a file of its own
        let place = if cfg!(target_os = "macos") { "../Resources/kicad-cli.json" } else { "kicad-cli.json" };
        if let Ok(t) = fs::read_to_string(exe.with_file_name(place)) {
            let v: Value = serde_json::from_str(&t).unwrap();
            if v["for"].is_null() || v["for"] == args[0].as_str() {
                eprintln!("{}", v["say"].as_str().unwrap_or(""));
                std::process::exit(v["exit"].as_i64().unwrap_or(1) as i32);
            }
        }
        if let Some(i) = args.iter().position(|a| a == "-o") {
            fs::write(&args[i + 1], "made").unwrap();
        }
        println!("9.9.9");
        return;
    }
    // a program that is open: until its own file or the test's `stop` is there
    let own = args.iter().position(|a| a == "--until").map(|i| PathBuf::from(&args[i + 1]));
    let mut child = args.iter().position(|a| a == "--with").map(|i| Command::new(&args[i + 1]).spawn().unwrap());
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(90) && !scratch.join("stop").exists() && !own.as_ref().is_some_and(|p| p.exists()) {
        std::thread::sleep(Duration::from_millis(20));
    }
    if let Some(c) = &mut child {
        let _ = c.kill();
        let _ = c.wait();
    }
}

/// What the Windows installer does as far as the helper can tell: waits until nothing in bin is in use, puts the new version
/// in place, and answers with its exit code.  `installer.json` in the test's folder makes it answer something else.
#[cfg(windows)]
fn installer(scratch: &Path) -> i32 {
    extern "system" {
        fn GetCommandLineW() -> *const u16;
    }
    let line = unsafe {
        let p = GetCommandLineW();
        let n = (0..).take_while(|i| *p.add(*i) != 0).count();
        String::from_utf16_lossy(std::slice::from_raw_parts(p, n))
    };
    fs::write(scratch.join("installer-line"), &line).unwrap();
    let (flags, dir) = line.split_once(" /D=").expect("/D= is missing");
    assert!(flags.ends_with("/S /UPDATE"), "{line}");
    let dir = PathBuf::from(dir);
    let (bin, old) = (dir.join("bin"), dir.join(".update-old"));
    if !bin.exists() {
        // what the one before it left
        fs::rename(&old, &bin).unwrap();
    }
    if let Ok(t) = fs::read_to_string(scratch.join("installer.json")) {
        let v: Value = serde_json::from_str(&t).unwrap();
        if v["halfway"] == true {
            fs::rename(&bin, &old).unwrap();
            fs::remove_file(scratch.join("installer.json")).unwrap();
        }
        return v["exit"].as_i64().unwrap() as i32;
    }
    let start = Instant::now();
    // a program that runs cannot be written to
    let in_use = || fs::read_dir(&bin).unwrap().flatten().any(|e| File::options().write(true).open(e.path()).is_err());
    while in_use() || fs::rename(&bin, &old).is_err() {
        if start.elapsed() > Duration::from_secs(20) {
            return 3;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let version = std::env::current_exe().unwrap().file_name().unwrap().to_string_lossy().split('-').nth(1).unwrap().to_string();
    make_copy(&dir, &version, &Value::Null);
    let _ = fs::remove_dir_all(&old);
    0
}

// ---------------------------------------------------------------- a copy of Junction, and releases of it

/// The folder of a copy's programs, and the file with its version.
fn parts(copy: &Path) -> (PathBuf, PathBuf) {
    match PLATFORM {
        "macos" => (copy.join("Contents/MacOS"), copy.join("Contents/Resources/version")),
        "windows" => (copy.join("bin"), copy.join("bin").join("version")),
        _ => (copy.join("usr/bin"), copy.join("usr/share/junction/version")),
    }
}

const LAUNCHER: &str = r#"#!/bin/sh
here=$(dirname "$(readlink -f "$0")")
root=$(dirname "$here")
export LD_LIBRARY_PATH="$root/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export KICAD_STOCK_DATA_HOME="${KICAD_STOCK_DATA_HOME:-$root/share/kicad}"
tool=Junction
case "$1" in pcbnew|kicad-cli) tool=$1; shift ;; esac
exec "$here/$tool" "$@"
"#;

/// A copy of Junction at `at` (the .app; the folder that holds usr/ or bin\).  `odd` changes it: `id`, `version` in its
/// Info.plist, `cli` for a kicad-cli that does not run.
fn make_copy(at: &Path, version: &str, odd: &Value) {
    let me = std::env::current_exe().unwrap();
    let (bin, vfile) = parts(at);
    fs::create_dir_all(&bin).unwrap();
    fs::create_dir_all(vfile.parent().unwrap()).unwrap();
    fs::write(vfile, version).unwrap();
    let main = if cfg!(windows) { "junction" } else { "Junction" };
    for name in [main, "pcbnew", "kicad-cli"] {
        fs::copy(&me, bin.join(format!("{name}{EXE}"))).unwrap();
    }
    if PLATFORM == "linux" {
        fs::write(bin.join("junction"), LAUNCHER).unwrap();
        fs::create_dir_all(at.join("usr/lib")).unwrap();
        #[cfg(unix)]
        fs::set_permissions(bin.join("junction"), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    }
    if !odd["cli"].is_null() {
        let place = if PLATFORM == "macos" { "../Resources/kicad-cli.json" } else { "kicad-cli.json" };
        fs::write(bin.join(place), odd["cli"].to_string()).unwrap();
    }
    if PLATFORM == "macos" {
        let id = odd["id"].as_str().unwrap_or("dev.notaroomba.junction.updatetest");
        let v = odd["version"].as_str().unwrap_or(version);
        let keys = [("CFBundleIdentifier", id), ("CFBundleShortVersionString", v), ("CFBundleExecutable", "Junction"), ("CFBundleName", "Junction"), ("CFBundlePackageType", "APPL")];
        let text: String = keys.iter().map(|(k, v)| format!("<key>{k}</key><string>{v}</string>\n")).collect();
        // LSUIElement: no icon in the Dock while the tests run
        fs::write(at.join("Contents/Info.plist"), format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict>\n{text}<key>LSUIElement</key><true/>\n</dict></plist>\n")).unwrap();
        for name in ["pcbnew", "kicad-cli"] {
            tool("codesign", &["--force", "--sign", "-", bin.join(name).to_str().unwrap()]);
        }
        tool("codesign", &["--force", "--sign", "-", at.to_str().unwrap()]);
    }
}

fn tool(program: &str, args: &[&str]) {
    for again in 0.. {
        let o = Command::new(program).args(args).output().unwrap_or_else(|e| panic!("{program}: {e}"));
        if o.status.success() {
            return;
        }
        // hdiutil finds its own work busy at times
        assert!(program == "hdiutil" && again < 5, "{program} {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        std::thread::sleep(Duration::from_secs(2));
    }
}

struct Key {
    file: PathBuf,
    public: String,
}

/// Releases are made once and copied: a disk image takes seconds.
struct Releases {
    dir: PathBuf,
    key: Key,
}

impl Releases {
    /// The folder with a release's file, update.json and update.sig.
    fn get(&self, version: &str, odd: &Value) -> PathBuf {
        let dir = self.dir.join(format!("{version}{}", odd.to_string().replace(|c: char| !c.is_ascii_alphanumeric(), "")));
        if dir.join("update.sig").is_file() {
            return dir;
        }
        let from = dir.join("from");
        fs::create_dir_all(&from).unwrap();
        let file = dir.join(match PLATFORM {
            "macos" => format!("Junction-{version}-macos.dmg"),
            "windows" => format!("Junction-{version}-windows-x64.exe"),
            _ => format!("Junction-{version}-linux-x64.tar.gz"),
        });
        match PLATFORM {
            "macos" => {
                make_copy(&from.join("Junction.app"), version, odd);
                #[cfg(unix)]
                std::os::unix::fs::symlink("/Applications", from.join("Applications")).unwrap();
                // A Finder or indexer holding /Volumes/Junction open can make
                // create -srcfolder fail at the last step. Mount the writable
                // image privately, just as the updater mounts the finished one.
                let raw = dir.join("fixture.dmg");
                let mount = dir.join("mount");
                fs::create_dir_all(&mount).unwrap();
                let mount = mount.to_str().unwrap();
                // Three copies of this executable, plus space for the filesystem.
                let mb = fs::metadata(std::env::current_exe().unwrap()).unwrap().len().div_ceil(1 << 20);
                let size = format!("{}m", 32 + 3 * mb);
                tool("hdiutil", &["create", "-quiet", "-size", &size, "-fs", "HFS+", "-volname", "Junction", raw.to_str().unwrap()]);
                tool("hdiutil", &["attach", "-quiet", "-nobrowse", "-noautoopen", "-mountpoint", mount, raw.to_str().unwrap()]);
                let copied = Command::new("/usr/bin/ditto").arg(&from).arg(mount).status();
                tool("hdiutil", &["detach", "-quiet", mount]);
                if Path::new(mount).exists() {
                    fs::remove_dir(mount).unwrap();
                }
                assert!(copied.unwrap().success(), "could not copy the test bundle to its image");
                tool("hdiutil", &["convert", "-quiet", raw.to_str().unwrap(), "-format", "UDZO", "-o", file.to_str().unwrap()]);
                fs::remove_file(raw).unwrap();
            }
            "windows" => {
                fs::copy(std::env::current_exe().unwrap(), &file).unwrap();
            }
            _ => {
                make_copy(&from, version, odd);
                tool("tar", &["-czf", file.to_str().unwrap(), "-C", from.to_str().unwrap(), "usr"]);
            }
        }
        fs::remove_dir_all(&from).unwrap();
        self.sign(&dir, &file, version);
        dir
    }

    fn sign(&self, dir: &Path, file: &Path, version: &str) {
        let o = Command::new(host()).arg("describe-update").arg(file).args(["--platform", PLATFORM, "--version", version, "--url", "https://example.test/x"]).output().unwrap();
        assert!(o.status.success());
        fs::write(dir.join("update.json"), &o.stdout).unwrap();
        let o = Command::new(host()).arg("sign-update").arg(dir).arg("--key-file").arg(&self.key.file).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        assert_eq!(serde_json::from_slice::<Value>(&o.stdout).unwrap()["public"], self.key.public.as_str());
    }
}

fn host() -> PathBuf {
    std::env::var_os("JX_HOST_UNDER_TEST").map(PathBuf::from).unwrap_or(HOST.into())
}

// ---------------------------------------------------------------- one test's world

struct World<'a> {
    scratch: PathBuf,
    /// The folder the copy is in, and --target.
    place: PathBuf,
    target: PathBuf,
    /// Dir(): the folder of all updates.
    dir: PathBuf,
    releases: &'a Releases,
    env: Vec<(String, String)>,
}

struct Install {
    child: Child,
    out: BufReader<std::process::ChildStdout>,
}

impl World<'_> {
    fn new<'a>(scratch: &Path, releases: &'a Releases) -> World<'a> {
        fs::create_dir_all(scratch.join("home")).unwrap();
        let scratch = scratch.canonicalize().unwrap();
        #[cfg(windows)]
        let scratch = PathBuf::from(scratch.to_str().unwrap().trim_start_matches(r"\\?\"));
        fs::write(scratch.join(MARK), scratch.to_str().unwrap()).unwrap();
        let place = scratch.join("a place");
        let copy = if PLATFORM == "macos" { place.join("Junction.app") } else { place.clone() };
        make_copy(&copy, "1.0.0", &Value::Null);
        let target = if PLATFORM == "windows" { place.join("bin").join("junction.exe") } else { copy };
        let dir = scratch.join("cache").join("desktop-update");
        fs::create_dir_all(&dir).unwrap();
        World { scratch, place, target, dir, releases, env: vec![] }
    }

    /// Puts a release in its folder, as the desktop does after the download.
    fn download(&self, version: &str, odd: Value) -> PathBuf {
        let to = self.dir.join(version);
        fs::create_dir_all(&to).unwrap();
        for e in fs::read_dir(self.releases.get(version, &odd)).unwrap().flatten() {
            fs::copy(e.path(), to.join(e.file_name())).unwrap();
        }
        to
    }

    fn command(&self, verb: &str) -> Command {
        let mut c = Command::new(host());
        for (k, _) in std::env::vars_os().filter(|(k, _)| k.to_string_lossy().starts_with("JX_")) {
            c.env_remove(k);
        }
        // as the desktop starts it: from a Junction that the launcher script started
        c.env("HOME", self.scratch.join("home")).env("JX_UPDATE_AS_VERSION", "1.0.0").env("JX_KEPT", "yes").env_remove("XDG_CACHE_HOME");
        c.env("KICAD_STOCK_DATA_HOME", self.place.join("usr/share/kicad")).env("KICAD_CONFIG_HOME", self.scratch.join("home/settings"));
        c.env("LD_LIBRARY_PATH", format!("{}:/an/own/one", self.place.join("usr/lib").display()));
        c.env("APPDATA", self.scratch.join("home")).envs(self.env.iter().cloned());
        c.arg(verb).stdin(Stdio::null());
        c
    }

    fn prepare_with(&self, version: &str, args: &[&str]) -> (Value, String) {
        let o = self.command("prepare-update").arg(self.dir.join(version)).args(["--platform", PLATFORM, "--target"]).arg(&self.target).args(args).output().unwrap();
        let (out, err) = (String::from_utf8_lossy(&o.stdout).into_owned(), String::from_utf8_lossy(&o.stderr).into_owned());
        if o.status.code().is_none_or(|c| c == 99) {
            return (Value::Null, err);
        }
        assert_eq!(out.lines().count(), 1, "one line of answer: {out:?} {err}");
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(o.status.code(), Some(if v["ok"] == true { 0 } else { 1 }), "{out} {err}");
        (v, err)
    }

    fn prepare(&self, version: &str) -> (Value, String) {
        self.prepare_with(version, &["--trust-key", &self.releases.key.public])
    }

    fn prepared(&self, version: &str) {
        let (v, err) = self.prepare(version);
        assert_eq!(v["ok"], true, "{v} {err}");
        assert_eq!(v["version"], version);
        assert!(self.dir.join(version).join("prepared.json").is_file());
    }

    fn refused(&self, version: &str, sentence: &str) {
        let (v, err) = self.prepare(version);
        assert_eq!((v["ok"].as_bool(), v["error"].as_str()), (Some(false), Some(sentence)), "{err}");
        assert!(sentence.len() <= 100 && sentence.ends_with('.'), "{sentence}");
        assert!(!self.dir.join(version).join("prepared.json").exists());
        assert!(!self.dir.join(version).join("new").exists(), "half a version was left");
    }

    fn install_with(&self, version: &str, args: &[&str]) -> Install {
        let mut c = self.command("install-update");
        c.arg(&self.dir).args(["--platform", PLATFORM, "--target"]).arg(&self.target).args(["--version", version, "--trust-key", &self.releases.key.public]);
        let mut child = c.args(args).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
        let out = BufReader::new(child.stdout.take().unwrap());
        Install { child, out }
    }

    /// An install with nothing to wait for; its exit code and handshake line.
    fn install(&self, version: &str, args: &[&str]) -> (i32, String) {
        let mut i = self.install_with(version, args);
        let line = i.handshake();
        (i.end(), line)
    }

    fn installed(&self) -> String {
        fs::read_to_string(parts(if PLATFORM == "windows" { &self.place } else { &self.target }).1).unwrap()
    }

    fn result(&self) -> Value {
        serde_json::from_slice(&fs::read(self.dir.join("result.json")).expect("no result.json")).unwrap()
    }

    fn outcome(&self, outcome: &str, message: &str) {
        let r = self.result();
        assert_eq!((r["outcome"].as_str(), r["message"].as_str()), (Some(outcome), Some(message)), "{}", self.log());
        assert!(message.len() <= 100, "{message}");
        assert!(r["at"].as_str().unwrap().ends_with('Z'));
    }

    fn log(&self) -> String {
        fs::read_to_string(self.dir.join("install.log")).unwrap_or_default()
    }

    /// Starts one of the installed copy's programs.
    fn open(&self, name: &str, args: &[&str]) -> Child {
        let bin = parts(if PLATFORM == "windows" { &self.place } else { &self.target }).0;
        let name = if name == "Junction" && cfg!(windows) { "junction" } else { name };
        let before = self.started(name).len();
        let c = Command::new(bin.join(format!("{name}{EXE}"))).args(args).stdin(Stdio::null()).spawn().unwrap();
        wait("a program to start", || self.started(name).len() > before);
        c
    }

    /// The notes of the programs called `name` that were started.
    fn started(&self, name: &str) -> Vec<Value> {
        let mut v: Vec<(std::time::SystemTime, Value)> = fs::read_dir(&self.scratch).unwrap().flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with("started-"))
            .map(|e| (e.metadata().unwrap().modified().unwrap(), serde_json::from_slice(&fs::read(e.path()).unwrap()).unwrap()))
            .filter(|(_, v): &(_, Value)| v["name"] == name.to_lowercase()).collect();
        v.sort_by_key(|x| x.0);
        v.into_iter().map(|x| x.1).collect()
    }

    /// Nothing is left of an update but what is meant to stay.
    fn clean(&self) {
        let names = |d: &Path| -> Vec<String> { fs::read_dir(d).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect() };
        let left: Vec<String> = names(&self.dir).into_iter().filter(|n| !["install.lock", "install.log", "result.json"].contains(&n.as_str())).collect();
        assert!(left.is_empty(), "left in the updates' folder: {left:?}\n{}", self.log());
        let left: Vec<String> = names(&self.place).into_iter().filter(|n| n.starts_with('.')).collect();
        assert!(left.is_empty(), "left beside Junction: {left:?}");
    }
}

impl Install {
    /// The one line, and that the pipe ends with it.
    fn handshake(&mut self) -> String {
        let mut line = String::new();
        self.out.read_line(&mut line).unwrap();
        let mut rest = String::new();
        self.out.read_to_string(&mut rest).unwrap();
        assert_eq!(rest, "");
        line.trim_end().to_string()
    }

    fn end(&mut self) -> i32 {
        self.child.wait().unwrap().code().unwrap_or(-1)
    }
}

fn wait(what: &str, mut done: impl FnMut() -> bool) {
    let start = Instant::now();
    while !done() {
        assert!(start.elapsed() < Duration::from_secs(60), "waited in vain for {what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

const MAIN: &str = if cfg!(windows) { "junction" } else { "Junction" };

// ---------------------------------------------------------------- the tests

fn installs_and_opens_junction_again(w: &mut World) {
    w.download("2.0.0", Value::Null);
    w.prepared("2.0.0");
    // what the trial start saw: a home folder of its own, nothing of the installed copy's
    if PLATFORM != "windows" {
        let trials = w.started("kicad-cli");
        assert_eq!(trials.len(), 3);
        for t in &trials {
            let e = &t["env"];
            for k in ["HOME", "KICAD_CONFIG_HOME", "XDG_CONFIG_HOME"] {
                assert!(e[k].as_str().unwrap().ends_with("trial"), "{k} is {}", e[k]);
            }
            let old = w.target.to_str().unwrap();
            assert!(!t["exe"].as_str().unwrap().starts_with(old));
            for (k, v) in e.as_object().unwrap().iter().filter(|(k, _)| *k != "PWD" && *k != "OLDPWD") {
                assert!(!v.as_str().unwrap().contains(old), "the trial start knows the installed copy: {k}={v}");
            }
            if PLATFORM == "linux" {
                assert!(e["LD_LIBRARY_PATH"].as_str().unwrap().ends_with(":/an/own/one"), "{}", e["LD_LIBRARY_PATH"]);
            }
        }
    }
    assert_eq!(fs::read_dir(w.scratch.join("home")).unwrap().count(), 0, "the trial start wrote into the home folder");

    let quit = w.scratch.join("quit");
    let mut closing = w.open("Junction", &["--until", quit.to_str().unwrap()]);
    let pid = closing.id().to_string();
    // left by an earlier install: not about this one
    fs::write(w.dir.join("relaunch"), "[\"old\"]").unwrap();
    fs::write(w.dir.join("result.json"), "{}").unwrap();
    let mut i = w.install_with("2.0.0", &["--wait-pid", &pid, "--relaunch"]);
    assert_eq!(i.handshake(), "started", "{}", w.log());
    assert!(!w.dir.join("relaunch").exists() && !w.dir.join("result.json").exists());
    std::thread::sleep(Duration::from_millis(600));
    assert_eq!(w.installed(), "1.0.0", "it did not wait for Junction to end");
    assert!(i.child.try_wait().unwrap().is_none());
    let before = w.started(MAIN).len();
    fs::write(&quit, "").unwrap();
    // `closing` is not waited for: on Linux and macOS it is a zombie now, which counts as ended
    assert_eq!(i.end(), 0, "{}", w.log());
    assert_eq!(w.installed(), "2.0.0");
    w.outcome("installed", "Junction 2.0.0 was installed.");
    wait("Junction to open again", || w.started(MAIN).len() > before);
    let j = w.started(MAIN).pop().unwrap();
    assert_eq!(j["args"], json!([]));
    assert!(j["env"]["JX_UPDATE_AS_VERSION"].is_null(), "the new Junction pretends to be an old one");
    assert_eq!(j["env"]["JX_KEPT"], "yes");
    if PLATFORM == "linux" {
        let lib = w.place.join("usr/lib");
        assert_eq!(j["env"]["LD_LIBRARY_PATH"], format!("{}:/an/own/one", lib.display()), "the launcher's folders pile up");
    }
    closing.wait().unwrap();
    w.clean();
}

fn installs_without_opening_junction(w: &mut World) {
    w.download("2.0.0", Value::Null);
    w.prepared("2.0.0");
    // a second prepare finds it done
    let (v, err) = w.prepare("2.0.0");
    assert_eq!(v["ok"], true);
    assert!(PLATFORM == "windows" || err.contains("ready already"), "{err}");
    let before = w.started(MAIN).len();
    assert_eq!(w.install("2.0.0", &[]), (0, "started".into()), "{}", w.log());
    assert_eq!(w.installed(), "2.0.0");
    assert!(w.log().contains("installed: Junction 2.0.0 was installed."));
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(w.started(MAIN).len(), before, "nobody asked for Junction");
    w.clean();
    // and the next one over it
    w.download("2.1.0", Value::Null);
    w.prepared("2.1.0");
    assert_eq!(w.install("2.1.0", &[]).0, 0);
    assert_eq!(w.installed(), "2.1.0");
    w.clean();
}

/// Somebody opens Junction while the install waits: that Junction leaves `relaunch` with its arguments and quits.
fn a_junction_opened_meanwhile_comes_back_with_its_arguments(w: &mut World) {
    w.download("2.0.0", Value::Null);
    w.prepared("2.0.0");
    let quit = w.scratch.join("quit");
    let mut closing = w.open("Junction", &["--until", quit.to_str().unwrap()]);
    let mut i = w.install_with("2.0.0", &["--wait-pid", &closing.id().to_string()]);
    assert_eq!(i.handshake(), "started");
    // (macOS' `open` may leave out an empty one)
    let args = if PLATFORM == "macos" { json!(["/a b/ü \"x\".kicad_pro", "--flag"]) } else { json!(["/a b/ü \"x\".kicad_pro", "--flag", ""]) };
    fs::write(w.dir.join("relaunch"), args.to_string()).unwrap();
    let before = w.started(MAIN).len();
    fs::write(&quit, "").unwrap();
    assert_eq!(i.end(), 0, "{}", w.log());
    wait("Junction to open again", || w.started(MAIN).len() > before);
    assert_eq!(w.started(MAIN).pop().unwrap()["args"], args);
    assert!(!w.dir.join("relaunch").exists());
    assert_eq!(w.installed(), "2.0.0");
    closing.wait().unwrap();
}

fn an_open_editor_puts_the_install_off(w: &mut World) {
    w.download("2.0.0", Value::Null);
    w.prepared("2.0.0");
    let quit = w.scratch.join("quit");
    let mut editor = w.open("pcbnew", &["--until", quit.to_str().unwrap()]);
    let before = w.started(MAIN).len();
    let (code, line) = w.install("2.0.0", &["--relaunch", "--patience", "1"]);
    assert_eq!(code, 3, "{}", w.log());
    assert_eq!(line, if cfg!(windows) { "busy" } else { "started" });
    w.outcome("busy", "PCB Editor was still open.");
    assert_eq!(w.installed(), "1.0.0");
    // the person chose Restart Now: Junction comes back whatever became of the update
    wait("Junction to open again", || w.started(MAIN).len() > before);
    fs::write(w.scratch.join("stop"), "").unwrap();
    editor.wait().unwrap();
    let pid = w.started(MAIN).pop().unwrap()["pid"].as_u64().unwrap();
    wait("Junction to close", || w.command("update-busy").args(["--platform", PLATFORM, "--target"]).arg(&w.target).output().unwrap().stdout.is_empty());
    assert!(pid > 0);
    // nothing was lost: it installs the next time
    assert_eq!(w.install("2.0.0", &[]).0, 0, "{}", w.log());
    assert_eq!(w.installed(), "2.0.0");
    w.clean();
}

/// On Windows the installer waits, see an_installer_that_fails.
fn a_junction_that_does_not_end_is_left_alone(w: &mut World) {
    if cfg!(windows) {
        return;
    }
    w.download("2.0.0", Value::Null);
    w.prepared("2.0.0");
    let mut j = w.open("Junction", &[]);
    let before = w.started(MAIN).len();
    let (code, line) = w.install("2.0.0", &["--wait-pid", &j.id().to_string(), "--wait-limit", "1", "--relaunch"]);
    assert_eq!((code, line.as_str()), (3, "started"), "{}", w.log());
    w.outcome("busy", "Junction did not close.");
    assert_eq!(w.installed(), "1.0.0");
    assert_eq!(w.started(MAIN).len(), before, "it is still open: no second one");
    fs::write(w.scratch.join("stop"), "").unwrap();
    j.wait().unwrap();
}

fn a_download_that_is_not_right_is_refused(w: &mut World) {
    let d = w.download("2.0.0", Value::Null);
    // nobody's key
    let (v, _) = w.prepare_with("2.0.0", &[]);
    assert_eq!(v["error"], "The download is not signed by Junction, so it is not used.");
    // another manifest under the same signature
    let json = fs::read_to_string(d.join("update.json")).unwrap();
    fs::write(d.join("update.json"), json.replace("2.0.0", "2.0.1")).unwrap();
    w.refused("2.0.0", "The download is not signed by Junction, so it is not used.");
    fs::write(d.join("update.json"), json.trim_end()).unwrap();
    w.refused("2.0.0", "The download is not signed by Junction, so it is not used.");
    fs::write(d.join("update.json"), &json).unwrap();
    // one byte of the file
    let file = d.join(serde_json::from_str::<Value>(&json).unwrap()["file"].as_str().unwrap());
    let mut b = fs::read(&file).unwrap();
    let n = b.len();
    b[n / 2] ^= 1;
    fs::write(&file, &b).unwrap();
    w.refused("2.0.0", "The download is damaged or incomplete.");
    b[n / 2] ^= 1;
    fs::write(&file, &b[..n - 1]).unwrap();
    w.refused("2.0.0", "The download is damaged or incomplete.");
    fs::remove_file(d.join("update.sig")).unwrap();
    w.refused("2.0.0", "The download is damaged or incomplete.");
    // and nothing that was not made ready is installed
    let (code, line) = w.install("2.0.0", &[]);
    assert_eq!(code, 1);
    assert!(line.starts_with("failed The "), "{line}");
    assert_eq!(w.result()["outcome"], "failed");
    let (code, line) = w.install("../2.0.0", &[]);
    assert_eq!((code, line.as_str()), (1, "failed The update has no proper version."));
    assert_eq!(w.installed(), "1.0.0");
}

fn another_program_or_version_is_refused(w: &mut World) {
    let other = if PLATFORM == "linux" { "macos" } else { "linux" };
    let d = w.download("2.0.0", Value::Null);
    let text = fs::read_to_string(d.join("update.json")).unwrap().replace(&format!("\"platform\":\"{PLATFORM}\""), &format!("\"platform\":\"{other}\""));
    fs::write(d.join("update.json"), text).unwrap();
    let o = Command::new(host()).arg("sign-update").arg(&d).arg("--key-file").arg(&w.releases.key.file).output().unwrap();
    assert!(o.status.success());
    w.refused("2.0.0", &format!("The download is for {other}, not for this computer."));
    if PLATFORM == "macos" {
        w.download("2.1.0", json!({ "id": "test.another.app" }));
        w.refused("2.1.0", "The download is another app, not Junction.");
        w.download("2.2.0", json!({ "version": "2.1.9" }));
        w.refused("2.2.0", "The download holds Junction 2.1.9, not 2.2.0.");
    }
    let o = w.command("prepare-update").arg(&d).args(["--platform", other, "--target"]).arg(&w.target).output().unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&o.stdout).unwrap()["error"], format!("This copy of Junction is for {PLATFORM} and cannot install an update for {other}."));
    assert_eq!(w.installed(), "1.0.0");
}

fn a_version_that_does_not_run_here_is_refused(w: &mut World) {
    if cfg!(windows) {
        return; // the installer tries it
    }
    let says = |w: &World, v: &str, cli: Value, reason: &str| {
        w.download(v, json!({ "cli": cli }));
        w.refused(v, &format!("Junction {v} does not start on this computer: {reason}."));
        fs::remove_dir_all(w.dir.join(v)).unwrap();
    };
    says(w, "2.0.0", json!({ "say": "kicad-cli: error while loading shared libraries: libwx.so.7: cannot open shared object file: No such file or directory", "exit": 127 }), "libwx.so.7 is missing");
    says(w, "2.0.1", json!({ "for": "pcb", "say": "12:00:00: Error: Failed to load shared library '/x/_pcbnew.kiface': /lib/libc.so.6: version `GLIBC_2.99' not found (required by /x/_pcbnew.kiface)", "exit": 2 }), "it needs a newer system (GLIBC_2.99)");
    says(w, "2.0.2", json!({ "say": "", "exit": 9 }), "it ended with code 9");
    // a later release that answers these calls differently still runs
    w.download("2.0.3", json!({ "cli": { "for": "sch", "say": "unknown command", "exit": 1 } }));
    w.prepared("2.0.3");
    assert_eq!(w.installed(), "1.0.0");
}

/// Killed at any step, the installed copy is a whole one, and the next try works.
fn a_kill_at_any_step_leaves_a_whole_version(w: &mut World) {
    w.download("2.0.0", Value::Null);
    let die = |w: &mut World, step: &str| w.env = vec![("JX_UPDATE_TEST_DIE".into(), step.into())];
    for step in if cfg!(windows) { &["checked", "unpacked"][..] } else { &["checked", "copied", "unpacked"] } {
        die(w, step);
        let (v, err) = w.prepare("2.0.0");
        assert_eq!(v, Value::Null, "it did not stop at {step}: {err}");
        assert!(!w.dir.join("2.0.0/prepared.json").exists());
        assert_eq!(w.installed(), "1.0.0");
    }
    w.env.clear();
    w.prepared("2.0.0");
    for (step, version) in [("started", "1.0.0"), ("ended", "1.0.0"), ("exchanged", "2.0.0"), ("result", "3.0.0"), ("relaunched", "4.0.0")] {
        if cfg!(windows) && step == "ended" {
            continue;
        }
        if version > "2.0.0" {
            w.env.clear();
            w.download(version, Value::Null);
            w.prepared(version);
        }
        let next = if version == "1.0.0" { "2.0.0" } else { version };
        die(w, step);
        w.install(next, &[]);
        if cfg!(windows) {
            // the installer goes on by itself
            wait("the installer", || w.installed_soon().is_some_and(|v| v == next));
            if step == "started" {
                w.env.clear();
                w.prepared("2.0.0");
            }
        } else {
            assert_eq!(w.installed(), version, "after {step}");
        }
    }
    w.env.clear();
    // everything those left goes with the next update
    w.download("5.0.0", Value::Null);
    w.prepared("5.0.0");
    assert_eq!(w.install("5.0.0", &[]).0, 0, "{}", w.log());
    assert_eq!(w.installed(), "5.0.0");
    for v in ["2.0.0", "3.0.0", "4.0.0"] {
        let _ = fs::remove_dir_all(w.dir.join(v)); // the desktop's to delete
    }
    w.clean();
}

impl World<'_> {
    fn installed_soon(&self) -> Option<String> {
        fs::read_to_string(parts(if PLATFORM == "windows" { &self.place } else { &self.target }).1).ok()
    }
}

/// A disk that cannot exchange two folders in one step.
fn without_an_exchange_a_failure_is_taken_back(w: &mut World) {
    if cfg!(windows) {
        return;
    }
    w.download("2.0.0", Value::Null);
    w.prepared("2.0.0");
    let on = |k: &str, v: &str| (k.to_string(), v.to_string());
    w.env = vec![on("JX_UPDATE_TEST_NO_EXCHANGE", "1"), on("JX_UPDATE_TEST_FAIL", "second rename")];
    let before = w.started(MAIN).len();
    assert_eq!(w.install("2.0.0", &["--relaunch"]), (1, "started".into()));
    w.outcome("failed", "The new version could not be put in place.");
    assert_eq!(w.installed(), "1.0.0");
    assert!(w.log().contains("the old version is back"), "{}", w.log());
    wait("Junction to open again", || w.started(MAIN).len() > before);
    fs::write(w.scratch.join("stop"), "").unwrap();
    wait("Junction to close", || w.command("update-busy").args(["--platform", PLATFORM, "--target"]).arg(&w.target).output().unwrap().stdout.is_empty());
    w.env.pop();
    assert_eq!(w.install("2.0.0", &[]).0, 0, "{}", w.log());
    assert_eq!(w.installed(), "2.0.0");
    w.clean();
    w.env = vec![on("JX_UPDATE_TEST_FAIL", "exchange")];
    w.download("2.1.0", Value::Null);
    w.prepared("2.1.0");
    assert_eq!(w.install("2.1.0", &[]).0, 1);
    assert_eq!(w.installed(), "2.0.0");
}

fn a_staged_copy_that_changed_is_not_installed(w: &mut World) {
    let d = w.download("2.0.0", Value::Null);
    w.prepared("2.0.0");
    if cfg!(windows) {
        // what runs with administrator rights is the file that was signed, or nothing
        let file = d.join("Junction-2.0.0-windows-x64.exe");
        let mut b = fs::read(&file).unwrap();
        b.push(0);
        fs::write(&file, b).unwrap();
        assert_eq!(w.install("2.0.0", &[]), (1, "failed The download is no longer complete.".into()));
        assert!(!w.scratch.join("installer-line").exists(), "it ran");
        w.download("2.0.0", Value::Null);
    } else {
        fs::remove_file(parts(&if PLATFORM == "macos" { d.join("new/Junction.app") } else { d.join("new") }).1).unwrap();
        assert_eq!(w.install("2.0.0", &[]), (1, "failed The unpacked update is no longer complete.".into()));
    }
    assert_eq!(w.installed(), "1.0.0");
    assert_eq!(w.result()["outcome"], "failed");
    assert!(!d.join("prepared.json").exists());
    w.prepared("2.0.0");
    assert_eq!(w.install("2.0.0", &[]).0, 0, "{}", w.log());
    assert_eq!(w.installed(), "2.0.0");
}

fn one_install_and_one_prepare_at_a_time(w: &mut World) {
    let d = w.download("2.0.0", Value::Null);
    let lock = |p: PathBuf| {
        let f = File::options().read(true).write(true).create(true).truncate(false).open(p).unwrap();
        f.try_lock().unwrap();
        f
    };
    let held = lock(d.join("prepare.lock"));
    let start = Instant::now();
    std::thread::scope(|s| {
        s.spawn(move || {
            std::thread::sleep(Duration::from_millis(700));
            drop(held);
        });
        w.prepared("2.0.0");
    });
    assert!(start.elapsed() >= Duration::from_millis(700), "it did not wait for the other one");
    let held = lock(w.dir.join("install.lock"));
    fs::write(w.dir.join("result.json"), "{\"of\":\"the other one\"}").unwrap();
    assert_eq!(w.install("2.0.0", &["--relaunch"]), (3, "busy".into()));
    assert_eq!(w.result(), json!({ "of": "the other one" }));
    assert_eq!(w.installed(), "1.0.0");
    // a Junction that looks whether it is held has it for a moment: that is no install
    std::thread::scope(|s| {
        s.spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            drop(held);
        });
        assert_eq!(w.install("2.0.0", &[]), (0, "started".into()), "{}", w.log());
    });
    // the lock is only held while it installs, and by nobody the helper started
    drop(lock(w.dir.join("install.lock")));
}

fn update_busy_names_what_is_open(w: &mut World) {
    let busy = |w: &World, except: &[u32]| -> (i32, Vec<String>) {
        let mut c = w.command("update-busy");
        c.args(["--platform", PLATFORM, "--target"]).arg(&w.target);
        for p in except {
            c.args(["--except-pid", &p.to_string()]);
        }
        let o = c.output().unwrap();
        let mut l: Vec<String> = String::from_utf8(o.stdout).unwrap().lines().map(String::from).collect();
        l.sort();
        (o.status.code().unwrap(), l)
    };
    assert_eq!(busy(w, &[]), (0, vec![]));
    let bin = parts(if PLATFORM == "windows" { &w.place } else { &w.target }).0;
    let editor = bin.join(format!("pcbnew{EXE}"));
    // Junction with an editor of its own
    let mut j = w.open("Junction", &["--with", editor.to_str().unwrap()]);
    wait("the editor", || w.started("pcbnew").len() == 1);
    let child = w.started("pcbnew")[0]["pid"].as_u64().unwrap() as u32;
    let mut want = vec![format!("{}\tJunction", j.id()), format!("{child}\tPCB Editor")];
    want.sort();
    assert_eq!(busy(w, &[]), (10, want));
    assert_eq!(busy(w, &[j.id()]), (0, vec![]), "what Junction started itself ends with it");
    let mut cli = w.open("kicad-cli", &["--long"]);
    assert_eq!(busy(w, &[j.id()]), (10, vec![format!("{}\tkicad-cli", cli.id())]));
    fs::write(w.scratch.join("stop"), "").unwrap();
    j.wait().unwrap();
    cli.wait().unwrap();
    // a copy elsewhere is another copy
    assert_eq!(busy(w, &[]), (0, vec![]));
}

/// The version's folder on another disk than Junction: it is unpacked beside Junction.
fn unpacks_beside_junction_when_the_cache_is_on_another_disk(w: &mut World) {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::MetadataExt;
        let shm = PathBuf::from(format!("/dev/shm/jx-update-test-{}", std::process::id()));
        if fs::create_dir_all(&shm).is_err() || fs::metadata(&shm).unwrap().dev() == fs::metadata(&w.scratch).unwrap().dev() {
            return;
        }
        fs::write(shm.join(MARK), w.scratch.to_str().unwrap()).unwrap();
        w.dir = shm.clone();
        w.download("2.0.0", Value::Null);
        w.prepared("2.0.0");
        let beside = w.place.join(".junction-update/2.0.0/new");
        assert!(beside.join("usr/bin/Junction").is_file() && !shm.join("2.0.0/new").exists());
        // a newer one, while the first is still waiting; then the first goes
        w.download("2.1.0", Value::Null);
        w.prepared("2.1.0");
        assert!(!beside.exists() && w.place.join(".junction-update/2.1.0/new").exists());
        assert_eq!(w.install("2.1.0", &[]).0, 0, "{}", w.log());
        assert_eq!(w.installed(), "2.1.0");
        fs::remove_file(shm.join(MARK)).unwrap();
        fs::remove_dir_all(shm.join("2.0.0")).unwrap();
        w.clean();
        fs::remove_dir_all(&shm).unwrap();
    }
    #[cfg(not(target_os = "linux"))]
    let _ = w;
}

/// A folder that holds more than Junction is not exchanged as a whole: a tarball unpacked over the system's /usr, say.
fn a_shared_folder_is_not_replaced(w: &mut World) {
    if PLATFORM != "linux" {
        return;
    }
    w.download("2.0.0", Value::Null);
    fs::create_dir(w.place.join("usr/sbin")).unwrap();
    w.refused("2.0.0", "This copy of Junction cannot update itself.");
    fs::remove_dir(w.place.join("usr/sbin")).unwrap();
    w.prepared("2.0.0");
    fs::create_dir(w.place.join("usr/sbin")).unwrap();
    let before = w.started(MAIN).len();
    assert_eq!(w.install("2.0.0", &["--relaunch"]), (1, "failed This copy of Junction cannot update itself.".into()));
    assert_eq!(w.installed(), "1.0.0");
    // it still runs
    wait("Junction to open again", || w.started(MAIN).len() > before);
}

/// What becomes of the Windows installer's exit codes.
fn an_installer_that_fails(w: &mut World) {
    if !cfg!(windows) {
        return;
    }
    w.download("2.0.0", Value::Null);
    for (exit, code, outcome, message) in [
        (1, 1, "failed", "The installer was cancelled."),
        (3, 3, "busy", "Junction was still open."),
        (4, 1, "failed", "The new version could not be put in place. The old one was put back."),
        (5, 1, "failed", "Junction 2.0.0 does not start on this computer."),
        (2, 1, "failed", "The installer failed."),
        (6, 1, "failed", "The new files could not be written. The disk may be full."),
        (7, 1, "failed", "The installer stopped with code 7."),
    ] {
        w.prepared("2.0.0");
        fs::write(w.scratch.join("installer.json"), json!({ "exit": exit }).to_string()).unwrap();
        assert_eq!(w.install("2.0.0", &[]), (code, "started".into()), "{}", w.log());
        w.outcome(outcome, message);
        assert_eq!(w.installed(), "1.0.0");
    }
}

/// It could not put the old version back, or was stopped: there is no junction.exe until an installer runs once more.
fn an_installer_that_stops_halfway(w: &mut World) {
    if !cfg!(windows) {
        return;
    }
    w.download("2.0.0", Value::Null);
    w.prepared("2.0.0");
    let file = w.scratch.join("installer.json");
    let halfway = |exit: u32| fs::write(&file, json!({ "exit": exit, "halfway": true }).to_string()).unwrap();
    // the person does not want that
    for exit in [0, 2, 4] {
        halfway(exit);
        assert_eq!(w.install("2.0.0", &["--relaunch"]), (1, "started".into()), "{}", w.log());
        w.outcome("failed", "The installer failed.");
        assert!(w.installed_soon().is_none() && w.log().contains("junction.exe is not there"), "{}", w.log());
        fs::rename(w.place.join(".update-old"), w.place.join("bin")).unwrap();
    }
    w.env = vec![("JX_UPDATE_TEST_RETRY".into(), "1".into())];
    halfway(2);
    let before = w.started(MAIN).len();
    assert_eq!(w.install("2.0.0", &["--relaunch"]), (0, "started".into()), "{}", w.log());
    w.outcome("installed", "Junction 2.0.0 was installed.");
    assert_eq!(w.installed(), "2.0.0");
    wait("Junction to open again", || w.started(MAIN).len() > before);
    w.clean();
}

type Test = fn(&mut World);

fn main() {
    let exe = std::env::current_exe().unwrap();
    let name = exe.file_stem().unwrap().to_string_lossy().to_lowercase();
    if ["junction", "pcbnew", "kicad-cli"].contains(&name.as_str()) || name.starts_with("junction-") {
        return stand_in(&name);
    }
    macro_rules! tests { ($($t:ident),* $(,)?) => { [$((stringify!($t), $t as Test)),*] } }
    let tests = tests![
        installs_and_opens_junction_again,
        installs_without_opening_junction,
        a_junction_opened_meanwhile_comes_back_with_its_arguments,
        an_open_editor_puts_the_install_off,
        a_junction_that_does_not_end_is_left_alone,
        a_download_that_is_not_right_is_refused,
        another_program_or_version_is_refused,
        a_version_that_does_not_run_here_is_refused,
        a_kill_at_any_step_leaves_a_whole_version,
        without_an_exchange_a_failure_is_taken_back,
        a_staged_copy_that_changed_is_not_installed,
        one_install_and_one_prepare_at_a_time,
        update_busy_names_what_is_open,
        unpacks_beside_junction_when_the_cache_is_on_another_disk,
        a_shared_folder_is_not_replaced,
        an_installer_that_fails,
        an_installer_that_stops_halfway,
    ];
    let only: Vec<String> = std::env::args().skip(1).filter(|a| !a.starts_with('-')).collect();
    let root = std::env::temp_dir().join(format!("jx-update-test-{}", std::process::id()));
    fs::create_dir_all(root.join("releases")).unwrap();
    let o = Command::new(host()).arg("keygen").output().expect("the program under test");
    let k: Value = serde_json::from_slice(&o.stdout).unwrap();
    let file = root.join("test.key");
    fs::write(&file, k["secret"].as_str().unwrap()).unwrap();
    let releases = Releases { dir: root.join("releases"), key: Key { file, public: k["public"].as_str().unwrap().into() } };
    let mut failed = Vec::new();
    for (name, test) in tests.iter().filter(|(n, _)| only.is_empty() || only.iter().any(|o| n.contains(o.as_str()))) {
        let start = Instant::now();
        let scratch = root.join(name);
        let ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let mut w = World::new(&scratch, &releases);
            test(&mut w);
        }))
        .is_ok();
        println!("test {name} ... {} ({:.1} s)", if ok { "ok" } else { "FAILED" }, start.elapsed().as_secs_f64());
        // whatever is still open closes itself
        let _ = fs::write(scratch.join("stop"), "");
        if ok {
            std::thread::sleep(Duration::from_millis(150));
            let _ = fs::remove_dir_all(&scratch);
        } else {
            failed.push(*name);
        }
    }
    if failed.is_empty() {
        std::thread::sleep(Duration::from_millis(200));
        let _ = fs::remove_dir_all(&root);
        println!("all passed");
    } else {
        println!("failed: {} (their folders are in {})", failed.join(", "), root.display());
        std::process::exit(1);
    }
}
