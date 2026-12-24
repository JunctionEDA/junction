/* libc.c — the few C library functions FreeType calls (ftwasm-stdlib.h), for a freestanding wasm32 build.
 * The allocator is a first-fit free list over memory grown with memory.grow: FreeType allocates and frees per face
 * and per glyph load, and the JS side creates few faces. */
#include <stddef.h>
#include <stdarg.h>

extern unsigned char __heap_base;
static unsigned char* heap_top = 0;

typedef struct block { size_t size; struct block* next; } block;   /* size: the bytes after the header */
static block* free_list = 0;
#define ALIGN 16
#define HDR ( ( sizeof( block ) + ALIGN - 1 ) & ~( ALIGN - 1 ) )

static void* grow( size_t bytes ) {
  if( !heap_top ) heap_top = (unsigned char*)( ( (size_t)&__heap_base + ALIGN - 1 ) & ~(size_t)( ALIGN - 1 ) );
  size_t have = __builtin_wasm_memory_size( 0 ) * 65536;
  size_t need = (size_t)heap_top + bytes;
  if( need > have ) {
    size_t pages = ( need - have + 65535 ) / 65536;
    if( __builtin_wasm_memory_grow( 0, pages ) == (size_t)-1 ) return 0;
  }
  void* p = heap_top; heap_top += bytes; return p;
}

void* ftw_malloc( size_t n ) {
  if( !n ) n = 1;
  n = ( n + ALIGN - 1 ) & ~(size_t)( ALIGN - 1 );
  block** pp = &free_list;
  for( block* b = free_list; b; pp = &b->next, b = b->next ) {
    if( b->size >= n ) {
      if( b->size >= n + HDR + 64 ) {   /* split */
        block* rest = (block*)( (unsigned char*)b + HDR + n );
        rest->size = b->size - n - HDR; rest->next = b->next; *pp = rest; b->size = n;
      } else *pp = b->next;
      return (unsigned char*)b + HDR;
    }
  }
  block* b = (block*)grow( HDR + n ); if( !b ) return 0;
  b->size = n; return (unsigned char*)b + HDR;
}
void ftw_free( void* p ) {
  if( !p ) return;
  block* b = (block*)( (unsigned char*)p - HDR );
  b->next = free_list; free_list = b;
}
void* ftw_memset( void* d, int c, size_t n ) { unsigned char* p = d; while( n-- ) *p++ = (unsigned char)c; return d; }
void* ftw_memcpy( void* d, const void* s, size_t n ) { unsigned char* a = d; const unsigned char* b = s; while( n-- ) *a++ = *b++; return d; }
void* ftw_memmove( void* d, const void* s, size_t n ) {
  unsigned char* a = d; const unsigned char* b = s;
  if( a < b ) while( n-- ) *a++ = *b++; else { a += n; b += n; while( n-- ) *--a = *--b; }
  return d;
}
void* ftw_calloc( size_t n, size_t s ) { size_t t = n * s; void* p = ftw_malloc( t ); if( p ) ftw_memset( p, 0, t ); return p; }
void* ftw_realloc( void* p, size_t n ) {
  if( !p ) return ftw_malloc( n );
  if( !n ) { ftw_free( p ); return 0; }
  block* b = (block*)( (unsigned char*)p - HDR );
  if( b->size >= n ) return p;
  void* q = ftw_malloc( n ); if( !q ) return 0;
  ftw_memcpy( q, p, b->size ); ftw_free( p ); return q;
}
int ftw_memcmp( const void* x, const void* y, size_t n ) { const unsigned char* a = x; const unsigned char* b = y; for( ; n; n--, a++, b++ ) if( *a != *b ) return *a - *b; return 0; }
void* ftw_memchr( const void* s, int c, size_t n ) { const unsigned char* p = s; for( ; n; n--, p++ ) if( *p == (unsigned char)c ) return (void*)p; return 0; }
size_t ftw_strlen( const char* s ) { size_t n = 0; while( s[n] ) n++; return n; }
int ftw_strcmp( const char* a, const char* b ) { while( *a && *a == *b ) { a++; b++; } return (unsigned char)*a - (unsigned char)*b; }
int ftw_strncmp( const char* a, const char* b, size_t n ) { for( ; n; n--, a++, b++ ) { if( *a != *b ) return (unsigned char)*a - (unsigned char)*b; if( !*a ) return 0; } return 0; }
char* ftw_strcpy( char* d, const char* s ) { char* r = d; while( ( *d++ = *s++ ) ) {} return r; }
char* ftw_strncpy( char* d, const char* s, size_t n ) { char* r = d; for( ; n && *s; n-- ) *d++ = *s++; for( ; n; n-- ) *d++ = 0; return r; }
char* ftw_strcat( char* d, const char* s ) { ftw_strcpy( d + ftw_strlen( d ), s ); return d; }
char* ftw_strrchr( const char* s, int c ) { const char* r = 0; do { if( *s == (char)c ) r = s; } while( *s++ ); return (char*)r; }
char* ftw_strstr( const char* h, const char* n ) {
  size_t l = ftw_strlen( n ); if( !l ) return (char*)h;
  for( ; *h; h++ ) if( !ftw_strncmp( h, n, l ) ) return (char*)h;
  return 0;
}
char* ftw_getenv( const char* n ) { (void)n; return 0; }   /* no FREETYPE_PROPERTIES: the defaults, as a desktop without it */
long ftw_strtol( const char* s, char** e, int base ) {
  long v = 0; int neg = 0;
  while( *s == ' ' || *s == '\t' ) s++;
  if( *s == '-' || *s == '+' ) neg = *s++ == '-';
  if( !base ) base = 10;
  for( ;; s++ ) {
    int d = *s >= '0' && *s <= '9' ? *s - '0' : *s >= 'a' && *s <= 'z' ? *s - 'a' + 10 : *s >= 'A' && *s <= 'Z' ? *s - 'A' + 10 : 99;
    if( d >= base ) break;
    v = v * base + d;
  }
  if( e ) *e = (char*)s;
  return neg ? -v : v;
}
/* insertion sort: qsort's contract without its order of equal elements, which FreeType's callers do not depend on */
void ftw_qsort( void* base, size_t n, size_t sz, int (*cmp)( const void*, const void* ) ) {
  unsigned char* a = base; unsigned char tmp[ 64 ];
  if( sz > sizeof tmp ) __builtin_trap();
  for( size_t i = 1; i < n; i++ ) {
    ftw_memcpy( tmp, a + i * sz, sz );
    size_t j = i;
    while( j > 0 && cmp( a + ( j - 1 ) * sz, tmp ) > 0 ) { ftw_memcpy( a + j * sz, a + ( j - 1 ) * sz, sz ); j--; }
    ftw_memcpy( a + j * sz, tmp, sz );
  }
}
/* snprintf: only "%s", "%d", "%u", "%ld", "%lu", "%x", "%%" (FreeType's glyph-name and property paths) */
int ftw_snprintf( char* out, size_t cap, const char* f, ... ) {
  va_list ap; va_start( ap, f ); size_t n = 0;
#define PUT( c ) do { if( n + 1 < cap ) out[n] = (c); n++; } while( 0 )
  for( ; *f; f++ ) {
    if( *f != '%' ) { PUT( *f ); continue; }
    f++; int lng = 0; while( *f == 'l' ) { lng = 1; f++; }
    if( *f == 's' ) { const char* s = va_arg( ap, const char* ); while( *s ) PUT( *s++ ); }
    else if( *f == 'd' || *f == 'u' || *f == 'x' ) {
      unsigned long u; int neg = 0; unsigned base = *f == 'x' ? 16 : 10;
      if( *f == 'd' ) { long v = lng ? va_arg( ap, long ) : va_arg( ap, int ); neg = v < 0; u = neg ? -(unsigned long)v : (unsigned long)v; }
      else u = lng ? va_arg( ap, unsigned long ) : va_arg( ap, unsigned );
      char buf[ 24 ]; int k = 0; do { buf[k++] = "0123456789abcdef"[u % base]; u /= base; } while( u );
      if( neg ) PUT( '-' ); while( k ) PUT( buf[--k] );
    } else PUT( *f );
  }
#undef PUT
  if( cap ) out[ n < cap ? n : cap - 1 ] = 0;
  va_end( ap ); return (int)n;
}
/* the compiler's own calls for struct copies and clears */
void* memcpy( void* d, const void* s, size_t n ) { return ftw_memcpy( d, s, n ); }
void* memmove( void* d, const void* s, size_t n ) { return ftw_memmove( d, s, n ); }
void* memset( void* d, int c, size_t n ) { return ftw_memset( d, c, n ); }
int memcmp( const void* a, const void* b, size_t n ) { return ftw_memcmp( a, b, n ); }
