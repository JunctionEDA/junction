#!/usr/bin/env python3
"""Package the dev build as a relocatable "Junction.app" + DMG.

Takes the KiCad.app produced in the build tree (which links Homebrew and
build-tree dylibs by absolute path), copies every non-system dependency into
Contents/Frameworks, rewrites dependencies relative to each loader, ad-hoc
re-signs, rebrands the bundle so it installs alongside a stock KiCad, and
wraps the result in a compressed DMG.

Usage: package_macos.py <build-dir> <out-dir> [--version 10.99]
"""

import argparse
import glob
import os
import plistlib
import shutil
import subprocess
import sys

from disk_image import make_image

BREW_PREFIXES = ("/opt/homebrew/", "/usr/local/opt/", "/usr/local/Cellar/")

APP_NAME = "Junction"
BUNDLE_ID = "dev.notaroomba.junction"

# Programs the app starts as separate processes (FindKicadFile in common/gestfich.cpp looks
# for them in Contents/Applications), and the build folder each one's bundle is made in.
HELPER_APPS = {
    "eeschema": "eeschema",
    "gerbview": "gerbview",
    "pcb_calculator": "pcb_calculator",
    "pcbnew": "pcbnew",
    "pl_editor": "pagelayout_editor",
}


def run(*cmd, **kw):
    return subprocess.run(cmd, check=True, capture_output=True, text=True, **kw)


def is_macho(path):
    if os.path.islink(path) or not os.path.isfile(path):
        return False
    with open(path, "rb") as f:
        magic = f.read(4)
    return magic in (b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe", b"\xcf\xfa\xed\xfa")


def deps_of(path):
    out = run("otool", "-L", path).stdout.splitlines()[1:]
    return [line.split()[0] for line in out if line.strip()]


def wants_relocation(dep, build_dir):
    return dep.startswith(BREW_PREFIXES) or dep.startswith(build_dir + os.sep)


def resolve(dep, referrer):
    """Resolve @rpath/@loader_path deps well enough to find the file."""
    if dep.startswith("@loader_path/"):
        return os.path.normpath(os.path.join(os.path.dirname(referrer), dep[13:]))
    if dep.startswith("@rpath/"):
        name = dep[7:]
        for root in (os.path.dirname(referrer), "/opt/homebrew/lib"):
            cand = os.path.join(root, name)
            if os.path.exists(cand):
                return cand
        return None
    return dep


def add_helper_apps(build_dir, contents, version):
    """Put the helper apps in Contents/Applications, as KiCad's own install step does
    (move_to_main_bundle in kicad/CMakeLists.txt). Each helper and its plugins load
    the outer bundle's frameworks directly, without symlinks outside the helper."""
    for name, folder in HELPER_APPS.items():
        src = os.path.join(build_dir, folder, f"{name}.app")
        if not os.path.isfile(os.path.join(src, "Contents", "MacOS", name)):
            sys.exit(f"no helper app at {src}. Build the '{name}' target first")
        helper = os.path.join(contents, "Applications", f"{name}.app", "Contents")
        run("ditto", os.path.join(src, "Contents"), helper)

        frameworks = os.path.join(helper, "Frameworks")
        if os.path.isdir(frameworks) and not os.path.islink(frameworks):
            shutil.rmtree(frameworks)
        elif os.path.lexists(frameworks):
            os.remove(frameworks)

        plist_path = os.path.join(helper, "Info.plist")
        with open(plist_path, "rb") as f:
            plist = plistlib.load(f)
        plist["CFBundleIdentifier"] = f"{BUNDLE_ID}.{name.replace('_', '-')}"
        plist["CFBundleShortVersionString"] = version
        # Files opened from the Finder keep going to the project manager (or a stock KiCad).
        plist.pop("CFBundleDocumentTypes", None)
        with open(plist_path, "wb") as f:
            plistlib.dump(plist, f)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("build_dir")
    ap.add_argument("out_dir")
    default_version = "1.0.0"
    version_file = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "VERSION")
    if os.path.exists(version_file):
        default_version = open(version_file).read().strip() or default_version
    ap.add_argument("--version", default=default_version)
    ap.add_argument("--app-only", action="store_true",
                    help="stop after the app bundle (out_dir/staging/Junction.app): no DMG. "
                         "For running a development build under its real name, with its schema files.")
    args = ap.parse_args()

    build_dir = os.path.realpath(args.build_dir)
    src_app = os.path.join(build_dir, "kicad", "KiCad.app")
    if not os.path.isdir(src_app):
        sys.exit(f"no app bundle at {src_app} — build the 'kicad' target first")

    out_dir = os.path.realpath(args.out_dir)
    if (out_dir + os.sep).startswith(build_dir + os.sep):
        # Every library under the build folder is relocated into the bundle; a bundle staged
        # inside it would have its own Frameworks relocated again and end up with dangling names.
        sys.exit(f"the output folder must not be inside the build folder ({build_dir})")
    staging = os.path.join(out_dir, "staging")
    app = os.path.join(staging, f"{APP_NAME}.app")
    shutil.rmtree(staging, ignore_errors=True)
    os.makedirs(staging)
    print(f"copying {src_app} …")
    run("ditto", src_app, app)
    add_helper_apps(build_dir, os.path.join(app, "Contents"), args.version)

    # The dev bundle links some resources (e.g. SharedSupport/resources/
    # images.tar.gz, the toolbar icons) by an ABSOLUTE symlink into the build
    # tree.  ditto preserves the symlink, so it resolves on this machine but is
    # a dead link on any other Mac ("can't open file … No such file").  Replace
    # every symlink that points outside the bundle with the real file/dir.
    def deref_external_symlinks(root):
        fixed = []
        for dirpath, dirnames, filenames in os.walk(root):
            for name in list(dirnames) + list(filenames):
                link = os.path.join(dirpath, name)
                if not os.path.islink(link):
                    continue
                target = os.path.realpath(link)
                if target.startswith(os.path.realpath(root) + os.sep):
                    continue  # points inside the bundle — fine
                if not os.path.exists(target):
                    sys.exit(f"dangling symlink in bundle: {link} -> {os.readlink(link)}")
                os.remove(link)
                if os.path.isdir(target):
                    shutil.copytree(target, link, symlinks=False)
                else:
                    shutil.copy2(target, link)
                fixed.append(os.path.relpath(link, root))
        return fixed

    deref = deref_external_symlinks(app)
    if deref:
        print(f"dereferenced {len(deref)} external symlink(s): {', '.join(deref)}")

    contents = os.path.join(app, "Contents")

    # Branded app icon: the KiCad "Ki" with a two-tone (red/blue) dot on the
    # "i" so Junction is distinct from stock KiCad in the Dock,
    # Launchpad and Finder.  Overwrites the icon the bundle references.
    branded_icns = os.path.join(os.path.dirname(os.path.abspath(__file__)), "app_icon.icns")
    if os.path.exists(branded_icns):
        icon_name = "kicad.icns"
        try:
            with open(os.path.join(contents, "Info.plist"), "rb") as f:
                icon_name = plistlib.load(f).get("CFBundleIconFile", "kicad.icns")
        except Exception:
            pass
        if not icon_name.endswith(".icns"):
            icon_name += ".icns"
        shutil.copy2(branded_icns, os.path.join(contents, "Resources", icon_name))
        print(f"installed branded icon -> Resources/{icon_name}")

    fw_dir = os.path.join(contents, "Frameworks")
    os.makedirs(fw_dir, exist_ok=True)
    # The same libraries are loaded from the manager, CLI, and five nested apps.
    # @executable_path changes with the entry point. @loader_path follows the
    # referring binary, even for libraries loaded at runtime.
    def library_prefix(binary):
        rel = os.path.relpath(fw_dir, os.path.dirname(binary))
        return "@loader_path/" if rel == "." else f"@loader_path/{rel}/"

    # The dev bundle ships no SharedSupport/schemas; the Plugin and Content
    # Manager errors at startup without pcm.v*.schema.json.  The build tree
    # collects every schema the app looks up into <build>/schemas.
    schemas_src = os.path.join(build_dir, "schemas")
    if os.path.isdir(schemas_src):
        shutil.copytree(
            schemas_src,
            os.path.join(contents, "SharedSupport", "schemas"),
            dirs_exist_ok=True,
        )

    # Every Mach-O we ship: executables, kifaces, plugins, frameworks.
    def shipped_machos():
        for root, _dirs, files in os.walk(contents):
            for f in files:
                p = os.path.join(root, f)
                if is_macho(p):
                    yield p

    # Breadth-first over dependencies: copy externals into Frameworks and
    # queue them so their own dependencies get pulled in too.
    queue = list(shipped_machos())
    copied = {}   # original dep path -> bundled basename
    by_name = {}  # any alias basename (e.g. libicudata.78.dylib) -> bundled basename
    seen = set()
    while queue:
        macho = queue.pop()
        if macho in seen:
            continue
        seen.add(macho)
        fw_ref = library_prefix(macho)
        changes = []
        for dep in deps_of(macho):
            if dep.startswith("@executable_path/../Frameworks/"):
                changes.append((dep, fw_ref + os.path.basename(dep)))
                continue
            real = resolve(dep, macho)
            # build_dir is realpath'd (/tmp -> /private/tmp) but load commands keep
            # the path the linker saw, so compare resolved paths.
            if real is not None and real.startswith("/") and not real.startswith(BREW_PREFIXES):
                real = os.path.realpath(real)
            if real is None or not wants_relocation(real, build_dir):
                # Copied dylibs can reference siblings by an alias name
                # (@loader_path/libicudata.78.dylib vs the shipped 78.3).
                base = os.path.basename(dep)
                if dep.startswith(("@loader_path/", "@rpath/")) and base in by_name:
                    changes.append((dep, fw_ref + by_name[base]))
                continue
            if real.startswith(build_dir + os.sep):
                # Build-tree Frameworks reference: same file already shipped.
                changes.append((dep, fw_ref + os.path.basename(real)))
                continue
            name = os.path.basename(os.path.realpath(real))
            if real not in copied:
                dst = os.path.join(fw_dir, name)
                if not os.path.exists(dst):
                    shutil.copy2(os.path.realpath(real), dst)
                    os.chmod(dst, 0o755)
                    queue.append(dst)
                copied[real] = name
                by_name[name] = name
                by_name[os.path.basename(real)] = name
            changes.append((dep, fw_ref + copied[real]))
        if changes:
            cmd = ["install_name_tool"]
            for old, new in changes:
                cmd += ["-change", old, new]
            if macho.startswith(fw_dir):
                cmd += ["-id", fw_ref + os.path.basename(macho)]
            cmd.append(macho)
            run(*cmd)

    # TBB dlopens its scalable allocator by name at runtime (not a link-time
    # dependency, so the closure walk never sees it); it looks next to libtbb
    # first, so ship it there or the app silently loads Homebrew's copy here
    # and nothing on another Mac.
    tbb = [f for f in os.listdir(fw_dir) if f.startswith("libtbb.")]
    if tbb:
        for cand in sorted(glob.glob("/opt/homebrew/opt/tbb/lib/libtbbmalloc.*.dylib")):
            real = os.path.realpath(cand)
            name = os.path.basename(real)
            dst = os.path.join(fw_dir, name)
            fw_ref = library_prefix(dst)
            if not os.path.exists(dst):
                shutil.copy2(real, dst)
                os.chmod(dst, 0o755)
                copied[real] = name
                by_name[name] = name
                by_name[os.path.basename(cand)] = name
                # its own deps (libc++ only) are system; still run the fixups below
                for dep in deps_of(dst):
                    r = resolve(dep, dst)
                    if r and wants_relocation(r, build_dir) and r in copied:
                        run("install_name_tool", "-change", dep, fw_ref + copied[r], dst)
                run("install_name_tool", "-id", fw_ref + name, dst)
            # alias name without the minor version, e.g. libtbbmalloc.2.dylib
            alias = os.path.basename(cand)
            if alias != name and not os.path.exists(os.path.join(fw_dir, alias)):
                os.symlink(name, os.path.join(fw_dir, alias))
        print("bundled TBB scalable allocator for runtime dlopen")

    print(f"bundled {len(copied)} external dylibs")

    # A second full pass catches references between freshly copied dylibs
    # (a copy queued late can still point at a brew path bundled earlier).
    for macho in shipped_machos():
        fw_ref = library_prefix(macho)
        changes = []
        for dep in deps_of(macho):
            real = resolve(dep, macho)
            if real in copied:
                changes.append((dep, fw_ref + copied[real]))
            elif (
                dep.startswith(("@loader_path/", "@rpath/"))
                and (real is None or not os.path.exists(real))
                and os.path.basename(dep) in by_name
            ):
                changes.append((dep, fw_ref + by_name[os.path.basename(dep)]))
        if changes:
            cmd = ["install_name_tool"]
            for old, new in changes:
                cmd += ["-change", old, new]
            run(*cmd, macho)

    leftovers = sorted(
        {
            dep
            for macho in shipped_machos()
            for dep in deps_of(macho)
            if wants_relocation(resolve(dep, macho) or dep, build_dir)
        }
    )
    if leftovers:
        sys.exit("unrelocated dependencies remain:\n  " + "\n  ".join(leftovers))

    # Rebrand: distinct name + bundle id so LaunchServices, Dock and Spotlight
    # treat it as its own app next to a stock KiCad.  KiCad's own settings dir
    # is not derived from the bundle id, so projects and prefs behave normally.
    plist_path = os.path.join(contents, "Info.plist")
    with open(plist_path, "rb") as f:
        plist = plistlib.load(f)
    # The program itself is named Junction too, so Activity Monitor, "Force
    # Quit" and system messages ("Junction cannot be opened ...") say Junction
    # instead of kicad.  PGM_BASE maps the name back for settings and app ids.
    old_exe = os.path.join(contents, "MacOS", plist.get("CFBundleExecutable", "kicad"))
    new_exe = os.path.join(contents, "MacOS", APP_NAME)
    if os.path.exists(old_exe) and old_exe != new_exe:
        os.rename(old_exe, new_exe)
        plist["CFBundleExecutable"] = APP_NAME
    plist["CFBundleName"] = APP_NAME
    plist["CFBundleDisplayName"] = APP_NAME
    plist["CFBundleIdentifier"] = BUNDLE_ID
    plist["CFBundleShortVersionString"] = args.version
    # Register the kicad-collab:// URL scheme so the web "Open in KiCad
    # Collaborative" button routes share links to this app.
    plist["CFBundleURLTypes"] = [
        {
            "CFBundleURLName": BUNDLE_ID,
            "CFBundleURLSchemes": ["kicad-collab"],
        }
    ]
    with open(plist_path, "wb") as f:
        plistlib.dump(plist, f)

    # install_name_tool invalidates signatures; arm64 refuses to run unsigned.
    print("re-signing …")
    for macho in shipped_machos():
        run("codesign", "--force", "--sign", "-", macho)
    for name in HELPER_APPS:
        helper = os.path.join(contents, "Applications", f"{name}.app")
        run("codesign", "--force", "--sign", "-", helper)
        run("codesign", "--verify", "--deep", "--strict", helper)
    run("codesign", "--force", "--sign", "-", app)
    run("codesign", "--verify", "--deep", "--strict", app)

    if args.app_only:
        print(f"done: {app}")
        return

    os.symlink("/Applications", os.path.join(staging, "Applications"))
    with open(os.path.join(staging, "READ ME.txt"), "w") as f:
        f.write(
            f"{APP_NAME} {args.version}\n"
            "\n"
            "Drag the app into Applications.  It installs alongside a normal\n"
            "KiCad and opens the same project files.  It never creates or\n"
            "modifies KiCad's .lck lock files, so a project can stay open in\n"
            "stock KiCad on another machine while you collaborate on it here —\n"
            "live sessions are coordinated by the collaboration server.\n"
            "\n"
            "First launch: right-click the app and choose Open (the build is\n"
            "not notarized).  Symbol/footprint libraries are not bundled; on\n"
            "first run, point the library tables at an existing KiCad\n"
            "installation's libraries or your own.\n"
        )

    dmg = os.path.join(out_dir, f"Junction-{args.version}-macos.dmg")
    if os.path.exists(dmg):
        os.remove(dmg)
    print("building DMG …")
    make_image(staging, dmg, APP_NAME)
    print(f"done: {dmg} ({os.path.getsize(dmg) // (1024 * 1024)} MB)")


if __name__ == "__main__":
    main()
