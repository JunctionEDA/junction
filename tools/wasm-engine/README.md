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
6. `link.sh`         links `build/wasm/out/junction-engine.{js,wasm}`
7. `package.sh`      packs them into `server/vendor/junction-engine` (brotli + build-meta.json); commit those

The build is single-threaded (`-DKICAD_SINGLE_THREAD_POOL`), so the page needs no cross-origin isolation.
Raise `ENGINE_ABI` in engine_main.cpp, and `ABI` in `server/web/domains/pcb/engine/{worker,node}.ts`, when an
exported function changes its meaning.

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

## Check

    compare/route-compare.cjs gen <board> <prefix>   routing and drag sessions on the wasm engine
    junction_engine < <prefix>.commands.jsonl > <prefix>.native.jsonl
    compare/route-compare.cjs cmp <prefix>           wasm against the desktop build, command by command

    compare/compare-boards.sh <out> <boards...>   desktop kicad-cli against the engine, marker for marker
    node server/static/tests/engine-sync.test.js  live edits against a fresh load
    node server/scripts/engine-ui.mjs             two browsers on a running server

`libs/kiplatform/os/wasm` and parts of `engine_main.cpp` come from pcbjam (GPL-3.0); see the notices there.
