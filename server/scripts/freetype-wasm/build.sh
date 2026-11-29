#!/bin/sh
# Builds server/vendor/freetype/freetype.wasm: FreeType 2.13.2 for the browser, freestanding (clang --target=wasm32 and
# wasm-ld; no emscripten, no libc: libc.c and include/ftwasm-stdlib.h stand in for the few functions FreeType calls).
# It is what fab/freetype.ts loads so that fab/outline-font.ts gets glyph outlines hinted as KiCad's
# OUTLINE_FONT::LoadGlyphContours gets them from the system FreeType (FT_Load_Glyph( FT_LOAD_NO_BITMAP )).
#
#   FT_SRC=/path/to/freetype-2.13.2 sh scripts/freetype-wasm/build.sh
#
# FT_SRC is a checkout of https://gitlab.freedesktop.org/freetype/freetype (or its GitHub mirror) at tag VER-2-13-2,
# the version Ubuntu 24.04's libfreetype6 (and so KiCad 9 there) ships.  Modules: the TrueType bytecode interpreter,
# CFF (and its PostScript hinter), the auto-hinter, sfnt — what LoadGlyphContours meets in .ttf/.otf files.
# Configuration: FreeType's own ftoption.h with only what needs a C library or a file system off (zlib/LZW for
# gzip'd PCF fonts, which KiCad never loads; FREETYPE_PROPERTIES from the environment, which a browser has not).
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
SERVER=$(cd "$HERE/../.." && pwd)
: "${FT_SRC:?set FT_SRC to a FreeType 2.13.2 source tree}"
OUT=${OUT:-$SERVER/vendor/freetype}
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$OUT" "$WORK/cfg"

ver=$(sed -n 's/^#define FREETYPE_\(MAJOR\|MINOR\|PATCH\) *\([0-9]*\)/\2/p' "$FT_SRC/include/freetype/freetype.h" | tr '\n' . | sed 's/\.$//')
[ "$ver" = "2.13.2" ] || { echo "FT_SRC is FreeType $ver, not 2.13.2" >&2; exit 1; }

sed -e 's|^#define FT_CONFIG_OPTION_ENVIRONMENT_PROPERTIES|/* & */|' \
    -e 's|^#define FT_CONFIG_OPTION_USE_LZW|/* & */|' \
    -e 's|^#define FT_CONFIG_OPTION_USE_ZLIB|/* & */|' \
    -e 's|^#define FT_CONFIG_OPTION_SVG|/* & */|' \
    -e 's|^#define FT_CONFIG_OPTION_INCREMENTAL|/* & */|' \
    "$FT_SRC/include/freetype/config/ftoption.h" > "$WORK/cfg/ftoption.h"

CFLAGS="--target=wasm32 -O2 -ffreestanding -nostdlib -fno-builtin -fvisibility=hidden -DFT2_BUILD_LIBRARY
  -I$HERE/include -I$WORK/cfg -I$FT_SRC/include
  -DFT_CONFIG_OPTIONS_H=<ftoption.h> -DFT_CONFIG_MODULES_H=<ftmodule.h> -DFT_CONFIG_STANDARD_LIBRARY_H=<ftwasm-stdlib.h>"

SRCS="base/ftbase.c base/ftinit.c base/ftdebug.c base/ftbbox.c base/ftbitmap.c base/ftmm.c
  truetype/truetype.c cff/cff.c sfnt/sfnt.c psaux/psaux.c psnames/psnames.c pshinter/pshinter.c autofit/autofit.c"
objs=""
for s in $SRCS; do
  o="$WORK/$(echo "$s" | tr / _).o"
  clang $CFLAGS -c "$FT_SRC/src/$s" -o "$o"
  objs="$objs $o"
done
for s in ftsystem.c libc.c glue.c; do
  clang $CFLAGS -c "$HERE/$s" -o "$WORK/$s.o"
  objs="$objs $WORK/$s.o"
done
wasm-ld --no-entry --strip-all --gc-sections -z stack-size=262144 --initial-memory=2097152 \
  --export=__heap_base $objs -o "$OUT/freetype.wasm"

sha=$(sha256sum "$OUT/freetype.wasm" | cut -d' ' -f1)
src=$(git -C "$FT_SRC" rev-parse HEAD 2>/dev/null || echo unknown)
cat > "$OUT/build-meta.json" <<JSON
{
  "freetype": "2.13.2",
  "source": "https://gitlab.freedesktop.org/freetype/freetype tag VER-2-13-2",
  "commit": "$src",
  "compiler": "$(clang --version | head -1)",
  "sha256": "$sha",
  "bytes": $(wc -c < "$OUT/freetype.wasm")
}
JSON
echo "wrote $OUT/freetype.wasm ($(wc -c < "$OUT/freetype.wasm") bytes)"
