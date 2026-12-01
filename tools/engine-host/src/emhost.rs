//! An Emscripten module (the engine) on wasmtime: what its .js file does in the browser, written for the desktop.
//!
//! The module imports about forty functions from its host: the POSIX calls of Emscripten's file system, the
//! clock, memory growth, time zones and a few EM_ASM blocks.  They are all answered here, against the in-memory
//! file system in vfs.rs.  The module also names the editor's window code (wx's browser port, cairo, git, curl ...)
//! because those objects are linked in but never run; such a call stops the call with an error instead of doing
//! anything.

use crate::asmconst::{self, Asm, Config};
use crate::vfs::{self, Console, Vfs};
use anyhow::{anyhow, bail, Context, Result};
use std::collections::HashMap;
use std::path::Path;
use std::sync::OnceLock;
use std::time::Instant;
use wasmtime::*;

/// Why a call stopped.
#[derive(Debug)]
pub struct Stopped(pub String);
impl std::fmt::Display for Stopped {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Stopped {}

pub struct Out {
    pub verbose: bool,
}
impl Console for Out {
    fn write(&mut self, err: bool, bytes: &[u8]) {
        if self.verbose {
            use std::io::Write;
            let mut e = std::io::stderr();
            let _ = e.write_all(if err { b"[engine] " } else { b"[engine out] " });
            let _ = e.write_all(bytes);
        }
    }
}

pub struct HostState {
    pub vfs: Vfs,
    pub config: Config,
    asm: HashMap<u32, Asm>,
    memory: Option<Memory>,
    pub out: Out,
    limits: StoreLimits,
    env: Vec<String>,
    asm_unknown: Vec<u32>,
}

fn start() -> &'static Instant {
    static S: OnceLock<Instant> = OnceLock::new();
    S.get_or_init(Instant::now)
}
fn date_now() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}
fn perf_now() -> f64 {
    start().elapsed().as_secs_f64() * 1000.0
}
fn fill_random(b: &mut [u8]) {
    let _ = getrandom::fill(b);
}

/// The compiler and runtime settings every module is run with.
pub fn engine() -> Result<Engine> {
    let mut c = wasmtime::Config::new();
    c.wasm_exceptions(true)
        .wasm_gc(true)
        .wasm_function_references(true)
        .wasm_threads(true) // the modules use atomic instructions on their (unshared) memory
        .wasm_bulk_memory(true)
        .wasm_multi_value(true)
        .wasm_simd(true)
        .epoch_interruption(true)
        .async_stack_size(64 << 20)
        .max_wasm_stack(16 << 20)
        .cranelift_opt_level(OptLevel::Speed)
        .parallel_compilation(true);
    // Memory: the module asks for up to 4 GB; reserve the address space but commit only what it grows into.
    c.memory_reservation(1 << 32).memory_guard_size(1 << 31);
    Ok(Engine::new(&c)?)
}

/// A compiled module, from the cache when this build of the host compiled the same bytes before.
pub fn load_module(engine: &Engine, wasm: &Path, cache: Option<&Path>) -> Result<Module> {
    let bytes = std::fs::read(wasm).with_context(|| format!("reading {}", wasm.display()))?;
    let sha = crate::bundle::sha256_hex(&bytes);
    let key = format!("{}-{}-{}.cwasm", &sha[..32], env!("CARGO_PKG_VERSION"), wasmtime_tag());
    if let Some(dir) = cache {
        let file = dir.join(&key);
        if file.is_file() {
            // SAFETY: the file is this host's own output for these exact bytes (named by their hash and the host's
            // version), kept in the user's own cache folder.
            match unsafe { Module::deserialize_file(engine, &file) } {
                Ok(m) => return Ok(m),
                Err(_) => {
                    let _ = std::fs::remove_file(&file);
                }
            }
        }
    }
    let m = Module::new(engine, &bytes).map_err(|e| anyhow!("compiling {}: {e:?}", wasm.display()))?;
    if let Some(dir) = cache {
        if std::fs::create_dir_all(dir).is_ok() {
            if let Ok(data) = m.serialize() {
                let tmp = dir.join(format!("{key}.{}.tmp", std::process::id()));
                if std::fs::write(&tmp, data).is_ok() {
                    let _ = std::fs::rename(&tmp, dir.join(&key));
                }
            }
        }
    }
    Ok(m)
}

fn wasmtime_tag() -> &'static str {
    "wt51"
}

#[derive(Clone, Copy)]
enum Imp {
    Openat,
    Fcntl,
    Ioctl,
    Fstat,
    Stat,
    Lstat,
    Newfstatat,
    Getdents,
    Mkdirat,
    Unlinkat,
    Rmdir,
    Renameat,
    Readlinkat,
    Symlinkat,
    Faccessat,
    Chdir,
    Chmod,
    Fchmod,
    Fchmodat,
    Getcwd,
    Ftruncate,
    Getuid,
    Umask,
    Pipe2,
    Poll,
    Dup3,
    FdClose,
    FdRead,
    FdWrite,
    FdSeek,
    FdSync,
    FdFdstat,
    EnvironSizes,
    EnvironGet,
    ClockTimeGet,
    DateNow,
    GetNow,
    RandomGet,
    Tzset,
    Localtime,
    Gmtime,
    Mktime,
    Mmap,
    Munmap,
    ResizeHeap,
    HeapMax,
    Abort,
    Exit,
    EmErr,
    CallSighandler,
    Noop,
    AsmConst,
    Missing,
}

fn which(module: &str, name: &str) -> Imp {
    use Imp::*;
    let _ = module;
    match name {
        "__syscall_openat" => Openat,
        "__syscall_fcntl64" => Fcntl,
        "__syscall_ioctl" => Ioctl,
        "__syscall_fstat64" => Fstat,
        "__syscall_stat64" => Stat,
        "__syscall_lstat64" => Lstat,
        "__syscall_newfstatat" => Newfstatat,
        "__syscall_getdents64" => Getdents,
        "__syscall_mkdirat" => Mkdirat,
        "__syscall_unlinkat" => Unlinkat,
        "__syscall_rmdir" => Rmdir,
        "__syscall_renameat" => Renameat,
        "__syscall_readlinkat" => Readlinkat,
        "__syscall_symlinkat" => Symlinkat,
        "__syscall_faccessat" => Faccessat,
        "__syscall_chdir" => Chdir,
        "__syscall_chmod" => Chmod,
        "__syscall_fchmod" => Fchmod,
        "__syscall_fchmodat2" => Fchmodat,
        "__syscall_getcwd" => Getcwd,
        "__syscall_ftruncate64" => Ftruncate,
        "__syscall_getuid32" | "__syscall_getgid32" | "__syscall_geteuid32" | "__syscall_getegid32" => Getuid,
        "__syscall_umask" => Umask,
        "__syscall_pipe2" => Pipe2,
        "__syscall_poll" => Poll,
        "__syscall_dup3" => Dup3,
        "fd_close" => FdClose,
        "fd_read" => FdRead,
        "fd_write" => FdWrite,
        "fd_seek" => FdSeek,
        "fd_sync" => FdSync,
        "fd_fdstat_get" => FdFdstat,
        "environ_sizes_get" => EnvironSizes,
        "environ_get" => EnvironGet,
        "clock_time_get" => ClockTimeGet,
        "emscripten_date_now" => DateNow,
        "emscripten_get_now" => GetNow,
        "random_get" => RandomGet,
        "_tzset_js" => Tzset,
        "_localtime_js" => Localtime,
        "_gmtime_js" => Gmtime,
        "_mktime_js" => Mktime,
        "_mmap_js" => Mmap,
        "_munmap_js" => Munmap,
        "emscripten_resize_heap" => ResizeHeap,
        "emscripten_get_heap_max" => HeapMax,
        "_abort_js" => Abort,
        "exit" | "proc_exit" => Exit,
        "emscripten_err" => EmErr,
        "__call_sighandler" => CallSighandler,
        "_emscripten_runtime_keepalive_clear" => Noop,
        "emscripten_asm_const_int" | "emscripten_asm_const_ptr" | "emscripten_asm_const_double" => AsmConst,
        _ => Missing,
    }
}

// ---------------------------------------------------------------- memory helpers

fn mem<'a>(c: &'a mut Caller<'_, HostState>) -> Result<(&'a mut [u8], &'a mut HostState)> {
    let m = c.data().memory.ok_or_else(|| anyhow!("no memory yet"))?;
    Ok(m.data_and_store_mut(c))
}
fn rd_u32(m: &[u8], p: u32) -> Result<u32> {
    let p = p as usize;
    Ok(u32::from_le_bytes(m.get(p..p + 4).ok_or_else(|| anyhow!("out of bounds"))?.try_into()?))
}
fn rd_i64(m: &[u8], p: u32) -> Result<i64> {
    let p = p as usize;
    Ok(i64::from_le_bytes(m.get(p..p + 8).ok_or_else(|| anyhow!("out of bounds"))?.try_into()?))
}
fn rd_f64(m: &[u8], p: u32) -> Result<f64> {
    Ok(f64::from_bits(rd_i64(m, p)? as u64))
}
fn wr(m: &mut [u8], p: u32, b: &[u8]) -> Result<()> {
    let p = p as usize;
    m.get_mut(p..p + b.len()).ok_or_else(|| anyhow!("out of bounds"))?.copy_from_slice(b);
    Ok(())
}
fn wr_u32(m: &mut [u8], p: u32, v: u32) -> Result<()> {
    wr(m, p, &v.to_le_bytes())
}
fn wr_i64(m: &mut [u8], p: u32, v: i64) -> Result<()> {
    wr(m, p, &v.to_le_bytes())
}
fn cstr(m: &[u8], p: u32) -> Result<String> {
    let s = m.get(p as usize..).ok_or_else(|| anyhow!("out of bounds"))?;
    let end = s.iter().position(|&b| b == 0).unwrap_or(s.len());
    Ok(String::from_utf8_lossy(&s[..end]).into_owned())
}
/// stringToUTF8: at most max-1 bytes and a NUL, never splitting a character.
fn put_cstr(m: &mut [u8], p: u32, s: &str, max: usize) -> Result<()> {
    if max == 0 {
        return Ok(());
    }
    let mut n = 0;
    for (i, ch) in s.char_indices() {
        if i + ch.len_utf8() > max - 1 {
            break;
        }
        n = i + ch.len_utf8();
    }
    wr(m, p, &s.as_bytes()[..n])?;
    wr(m, p + n as u32, &[0])
}

fn i32a(v: &[Val], i: usize) -> i32 {
    match v.get(i) {
        Some(Val::I32(x)) => *x,
        Some(Val::I64(x)) => *x as i32,
        _ => 0,
    }
}
fn u32a(v: &[Val], i: usize) -> u32 {
    i32a(v, i) as u32
}
fn i64a(v: &[Val], i: usize) -> i64 {
    match v.get(i) {
        Some(Val::I64(x)) => *x,
        Some(Val::I32(x)) => *x as i64,
        _ => 0,
    }
}

/// SYSCALLS.calculateAt
fn at_path(h: &HostState, dirfd: i32, path: &str, allow_empty: bool) -> Result<String, i32> {
    if path.starts_with('/') {
        return Ok(path.to_string());
    }
    let dir = if dirfd == -100 { h.vfs.cwd.clone() } else { h.vfs.stream(dirfd)?.path.clone() };
    if path.is_empty() {
        if !allow_empty {
            return Err(vfs::ENOENT);
        }
        return Ok(dir);
    }
    Ok(format!("{dir}/{path}"))
}

fn write_stat(m: &mut [u8], buf: u32, s: &vfs::Stat) -> Result<()> {
    wr_u32(m, buf, s.dev)?;
    wr_u32(m, buf + 4, s.mode)?;
    wr_u32(m, buf + 8, s.nlink)?;
    wr_u32(m, buf + 12, 0)?;
    wr_u32(m, buf + 16, 0)?;
    wr_u32(m, buf + 20, s.rdev)?;
    wr_i64(m, buf + 24, s.size as i64)?;
    wr_u32(m, buf + 32, 4096)?;
    wr_u32(m, buf + 36, s.blocks)?;
    for (off, t) in [(40u32, s.atime), (56, s.mtime), (72, s.ctime)] {
        let ms = t.round() as i64;
        wr_i64(m, buf + off, ms.div_euclid(1000))?;
        wr_u32(m, buf + off + 8, (ms.rem_euclid(1000) * 1_000_000) as u32)?;
    }
    wr_i64(m, buf + 88, s.ino as i64)
}

fn neg(r: Result<i32, i32>) -> i32 {
    match r {
        Ok(v) => v,
        Err(e) => -e,
    }
}

// ---------------------------------------------------------------- time zones, as the browser's Date has them

mod tz {
    use chrono::{Datelike, Local, LocalResult, NaiveDate, Offset, TimeZone, Timelike, Utc};

    /// getTimezoneOffset() of a local date: minutes west of UTC.
    fn offset_min(ts: i64) -> i32 {
        match Local.timestamp_opt(ts, 0) {
            LocalResult::Single(d) | LocalResult::Ambiguous(d, _) => -(d.offset().fix().local_minus_utc() / 60),
            LocalResult::None => 0,
        }
    }
    fn year_start(year: i32, month0: u32) -> i64 {
        let n = NaiveDate::from_ymd_opt(year, month0 + 1, 1).unwrap().and_hms_opt(0, 0, 0).unwrap();
        match Local.from_local_datetime(&n) {
            LocalResult::Single(d) | LocalResult::Ambiguous(d, _) => d.timestamp(),
            LocalResult::None => Utc.from_utc_datetime(&n).timestamp(),
        }
    }
    /// (winter, summer) offsets of a year, in getTimezoneOffset's minutes.
    pub fn season_offsets(year: i32) -> (i32, i32) {
        (offset_min(year_start(year, 0)), offset_min(year_start(year, 6)))
    }
    pub fn current_year() -> i32 {
        Local::now().year()
    }
    /// struct tm fields of a time: [sec, min, hour, mday, mon, year-1900, wday, yday], gmtoff, isdst
    pub fn local(ts: i64) -> Option<([i32; 8], i32, i32)> {
        let d = match Local.timestamp_opt(ts, 0) {
            LocalResult::Single(d) | LocalResult::Ambiguous(d, _) => d,
            LocalResult::None => return None,
        };
        let f = [d.second() as i32, d.minute() as i32, d.hour() as i32, d.day() as i32, d.month0() as i32, d.year() - 1900, d.weekday().num_days_from_sunday() as i32, d.ordinal0() as i32];
        let off = offset_min(ts);
        let (w, s) = season_offsets(d.year());
        let dst = (s != w && off == w.min(s)) as i32;
        Some((f, -(off * 60), dst))
    }
    pub fn utc(ts: i64) -> Option<[i32; 8]> {
        let d = Utc.timestamp_opt(ts, 0).single()?;
        Some([d.second() as i32, d.minute() as i32, d.hour() as i32, d.day() as i32, d.month0() as i32, d.year() - 1900, d.weekday().num_days_from_sunday() as i32, d.ordinal0() as i32])
    }
    /// new Date(year, mon, mday, hour, min, sec) as seconds, with the browser's overflow rules.
    pub fn make_local(year: i32, mon: i32, mday: i32, hour: i32, min: i32, sec: i32) -> Option<i64> {
        let y = year as i64 + (mon as i64).div_euclid(12);
        let m = (mon as i64).rem_euclid(12) as u32;
        let base = NaiveDate::from_ymd_opt(y as i32, m + 1, 1)?.and_hms_opt(0, 0, 0)?;
        let n = base + chrono::Duration::days(mday as i64 - 1) + chrono::Duration::seconds(hour as i64 * 3600 + min as i64 * 60 + sec as i64);
        match Local.from_local_datetime(&n) {
            LocalResult::Single(d) | LocalResult::Ambiguous(d, _) => Some(d.timestamp()),
            // a time skipped by a clock change: the browser moves forward by the gap
            LocalResult::None => Local.from_local_datetime(&(n + chrono::Duration::hours(1))).earliest().map(|d| d.timestamp()),
        }
    }
    pub fn offset_at(ts: i64) -> i32 {
        offset_min(ts)
    }
}

fn tm_write(m: &mut [u8], p: u32, f: &[i32; 8]) -> Result<()> {
    for (i, v) in f.iter().enumerate() {
        wr_u32(m, p + 4 * i as u32, *v as u32)?;
    }
    Ok(())
}

// ---------------------------------------------------------------- the import functions

fn call_import(imp: Imp, name: &str, mut c: Caller<'_, HostState>, a: &[Val], r: &mut [Val]) -> Result<()> {
    use Imp::*;
    let ret_i32 = |r: &mut [Val], v: i32| {
        if let Some(x) = r.get_mut(0) {
            *x = match x {
                Val::I64(_) => Val::I64(v as i64),
                _ => Val::I32(v),
            };
        }
    };
    match imp {
        Openat => {
            let (m, h) = mem(&mut c)?;
            let path = cstr(m, u32a(a, 1))?;
            let flags = i32a(a, 2);
            let va = u32a(a, 3);
            let mut mode = if va != 0 { rd_u32(m, va)? } else { 0 };
            if flags & vfs::O_CREAT != 0 {
                mode &= !h.umask();
            }
            let v = neg(at_path(h, i32a(a, 0), &path, false).and_then(|p| h.vfs.open(&p, flags, mode)));
            ret_i32(r, v);
        }
        Fcntl => {
            let (m, h) = mem(&mut c)?;
            let (fd, cmd, va) = (i32a(a, 0), i32a(a, 1), u32a(a, 2));
            let v = (|| -> Result<i32, i32> {
                h.vfs.stream(fd)?;
                match cmd {
                    0 => {
                        let arg = rd_u32(m, va).map_err(|_| vfs::EINVAL)? as i32;
                        if arg < 0 {
                            return Err(vfs::EINVAL);
                        }
                        h.vfs.dup(fd, arg)
                    }
                    1 | 2 => Ok(0),
                    3 => Ok(h.vfs.stream(fd)?.flags),
                    4 => {
                        let arg = rd_u32(m, va).map_err(|_| vfs::EINVAL)? as i32;
                        let mask = 289792;
                        let s = h.vfs.stream_mut(fd)?;
                        s.flags = (s.flags & !mask) | (arg & mask);
                        Ok(0)
                    }
                    12 => {
                        let p = rd_u32(m, va).map_err(|_| vfs::EINVAL)?;
                        wr(m, p, &2u16.to_le_bytes()).map_err(|_| vfs::EINVAL)?;
                        Ok(0)
                    }
                    13 | 14 => Ok(0),
                    _ => Err(vfs::EINVAL),
                }
            })();
            ret_i32(r, neg(v));
        }
        Ioctl => {
            let (m, h) = mem(&mut c)?;
            let (fd, op, va) = (i32a(a, 0), i32a(a, 1), u32a(a, 2));
            let v = (|| -> Result<i32, i32> {
                let tty = h.vfs.is_tty(fd)?;
                match op {
                    21509 | 21510 | 21511 | 21512 | 21506 | 21507 | 21508 => {
                        if tty { Ok(0) } else { Err(vfs::ENOTTY) }
                    }
                    21505 => {
                        if !tty {
                            return Err(vfs::ENOTTY);
                        }
                        // TTY.default_tty_ops.ioctl_tcgets
                        let p = rd_u32(m, va).map_err(|_| vfs::EINVAL)?;
                        let cc: [u8; 17] = [3, 28, 127, 21, 4, 0, 1, 0, 17, 19, 26, 0, 18, 15, 23, 22, 0];
                        let mut b = [0u8; 49];
                        b[0..4].copy_from_slice(&25856u32.to_le_bytes());
                        b[4..8].copy_from_slice(&5u32.to_le_bytes());
                        b[8..12].copy_from_slice(&191u32.to_le_bytes());
                        b[12..16].copy_from_slice(&35387u32.to_le_bytes());
                        b[17..17 + 17].copy_from_slice(&cc);
                        wr(m, p, &b).map_err(|_| vfs::EINVAL)?;
                        Ok(0)
                    }
                    21519 => {
                        if !tty {
                            return Err(vfs::ENOTTY);
                        }
                        let p = rd_u32(m, va).map_err(|_| vfs::EINVAL)?;
                        wr_u32(m, p, 0).map_err(|_| vfs::EINVAL)?;
                        Ok(0)
                    }
                    21520 => {
                        if tty { Err(vfs::EINVAL) } else { Err(vfs::ENOTTY) }
                    }
                    21523 => {
                        if !tty {
                            return Err(vfs::ENOTTY);
                        }
                        let p = rd_u32(m, va).map_err(|_| vfs::EINVAL)?;
                        wr(m, p, &[24, 0, 80, 0]).map_err(|_| vfs::EINVAL)?;
                        Ok(0)
                    }
                    21524 => {
                        if tty { Ok(0) } else { Err(vfs::ENOTTY) }
                    }
                    21537 | 21531 => Err(vfs::ENOTTY),
                    _ => Err(vfs::EINVAL),
                }
            })();
            ret_i32(r, neg(v));
        }
        Fstat | Stat | Lstat | Newfstatat => {
            let (m, h) = mem(&mut c)?;
            let (id, buf) = match imp {
                Fstat => (h.vfs.stream(i32a(a, 0)).map(|s| s.node), u32a(a, 1)),
                Stat | Lstat => {
                    let p = cstr(m, u32a(a, 0))?;
                    (h.vfs.lookup(&p, true), u32a(a, 1))
                }
                _ => {
                    let p = cstr(m, u32a(a, 1))?;
                    let flags = i32a(a, 3);
                    (at_path(h, i32a(a, 0), &p, flags & 4096 != 0).and_then(|p| h.vfs.lookup(&p, true)), u32a(a, 2))
                }
            };
            let v = match id {
                Ok(id) => {
                    let st = h.vfs.stat(id);
                    write_stat(m, buf, &st)?;
                    0
                }
                Err(e) => -e,
            };
            ret_i32(r, v);
        }
        Getdents => {
            let (m, h) = mem(&mut c)?;
            let (fd, dirp, count) = (i32a(a, 0), u32a(a, 1), u32a(a, 2));
            let v = (|| -> Result<i32, i32> {
                let s = h.vfs.stream(fd)?.clone();
                let names = match s.dirents {
                    Some(n) => n,
                    None => {
                        let id = h.vfs.lookup(&s.path, true)?;
                        let n = h.vfs.readdir(id)?;
                        h.vfs.stream_mut(fd)?.dirents = Some(n.clone());
                        n
                    }
                };
                const SZ: u64 = 280;
                let start = s.pos / SZ;
                let end = (names.len() as u64).min(start + count as u64 / SZ);
                let dir = h.vfs.lookup(&s.path, true)?;
                let mut pos = 0u32;
                let mut idx = start;
                while idx < end {
                    let name = &names[idx as usize];
                    let (id, ty) = if name == "." {
                        (dir, 4u8)
                    } else if name == ".." {
                        (h.vfs.node(dir).parent, 4u8)
                    } else {
                        match h.vfs.lookup(&format!("{}/{}", s.path, name), false) {
                            Ok(child) => {
                                let k = h.vfs.kind_of(child);
                                (child, if k == vfs::S_IFCHR { 2 } else if k == vfs::S_IFDIR { 4 } else { 8 })
                            }
                            Err(_) => {
                                idx += 1;
                                continue;
                            }
                        }
                    };
                    let p = dirp + pos;
                    wr_i64(m, p, id as i64).map_err(|_| vfs::EINVAL)?;
                    wr_i64(m, p + 8, ((idx + 1) * SZ) as i64).map_err(|_| vfs::EINVAL)?;
                    wr(m, p + 16, &280u16.to_le_bytes()).map_err(|_| vfs::EINVAL)?;
                    wr(m, p + 18, &[ty]).map_err(|_| vfs::EINVAL)?;
                    put_cstr(m, p + 19, name, 256).map_err(|_| vfs::EINVAL)?;
                    pos += SZ as u32;
                    idx += 1;
                }
                h.vfs.stream_mut(fd)?.pos = idx * SZ;
                Ok(pos as i32)
            })();
            ret_i32(r, neg(v));
        }
        Mkdirat => {
            let (m, h) = mem(&mut c)?;
            let p = cstr(m, u32a(a, 1))?;
            let mode = u32a(a, 2) & !h.umask();
            let v = neg(at_path(h, i32a(a, 0), &p, false).and_then(|p| h.vfs.mkdir(&p, mode).map(|_| 0)));
            ret_i32(r, v);
        }
        Unlinkat => {
            let (m, h) = mem(&mut c)?;
            let p = cstr(m, u32a(a, 1))?;
            let flags = i32a(a, 2);
            let v = neg(at_path(h, i32a(a, 0), &p, false).and_then(|p| match flags {
                0 => h.vfs.unlink(&p).map(|_| 0),
                512 => h.vfs.rmdir(&p).map(|_| 0),
                _ => Err(vfs::EINVAL),
            }));
            ret_i32(r, v);
        }
        Rmdir => {
            let (m, h) = mem(&mut c)?;
            let p = cstr(m, u32a(a, 0))?;
            ret_i32(r, neg(h.vfs.rmdir(&p).map(|_| 0)));
        }
        Renameat => {
            let (m, h) = mem(&mut c)?;
            let (op, np) = (cstr(m, u32a(a, 1))?, cstr(m, u32a(a, 3))?);
            let v = neg((|| {
                let o = at_path(h, i32a(a, 0), &op, false)?;
                let n = at_path(h, i32a(a, 2), &np, false)?;
                h.vfs.rename(&o, &n).map(|_| 0)
            })());
            ret_i32(r, v);
        }
        Readlinkat => {
            let (m, h) = mem(&mut c)?;
            let p = cstr(m, u32a(a, 1))?;
            let v = if (u32a(a, 3) as i32) <= 0 { -vfs::EINVAL } else { neg(at_path(h, i32a(a, 0), &p, false).and_then(|p| h.vfs.lookup(&p, false)).and(Err(vfs::EINVAL))) };
            ret_i32(r, v);
        }
        Symlinkat => ret_i32(r, -vfs::EPERM),
        Faccessat => {
            let (m, h) = mem(&mut c)?;
            let p = cstr(m, u32a(a, 1))?;
            let v = if i32a(a, 2) & !7 != 0 { -vfs::EINVAL } else { neg(at_path(h, i32a(a, 0), &p, false).and_then(|p| h.vfs.lookup(&p, true)).map(|_| 0)) };
            ret_i32(r, v);
        }
        Chdir => {
            let (m, h) = mem(&mut c)?;
            let p = cstr(m, u32a(a, 0))?;
            ret_i32(r, neg(h.vfs.chdir(&p).map(|_| 0)));
        }
        Chmod | Fchmodat => {
            let (m, h) = mem(&mut c)?;
            let (p, mode) = if matches!(imp, Chmod) { (cstr(m, u32a(a, 0))?, u32a(a, 1)) } else { (cstr(m, u32a(a, 1))?, u32a(a, 2)) };
            let dirfd = if matches!(imp, Chmod) { -100 } else { i32a(a, 0) };
            let v = neg(at_path(h, dirfd, &p, false).and_then(|p| h.vfs.lookup(&p, true)).map(|id| {
                h.vfs.chmod(id, mode);
                0
            }));
            ret_i32(r, v);
        }
        Fchmod => {
            let (_, h) = mem(&mut c)?;
            let v = neg(h.vfs.stream(i32a(a, 0)).map(|s| s.node).map(|id| {
                h.vfs.chmod(id, u32a(a, 1));
                0
            }));
            ret_i32(r, v);
        }
        Getcwd => {
            let (m, h) = mem(&mut c)?;
            let (buf, size) = (u32a(a, 0), u32a(a, 1) as usize);
            let cwd = h.vfs.cwd.clone();
            let v = if size == 0 {
                -vfs::EINVAL
            } else if size < cwd.len() + 1 {
                -68
            } else {
                put_cstr(m, buf, &cwd, size)?;
                cwd.len() as i32 + 1
            };
            ret_i32(r, v);
        }
        Ftruncate => {
            let (_, h) = mem(&mut c)?;
            let (fd, len) = (i32a(a, 0), i64a(a, 1));
            let v = neg((|| {
                let s = h.vfs.stream(fd)?.clone();
                if s.flags & 2097155 == 0 || len < 0 {
                    return Err(vfs::EINVAL);
                }
                h.vfs.truncate(s.node, len as u64).map(|_| 0)
            })());
            ret_i32(r, v);
        }
        Getuid => ret_i32(r, 0),
        Umask => {
            let h = c.data_mut();
            let old = h.vfs.umask;
            h.vfs.umask = u32a(a, 0);
            ret_i32(r, old as i32);
        }
        Pipe2 => {
            let (m, h) = mem(&mut c)?;
            let p = u32a(a, 0);
            let v = if p == 0 {
                -21
            } else {
                match h.vfs.pipe() {
                    Ok((rd, wrt)) => {
                        wr_u32(m, p, rd as u32)?;
                        wr_u32(m, p + 4, wrt as u32)?;
                        0
                    }
                    Err(e) => -e,
                }
            };
            ret_i32(r, v);
        }
        Poll => {
            let (m, h) = mem(&mut c)?;
            let (fds, n) = (u32a(a, 0), u32a(a, 1));
            let mut count = 0;
            for i in 0..n {
                let p = fds + i * 8;
                let fd = rd_u32(m, p)? as i32;
                let ev = u16::from_le_bytes(m[(p + 4) as usize..(p + 6) as usize].try_into()?) as i32;
                let rev = h.vfs.poll(fd) & (ev | 8 | 16 | 32);
                if rev != 0 {
                    count += 1;
                }
                wr(m, p + 6, &(rev as u16).to_le_bytes())?;
            }
            ret_i32(r, count);
        }
        Dup3 => {
            let (_, h) = mem(&mut c)?;
            let (fd, nfd) = (i32a(a, 0), i32a(a, 1));
            let v = if fd == nfd {
                -vfs::EINVAL
            } else {
                neg((|| {
                    h.vfs.stream(fd)?;
                    if h.vfs.stream(nfd).is_ok() {
                        h.vfs.close(nfd)?;
                    }
                    h.vfs.dup(fd, nfd)
                })())
            };
            ret_i32(r, v);
        }
        FdClose => {
            let h = c.data_mut();
            let v = match h.vfs.close(i32a(a, 0)) {
                Ok(()) => 0,
                Err(e) => e,
            };
            ret_i32(r, v);
        }
        FdRead | FdWrite => {
            let (m, h) = mem(&mut c)?;
            let (fd, iov, n, pnum) = (i32a(a, 0), u32a(a, 1), u32a(a, 2), u32a(a, 3));
            let mut total = 0usize;
            let mut errno = 0;
            for i in 0..n {
                let ptr = rd_u32(m, iov + 8 * i)?;
                let len = rd_u32(m, iov + 8 * i + 4)? as usize;
                let buf = m.get_mut(ptr as usize..ptr as usize + len).ok_or_else(|| anyhow!("out of bounds"))?;
                let res = if matches!(imp, FdRead) { h.vfs.read(fd, buf, None) } else { h.vfs.write(fd, buf, None, &mut h.out) };
                match res {
                    Ok(k) => {
                        total += k;
                        if k < len {
                            break;
                        }
                    }
                    Err(e) => {
                        if total > 0 && e == vfs::EAGAIN {
                            break;
                        }
                        errno = e;
                        break;
                    }
                }
            }
            if errno == 0 {
                wr_u32(m, pnum, total as u32)?;
            }
            ret_i32(r, errno);
        }
        FdSeek => {
            let (m, h) = mem(&mut c)?;
            let v = match h.vfs.seek(i32a(a, 0), i64a(a, 1), i32a(a, 2)) {
                Ok(p) => {
                    wr_i64(m, u32a(a, 3), p as i64)?;
                    0
                }
                Err(e) => e,
            };
            ret_i32(r, v);
        }
        FdSync => {
            let v = if c.data().vfs.stream(i32a(a, 0)).is_ok() { 0 } else { vfs::EBADF };
            ret_i32(r, v);
        }
        FdFdstat => {
            let (m, h) = mem(&mut c)?;
            let v = match h.vfs.stream(i32a(a, 0)) {
                Ok(s) => {
                    let k = h.vfs.kind_of(s.node);
                    let tty = h.vfs.is_tty(i32a(a, 0)).unwrap_or(false);
                    let ty = if tty { 2 } else if k == vfs::S_IFDIR { 3 } else { 4 };
                    let p = u32a(a, 1);
                    wr(m, p, &[ty, 0, 0, 0])?;
                    wr_i64(m, p + 8, 0)?;
                    wr_i64(m, p + 16, 0)?;
                    0
                }
                Err(e) => e,
            };
            ret_i32(r, v);
        }
        EnvironSizes => {
            let (m, h) = mem(&mut c)?;
            let n = h.env.len() as u32;
            let size: usize = h.env.iter().map(|s| s.len() + 1).sum();
            wr_u32(m, u32a(a, 0), n)?;
            wr_u32(m, u32a(a, 1), size as u32)?;
            ret_i32(r, 0);
        }
        EnvironGet => {
            let (m, h) = mem(&mut c)?;
            let (envp, buf) = (u32a(a, 0), u32a(a, 1));
            let mut off = 0u32;
            for (i, s) in h.env.clone().iter().enumerate() {
                wr_u32(m, envp + 4 * i as u32, buf + off)?;
                put_cstr(m, buf + off, s, s.len() + 1)?;
                off += s.len() as u32 + 1;
            }
            ret_i32(r, 0);
        }
        ClockTimeGet => {
            let (m, _) = mem(&mut c)?;
            let id = i32a(a, 0);
            let v = if !(0..=3).contains(&id) {
                28
            } else {
                let now = if id == 0 { date_now() } else { perf_now() };
                wr_i64(m, u32a(a, 2), (now * 1e6).round() as i64)?;
                0
            };
            ret_i32(r, v);
        }
        DateNow => r[0] = Val::F64(date_now().to_bits()),
        GetNow => r[0] = Val::F64(perf_now().to_bits()),
        RandomGet => {
            let (m, _) = mem(&mut c)?;
            let (p, n) = (u32a(a, 0) as usize, u32a(a, 1) as usize);
            fill_random(m.get_mut(p..p + n).ok_or_else(|| anyhow!("out of bounds"))?);
            ret_i32(r, 0);
        }
        Tzset => {
            let (m, _) = mem(&mut c)?;
            let (w, s) = tz::season_offsets(tz::current_year());
            wr_u32(m, u32a(a, 0), (w.max(s) * 60) as u32)?;
            wr_u32(m, u32a(a, 1), (w != s) as u32)?;
            let name = |o: i32| format!("UTC{}{:02}{:02}", if o >= 0 { "-" } else { "+" }, o.abs() / 60, o.abs() % 60);
            let (wn, sn) = (name(w), name(s));
            if s < w {
                put_cstr(m, u32a(a, 2), &wn, 17)?;
                put_cstr(m, u32a(a, 3), &sn, 17)?;
            } else {
                put_cstr(m, u32a(a, 3), &wn, 17)?;
                put_cstr(m, u32a(a, 2), &sn, 17)?;
            }
        }
        Localtime => {
            let (m, _) = mem(&mut c)?;
            let p = u32a(a, 1);
            if let Some((f, gmtoff, dst)) = tz::local(i64a(a, 0)) {
                tm_write(m, p, &f)?;
                wr_u32(m, p + 32, dst as u32)?;
                wr_u32(m, p + 36, gmtoff as u32)?;
            }
        }
        Gmtime => {
            let (m, _) = mem(&mut c)?;
            let p = u32a(a, 1);
            if let Some(f) = tz::utc(i64a(a, 0)) {
                tm_write(m, p, &f)?;
            }
        }
        Mktime => {
            let (m, _) = mem(&mut c)?;
            let p = u32a(a, 0);
            let g = |i: u32| -> Result<i32> { Ok(rd_u32(m, p + 4 * i)? as i32) };
            let (sec, min, hour, mday, mon, year, dst_in) = (g(0)?, g(1)?, g(2)?, g(3)?, g(4)?, g(5)?, g(8)?);
            let v = match tz::make_local(year + 1900, mon, mday, hour, min, sec) {
                None => -1,
                Some(mut ts) => {
                    let guessed = tz::offset_at(ts);
                    let year_now = tz::local(ts).map(|x| x.0[5] + 1900).unwrap_or(1970);
                    let (w, s) = tz::season_offsets(year_now);
                    let dst_off = w.min(s);
                    let dst = if dst_in < 0 {
                        (s != w && dst_off == guessed) as i32
                    } else {
                        if (dst_in > 0) != (dst_off == guessed) {
                            let non = w.max(s);
                            let true_off = if dst_in > 0 { dst_off } else { non };
                            ts += ((true_off - guessed) * 60) as i64;
                        }
                        dst_in
                    };
                    if let Some((f, _, _)) = tz::local(ts) {
                        tm_write(m, p, &f)?;
                    }
                    wr_u32(m, p + 32, dst as u32)?;
                    ts
                }
            };
            r[0] = Val::I64(v);
        }
        Mmap => {
            let (len, flags, fd, off, allocated, addr) = (u32a(a, 0) as usize, i32a(a, 2), i32a(a, 3), i64a(a, 4), u32a(a, 5), u32a(a, 6));
            let _ = flags;
            let content = {
                let h = c.data();
                match h.vfs.stream(fd).and_then(|s| h.vfs.file_bytes(s.node).map(|b| b.to_vec())) {
                    Ok(b) => b,
                    Err(e) => {
                        ret_i32(r, -(if e == vfs::EISDIR { vfs::ENODEV } else { e }));
                        return Ok(());
                    }
                }
            };
            let size = (len + 65535) & !65535;
            let memalign = c.get_export("emscripten_builtin_memalign").and_then(|e| e.into_func()).ok_or_else(|| anyhow!("no memalign"))?;
            let mut out = [Val::I32(0)];
            memalign.call(&mut c, &[Val::I32(65536), Val::I32(size as i32)], &mut out)?;
            let ptr = out[0].unwrap_i32() as u32;
            if ptr == 0 {
                ret_i32(r, -48);
                return Ok(());
            }
            let (m, _) = mem(&mut c)?;
            m.get_mut(ptr as usize..ptr as usize + size).ok_or_else(|| anyhow!("out of bounds"))?.fill(0);
            let start = (off.max(0) as usize).min(content.len());
            let end = (start + len).min(content.len());
            wr(m, ptr, &content[start..end])?;
            wr_u32(m, allocated, 1)?;
            wr_u32(m, addr, ptr)?;
            ret_i32(r, 0);
        }
        Munmap => {
            let (m, h) = mem(&mut c)?;
            let (addr, len, prot, flags, fd, off) = (u32a(a, 0), u32a(a, 1) as usize, i32a(a, 2), i32a(a, 3), i32a(a, 4), i64a(a, 5));
            let v = (|| -> Result<i32, i32> {
                let s = h.vfs.stream(fd)?.clone();
                if prot & 2 != 0 {
                    if h.vfs.kind_of(s.node) != vfs::S_IFREG {
                        return Err(vfs::ENODEV);
                    }
                    if flags & 2 != 0 {
                        return Ok(0);
                    }
                    let data = m.get(addr as usize..addr as usize + len).ok_or(vfs::EINVAL)?.to_vec();
                    h.vfs.write_at(s.node, off.max(0) as usize, &data)?;
                }
                Ok(0)
            })();
            ret_i32(r, neg(v));
        }
        ResizeHeap => {
            let requested = u32a(a, 0) as u64;
            let memory = c.data().memory.ok_or_else(|| anyhow!("no memory"))?;
            let old = memory.data_size(&c) as u64;
            let max: u64 = 4294901760;
            let mut ok = false;
            if requested <= max {
                let mut cut = 1u64;
                while cut <= 4 {
                    let over = (old as f64 * (1.0 + 0.2 / cut as f64)) as u64;
                    let over = over.min(requested + 100663296);
                    let new = max.min((requested.max(over) + 65535) & !65535);
                    let pages = (new.saturating_sub(old) + 65535) / 65536;
                    if memory.grow(&mut c, pages).is_ok() {
                        ok = true;
                        break;
                    }
                    cut *= 2;
                }
            }
            ret_i32(r, ok as i32);
        }
        HeapMax => ret_i32(r, 4294901760u32 as i32),
        Abort => bail!(Stopped("the engine aborted".into())),
        Exit => bail!(Stopped(format!("the engine exited with code {}", i32a(a, 0)))),
        EmErr => {
            let (m, h) = mem(&mut c)?;
            let s = cstr(m, u32a(a, 0))?;
            if h.out.verbose {
                eprintln!("[engine] {s}");
            }
        }
        CallSighandler => {
            let t = c.get_export("__indirect_function_table").and_then(|e| e.into_table()).ok_or_else(|| anyhow!("no table"))?;
            if let Some(Ref::Func(Some(f))) = t.get(&mut c, u32a(a, 0) as u64) {
                f.call(&mut c, &[Val::I32(i32a(a, 1))], &mut [])?;
            }
        }
        Noop => {}
        AsmConst => {
            let (m, h) = mem(&mut c)?;
            let (code, sig, mut buf) = (u32a(a, 0), u32a(a, 1), u32a(a, 2));
            let mut args: Vec<f64> = Vec::new();
            let mut raw: Vec<u32> = Vec::new();
            let mut sp = sig;
            loop {
                let ch = *m.get(sp as usize).unwrap_or(&0);
                if ch == 0 {
                    break;
                }
                sp += 1;
                let wide = ch != b'i' && ch != b'p';
                if wide && buf % 8 != 0 {
                    buf += 4;
                }
                match ch {
                    b'p' | b'i' => {
                        let v = rd_u32(m, buf)?;
                        raw.push(v);
                        args.push(if ch == b'i' { v as i32 as f64 } else { v as f64 });
                    }
                    b'j' => {
                        let v = rd_i64(m, buf)?;
                        raw.push(v as u32);
                        args.push(v as f64);
                    }
                    _ => {
                        let v = rd_f64(m, buf)?;
                        raw.push(v as u32);
                        args.push(v);
                    }
                }
                buf += if wide { 8 } else { 4 };
            }
            let s = |i: usize| -> Result<String> { cstr(m, *raw.get(i).unwrap_or(&0)) };
            let kind = h.asm.get(&code).copied().unwrap_or(Asm::Other);
            let v: i64 = match kind {
                Asm::ConfigEntryLength => h.config.get(&s(0)?).map(|v| v.encode_utf16().count() as i64).unwrap_or(-1),
                Asm::ConfigEntry => {
                    let k = s(0)?;
                    match h.config.get(&k).cloned() {
                        Some(v) => {
                            put_cstr(m, raw[1], &v, raw[2] as usize)?;
                            1
                        }
                        None => 0,
                    }
                }
                Asm::SetConfigEntry => {
                    let (k, v) = (s(0)?, s(1)?);
                    h.config.set(&k, &v);
                    0
                }
                Asm::HasConfigEntry => h.config.get(&s(0)?).is_some() as i64,
                Asm::HasConfigGroup => h.config.has_group(&s(0)?) as i64,
                Asm::RemoveConfigEntry => {
                    let k = s(0)?;
                    h.config.remove(&k);
                    0
                }
                Asm::RemoveConfigGroup => {
                    let k = s(0)?;
                    h.config.remove_group(&k) as i64
                }
                Asm::RenameConfigGroup => {
                    let (o, n) = (s(0)?, s(1)?);
                    h.config.rename_group(&o, &n) as i64
                }
                Asm::ClearConfig => {
                    h.config.clear();
                    0
                }
                Asm::ConfigEntryCount => h.config.entry_count(&s(0)?, raw.get(1).copied().unwrap_or(0) != 0) as i64,
                Asm::ConfigGroupCount => h.config.group_count(&s(0)?) as i64,
                Asm::SecretGet => 0,
                Asm::SecretSet => 0,
                Asm::SecretDelete => 1,
                Asm::ConsoleLog => {
                    if h.out.verbose {
                        eprintln!("[engine {}] {}", s(0)?, s(1)?);
                    }
                    0
                }
                Asm::Other => {
                    if !h.asm_unknown.contains(&code) {
                        h.asm_unknown.push(code);
                        if h.out.verbose {
                            eprintln!("[host] EM_ASM block {code} is window code; answered 0");
                        }
                    }
                    0
                }
            };
            if let Some(x) = r.get_mut(0) {
                *x = match x {
                    Val::I64(_) => Val::I64(v),
                    Val::F64(_) => Val::F64((v as f64).to_bits()),
                    Val::F32(_) => Val::F32((v as f32).to_bits()),
                    _ => Val::I32(v as i32),
                };
            }
        }
        Missing => bail!(Stopped(format!("the engine reached {name}, which belongs to the editor's windows"))),
    }
    Ok(())
}

impl HostState {
    fn umask(&self) -> u32 {
        self.vfs.umask
    }
}

// ---------------------------------------------------------------- one running module

pub struct Instance {
    pub store: Store<HostState>,
    inst: wasmtime::Instance,
    #[allow(dead_code)]
    pub name: String,
}

pub struct Limits {
    pub memory_bytes: usize,
}

impl Instance {
    pub fn new(engine: &Engine, module: &Module, js: Option<&str>, name: &str, verbose: bool, lim: &Limits) -> Result<Instance> {
        let env = ["USER=web_user", "LOGNAME=web_user", "PATH=/", "PWD=/", "HOME=/home/web_user", "LANG=en_US.UTF-8", "_=./this.program"].iter().map(|s| s.to_string()).collect();
        let state = HostState {
            vfs: Vfs::new(date_now, fill_random),
            config: Config::default(),
            asm: js.map(asmconst::parse).unwrap_or_default(),
            memory: None,
            out: Out { verbose },
            limits: StoreLimitsBuilder::new().memory_size(lim.memory_bytes).instances(1).build(),
            env,
            asm_unknown: Vec::new(),
        };
        let mut store = Store::new(engine, state);
        store.limiter(|s| &mut s.limits);
        store.epoch_deadline_trap();
        store.set_epoch_deadline(u64::MAX / 2);
        let mut imports = Vec::new();
        for imp in module.imports() {
            let ty = match imp.ty() {
                ExternType::Func(f) => f,
                other => bail!("the module imports a {:?} ({}.{}); only functions are expected", other, imp.module(), imp.name()),
            };
            let which_imp = which(imp.module(), imp.name());
            let iname = imp.name().to_string();
            let zeros: Vec<Val> = ty.results().map(|t| match t {
                ValType::I64 => Val::I64(0),
                ValType::F32 => Val::F32(0),
                ValType::F64 => Val::F64(0),
                _ => Val::I32(0),
            }).collect();
            let f = Func::new(&mut store, ty, move |c, a, r| {
                // every answer starts as 0 of its type: a call that has nothing to say (a time the clock cannot
                // name) answers 0, as the .js file's functions do
                r.clone_from_slice(&zeros);
                call_import(which_imp, &iname, c, a, r).map_err(|e| wasmtime::Error::msg(describe(&e)))
            });
            imports.push(f.into());
        }
        let inst = wasmtime::Instance::new(&mut store, module, &imports)?;
        let memory = inst.get_memory(&mut store, "memory").ok_or_else(|| anyhow!("the module exports no memory"))?;
        store.data_mut().memory = Some(memory);
        let mut me = Instance { store, inst, name: name.to_string() };
        // initRuntime, then callMain (both modules' main() returns 0)
        me.call_raw("__wasm_call_ctors", &[])?;
        if me.inst.get_func(&mut me.store, "main").is_some() {
            me.call_raw("main", &[Val::I32(0), Val::I32(0)])?;
        }
        Ok(me)
    }

    #[allow(dead_code)]
    pub fn has_export(&mut self, name: &str) -> bool {
        self.inst.get_func(&mut self.store, name).is_some()
    }

    fn call_raw(&mut self, name: &str, args: &[Val]) -> Result<Option<Val>> {
        let f = self.inst.get_func(&mut self.store, name).ok_or_else(|| anyhow!("the engine has no function {name}"))?;
        let n = f.ty(&self.store).results().len();
        let mut out = vec![Val::I32(0); n];
        if let Err(e) = f.call(&mut self.store, args, &mut out) {
            // a call that fails leaves the module's state half done: it is never used again
            let msg = match e.downcast_ref::<Trap>() {
                Some(Trap::Interrupt) => "the engine ran past its time limit".to_string(),
                Some(Trap::StackOverflow) => "the engine ran out of stack".to_string(),
                Some(Trap::MemoryOutOfBounds) => "the engine read outside its memory".to_string(),
                Some(t) => format!("the engine stopped: {t}"),
                None => {
                    let s = format!("{e:?}");
                    if self.store.data().out.verbose {
                        eprintln!("[host] {s}");
                    }
                    let first = s.lines().filter(|l| !l.trim().is_empty() && !l.contains("wasm backtrace") && !l.trim_start().starts_with(char::is_numeric) && !l.contains("Caused by")).last().unwrap_or("").trim().to_string();
                    if s.contains("exception") && !s.contains("the engine") { format!("the engine threw an exception it did not catch ({first})") } else { first }
                }
            };
            bail!(Stopped(msg));
        }
        Ok(out.into_iter().next())
    }

    /// Puts a string in the module's memory (as ccall does: on its stack, or on its heap when large).
    fn put_string(&mut self, s: &str, on_stack: bool) -> Result<u32> {
        let len = s.len() + 1;
        let ptr = if on_stack {
            self.call_raw("_emscripten_stack_alloc", &[Val::I32(len as i32)])?.ok_or_else(|| anyhow!("stack"))?.unwrap_i32() as u32
        } else {
            let p = self.call_raw("malloc", &[Val::I32(len as i32)])?.ok_or_else(|| anyhow!("malloc"))?.unwrap_i32() as u32;
            if p == 0 {
                bail!("the engine is out of memory");
            }
            p
        };
        let mem = self.store.data().memory.unwrap();
        let m = mem.data_mut(&mut self.store);
        wr(m, ptr, s.as_bytes())?;
        wr(m, ptr + s.len() as u32, &[0])?;
        Ok(ptr)
    }

    /// ccall: string and number arguments, a string, number or nothing back.
    pub fn ccall(&mut self, name: &str, args: &[Arg], ret: Ret) -> Result<Answer> {
        let sp = self.call_raw("emscripten_stack_get_current", &[])?.map(|v| v.unwrap_i32()).unwrap_or(0);
        let mut heap = Vec::new();
        let mut vals = Vec::new();
        let r = (|| -> Result<Answer> {
            for a in args {
                vals.push(match a {
                    Arg::Num(n) => Val::I32(*n as i32),
                    Arg::Str(s) => {
                        let big = s.len() >= (1 << 20);
                        let p = self.put_string(s, !big)?;
                        if big {
                            heap.push(p);
                        }
                        Val::I32(p as i32)
                    }
                });
            }
            let out = self.call_raw(name, &vals)?;
            Ok(match ret {
                Ret::Void => Answer::None,
                Ret::Num => Answer::Num(match out {
                    Some(Val::I32(v)) => v as f64,
                    Some(Val::I64(v)) => v as f64,
                    Some(Val::F64(v)) => f64::from_bits(v),
                    _ => 0.0,
                }),
                Ret::Str => {
                    let p = out.map(|v| v.unwrap_i32() as u32).unwrap_or(0);
                    if p == 0 {
                        Answer::Str(String::new())
                    } else {
                        let mem = self.store.data().memory.unwrap();
                        Answer::Str(cstr(mem.data(&self.store), p)?)
                    }
                }
            })
        })();
        for p in heap {
            let _ = self.call_raw("free", &[Val::I32(p as i32)]);
        }
        let _ = self.call_raw("_emscripten_stack_restore", &[Val::I32(sp)]);
        r
    }

    pub fn memory_bytes(&self) -> usize {
        self.store.data().memory.map(|m| m.data_size(&self.store)).unwrap_or(0)
    }
}

pub enum Arg {
    Num(f64),
    Str(String),
}
#[derive(Clone, Copy)]
pub enum Ret {
    Void,
    Num,
    Str,
}
pub enum Answer {
    None,
    Num(f64),
    Str(String),
}

/// Turns what a failed call returned into one line for the caller: a stop of our own, a trap, or an exception the
/// engine did not catch.
pub fn describe(e: &anyhow::Error) -> String {
    if let Some(s) = e.downcast_ref::<Stopped>() {
        return s.0.clone();
    }
    if let Some(t) = e.downcast_ref::<Trap>() {
        return match t {
            Trap::Interrupt => "the engine ran past its time limit".into(),
            Trap::StackOverflow => "the engine ran out of stack".into(),
            Trap::MemoryOutOfBounds => "the engine read outside its memory".into(),
            other => format!("the engine stopped: {other}"),
        };
    }
    let s = format!("{e:#}");
    if s.contains("exception") { format!("the engine threw an exception it did not catch: {s}") } else { s }
}
