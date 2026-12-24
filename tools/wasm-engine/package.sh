#!/bin/bash
# Packs a built engine (link.sh's out folder) into server/vendor/junction-engine, where the server build
# (server/scripts/build-engine.mjs) unpacks it from.  Run after link.sh; commit the three files it writes.
set -e
ROOT=${JX_WASM_ROOT:-$HOME/wasm-scratch}
source $ROOT/emsdk/emsdk_env.sh 2>/dev/null   # for emcc --version below, as link.sh does
OUT=${1:-$ROOT/build/wasm/out}
HERE=$(cd "$(dirname "$0")" && pwd); DST=${JX_ENGINE_DST:-$HERE/../../server/vendor/junction-engine}
mkdir -p $DST
for f in junction-engine.wasm junction-engine.js; do brotli -q 11 -f -o $DST/$f.br $OUT/$f; done
SHA=$(cat $OUT/junction-engine.wasm $OUT/junction-engine.js | sha256sum | cut -d' ' -f1)
ABI=$(grep -o 'ENGINE_ABI = [0-9]*' $HERE/../../pcbnew/wasm_engine/engine_main.cpp | grep -o '[0-9]*$')
# when the engines were built: orders engine bundles (a desktop only switches to a fetched bundle built later than
# its own engine, see common/engine_host)
BUILT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
EMV=$(emcc --version 2>/dev/null | head -1 | grep -o '[0-9]*\.[0-9]*\.[0-9]*' | head -1)
cat > $DST/build-meta.json <<META
{
  "engine": "junction-engine",
  "abi": ${ABI:-1},
  "emscripten": "${EMV}",
  "threads": false,
  "built": "${BUILT}",
  "wasmBytes": $(wc -c < $OUT/junction-engine.wasm | tr -d " "),
  "sha256": "${SHA}"
}
META
# the schematic half (link-sch.sh), when it was built
if [ -f $OUT/junction-sch-engine.wasm ]; then
  for f in junction-sch-engine.wasm junction-sch-engine.js; do brotli -q 11 -f -o $DST/$f.br $OUT/$f; done
  SHA=$(cat $OUT/junction-sch-engine.wasm $OUT/junction-sch-engine.js | sha256sum | cut -d' ' -f1)
  ABI=$(grep -o 'SCH_ENGINE_ABI = [0-9]*' $HERE/../../eeschema/wasm_engine/sch_engine_main.cpp | grep -o '[0-9]*$')
  cat > $DST/sch-build-meta.json <<META
{
  "engine": "junction-sch-engine",
  "abi": ${ABI:-1},
  "emscripten": "${EMV}",
  "threads": false,
  "wasmBytes": $(wc -c < $OUT/junction-sch-engine.wasm | tr -d " "),
  "sha256": "${SHA}"
}
META
fi
ls -la $DST; cat $DST/build-meta.json
