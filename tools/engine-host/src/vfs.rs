//! The engine's file system: an in-memory tree that behaves like Emscripten's MEMFS, which is what the same
//! module sees in the browser and in Node.  Nothing here reaches the computer's disk.  The host copies files in
//! and out itself (main.rs), and only inside the folders it was given on its command line.

use std::collections::HashMap;

// Emscripten's errno numbers (musl's WASI table).
pub const EPERM: i32 = 63;
pub const ENOENT: i32 = 44;
pub const EBADF: i32 = 8;
pub const EEXIST: i32 = 20;
pub const ENOTDIR: i32 = 54;
pub const EISDIR: i32 = 31;
pub const EINVAL: i32 = 28;
pub const EMFILE: i32 = 33;
pub const ENOTEMPTY: i32 = 55;
pub const ENOTTY: i32 = 59;
pub const ENODEV: i32 = 43;
pub const EBUSY: i32 = 10;
pub const ESPIPE: i32 = 70;
pub const EAGAIN: i32 = 6;

pub const O_ACCMODE: i32 = 3;
pub const O_WRONLY: i32 = 1;
pub const O_CREAT: i32 = 64;
pub const O_EXCL: i32 = 128;
pub const O_TRUNC: i32 = 512;
pub const O_APPEND: i32 = 1024;
pub const O_DIRECTORY: i32 = 65536;

pub const S_IFMT: u32 = 0o170000;
pub const S_IFDIR: u32 = 0o040000;
pub const S_IFREG: u32 = 0o100000;
pub const S_IFCHR: u32 = 0o020000;
pub const S_IFIFO: u32 = 0o010000;

const MAX_OPEN_FDS: usize = 4096;
/// Largest file the engine may make, and largest total; a runaway job stops instead of filling the computer's memory.
pub const MAX_FILE_BYTES: usize = 1 << 31;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Dev {
    Null,
    Tty(u8), // 0 = stdout / stdin, 1 = stderr / tty1
    Random,
}

#[derive(Debug)]
pub enum Kind {
    Dir { names: Vec<String>, children: HashMap<String, u64> },
    File(Vec<u8>),
    Chr(Dev),
    Pipe(u64),
}

#[derive(Debug)]
pub struct Node {
    pub id: u64,
    pub parent: u64,
    pub mode: u32,
    pub atime: f64,
    pub mtime: f64,
    pub ctime: f64,
    pub kind: Kind,
    pub rdev: u32,
}

#[derive(Clone, Debug)]
pub struct Stream {
    pub node: u64,
    pub path: String,
    pub flags: i32,
    pub pos: u64,
    pub dirents: Option<Vec<String>>,
}

pub struct Stat {
    pub dev: u32,
    pub ino: u64,
    pub mode: u32,
    pub nlink: u32,
    pub rdev: u32,
    pub size: u64,
    pub blocks: u32,
    pub atime: f64,
    pub mtime: f64,
    pub ctime: f64,
}

pub type Res<T> = Result<T, i32>;

/// Writes to the engine's stdout and stderr go here (the host decides whether they are shown).
pub trait Console {
    fn write(&mut self, err: bool, bytes: &[u8]);
}

pub struct Vfs {
    nodes: HashMap<u64, Node>,
    next_id: u64,
    pub cwd: String,
    streams: Vec<Option<Stream>>,
    pipes: HashMap<u64, Vec<u8>>,
    pub umask: u32,
    pub now: fn() -> f64,
    pub total_bytes: usize,
    pub random: fn(&mut [u8]),
}

const ROOT: u64 = 1;

/// Order of a directory's names as a JavaScript object keeps its keys (MEMFS keeps a directory's children in an
/// object): names that are array indices first, by value, then the rest in the order they were added.
fn js_key_index(name: &str) -> Option<u32> {
    if name.is_empty() || name.len() > 10 || (name.len() > 1 && name.starts_with('0')) {
        return None;
    }
    if !name.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let v: u64 = name.parse().ok()?;
    if v < 4294967295 { Some(v as u32) } else { None }
}

impl Vfs {
    pub fn new(now: fn() -> f64, random: fn(&mut [u8])) -> Vfs {
        let mut v = Vfs {
            nodes: HashMap::new(),
            next_id: 1,
            cwd: "/".into(),
            streams: Vec::new(),
            pipes: HashMap::new(),
            umask: 0o022,
            now,
            total_bytes: 0,
            random,
        };
        let t = now();
        let root = v.alloc_id();
        v.nodes.insert(root, Node { id: root, parent: root, mode: S_IFDIR | 0o777, atime: t, mtime: t, ctime: t, kind: Kind::Dir { names: vec![], children: HashMap::new() }, rdev: 0 });
        // FS.staticInit / createDefaultDirectories / createDefaultDevices / createSpecialDirectories, in order
        for d in ["/tmp", "/home", "/home/web_user", "/dev"] {
            v.mkdir(d, 0o777).ok();
        }
        v.mknod_chr("/dev/null", Dev::Null, (1 << 8) | 3);
        v.mknod_chr("/dev/tty", Dev::Tty(0), 5 << 8);
        v.mknod_chr("/dev/tty1", Dev::Tty(1), 6 << 8);
        v.mknod_chr("/dev/random", Dev::Random, 0);
        v.mknod_chr("/dev/urandom", Dev::Random, 0);
        for d in ["/dev/shm", "/dev/shm/tmp", "/proc", "/proc/self", "/proc/self/fd"] {
            v.mkdir(d, 0o777).ok();
        }
        // stdin, stdout, stderr
        let tty = v.lookup("/dev/tty", true).unwrap();
        let tty1 = v.lookup("/dev/tty1", true).unwrap();
        let _ = v.add_stream(Stream { node: tty, path: "/dev/tty".into(), flags: 0, pos: 0, dirents: None }, Some(0));
        let _ = v.add_stream(Stream { node: tty, path: "/dev/tty".into(), flags: 1, pos: 0, dirents: None }, Some(1));
        let _ = v.add_stream(Stream { node: tty1, path: "/dev/tty1".into(), flags: 1, pos: 0, dirents: None }, Some(2));
        v
    }

    fn alloc_id(&mut self) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }

    fn mknod_chr(&mut self, path: &str, dev: Dev, rdev: u32) {
        let (parent, name) = self.parent_of(path).unwrap();
        let id = self.alloc_id();
        let t = (self.now)();
        self.nodes.insert(id, Node { id, parent, mode: S_IFCHR | 0o666, atime: t, mtime: t, ctime: t, kind: Kind::Chr(dev), rdev });
        self.link(parent, &name, id);
    }

    // ------------------------------------------------------------------ paths

    /// The absolute, normalised form of a path, from the working folder when it is relative.
    pub fn absolute(&self, path: &str) -> String {
        let joined = if path.starts_with('/') { path.to_string() } else { format!("{}/{}", self.cwd, path) };
        let mut parts: Vec<&str> = Vec::new();
        for p in joined.split('/') {
            match p {
                "" | "." => {}
                ".." => {
                    parts.pop();
                }
                x => parts.push(x),
            }
        }
        format!("/{}", parts.join("/"))
    }

    pub fn lookup(&self, path: &str, _follow: bool) -> Res<u64> {
        let abs = self.absolute(path);
        let mut cur = ROOT;
        for part in abs.split('/').filter(|p| !p.is_empty()) {
            match &self.nodes[&cur].kind {
                Kind::Dir { children, .. } => cur = *children.get(part).ok_or(ENOENT)?,
                _ => return Err(ENOTDIR),
            }
        }
        Ok(cur)
    }

    /// The folder a path's last name sits in, and that name.
    fn parent_of(&self, path: &str) -> Res<(u64, String)> {
        let abs = self.absolute(path);
        if abs == "/" {
            return Err(EBUSY);
        }
        let (dir, name) = abs.rsplit_once('/').unwrap();
        let parent = self.lookup(if dir.is_empty() { "/" } else { dir }, true)?;
        if !matches!(self.nodes[&parent].kind, Kind::Dir { .. }) {
            return Err(ENOTDIR);
        }
        Ok((parent, name.to_string()))
    }

    fn link(&mut self, parent: u64, name: &str, id: u64) {
        let t = (self.now)();
        let p = self.nodes.get_mut(&parent).unwrap();
        if let Kind::Dir { names, children } = &mut p.kind {
            names.push(name.to_string());
            children.insert(name.to_string(), id);
        }
        p.mtime = t;
        p.ctime = t;
    }

    fn unlink_name(&mut self, parent: u64, name: &str) -> Option<u64> {
        let t = (self.now)();
        let p = self.nodes.get_mut(&parent).unwrap();
        if let Kind::Dir { names, children } = &mut p.kind {
            let id = children.remove(name)?;
            names.retain(|n| n != name);
            p.mtime = t;
            p.ctime = t;
            return Some(id);
        }
        None
    }

    fn drop_tree(&mut self, id: u64) {
        if let Some(n) = self.nodes.remove(&id) {
            match n.kind {
                Kind::File(b) => self.total_bytes = self.total_bytes.saturating_sub(b.len()),
                Kind::Dir { children, .. } => {
                    for c in children.values() {
                        self.drop_tree(*c);
                    }
                }
                _ => {}
            }
        }
    }

    /// A directory's names as MEMFS lists them ("." and ".." first).
    pub fn readdir(&self, id: u64) -> Res<Vec<String>> {
        match &self.nodes[&id].kind {
            Kind::Dir { names, .. } => {
                let mut idx: Vec<(u32, &String)> = names.iter().filter_map(|n| js_key_index(n).map(|i| (i, n))).collect();
                idx.sort();
                let mut out = vec![".".to_string(), "..".to_string()];
                out.extend(idx.into_iter().map(|(_, n)| n.clone()));
                out.extend(names.iter().filter(|n| js_key_index(n).is_none()).cloned());
                Ok(out)
            }
            _ => Err(ENOTDIR),
        }
    }

    pub fn node(&self, id: u64) -> &Node {
        &self.nodes[&id]
    }

    pub fn is_dir(&self, id: u64) -> bool {
        matches!(self.nodes[&id].kind, Kind::Dir { .. })
    }

    // ------------------------------------------------------------------ operations the syscalls use

    pub fn mkdir(&mut self, path: &str, mode: u32) -> Res<()> {
        let (parent, name) = self.parent_of(path)?;
        if name == "." || name == ".." {
            return Err(EEXIST);
        }
        if let Kind::Dir { children, .. } = &self.nodes[&parent].kind {
            if children.contains_key(&name) {
                return Err(EEXIST);
            }
        }
        let id = self.alloc_id();
        let t = (self.now)();
        self.nodes.insert(id, Node { id, parent, mode: S_IFDIR | (mode & 0o7777), atime: t, mtime: t, ctime: t, kind: Kind::Dir { names: vec![], children: HashMap::new() }, rdev: 0 });
        self.link(parent, &name, id);
        Ok(())
    }

    pub fn mkdir_tree(&mut self, path: &str) -> Res<()> {
        let abs = self.absolute(path);
        let mut cur = String::new();
        for p in abs.split('/').filter(|p| !p.is_empty()) {
            cur.push('/');
            cur.push_str(p);
            match self.mkdir(&cur, 0o777) {
                Ok(()) | Err(EEXIST) => {}
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    pub fn stat(&self, id: u64) -> Stat {
        let n = &self.nodes[&id];
        let size = match &n.kind {
            Kind::Dir { .. } => 4096,
            Kind::File(b) => b.len() as u64,
            _ => 0,
        };
        Stat {
            dev: if matches!(n.kind, Kind::Chr(_)) { n.id as u32 } else { 1 },
            ino: n.id,
            mode: n.mode,
            nlink: 1,
            rdev: n.rdev,
            size,
            blocks: size.div_ceil(4096) as u32,
            atime: n.atime,
            mtime: n.mtime,
            ctime: n.ctime,
        }
    }

    pub fn open(&mut self, path: &str, flags: i32, mode: u32) -> Res<i32> {
        let abs = self.absolute(path);
        let mode = if flags & O_CREAT != 0 { (mode & 0o7777) | S_IFREG } else { 0 };
        let found = self.lookup(&abs, true);
        let mut created = false;
        let id = match found {
            Ok(id) => {
                if flags & O_CREAT != 0 && flags & O_EXCL != 0 {
                    return Err(EEXIST);
                }
                id
            }
            Err(e) => {
                if flags & O_CREAT == 0 {
                    return Err(e);
                }
                let (parent, name) = self.parent_of(&abs)?;
                let id = self.alloc_id();
                let t = (self.now)();
                self.nodes.insert(id, Node { id, parent, mode, atime: t, mtime: t, ctime: t, kind: Kind::File(Vec::new()), rdev: 0 });
                self.link(parent, &name, id);
                created = true;
                id
            }
        };
        let is_dir = self.is_dir(id);
        if flags & O_DIRECTORY != 0 && !is_dir {
            return Err(ENOTDIR);
        }
        if is_dir && (flags & O_ACCMODE != 0 || flags & O_TRUNC != 0) {
            return Err(EISDIR);
        }
        if flags & O_TRUNC != 0 && !created {
            self.truncate(id, 0)?;
        }
        let flags = flags & !(O_EXCL | O_TRUNC | 131072); // FS.open drops these after use
        Ok(self.add_stream(Stream { node: id, path: abs, flags, pos: 0, dirents: None }, None)?)
    }

    fn add_stream(&mut self, s: Stream, at: Option<usize>) -> Res<i32> {
        let fd = match at {
            Some(fd) => fd,
            None => (0..=MAX_OPEN_FDS).find(|fd| self.streams.get(*fd).map_or(true, |s| s.is_none())).ok_or(EMFILE)?,
        };
        if fd > MAX_OPEN_FDS {
            return Err(EMFILE);
        }
        if self.streams.len() <= fd {
            self.streams.resize(fd + 1, None);
        }
        self.streams[fd] = Some(s);
        Ok(fd as i32)
    }

    pub fn stream(&self, fd: i32) -> Res<&Stream> {
        if fd < 0 {
            return Err(EBADF);
        }
        self.streams.get(fd as usize).and_then(|s| s.as_ref()).ok_or(EBADF)
    }

    pub fn stream_mut(&mut self, fd: i32) -> Res<&mut Stream> {
        if fd < 0 {
            return Err(EBADF);
        }
        self.streams.get_mut(fd as usize).and_then(|s| s.as_mut()).ok_or(EBADF)
    }

    pub fn dup(&mut self, fd: i32, at_least: i32) -> Res<i32> {
        let s = self.stream(fd)?.clone();
        let start = at_least.max(0) as usize;
        let free = (start..=MAX_OPEN_FDS).find(|fd| self.streams.get(*fd).map_or(true, |s| s.is_none())).ok_or(EMFILE)?;
        self.add_stream(s, Some(free))
    }

    pub fn close(&mut self, fd: i32) -> Res<()> {
        self.stream(fd)?;
        let s = self.streams[fd as usize].take().unwrap();
        if let Kind::Pipe(p) = self.nodes[&s.node].kind {
            // a pipe goes when neither end is open any more
            if !self.streams.iter().flatten().any(|o| o.node == s.node) {
                self.pipes.remove(&p);
                self.nodes.remove(&s.node);
            }
        }
        Ok(())
    }

    pub fn is_tty(&self, fd: i32) -> Res<bool> {
        let s = self.stream(fd)?;
        Ok(matches!(self.nodes[&s.node].kind, Kind::Chr(Dev::Tty(_))))
    }

    pub fn read(&mut self, fd: i32, out: &mut [u8], at: Option<u64>) -> Res<usize> {
        let s = self.stream(fd)?.clone();
        if s.flags & O_ACCMODE == O_WRONLY {
            return Err(EBADF);
        }
        let pos = at.unwrap_or(s.pos);
        let n = match &mut self.nodes.get_mut(&s.node).unwrap().kind {
            Kind::Dir { .. } => return Err(EISDIR),
            Kind::File(b) => {
                if pos as usize >= b.len() {
                    0
                } else {
                    let n = out.len().min(b.len() - pos as usize);
                    out[..n].copy_from_slice(&b[pos as usize..pos as usize + n]);
                    n
                }
            }
            Kind::Chr(Dev::Null) | Kind::Chr(Dev::Tty(_)) => 0,
            Kind::Chr(Dev::Random) => {
                (self.random)(out);
                out.len()
            }
            Kind::Pipe(p) => {
                let p = *p;
                let buf = self.pipes.get_mut(&p).unwrap();
                if buf.is_empty() {
                    return Err(EAGAIN);
                }
                let n = out.len().min(buf.len());
                out[..n].copy_from_slice(&buf[..n]);
                buf.drain(..n);
                n
            }
        };
        if at.is_none() {
            if let Ok(st) = self.stream_mut(fd) {
                st.pos = pos + n as u64;
            }
        }
        Ok(n)
    }

    pub fn write(&mut self, fd: i32, data: &[u8], at: Option<u64>, console: &mut dyn Console) -> Res<usize> {
        let s = self.stream(fd)?.clone();
        if s.flags & O_ACCMODE == 0 {
            return Err(EBADF);
        }
        let t = (self.now)();
        let mut pos = at.unwrap_or(s.pos);
        let node = self.nodes.get_mut(&s.node).unwrap();
        match &mut node.kind {
            Kind::Dir { .. } => return Err(EISDIR),
            Kind::File(b) => {
                if s.flags & O_APPEND != 0 && at.is_none() {
                    pos = b.len() as u64;
                }
                if data.is_empty() {
                    return Ok(0);
                }
                let end = pos as usize + data.len();
                if end > MAX_FILE_BYTES || self.total_bytes + end.saturating_sub(b.len()) > 4 * MAX_FILE_BYTES {
                    return Err(28 + 23); // ENOSPC (51)
                }
                if b.len() < end {
                    self.total_bytes += end - b.len();
                    b.resize(end, 0);
                }
                b[pos as usize..end].copy_from_slice(data);
                node.mtime = t;
                node.ctime = t;
            }
            Kind::Chr(Dev::Tty(n)) => console.write(*n == 1 || fd == 2, data),
            Kind::Chr(_) => {}
            Kind::Pipe(p) => {
                let p = *p;
                self.pipes.get_mut(&p).unwrap().extend_from_slice(data);
            }
        }
        if at.is_none() {
            if let Ok(st) = self.stream_mut(fd) {
                st.pos = pos + data.len() as u64;
            }
        }
        Ok(data.len())
    }

    pub fn seek(&mut self, fd: i32, offset: i64, whence: i32) -> Res<u64> {
        let s = self.stream(fd)?.clone();
        let base = match whence {
            0 => 0i64,
            1 => s.pos as i64,
            2 => match &self.nodes[&s.node].kind {
                Kind::File(b) => b.len() as i64,
                Kind::Dir { .. } => 4096,
                _ => 0,
            },
            _ => return Err(EINVAL),
        };
        if matches!(self.nodes[&s.node].kind, Kind::Pipe(_)) {
            return Err(ESPIPE);
        }
        if matches!(self.nodes[&s.node].kind, Kind::Chr(_)) {
            return Ok(0);
        }
        let p = base + offset;
        if p < 0 {
            return Err(EINVAL);
        }
        let st = self.stream_mut(fd)?;
        st.pos = p as u64;
        if whence == 0 && offset == 0 {
            st.dirents = None;
        }
        Ok(p as u64)
    }

    pub fn truncate(&mut self, id: u64, len: u64) -> Res<()> {
        let t = (self.now)();
        let n = self.nodes.get_mut(&id).ok_or(ENOENT)?;
        match &mut n.kind {
            Kind::File(b) => {
                if len as usize > MAX_FILE_BYTES {
                    return Err(EINVAL);
                }
                if (len as usize) > b.len() {
                    self.total_bytes += len as usize - b.len();
                } else {
                    self.total_bytes = self.total_bytes.saturating_sub(b.len() - len as usize);
                }
                b.resize(len as usize, 0);
                n.mtime = t;
                n.ctime = t;
                Ok(())
            }
            Kind::Dir { .. } => Err(EISDIR),
            _ => Err(EINVAL),
        }
    }

    pub fn unlink(&mut self, path: &str) -> Res<()> {
        let (parent, name) = self.parent_of(path)?;
        let id = self.lookup(path, false)?;
        if self.is_dir(id) {
            return Err(EISDIR);
        }
        self.unlink_name(parent, &name);
        // an open stream keeps reading the file as it was; MEMFS drops the node only from the tree
        if !self.streams.iter().flatten().any(|s| s.node == id) {
            self.drop_tree(id);
        }
        Ok(())
    }

    pub fn rmdir(&mut self, path: &str) -> Res<()> {
        let (parent, name) = self.parent_of(path)?;
        let id = self.lookup(path, false)?;
        match &self.nodes[&id].kind {
            Kind::Dir { children, .. } => {
                if !children.is_empty() {
                    return Err(ENOTEMPTY);
                }
            }
            _ => return Err(ENOTDIR),
        }
        if id == ROOT || self.absolute(&self.cwd) == self.absolute(path) {
            return Err(EBUSY);
        }
        self.unlink_name(parent, &name);
        self.nodes.remove(&id);
        Ok(())
    }

    pub fn rename(&mut self, from: &str, to: &str) -> Res<()> {
        let from_abs = self.absolute(from);
        let to_abs = self.absolute(to);
        if from_abs == to_abs {
            return Ok(());
        }
        let (op, oname) = self.parent_of(&from_abs)?;
        let (np, nname) = self.parent_of(&to_abs)?;
        let id = self.lookup(&from_abs, false)?;
        // no moving a folder into itself
        if self.is_dir(id) && to_abs.starts_with(&(from_abs.clone() + "/")) {
            return Err(EINVAL);
        }
        if let Ok(existing) = self.lookup(&to_abs, false) {
            let (sd, ed) = (self.is_dir(id), self.is_dir(existing));
            if sd != ed {
                return Err(if ed { EISDIR } else { ENOTDIR });
            }
            if ed {
                if let Kind::Dir { children, .. } = &self.nodes[&existing].kind {
                    if !children.is_empty() {
                        return Err(ENOTEMPTY);
                    }
                }
            }
            self.unlink_name(np, &nname);
            self.drop_tree(existing);
        }
        self.unlink_name(op, &oname);
        self.link(np, &nname, id);
        let t = (self.now)();
        let n = self.nodes.get_mut(&id).unwrap();
        n.parent = np;
        n.ctime = t;
        // open streams keep their old path, as in FS.rename
        Ok(())
    }

    pub fn chmod(&mut self, id: u64, mode: u32) {
        let t = (self.now)();
        let n = self.nodes.get_mut(&id).unwrap();
        n.mode = (mode & 0o7777) | (n.mode & !0o7777);
        n.ctime = t;
    }

    pub fn chdir(&mut self, path: &str) -> Res<()> {
        let id = self.lookup(path, true)?;
        if !self.is_dir(id) {
            return Err(ENOTDIR);
        }
        self.cwd = self.absolute(path);
        Ok(())
    }

    pub fn pipe(&mut self) -> Res<(i32, i32)> {
        let id = self.alloc_id();
        let t = (self.now)();
        self.pipes.insert(id, Vec::new());
        self.nodes.insert(id, Node { id, parent: id, mode: S_IFIFO | 0o600, atime: t, mtime: t, ctime: t, kind: Kind::Pipe(id), rdev: 0 });
        let r = self.add_stream(Stream { node: id, path: format!("pipe[{id}]"), flags: 0, pos: 0, dirents: None }, None)?;
        let w = self.add_stream(Stream { node: id, path: format!("pipe[{id}]"), flags: 1, pos: 0, dirents: None }, None)?;
        Ok((r, w))
    }

    /// What poll() says a stream is ready for: MEMFS files and devices are always ready; a pipe can be read when
    /// something is in it.
    pub fn poll(&self, fd: i32) -> i32 {
        match self.stream(fd) {
            Err(_) => 32, // POLLNVAL
            Ok(s) => match &self.nodes[&s.node].kind {
                Kind::Pipe(p) => {
                    if self.pipes[p].is_empty() { 4 } else { 5 }
                }
                _ => 5,
            },
        }
    }

    pub fn file_bytes(&self, id: u64) -> Res<&[u8]> {
        match &self.nodes[&id].kind {
            Kind::File(b) => Ok(b),
            Kind::Dir { .. } => Err(EISDIR),
            _ => Err(ENODEV),
        }
    }

    pub fn write_at(&mut self, id: u64, pos: usize, data: &[u8]) -> Res<()> {
        let t = (self.now)();
        let n = self.nodes.get_mut(&id).ok_or(ENOENT)?;
        if let Kind::File(b) = &mut n.kind {
            let end = pos + data.len();
            if end > MAX_FILE_BYTES {
                return Err(EINVAL);
            }
            if b.len() < end {
                self.total_bytes += end - b.len();
                b.resize(end, 0);
            }
            b[pos..end].copy_from_slice(data);
            n.mtime = t;
            n.ctime = t;
            Ok(())
        } else {
            Err(ENODEV)
        }
    }

    // ------------------------------------------------------------------ what the host uses

    pub fn write_file(&mut self, path: &str, data: &[u8]) -> Res<()> {
        let abs = self.absolute(path);
        if let Some((dir, _)) = abs.rsplit_once('/') {
            if !dir.is_empty() {
                self.mkdir_tree(dir)?;
            }
        }
        let fd = self.open(&abs, O_WRONLY | O_CREAT | O_TRUNC, 0o666)?;
        let s = self.stream(fd)?.clone();
        let r = self.write_at(s.node, 0, data);
        self.close(fd)?;
        r
    }

    pub fn read_file(&self, path: &str) -> Res<Vec<u8>> {
        let id = self.lookup(path, true)?;
        Ok(self.file_bytes(id)?.to_vec())
    }

    /// Removes a file or a folder with everything in it.  Only the engine's own tree: this never touches the disk.
    pub fn remove_tree(&mut self, path: &str) -> Res<()> {
        let abs = self.absolute(path);
        let id = self.lookup(&abs, false)?;
        if id == ROOT {
            return Err(EBUSY);
        }
        let (parent, name) = self.parent_of(&abs)?;
        self.unlink_name(parent, &name);
        self.drop_tree(id);
        Ok(())
    }

    /// Every file under a folder: (path relative to it, node), in listing order.
    pub fn walk(&self, path: &str) -> Res<Vec<(String, u64)>> {
        let mut out = Vec::new();
        let id = self.lookup(path, true)?;
        self.walk_into(id, "", &mut out);
        Ok(out)
    }

    fn walk_into(&self, id: u64, rel: &str, out: &mut Vec<(String, u64)>) {
        if let Ok(names) = self.readdir(id) {
            for n in names.into_iter().filter(|n| n != "." && n != "..") {
                let child = match &self.nodes[&id].kind {
                    Kind::Dir { children, .. } => children[&n],
                    _ => continue,
                };
                let r = if rel.is_empty() { n.clone() } else { format!("{rel}/{n}") };
                if self.is_dir(child) {
                    out.push((r.clone() + "/", child));
                    self.walk_into(child, &r, out);
                } else if matches!(self.nodes[&child].kind, Kind::File(_)) {
                    out.push((r, child));
                }
            }
        }
    }

    pub fn kind_of(&self, id: u64) -> u32 {
        self.nodes[&id].mode & S_IFMT
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Quiet;
    impl Console for Quiet {
        fn write(&mut self, _: bool, _: &[u8]) {}
    }
    fn fs() -> Vfs {
        Vfs::new(|| 0.0, |b| b.fill(4))
    }

    #[test]
    fn files_and_folders() {
        let mut v = fs();
        v.mkdir_tree("/work/a/b").unwrap();
        v.write_file("/work/a/b/x.txt", b"hello").unwrap();
        assert_eq!(v.read_file("/work/a/b/x.txt").unwrap(), b"hello");
        let fd = v.open("/work/a/b/x.txt", O_WRONLY | O_APPEND, 0).unwrap();
        v.write(fd, b" world", None, &mut Quiet).unwrap();
        v.close(fd).unwrap();
        assert_eq!(v.read_file("/work/a/b/x.txt").unwrap(), b"hello world");
        assert_eq!(v.rmdir("/work/a/b"), Err(ENOTEMPTY));
        v.rename("/work/a/b/x.txt", "/work/y.txt").unwrap();
        assert_eq!(v.readdir(v.lookup("/work", true).unwrap()).unwrap(), vec![".", "..", "a", "y.txt"]);
        v.remove_tree("/work").unwrap();
        assert_eq!(v.lookup("/work/y.txt", true), Err(ENOENT));
        assert_eq!(v.remove_tree("/"), Err(EBUSY));
        assert_eq!(v.total_bytes, 0);
    }

    #[test]
    fn names_list_like_a_javascript_object() {
        let mut v = fs();
        for n in ["b", "10", "a", "2", "01"] {
            v.write_file(&format!("/d/{n}"), b"").unwrap();
        }
        assert_eq!(v.readdir(v.lookup("/d", true).unwrap()).unwrap(), vec![".", "..", "2", "10", "b", "a", "01"]);
    }

    #[test]
    fn paths_stay_inside() {
        let v = fs();
        assert_eq!(v.absolute("../../../etc/passwd"), "/etc/passwd");
        assert_eq!(v.lookup("/../../tmp", true).unwrap(), v.lookup("/tmp", true).unwrap());
    }
}
