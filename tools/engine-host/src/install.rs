//! Installs a desktop release over the copy of Junction that downloaded it (kicad/desktop_update.cpp calls this).
//!
//!   prepare-update   while Junction is open: checks the download, unpacks it where one rename reaches the installed copy
//!                    and starts it once.  What is slow or can go wrong is here, where it costs the person nothing.
//!   install-update   as Junction quits: waits until every program of that copy has ended, then exchanges the two copies
//!                    in one step (macOS, Linux) or runs the new installer (Windows), and opens Junction again if asked.
//!   update-busy      which programs of that copy are open.
//!
//! The copy (`--target`) is the .app on macOS, the folder that holds usr/ on Linux and junction.exe on Windows.
//!
//! Whatever happens, a kill or a full disk included, the installed copy is whole: the old one until the exchange, the
//! new one after it.  An answer is a sentence for the person; the details go to stderr (prepare) or install.log.

use crate::procs::{self, Watch};
use crate::update;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const PLATFORM: &str = if cfg!(target_os = "macos") {
    "macos"
} else if cfg!(windows) {
    "windows"
} else {
    "linux"
};

/// install-update's exit codes beside 0 and 1; update-busy ends with OPEN when something is open.
const BUSY: i32 = 3;
const DECLINED: i32 = 4;
const OPEN: i32 = 10;

/// Another prepare of the same release is waited for this long.
const PREPARE_WAIT: Duration = Duration::from_secs(600);

/// install.lock is tried for this long: a Junction that looks whether an install is under way holds it for a moment itself.
const INSTALL_WAIT: Duration = Duration::from_millis(500);

// ---------------------------------------------------------------- what is told, and to whom

/// Why something did not work: a sentence for the person, and the details for the log.
#[derive(Debug, Clone)]
struct Why {
    say: String,
    detail: String,
}

type Out<T> = Result<T, Why>;

fn why(say: impl Into<String>) -> Why {
    Why { say: say.into(), detail: String::new() }
}

const FULL: &str = "There is not enough free space on the disk.";
#[cfg(unix)]
const NOT_ALLOWED: &str = "This account may not change the folder Junction is in.";

/// An error of the system's, told as `say` unless it is one the person can do something about.
fn because(say: &'static str) -> impl Fn(io::Error) -> Why {
    move |e| Why {
        say: match e.kind() {
            ErrorKind::StorageFull | ErrorKind::QuotaExceeded => FULL.into(),
            _ => say.into(),
        },
        detail: e.to_string(),
    }
}

/// Lines with the time, to a file or (None) to stderr.  Never a reason to fail: the disk may be full, the reader gone.
struct Log(Option<File>);

impl Log {
    fn say(&self, line: impl std::fmt::Display) {
        let line = format!("{} {line}\n", chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ"));
        let _ = match &self.0 {
            Some(f) => (&*f).write_all(line.as_bytes()),
            None => io::stderr().write_all(line.as_bytes()),
        };
    }

    fn why(&self, w: &Why) {
        self.say(if w.detail.is_empty() { w.say.clone() } else { format!("{} ({})", w.say, w.detail.trim()) });
    }
}

/// For this crate's tests, and only when they give a test key too: where to stop dead, what to let fail.
#[derive(Default)]
struct Hooks {
    die: String,
    #[cfg_attr(windows, allow(dead_code))]
    fail: String,
    #[cfg_attr(windows, allow(dead_code))]
    no_exchange: bool,
    /// The answer to Windows' message that there is no Junction any more.
    #[cfg_attr(unix, allow(dead_code))]
    retry: bool,
}

impl Hooks {
    fn read(test: bool) -> Hooks {
        let v = |k: &str| if test { std::env::var(k).unwrap_or_default() } else { String::new() };
        Hooks { die: v("JX_UPDATE_TEST_DIE"), fail: v("JX_UPDATE_TEST_FAIL"), no_exchange: !v("JX_UPDATE_TEST_NO_EXCHANGE").is_empty(), retry: !v("JX_UPDATE_TEST_RETRY").is_empty() }
    }

    fn at(&self, step: &str) {
        if self.die == step {
            #[cfg(unix)]
            unsafe {
                libc::kill(libc::getpid(), libc::SIGKILL);
            }
            std::process::exit(99);
        }
    }

    #[cfg(unix)]
    fn fails(&self, step: &str) -> io::Result<()> {
        if self.fail == step {
            return Err(io::Error::other(format!("a test let {step} fail")));
        }
        Ok(())
    }
}

// ---------------------------------------------------------------- the installed copy

/// The copy of Junction an update replaces.
struct Target {
    /// What --target named, links resolved.
    path: PathBuf,
    /// Every program of this copy runs from in here.
    root: PathBuf,
}

/// The new version, or the old one, as a release file holds it: what one rename exchanges.
#[cfg(unix)]
fn swapped(copy: &Path) -> PathBuf {
    if cfg!(target_os = "macos") {
        copy.to_path_buf()
    } else {
        copy.join("usr")
    }
}

/// The path with its links resolved; as given where the disk cannot tell (some RAM disks on Windows).
fn real(p: &Path) -> io::Result<PathBuf> {
    p.canonicalize().or_else(|e| if p.exists() { std::path::absolute(p) } else { Err(e) })
}

impl Target {
    fn find(p: &Path) -> Out<Target> {
        let lost = because("Junction's own folder could not be found.");
        let path = real(p).map_err(&lost)?;
        if path.to_str().is_none() {
            return Err(why("Junction's folder has a name an update cannot handle."));
        }
        let not = |detail: &str| Why { say: "This copy of Junction cannot update itself.".into(), detail: format!("{}: {detail}", path.display()) };
        #[cfg(target_os = "macos")]
        {
            if path.extension().is_none_or(|e| e != "app") || !path.join("Contents/Info.plist").is_file() {
                return Err(not("not an app"));
            }
            Ok(Target { root: path.clone(), path })
        }
        #[cfg(target_os = "linux")]
        {
            let root = path.join("usr").canonicalize().map_err(&lost)?;
            // the whole of usr/ is replaced: it must be Junction's alone, not the system's own /usr
            let shared = fs::read_dir(&root).map_err(&lost)?.flatten().map(|e| e.file_name()).find(|n| !["bin", "lib", "share"].iter().any(|own| n == own));
            if path.parent().is_none() || shared.is_some() || !root.join("bin/junction").is_file() {
                return Err(not(&format!("usr/ is not Junction's alone {shared:?}")));
            }
            Ok(Target { path, root })
        }
        #[cfg(windows)]
        {
            let path = procs::plain(&path);
            let bin = path.parent().filter(|b| b.file_name().is_some_and(|n| n.eq_ignore_ascii_case("bin")));
            match bin.and_then(Path::parent) {
                Some(root) if root.parent().is_some() => Ok(Target { root: root.to_path_buf(), path: path.clone() }),
                _ => Err(not("not in a bin folder")),
            }
        }
    }

    /// There is no junction.exe: the installer was stopped between its moves, or could not take them back.
    #[cfg(windows)]
    fn gone(&self) -> bool {
        matches!(self.path.try_exists(), Ok(false))
    }

    /// The hidden folder beside the installed copy where a version is unpacked that its own folder cannot be renamed from.
    #[cfg(unix)]
    fn beside(&self) -> PathBuf {
        let dir = if cfg!(target_os = "macos") { self.path.parent().unwrap_or(&self.path) } else { &self.path };
        dir.join(".junction-update")
    }

    /// This program's environment without what the installed copy's launcher put into it (usr/bin/junction, on Linux):
    /// the new version must not find the old one's libraries and data, and the system's own programs need neither.
    #[cfg(unix)]
    fn environment(&self, c: &mut Command) {
        if let Some(v) = std::env::var_os("LD_LIBRARY_PATH") {
            let own = |p: &PathBuf| p.as_os_str().is_empty() || p.starts_with(&self.root) || p.to_string_lossy().contains("/junction/fallback-libs/");
            match std::env::join_paths(std::env::split_paths(&v).filter(|p| !own(p))) {
                Ok(rest) if !rest.is_empty() => c.env("LD_LIBRARY_PATH", rest),
                _ => c.env_remove("LD_LIBRARY_PATH"),
            };
        }
        if std::env::var_os("KICAD_STOCK_DATA_HOME").is_some_and(|p| Path::new(&p).starts_with(&self.root)) {
            c.env_remove("KICAD_STOCK_DATA_HOME");
        }
    }
}

fn right_platform(platform: &str) -> Out<()> {
    if platform != PLATFORM {
        return Err(why(format!("This copy of Junction is for {PLATFORM} and cannot install an update for {platform}.")));
    }
    Ok(())
}

// ---------------------------------------------------------------- files

/// An exclusive lock on a file, given back when dropped or when this program ends in any way.  The programs this one starts
/// do not hold it.
struct Lock(#[allow(dead_code)] File);

impl Lock {
    /// None: another program still had it after `wait`.  A disk without locks (some network folders) is no reason not to
    /// update: Junction takes it the same way.
    fn take(path: &Path, wait: Duration) -> io::Result<Option<Lock>> {
        let f = File::options().read(true).write(true).create(true).truncate(false).open(path)?;
        let start = Instant::now();
        loop {
            match f.try_lock() {
                Ok(()) => return Ok(Some(Lock(f))),
                Err(fs::TryLockError::WouldBlock) if start.elapsed() >= wait => return Ok(None),
                Err(fs::TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(50)),
                Err(fs::TryLockError::Error(e)) if no_locks_here(&e) => return Ok(Some(Lock(f))),
                Err(fs::TryLockError::Error(e)) => return Err(e),
            }
        }
    }
}

fn no_locks_here(e: &io::Error) -> bool {
    #[cfg(unix)]
    let codes = [libc::ENOLCK, libc::ENOSYS, libc::ENOTSUP, libc::EOPNOTSUPP];
    #[cfg(windows)]
    let codes = {
        use windows_sys::Win32::Foundation::{ERROR_INVALID_FUNCTION, ERROR_NOT_SUPPORTED};
        [ERROR_INVALID_FUNCTION as i32, ERROR_NOT_SUPPORTED as i32]
    };
    codes.contains(&e.raw_os_error().unwrap_or(0))
}

/// Written whole or not at all.
fn write_whole(path: &Path, v: &Value) -> io::Result<()> {
    let tmp = path.with_extension("tmp");
    let written = File::create(&tmp).and_then(|mut f| {
        f.write_all(format!("{v}\n").as_bytes())?;
        f.sync_all()
    });
    let put = || {
        // a virus scanner has a new file open for a moment, and Windows does not rename it then
        let mut again = if cfg!(windows) { 20 } else { 0 };
        loop {
            match fs::rename(&tmp, path) {
                Err(_) if again > 0 => again -= 1,
                done => return done,
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    };
    written.and_then(|()| put()).inspect_err(|_| {
        let _ = fs::remove_file(&tmp);
    })
}

/// Removes a folder and all in it, also when it holds folders nothing may be removed from; links are removed, not followed.
fn remove_tree(p: &Path) -> io::Result<()> {
    let mut last = Ok(());
    for again in 0..4 {
        last = match fs::symlink_metadata(p) {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            Ok(md) if !md.is_dir() => fs::remove_file(p),
            _ => fs::remove_dir_all(p),
        };
        if last.is_ok() {
            return last;
        }
        #[cfg(unix)]
        if fs::symlink_metadata(p).is_ok_and(|md| md.is_dir()) {
            open_up(p);
        }
        // a program that an earlier, killed run started may still be writing here
        std::thread::sleep(Duration::from_millis(100 << again));
    }
    last
}

#[cfg(unix)]
fn open_up(dir: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        if e.file_type().is_ok_and(|t| t.is_dir()) {
            open_up(&e.path());
        }
    }
}

/// How many files `dir` holds and their bytes: enough to see that an unpacked version is still all there.
#[cfg(unix)]
fn measure(dir: &Path) -> io::Result<(u64, u64)> {
    let (mut files, mut bytes) = (0, 0);
    for e in fs::read_dir(dir)? {
        let e = e?;
        let md = e.metadata()?;
        if md.is_dir() {
            let (f, b) = measure(&e.path())?;
            files += f;
            bytes += b;
        } else {
            files += 1;
            bytes += if md.is_file() { md.len() } else { 0 };
        }
    }
    Ok((files, bytes))
}

/// The leftovers of installs under a name nothing else uses, in `dir`.
fn remove_old_copies(dir: &Path, log: &Log) {
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        if e.file_name().to_string_lossy().starts_with(OLD) {
            log.say(format_args!("removing {}", e.path().display()));
            let _ = remove_tree(&e.path());
        }
    }
}

const OLD: &str = ".junction-old-";

// ---------------------------------------------------------------- getting a version ready

/// prepared.json: what prepare-update leaves for install-update, written last.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
struct Prepared {
    version: String,
    platform: String,
    target: String,
    /// The unpacked version: like `target`, an .app or a folder that holds usr/.  Null on Windows, where the installer unpacks.
    new: Option<String>,
    files: u64,
    bytes: u64,
}

/// The unpacked copy in a staging folder.
#[cfg(unix)]
fn copy_in(stage: &Path) -> PathBuf {
    if cfg!(target_os = "macos") {
        stage.join("Junction.app")
    } else {
        stage.to_path_buf()
    }
}

/// The version in `dir` when prepare-update left it ready for `t` and it is still all there.  `new` is looked for only in the
/// two places prepare-update puts it: the install moves and deletes what is there.
fn ready(dir: &Path, version: &str, t: &Target) -> Result<Prepared, String> {
    let text = fs::read_to_string(dir.join("prepared.json")).map_err(|e| format!("prepared.json: {e}"))?;
    let p: Prepared = serde_json::from_str(&text).map_err(|e| format!("prepared.json: {e}"))?;
    if p.version != version || p.platform != PLATFORM || Path::new(&p.target) != t.path {
        return Err(format!("it was made ready as {} for {}", p.version, p.target));
    }
    #[cfg(unix)]
    {
        let new = PathBuf::from(p.new.clone().unwrap_or_default());
        if new != copy_in(&dir.join("new")) && new != copy_in(&t.beside().join(version).join("new")) {
            return Err(format!("it was unpacked in {}", new.display()));
        }
        let found = measure(&new).map_err(|e| format!("{}: {e}", new.display()))?;
        if found != (p.files, p.bytes) {
            return Err(format!("{} files and {} bytes were unpacked, {} and {} are there", p.files, p.bytes, found.0, found.1));
        }
    }
    Ok(p)
}

/// Checks the release in `dir` and gets it ready for `target`.  The answer is prepare-update's line.
pub fn prepare(dir: &Path, platform: &str, target: &Path, keys: &[String], test: bool) -> Value {
    let log = Log(None);
    match prepare_in(dir, platform, target, keys, &Hooks::read(test), &log) {
        Ok(p) => {
            let mut v = json!({ "ok": true });
            v.as_object_mut().unwrap().extend(json!(p).as_object().unwrap().clone());
            v
        }
        Err(w) => {
            log.why(&w);
            json!({ "ok": false, "error": w.say })
        }
    }
}

fn prepare_in(dir: &Path, platform: &str, target: &Path, keys: &[String], hooks: &Hooks, log: &Log) -> Out<Prepared> {
    const DAMAGED: &str = "The download is damaged or incomplete.";
    right_platform(platform)?;
    let dir = &real(dir).map_err(because("The download could not be found."))?;
    let t = Target::find(target)?;
    let Some(_lock) = Lock::take(&dir.join("prepare.lock"), PREPARE_WAIT).map_err(because("The download's folder could not be locked."))? else {
        return Err(why("Another Junction is still getting this update ready."));
    };
    if !dir.join("update.json").is_file() || !dir.join("update.sig").is_file() {
        return Err(why(DAMAGED));
    }
    let unsigned = |e: anyhow::Error| Why { say: "The download is not signed by Junction, so it is not used.".into(), detail: format!("{e:#}") };
    let m = update::manifest(dir, keys, None).map_err(unsigned)?;
    if m.platform != PLATFORM {
        return Err(why(format!("The download is for {}, not for this computer.", m.platform)));
    }
    if !plain_name(&m.version) {
        return Err(why(DAMAGED));
    }
    log.say(format_args!("getting Junction {} ready for {}", m.version, t.path.display()));
    #[cfg(unix)]
    match ready(dir, &m.version, &t) {
        Ok(p) => {
            log.say("it was ready already");
            return Ok(p);
        }
        Err(e) => log.say(format_args!("not ready yet: {e}")),
    }
    let _ = fs::remove_file(dir.join("prepared.json"));
    if let Some(d) = dir.parent() {
        remove_old_copies(d, log);
    }
    let path = dir.join(&m.file);
    let checked = File::open(&path).map_err(anyhow::Error::from).and_then(|mut f| update::matches(&mut f, &m));
    checked.map_err(|e| Why { say: DAMAGED.into(), detail: format!("{e:#}") })?;
    log.say("the download is signed and whole");
    hooks.at("checked");
    #[cfg(unix)]
    let p = unpack(dir, &path, &m, &t, hooks, log)?;
    #[cfg(windows)]
    let p = Prepared { version: m.version.clone(), platform: m.platform.clone(), target: t.path.to_string_lossy().into(), new: None, files: 0, bytes: 0 };
    hooks.at("unpacked");
    write_whole(&dir.join("prepared.json"), &json!(p)).map_err(because("The update could not be unpacked."))?;
    log.say("ready");
    Ok(p)
}

/// A version that names a folder inside Dir() and nothing else.
fn plain_name(v: &str) -> bool {
    !v.is_empty() && !v.starts_with('.') && v.len() < 64 && v.chars().all(|c| c.is_ascii_alphanumeric() || ".-+_".contains(c))
}

/// Unpacks the release and starts it once.
#[cfg(unix)]
fn unpack(dir: &Path, file: &Path, m: &update::UpdateManifest, t: &Target, hooks: &Hooks, log: &Log) -> Out<Prepared> {
    const NOT_UNPACKED: &str = "The update could not be unpacked.";
    clear(dir, &m.version, t, log)?;
    let stage = staging(dir, &m.version, t, log)?;
    let need = m.size.saturating_mul(7) / 2 + (64 << 20);
    if let Some(free) = free_space(stage.parent().unwrap_or(dir)).filter(|free| *free < need) {
        return Err(Why { say: format!("There is not enough free space on the disk: {} MB are needed.", need >> 20), detail: format!("{free} bytes free") });
    }
    fs::create_dir_all(&stage).map_err(because(NOT_UNPACKED))?;
    let new = copy_in(&stage);
    log.say(format_args!("unpacking into {}", stage.display()));
    let r = take_out(file, dir, &new, m, t, log).and_then(|()| {
        hooks.at("copied");
        trial(&new, dir, t, &m.version, log)?;
        // counted after the trial, so that nothing it might have left is taken for a change
        let (files, bytes) = measure(&new).map_err(because(NOT_UNPACKED))?;
        flush(&new);
        Ok(Prepared { version: m.version.clone(), platform: m.platform.clone(), target: t.path.to_string_lossy().into(), new: Some(new.to_string_lossy().into()), files, bytes })
    });
    if r.is_err() {
        // half a version is of no use to anyone
        let _ = clear(dir, &m.version, t, log);
    } else if let Ok(others) = fs::read_dir(t.beside()) {
        for e in others.flatten().filter(|e| e.file_name() != m.version.as_str()) {
            // an older version's, unless a prepare-update is at work on it: what is counted there must stay whole
            let theirs = dir.with_file_name(e.file_name());
            let free = Lock::take(&theirs.join("prepare.lock"), Duration::ZERO);
            if matches!(free, Ok(Some(_))) || !theirs.exists() {
                let _ = remove_tree(&e.path());
            }
        }
    }
    r
}

/// Removes what an earlier run left of this version, and old versions an install did not get to delete.
#[cfg(unix)]
fn clear(dir: &Path, version: &str, t: &Target, log: &Log) -> Out<()> {
    let _ = fs::remove_file(dir.join("prepared.json"));
    #[cfg(target_os = "macos")]
    unmount(&dir.join("mnt"), dir, log)?;
    let beside = t.beside();
    for p in [dir.join("new"), dir.join("trial"), dir.join("probe"), beside.join(version)] {
        if fs::symlink_metadata(&p).is_ok() {
            log.say(format_args!("removing {}", p.display()));
            remove_tree(&p).map_err(because("What an earlier update left could not be removed."))?;
        }
    }
    let _ = fs::remove_dir(&beside);
    if let Some(d) = beside.parent() {
        remove_old_copies(d, log);
    }
    Ok(())
}

/// Where to unpack: in the version's own folder when a rename reaches the installed copy from there, else beside that copy.
/// Trying it is the only sure way to know, and shows that this account may change the folder at all.
#[cfg(unix)]
fn staging(dir: &Path, version: &str, t: &Target, log: &Log) -> Out<PathBuf> {
    let not_allowed = because(NOT_ALLOWED);
    let beside = t.beside().join(version);
    fs::create_dir_all(&beside).map_err(&not_allowed)?;
    let done = |stage: PathBuf| {
        let _ = remove_tree(&beside);
        let _ = fs::remove_dir(t.beside());
        // moving a folder elsewhere changes the folder itself (its ..)
        let c = c_path(&swapped(&t.path)).map_err(&not_allowed)?;
        if unsafe { libc::access(c.as_ptr(), libc::W_OK) } != 0 {
            return Err(not_allowed(io::Error::last_os_error()));
        }
        Ok(stage.join("new"))
    };
    let probe = dir.join("probe");
    let moved = fs::create_dir(&probe).and_then(|()| fs::rename(&probe, beside.join("probe")));
    let _ = fs::remove_dir(&probe);
    match moved {
        Ok(()) => done(dir.to_path_buf()),
        Err(e) => {
            log.say(format_args!("no rename reaches from {} to {}: {e}", dir.display(), t.path.display()));
            done(beside.clone())
        }
    }
}

#[cfg(unix)]
fn free_space(p: &Path) -> Option<u64> {
    let p = p.ancestors().find(|a| a.is_dir())?;
    let c = c_path(p).ok()?;
    #[cfg(target_os = "macos")]
    unsafe {
        // statvfs counts in 32 bits there
        let mut s: libc::statfs = std::mem::zeroed();
        (libc::statfs(c.as_ptr(), &mut s) == 0).then(|| s.f_bavail * s.f_bsize as u64)
    }
    #[cfg(not(target_os = "macos"))]
    unsafe {
        let mut s: libc::statvfs = std::mem::zeroed();
        (libc::statvfs(c.as_ptr(), &mut s) == 0).then(|| s.f_bavail * s.f_frsize)
    }
}

/// The new version is on the disk, not only in memory, before a rename makes it the installed one.
#[cfg(unix)]
fn flush(dir: &Path) {
    #[cfg(target_os = "linux")]
    if let Ok(f) = File::open(dir) {
        use std::os::fd::AsRawFd;
        if unsafe { libc::syncfs(f.as_raw_fd()) } == 0 {
            return;
        }
    }
    let _ = dir;
    unsafe { libc::sync() };
}

// ---- running the system's programs, and the new version's

/// How a program ended.
#[cfg(unix)]
#[derive(Debug)]
struct Ran {
    /// None: it was stopped, because it took too long.
    status: Option<std::process::ExitStatus>,
    /// All it said.
    text: String,
}

#[cfg(unix)]
impl Ran {
    fn ok(&self) -> bool {
        self.status.is_some_and(|s| s.success())
    }
}

/// "exit status: 0 after 0.1 s", for the log.
#[cfg(unix)]
fn end(r: &io::Result<Ran>, start: Instant) -> String {
    let how = match r {
        Ok(Ran { status: Some(s), .. }) => s.to_string(),
        Ok(_) => "stopped, it took too long".into(),
        Err(e) => e.to_string(),
    };
    format!("{how} after {:.1} s", start.elapsed().as_secs_f64())
}

/// Runs a program to its end, or for `limit`; what it says goes through a file in `scratch`, which it can never fill up as
/// it could a pipe.
#[cfg(unix)]
fn run(c: &mut Command, scratch: &Path, limit: Duration) -> io::Result<Ran> {
    use std::os::unix::process::CommandExt;
    let said = scratch.join("output.txt");
    let f = File::create(&said)?;
    c.stdin(Stdio::null()).stdout(f.try_clone()?).stderr(f).process_group(0);
    #[cfg(target_os = "linux")]
    unsafe {
        // a tool does not go on writing after this program was killed
        c.pre_exec(|| {
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
            Ok(())
        });
    }
    let r = c.spawn().and_then(|mut child| {
        let start = Instant::now();
        loop {
            if let Some(s) = child.try_wait()? {
                return Ok(Some(s));
            }
            if start.elapsed() >= limit {
                unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
                child.wait()?;
                return Ok(None);
            }
            std::thread::sleep(Duration::from_millis(if start.elapsed().as_secs() < 2 { 5 } else { 50 }));
        }
    });
    let text = fs::read(&said).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    let _ = fs::remove_file(&said);
    Ok(Ran { status: r?, text })
}

/// A program of the system's; `say` is what the person reads when it fails.
#[cfg(unix)]
fn tool(program: &str, args: &[&std::ffi::OsStr], dir: &Path, t: &Target, minutes: u64, say: &'static str, log: &Log) -> Out<String> {
    let name = Path::new(program).file_name().unwrap_or_default().to_string_lossy();
    let mut c = Command::new(program);
    t.environment(&mut c);
    c.args(args).env("LC_ALL", "C").current_dir(dir);
    let start = Instant::now();
    let r = run(&mut c, dir, Duration::from_secs(minutes * 60));
    log.say(format_args!("{name}: {}", end(&r, start)));
    let r = r.map_err(|e| match e.kind() {
        ErrorKind::NotFound => why(format!("The program {name}, which the update needs, is missing on this computer.")),
        _ => because(say)(e),
    })?;
    if r.ok() {
        return Ok(r.text);
    }
    // on a full disk there may have been no room for its words either
    let full = ["No space left on device", "Disk quota exceeded"].iter().any(|s| r.text.contains(s)) || free_space(dir).is_some_and(|free| free < 16 << 20);
    Err(Why { say: if full { FULL } else { say }.into(), detail: format!("{name}: {}", r.text.chars().take(2000).collect::<String>()) })
}

// ---- taking the new version out of its release file

#[cfg(target_os = "linux")]
fn take_out(file: &Path, dir: &Path, new: &Path, _m: &update::UpdateManifest, t: &Target, log: &Log) -> Out<()> {
    use std::os::unix::fs::PermissionsExt;
    tool("tar", &["-xzo".as_ref(), "-f".as_ref(), file.as_ref(), "-C".as_ref(), new.as_ref()], dir, t, 20, "The update could not be unpacked.", log)?;
    for name in ["junction", "Junction"] {
        let program = new.join("usr/bin").join(name);
        if !fs::metadata(&program).is_ok_and(|md| md.is_file() && md.permissions().mode() & 0o100 != 0) {
            return Err(Why { say: "The download does not hold Junction.".into(), detail: format!("{} is missing", program.display()) });
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn take_out(file: &Path, dir: &Path, new: &Path, m: &update::UpdateManifest, t: &Target, log: &Log) -> Out<()> {
    let mnt = dir.join("mnt");
    fs::create_dir_all(&mnt).map_err(because("The disk image could not be opened."))?;
    let attach = ["attach", "-nobrowse", "-readonly", "-noautoopen", "-noverify", "-mountpoint"];
    let args: Vec<&std::ffi::OsStr> = attach.iter().map(|a| a.as_ref()).chain([mnt.as_os_str(), file.as_os_str()]).collect();
    let mut opened = Err(why(""));
    for again in 0..3 {
        // it is busy at times, with the image that was closed just before for one
        std::thread::sleep(Duration::from_secs(2 * again));
        opened = tool("/usr/bin/hdiutil", &args, dir, t, 5, "The disk image could not be opened.", log);
        if opened.is_ok() {
            break;
        }
    }
    let copied = opened.and_then(|_| {
        let app = fs::read_dir(&mnt).into_iter().flatten().flatten().map(|e| e.path()).find(|p| p.extension().is_some_and(|e| e == "app") && !p.is_symlink());
        let app = app.ok_or_else(|| why("The download does not hold Junction."))?;
        tool("/usr/bin/ditto", &[app.as_ref(), new.as_ref()], dir, t, 20, "The update could not be unpacked.", log)
    });
    if let Err(w) = unmount(&mnt, dir, log) {
        log.why(&w);
    }
    copied?;
    unquarantine(new);
    let strict = ["--verify", "--deep", "--strict"].iter().map(|a| a.as_ref()).chain([new.as_os_str()]).collect::<Vec<&std::ffi::OsStr>>();
    tool("/usr/bin/codesign", &strict, dir, t, 10, "The new app's code signature is not valid.", log)?;
    let plist = |app: &Path, key: &str| -> Out<String> {
        let (print, info) = (format!("Print :{key}"), app.join("Contents/Info.plist"));
        let v = tool("/usr/libexec/PlistBuddy", &["-c".as_ref(), print.as_ref(), info.as_ref()], dir, t, 1, "The new app could not be read.", log)?;
        Ok(v.trim().to_string())
    };
    let (ours, theirs) = (plist(&t.path, "CFBundleIdentifier")?, plist(new, "CFBundleIdentifier")?);
    if ours != theirs {
        return Err(Why { say: "The download is another app, not Junction.".into(), detail: format!("{theirs}, not {ours}") });
    }
    let version = plist(new, "CFBundleShortVersionString")?;
    if version != m.version {
        return Err(why(format!("The download holds Junction {version}, not {}.", m.version)));
    }
    // Finder and the Dock look again at an app whose folder is new
    let _ = File::open(new).and_then(|f| f.set_modified(std::time::SystemTime::now()));
    Ok(())
}

/// Closes the disk image an update was copied from, this run's or a killed one's.
#[cfg(target_os = "macos")]
fn unmount(mnt: &Path, dir: &Path, log: &Log) -> Out<()> {
    use std::os::unix::fs::MetadataExt;
    for again in 0..5 {
        let (Ok(a), Ok(b)) = (fs::metadata(mnt), fs::metadata(dir)) else { return Ok(()) };
        if a.dev() == b.dev() {
            // only ever an empty folder: never what is in the image
            let _ = fs::remove_dir(mnt);
            return Ok(());
        }
        let mut c = Command::new("/usr/bin/hdiutil");
        c.arg("detach").arg(mnt).args((again > 0).then_some("-force")).current_dir(dir);
        let start = Instant::now();
        let r = run(&mut c, dir, Duration::from_secs(60));
        log.say(format_args!("closing the disk image: {} {}", end(&r, start), r.map(|r| r.text).unwrap_or_default().trim()));
        std::thread::sleep(Duration::from_millis(200 * again));
    }
    Err(why("The disk image could not be closed again."))
}

/// Takes the mark off that makes macOS ask about an app from the internet: this one's signature was checked.
#[cfg(target_os = "macos")]
fn unquarantine(p: &Path) {
    use std::os::unix::ffi::OsStrExt;
    if let Ok(c) = std::ffi::CString::new(p.as_os_str().as_bytes()) {
        unsafe { libc::removexattr(c.as_ptr(), c"com.apple.quarantine".as_ptr(), libc::XATTR_NOFOLLOW) };
    }
    if fs::symlink_metadata(p).is_ok_and(|md| md.is_dir()) {
        for e in fs::read_dir(p).into_iter().flatten().flatten() {
            unquarantine(&e.path());
        }
    }
}

// ---- the trial start

#[cfg(unix)]
const TRIAL_BOARD: &str = r#"(kicad_pcb (version 20240108) (generator "trial") (generator_version "9.0")
  (general (thickness 1.6) (legacy_teardrops no))
  (paper "A4")
  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
  (setup (pad_to_mask_clearance 0))
  (net 0 "")
  (gr_rect (start 0 0) (end 20 20) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts") (uuid "6f1a7c55-0001-4000-8000-000000000001"))
)
"#;

#[cfg(unix)]
const TRIAL_SHEET: &str = r#"(kicad_sch (version 20231120) (generator "trial") (generator_version "8.0")
  (uuid "6f1a7c55-0002-4000-8000-000000000001") (paper "A4") (lib_symbols)
  (sheet_instances (path "/" (page "1"))))
"#;

/// Starts the new version once before it replaces anything: a release that needs a newer system, or a library this one lacks,
/// is found here.  `version` starts the program; the other two calls load the board and the schematic editor
/// (_pcbnew.kiface, _eeschema.kiface), whose libraries are most of the release.  A later release may answer those two
/// differently, so only a part that does not load, a crash or no answer at all counts against it.  The home folder it sees is
/// a scratch one: it neither reads nor writes the person's settings.
#[cfg(unix)]
fn trial(new: &Path, dir: &Path, t: &Target, version: &str, log: &Log) -> Out<()> {
    let bad = because("The new version could not be tried out.");
    let home = dir.join("trial");
    fs::create_dir_all(&home).map_err(&bad)?;
    fs::write(home.join("trial.kicad_pcb"), TRIAL_BOARD).map_err(&bad)?;
    fs::write(home.join("trial.kicad_sch"), TRIAL_SHEET).map_err(&bad)?;
    let calls: [(&[&str], &str); 3] = [
        (&["version"], ""),
        (&["pcb", "export", "pos", "-o", "trial.pos", "trial.kicad_pcb"], "trial.pos"),
        (&["sch", "export", "netlist", "-o", "trial.net", "trial.kicad_sch"], "trial.net"),
    ];
    for (args, result) in calls {
        for last in [false, true] {
            let mut c = if cfg!(target_os = "macos") {
                Command::new(new.join("Contents/MacOS/kicad-cli"))
            } else {
                // the launcher finds the release's own libraries, as it does for the person
                let mut c = Command::new(new.join("usr/bin/junction"));
                c.arg("kicad-cli");
                c
            };
            t.environment(&mut c);
            for (k, _) in std::env::vars_os() {
                let k = k.to_string_lossy().into_owned();
                if ["KICAD", "JUNCTION", "JX_", "PYTHON", "APPDIR"].iter().any(|p| k.starts_with(p)) {
                    c.env_remove(k);
                }
            }
            for k in ["HOME", "CFFIXED_USER_HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "KICAD_CONFIG_HOME", "KICAD_CACHE_HOME", "KICAD_DOCUMENTS_HOME"] {
                c.env(k, &home);
            }
            // a Python in the release must not leave compiled files in it: its code signature would no longer hold
            c.args(args).current_dir(&home).env("PYTHONDONTWRITEBYTECODE", "1");
            let start = Instant::now();
            let r = run(&mut c, dir, Duration::from_secs(120));
            log.say(format_args!("trial: kicad-cli {}: {}", args.join(" "), end(&r, start)));
            let worked = r.as_ref().is_ok_and(|r| if result.is_empty() { r.ok() } else { home.join(result).is_file() });
            if worked {
                break;
            }
            let (reason, text) = match &r {
                Ok(r) => (did_not_start(r, result.is_empty()), r.text.clone()),
                Err(e) => (Some(not_run(e)), e.to_string()),
            };
            log.say(format_args!("it said: {}", text.trim().chars().take(4000).collect::<String>()));
            match reason {
                None => break,
                // once more: a computer that is busy or short of memory is not one it does not run on
                Some(_) if !last => {}
                Some(reason) => return Err(Why { say: format!("Junction {version} does not start on this computer: {reason}."), detail: text }),
            }
        }
    }
    let _ = remove_tree(&home);
    Ok(())
}

#[cfg(unix)]
fn not_run(e: &io::Error) -> String {
    match e.raw_os_error() {
        Some(libc::ENOEXEC) => "it is made for another processor".into(),
        #[cfg(target_os = "macos")]
        Some(libc::EBADARCH) => "it is made for another processor".into(),
        Some(libc::ENOENT) => "a part of it is missing".into(),
        _ => e.to_string().split(" (os error").next().unwrap_or_default().to_lowercase(),
    }
}

/// Why a program did not run, in a few words; None when it did.  One that `must` succeed also fails by its exit code, any
/// other only by what the system says when a part of a program cannot be loaded, or by a crash.
#[cfg(unix)]
fn did_not_start(r: &Ran, must: bool) -> Option<String> {
    use std::os::unix::process::ExitStatusExt;
    let Some(status) = r.status else { return Some("it did not answer in time".into()) };
    let file = |s: &str| s.trim().trim_matches(['\'', '"', '`']).rsplit('/').next().unwrap_or_default().to_string();
    let between = |line: &str, a: &str, b: &str| -> Option<String> {
        let from = line.find(a)? + a.len();
        Some(line[from..].split(b).next()?.trim().to_string())
    };
    for line in r.text.lines() {
        if line.contains("' not found (required by") {
            // version `GLIBC_2.39' not found (required by ...)
            return Some(format!("it needs a newer system ({})", between(line, "version `", "'").unwrap_or_default()));
        }
        if line.contains("which is newer than running OS") || line.contains("was built for newer") {
            // built for macOS 15.0 which is newer than running OS
            let v = between(line, "built for macOS ", " ").unwrap_or_default();
            return Some(if v.is_empty() { "it needs a newer macOS".into() } else { format!("it needs macOS {v} or newer") });
        }
    }
    for line in r.text.lines() {
        if let Some((before, _)) = line.split_once(": cannot open shared object file") {
            return Some(format!("{} is missing", file(before.rsplit(": ").next().unwrap_or(before))));
        }
        if let Some(lib) = between(line, "Library not loaded: ", "\n") {
            return Some(format!("{} is missing", file(&lib)));
        }
        if ["undefined symbol", "symbol lookup error", "Symbol not found"].iter().any(|s| line.contains(s)) {
            return Some("a library of this system does not fit it".into());
        }
    }
    if ["Failed to load kiface", "Failed to load shared library", "error while loading shared libraries"].iter().any(|s| r.text.contains(s)) {
        return Some("a part of it does not load".into());
    }
    if let Some(s) = status.signal() {
        return Some(format!("it crashed (signal {s})"));
    }
    match status.code() {
        // a shell that could not run it
        // macOS sh can report ENOENT as 126, the same code it uses for EACCES.
        Some(126) if must && r.text.contains("No such file or directory") => Some("a part of it is missing".into()),
        Some(126) if must => Some("a part of it may not be run".into()),
        Some(127) if must => Some("a part of it is missing".into()),
        Some(code) if must && code != 0 => {
            let first: String = r.text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or_default().chars().take(60).collect();
            Some(if first.is_empty() { format!("it ended with code {code}") } else { first.trim_end_matches('.').to_string() })
        }
        _ => None,
    }
}

// ---------------------------------------------------------------- putting it in place

pub struct Install {
    pub dir: PathBuf,
    pub platform: String,
    pub target: PathBuf,
    pub version: String,
    /// The Junction that is closing.
    pub pid: Option<u32>,
    pub relaunch: bool,
    /// That Junction's window, for Windows' permission prompt.
    #[cfg_attr(unix, allow(dead_code))]
    pub window: isize,
    #[cfg_attr(unix, allow(dead_code))]
    pub keys: Vec<String>,
    pub test: bool,
    /// How long that Junction may take to end, and after it the other programs of the copy.
    pub limit: Duration,
    pub patience: Duration,
}

#[derive(Debug, Clone, PartialEq)]
enum Outcome {
    Installed,
    Failed(String),
    #[cfg_attr(unix, allow(dead_code))]
    Declined,
    Busy(String),
}

impl Outcome {
    fn name(&self) -> &'static str {
        match self {
            Outcome::Installed => "installed",
            Outcome::Failed(_) => "failed",
            Outcome::Declined => "declined",
            Outcome::Busy(_) => "busy",
        }
    }

    fn message(&self, version: &str) -> String {
        match self {
            Outcome::Installed => format!("Junction {version} was installed."),
            Outcome::Declined => "Windows was not given permission to install it.".into(),
            Outcome::Failed(s) | Outcome::Busy(s) => s.clone(),
        }
    }
}

impl From<Why> for Outcome {
    fn from(w: Why) -> Outcome {
        Outcome::Failed(w.say)
    }
}

/// The names of open programs, each once: "PCB Editor and kicad-cli".
fn names(open: &[procs::Proc]) -> String {
    let mut n: Vec<String> = open.iter().map(|p| p.name()).collect();
    n.sort();
    n.dedup();
    match n.pop() {
        Some(last) if n.is_empty() => last,
        Some(last) => format!("{} and {last}", n.join(", ")),
        None => String::new(),
    }
}

fn still_open(open: &[procs::Proc]) -> Outcome {
    let n = names(open);
    Outcome::Busy(format!("{n} {} still open.", if n.contains(" and ") { "were" } else { "was" }))
}

/// One install, from the lock to the result.
struct Job<'a> {
    o: &'a Install,
    dir: PathBuf,
    target: PathBuf,
    log: Log,
    hooks: Hooks,
    junction: Option<Watch>,
    /// The handshake line was given.
    told: bool,
    /// Whether the closing Junction has ended, once it was waited for.
    ended: Option<bool>,
    /// Junction must not be opened: the installer is still at work.
    stay: bool,
}

pub fn install(o: &Install) -> i32 {
    detach();
    // before anything that takes time: its number must not go to another program first
    let junction = o.pid.map(Watch::new);
    let start = real(&o.dir).and_then(|dir| Ok((Lock::take(&dir.join("install.lock"), INSTALL_WAIT)?, dir)));
    let (lock, dir) = match start {
        Ok((Some(lock), dir)) => (lock, dir),
        Ok((None, _)) => {
            answer("busy");
            return BUSY;
        }
        Err(e) => {
            answer(&format!("failed {}", because("The folder for updates cannot be used.")(e).say));
            return 1;
        }
    };
    #[cfg(windows)]
    let dir = procs::plain(&dir);
    // what an earlier install left; what is there from now on is about this one
    for f in ["relaunch", "result.json"] {
        let _ = fs::remove_file(dir.join(f));
    }
    // from here on not in a folder that is about to be moved or deleted
    let target = std::path::absolute(&o.target).unwrap_or(o.target.clone());
    let _ = std::env::set_current_dir(&dir);
    let log = Log(File::create(dir.join("install.log")).ok());
    log.say(format_args!("installing Junction {} over {} (waiting for {:?}, relaunch {})", o.version, o.target.display(), o.pid, o.relaunch));
    let mut job = Job { o, dir, target, log, hooks: Hooks::read(o.test), junction, told: false, ended: None, stay: false };
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| job.go())).unwrap_or_else(|p| {
        let text = p.downcast_ref::<String>().cloned().or_else(|| p.downcast_ref::<&str>().map(|s| s.to_string()));
        job.log.say(format_args!("stopped by an error: {}", text.unwrap_or_default()));
        Outcome::Failed("The installation stopped unexpectedly.".into())
    });
    job.tell(&outcome);
    if o.relaunch {
        job.junction_ended(o.limit);
    }
    job.finish(outcome, lock)
}

/// The line the closing Junction waits for.  Nobody reads after it, and the pipe ends with it.
fn answer(line: &str) {
    let _ = io::stdout().write_all(format!("{line}\n").as_bytes()).and_then(|()| io::stdout().flush());
    #[cfg(unix)]
    unsafe {
        let null = libc::open(c"/dev/null".as_ptr(), libc::O_RDWR);
        if null >= 0 {
            for fd in 0..3 {
                libc::dup2(null, fd);
            }
            libc::close(null);
        }
    }
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::System::Console::{GetStdHandle, SetStdHandle, STD_OUTPUT_HANDLE};
        let h = GetStdHandle(STD_OUTPUT_HANDLE);
        SetStdHandle(STD_OUTPUT_HANDLE, std::ptr::null_mut());
        if !h.is_null() && h != INVALID_HANDLE_VALUE {
            CloseHandle(h);
        }
    }
}

/// The pipe Junction reads is this program's alone, not the installer's too.
#[cfg(windows)]
fn detach() {
    use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
    use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
    for h in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        unsafe { SetHandleInformation(GetStdHandle(h), HANDLE_FLAG_INHERIT, 0) };
    }
}

/// Junction, and the terminal it may have been started from, can end without ending this.
#[cfg(unix)]
fn detach() {
    let open: Vec<i32> = fs::read_dir("/dev/fd").into_iter().flatten().flatten().filter_map(|e| e.file_name().to_str()?.parse().ok()).collect();
    unsafe {
        libc::setsid();
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
        // a lock or a connection Junction left open must not stay so because this still runs
        for fd in open.into_iter().filter(|fd| *fd > 2) {
            libc::close(fd);
        }
    }
}

impl Job<'_> {
    fn tell(&mut self, o: &Outcome) {
        if !std::mem::replace(&mut self.told, true) {
            answer(&match o {
                Outcome::Failed(s) => format!("failed {s}"),
                Outcome::Installed => "started".into(),
                o => o.name().into(),
            });
        }
    }

    fn started(&mut self) {
        self.log.say("started");
        self.tell(&Outcome::Installed);
        self.hooks.at("started");
    }

    fn go(&mut self) -> Outcome {
        let r = right_platform(&self.o.platform).and_then(|()| {
            if !plain_name(&self.o.version) {
                return Err(why("The update has no proper version."));
            }
            Target::find(&self.target)
        });
        match r.map(|t| self.replace(&t)) {
            Ok(o) => o,
            Err(w) => {
                self.log.why(&w);
                w.into()
            }
        }
    }

    /// Waits for the closing Junction to end.  When the person opens Junction again meanwhile (it leaves `relaunch` here and
    /// quits), the old one gets a little longer and no more: they are waiting for a window.
    fn junction_ended(&mut self, limit: Duration) -> bool {
        if let Some(known) = self.ended {
            return known;
        }
        let start = Instant::now();
        let mut asked: Option<Instant> = None;
        let mut ended = true;
        while self.junction.as_ref().is_some_and(|w| !w.wait(Duration::from_millis(100))) {
            if asked.is_none() && self.dir.join("relaunch").exists() {
                self.log.say("Junction was opened again");
                asked = Some(Instant::now());
            }
            if start.elapsed() >= limit || asked.is_some_and(|t| t.elapsed() >= self.o.patience * 2) {
                ended = false;
                break;
            }
        }
        self.log.say(if ended { "Junction has ended" } else { "Junction is still open" });
        self.ended = Some(ended);
        ended
    }

    /// The other programs of the copy that are still open after `patience`.
    fn others(&self, t: &Target, except: &[u32], patience: Duration) -> Vec<procs::Proc> {
        let start = Instant::now();
        loop {
            let open = procs::running_from(&t.root, except);
            if open.is_empty() || start.elapsed() >= patience {
                for p in &open {
                    self.log.say(format_args!("still open: {} {}", p.pid, p.exe.display()));
                }
                return open;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// result.json, Junction again if someone wants it, and the old version out of the way: in this order, so that the person
    /// waits for nothing they do not see.
    fn finish(&mut self, outcome: Outcome, lock: Lock) -> i32 {
        let message = outcome.message(&self.o.version);
        self.log.say(format_args!("{}: {message}", outcome.name()));
        let at = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
        let result = json!({ "version": self.o.version, "outcome": outcome.name(), "message": message, "at": at });
        let written = write_whole(&self.dir.join("result.json"), &result);
        if let Err(e) = &written {
            self.log.say(format_args!("result.json could not be written: {e}"));
        }
        self.hooks.at("result");
        // under names of their own, so that the next update can start while they are being deleted
        let old = if outcome == Outcome::Installed { self.set_aside() } else { vec![] };
        let mut args = take_relaunch(&self.dir);
        // The lock goes first: a Junction that finds it held asks for a relaunch and quits.  One that asked just before this
        // line is seen by the second look; one that asks after it sees the lock free, takes its `relaunch` back and starts.
        drop(lock);
        args = args.or_else(|| take_relaunch(&self.dir)).or_else(|| (self.o.relaunch && self.ended == Some(true)).then(Vec::new));
        if let Some(args) = args.filter(|_| !self.stay) {
            match self.open_junction(&args) {
                Ok(()) => self.log.say("Junction is open again"),
                Err(e) => self.log.say(format_args!("Junction did not open again: {e}")),
            }
        }
        self.hooks.at("relaunched");
        for p in old {
            match remove_tree(&p) {
                Ok(()) => self.log.say(format_args!("deleted {}", p.display())),
                Err(e) => self.log.say(format_args!("{} is left: {e}", p.display())),
            }
        }
        if written.is_err() {
            // the disk was full, and has room now
            let _ = write_whole(&self.dir.join("result.json"), &result);
        }
        match outcome {
            Outcome::Installed => 0,
            Outcome::Failed(_) => 1,
            Outcome::Busy(_) => BUSY,
            Outcome::Declined => DECLINED,
        }
    }

    /// Renames the release's folder, and the unpacked copy's when that is elsewhere, to what nothing but a deletion looks for.
    fn set_aside(&self) -> Vec<PathBuf> {
        #[cfg(unix)]
        let elsewhere = Target::find(&self.target).ok().map(|t| t.beside().join(&self.o.version));
        #[cfg(windows)]
        let elsewhere = None;
        let mut out = Vec::new();
        for p in elsewhere.into_iter().chain([self.dir.join(&self.o.version)]).filter(|p| p.is_dir()) {
            let beside = p.parent().filter(|d| d.ends_with(".junction-update"));
            let old = beside.and_then(Path::parent).unwrap_or(&self.dir).join(format!("{OLD}{}", std::process::id()));
            let _ = remove_tree(&old);
            match fs::rename(&p, &old) {
                Ok(()) => out.push(old),
                Err(e) => {
                    self.log.say(format_args!("{} keeps its name: {e}", p.display()));
                    out.push(p.clone());
                }
            }
            if let Some(d) = beside {
                let _ = fs::remove_dir(d);
            }
        }
        out
    }
}

/// What Junction is opened with, when another start of it asked for that meanwhile.  Deleting the file takes the job on.
fn take_relaunch(dir: &Path) -> Option<Vec<String>> {
    let p = dir.join("relaunch");
    let text = fs::read_to_string(&p).unwrap_or_default();
    fs::remove_file(&p).ok()?;
    Some(serde_json::from_str(&text).unwrap_or_default())
}

fn home() -> PathBuf {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from).filter(|p| p.is_dir()).unwrap_or_else(std::env::temp_dir)
}

// ---- macOS and Linux: one rename

#[cfg(unix)]
fn c_path(p: &Path) -> io::Result<std::ffi::CString> {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(p.as_os_str().as_bytes()).map_err(|e| io::Error::new(ErrorKind::InvalidInput, e))
}

/// Exchanges two folders in one step: at every moment both names lead to a whole one.
#[cfg(unix)]
fn exchange(a: &Path, b: &Path) -> io::Result<()> {
    let (a, b) = (c_path(a)?, c_path(b)?);
    #[cfg(target_os = "linux")]
    let r = unsafe { libc::syscall(libc::SYS_renameat2, libc::AT_FDCWD, a.as_ptr(), libc::AT_FDCWD, b.as_ptr(), libc::RENAME_EXCHANGE) };
    #[cfg(target_os = "macos")]
    let r = unsafe { libc::renamex_np(a.as_ptr(), b.as_ptr(), libc::RENAME_SWAP) };
    if r == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// Why putting the new version in place failed, and whether the old one is where it was.
#[cfg(unix)]
struct NotSwapped {
    error: io::Error,
    lost: bool,
}

/// Puts `new` where `old` is and the other way round.  In one step where the disk can; else in two renames, with everything
/// that could stop this program held off in between, and the first taken back when the second fails.
#[cfg(unix)]
fn swap(new: &Path, old: &Path, hooks: &Hooks, log: &Log) -> Result<(), NotSwapped> {
    let kept = |error| NotSwapped { error, lost: false };
    hooks.fails("exchange").map_err(kept)?;
    if !hooks.no_exchange {
        match exchange(new, old) {
            Ok(()) => return Ok(()),
            // not something this disk can do (macOS' older format, some network and overlay disks)
            Err(e) if [libc::EINVAL, libc::ENOSYS, libc::ENOTSUP, libc::EOPNOTSUPP].contains(&e.raw_os_error().unwrap_or(0)) => log.say(format_args!("no exchange here: {e}")),
            Err(e) => return Err(kept(e)),
        }
    }
    let aside = new.with_file_name(format!("{OLD}{}", std::process::id()));
    unsafe {
        let mut all: libc::sigset_t = std::mem::zeroed();
        let mut before: libc::sigset_t = std::mem::zeroed();
        libc::sigfillset(&mut all);
        libc::pthread_sigmask(libc::SIG_BLOCK, &all, &mut before);
        let r = fs::rename(old, &aside).map_err(kept).and_then(|()| {
            hooks.fails("second rename").and_then(|()| fs::rename(new, old)).map_err(|error| {
                let back = (0..50).any(|i| {
                    std::thread::sleep(Duration::from_millis(if i == 0 { 0 } else { 100 }));
                    fs::rename(&aside, old).is_ok()
                });
                log.say(format_args!("the old version is {}", if back { "back".to_string() } else { format!("in {}", aside.display()) }));
                NotSwapped { error, lost: !back }
            })
        });
        libc::pthread_sigmask(libc::SIG_SETMASK, &before, std::ptr::null_mut());
        r?;
    }
    // where an exchange would have put it
    fs::rename(&aside, new).map_err(|error| log.say(format_args!("{}: {error}", aside.display()))).ok();
    Ok(())
}

#[cfg(unix)]
impl Job<'_> {
    fn replace(&mut self, t: &Target) -> Outcome {
        let version = self.dir.join(&self.o.version);
        let gone = |job: &Job, e: String| {
            job.log.say(format_args!("not ready: {e}"));
            // so that the next prepare-update starts afresh
            let _ = fs::remove_file(version.join("prepared.json"));
            Outcome::Failed("The unpacked update is no longer complete.".into())
        };
        if let Err(e) = ready(&version, &self.o.version, t) {
            return gone(self, e);
        }
        self.started();
        if !self.junction_ended(self.o.limit) {
            return Outcome::Busy("Junction did not close.".into());
        }
        self.hooks.at("ended");
        let Ok(Some(_lock)) = Lock::take(&version.join("prepare.lock"), self.o.patience) else {
            return Outcome::Busy("Another Junction was still getting the update ready.".into());
        };
        let p = match ready(&version, &self.o.version, t) {
            Ok(p) => p,
            Err(e) => return gone(self, e),
        };
        let open = self.others(t, &[], self.o.patience);
        if !open.is_empty() {
            return still_open(&open);
        }
        let new = swapped(Path::new(p.new.as_deref().unwrap_or_default()));
        let old = swapped(&t.path);
        self.log.say(format_args!("exchanging {} and {}", old.display(), new.display()));
        if let Err(w) = swap(&new, &old, &self.hooks, &self.log) {
            self.log.say(format_args!("not exchanged: {}", w.error));
            return Outcome::Failed(match w.error.raw_os_error() {
                _ if w.lost => "The old version could not be put back. Please download Junction again.".into(),
                Some(libc::EPERM) if cfg!(target_os = "macos") => "macOS did not allow it (System Settings > Privacy & Security > App Management).".into(),
                Some(libc::EACCES | libc::EPERM | libc::EROFS) => NOT_ALLOWED.into(),
                _ => "The new version could not be put in place.".into(),
            });
        }
        // a program that started in that very moment runs from the old version, which is about to go
        let late = procs::running_from(&new.canonicalize().unwrap_or(new.clone()), &[]);
        if !late.is_empty() && swap(&new, &old, &self.hooks, &self.log).is_ok() {
            return still_open(&late);
        }
        self.hooks.at("exchanged");
        Outcome::Installed
    }

    #[cfg(target_os = "linux")]
    fn open_junction(&self, args: &[String]) -> io::Result<()> {
        use std::os::unix::process::CommandExt;
        // a copy that cannot be updated can still be opened
        let t = Target::find(&self.target).unwrap_or_else(|_| Target { root: self.target.join("usr"), path: self.target.clone() });
        let mut c = Command::new(t.path.join("usr/bin/junction"));
        t.environment(&mut c);
        c.args(args).env_remove("JX_UPDATE_AS_VERSION").current_dir(home()).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        unsafe {
            c.pre_exec(|| {
                libc::setsid();
                libc::signal(libc::SIGHUP, libc::SIG_DFL);
                Ok(())
            });
        }
        c.spawn().map(|_| ())
    }

    /// Through the Finder's own way to open an app.  Right after a quit it may still count the old Junction as open and only
    /// bring that to the front, so an answer is believed once a program of the app really runs.
    #[cfg(target_os = "macos")]
    fn open_junction(&self, args: &[String]) -> io::Result<()> {
        let t = Target::find(&self.target).map_err(|w| io::Error::other(w.say))?;
        let mut last = io::Error::other("it does not run");
        for again in 0..8 {
            let mut c = Command::new("/usr/bin/open");
            t.environment(&mut c);
            // a Junction that hangs as it closes would only be brought to the front
            c.args((self.ended == Some(false)).then_some("-n")).arg(&t.path).env_remove("JX_UPDATE_AS_VERSION").current_dir(home());
            if !args.is_empty() {
                c.arg("--args").args(args);
            }
            let before: Vec<u32> = procs::running_from(&t.root, &[]).iter().map(|p| p.pid).collect();
            let start = Instant::now();
            let r = run(&mut c, &self.dir, Duration::from_secs(60))?;
            let answered = Instant::now();
            while r.ok() && answered.elapsed() < Duration::from_secs(5) {
                if procs::running_from(&t.root, &[]).iter().any(|p| !before.contains(&p.pid)) {
                    return Ok(());
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            let r = Ok(r);
            self.log.say(format_args!("open: {}", end(&r, start)));
            last = io::Error::other(r.map(|r| r.text).ok().filter(|t| !t.trim().is_empty()).unwrap_or("it does not run".into()));
            std::thread::sleep(Duration::from_millis(250 * (again + 1)));
        }
        Err(last)
    }
}

// ---- Windows: the new version's installer

/// The installer that runs with the person's permission, and the file it was started from: held open so that nobody could
/// change it between the check and the start.
#[cfg(windows)]
struct Installer {
    process: windows_sys::Win32::Foundation::HANDLE,
    _file: File,
}

#[cfg(windows)]
fn wide(s: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    s.as_ref().encode_wide().chain([0]).collect()
}

/// Why Windows did not start the installer.
#[cfg(windows)]
fn not_started(e: &io::Error) -> Outcome {
    use windows_sys::Win32::Foundation::*;
    let code = e.raw_os_error().unwrap_or(0);
    match code as u32 {
        ERROR_CANCELLED => Outcome::Declined,
        ERROR_ACCESS_DENIED => Outcome::Failed("Windows did not allow the installer to run.".into()),
        ERROR_VIRUS_INFECTED | ERROR_VIRUS_DELETED => Outcome::Failed("The virus scanner stopped the installer.".into()),
        ERROR_ACCESS_DISABLED_BY_POLICY | ERROR_ACCESS_DISABLED_WEBBLADE => Outcome::Failed("This computer's rules do not allow the installer.".into()),
        _ => Outcome::Failed(format!("Windows did not start the installer (error {code}).")),
    }
}

#[cfg(windows)]
impl Job<'_> {
    fn replace(&mut self, t: &Target) -> Outcome {
        // asked before the prompt: nobody should allow an installer that then cannot go on
        let except: Vec<u32> = self.o.pid.into_iter().collect();
        let open = self.others(t, &except, Duration::from_secs(2).min(self.o.patience));
        if !open.is_empty() {
            return still_open(&open);
        }
        let mut outcome = self.run_installer(t);
        // Then there is no Junction that could tell the person, and the installer is what repairs that: it begins with what
        // the one before it left.
        while !self.stay && t.gone() && self.ask_to_retry(t) {
            outcome = self.run_installer(t);
        }
        outcome
    }

    fn run_installer(&mut self, t: &Target) -> Outcome {
        let installer = match self.start_installer(t) {
            Ok(i) => i,
            Err(o) => return o,
        };
        self.started();
        let code = self.installer_ended(&installer);
        self.log.say(format_args!("the installer ended with {code:?}"));
        self.hooks.at("exchanged");
        self.stay = code.is_none();
        // the installer waited for it too, and longer than this
        self.junction_ended(self.o.patience.min(self.o.limit));
        // packaging/windows/installer.nsi says what they mean; one that was stopped answers with anything, 0 too
        match code.map(|c| if t.gone() { 2 } else { c }) {
            Some(0) => Outcome::Installed,
            Some(1) => Outcome::Failed("The installer was cancelled.".into()),
            Some(2) => Outcome::Failed("The installer failed.".into()),
            Some(3) => Outcome::Busy("Junction was still open.".into()),
            Some(4) => Outcome::Failed("The new version could not be put in place. The old one was put back.".into()),
            Some(5) => Outcome::Failed(format!("Junction {} does not start on this computer.", self.o.version)),
            Some(6) => Outcome::Failed("The new files could not be written. The disk may be full.".into()),
            Some(c) => Outcome::Failed(format!("The installer stopped with code {c}.")),
            None => Outcome::Failed("The installer did not finish.".into()),
        }
    }

    /// Whether the person wants the installer to run once more.
    fn ask_to_retry(&self, t: &Target) -> bool {
        use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, IDRETRY, MB_ICONERROR, MB_RETRYCANCEL, MB_SETFOREGROUND};
        self.log.say(format_args!("{} is not there", t.path.display()));
        if self.o.test {
            return self.hooks.retry;
        }
        let text = format!(
            "Junction {} was not installed completely, and Junction does not open until it is.\n\n\
             Close other programs, then choose Retry. If that does not help, restart Windows, download Junction from junctioneda.com and install it.",
            self.o.version
        );
        unsafe { MessageBoxW(std::ptr::null_mut(), wide(text).as_ptr(), wide("Junction").as_ptr(), MB_RETRYCANCEL | MB_ICONERROR | MB_SETFOREGROUND) == IDRETRY }
    }

    fn start_installer(&self, t: &Target) -> Result<Installer, Outcome> {
        use std::os::windows::fs::OpenOptionsExt;
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{GetFinalPathNameByHandleW, FILE_SHARE_READ};
        use windows_sys::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE};
        use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
        use windows_sys::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
        use windows_sys::Win32::UI::WindowsAndMessaging::IsWindow;
        let dir = self.dir.join(&self.o.version);
        let not = |detail: String| {
            self.log.say(format_args!("not run: {detail}"));
            let _ = fs::remove_file(dir.join("prepared.json"));
            Outcome::Failed("The download is no longer complete.".into())
        };
        ready(&dir, &self.o.version, t).map_err(not)?;
        let m = update::manifest(&dir, &self.o.keys, Some(PLATFORM)).map_err(|e| not(format!("{e:#}")))?;
        if m.version != self.o.version {
            return Err(not(format!("it is Junction {}", m.version)));
        }
        // others may read it, nobody may write, rename or delete it for as long as this handle is open
        let mut file = File::options().read(true).share_mode(FILE_SHARE_READ).open(dir.join(&m.file)).map_err(|e| not(e.to_string()))?;
        update::matches(&mut file, &m).map_err(|e| not(format!("{e:#}")))?;
        let mut buf = vec![0u16; 32768];
        // the name of the very file that was checked, whatever its folder's name leads to by now
        let n = unsafe { GetFinalPathNameByHandleW(file.as_raw_handle(), buf.as_mut_ptr(), buf.len() as u32, 0) } as usize;
        let path = procs::plain(Path::new(&String::from_utf16_lossy(&buf[..n.min(buf.len())])));
        let n = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
        let system = String::from_utf16_lossy(&buf[..n.min(buf.len())]);
        // /D comes last and without quotes: the installer takes the rest of the line
        let params = format!("/S /UPDATE /D={}", t.root.display());
        self.log.say(format_args!("running {} {params}", path.display()));
        let (verb, file_w, params_w, system_w) = (wide("runas"), wide(&path), wide(&params), wide(&system));
        let process = unsafe {
            CoInitializeEx(std::ptr::null(), (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32);
            let mut i: SHELLEXECUTEINFOW = std::mem::zeroed();
            i.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
            i.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
            // (gone by the time of a second try)
            i.hwnd = if IsWindow(self.o.window as _) != 0 { self.o.window as _ } else { std::ptr::null_mut() };
            i.lpVerb = verb.as_ptr();
            i.lpFile = file_w.as_ptr();
            i.lpParameters = params_w.as_ptr();
            i.lpDirectory = system_w.as_ptr();
            i.nShow = 1; // SW_SHOWNORMAL
            if ShellExecuteExW(&mut i) == 0 {
                let e = io::Error::last_os_error();
                self.log.say(format_args!("not run: {e}"));
                return Err(not_started(&e));
            }
            i.hProcess
        };
        if process.is_null() {
            return Err(Outcome::Failed("Windows did not start the installer.".into()));
        }
        Ok(Installer { process, _file: file })
    }

    fn installer_ended(&self, i: &Installer) -> Option<u32> {
        use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
        use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
        let mut code = 0;
        unsafe {
            let ok = WaitForSingleObject(i.process, 30 * 60 * 1000) == WAIT_OBJECT_0 && GetExitCodeProcess(i.process, &mut code) != 0;
            CloseHandle(i.process);
            ok.then_some(code)
        }
    }

    fn open_junction(&self, args: &[String]) -> io::Result<()> {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x8;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x200;
        let mut last = io::Error::other("not tried");
        for _ in 0..20 {
            let mut c = Command::new(&self.target);
            c.args(args).env_remove("JX_UPDATE_AS_VERSION").current_dir(home()).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
            match c.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP).spawn() {
                Ok(_) => return Ok(()),
                Err(e) if e.kind() == ErrorKind::NotFound => return Err(e),
                // a virus scanner looks at a new program before anyone may run it
                Err(e) => last = e,
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        Err(last)
    }
}

// ---------------------------------------------------------------- what is open

/// update-busy's lines, and its exit code.
pub fn busy(platform: &str, target: &Path, except: &[u32]) -> Result<(Vec<String>, i32), String> {
    let t = right_platform(platform).and_then(|()| Target::find(target)).map_err(|w| format!("{} {}", w.say, w.detail))?;
    let lines: Vec<String> = procs::running_from(&t.root, except).iter().map(|p| format!("{}\t{}", p.pid, p.name())).collect();
    let code = if lines.is_empty() { 0 } else { OPEN };
    Ok((lines, code))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("jx-install-test-{}-{name}", std::process::id()));
        let _ = remove_tree(&d);
        fs::create_dir_all(&d).unwrap();
        d.canonicalize().unwrap()
    }

    #[test]
    fn a_version_is_the_name_of_one_folder() {
        for good in ["2.4.5", "2.5.0-rc.1", "10.0"] {
            assert!(plain_name(good), "{good}");
        }
        for bad in ["", ".", "..", "../2", "2/4", "2\\4", "C:2", "2.4.5 ", ".junction-old-1"] {
            assert!(!plain_name(bad), "{bad}");
        }
    }

    #[test]
    fn names_open_programs_once() {
        let p = |exe: &str| procs::Proc { pid: 1, parent: 0, born: None, exe: exe.into() };
        assert_eq!(still_open(&[p("/x/pcbnew")]), Outcome::Busy("PCB Editor was still open.".into()));
        assert_eq!(still_open(&[p("/x/pcbnew"), p("/x/Junction"), p("/x/pcbnew")]), Outcome::Busy("Junction and PCB Editor were still open.".into()));
        assert_eq!(still_open(&[p("/x/pcbnew"), p("/x/Junction"), p("/x/eeschema")]), Outcome::Busy("Junction, PCB Editor and Schematic Editor were still open.".into()));
    }

    #[test]
    fn a_lock_is_one_program_s() {
        let d = scratch("lock");
        let p = d.join("a.lock");
        let one = Lock::take(&p, Duration::ZERO).unwrap().expect("free");
        assert!(Lock::take(&p, Duration::from_millis(60)).unwrap().is_none());
        drop(one);
        assert!(Lock::take(&p, Duration::ZERO).unwrap().is_some());
        remove_tree(&d).unwrap();
    }

    #[test]
    fn a_relaunch_is_taken_once() {
        let d = scratch("relaunch");
        assert_eq!(take_relaunch(&d), None);
        fs::write(d.join("relaunch"), r#"["a b","ü"]"#).unwrap();
        assert_eq!(take_relaunch(&d), Some(vec!["a b".to_string(), "ü".into()]));
        assert_eq!(take_relaunch(&d), None);
        // half written: Junction still opens, without the arguments
        fs::write(d.join("relaunch"), r#"["a b"#).unwrap();
        assert_eq!(take_relaunch(&d), Some(vec![]));
        remove_tree(&d).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn removes_folders_that_do_not_want_it_and_no_link_s_target() {
        use std::os::unix::fs::PermissionsExt;
        let d = scratch("remove");
        fs::create_dir_all(d.join("a/b")).unwrap();
        fs::create_dir(d.join("kept")).unwrap();
        fs::write(d.join("kept/file"), "x").unwrap();
        fs::write(d.join("a/b/file"), "xy").unwrap();
        std::os::unix::fs::symlink(d.join("kept"), d.join("a/link")).unwrap();
        assert_eq!(measure(&d.join("a")).unwrap(), (2, 2));
        fs::set_permissions(d.join("a/b"), fs::Permissions::from_mode(0o500)).unwrap();
        fs::set_permissions(d.join("a"), fs::Permissions::from_mode(0o500)).unwrap();
        remove_tree(&d.join("a")).unwrap();
        assert!(!d.join("a").exists() && d.join("kept/file").is_file());
        remove_tree(&d.join("a")).unwrap();
        // nor does what a link leads to change when the link cannot go
        fs::create_dir(d.join("c")).unwrap();
        std::os::unix::fs::symlink(d.join("kept"), d.join("c/link")).unwrap();
        fs::set_permissions(d.join("c"), fs::Permissions::from_mode(0o500)).unwrap();
        fs::set_permissions(d.join("kept"), fs::Permissions::from_mode(0o750)).unwrap();
        let _ = remove_tree(&d.join("c/link"));
        assert_eq!(fs::metadata(d.join("kept")).unwrap().permissions().mode() & 0o777, 0o750);
        remove_tree(&d).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn says_why_a_program_does_not_start() {
        let ran = |script: &str, must: bool| {
            let d = scratch(&format!("run{}", script.len()));
            let r = run(Command::new("/bin/sh").arg("-c").arg(script), &d, Duration::from_secs(20)).unwrap();
            remove_tree(&d).unwrap();
            did_not_start(&r, must).unwrap_or_default()
        };
        let says = |text: &str| ran(&format!("cat >&2 <<'EOF'\n{text}\nEOF\nexit 2"), false);
        assert_eq!(ran("echo 10.99.0", true), "");
        assert_eq!(ran("echo unknown command; exit 1", false), "");
        assert_eq!(ran("echo '  '; echo ' no such verb. '; exit 1", true), "no such verb");
        assert_eq!(ran("exit 7", true), "it ended with code 7");
        assert_eq!(ran("kill -SEGV $$", false), "it crashed (signal 11)");
        assert_eq!(ran("exit 126", true), "a part of it may not be run");
        assert_eq!(ran("exec /no/such/program", true), "a part of it is missing");
        assert_eq!(says("kicad-cli: error while loading shared libraries: libwx_baseu-3.2.so.0: cannot open shared object file: No such file or directory"), "libwx_baseu-3.2.so.0 is missing");
        assert_eq!(says("12:00:00: Error: Failed to load shared library '/a/_pcbnew.kiface': libTKernel.so.7: cannot open shared object file: No such file or directory"), "libTKernel.so.7 is missing");
        assert_eq!(says("12:00:00: Error: Failed to load shared library '/a b/_pcbnew.kiface': /a b/_pcbnew.kiface: cannot open shared object file: No such file or directory"), "_pcbnew.kiface is missing");
        assert_eq!(says("kicad-cli: /lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.39' not found (required by kicad-cli)"), "it needs a newer system (GLIBC_2.39)");
        assert_eq!(says("kicad-cli: symbol lookup error: /a/libx.so: undefined symbol: _ZN2wx"), "a library of this system does not fit it");
        assert_eq!(says("dyld[1234]: Library not loaded: @rpath/libgit2.1.7.dylib\n  Referenced from: <0> /a/kicad-cli\n  Reason: tried: '/a/libgit2.1.7.dylib' (no such file)"), "libgit2.1.7.dylib is missing");
        assert_eq!(says("dyld[1]: Symbol not found: __ZNSt3__1x\n  Referenced from: <0> /a/kicad-cli (built for macOS 15.0 which is newer than running OS)\n  Expected in: /usr/lib/libc++.1.dylib"), "it needs macOS 15.0 or newer");
        assert_eq!(says("Error: Failed to load kiface library '/a/_eeschema.kiface'."), "a part of it does not load");
    }

    #[cfg(unix)]
    #[test]
    fn stops_a_program_that_does_not_end() {
        let d = scratch("late");
        let start = Instant::now();
        // with a child of its own, which must not live on
        let r = run(Command::new("/bin/sh").arg("-c").arg("sleep 30 & echo $!; wait"), &d, Duration::from_millis(400)).unwrap();
        assert!(start.elapsed() < Duration::from_secs(10));
        assert_eq!(did_not_start(&r, true).unwrap(), "it did not answer in time");
        let child = Watch::new(r.text.trim().parse().unwrap());
        assert!(child.wait(Duration::from_secs(5)));
        remove_tree(&d).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn exchanges_two_folders_or_moves_neither() {
        let d = scratch("swap");
        let (new, old) = (d.join("stage/new"), d.join("old"));
        fs::create_dir_all(&new).unwrap();
        fs::create_dir(&old).unwrap();
        fs::write(new.join("v"), "2").unwrap();
        fs::write(old.join("v"), "1").unwrap();
        let v = |p: &Path| fs::read_to_string(p.join("v")).unwrap();
        let log = Log(File::create(d.join("log")).ok());
        for (hooks, swapped) in [
            (Hooks::default(), true),
            (Hooks { no_exchange: true, ..Hooks::default() }, true),
            (Hooks { no_exchange: true, fail: "second rename".into(), ..Hooks::default() }, false),
            (Hooks { fail: "exchange".into(), ..Hooks::default() }, false),
        ] {
            let before = (v(&new), v(&old));
            let r = swap(&new, &old, &hooks, &log);
            assert_eq!(r.is_ok(), swapped);
            assert!(!r.is_err_and(|e| e.lost));
            assert_eq!((v(&new), v(&old)), if swapped { (before.1, before.0) } else { before });
            assert_eq!(fs::read_dir(d.join("stage")).unwrap().count(), 1);
        }
        // the new one is not there: the old one stays
        assert!(swap(&d.join("none"), &old, &Hooks { no_exchange: true, ..Hooks::default() }, &log).is_err());
        assert!(old.join("v").is_file());
        remove_tree(&d).unwrap();
    }
}
