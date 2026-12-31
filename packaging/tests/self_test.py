#!/usr/bin/env python3
"""Tries the update test itself, without the hour a build of the app takes: a stand-in Junction (stand_in/) with the
real engine host, and on Windows the real installer (packaging/windows/installer.nsi), goes through every case and must
pass; then, on Linux, stand-ins that each do one thing wrong must each fail the case that is there for it.

  python3 packaging/tests/self_test.py --work <scratch folder> [--host <what build-host made>] [--makensis <path>]

ci.yml runs it on all three systems when the engine host, the installer or this folder changes.
"""

import argparse
import os
import platform
import plistlib
import shutil
import subprocess
import sys

from offer_server import OfferServer
from update_test import offer, read

HERE = os.path.dirname(os.path.abspath(__file__))
REPOSITORY = os.path.dirname(os.path.dirname(HERE))
SYSTEM = {"Linux": "linux", "Darwin": "macos", "Windows": "windows"}[platform.system()]
EXE = ".exe" if SYSTEM == "windows" else ""
VERSION = "9.9.9"

# What stands for junctioneda.com's key here, (secret, public): the first example of RFC 8032, which everybody knows.
PRODUCTION = "nWGxne/9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A=", "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo="

# case, what the stand-in does wrong (stand_in/app.py, or main() below), what the update test must say about it
MISTAKES = [
    ("restart", "no-hook", "to look for an update"),
    ("restart", "hangs", "to get the update ready and close"),
    ("restart", "crashes", "Junction crashed"),
    ("restart", "asks-less", "asked for /api/desktop/latest with"),
    ("restart", "no-install", "to be put in place"),
    ("restart", "no-relaunch", "nothing opened"),
    ("restart", "keeps-old-version", "opened by itself says it is 2.0.0"),
    ("restart", "mixed", "the installed files are not those of the new version"),
    ("restart", "leaves-litter", "left behind"),
    ("later", "relaunch-on-later", "opened by itself"),
    ("other-program", "installs-while-open", "the old version was changed"),
    ("other-program", "installs-paused", "the old version was changed"),
    ("cut-off", "starts-over", "did not go on where it stopped"),
    ("tampered", "installs-anything", "no line 'FAIL'"),
    ("foreign-key", "installs-anything", "no line 'FAIL"),
    ("foreign-key", "trusts-nobody", "does not hold the production key"),
    ("production", "trusts-another", "does not take what"),
]


def run(*args, **more):
    subprocess.run([str(a) for a in args], check=True, **more)


def make_package(work, host, makensis):
    """The stand-in, packed the way the app is on this system."""
    stage = os.path.join(work, "stage")
    shutil.rmtree(stage, ignore_errors=True)
    if SYSTEM == "macos":
        contents = os.path.join(stage, "Junction.app", "Contents")
        programs, data = os.path.join(contents, "MacOS"), os.path.join(contents, "Resources")
    else:
        top = os.path.join(stage, "usr") if SYSTEM == "linux" else stage
        programs, data = os.path.join(top, "bin"), os.path.join(top, "share", "junction")
    os.makedirs(programs)
    os.makedirs(data)

    built = os.path.join(work, "programs" + EXE)
    run("rustc", "-O", "-o", built, os.path.join(HERE, "stand_in", "programs.rs"))
    for name in ("Junction", "kicad-cli", "pcbnew", "eeschema"):
        shutil.copy2(built, os.path.join(programs, (name.lower() if SYSTEM == "windows" else name) + EXE))
    shutil.copy2(host, os.path.join(programs, "junction-engine-host" + EXE))
    shutil.copy2(os.path.join(HERE, "stand_in", "app.py"), data)
    for name, text in ("version.txt", VERSION), ("python.txt", sys.executable):
        with open(os.path.join(data, name), "w", encoding="utf-8") as f:
            f.write(text)

    if SYSTEM == "linux":
        launcher = os.path.join(programs, "junction")
        with open(launcher, "w", encoding="ascii") as f:
            f.write('#!/bin/sh\nhere=$(dirname "$(readlink -f "$0")")\ntool=Junction\n'
                    'case "$1" in pcbnew|eeschema|kicad-cli) tool=$1; shift ;; esac\nexec "$here/$tool" "$@"\n')
        os.chmod(launcher, 0o755)
        package = os.path.join(work, "Junction-%s-linux-x64.tar.gz" % VERSION)
        run("tar", "-C", stage, "-czf", package, "usr")
        return package

    if SYSTEM == "macos":
        app = os.path.join(stage, "Junction.app")
        with open(os.path.join(contents, "Info.plist"), "wb") as f:
            plistlib.dump({"CFBundleIdentifier": "dev.notaroomba.junction", "CFBundleName": "Junction",
                           "CFBundleExecutable": "Junction", "CFBundlePackageType": "APPL", "LSUIElement": True,
                           "CFBundleShortVersionString": VERSION, "CFBundleVersion": VERSION}, f)
        for name in os.listdir(programs):
            run("codesign", "--force", "--sign", "-", os.path.join(programs, name))
        run("codesign", "--force", "--sign", "-", app)
        package = os.path.join(work, "Junction-%s-macos.dmg" % VERSION)
        sys.path.insert(0, os.path.join(REPOSITORY, "packaging", "macos"))
        from disk_image import make_image
        make_image(stage, package)
        return package

    package = os.path.join(work, "Junction-%s-windows-x64.exe" % VERSION)
    script = os.path.join(REPOSITORY, "packaging", "windows", "installer.nsi")
    # -X comes after the script, to win over its own OutFile
    run(makensis, "-V2", "-DVERSION=" + VERSION, "-DSTAGEDIR=" + stage, script, '-XOutFile "%s"' % package)
    return package


def update_test(verb, *args, **variables):
    # through the scripts the workflows use, so that they are tried as well
    if SYSTEM == "windows":
        start = ["pwsh", "-NoProfile", "-File", os.path.join(HERE, "update-test.ps1")]
    else:
        start = [os.path.join(HERE, "update-test.sh")]
    return subprocess.run(start + [verb] + [str(a) for a in args], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          env=dict(os.environ, **variables))


def main():
    p = argparse.ArgumentParser(description="Tries the update test with a stand-in Junction")
    p.add_argument("--work", required=True, help="scratch folder; kept, so that the logs can be read")
    p.add_argument("--host", help="folder made by update_test.py build-host (default: build one)")
    p.add_argument("--makensis", default="makensis", help="NSIS's compiler (Windows)")
    p.add_argument("--only", help="this mistake only, for example hangs; 'none' for no mistakes")
    a = p.parse_args()
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    work = os.path.abspath(a.work)
    os.makedirs(work, exist_ok=True)

    host = os.path.abspath(a.host) if a.host else os.path.join(work, "host")
    if not a.host:
        r = update_test("build-host", "--src", REPOSITORY, "--out", host, JX_ENGINE_PUBLIC_KEY=PRODUCTION[1])
        print(r.stdout.decode("utf-8", "replace")[-3000:], flush=True)
        r.check_returncode()
    elif read(os.path.join(host, "production.pub")) != PRODUCTION[1]:
        p.error("--host has to be built with JX_ENGINE_PUBLIC_KEY=%s" % PRODUCTION[1])
    # The stand-in's own engine host trusts nobody's key but the production one's, like a real package's: the one
    # build-host makes before it adds this run's key.
    package = make_package(work, os.path.join(host, "package", "junction-engine-host" + EXE), a.makensis)

    # junctioneda.com, for the case `production`, and one whose key the package does not trust
    secret = os.path.join(work, "production.key")
    with open(secret, "w", encoding="ascii") as f:
        f.write(PRODUCTION[0])
    live, strange = OfferServer(), OfferServer()
    for server, name, key in (live, "live", secret), (strange, "strange", os.path.join(host, "test.key")):
        offer(server, os.path.join(work, name), package, SYSTEM, VERSION,
              os.path.join(host, "junction-engine-host" + EXE), key)
    common = ["--package", package, "--host", host, "--strict", "--live", live.url]
    if SYSTEM == "macos":
        common += ["--place", os.path.join(work, "Junction update test")]
    failed = 0

    print("== a stand-in that does everything right", flush=True)
    if a.only is None or a.only == "none":
        r = update_test("run", *common, "--shots", os.path.join(work, "shots", "right"), STAND_IN_SITE=live.url)
        print(r.stdout.decode("utf-8", "replace"), flush=True)
        failed += r.returncode != 0

    keyless = os.path.join(work, "keyless")
    os.makedirs(keyless, exist_ok=True)
    for name in "junction-engine-host" + EXE, "test.key":
        shutil.copy2(os.path.join(host, name), keyless)
    with open(os.path.join(keyless, "production.pub"), "w", encoding="ascii") as f:
        f.write("A" * 43 + "=")  # a key that no package holds
    options = {"trusts-nobody": ["--host", keyless], "trusts-another": ["--live", strange.url]}

    for case, mistake, reason in MISTAKES if SYSTEM == "linux" else []:
        if a.only not in (None, mistake):
            continue
        r = update_test("run", *common, "--shots", os.path.join(work, "shots", mistake + "-" + case), "--only", case,
                        "--limit-first", 6, "--limit-ready", 15, "--limit-install", 8, "--limit-litter", 5,
                        *options.get(mistake, []),
                        STAND_IN_BUG=mistake, STAND_IN_SITE=live.url, GITHUB_ACTIONS="", GITHUB_STEP_SUMMARY="")
        text = r.stdout.decode("utf-8", "replace")
        said = [line for line in text.splitlines() if line.startswith("FAIL")]
        if r.returncode == 1 and said and reason in said[0]:
            print("noticed: %-20s %s" % (mistake, said[0]), flush=True)
        else:
            failed += 1
            print("NOT NOTICED: %s in %s (exit %s)\n%s" % (mistake, case, r.returncode, text), flush=True)

    print("self-test: %s" % ("%d failed" % failed if failed else "passed"))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
