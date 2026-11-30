# The wasm engine

KiCad's board engine (this repository's C++: DRC, zone filler, connectivity, board I/O, the collab change
applier) compiled with Emscripten for the web editor, the MCP host and, later, the desktop shell. One source,
so a rule or a fix lands in every client at once. Entry points: `pcbnew/wasm_engine/engine_main.cpp`.

## Build

Needs: emsdk 6.0.6, the wasm port of wxWidgets (github.com/atopile/wxWidgets, branch `codex/wasm-v3.2.11`,
with its submodules), and a configured native build tree (for `compile_commands.json` and generated sources).
Everything lives under one scratch root, `JX_WASM_ROOT` (default `~/wasm-scratch`):

    emsdk/  wxwidgets/  pcbjam/  build/native  build/wasm  sysroot/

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

## Check

    compare/compare-boards.sh <out> <boards...>   desktop kicad-cli against the engine, marker for marker
    node server/static/tests/engine-sync.test.js  live edits against a fresh load
    node server/scripts/engine-ui.mjs             two browsers on a running server

`libs/kiplatform/os/wasm` and parts of `engine_main.cpp` come from pcbjam (GPL-3.0); see the notices there.
