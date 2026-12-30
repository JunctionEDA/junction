"""The app's part of an update, for the stand-in Junction (../self_test.py): what the project manager does when
JX_UPDATE_TEST is set, without a window.  The engine host it calls is the real one.

STAND_IN_BUG makes it do something wrong, so that self_test.py can see the update test notice it.  STAND_IN_SITE is what
it takes for junctioneda.com when it is not told to ask another server.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLATFORM = {"linux": "linux", "darwin": "macos", "win32": "windows"}[sys.platform]
BUG = os.environ.get("STAND_IN_BUG", "")
SITE = os.environ.get("JX_UPDATE_SERVER") or os.environ.get("STAND_IN_SITE") or "https://junctioneda.com"
CACHE = os.path.join(os.environ["KICAD_CACHE_HOME"], "kicad", "10.99")
DIR = os.path.join(CACHE, "desktop-update")

if PLATFORM == "linux":  # <target>/usr/share/junction/app.py
    TARGET = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
    HOST = os.path.join(TARGET, "usr", "bin", "junction-engine-host")
elif PLATFORM == "macos":  # <target>/Contents/Resources/app.py
    TARGET = os.path.abspath(os.path.join(HERE, "..", ".."))
    HOST = os.path.join(TARGET, "Contents", "MacOS", "junction-engine-host")
else:  # share/junction/app.py, beside bin/junction.exe
    TARGET = os.path.abspath(os.path.join(HERE, "..", "..", "bin", "junction.exe"))
    HOST = os.path.join(os.path.dirname(TARGET), "junction-engine-host.exe")

with open(os.path.join(HERE, "version.txt"), encoding="ascii") as f:
    VERSION = f.read()


def note(text):
    with open(os.environ["JX_UPDATE_TEST"], "a", encoding="utf-8") as f:
        f.write(text + "\n")


def get(url, start=0):
    headers = {"User-Agent": "Junction update test"}  # junctioneda.com turns Python's own name away
    if start:
        headers["Range"] = "bytes=%d-" % start
    request = urllib.request.Request(url, headers=headers)
    if url.startswith("http:"):
        return urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=60)
    return urllib.request.urlopen(request, timeout=60)


def download(url, path, size):
    part = path + ".part"
    have = os.path.getsize(part) if os.path.exists(part) and BUG != "starts-over" else 0
    with get(url, have) as r, open(part, "ab" if r.status == 206 else "wb") as f:
        shutil.copyfileobj(r, f)
    if os.path.getsize(part) != size:
        raise RuntimeError("The download stopped.")
    os.replace(part, path)


def careless_install(file):
    """How not to do it: at once, without a check, file by file (Linux)."""
    new = tempfile.mkdtemp(dir=DIR)
    subprocess.run(["tar", "-xzf", file, "-C", new], check=True)
    for folder, _, names in os.walk(new):
        for name in names:
            to = os.path.join(TARGET, os.path.relpath(os.path.join(folder, name), new))
            if BUG == "mixed" and name == "pcbnew":  # as an installer skips a program that is open
                continue
            if os.path.exists(to):
                os.remove(to)
            shutil.copy2(os.path.join(folder, name), to)
    marker = os.path.join(TARGET, "usr", "share", "junction", "before-update.txt")
    if os.path.exists(marker):
        os.remove(marker)
    with open(os.path.join(DIR, "install.log"), "w") as f:
        f.write("installed\n")
    with open(os.path.join(DIR, "result.json"), "w") as f:
        json.dump({"version": os.path.basename(os.path.dirname(file)), "outcome": "installed"}, f)
    shutil.rmtree(new)
    shutil.rmtree(os.path.dirname(file))
    if BUG == "leaves-litter":
        os.makedirs(os.path.join(TARGET, ".junction-update"))


def install(version, relaunch):
    """Hands over to the engine host, which waits until this Junction has closed."""
    runner = HOST
    if PLATFORM == "windows":  # the installed one is replaced
        runner = os.path.join(DIR, "junction-engine-host.exe")
        shutil.copy2(HOST, runner)
    args = [runner, "install-update", DIR, "--platform", PLATFORM, "--target", TARGET, "--version", version,
            "--wait-pid", os.environ["STAND_IN_PID"]]
    if relaunch:
        args.append("--relaunch")
    helper = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)
    print("install-update: %s" % helper.stdout.readline().decode("utf-8").strip(), flush=True)


def stay_open():
    """An open Junction nobody does anything with.  It ends when the program that runs this script is stopped, so that no
    python is left behind (Windows does not tell; there it is never stopped while it waits here)."""
    junction, end = os.getppid(), time.monotonic() + 600
    while os.getppid() == junction and time.monotonic() < end:
        time.sleep(0.5)
    return 0


def main():
    if not os.environ.get("JX_UPDATE_TEST") or BUG == "no-hook":
        return stay_open()

    if BUG == "crashes":
        os.makedirs(os.path.join(CACHE, "crash-reports"), exist_ok=True)
        with open(os.path.join(CACHE, "crash-reports", "crash-1.txt"), "w") as f:
            f.write("kind: signal\nfatal: yes\nwhat: SIGSEGV (invalid memory access)\n")

    me = os.environ.get("JX_UPDATE_AS_VERSION") or VERSION
    bar = False
    if os.path.exists(os.path.join(DIR, "result.json")):  # what became of the last update
        with open(os.path.join(DIR, "result.json"), encoding="utf-8") as f:
            result = json.load(f)
        os.remove(os.path.join(DIR, "result.json"))
        if result["outcome"] == "installed":
            note("bar Junction was updated to %s." % result["version"])
        else:  # it is still ready, and the bar says so at once
            note("bar Junction %s is ready. It installs when you quit." % result["version"])
            bar = True

    who = "platform=%s&arch=%s" % (PLATFORM, "arm64" if PLATFORM == "macos" else "x86_64")
    if BUG != "asks-less":
        who += "&from=" + me
    with get("%s/api/desktop/latest?%s" % (SITE, who)) as r:
        answer = json.load(r)
    newest = answer["version"]
    note("check %s (this is %s)" % (newest, me))
    if [int(x) for x in newest.split(".")] <= [int(x) for x in me.split(".")]:
        note("current " + me)
        return 0
    if BUG == "hangs":
        return stay_open()
    if not answer.get("automatic", True):  # what is ready from before stays, and waits
        note("FAIL Automatic updates are paused at the moment.")
        if BUG == "installs-paused":
            install(newest, False)
        return 0

    folder = os.path.join(DIR, newest)
    os.makedirs(folder, exist_ok=True)
    with get("%s/api/desktop/update?%s" % (SITE, who)) as r:
        offer = json.load(r)
    for name, text in ("update.json", offer["manifest"]), ("update.sig", offer["signature"]):
        with open(os.path.join(folder, name), "wb") as f:
            f.write(text.encode("utf-8"))
    manifest = json.loads(offer["manifest"])
    file = os.path.join(folder, manifest["file"])
    try:
        if not os.path.exists(file):
            download(manifest["url"], file, manifest["size"])
    except Exception as e:
        note("FAIL %s" % e)
        return 0

    careless = BUG in ("installs-anything", "installs-while-open", "mixed", "keeps-old-version", "leaves-litter")
    if not careless:
        r = subprocess.run([HOST, "prepare-update", folder, "--platform", PLATFORM, "--target", TARGET],
                           stdout=subprocess.PIPE)
        answer = json.loads(r.stdout.decode("utf-8").strip().splitlines()[-1])
        print("prepare-update: %s" % answer, flush=True)
        if not answer["ok"]:
            note("FAIL " + answer["error"])
            shutil.rmtree(folder)
            return 0
    note("staged " + newest)
    if not bar:
        note("bar Junction %s is ready. It installs when you quit." % newest)
    time.sleep(1)
    action = os.environ.get("JX_UPDATE_TEST_ACTION", "restart")
    note("action " + action)

    if BUG == "no-install":
        return 0
    if careless:
        careless_install(file)
        if action == "restart":
            again = {k: v for k, v in os.environ.items() if k != "STAND_IN_BUG"}
            if BUG != "keeps-old-version":
                del again["JX_UPDATE_AS_VERSION"]
            subprocess.Popen([os.path.join(TARGET, "usr", "bin", "junction")], env=again, start_new_session=True)
        return 0

    install(newest, (action == "restart" and BUG != "no-relaunch") or BUG == "relaunch-on-later")
    return 0


if __name__ == "__main__":
    sys.exit(main())
