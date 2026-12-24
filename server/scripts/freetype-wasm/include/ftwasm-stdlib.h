/* ftwasm-stdlib.h — FreeType's ftstdlib.h for a freestanding wasm32 build (no libc): the same ft_* names, bound to the
 * small C library in libc.c.  Selected with -DFT_CONFIG_STANDARD_LIBRARY_H="<ftwasm-stdlib.h>". */
#ifndef FTWASM_STDLIB_H_
#define FTWASM_STDLIB_H_

#include <stddef.h>
#include <limits.h>
#include <stdarg.h>

#define ft_ptrdiff_t  ptrdiff_t

#define FT_CHAR_BIT    CHAR_BIT
#define FT_USHORT_MAX  USHRT_MAX
#define FT_INT_MAX     INT_MAX
#define FT_INT_MIN     INT_MIN
#define FT_UINT_MAX    UINT_MAX
#define FT_LONG_MIN    LONG_MIN
#define FT_LONG_MAX    LONG_MAX
#define FT_ULONG_MAX   ULONG_MAX
#ifdef LLONG_MAX
#define FT_LLONG_MAX   LLONG_MAX
#define FT_LLONG_MIN   LLONG_MIN
#define FT_ULLONG_MAX  ULLONG_MAX
#endif

void*  ftw_memchr( const void*, int, size_t );
int    ftw_memcmp( const void*, const void*, size_t );
void*  ftw_memcpy( void*, const void*, size_t );
void*  ftw_memmove( void*, const void*, size_t );
void*  ftw_memset( void*, int, size_t );
char*  ftw_strcat( char*, const char* );
int    ftw_strcmp( const char*, const char* );
char*  ftw_strcpy( char*, const char* );
size_t ftw_strlen( const char* );
int    ftw_strncmp( const char*, const char*, size_t );
char*  ftw_strncpy( char*, const char*, size_t );
char*  ftw_strrchr( const char*, int );
char*  ftw_strstr( const char*, const char* );
void   ftw_qsort( void*, size_t, size_t, int (*)( const void*, const void* ) );
long   ftw_strtol( const char*, char**, int );
char*  ftw_getenv( const char* );
int    ftw_snprintf( char*, size_t, const char*, ... );
void*  ftw_malloc( size_t );
void*  ftw_calloc( size_t, size_t );
void*  ftw_realloc( void*, size_t );
void   ftw_free( void* );

#define ft_memchr   ftw_memchr
#define ft_memcmp   ftw_memcmp
#define ft_memcpy   ftw_memcpy
#define ft_memmove  ftw_memmove
#define ft_memset   ftw_memset
#define ft_strcat   ftw_strcat
#define ft_strcmp   ftw_strcmp
#define ft_strcpy   ftw_strcpy
#define ft_strlen   ftw_strlen
#define ft_strncmp  ftw_strncmp
#define ft_strncpy  ftw_strncpy
#define ft_strrchr  ftw_strrchr
#define ft_strstr   ftw_strstr

/* no files: faces are opened from memory (ftsystem.c's FT_Stream_Open refuses a path) */
#define FT_FILE      void
#define ft_fclose( f )            ( (void)(f), 0 )
#define ft_fopen( n, m )          ( (void)(n), (void)(m), (void*)0 )
#define ft_fread( b, s, n, f )    ( (void)(b), (void)(s), (void)(n), (void)(f), 0 )
#define ft_fseek( f, o, w )       ( (void)(f), (void)(o), (void)(w), -1 )
#define ft_ftell( f )             ( (void)(f), -1L )
#define ft_snprintf  ftw_snprintf

#define ft_qsort  ftw_qsort
#define ft_scalloc   ftw_calloc
#define ft_sfree     ftw_free
#define ft_smalloc   ftw_malloc
#define ft_srealloc  ftw_realloc
#define ft_strtol  ftw_strtol
#define ft_getenv  ftw_getenv

/* setjmp / longjmp: wasm32 without exception handling has neither.  FreeType uses them for its validators
 * (FT_INVALID_* in sfnt/ttcmap.c) and the rasterizers, which are not built: a longjmp traps, and the JS side
 * reports the face as unusable (the caller falls back to the unhinted outline). */
typedef int ftw_jmp_buf[ 1 ];
#define ft_jmp_buf     ftw_jmp_buf
#define ft_longjmp( b, v )  ( (void)(b), (void)(v), __builtin_trap() )
#define ft_setjmp( b )      ( (void)(b), 0 )

#endif
