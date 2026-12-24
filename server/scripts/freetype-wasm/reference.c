/* reference.c — glyph outlines from the system FreeType, loaded as KiCad's OUTLINE_FONT::LoadGlyphContours loads
 * them: FT_Set_Char_Size( face, 0, size, 1152, 0 ), FT_Set_Transform with the fake-italic matrix when asked, then
 * FT_Load_Glyph( face, index, FT_LOAD_NO_BITMAP ).  make-reference.sh runs it over the repository's fonts to write
 * static/tests/fixtures/freetype-hinted.json, which audit-b2.test.js holds freetype.wasm against.
 *
 *   reference FONT SIZE SLANT(0|1) TEXT    -> one JSON object: { font, size, slant, glyphs: [ … ] } */
#include <ft2build.h>
#include FT_FREETYPE_H
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static unsigned long next_utf8( const unsigned char** s ) {
  const unsigned char* p = *s; unsigned long c = *p++;
  if( c >= 0xf0 ) { c = ( c & 7 ) << 18; c |= ( *p++ & 63 ) << 12; c |= ( *p++ & 63 ) << 6; c |= *p++ & 63; }
  else if( c >= 0xe0 ) { c = ( c & 15 ) << 12; c |= ( *p++ & 63 ) << 6; c |= *p++ & 63; }
  else if( c >= 0xc0 ) { c = ( c & 31 ) << 6; c |= *p++ & 63; }
  *s = p; return c;
}

int main( int argc, char** argv ) {
  if( argc != 5 ) { fprintf( stderr, "usage: reference FONT SIZE SLANT TEXT\n" ); return 2; }
  FT_Library lib; FT_Face face;
  if( FT_Init_FreeType( &lib ) || FT_New_Face( lib, argv[1], 0, &face ) ) { fprintf( stderr, "cannot open %s\n", argv[1] ); return 1; }
  long size = atol( argv[2] ); int slant = atoi( argv[3] );
  FT_Set_Char_Size( face, 0, size, 1152, 0 );
  if( slant ) {
    /* outline_font.cpp LoadGlyphContours: ITALIC_TILT = 1.0 / 8 (about 12 degrees) as an FT_Matrix */
    const float angle = (float)( -M_PI * 12.0f ) / 180.0f;
    FT_Matrix m;
    m.xx = (FT_Fixed)( cos( angle ) * 0x10000L ); m.xy = (FT_Fixed)( -sin( angle ) * 0x10000L );
    m.yx = 0; m.yy = 0x10000L;
    FT_Set_Transform( face, &m, NULL );
  }
  FT_Int major, minor, patch; FT_Library_Version( lib, &major, &minor, &patch );
  printf( "{\"freetype\":\"%d.%d.%d\",\"size\":%ld,\"slant\":%d,\"glyphs\":[", major, minor, patch, size, slant );
  const unsigned char* s = (const unsigned char*)argv[4]; int first = 1;
  while( *s ) {
    unsigned long code = next_utf8( &s );
    FT_UInt index = FT_Get_Char_Index( face, code );
    FT_Error err = FT_Load_Glyph( face, index, FT_LOAD_NO_BITMAP );
    FT_Outline* o = &face->glyph->outline;
    printf( "%s{\"code\":%lu,\"index\":%u,\"error\":%d,\"advance\":%ld,\"linear\":%ld,\"x\":[", first ? "" : ",", code, index, err,
            err ? 0 : face->glyph->advance.x, err ? 0 : face->glyph->linearHoriAdvance );
    first = 0;
    int n = err ? 0 : o->n_points;
    for( int i = 0; i < n; i++ ) printf( "%s%ld", i ? "," : "", o->points[i].x );
    printf( "],\"y\":[" ); for( int i = 0; i < n; i++ ) printf( "%s%ld", i ? "," : "", o->points[i].y );
    printf( "],\"tags\":[" ); for( int i = 0; i < n; i++ ) printf( "%s%d", i ? "," : "", o->tags[i] & 3 );
    printf( "],\"contours\":[" ); for( int i = 0; i < ( err ? 0 : o->n_contours ); i++ ) printf( "%s%d", i ? "," : "", o->contours[i] );
    printf( "]}" );
  }
  printf( "]}\n" );
  FT_Done_Face( face ); FT_Done_FreeType( lib );
  return 0;
}
