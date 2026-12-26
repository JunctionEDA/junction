#!/bin/bash
# Links the schematic engine module (eeschema/wasm_engine) from the objects link.sh archived.
# Run link.sh first: it makes the per-library archives and the KIPLATFORM objects this uses.
set -e
ROOT=${JX_WASM_ROOT:-$HOME/wasm-scratch}
source $ROOT/emsdk/emsdk_env.sh 2>/dev/null
W=$ROOT/build/wasm
O=$W/obj; L=$W/lib; OUT=${OUTDIR:-$W/out}; X=$W/extra-sch
HERE=$(cd "$(dirname "$0")" && pwd); SRC=$HERE/../..; ENG=$SRC/eeschema/wasm_engine
mkdir -p $X $OUT
# the engine's own sources and eeschema.cpp (the kiface), with the flags of an eeschema translation unit
FLAGS=$(grep -A1 "/eeschema_kiface_objects/erc/erc.cpp.o:" $W/build.ninja | tail -1 | sed 's/^  flags = //')
for f in $ENG/sch_engine_main.cpp $SRC/eeschema/eeschema.cpp; do
  o=$X/$(basename $f .cpp).o
  if [ ! -f $o ] || [ $f -nt $o ]; then em++ $FLAGS -c $f -o $o; fi
done
KPL="$(ls $W/extra/kpl_*.o) $W/extra/ui_standins.o"
LIBS=""
for t in eeschema_kiface_objects pcm pads_common markdown_lib libwmf_orcad emf2svg common kicommon kiapi gal kimath sexpr core clipper2 fmt tinyspline_lib delaunator nlohmann_json_schema_validator nanosvg potrace; do
  [ -f $L/lib$t.a ] && LIBS="$LIBS $L/lib$t.a"
done
EH="-fwasm-exceptions -sSUPPORT_LONGJMP=wasm -sWASM_LEGACY_EXCEPTIONS=1"
WX=$ROOT/build/wx/lib
SYS="$(em-config CACHE)/sysroot/lib/wasm32-emscripten"
em++ ${OPT:--O2} $EH -o $OUT/junction-sch-engine.js \
  $X/*.o $KPL \
  $LIBS \
  $ROOT/build/protobuf/libprotobuf.a $ROOT/build/zstd/libzstd.a $ROOT/build/harfbuzz/libharfbuzz.a $ROOT/build/freetype/libfreetype.a \
  $WX/libwx_wasmu_gl-3.2-emscripten.a $WX/libwx_wasmu_stc-3.2-emscripten.a $WX/libwx_wasmu_propgrid-3.2-emscripten.a $WX/libwx_wasmu_aui-3.2-emscripten.a $WX/libwx_wasmu_html-3.2-emscripten.a $WX/libwxscintilla-3.2-emscripten.a $WX/libwx_wasmu_core-3.2-emscripten.a $WX/libwx_baseu_net-3.2-emscripten.a $WX/libwx_baseu_xml-3.2-emscripten.a $WX/libwx_baseu-3.2-emscripten.a $WX/libwxpng-3.2-emscripten.a $WX/libwxjpeg-3.2-emscripten.a \
  $WX/libwxpng-3.2-emscripten.a $WX/libwxjpeg-3.2-emscripten.a $WX/libwxregexu-3.2-emscripten.a $WX/libwxexpat-3.2-emscripten.a $SYS/libz.a \
  -Wl,--allow-multiple-definition -Wl,--error-limit=0 -sERROR_ON_UNDEFINED_SYMBOLS=0 -sWARN_ON_UNDEFINED_SYMBOLS=0 \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=128MB -sMAXIMUM_MEMORY=4GB -sSTACK_SIZE=4MB \
  -sMALLOC=mimalloc -sMODULARIZE=1 -sEXPORT_NAME=JunctionSchEngine \
  -sENVIRONMENT=web,worker,node -sEXIT_RUNTIME=0 \
  -sEXPORTED_RUNTIME_METHODS=ccall,cwrap,FS,UTF8ToString,ENV \
  -sEXPORTED_FUNCTIONS=_main,_jx_init,_jx_version,_jx_job,_jx_fonts_changed,_jx_datasheet,_jx_sim \
  --pre-js $SRC/pcbnew/wasm_engine/pre.js ${EXTRA}
ls -la $OUT
