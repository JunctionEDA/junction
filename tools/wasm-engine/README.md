# The wasm engine

KiCad's board engine (this repository's C++: DRC, zone filler, connectivity and ratsnest, the interactive
push and shove router, board I/O, the collab change applier) compiled with Emscripten for the web editor, the MCP host and, later, the desktop shell. One source,
so a rule or a fix lands in every client at once. Entry points: `pcbnew/wasm_engine/engine_main.cpp`.

## Build

Needs: emsdk 6.0.6, the wasm port of wxWidgets (github.com/atopile/wxWidgets, branch `codex/wasm-v3.2.11`,
with its submodules), and a configured native build tree (for `compile_commands.json` and generated sources).
Everything lives under one scratch root, `JX_WASM_ROOT` (default `~/wasm-scratch`):

    emsdk/  wxwidgets/  pcbjam/  build/native  build/wasm  sysroot/  src/

`sysroot/include` links into `src/` for the headers of protobuf (v21.12), freetype (VER-2-13-2) and harfbuzz
(8.3.0): clone those there (`build-deps.sh` builds from them) before compiling, or some seventy files fail on a missing
header.  zlib's `zlib.h`, `zconf.h` and `libz.a` go into the emsdk sysroot.

1. `build-deps.sh`   zlib, zstd, protobuf, freetype, harfbuzz for wasm
2. `build-wx.sh`     wxWidgets for wasm
3. configure the native tree (`cmake -G Ninja -B $JX_WASM_ROOT/build/native`) and build its generated sources
4. `gen-ninja.py`    rewrites the native compile commands for em++ into `build/wasm/build.ninja`
5. `cd $JX_WASM_ROOT/build/wasm && ninja -k 0`   (some files cannot build for the browser: OpenGL, STEP, git
   dialogs, the Altium importer; they are not linked)
6. `link.sh`         links `build/wasm/out/junction-engine.{js,wasm}` (the board engine)
7. `link-sch.sh`     links `build/wasm/out/junction-sch-engine.{js,wasm}` (the schematic engine) from the archives
   `link.sh` made: run it after `link.sh`
8. `package.sh`      packs both into `server/vendor/junction-engine` (brotli + build-meta.json and
   sch-build-meta.json); commit those

The build is single-threaded (`-DKICAD_SINGLE_THREAD_POOL`), so the page needs no cross-origin isolation.
Raise `ENGINE_ABI` in engine_main.cpp, and `ABI` in `server/web/domains/pcb/engine/{worker,node}.ts`, when an
exported function changes its meaning.

### On macOS

The same steps work on an Apple Silicon Mac with Homebrew (the KiCad build dependencies installed, as for the
desktop build). Homebrew's emscripten is newer than the pinned 6.0.6 and the wx port is not in Homebrew, so
the toolchain is cloned into `~/wasm-scratch`; Homebrew supplies the headers of boost, glm, cairo and the like.

    R=~/wasm-scratch; J=$PWD                       # J: this checkout (no symlinked path such as /tmp)
    mkdir -p $R/src $R/shim && cd $R
    git clone https://github.com/emscripten-core/emsdk.git && (cd emsdk && ./emsdk install 6.0.6 && ./emsdk activate 6.0.6)
    git clone --recurse-submodules -b codex/wasm-v3.2.11 https://github.com/atopile/wxWidgets.git wxwidgets
    git clone https://github.com/atopile/pcbjam.git && git -C pcbjam checkout 01b3403
    git clone --depth 1 -b v21.12 https://github.com/protocolbuffers/protobuf.git src/protobuf
    git clone --depth 1 -b VER-2-13-2 https://github.com/freetype/freetype.git src/freetype
    git clone --depth 1 -b 8.3.0 https://github.com/harfbuzz/harfbuzz.git src/harfbuzz
    git clone --depth 1 -b v1.3.1 https://github.com/madler/zlib.git src/zlib
    git clone --depth 1 -b v1.5.6 https://github.com/facebook/zstd.git src/zstd
    bash $J/tools/wasm-engine/build-deps.sh
    bash $J/tools/wasm-engine/build-wx.sh          # about 20 minutes

The native tree needs protobuf v21.12 too (Homebrew's is newer and its generated code does not match the wasm
library). Build a native one, and give its headers a second home that goes first on the include path, because
Homebrew's `/opt/homebrew/include` otherwise wins:

    cmake -S $R/src/protobuf -B $R/build/protobuf-native -G Ninja -DCMAKE_BUILD_TYPE=Release \
      -Dprotobuf_BUILD_TESTS=OFF -DCMAKE_INSTALL_PREFIX=$R/protobuf-native -DCMAKE_POLICY_VERSION_MINIMUM=3.5
    ninja -C $R/build/protobuf-native install
    cp -R $R/protobuf-native/include $R/protobuf-native/include-first

    cmake -S $J -B $R/build/native -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_EXPORT_COMPILE_COMMANDS=ON \
      -DJUNCTION_ENGINE_CLI=ON -DKICAD_USE_PCH=OFF -DKICAD_SCRIPTING_WXPYTHON=OFF -DCMAKE_PREFIX_PATH=/opt/homebrew \
      -DProtobuf_DIR=$R/protobuf-native/lib/cmake/protobuf -DCMAKE_CXX_FLAGS=-I$R/protobuf-native/include-first \
      -DCURL_LIBRARY=/opt/homebrew/opt/curl/lib/libcurl.dylib -DCURL_INCLUDE_DIR=/opt/homebrew/opt/curl/include \
      -DNGSPICE_LIBRARY=/opt/homebrew/opt/libngspice/lib/libngspice.dylib -DNGSPICE_DLL=/opt/homebrew/opt/libngspice/lib/libngspice.dylib \
      -DNGSPICE_INCLUDE_DIR=/opt/homebrew/opt/libngspice/include -DOCC_LIBRARY_DIR=/opt/homebrew/opt/opencascade/lib \
      -DOCC_INCLUDE_DIR=/opt/homebrew/opt/opencascade/include/opencascade -DOPENSSL_ROOT_DIR=/opt/homebrew/opt/openssl@3 \
      -DSQLite3_ROOT=/opt/homebrew/opt/sqlite -DNNG_INCLUDE_DIR=<nng>/include -DNNG_LIBRARY=<nng>/lib/libnng.a
    # the generated sources only (lexers, grammars, shaders, protobuf, bitmaps): every custom command that writes a source
    cd $R/build/native && ninja -t targets rule CUSTOM_COMMAND | grep -E '\.(h|hpp|cpp|cc|c|inc)$' > gen-targets.txt
    bash -c 'ninja -k 0 $(cat gen-targets.txt)'

`<nng>` is an nng 1.x install (the desktop build's `build-mac/nng1`). Then the headers the compile looks for under
`sysroot/include`:

    I=$R/sysroot/include; mkdir -p $I && cd $I
    for d in boost glm cairo pixman-1 poppler fontconfig git2 git2.h; do ln -s /opt/homebrew/include/$d .; done
    ln -s /opt/homebrew/opt/curl/include/curl . ; ln -s /opt/homebrew/opt/sqlite/include/sqlite3.h . ; ln -s $R/src/freetype/include freetype2; ln -s $R/src/harfbuzz/src harfbuzz
    ln -s $R/src/protobuf/src/google . ; ln -s $R/src/zstd/lib/zstd.h . ; ln -s $R/src/zstd/lib/zstd_errors.h .

Leave the ODBC headers (`sql.h`) out: with them the database library backend compiles and the schematic engine
then fails to link on nanodbc.

and the build itself:

    cd $J && JX_SRC=$J python3 tools/wasm-engine/gen-ninja.py $R/build/wasm/build.ninja
    source $R/emsdk/emsdk_env.sh && cd $R/build/wasm && ninja -k 0      # about 17 minutes cold; some 35 files fail, see step 5
    cd $J && bash tools/wasm-engine/link.sh && bash tools/wasm-engine/link-sch.sh
    JX_ENGINE_DST=/tmp/junction-engine-mac bash tools/wasm-engine/package.sh   # without JX_ENGINE_DST it writes server/vendor/junction-engine

## Exporters, importers, netlists

KiCad's jobs (what `kicad-cli` runs) are exposed as one call, `jx_job({job, input, output, settings, vars, list})`:
`pcbnew/wasm_engine/engine_jobs.cpp` for the board (Gerbers, drill, placement, SVG/PDF/DXF/PS plots, IPC-2581,
IPC-D-356, ODB++, GenCAD, Specctra, IDF, statistics, stackup, BOM, DRC, older-version export, imports from other
tools, footprint upgrade) and `eeschema/wasm_engine/sch_engine_main.cpp` for the schematic (netlists, BOM, plots,
ERC, older-version export, imports, symbol upgrade).  The schematic engine is a module of its own because the two
editors' kifaces define the same symbols.  `settings` are the names a `.kicad_jobset` stores; a setting left out
starts where `kicad-cli`'s command starts.  `job: "plot"` on the board engine is the Plot dialog's path instead:
the open board with its stored plot settings.  `jx_netlist` is Update PCB from Schematic (BOARD_NETLIST_UPDATER)
on the open board, answered as the collab protocol's wire changes.

A board job parks the open board (saves it, runs the job on the file, loads it again) because the settings manager
holds one project at a time.

`-DJUNCTION_ENGINE_CLI=ON` also adds `junction_sch_engine`, the schematic engine's native twin.

    LC_ALL=C.UTF-8 JX_ENGINE_DIR=$JX_WASM_ROOT/build/wasm/out \
      node compare/export-compare.cjs <design-folder> $JX_WASM_ROOT/build/native <work-folder> [job,job]

runs every job on the module and on the twin and compares the files byte for byte (the time of the run and ids
made for items that had none are left out).  `JX_FONT_FILES=a.otf:b.otf` hands the module the font files the
desktop side finds through fontconfig, for a design that uses outline fonts.  When fontconfig substitutes
another family for the face the design asks for, name the file after the asked face
(`"Ubuntu Sans__00.otf=/path/Inter-Regular.otf"`, the two digits being bold and italic), or the module falls back
to the stroke font where the desktop draws the substitute.  Run with `LC_ALL=C.UTF-8`.

What made a file differ between the two builds, so it is not written again:

- `std::sort` with a comparator under which two entries can be equal (libstdc++ and libc++ order them
  differently): `std::stable_sort`, or a comparator with a last word (a UUID).
- Two calls with side effects in one argument list (`f( next(), next() )`): GCC evaluates right to left, Clang
  left to right.  Take them into variables first.
- A three-way compare that returns `a < b` (0 or 1): no ordering, and a sort by it is anyone's guess.
- Anything walked in the order of a set of pointers, or of the item R-tree (its node splits sort with ties).
- `std::hypot`, and the other libm functions, in a number printed to seventeen digits (DXF): glibc and musl
  differ in the last bit.  `std::sqrt` is exact everywhere.
- The locale.  The module sets `C.UTF-8` itself; the twin takes the caller's, so run it under a UTF-8 one, or a
  value like `100µF` is dropped where the C library converts text.

## The router

`pcbnew/router/pns_headless_session.{h,cpp}` is the interactive router without a frame: `PNS_HEADLESS_IFACE`
(PNS_KICAD_IFACE with the view taken out: what the desktop draws is recorded for the host, a routing commit is
pushed through BOARD_COMMIT and reported as the collab protocol's wire changes) and `PNS_HEADLESS_SESSION`
(ROUTER_TOOL's control flow as calls, one command per event of its loop, because a tool's coroutine cannot run
in WebAssembly).  `jx_route(json)` runs one command; `jx_ratsnest()` gives the unrouted connections.  The web
editor's Route tools and track drag send their events there when the engine is on
(`server/web/domains/pcb/tools/pcb-tools/engine-route.ts`).

A command with `"trace": true` (on the `start` or `drag` that opens the session) writes the router's own debug
messages to stderr: where it shoves and what it collides with.  Run the same commands on both builds and diff the two
traces to find where they part.

The router and what it stands on must give the same result on every run and with every standard library, or the
module and the desktop drift apart: no set or map of items ordered or hashed by address where the order is used
(`PNS::ORDERED_ITEM_SET`, `PNS::ITEMS_IN_ORDER`, `ITEM::Serial()`), `std::stable_sort` where two entries can
compare equal, and nothing taken from an unordered container in its own order.

`link.sh` links every object in `build/wasm/extra` ahead of the libraries: a leftover object there silently
replaces the real one.

`cmake -DJUNCTION_ENGINE_CLI=ON` adds the target `junction_engine`: the same engine_main.cpp as a native
program that reads one JSON command per line on stdin.  It is the desktop build to compare the module with.

## The engine by default (ENGINE_ABI 4)

The web editor runs the engine for every board (`?engine=ts` leaves it off for one visit); the TypeScript versions
stay only as fallbacks for when it cannot start and for documents the engine does not hold (a route's branch, a plan).
Besides stage 2's router commands, PNS_HEADLESS_SESSION takes `routeSelected` (Autoroute Selected), `tune` (the
length tuners, step by step; the meander settings go under `meander`, since `settings` is the router's), `regenerate`
and `teardrops`. `jx_ratsnest` names each edge's ends, `jx_drag_ratsnest` gives the moving items' lines,
`jx_apply {changes, local: true}` answers with the teardrops KiCad's commit rebuilt, `jx_teardrops` rebuilds or
removes them all. Shapes on a user layer named Keep-Out are rule areas in DRC, the router and the filler
(pcbnew/keepout_shapes.cpp); `board.junction_draw_order` in the project file orders plotted drawings.

Size: the editor's windows are left out of both modules. `exclude.txt` drops the frame, dialog, panel and widget
objects (and the interactive tools the engines never register), `keep.txt` puts back the engine code that lives among
them (connectivity's `conn_frame.cpp`, `progress_reporter_base.cpp`, `report_severity.cpp`, ...), and
`ui-standins.cpp` gives the type information, vtables and event tables the engine code still names (a dynamic_cast to
`PCB_EDIT_FRAME` on a frame that is always null). Nothing makes one of those objects; a call into a left-out function
stops the module, so new engine code that reaches into the UI shows up in the tests at once. The board module went
from 34.0 to 28.7 MB (8.0 to 6.8 MB brotli), the schematic module from 42.7 to 31.3 MB. To find the next cut:
`EXTRA="-Wl,--why-extract=why.txt" link.sh`, then follow what pulls the biggest objects in. `-Os` saves nothing
after brotli.

Pin maps: the netlist exporters and ERC ask CvPcb for a footprint's pad numbers (`KIFACE_FOOTPRINT_PAD_NUMBERS`).
The schematic module's KIWAY has a stand-in CvPcb that reads the footprint file itself from the project's or the
global footprint table, or from `/jx-fp/<nick>.pretty/`; footprints it cannot find come back as
`footprints_missing`, the host puts them in `/jx-fp` and runs the job again.

Project import: `kicad-cli import` is `ImportNonKicadProject` (common/jobs/project_import.cpp), shared with the board
module's `import_project` job. Its schematic step belongs to the other module, so the job stops there with
`need_schematic`; the host runs that `sch_import` on the schematic module (with `project`, so it writes the project
file and its sheets), puts its files back under /out and runs the import again with `sch_answers`
(engine/jobfs.ts `importProjectSteps`).

## The desktop runs the engines too (ENGINE_ABI 5)

The desktop app runs these same two modules when junctioneda.com has a build newer than its own engine
(`tools/engine-host`, `common/engine_host`, `pcbnew/engine/pcb_engine.cpp`). `server/scripts/build-engine.mjs`
makes the desktop bundle (`static/dist/engine-desktop`) from the vendored modules; `package.sh` stamps
`build-meta.json` with `built`, which orders bundles (a desktop switches only to a bundle built after its own engine).

ABI 5 adds `jx_markers`: the last DRC's markers whole (place, layer, path, message, the rule they name and its place
in the rule list), which the JSON report leaves out, so the desktop makes the same markers it would make itself.
`jx_drc` units also take 3 (um) and 4 (cm).

`junction_engine --check-host <board> [--repeat N]` (with `JX_ENGINE_BUNDLE=<bundle dir>` and
`JX_ENGINE_HOST=<junction-engine-host>`) runs DRC and Fill All Zones through the desktop's bundle path and through
this build, compares the markers and zones, and times both. Run it as a throwaway user in a scratch folder, never
as root on the real disk.

What the check found, so it is not lost again:
- A board handed to the engine must be written as a save writes it (`KICAD_FORMAT::Prettify`): the reader
  refuses very long lines, and a big board formatted on one line does not load.
- KiCad's writer turns a pad on F.Cu and B.Cu only into `*.Cu`, which reads back on every copper layer (a real
  change on a multilayer board, from KiCad itself). The hand-over passes the `exact_layers` property to keep
  `F&B.Cu`; saves are unchanged.
- The solder mask bridge test names a rule of its own that is not in the compiled list (`ruleIndex` -1); the desktop
  makes a stand-in rule with its name, severity and source.
- The engine host's stdin is a non-blocking pipe: a write of a big board takes part of it at a time.
- Markers come in another order (the native build checks on several threads) and, where one pair of items collides
  in several places, the places can pair up differently; zone fills can differ by single vertices at the nanometre
  level (wasm's maths library against the native one). The browser has always had both.

A cold container needs the header trees under `src/` (protobuf v21.12, freetype VER-2-13-2 from GitHub, harfbuzz
8.3.0, zlib v1.3.1) and zlib in the emsdk sysroot; `build/native` may be a link to any configured native tree.

## Check

    compare/route-compare.cjs gen <board> <prefix>   routing and drag sessions on the wasm engine
    junction_engine < <prefix>.commands.jsonl > <prefix>.native.jsonl
    compare/route-compare.cjs cmp <prefix>           wasm against the desktop build, command by command

    compare/compare-boards.sh <out> <boards...>   desktop kicad-cli against the engine, marker for marker
    node server/static/tests/engine-sync.test.js  live edits against a fresh load
    node server/scripts/engine-ui.mjs             two browsers on a running server

`libs/kiplatform/os/wasm` and parts of `engine_main.cpp` come from pcbjam (GPL-3.0); see the notices there.
