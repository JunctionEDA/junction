#!/bin/bash
# compare-boards.sh <out-dir> <board.kicad_pcb>...
# Runs each board through the desktop's kicad-cli (KICAD_CLI, with its LD_LIBRARY_PATH set by the caller) and through
# the wasm engine, with a refill, and compares the two DRC reports marker for marker.  One line per board.
OUT=$1; shift; mkdir -p "$OUT"; HERE=$(cd "$(dirname "$0")" && pwd)
: ${KICAD_CLI:=kicad-cli}
for b in "$@"; do
  n=$(echo "$b" | sed 's|.*/\([^/]*\)/\([^/]*\)\.kicad_pcb$|\1__\2|')
  [ -f "$OUT/$n.ref.json" ] || timeout ${T:-900} $KICAD_CLI pcb drc --format json --severity-all --refill-zones -o "$OUT/$n.ref.json" "$b" >/dev/null 2>&1
  timeout ${T:-900} node "$HERE/run-drc.cjs" "$b" "$OUT/$n.wasm.json" --refill > "$OUT/$n.wasm.log" 2>&1
  node -e '
    const E=require(process.argv[1]),fs=require("fs");
    let a,b; try{a=JSON.parse(fs.readFileSync(process.argv[2]))}catch(e){console.log(process.argv[4],"NO-REF");process.exit()}
    try{b=JSON.parse(fs.readFileSync(process.argv[3]))}catch(e){console.log(process.argv[4],"NO-WASM");process.exit()}
    const c=E.compareReports(a,b,{ratsnestByPos:true});
    console.log(process.argv[4],c.identical?"IDENTICAL":c.identicalByPos?"IDENTICAL-BY-POSITION":"DIFF","ref",c.a,"wasm",c.b,"same",c.same,"onlyRef",c.onlyA.length,"onlyWasm",c.onlyB.length);
    if(!c.identical&&process.env.SHOW){for(const k of c.onlyA.slice(0,3))console.log("  R",k);for(const k of c.onlyB.slice(0,3))console.log("  W",k)}
  ' "$HERE/engine.cjs" "$OUT/$n.ref.json" "$OUT/$n.wasm.json" "$n"
done
