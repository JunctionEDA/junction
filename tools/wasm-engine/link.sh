#!/bin/bash
# Archives the compiled KiCad objects per library and links the engine module.
set -e
ROOT=${JX_WASM_ROOT:-$HOME/wasm-scratch}
source $ROOT/emsdk/emsdk_env.sh 2>/dev/null
# JX_THREADS=1 links the pthread build (build/wasm-mt); the default is the single-thread one
if [ "$JX_THREADS" = 1 ]; then W=$ROOT/build/wasm-mt; TH="-pthread -sPTHREAD_POOL_SIZE=${POOL:-4} -sDEFAULT_PTHREAD_STACK_SIZE=2MB"; else W=$ROOT/build/wasm; TH=""; fi
O=$W/obj; L=$W/lib; OUT=${OUTDIR:-$W/out}; X=$W/extra
HERE=$(cd "$(dirname "$0")" && pwd); ENG=$HERE/../../pcbnew/wasm_engine
# the engine's own sources, compiled with the flags of a pcbnew translation unit
mkdir -p $X
FLAGS=$(grep -A1 "/drc/drc_engine.cpp.o:" $W/build.ninja | tail -1 | sed 's/^  flags = //')
rm -f $X/kp_*.o
for f in engine_main engine_jobs engine_kiface; do
  if [ ! -f $X/$f.o ] || [ $ENG/$f.cpp -nt $X/$f.o ]; then em++ $FLAGS -c $ENG/$f.cpp -o $X/$f.o; fi
done
# the jobs read the 3D viewer's settings (render jobs, plot defaults); its class is all the engine takes of the viewer
V3=$HERE/../../3d-viewer
if [ ! -f $X/eda_3d_viewer_settings.o ] || [ $V3/3d_viewer/eda_3d_viewer_settings.cpp -nt $X/eda_3d_viewer_settings.o ]; then
  em++ $FLAGS -I$V3 -c $V3/3d_viewer/eda_3d_viewer_settings.cpp -o $X/eda_3d_viewer_settings.o
fi
# the 3D model cache is made for every board the exporters open, though nothing here loads a model
for f in $V3/3d_cache/3d_cache.cpp $V3/3d_cache/3d_plugin_manager.cpp $V3/3d_cache/model_substitution_helpers.cpp; do
  o=$X/$(basename $f .cpp).o
  if [ ! -f $o ] || [ $f -nt $o ]; then em++ $FLAGS -I$V3 -I$V3/3d_cache -I$HERE/../.. -c $f -o $o; fi
done
if [ ! -f $X/engine_3d_stub.o ] || [ $ENG/engine_3d_stub.cpp -nt $X/engine_3d_stub.o ]; then
  em++ $FLAGS -I$V3 -c $ENG/engine_3d_stub.cpp -o $X/engine_3d_stub.o
fi
# stand-ins for the editor's window classes exclude.txt leaves out (ui-standins.cpp); link-sch.sh links it too
if [ ! -f $X/ui_standins.o ] || [ $HERE/ui-standins.cpp -nt $X/ui_standins.o ]; then em++ $FLAGS -c $HERE/ui-standins.cpp -o $X/ui_standins.o; fi
# KIPLATFORM for the browser (libs/kiplatform/os/wasm, from pcbjam) and the parts of it every system shares
KP=$HERE/../../libs/kiplatform
for f in $KP/os/wasm/*.cpp $KP/os/common/*.cpp; do
  o=$X/kpl_$(basename $(dirname $f))_$(basename $f .cpp).o
  if [ ! -f $o ] || [ $f -nt $o ]; then em++ $FLAGS -I$KP/include -c $f -o $o; fi
done
mkdir -p $L $OUT
rm -f $L/*.a
# exclude.txt: objects the engines do not link (the editor's windows; ui-standins.cpp); keep.txt: engine code among them
for d in $O/*/; do t=$(basename $d); find $d -name '*.o' | { grep -v -f $HERE/exclude.txt; find $d -name '*.o' | grep -f $HERE/keep.txt; } | sort -u > $L/$t.list; emar rcs $L/lib$t.a @$L/$t.list; done
# the schematic engine's own libraries are linked by link-sch.sh only
REST=$(ls $L/*.a | grep -v -e libpcbcommon.a -e libeeschema_kiface_objects.a -e libpcm.a -e liblibwmf_orcad.a -e libemf2svg.a)
# DRC tests register themselves from static constructors, so they are linked as objects
DRCP="$(find $O/pcbnew_kiface_objects/drc -name 'drc_test_provider*.o') $O/pcbnew_kiface_objects/generators/pcb_tuning_pattern.cpp.o $O/pcbnew_kiface_objects/generators/pcb_via_stitch.cpp.o $O/pcbnew_kiface_objects/generators/pcb_via_stack.cpp.o"
EH="-fwasm-exceptions -sSUPPORT_LONGJMP=wasm -sWASM_LEGACY_EXCEPTIONS=1"
WX=$ROOT/build/wx/lib
SYS="$(em-config CACHE)/sysroot/lib/wasm32-emscripten"
em++ ${OPT:--O2} $EH $TH -o $OUT/junction-engine.js \
  $X/*.o $DRCP \
  $L/libpcbcommon.a \
  $REST \
  $ROOT/build/protobuf/libprotobuf.a $ROOT/build/zstd/libzstd.a $ROOT/build/harfbuzz/libharfbuzz.a $ROOT/build/freetype/libfreetype.a \
  $WX/libwx_wasmu_gl-3.2-emscripten.a $WX/libwx_wasmu_stc-3.2-emscripten.a $WX/libwx_wasmu_propgrid-3.2-emscripten.a $WX/libwx_wasmu_aui-3.2-emscripten.a $WX/libwx_wasmu_html-3.2-emscripten.a $WX/libwxscintilla-3.2-emscripten.a $WX/libwx_wasmu_core-3.2-emscripten.a $WX/libwx_baseu_net-3.2-emscripten.a $WX/libwx_baseu_xml-3.2-emscripten.a $WX/libwx_baseu-3.2-emscripten.a $WX/libwxpng-3.2-emscripten.a $WX/libwxjpeg-3.2-emscripten.a \
  $WX/libwxregexu-3.2-emscripten.a $WX/libwxexpat-3.2-emscripten.a $SYS/libz.a \
  -Wl,--allow-multiple-definition -Wl,--error-limit=0 -sERROR_ON_UNDEFINED_SYMBOLS=0 -sWARN_ON_UNDEFINED_SYMBOLS=0 \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=256MB -sMAXIMUM_MEMORY=4GB -sSTACK_SIZE=4MB \
  -sMALLOC=mimalloc -sMODULARIZE=1 -sEXPORT_NAME=JunctionEngine \
  -sENVIRONMENT=web,worker,node -sEXIT_RUNTIME=0 \
  -sEXPORTED_RUNTIME_METHODS=ccall,cwrap,FS,UTF8ToString,ENV \
  -sEXPORTED_FUNCTIONS=_main,_jx_init,_jx_version,_jx_load,_jx_apply,_jx_item,_jx_conn,_jx_fonts_changed,_jx_counts,_jx_fill,_jx_zone_changes,_jx_drc,_jx_save,_jx_job,_jx_netlist,_jx_ratsnest,_jx_teardrops,_jx_drag_ratsnest,_jx_route,_jx_route_start,_jx_route_move,_jx_route_fix,_jx_route_cancel,_jx_analysis \
  --pre-js $ENG/pre.js ${EXTRA}
ls -la $OUT
