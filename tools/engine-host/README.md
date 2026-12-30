# junction-engine-host

Runs Junction's two KiCad engine modules (`junction-engine.wasm`, `junction-sch-engine.wasm`: the same files the
web editor runs, see `tools/wasm-engine`) for the desktop app, on [wasmtime](https://wasmtime.dev).

The desktop uses it for **engine bundles**: when junctioneda.com offers a build of the engines newer than the one
the desktop was built with, the desktop downloads it at start-up and runs the design rules check and Fill All Zones
on it (`common/engine_host`, `pcbnew/engine`). A fix to the engine then reaches every desktop without a reinstall.

It also installs new releases of the desktop app itself, on macOS, Windows and Linux: see [Desktop updates](#desktop-updates).

## Protocol

`junction-engine-host run --bundle <dir> --engine board|schematic` reads one JSON request per line on stdin and
answers each with one line on stdout. The requests are the native twins' (`pcbnew/wasm_engine/engine_main.cpp`
`main()`: `load`, `apply`, `fill`, `zone_changes`, `drc`, `markers`, `route`, `job`, ...), plus the host's own:

| Request | What it does |
| --- | --- |
| `fs_put {path, text \| b64}` | writes a file into the engine's in-memory file system |
| `fs_get {path, b64?}` | reads one back as `text`, or as `b64` when asked |
| `fs_list`, `fs_mkdir`, `fs_rm` | the in-memory file system |
| `fs_import {from, to}` / `fs_export {from, to}` | copies between the disk and memory, only inside `--allow-read` / `--allow-write` folders |
| `host` | the host's version and the engine's `jx_version` |
| `reset` | starts the engine afresh |

Any request may carry `timeout_ms`. A request that fails answers `{"error": "...", "stopped": false}`; an engine
that traps, throws or runs out of time answers with `"stopped": true` and is started afresh for the next request.

## Safety

- The engine never sees the disk. Its files live in the host's memory (`src/vfs.rs`, a copy of Emscripten's
  MEMFS). Files cross only through `fs_*` requests and only inside the folders named with `--allow-read` and
  `--allow-write`; a drive's root and the home folder are refused, and when the host runs as root it takes no
  `--allow-write` at all. The desktop gives it no folder: everything goes over the pipe.
- The engine has no network and no clock beyond what Emscripten's libc asks for.
- A fetched bundle is used only when `manifest.sig` (Ed25519 over the exact bytes of `manifest.json`) checks
  against a key built into the host (`JX_ENGINE_PUBLIC_KEY` at build time, or `TRUSTED_KEYS` in `src/bundle.rs`),
  every file matches the manifest's SHA-256 and size, and both engines answer with the interfaces the desktop
  speaks. With no key built in, no fetched bundle is ever used.

Never run engine tests as root against the real disk: use a throwaway user and a scratch folder.

## Bundles

`server/scripts/build-engine.mjs` (`npm run build` in `server/`) makes the bundle in
`server/static/dist/engine-desktop`: both modules passed through binaryen's `--translate-to-exnref` (wasmtime only
takes the current exception-handling encoding), their `.js` files (for the EM_ASM table), gzip copies and
`manifest.json` (`version`, `abi`, `sch_abi`, `kicad`, `built`, file hashes). The server signs the manifest at start
with `ENGINE_SIGNING_KEY` (base64 of the 32-byte Ed25519 secret) and serves it at `/api/desktop/engine`
(`server/src/engine_bundle.rs`). `built` comes from `server/vendor/junction-engine/build-meta.json`
(`tools/wasm-engine/package.sh`), and a desktop only switches to a bundle built after its own engine.

Make a key pair with `junction-engine-host keygen`. The secret goes into the server's environment
(`ENGINE_SIGNING_KEY`), the public half into the desktop build (`-DJUNCTION_ENGINE_PUBLIC_KEY=...`, which the release
workflows take from the repository variable `JX_ENGINE_PUBLIC_KEY`).

## Desktop updates

The desktop (`kicad/desktop_update.cpp`) downloads a release into `<user cache>/desktop-update/<version>/`: the
release file, `update.json` (its name, size and SHA-256) and `update.sig` (the server's signature over that, same key as
for engine bundles, `src/update.rs`). This program does the rest (`src/install.rs`, `src/procs.rs`). `--target` is the
copy of Junction to replace: the `.app` on macOS, the folder that holds `usr/` on Linux, `...\bin\junction.exe` on Windows.

    prepare-update <version folder> --platform P --target T

While Junction is open. Checks the signature and the file; on macOS and Linux unpacks the release into `new/` (or into
`.junction-update/` beside the installed copy when no rename reaches that from the cache), checks that it is Junction in that
version (macOS: code signature and bundle identifier too) and starts it once: `kicad-cli version`, and one export each
that loads the board and the schematic editor. A release that needs a newer system or a library this computer lacks is
found here. Its home folder is a scratch one. `prepared.json` is written last. The answer is one line on stdout,
`{"ok":true,...}` or `{"ok":false,"error":"<a sentence for the person>"}` (exit code 1); what it did goes to stderr.
Running it again for a release that is ready takes milliseconds.

    install-update <desktop-update folder> --platform P --target T --version V --wait-pid PID [--relaunch] [--window HWND]

As Junction quits. Takes `install.lock`, answers with one line on stdout and closes it: `started`, `declined` (Windows
was not given permission), `busy` (another install holds the lock for more than half a second, or on Windows another
program of the copy is open) or `failed <sentence>`. Then it waits for that Junction and for every other program of the
copy to end, exchanges the old and the new version in one step (`renameat2`, `renamex_np`; on a disk that cannot, two
renames, the first taken back when the second fails), writes `result.json`, opens Junction again, and deletes the old
version. On Windows it runs the release's installer instead (`/S /UPDATE /D=<folder>`), through the handle it was
checked by, so that what gets administrator rights is the file that was signed. When that ends and there is no
`junction.exe` (it was stopped halfway, or could not put the old files back), a message box offers to run it once more,
which repairs that. Junction is opened again with `--relaunch`, or with the arguments in the file `relaunch`, which a
Junction that was started meanwhile leaves behind. The lock is free again before Junction is opened. Exit codes: 0
installed, 1 failed, 3 busy, 4 declined. `install.log` says what happened.

    update-busy --platform P --target T [--except-pid PID]...

One line per open program of the copy, `pid<TAB>name`, without the given ones and what those started. Exit code 10 when
there is any, 0 when there is none.

    describe-update <file> --platform P --version V --url U      prints the update.json of a release file
    sign-update <folder> --key-file <file>                       writes update.sig

These two do what the server does, for tests. The verbs above trust the keys built in, and `--trust-key K` for tests.

Until the exchange the installed copy is the old version, after it the new one, whatever stops this program and
whenever. The one exception is a disk without an exchange: there the program killed, or the computer without
power, exactly between the two renames leaves the old version in `new/` under the name `.junction-old-<number>`.

`cargo test --release` runs all this with stand-ins for Junction (`tests/update.rs`), on each of the three systems.

## Commands

    junction-engine-host selftest <bundle> [--bundled]      checks a bundle and compiles both modules into --cache
    junction-engine-host verify <bundle> [--bundled]
    junction-engine-host manifest <dir> --version <name> [--built <time>]
    junction-engine-host sign <dir> --key-file <file>
    junction-engine-host keygen
    junction-engine-host verify-update|prepare-update|install-update|update-busy|describe-update|sign-update    see above

`--bundled` skips the signature (a bundle that came with the program, or a local test build). `--cache <dir>`
keeps compiled modules (`.cwasm`, keyed by the module's SHA-256), so an engine starts in about 60 ms after the first
compile.

## Building

`cargo build --release` here, or the desktop's CMake build (`tools/CMakeLists.txt`, option `JUNCTION_ENGINE_HOST`),
which copies the program beside the desktop's executables and installs it with them.
