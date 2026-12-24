# FreeType for the web

`build.sh` compiles FreeType 2.13.2 (the release Ubuntu 24.04's libfreetype6, and so KiCad 9 there, links) to a
freestanding WebAssembly module with clang and wasm-ld: no emscripten and no C library. `libc.c` and
`include/ftwasm-stdlib.h` supply the few functions FreeType calls, `ftsystem.c` its memory manager without files, and
`glue.c` the functions `web/domains/pcb/fab/freetype.ts` calls. With it, `fab/outline-font.ts` loads an outline-font
glyph as `OUTLINE_FONT::LoadGlyphContours` does (`FT_Set_Char_Size( face, 0, 1433 or 917, 1152, 0 )`, the fake-italic
`FT_Set_Transform`, `FT_Load_Glyph( FT_LOAD_NO_BITMAP )`), hinted by FreeType's own TrueType interpreter, CFF hinter
and autofitter.

## What is committed

| file | what it is |
| --- | --- |
| `vendor/freetype/freetype.wasm` | the module, about 410 KB; `src/pages.rs` serves it as `/static/dist/freetype.wasm` |
| `vendor/freetype/build-meta.json` | the FreeType version and commit, the compiler, and the module's size and sha256 |
| `vendor/freetype/LICENSE.TXT`, `FTL.TXT` | FreeType's licence (used here under the FreeType License) |
| `static/tests/fixtures/freetype-hinted.json` | hinted outlines from the system libfreetype, written by `make-reference.sh` |

## Rebuilding

```
git clone --depth 1 --branch VER-2-13-2 https://github.com/freetype/freetype /some/where/freetype
FT_SRC=/some/where/freetype sh server/scripts/freetype-wasm/build.sh
sh server/scripts/freetype-wasm/make-reference.sh      # needs libfreetype-dev
node server/static/tests/audit-b2.test.js               # holds the module against the reference, glyph by glyph
```

Modules: truetype, cff, sfnt, psaux, psnames, pshinter, autofit (`include/ftmodule.h`). The configuration is
FreeType's own `ftoption.h` with zlib/LZW (gzip'd PCF fonts), SVG glyph hooks, incremental loading and
`FREETYPE_PROPERTIES` turned off. The bytecode interpreter is v40, as in the system build.

wasm32 has no setjmp. FreeType's cmap validator (`sfnt/ttcmap.c`) longjmps on a broken cmap, and here that traps
instead. `fab/freetype.ts` then makes a new instance and reads that font without hinting (opentype.js).
