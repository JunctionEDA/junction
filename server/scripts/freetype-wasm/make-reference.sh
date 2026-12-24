#!/bin/sh
# Writes static/tests/fixtures/freetype-hinted.json: hinted glyph outlines from the system FreeType (the library
# KiCad links), for the fonts in the repository, at KiCad's face and subscript sizes, upright and with the fake
# italic.  Needs a C compiler and libfreetype's headers (Ubuntu: libfreetype-dev).
#
#   sh scripts/freetype-wasm/make-reference.sh
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
SERVER=$(cd "$HERE/../.." && pwd)
ROOT=$(cd "$SERVER/.." && pwd)
BIN=$(mktemp)
trap 'rm -f "$BIN"' EXIT
cc -O2 -o "$BIN" "$HERE/reference.c" $(pkg-config --cflags --libs freetype2) -lm
TEXT='AaBgjQ0@&W%Rsy,.'
OUT="$SERVER/static/tests/fixtures/freetype-hinted.json"
{
  printf '['
  sep=''
  for font in server/vendor/fonts/SourceSansPro-Regular.ttf thirdparty/libwmf/fonts/Carlito-Regular.ttf \
              thirdparty/libwmf/fonts/SourceSans3-Regular.otf thirdparty/libwmf/fonts/KiCadOrCADElephant-Black.ttf; do
    for size in 1433 917; do
      for slant in 0 1; do
        printf '%s{"font":"%s",' "$sep" "$font"
        "$BIN" "$ROOT/$font" $size $slant "$TEXT" | sed 's/^{//'
        sep=','
      done
    done
  done
  printf ']\n'
} > "$OUT"
echo "wrote $OUT ($(wc -c < "$OUT") bytes)"
