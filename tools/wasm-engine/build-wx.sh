#!/bin/bash
# Builds the wasm wxWidgets port (atopile/wxWidgets, branch codex/wasm-v3.2.11) for the
# Junction engine feasibility test. Flags follow pcbjam's scripts/build-wx-wasm.sh (release).
set -e
ROOT=${JX_WASM_ROOT:-$HOME/wasm-scratch}
source $ROOT/emsdk/emsdk_env.sh 2>/dev/null
WX=$ROOT/wxwidgets
B=$ROOT/build/wx
CFG=$ROOT/pcbjam/scripts/config
export SHELL=$CFG/config-sub-wrapper.sh CONFIG_SHELL=$CFG/config-sub-wrapper.sh AUTOM4TE=$CFG/autom4te-wrapper.sh
mkdir -p $B
cd $B
# zlib built by hand into the emscripten sysroot (port download is blocked here)
SYS="$(em-config CACHE)/sysroot"
EH="-fwasm-exceptions -sSUPPORT_LONGJMP=wasm -sWASM_LEGACY_EXCEPTIONS=1"
export CFLAGS="-DZ_HAVE_UNISTD_H=1 -I$SYS/include -O2 $EH -pthread -matomics -mbulk-memory"
export CXXFLAGS="-DZ_HAVE_UNISTD_H=1 -I$SYS/include -I$B/3rdparty/pcre/src -O2 $EH -pthread -matomics -mbulk-memory"
export LDFLAGS="-L$SYS/lib/wasm32-emscripten"
if [ ! -f Makefile ]; then
  (cd $WX/3rdparty/pcre && autoreconf -fi 2>/dev/null || true)
  emconfigure $WX/configure --host=emscripten --without-subdirs --disable-shared --with-opengl \
    --enable-exceptions --disable-richtext --without-libtiff --disable-xlocale --with-cxx=17 \
    --enable-utf8 --with-zlib=sys --with-regex=builtin
fi
[ -e $WX/3rdparty/pcre/src/pcre2_chartables.c ] || ln -sf pcre2_chartables.c.dist $WX/3rdparty/pcre/src/pcre2_chartables.c
for g in aclocal.m4 configure Makefile.in src/config.h.in; do [ -e $WX/3rdparty/pcre/$g ] && touch $WX/3rdparty/pcre/$g; done
emmake make -j4 -C 3rdparty/pcre
emmake make -j4 || emmake make -j1
ls -lh lib/*.a
