#!/bin/bash
# Builds the engine's C/C++ dependencies with Emscripten from git clones (port downloads are blocked in the cloud).
set -e
ROOT=${JX_WASM_ROOT:-$HOME/wasm-scratch}
source $ROOT/emsdk/emsdk_env.sh 2>/dev/null
SYS="$(em-config CACHE)/sysroot"
EH="-fwasm-exceptions -sSUPPORT_LONGJMP=wasm -sWASM_LEGACY_EXCEPTIONS=1"
F="-O2 $EH -pthread -matomics -mbulk-memory -DHB_NO_PRAGMA_GCC_DIAGNOSTIC_ERROR -w"
cm() { emcmake cmake -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_FLAGS="$F" -DCMAKE_CXX_FLAGS="$F" -DBUILD_SHARED_LIBS=OFF -DCMAKE_POLICY_VERSION_MINIMUM=3.5 "$@"; }
# zlib into the emscripten sysroot
mkdir -p $ROOT/build/zlib && cd $ROOT/build/zlib
cm $ROOT/src/zlib -DZLIB_BUILD_EXAMPLES=OFF -DCMAKE_INSTALL_PREFIX=$ROOT/build/zlib/inst >/dev/null
ninja zlibstatic >/dev/null
cp libz.a $SYS/lib/wasm32-emscripten/libz.a; cp $ROOT/src/zlib/zlib.h zconf.h $SYS/include/
# zstd
mkdir -p $ROOT/build/zstd && cd $ROOT/build/zstd
cm $ROOT/src/zstd/build/cmake -DZSTD_BUILD_PROGRAMS=OFF -DZSTD_BUILD_SHARED=OFF -DZSTD_BUILD_TESTS=OFF -DZSTD_MULTITHREAD_SUPPORT=OFF >/dev/null
ninja >/dev/null; cp lib/libzstd.a .
# protobuf
mkdir -p $ROOT/build/protobuf && cd $ROOT/build/protobuf
cm $ROOT/src/protobuf -Dprotobuf_BUILD_TESTS=OFF -Dprotobuf_BUILD_PROTOC_BINARIES=OFF -Dprotobuf_WITH_ZLIB=OFF >/dev/null
ninja libprotobuf >/dev/null
# freetype
mkdir -p $ROOT/build/freetype && cd $ROOT/build/freetype
cm $ROOT/src/freetype -DFT_DISABLE_BZIP2=ON -DFT_DISABLE_PNG=ON -DFT_DISABLE_HARFBUZZ=ON -DFT_DISABLE_BROTLI=ON -DFT_DISABLE_ZLIB=ON >/dev/null
ninja >/dev/null
# harfbuzz
mkdir -p $ROOT/build/harfbuzz && cd $ROOT/build/harfbuzz
cm $ROOT/src/harfbuzz -DHB_HAVE_FREETYPE=ON -DFREETYPE_INCLUDE_DIRS="$ROOT/src/freetype/include;$ROOT/build/freetype/include" -DFREETYPE_LIBRARY=$ROOT/build/freetype/libfreetype.a -DHB_BUILD_SUBSET=OFF >/dev/null
ninja harfbuzz >/dev/null
ls -la $ROOT/build/*/lib*.a
