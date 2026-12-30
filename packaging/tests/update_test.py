#!/usr/bin/env python3
"""Does a Junction package update itself?  Installs the package in a folder of its own, starts it as if it were an old
version, and lets it find, download, check, install and reopen a release the way it does on a person's computer.

A release whose updater is broken cannot be repaired from afar: everybody who has it stays on it.  So this runs before
every release (launch-tests.yml), on all three systems, on the very file that is about to be published.

The release it updates to is the same package, offered by a small server on this computer (offer_server.py) and signed
with a key made for this run.  Only the copy of junction-engine-host in the installed Junction is replaced, by one built
from the same source that trusts that key as well (`build-host`).  The production case replaces nothing: the package's
own host, the live server, the newest published release.

Junction's own test hook (JX_UPDATE_TEST) answers the update bar and writes what happened to a log, which is what is
checked here, together with what is on the disk afterwards.

  update-test.sh build-host --src <repository> --out <folder>
  update-test.sh run --package <Junction-X-...> --host <folder> --shots <folder> [--only restart,later]

Standard library only, Python 3.9 (what macOS has without Homebrew).
"""

import argparse
import glob
import hashlib
import json
import os
import platform
import plistlib
import re
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import zlib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from offer_server import OfferServer  # noqa: E402

LIVE = "https://junctioneda.com"
PRETEND = "2.0.0"  # what the installed Junction says it is, so that any release is newer
WAITS_FOR_CLOSE = (2, 4, 5)  # the first Windows installer that waits until Junction has closed
LAST_LINES = ("action ", "current ", "FAIL")  # one of these ends what one start of Junction writes to its test log
WINDOWS = os.name == "nt"


class Fail(Exception):
    """The update did not do what it should."""


class NoAnswer(Fail):
    """Junction never looked for an update, so no other case can work either."""


class Skip(Exception):
    """This case cannot be judged now, through no fault of the package."""


def say(text):
    print(text, flush=True)


def annotate(kind, text):
    """A line GitHub shows on the run's page; a plain one anywhere else."""
    if os.environ.get("GITHUB_ACTIONS"):
        say("::%s title=Update test::%s" % (kind, text.replace("%", "%25").replace("\r", "").replace("\n", "%0A")))
    else:
        say("%s: %s" % (kind.upper(), text))


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def read(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return ""


def read_json(path):
    try:
        return json.loads(read(path) or "null")
    except ValueError:
        return None


def remove(path):
    """Deletes a folder or file of this test, trying again while Windows still has something of it open."""
    for _ in range(20):
        if os.path.islink(path) or os.path.isfile(path):
            try:
                os.remove(path)
            except OSError:
                pass
        else:
            shutil.rmtree(path, ignore_errors=True)
        if not os.path.lexists(path):
            return
        time.sleep(1)
    raise Fail("%s cannot be deleted" % path)


def command(args, limit=900, **more):
    r = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=limit, **more)
    text = r.stdout.decode("utf-8", "replace")
    if r.returncode != 0:
        shown = args if isinstance(args, str) else " ".join(args)
        raise Fail("%s stopped with %d: %s" % (shown, r.returncode, text.strip()[-600:]))
    return text


def patiently(what, error):
    """Does it again when it fails: macOS finds a disk image "busy" now and then."""
    for left in 3, 2, 1, 0:
        try:
            return what()
        except error:
            if not left:
                raise
            time.sleep(5)


def version_parts(text):
    m = re.match(r"v?(\d+(?:\.\d+)*)", text or "")
    return tuple(int(x) for x in m.group(1).split(".")) if m else ()


# ----------------------------------------------------------------------------------------------- the three systems


class System:
    """One installed Junction in `place`, a folder that holds nothing else."""

    name = ""
    arch = ""

    def __init__(self, package, place):
        self.package = os.path.abspath(package)
        self.place = os.path.abspath(place)
        m = re.match(r"Junction-(.+)-(linux-x64\.tar\.gz|macos\.dmg|windows-x64\.exe)$", os.path.basename(package))
        if not m:
            raise SystemExit("%s is not named like a Junction package" % package)
        self.version = m.group(1)
        self.package_files = self.old_files = None  # what files() said of the package as it is, and of the "old" version

    # paths in the installed copy: the program the person starts, its engine host, a file no package has, kicad-cli
    launcher = host = marker = cli = ""
    # how a program or library begins, on the systems that do not mind one byte more at its end
    program = None

    def unpack(self):
        raise NotImplementedError

    def install(self):
        self.unpack()
        self.package_files = self.files()

    def arm(self, test_host):
        """Marks this install as the old one, and gives it the engine host that trusts this run's key (None keeps the
        package's own)."""
        with open(self.marker, "w", encoding="utf-8") as f:
            f.write("This file was here before the update.\n")
        if test_host:
            remove(self.host)
            shutil.copy2(test_host, self.host)
        # The new version is the same package.  So that a program which the update leaves out shows (an installer skips
        # what is open, unless it is told not to), those of the old version are one byte longer.
        for path in list(self.installed()) if self.program else []:
            if path != self.host and not os.path.islink(path) and os.access(path, os.W_OK):
                with open(path, "r+b") as f:
                    if f.read(len(self.program)) == self.program:
                        f.seek(0, os.SEEK_END)
                        f.write(b"\0")
        self.seal()
        self.old_files = self.files()

    def installed(self):
        """The path of every installed file."""
        litter = self.litter()
        for folder, below, names in os.walk(self.place):
            # what Python writes as it runs belongs to no version
            below[:] = [d for d in below if d != "__pycache__" and os.path.join(folder, d) not in litter]
            for name in names:
                yield os.path.join(folder, name)

    def files(self):
        """Every installed file with its size, its kind and whether its owner may run it, and the engine host with its
        SHA-256, because this test exchanges it."""
        found = {}
        for path in self.installed():
            s = os.lstat(path)
            found[os.path.relpath(path, self.place)] = (s.st_size, s.st_mode & 0o170100)
        found[os.path.relpath(self.host, self.place)] = sha256(self.host)
        return found

    def seal(self):
        pass

    def start(self, env, extra, out):
        raise NotImplementedError

    def start_other(self, env, extra, out):
        raise NotImplementedError

    def all_programs(self):
        """(pid, path) of every running program."""
        raise NotImplementedError

    def programs(self, *folders):
        inside = [os.path.normcase(os.path.realpath(f)) + os.sep for f in (folders or (self.place,))]
        found = []
        for pid, path in self.all_programs():
            p = os.path.normcase(path)
            if any(p.startswith(f) for f in inside):
                found.append((pid, path))
        return found

    def litter(self):
        """What an update must not leave beside the installed files."""
        return []

    def stop(self, pid):
        for sig in (signal.SIGTERM, getattr(signal, "SIGKILL", signal.SIGTERM)):  # both end a program at once on Windows
            try:
                os.kill(pid, sig)
            except OSError:
                return
            for _ in range(25):
                time.sleep(0.2)
                if not any(p == pid for p, _ in self.all_programs()):
                    return

    def screenshot(self, path):
        raise NotImplementedError


class Linux(System):
    name, arch, program = "linux", "x86_64", b"\x7fELF"

    def __init__(self, package, place):
        super().__init__(package, place)
        b = os.path.join(self.place, "usr", "bin")
        self.launcher = os.path.join(b, "junction")
        self.host = os.path.join(b, "junction-engine-host")
        self.cli = [self.launcher, "kicad-cli", "version"]
        self.marker = os.path.join(self.place, "usr", "share", "junction", "before-update.txt")

    def unpack(self):
        remove(self.place)
        os.makedirs(self.place)
        command(["tar", "-xzf", self.package, "-C", self.place])

    def start(self, env, extra, out):
        return subprocess.Popen([self.launcher], env=dict(env, **extra), stdout=out, stderr=out,
                                stdin=subprocess.DEVNULL, start_new_session=True)

    def start_other(self, env, extra, out):
        return subprocess.Popen([self.launcher, "pcbnew"], env=dict(env, **extra), stdout=out, stderr=out,
                                stdin=subprocess.DEVNULL, start_new_session=True)

    def all_programs(self):
        found = []
        for pid in os.listdir("/proc"):
            if pid.isdigit():
                try:
                    found.append((int(pid), os.readlink("/proc/%s/exe" % pid)))
                except OSError:
                    pass
        return found

    def litter(self):
        return [os.path.join(self.place, n) for n in os.listdir(self.place) if n != "usr"]

    def screenshot(self, path):
        subprocess.run(["import", "-window", "root", path], timeout=20, stderr=subprocess.DEVNULL)


class Mac(System):
    name, arch = "macos", "arm64"  # (its signature covers a program whole; an update exchanges the app in one step)

    def __init__(self, package, place):
        super().__init__(package, place)
        self.app = os.path.join(self.place, "Junction.app")
        b = os.path.join(self.app, "Contents", "MacOS")
        self.launcher = os.path.join(b, "Junction")
        self.host = os.path.join(b, "junction-engine-host")
        self.cli = [os.path.join(b, "kicad-cli"), "version"]
        self.marker = os.path.join(self.app, "Contents", "Resources", "before-update.txt")

    def unpack(self):
        remove(self.place)
        os.makedirs(self.place)
        mount = tempfile.mkdtemp(prefix="junction-update-test.")
        patiently(lambda: command(["hdiutil", "attach", self.package, "-mountpoint", mount, "-nobrowse", "-readonly"]), Fail)
        try:
            command(["ditto", os.path.join(mount, "Junction.app"), self.app])
        finally:
            for _ in range(5):
                if subprocess.run(["hdiutil", "detach", mount, "-force"], stdout=subprocess.DEVNULL).returncode == 0:
                    break
                time.sleep(2)
            shutil.rmtree(mount, ignore_errors=True)

    def seal(self):
        # The marker and the other host break the bundle's signature; macOS does not start it without a valid one.
        command(["codesign", "--force", "--sign", "-", self.host])
        command(["codesign", "--force", "--sign", "-", self.app])

    def open(self, env, extra, out, wait):
        # Through LaunchServices, as from the Finder: started from here, macOS would count this shell as the program
        # that changes the app and not Junction itself.
        args = ["open", "-n"] + (["-W"] if wait else []) + ["--stdout", out.name, "--stderr", out.name + "2"]
        for k, v in extra.items():
            args += ["--env", "%s=%s" % (k, v)]
        return subprocess.Popen(args + [self.app], env=dict(env, **extra), stdin=subprocess.DEVNULL)

    def start(self, env, extra, out):
        return self.open(env, extra, out, wait=True)

    def start_other(self, env, extra, out):
        # the Mac app has no separate board editor: a second Junction is the other program
        return self.open(env, extra, out, wait=False)

    def all_programs(self):
        found = []
        listed = subprocess.run(["ps", "-axww", "-o", "pid=,comm="], stdout=subprocess.PIPE).stdout
        for line in listed.decode("utf-8", "replace").splitlines():
            pid, _, path = line.strip().partition(" ")
            # (macOS itself starts the app's previews for the Finder, .appex, and keeps them for a while)
            if pid.isdigit() and path.strip().startswith("/") and ".appex/" not in path:
                found.append((int(pid), os.path.realpath(path.strip())))
        return found

    def litter(self):
        return [os.path.join(self.place, n) for n in os.listdir(self.place) if n not in ("Junction.app", ".DS_Store")]

    def installed_version(self):
        with open(os.path.join(self.app, "Contents", "Info.plist"), "rb") as f:
            return plistlib.load(f).get("CFBundleShortVersionString", "")

    def screenshot(self, path):
        subprocess.run(["screencapture", "-x", path], timeout=20, stderr=subprocess.DEVNULL)


class Windows(System):
    name, arch, program = "windows", "x86_64", b"MZ"

    def __init__(self, package, place):
        super().__init__(package, place)
        b = os.path.join(self.place, "bin")
        self.launcher = os.path.join(b, "junction.exe")
        self.host = os.path.join(b, "junction-engine-host.exe")
        self.cli = [os.path.join(b, "kicad-cli.exe"), "version"]
        self.marker = os.path.join(self.place, "share", "before-update.txt")

    def unpack(self):
        remove(self.place)
        # /D= is last and takes no quotes, whatever is in the path: that is how NSIS reads it
        command('"%s" /S /D=%s' % (self.package, self.place))
        if not os.path.exists(self.launcher):
            raise Fail("the installer did not put junction.exe in %s" % self.place)

    def start(self, env, extra, out):
        return subprocess.Popen([self.launcher], env=dict(env, **extra), stdout=out, stderr=out, stdin=subprocess.DEVNULL)

    def start_other(self, env, extra, out):
        exe = os.path.join(self.place, "bin", "pcbnew.exe")
        return subprocess.Popen([exe], env=dict(env, **extra), stdout=out, stderr=out, stdin=subprocess.DEVNULL)

    def all_programs(self):
        import ctypes
        from ctypes import wintypes
        k = ctypes.WinDLL("kernel32")
        k.OpenProcess.restype = wintypes.HANDLE
        k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        k.CloseHandle.argtypes = [wintypes.HANDLE]
        k.GetExitCodeProcess.argtypes = [wintypes.HANDLE, wintypes.LPDWORD]
        k.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, wintypes.LPDWORD]
        ids, used = (wintypes.DWORD * 16384)(), wintypes.DWORD()
        k.K32EnumProcesses(ids, ctypes.sizeof(ids), ctypes.byref(used))
        found = []
        for pid in ids[:used.value // ctypes.sizeof(wintypes.DWORD)]:
            handle = k.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
            if not handle:
                continue
            path, length, code = ctypes.create_unicode_buffer(32768), wintypes.DWORD(32768), wintypes.DWORD()
            if (k.GetExitCodeProcess(handle, ctypes.byref(code)) and code.value == 259  # STILL_ACTIVE
                    and k.QueryFullProcessImageNameW(handle, 0, path, ctypes.byref(length))):
                found.append((pid, path.value))
            k.CloseHandle(handle)
        return found

    def litter(self):
        return [os.path.join(self.place, n) for n in os.listdir(self.place) if n.startswith(".update")]

    def screenshot(self, path):
        # by hand: PowerShell, which needs a few lines for this, takes seconds to start
        import ctypes
        user, gdi, handle = ctypes.WinDLL("user32"), ctypes.WinDLL("gdi32"), ctypes.c_void_p
        for function in user.GetDC, gdi.CreateCompatibleDC, gdi.CreateDIBSection, gdi.SelectObject:
            function.restype = handle
        width, height = user.GetSystemMetrics(0), user.GetSystemMetrics(1)
        line = (width * 3 + 3) // 4 * 4
        about = struct.pack("<IiiHHIIiiII", 40, width, -height, 1, 24, 0, 0, 0, 0, 0, 0)  # the first row on top, B G R
        bits = handle()
        screen = handle(user.GetDC(None))
        copy = handle(gdi.CreateCompatibleDC(screen))
        bitmap = handle(gdi.CreateDIBSection(screen, about, 0, ctypes.byref(bits), None, 0))
        before = handle(gdi.SelectObject(copy, bitmap))
        done = gdi.BitBlt(copy, 0, 0, width, height, screen, 0, 0, 0x00CC0020)  # SRCCOPY
        gdi.GdiFlush()
        pixels = ctypes.string_at(bits, line * height) if done and bits else b""
        gdi.SelectObject(copy, before)
        gdi.DeleteObject(bitmap)
        gdi.DeleteDC(copy)
        user.ReleaseDC(None, screen)
        if not pixels:
            raise OSError("no picture of the screen")
        rows = bytearray()
        for at in range(0, len(pixels), line):
            row = bytearray(pixels[at:at + width * 3])
            row[0::3], row[2::3] = row[2::3], row[0::3]
            rows += b"\0" + row

        def part(kind, data):
            return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

        with open(path, "wb") as f:
            f.write(b"\x89PNG\r\n\x1a\n" + part(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
                    + part(b"IDAT", zlib.compress(bytes(rows))) + part(b"IEND", b""))


# --------------------------------------------------------------------------------------------------- one case


class Case:
    """The settings, cache, logs and pictures of one case, and the checks the cases share."""

    def __init__(self, test, name):
        self.test, self.system, self.server = test, test.system, test.server
        self.name = name
        self.dir = os.path.join(test.work, name)
        remove(self.dir)
        for d in ("config", "cache", "documents", "home"):
            os.makedirs(os.path.join(self.dir, d))
        self.cache = os.path.join(self.dir, "cache")
        self.log = os.path.join(self.dir, "update-test.log")
        self.shots = os.path.join(test.shots, name)
        remove(self.shots)
        os.makedirs(self.shots)
        self.said = self.last = self.pictures = 0
        self.camera = threading.Lock()  # one picture at a time
        self.outs = []

    # ---- starting Junction

    def environment(self, folder=None, live=False):
        folder = folder or self.dir
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("JX_", "KICAD", "JUNCTION_"))}
        extra = {
            "KICAD_CONFIG_HOME": os.path.join(folder, "config"),
            "KICAD_CACHE_HOME": os.path.join(folder, "cache"),
            "KICAD_DOCUMENTS_HOME": os.path.join(folder, "documents"),
            "JUNCTION_NO_LIBRARY_OFFER": "1",
            # a crash is caught here, and no engine is fetched in the middle of the test
            "JX_CRASH_SERVER": self.server.url,
            "JX_ENGINE_SERVER": self.server.url,
        }
        if not live:
            extra["JX_UPDATE_SERVER"] = self.server.url
        extra.update((k, v) for k, v in env.items() if k.startswith("STAND_IN_"))  # self_test.py's
        if self.system.name == "linux":  # a first launch in an empty home folder, as in the launch tests
            env = {k: v for k, v in env.items() if k not in ("XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME")}
            extra["HOME"] = os.path.join(folder, "home")
        return env, extra

    def out(self, name):
        path = os.path.join(self.dir, "%d-%s.out" % (len(self.outs) + 1, name))
        f = open(path, "wb")
        self.outs.append(f)
        return f

    def lines(self):
        return [line for line in read(self.log).splitlines() if line.strip()]

    def show(self, lines):
        """Repeats what is new in Junction's log here."""
        for line in lines[self.said:]:
            say("    " + line)
        self.said = max(self.said, len(lines))

    def run(self, action, old=True, live=False):
        """Starts Junction, as an old version unless `old` is False, and waits until that Junction has closed.  Returns
        what it wrote to its test log."""
        before = len(self.lines())
        env, extra = self.environment(live=live)
        extra["JX_UPDATE_TEST"] = self.log
        extra["JX_UPDATE_TEST_ACTION"] = action
        if old:
            extra["JX_UPDATE_AS_VERSION"] = PRETEND
        say("  %s: start Junction%s, then %s" % (self.name, " as %s" % PRETEND if old else "", action))
        proc = self.system.start(env, extra, self.out("junction"))
        stop = threading.Event()
        beside = [threading.Thread(target=self.watch, args=(stop,), daemon=True),
                  threading.Thread(target=self.photograph, args=(stop, before), daemon=True)]
        for thread in beside:
            thread.start()
        try:
            try:
                self.wait("Junction to look for an update", lambda: len(self.lines()) > before or proc.poll() is not None,
                          self.test.limit_first)
            except Fail as e:
                raise NoAnswer("%s; a build from before the update test hook (JX_UPDATE_TEST) cannot be tested" % e)
            if len(self.lines()) == before:
                raise NoAnswer("Junction stopped with %s before it looked for an update" % proc.returncode)
            self.wait("Junction to get the update ready and close", lambda: proc.poll() is not None, self.test.limit_ready)
        finally:
            stop.set()
            for thread in beside:
                thread.join(30)
            self.show(self.lines())
        # On a quick restart the new Junction may have written already.
        lines = self.one_start(before) or self.lines()[before:]
        self.last = before + len(lines)
        return lines

    def one_start(self, first):
        """What the start of Junction wrote whose first line is number `first`; None while that is not all."""
        lines = self.lines()[first:]
        for i, line in enumerate(lines):
            if line.startswith(LAST_LINES):
                failed_after = lines[i + 1:i + 2] if "".join(lines[i + 1:i + 2]).startswith("FAIL") else []
                return lines[:i + 1] + failed_after
        return None

    def watch(self, stop):
        """Repeats Junction's log here as it grows."""
        while not stop.wait(0.3):
            self.show(self.lines())

    def photograph(self, stop, seen):
        """A picture at every line in the log after the first `seen`, and one now and then.  Not in watch(): a slow picture
        must not hold up the log."""
        last = time.monotonic()
        while not stop.wait(0.2):
            words = [line.split(" ")[0].lower() for line in self.lines()[seen:]]
            seen += len(words)
            if "bar" in words:
                # Junction leaves the update bar there for about 3 seconds: time to be painted, and to be seen
                if words[-1] == "bar" and stop.wait(1):
                    return
                self.picture("bar")
            elif words:
                self.picture(words[-1])
            elif time.monotonic() - last > 20:
                self.picture("waiting")
            else:
                continue
            last = time.monotonic()

    def picture(self, what):
        with self.camera:
            if what == "waiting" and self.pictures >= 20:
                return
            self.pictures += 1
            try:
                self.system.screenshot(os.path.join(self.shots, "%02d-%s.png" % (self.pictures, re.sub(r"\W", "", what))))
            except (OSError, subprocess.SubprocessError):
                pass  # a picture is a help, not the test

    # ---- waiting and checking

    def wait(self, what, ready, limit):
        end = time.monotonic() + limit
        while True:
            if ready():
                return
            if time.monotonic() > end:
                self.picture("timeout")
                raise Fail("waited %d s for %s" % (limit, what))
            time.sleep(0.5)

    def expect(self, lines, *patterns):
        """The lines must match the patterns, in this order; others may come between."""
        left = list(patterns)
        for line in lines:
            if line.startswith("FAIL") and not any(p.startswith("FAIL") for p in patterns):
                raise Fail("Junction says: %s" % line)
            if left and re.match(left[0] + r"(?!\S)", line):
                left.pop(0)
        if left:
            raise Fail("no line '%s' in Junction's log, which says: %s" % (left[0], " / ".join(lines) or "nothing"))

    def expect_ready(self, lines, version, action):
        """The update was found, got ready and was offered."""
        v = re.escape(version)
        self.expect(lines, r"check %s \(this is %s\)" % (v, re.escape(PRETEND)), "staged " + v, "action " + action)
        # by itself: of an update that was ready before, the bar speaks before the server has answered
        self.expect(lines, "bar .*" + v)

    def installers(self):
        """The programs that put the update in place: the engine host, and on Windows the installer it runs from the
        update folder."""
        return self.system.programs(self.cache) + [
            p for p in self.system.programs() if os.path.basename(p[1]).lower().startswith("junction-engine-host")]

    def update_dir(self):
        found = glob.glob(os.path.join(self.cache, "**", "desktop-update"), recursive=True)
        return found[0] if found else os.path.join(self.cache, "desktop-update")

    def install_log(self):
        return read(os.path.join(self.update_dir(), "install.log"))

    def wait_installed(self):
        s = self.system
        try:
            self.wait("the update to be put in place", lambda: not os.path.exists(s.marker) and os.path.exists(s.launcher),
                      self.test.limit_install)
            self.wait("the install to finish", lambda: not self.installers(), self.test.limit_install)
        except Fail as e:
            tail = self.install_log().strip().splitlines()[-3:]
            raise Fail("%s; install.log ends with: %s" % (e, " / ".join(tail) or "nothing"))

    def check_files(self, wanted, otherwise):
        found = self.system.files()
        other = sorted(f for f in set(found) | set(wanted) if found.get(f) != wanted.get(f))
        if other:
            raise Fail("%s (%d files, such as %s)" % (otherwise, len(other), ", ".join(other[:3])))
        command(self.system.cli, 120)

    def check_new(self):
        """What is installed is the package, whole, and it runs."""
        if "installed" not in self.install_log():
            raise Fail("install.log does not say that the update was installed")
        end = time.monotonic() + self.test.limit_litter
        while self.leftovers():
            if time.monotonic() > end:
                text = "left behind after the update: %s" % ", ".join(self.leftovers())
                if self.test.strict:
                    raise Fail(text)
                # it costs space until the next update, which clears it away: no reason to stop a release
                annotate("warning", "%s, %s: %s" % (self.system.name, self.name, text))
                break
            time.sleep(1)
        self.check_files(self.system.package_files, "the installed files are not those of the new version")

    def leftovers(self):
        """The old version, or parts of an update, beside the installed files and in the update folder."""
        top = self.update_dir()
        folders = [os.path.join(top, n) for n in os.listdir(top)] if os.path.isdir(top) else []
        return self.system.litter() + [f for f in folders if os.path.isdir(f)]

    def check_unchanged(self):
        """The old version is still there, whole, and it runs."""
        self.check_files(self.system.old_files, "the old version was changed")

    def check_downloads(self, *wanted):
        got = self.server.downloads()
        if got != list(wanted):
            raise Fail("the file was fetched as (first byte, status, bytes) %s, expected %s" % (got, list(wanted)))

    def wait_closed(self, limit=120):
        self.wait("every Junction to close", lambda: not self.system.programs(), limit)

    def reports(self):
        """Junction's crash and error reports (common/crash_log.cpp): on the disk, or sent already."""
        found = glob.glob(os.path.join(self.cache, "**", "crash-reports", "*.txt"), recursive=True)
        return [read(f) for f in found] + list(self.server.crash_reports)

    def check_no_crash(self):
        for text in self.reports():
            shown = " / ".join(re.findall(r"(?m)^(?:kind|where|what|message): .*", text)[:3]) or text.strip()[:200]
            if re.search(r"(?m)^fatal: no", text):
                annotate("warning", "%s, %s: Junction wrote an error report: %s" % (self.system.name, self.name, shown))
            else:
                raise Fail("Junction crashed: %s" % shown)

    # ---- the end of a case

    def finish(self):
        """Stops what is left, only programs of this test's own folders, keeps the logs and makes room."""
        for pid, path in self.system.programs(self.system.place, self.cache):
            say("  %s: stopping %s (%d), which was still running" % (self.name, os.path.basename(path), pid))
            self.system.stop(pid)
        for f in self.outs:
            f.close()
        for name in sorted(os.listdir(self.dir)):  # update-test.log and what the programs printed
            path = os.path.join(self.dir, name)
            if os.path.isfile(path) and os.path.getsize(path):
                shutil.copy2(path, self.shots)
        with open(os.path.join(self.shots, "server.log"), "w", encoding="utf-8") as f:
            f.write(self.server.report())
        top = self.update_dir()
        for folder, below, names in os.walk(top):
            if "new" in below:
                below.remove("new")  # the unpacked release
            for name in names:
                if name.endswith((".log", ".json")):
                    path = os.path.join(folder, name)
                    kept = "desktop-update-" + os.path.relpath(path, top).replace(os.sep, "-")
                    shutil.copy2(path, os.path.join(self.shots, kept))
        for i, text in enumerate(self.reports()):
            with open(os.path.join(self.shots, "report-%d.txt" % (i + 1)), "w", encoding="utf-8") as f:
                f.write(text)
        remove(self.cache)


# --------------------------------------------------------------------------------------------------- the cases


def offer(server, folder, package, system, version, host, key):
    """Has `server` (offer_server.py) offer the package, described and signed as junctioneda.com does it, but with the
    secret key in the file `key`."""
    remove(folder)
    os.makedirs(folder)
    name = os.path.basename(package)
    try:
        os.link(package, os.path.join(folder, name))
    except OSError:
        shutil.copy2(package, os.path.join(folder, name))
    text = command([host, "describe-update", os.path.join(folder, name), "--platform", system, "--version", version,
                    "--url", "%s/file/%s" % (server.url, name)])
    with open(os.path.join(folder, "update.json"), "wb") as f:
        f.write(text.strip().encode("utf-8"))
    command([host, "sign-update", folder, "--key-file", key])
    server.offer(folder)


class UpdateTest:
    CASES = ["restart", "later", "other-program", "cut-off", "tampered", "foreign-key", "production"]

    def __init__(self, a):
        kind = {"Linux": Linux, "Darwin": Mac, "Windows": Windows}[platform.system()]
        self.scratch = None if a.work else tempfile.mkdtemp(prefix="junction-update-test.")
        self.work = os.path.realpath(a.work or self.scratch)  # Windows gives its scratch folder by a short name
        self.shots = os.path.abspath(a.shots)
        place = a.place or {
            "Linux": os.path.join(self.work, "Junction update test"),
            "Darwin": os.path.expanduser("~/Applications/Junction update test"),
            "Windows": os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), "Junction update test"),
        }[platform.system()]
        self.system = kind(a.package, place)
        self.host = os.path.join(os.path.abspath(a.host), "junction-engine-host" + (".exe" if WINDOWS else ""))
        self.production_key = read(os.path.join(os.path.abspath(a.host), "production.pub")).strip()
        self.limit_first = a.limit_first
        self.limit_ready = a.limit_ready
        self.limit_install = a.limit_install
        self.limit_litter = a.limit_litter
        self.strict = a.strict
        self.live = a.live.rstrip("/")
        os.makedirs(self.work, exist_ok=True)
        os.makedirs(self.shots, exist_ok=True)
        self.current = None
        self.server = OfferServer()
        s = self.system
        offer(self.server, os.path.join(self.work, "offer"), s.package, s.name, s.version, self.host,
              os.path.join(os.path.dirname(self.host), "test.key"))
        self.size = os.path.getsize(s.package)

    def case_restart(self, c):
        """Restart Now: the new version goes in place and opens by itself, as itself."""
        s = self.system
        s.arm(self.host)
        lines = c.run("restart")
        c.expect_ready(lines, s.version, "restart")
        me = {"platform": s.name, "arch": s.arch, "from": PRETEND}  # (what else it may say is its business)
        for what in "latest", "update":
            asked = [r["query"] for r in self.server.asked("/api/desktop/" + what)]
            if not asked or {k: asked[0].get(k) for k in me} != me:
                raise Fail("Junction asked for /api/desktop/%s with %s, not with %s" % (what, asked[:1], me))
        c.wait_installed()
        try:
            c.wait("the new version to open by itself", lambda: len(c.lines()) > c.last, self.limit_first)
            c.picture("reopened")  # at once: it closes as soon as it has looked for an update
            c.wait("the new version to look for an update", lambda: c.one_start(c.last), self.limit_first)
        except Fail as e:
            why = "it runs, but did not look for an update" if s.programs() else "nothing opened"
            if s.name == "macos" and s.programs():
                why += ", or macOS opened it without the settings of this test (JX_UPDATE_TEST)"
            raise Fail("%s: %s" % (e, why))
        c.show(c.lines())
        lines = c.one_start(c.last)
        says = re.findall(r"(?m)^check .* \(this is (.*)\)$", "\n".join(lines))
        if says and says[0] != s.version:
            raise Fail("the version that opened by itself says it is %s, not %s" % (says[0], s.version))
        c.expect(lines, "current " + re.escape(s.version))
        c.check_downloads((0, 200, self.size))
        c.wait_closed()
        c.check_new()

    def case_later(self, c):
        """Later: installed after Junction has quit, and nothing opens by itself."""
        s = self.system
        s.arm(self.host)
        c.expect_ready(c.run("later"), s.version, "later")
        c.wait_installed()
        time.sleep(10)
        if s.programs() or len(c.lines()) > c.last:
            raise Fail("Junction opened by itself although the person chose Later")
        result = read_json(os.path.join(c.update_dir(), "result.json")) or {}
        if result.get("outcome") != "installed" or result.get("version") != s.version:
            raise Fail("result.json says %s" % (result or "nothing"))
        c.check_new()
        # the next start is the new version, with nothing left to do
        c.expect(c.run("later", old=False), "current " + re.escape(s.version))
        c.wait_closed()

    def case_other_program(self, c):
        """Another program of this Junction is open: nothing changes until it is closed, and that is no failure.  Nor does
        anything while the server has paused updates."""
        s = self.system
        s.arm(self.host)
        folder = os.path.join(c.dir, "other")
        for d in ("config", "cache", "documents", "home"):
            os.makedirs(os.path.join(folder, d))
        env, extra = c.environment(folder)
        s.start_other(env, extra, c.out("other"))
        c.wait("the other program to start", s.programs, 60)
        time.sleep(8)
        others = s.programs()
        if not others:
            raise Fail("the other program did not stay open")
        say("  other-program: %s is open" % ", ".join(sorted(os.path.basename(path) for _, path in others)))
        c.expect_ready(c.run("later"), s.version, "later")
        time.sleep(20)  # longer than the installer waits for others before it gives up
        c.wait("the installer to give up", lambda: not c.installers(), 180)
        if not {pid for pid, _ in others} & {pid for pid, _ in s.programs(s.place, c.cache)}:
            raise Fail("the other program did not stay open")
        c.check_unchanged()
        result = read_json(os.path.join(c.update_dir(), "result.json")) or {}
        if result.get("outcome", "busy") != "busy":
            raise Fail("result.json says %s, and it should say busy" % result)
        for pid, _ in others:
            s.stop(pid)
        c.wait_closed(30)

        # nothing is in the way any more, but the server has paused updates: what is ready waits
        self.server.mode = "paused"
        c.expect(c.run("later"), r"FAIL Automatic updates are paused at the moment\.")
        time.sleep(5)
        c.wait("an installer to end that should not have started", lambda: not c.installers(), 180)
        c.wait_closed()
        c.check_unchanged()

        # now it goes in, from the download that is already here
        self.server.mode = "ok"
        c.expect_ready(c.run("later"), s.version, "later")
        c.wait_installed()
        c.check_downloads((0, 200, self.size))
        c.check_new()

    def case_cut_off(self, c):
        """The connection drops half-way: the download goes on where it stopped, at once or at the next start."""
        s = self.system
        s.arm(self.host)
        self.server.mode = "cut"
        lines = c.run("later")
        if any(line.startswith("FAIL") for line in lines):
            c.check_unchanged()
            lines = c.run("later")
        c.expect_ready(lines, s.version, "later")
        got = self.server.downloads()
        if len(got) != 2 or got[1][1] != 206 or not 0 < got[1][0] <= got[0][2]:
            raise Fail("the download did not go on where it stopped: (first byte, status, bytes) %s" % got)
        c.wait_installed()
        c.check_new()

    def case_tampered(self, c):
        """The file is not the one that was signed: refused, the old version stays, and a good file is fetched next time."""
        s = self.system
        s.arm(self.host)
        self.server.mode = "tamper"
        c.expect(c.run("restart"), "FAIL")
        time.sleep(3)
        c.wait_closed(60)
        c.check_unchanged()
        self.server.mode = "ok"
        c.expect_ready(c.run("later"), s.version, "later")
        c.wait_installed()
        c.check_new()

    def case_foreign_key(self, c):
        """The package's own engine host trusts junctioneda.com's key, and refuses a release that is signed with another."""
        # One that trusts nobody refuses as well, and nothing else here would tell: the other cases use this run's host.
        if self.production_key:
            with open(self.system.host, "rb") as f:
                program = f.read()
            if not all(key.strip().encode() in program for key in self.production_key.split(",") if key.strip()):
                raise Fail("the package's engine host does not hold the production key (JX_ENGINE_PUBLIC_KEY), so it would "
                           "refuse every update")
        elif os.environ.get("GITHUB_ACTIONS"):
            raise Fail("JX_ENGINE_PUBLIC_KEY was not set when the test's engine host was built, so nobody can tell whether "
                       "the package trusts junctioneda.com")
        else:
            annotate("warning", "whether the package trusts junctioneda.com is not checked: no JX_ENGINE_PUBLIC_KEY")
        self.system.arm(None)
        c.expect(c.run("restart"), "FAIL .* signed .*")
        time.sleep(3)
        c.wait_closed(60)
        c.check_unchanged()

    # ---- the live server

    def ask_live(self, what):
        """The live server's answer to what Junction asks it.  Without one there is nothing to test, and no fault of the
        package's."""
        address = "%s/api/desktop/%s?platform=%s&arch=%s&from=%s" % (self.live, what, self.system.name, self.system.arch,
                                                                     PRETEND)
        try:
            r = subprocess.run(["curl", "-sS", "-L", "--max-time", "30", "--retry", "3", "--retry-delay", "5", "-w",
                                "\n%{http_code}", address], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            body, _, status = r.stdout.decode("utf-8", "replace").rpartition("\n")
            if r.returncode == 0 and status == "200":
                return json.loads(body)
            said = "%s %s" % (status, body[:200]) if r.returncode == 0 else r.stderr.decode("utf-8", "replace").strip()
        except (OSError, ValueError) as e:
            said = str(e)
        raise Skip("%s: %s" % (address, said))

    def check_trust(self, c, signed):
        """The package's own engine host accepts what the live server signed.  It gets the manifest and the signature only:
        with a signature it does not trust it never gets as far as to miss the file."""
        folder = os.path.join(c.dir, "offer")
        os.makedirs(folder)
        for name, text in ("update.json", signed["manifest"]), ("update.sig", signed["signature"]):
            with open(os.path.join(folder, name), "wb") as f:
                f.write(text.encode("utf-8"))
        r = subprocess.run([self.system.host, "verify-update", folder, "--platform", self.system.name],
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=120)
        says = r.stdout.decode("utf-8", "replace").strip()
        if "is missing" not in says:
            raise Fail("the package's engine host does not take what %s signed: %s" % (self.live, says[-300:]))

    def case_production(self, c):
        """The package as it is, against junctioneda.com: the newest published release, signed with the production key."""
        s = self.system
        newest = self.ask_live("latest")
        signed = self.ask_live("update")
        self.check_trust(c, signed)
        if not newest.get("automatic", True):
            raise Skip("%s has paused updates" % self.live)
        version, address = newest["version"], json.loads(signed["manifest"])["url"]
        if WINDOWS and version_parts(version) < WAITS_FOR_CLOSE:
            raise Skip("the newest release is %s, whose installer does not wait until Junction has closed; "
                       "this case starts working with 2.4.5" % version)
        s.arm(None)
        lines = c.run("later", live=True)
        if any(line.startswith("FAIL") for line in lines):
            # The network's fault or the package's?  When the file cannot be had with curl either, it is the network;
            # else a second start must do.
            r = subprocess.run(["curl", "-sS", "-f", "-L", "--max-time", "60", "-r", "0-99", "-o", os.devnull, address],
                               stderr=subprocess.PIPE)
            if r.returncode != 0:
                raise Skip("%s cannot be downloaded from here (%s)" % (address, r.stderr.decode("utf-8", "replace").strip()))
            lines = c.run("later", live=True)
        c.expect_ready(lines, version, "later")
        c.wait_installed()
        if s.name == "macos" and s.installed_version() != version:
            raise Fail("the installed app says it is %s, not %s" % (s.installed_version(), version))
        result = read_json(os.path.join(c.update_dir(), "result.json")) or {}
        if result.get("outcome") != "installed" or result.get("version") != version:
            raise Fail("result.json says %s" % (result or "nothing"))
        # which files these are is the published package's business, so no comparison with this one's
        command(s.cli, 120)

    # ---- all of them

    def run(self, names):
        results, dirty = [], True
        say("Junction %s (%s) in %s" % (self.system.version, self.system.package, self.system.place))
        for name in names:
            if os.environ.get("GITHUB_ACTIONS"):
                say("::group::%s" % name)
            started = time.monotonic()
            case = self.current = Case(self, name)
            self.server.forget()
            status, why, stop = "PASS", "", False
            try:
                if dirty:  # after a case that passed, the folder holds the package's own files
                    self.system.install()
                dirty = False
                getattr(self, "case_" + name.replace("-", "_"))(case)
                case.check_no_crash()
            except Skip as e:
                status, why = "SKIP", str(e)
            except Fail as e:
                status, why, dirty = "FAIL", str(e), True
                stop = isinstance(e, NoAnswer)
            except Exception as e:  # a fault of the test counts as a failure, never as a pass
                traceback.print_exc()
                status, why, dirty = "FAIL", "%s: %s" % (type(e).__name__, e), True
            try:
                case.finish()
            except Exception:
                traceback.print_exc()
            dirty = dirty or name == "production"  # that installed another release
            took = time.monotonic() - started
            results.append((status, name, took, why))
            if os.environ.get("GITHUB_ACTIONS"):
                say("::endgroup::")
            say("%s  %-14s %4.0f s  %s" % (status, name, took, why))
            if stop:
                say("The other cases were not run.")
                break
        self.server.close()
        for folder in filter(None, (self.system.place, self.scratch)):
            try:
                remove(folder)
            except Fail as e:
                say(str(e))
        return results


def summary(system, results):
    say("")
    for status, name, took, why in results:
        say("%s  %-14s %4.0f s  %s" % (status, name, took, why))
        if status == "FAIL":
            annotate("error", "%s, %s: %s" % (system.name, name, why))
        elif status == "SKIP":
            annotate("warning", "NOT TESTED on %s, %s: %s" % (system.name, name, why))
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write("### Junction %s updates itself on %s\n\n| | case | seconds | |\n|---|---|---|---|\n"
                    % (system.version, system.name))
            for status, name, took, why in results:
                f.write("| %s | %s | %.0f | %s |\n" % (status, name, took, why.replace("|", "/").replace("\n", " ")))
            f.write("\n")
    failed = [r for r in results if r[0] == "FAIL"]
    say("update test: %s" % ("%d of %d cases failed" % (len(failed), len(results)) if failed else "passed"))
    return 1 if failed else 0


# ----------------------------------------------------------------------------------- an engine host with this run's key


def build_host(a):
    """junction-engine-host from <src>, trusting the production key ($JX_ENGINE_PUBLIC_KEY) and one made here."""
    manifest = os.path.join(os.path.abspath(a.src), "tools", "engine-host", "Cargo.toml")
    target = os.path.abspath(a.target) if a.target else os.path.join(os.path.dirname(manifest), "target")
    exe = "junction-engine-host" + (".exe" if WINDOWS else "")
    production = os.environ.get("JX_ENGINE_PUBLIC_KEY", "").strip()
    cargo = os.environ.get("CARGO", "cargo").split()
    out = os.path.abspath(a.out)
    os.makedirs(out, exist_ok=True)

    def build(keys):
        # the release's code, compiled quickly: this copy only runs the test
        env = dict(os.environ, JX_ENGINE_PUBLIC_KEY=keys, CARGO_TARGET_DIR=target, CARGO_PROFILE_RELEASE_LTO="off",
                   CARGO_PROFILE_RELEASE_OPT_LEVEL="1", CARGO_PROFILE_RELEASE_CODEGEN_UNITS="16")
        r = subprocess.run(cargo + ["build", "--release", "--locked", "--manifest-path", manifest], env=env)
        if r.returncode != 0:
            raise SystemExit("junction-engine-host did not build")
        return os.path.join(target, "release", exe)

    # The first build is the one a package holds; self_test.py puts it in its stand-in.
    os.makedirs(os.path.join(out, "package"), exist_ok=True)
    plain = shutil.copy2(build(production), os.path.join(out, "package", exe))
    pair = json.loads(command([plain, "keygen"]))
    key = os.path.join(out, "test.key")
    with open(os.open(key, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="ascii") as f:
        f.write(pair["secret"])
    with open(os.path.join(out, "production.pub"), "w", encoding="ascii") as f:
        f.write(production)
    shutil.copy2(build(",".join(k for k in (production, pair["public"]) if k)), os.path.join(out, exe))
    say("%s trusts %s" % (os.path.join(out, exe), "the production key and this run's" if production else "this run's key"))
    return 0


def main():
    p = argparse.ArgumentParser(description="Checks that a Junction package updates itself")
    sub = p.add_subparsers(dest="verb", required=True)
    b = sub.add_parser("build-host", help="an engine host that also trusts a key made for this run")
    b.add_argument("--src", required=True, help="the repository")
    b.add_argument("--out", required=True, help="where the host and the key go")
    b.add_argument("--target", help="cargo's target folder (default: the crate's)")
    r = sub.add_parser("run", help="install the package and update it")
    r.add_argument("--package", required=True, help="Junction-<version>-linux-x64.tar.gz, -macos.dmg or -windows-x64.exe")
    r.add_argument("--host", required=True, help="the folder build-host made")
    r.add_argument("--shots", required=True, help="where the pictures and logs go")
    r.add_argument("--work", help="scratch folder (default: a new temporary one)")
    r.add_argument("--place", help="where to install; the folder is deleted first")
    r.add_argument("--only", default="", help="these cases only, comma separated: %s" % ", ".join(UpdateTest.CASES))
    r.add_argument("--strict", action="store_true", help="fail, and not only warn, when an update leaves files behind")
    r.add_argument("--live", default=LIVE, help="the server of the production case")
    r.add_argument("--limit-first", type=int, default=300, help="seconds until Junction has looked for an update")
    r.add_argument("--limit-ready", type=int, default=600, help="seconds until it has the update ready and has closed")
    r.add_argument("--limit-install", type=int, default=600 if WINDOWS else 240, help="seconds until it is installed")
    r.add_argument("--limit-litter", type=int, default=90, help="seconds until the old version is deleted")
    r.add_argument("--limit", type=int, default=45, help="minutes for everything")
    a = p.parse_args()
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # Junction's texts, on a Windows console

    if a.verb == "build-host":
        return build_host(a)

    asked = [n.strip() for n in a.only.split(",") if n.strip()]
    for n in asked:
        if n not in UpdateTest.CASES:
            p.error("there is no case %s" % n)
    names = [n for n in UpdateTest.CASES if not asked or n in asked]

    try:
        test = UpdateTest(a)
    except Fail as e:
        annotate("error", str(e))
        return 1

    def give_up():
        annotate("error", "%s, %s: not done after %d minutes" % (test.system.name, test.current.name, a.limit))
        try:
            test.current.finish()
        finally:
            os._exit(1)

    timer = threading.Timer(a.limit * 60, give_up)
    timer.daemon = True
    timer.start()
    code = summary(test.system, test.run(names))
    timer.cancel()
    return code


if __name__ == "__main__":
    sys.exit(main())
