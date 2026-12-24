/* glue.c — what freetype.wasm exports to fab/freetype.ts: a face from a font file in memory, sized as KiCad's
 * OUTLINE_FONT sizes it (FT_Set_Char_Size( face, 0, size, hres, 0 )), and a glyph loaded as
 * OUTLINE_FONT::LoadGlyphContours loads it (FT_Load_Glyph( face, index, FT_LOAD_NO_BITMAP ), hinted), handed back
 * as its FT_Outline (26.6 points, tags, contour ends) with the glyph's advances. */
#include <ft2build.h>
#include FT_FREETYPE_H
#include FT_OUTLINE_H

static FT_Library lib;

__attribute__(( export_name( "ftw_alloc" ) )) void* ftw_alloc( unsigned long n ) { return ft_smalloc( n ); }
__attribute__(( export_name( "ftw_release" ) )) void ftw_release( void* p ) { ft_sfree( p ); }

/* the face (0 on failure); `data` stays the caller's until ftw_done_face */
__attribute__(( export_name( "ftw_new_face" ) )) FT_Face ftw_new_face( const unsigned char* data, long size, long index ) {
  FT_Face face = 0;
  if( !lib && FT_Init_FreeType( &lib ) ) return 0;
  if( FT_New_Memory_Face( lib, data, size, index, &face ) ) return 0;
  return face;
}
__attribute__(( export_name( "ftw_done_face" ) )) void ftw_done_face( FT_Face face ) { if( face ) FT_Done_Face( face ); }
__attribute__(( export_name( "ftw_units_per_em" ) )) long ftw_units_per_em( FT_Face face ) { return face->units_per_EM; }
__attribute__(( export_name( "ftw_num_glyphs" ) )) long ftw_num_glyphs( FT_Face face ) { return face->num_glyphs; }
__attribute__(( export_name( "ftw_face_flags" ) )) long ftw_face_flags( FT_Face face ) { return (long)face->face_flags; }

/* FT_Set_Char_Size( face, w, h, hres, vres ): 0 on success */
__attribute__(( export_name( "ftw_set_char_size" ) )) int ftw_set_char_size( FT_Face face, long w, long h, unsigned hres, unsigned vres ) {
  return FT_Set_Char_Size( face, w, h, hres, vres );
}
/* FT_Set_Transform with a 16.16 matrix (xx, xy, yx, yy); all zero sets none */
__attribute__(( export_name( "ftw_set_transform" ) )) void ftw_set_transform( FT_Face face, long xx, long xy, long yx, long yy ) {
  if( !xx && !xy && !yx && !yy ) { FT_Set_Transform( face, 0, 0 ); return; }
  FT_Matrix m; m.xx = xx; m.xy = xy; m.yx = yx; m.yy = yy; FT_Set_Transform( face, &m, 0 );
}

/* the loaded glyph, laid out for the JS side:
 *   int32 error, format, n_points, n_contours, advance.x, advance.y, linearHoriAdvance, linearVertAdvance,
 *   then n_points × ( int32 x, int32 y ), n_points × uint8 tag (padded to 4), n_contours × int16 end (padded to 4) */
static unsigned char* out = 0; static unsigned long out_cap = 0;
__attribute__(( export_name( "ftw_load_glyph" ) )) unsigned char* ftw_load_glyph( FT_Face face, unsigned index, int flags ) {
  int err = FT_Load_Glyph( face, index, flags );
  FT_GlyphSlot g = face->glyph;
  int np = err ? 0 : g->outline.n_points, nc = err ? 0 : g->outline.n_contours;
  if( !err && g->format != FT_GLYPH_FORMAT_OUTLINE ) np = nc = 0;
  unsigned long need = 32 + (unsigned long)np * 8 + ( ( np + 3 ) & ~3 ) + ( ( nc * 2 + 3 ) & ~3 );
  if( need > out_cap ) { ft_sfree( out ); out = ft_smalloc( need ); out_cap = out ? need : 0; if( !out ) return 0; }
  int* h = (int*)out;
  h[0] = err; h[1] = err ? 0 : (int)g->format; h[2] = np; h[3] = nc;
  h[4] = err ? 0 : (int)g->advance.x; h[5] = err ? 0 : (int)g->advance.y; h[6] = err ? 0 : (int)g->linearHoriAdvance; h[7] = err ? 0 : (int)g->linearVertAdvance;
  int* p = h + 8;
  for( int i = 0; i < np; i++ ) { p[i * 2] = (int)g->outline.points[i].x; p[i * 2 + 1] = (int)g->outline.points[i].y; }
  unsigned char* t = (unsigned char*)( p + np * 2 );
  for( int i = 0; i < np; i++ ) t[i] = (unsigned char)g->outline.tags[i];
  short* c = (short*)( t + ( ( np + 3 ) & ~3 ) );
  for( int i = 0; i < nc; i++ ) c[i] = g->outline.contours[i];
  return out;
}
/* FT_Get_Char_Index on the face's charmap (Unicode when the font has one: FT_Open_Face selects it) */
__attribute__(( export_name( "ftw_char_index" ) )) unsigned ftw_char_index( FT_Face face, unsigned long code ) { return FT_Get_Char_Index( face, code ); }
