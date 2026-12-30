//! The computer's running programs, as far as an update needs to know them: which ones run from Junction's own folder
//! (an update never replaces a program that is open), and whether a given one has ended.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub struct Proc {
    pub pid: u32,
    pub parent: u32,
    /// When it started, counted as this system does; None when this account may not know.
    pub born: Option<u64>,
    /// The program's file; empty when this account may not see it.
    pub exe: PathBuf,
}

impl Proc {
    /// What the person calls this program.
    pub fn name(&self) -> String {
        let file = self.exe.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let file = file.strip_suffix(".exe").unwrap_or(&file).to_string();
        match file.to_ascii_lowercase().as_str() {
            "junction" | "kicad" => "Junction".into(),
            "pcbnew" => "PCB Editor".into(),
            "eeschema" => "Schematic Editor".into(),
            "gerbview" => "Gerber Viewer".into(),
            "pl_editor" => "Drawing Sheet Editor".into(),
            "pcb_calculator" => "Calculator Tools".into(),
            "bitmap2component" => "Image Converter".into(),
            s if s.starts_with("python") => "a Python plugin".into(),
            _ => file,
        }
    }
}

/// Windows and (as a rule) macOS do not tell two spellings of one path apart.
#[cfg(any(windows, target_os = "macos"))]
fn spelled(p: &Path) -> PathBuf {
    let s = p.to_string_lossy().to_lowercase();
    // the volume macOS keeps everything but the system on, seen from the other side
    PathBuf::from(s.strip_prefix("/system/volumes/data").unwrap_or(&s).to_string())
}
#[cfg(not(any(windows, target_os = "macos")))]
fn spelled(p: &Path) -> PathBuf {
    p.to_path_buf()
}

/// Whether `pid` is one of `from`, or was started by one of them or by what those started.  The number a program has for its
/// parent stays when that one has ended (Windows), and another program may have got it since: a parent is older than its child.
fn comes_from(all: &[Proc], mut pid: u32, from: &[u32]) -> bool {
    let find = |pid: u32| all.iter().find(|p| p.pid == pid);
    for _ in 0..64 {
        if from.contains(&pid) {
            return true;
        }
        let Some(p) = find(pid).filter(|p| p.parent > 1 && p.parent != pid) else { return false };
        if find(p.parent).and_then(|up| up.born).zip(p.born).is_some_and(|(up, child)| up > child) {
            return false;
        }
        pid = p.parent;
    }
    false
}

/// The programs that run from `root`, leaving out this one, `except` and everything those started.  The engine host is
/// never counted: it belongs to a Junction that is counted itself, or gets an update ready and does not mind.  Nor are the
/// app's previews for the Finder (.appex): macOS starts them, keeps them for a while and does not mind either.
pub fn running_from(root: &Path, except: &[u32]) -> Vec<Proc> {
    let all = list();
    let left_out: Vec<u32> = except.iter().copied().chain([std::process::id()]).collect();
    let root = spelled(root);
    let helper = |p: &Path| p.file_stem().is_some_and(|s| s.eq_ignore_ascii_case("junction-engine-host")) || p.iter().any(|part| part.to_string_lossy().ends_with(".appex"));
    let counts = |p: &Proc| !p.exe.as_os_str().is_empty() && !helper(&p.exe) && spelled(&p.exe).starts_with(&root) && !comes_from(&all, p.pid, &left_out);
    let open: Vec<bool> = all.iter().map(counts).collect();
    all.into_iter().zip(open).filter_map(|(p, open)| open.then_some(p)).collect()
}

/// One program this one waits for.  Told apart from a later program that got the same number.
pub struct Watch {
    pid: u32,
    #[cfg(not(windows))]
    born: Option<u64>,
    #[cfg(windows)]
    handle: windows_sys::Win32::Foundation::HANDLE,
}

impl Watch {
    /// Waits until it has ended; false when `limit` passed first.
    pub fn wait(&self, limit: Duration) -> bool {
        let start = Instant::now();
        while !self.ended() {
            if start.elapsed() >= limit {
                return false;
            }
            // quick at first: the person is waiting for Junction to come back
            std::thread::sleep(Duration::from_millis(if start.elapsed().as_secs() < 10 { 30 } else { 250 }));
        }
        true
    }
}

// ---------------------------------------------------------------- Linux

/// State letter, parent and start time of a process, from /proc/<pid>/stat.
#[cfg(target_os = "linux")]
fn stat(pid: u32) -> Option<(char, u32, u64)> {
    let s = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // the name, in parentheses, may hold spaces and parentheses itself
    let rest: Vec<&str> = s[s.rfind(')')? + 1..].split_whitespace().collect();
    Some((rest.first()?.chars().next()?, rest.get(1)?.parse().ok()?, rest.get(19)?.parse().ok()?))
}

#[cfg(target_os = "linux")]
fn list() -> Vec<Proc> {
    let mut out = Vec::new();
    for e in std::fs::read_dir("/proc").into_iter().flatten().flatten() {
        let Some(pid) = e.file_name().to_str().and_then(|s| s.parse::<u32>().ok()) else { continue };
        let Some((state, parent, born)) = stat(pid) else { continue };
        if state == 'Z' || state == 'X' {
            continue;
        }
        let exe = match std::fs::read_link(format!("/proc/{pid}/exe")) {
            Ok(p) => PathBuf::from(p.to_string_lossy().trim_end_matches(" (deleted)")),
            // another account's program: its command line is readable, its file is not
            Err(_) => std::fs::read(format!("/proc/{pid}/cmdline"))
                .ok()
                .and_then(|b| b.split(|c| *c == 0).next().map(|a| PathBuf::from(String::from_utf8_lossy(a).into_owned())))
                .filter(|p| p.is_absolute())
                .unwrap_or_default(),
        };
        out.push(Proc { pid, parent, born: Some(born), exe });
    }
    out
}

#[cfg(target_os = "linux")]
impl Watch {
    pub fn new(pid: u32) -> Watch {
        Watch { pid, born: stat(pid).map(|s| s.2) }
    }

    /// A zombie (ended, but not yet collected by the program that started it) counts as ended.
    pub fn ended(&self) -> bool {
        match stat(self.pid) {
            Some((state, _, born)) => state == 'Z' || state == 'X' || self.born != Some(born),
            None if Path::new("/proc/self/stat").exists() => true,
            None => unsafe { libc::kill(self.pid as i32, 0) != 0 },
        }
    }
}

// ---------------------------------------------------------------- macOS

#[cfg(target_os = "macos")]
#[repr(C)]
struct ShortInfo {
    pid: u32,
    ppid: u32,
    pgid: u32,
    status: u32,
    comm: [u8; 16],
    flags: u32,
    ids: [u32; 7],
}

#[cfg(target_os = "macos")]
fn info(pid: u32) -> Option<ShortInfo> {
    let mut i: ShortInfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<ShortInfo>() as i32;
    let n = unsafe { libc::proc_pidinfo(pid as i32, libc::PROC_PIDT_SHORTBSDINFO, 0, (&mut i as *mut ShortInfo).cast(), size) };
    (n == size).then_some(i)
}

/// When a process of this account started, in microseconds.
#[cfg(target_os = "macos")]
fn born(pid: u32) -> Option<u64> {
    let mut i: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    let n = unsafe { libc::proc_pidinfo(pid as i32, libc::PROC_PIDTBSDINFO, 0, (&mut i as *mut libc::proc_bsdinfo).cast(), size) };
    (n == size).then_some(i.pbi_start_tvsec * 1_000_000 + i.pbi_start_tvusec)
}

#[cfg(target_os = "macos")]
const ZOMBIE: u32 = 5; // SZOMB, sys/proc.h

#[cfg(target_os = "macos")]
fn list() -> Vec<Proc> {
    let mut out = Vec::new();
    unsafe {
        let n = libc::proc_listallpids(std::ptr::null_mut(), 0).max(0) as usize;
        let mut pids = vec![0i32; n + 256];
        let n = libc::proc_listallpids(pids.as_mut_ptr().cast(), (pids.len() * 4) as i32).max(0) as usize;
        for pid in pids.into_iter().take(n).filter(|p| *p > 0) {
            let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
            let len = libc::proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32).max(0) as usize;
            let Some(i) = info(pid as u32) else { continue };
            if i.status == ZOMBIE {
                continue;
            }
            out.push(Proc { pid: pid as u32, parent: i.ppid, born: born(pid as u32), exe: PathBuf::from(String::from_utf8_lossy(&buf[..len]).into_owned()) });
        }
    }
    out
}

#[cfg(target_os = "macos")]
impl Watch {
    pub fn new(pid: u32) -> Watch {
        Watch { pid, born: born(pid) }
    }

    /// A zombie (ended, but not yet collected by the program that started it) counts as ended.
    pub fn ended(&self) -> bool {
        match info(self.pid) {
            Some(i) => i.status == ZOMBIE || (self.born.is_some() && born(self.pid) != self.born),
            None => true,
        }
    }
}

// ---------------------------------------------------------------- Windows

/// A path as people write it, without Windows' \\?\ prefix.
#[cfg(windows)]
pub fn plain(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    match s.strip_prefix(r"\\?\UNC\") {
        Some(rest) => PathBuf::from(format!(r"\\{rest}")),
        None => PathBuf::from(s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()),
    }
}

/// The program's file and when it started, in units of 100 ns.
#[cfg(windows)]
fn look_at(pid: u32) -> (PathBuf, Option<u64>) {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
    use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION};
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return (PathBuf::new(), None);
        }
        let mut buf = vec![0u16; 32768];
        let mut len = buf.len() as u32;
        let named = QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut len) != 0;
        let mut t: [FILETIME; 4] = std::mem::zeroed();
        let [start, end, kernel, user] = &mut t;
        let timed = GetProcessTimes(h, start, end, kernel, user) != 0;
        CloseHandle(h);
        let born = timed.then(|| (u64::from(t[0].dwHighDateTime) << 32) | u64::from(t[0].dwLowDateTime));
        if !named {
            return (PathBuf::new(), born);
        }
        let exe = plain(Path::new(&String::from_utf16_lossy(&buf[..len as usize])));
        // started under a short name (C:\PROGRA~1): --target is in the long form
        if exe.to_string_lossy().contains('~') {
            return (exe.canonicalize().map(|p| plain(&p)).unwrap_or(exe), born);
        }
        (exe, born)
    }
}

#[cfg(windows)]
fn list() -> Vec<Proc> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    let mut out = Vec::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return out;
        }
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut more = Process32FirstW(snap, &mut e);
        while more != 0 {
            if e.th32ProcessID > 4 {
                let (exe, born) = look_at(e.th32ProcessID);
                out.push(Proc { pid: e.th32ProcessID, parent: e.th32ParentProcessID, born, exe });
            }
            more = Process32NextW(snap, &mut e);
        }
        CloseHandle(snap);
    }
    out
}

#[cfg(windows)]
impl Watch {
    pub fn new(pid: u32) -> Watch {
        use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SYNCHRONIZE};
        // the open handle keeps the number from being given to another program
        Watch { pid, handle: unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) } }
    }

    pub fn ended(&self) -> bool {
        use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
        use windows_sys::Win32::System::Threading::WaitForSingleObject;
        if self.handle.is_null() {
            return !list().iter().any(|p| p.pid == self.pid);
        }
        unsafe { WaitForSingleObject(self.handle, 0) == WAIT_OBJECT_0 }
    }
}

#[cfg(windows)]
impl Drop for Watch {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe { windows_sys::Win32::Foundation::CloseHandle(self.handle) };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_itself_and_leaves_itself_out() {
        let exe = std::env::current_exe().unwrap().canonicalize().unwrap();
        #[cfg(windows)]
        let exe = plain(&exe);
        let all = list();
        let me = all.iter().find(|p| p.pid == std::process::id()).expect("this program is in the list");
        assert_eq!(spelled(&me.exe), spelled(&exe));
        #[cfg(unix)]
        assert!(me.parent > 0);
        assert!(me.born.is_some_and(|b| b > 0));
        assert!(running_from(exe.parent().unwrap(), &[]).iter().all(|p| p.pid != std::process::id()));
    }

    #[test]
    fn a_program_that_ended_has_ended() {
        let me = Watch::new(std::process::id());
        assert!(!me.ended());
        assert!(!me.wait(Duration::from_millis(50)));
        #[cfg(unix)]
        let mut c = std::process::Command::new("sleep").arg("0.2").spawn().unwrap();
        #[cfg(windows)]
        let mut c = std::process::Command::new("cmd").args(["/c", "exit"]).spawn().unwrap();
        let w = Watch::new(c.id());
        // not collected yet: on Linux and macOS it is a zombie by now
        assert!(w.wait(Duration::from_secs(20)));
        c.wait().unwrap();
        assert!(w.ended());
    }

    #[test]
    fn a_parent_is_older_than_its_child() {
        let p = |pid, parent, born| Proc { pid, parent, born, exe: PathBuf::new() };
        let all = [
            p(100, 7, Some(50)),
            p(101, 100, Some(60)),
            p(102, 101, Some(60)), // started in the same moment as its parent
            p(103, 101, None),     // of another account: the number has to do
            // the number 100 was another program's when these two started
            p(104, 100, Some(40)),
            p(105, 104, Some(70)),
            p(106, 90, Some(80)), // its parent has ended
            p(107, 108, Some(90)),
            p(108, 107, Some(90)),
            p(109, 109, Some(95)),
            p(110, 1, Some(99)),
        ];
        let children = |from: &[u32]| -> Vec<u32> { all.iter().map(|p| p.pid).filter(|p| comes_from(&all, *p, from)).collect() };
        assert_eq!(children(&[100]), [100, 101, 102, 103]);
        assert_eq!(children(&[104]), [104, 105]);
        assert_eq!(children(&[90]), [106], "started by one that is to be left out and has ended");
        assert_eq!(children(&[1, 7]), [100, 101, 102, 103], "nothing comes from the first program of all");
        assert!(children(&[]).is_empty());
    }

    #[test]
    fn names_the_editors() {
        let n = |p: &str| Proc { pid: 1, parent: 0, born: None, exe: PathBuf::from(p) }.name();
        assert_eq!(n("/a/usr/bin/Junction"), "Junction");
        assert_eq!(n("/a/usr/bin/pcbnew"), "PCB Editor");
        assert_eq!(n("/a/bin/eeschema.exe"), "Schematic Editor");
        assert_eq!(n("/a/usr/bin/kicad-cli"), "kicad-cli");
    }
}
