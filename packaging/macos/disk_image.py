"""Make a compressed HFS+ image without exposing the staging volume in Finder."""
import os
import subprocess
import tempfile
import time


def make_image(source, destination, name="Junction"):
    # Unlike create -srcfolder, this lets us keep the temporary mount out of
    # /Volumes. An open file there can make the final detach fail with EBUSY.
    total = sum(os.lstat(os.path.join(root, f)).st_size
                for root, _, files in os.walk(source) for f in files)
    size_mb = 64 + (total * 5 // 4) // (1024 * 1024)
    run = subprocess.check_call
    with tempfile.TemporaryDirectory(prefix="junction-dmg-") as scratch:
        raw = os.path.join(scratch, "staging.dmg")
        run(["hdiutil", "create", "-size", f"{size_mb}m", "-fs", "HFS+", "-volname", name, raw])
        # Keep the mount separate. Never recursively clean an attached image.
        mount = tempfile.mkdtemp(prefix="junction-volume-")
        try:
            run(["hdiutil", "attach", "-nobrowse", "-noautoopen", "-mountpoint", mount, raw])
            try:
                run(["ditto", source, mount])
            finally:
                for attempt in range(5):
                    try:
                        run(["hdiutil", "detach", mount])
                        break
                    except subprocess.CalledProcessError:
                        if attempt == 4:
                            raise
                        time.sleep(1)
        finally:
            if os.path.isdir(mount) and not os.path.ismount(mount):
                os.rmdir(mount)
        run(["hdiutil", "convert", raw, "-format", "UDZO", "-imagekey", "zlib-level=9",
             "-ov", "-o", destination])
