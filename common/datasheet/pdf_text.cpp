/*
 * This program source code file is part of Junction, a KiCad fork.
 *
 * This program is free software: you can redistribute it and/or modify it
 * under the terms of the GNU General Public License as published by the
 * Free Software Foundation, either version 3 of the License, or (at your
 * option) any later version.
 *
 * This program is distributed in the hope that it will be useful, but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 * General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License along
 * with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

#include <datasheet/pdf_text.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <functional>
#include <map>
#include <memory>
#include <set>

#include <zlib.h>

namespace DATASHEET
{

namespace
{

// ------------------------------------------------------------------------------------------------ objects

struct OBJ;
using OBJP = std::shared_ptr<OBJ>;

struct OBJ
{
    enum KIND { NUL, BOOL, NUM, STR, NAME, ARR, DICT, REF, STREAM, OP };

    KIND                        t = NUL;
    double                      num = 0;
    bool                        b = false;
    std::string                 s;       // string bytes, name, operator
    std::vector<OBJP>           arr;
    std::map<std::string, OBJP> dict;
    int                         ref = 0, gen = 0;
    std::string                 raw;     // stream bytes as stored

    const OBJP* get( const std::string& aKey ) const
    {
        auto it = dict.find( aKey );
        return it == dict.end() ? nullptr : &it->second;
    }
};

OBJP mk( OBJ::KIND aKind )
{
    OBJP o = std::make_shared<OBJ>();
    o->t = aKind;
    return o;
}


bool isWhite( unsigned char c )
{
    return c == 0 || c == 9 || c == 10 || c == 12 || c == 13 || c == 32;
}


bool isDelim( unsigned char c )
{
    return c == '(' || c == ')' || c == '<' || c == '>' || c == '[' || c == ']' || c == '{' || c == '}' || c == '/'
           || c == '%';
}


/// A lexer and parser of PDF objects over a byte range; also reads content streams (operators are OP objects).
struct PARSER
{
    const std::string& d;
    size_t             p;
    size_t             end;

    PARSER( const std::string& aData, size_t aPos = 0, size_t aEnd = std::string::npos ) :
            d( aData ), p( aPos ), end( std::min( aEnd, aData.size() ) )
    {
    }

    void skipWhite()
    {
        while( p < end )
        {
            unsigned char c = d[p];

            if( isWhite( c ) )
                p++;
            else if( c == '%' )
            {
                while( p < end && d[p] != '\n' && d[p] != '\r' )
                    p++;
            }
            else
                break;
        }
    }

    bool atEnd()
    {
        skipWhite();
        return p >= end;
    }

    std::string token()
    {
        size_t s = p;

        while( p < end && !isWhite( d[p] ) && !isDelim( d[p] ) )
            p++;

        return d.substr( s, p - s );
    }

    static bool isNumber( const std::string& t )
    {
        if( t.empty() )
            return false;

        bool digit = false;

        for( size_t i = 0; i < t.size(); i++ )
        {
            char c = t[i];

            if( c >= '0' && c <= '9' )
                digit = true;
            else if( ( c == '-' || c == '+' ) && i == 0 )
                continue;
            else if( c != '.' )
                return false;
        }

        return digit;
    }

    std::string litString()
    {
        // after '('
        std::string out;
        int         depth = 1;

        while( p < end )
        {
            char c = d[p++];

            if( c == '\\' )
            {
                if( p >= end )
                    break;

                char e = d[p++];

                switch( e )
                {
                case 'n': out += '\n'; break;
                case 'r': out += '\r'; break;
                case 't': out += '\t'; break;
                case 'b': out += '\b'; break;
                case 'f': out += '\f'; break;
                case '\r':
                    if( p < end && d[p] == '\n' )
                        p++;

                    break;
                case '\n': break;
                default:
                    if( e >= '0' && e <= '7' )
                    {
                        int v = e - '0';

                        for( int k = 0; k < 2 && p < end && d[p] >= '0' && d[p] <= '7'; k++ )
                            v = v * 8 + ( d[p++] - '0' );

                        out += char( v & 0xFF );
                    }
                    else
                    {
                        out += e;
                    }
                }
            }
            else if( c == '(' )
            {
                depth++;
                out += c;
            }
            else if( c == ')' )
            {
                if( --depth == 0 )
                    break;

                out += c;
            }
            else
            {
                out += c;
            }
        }

        return out;
    }

    std::string hexString()
    {
        // after '<'
        std::string out;
        int         hi = -1;

        while( p < end && d[p] != '>' )
        {
            char c = d[p++];
            int  v = -1;

            if( c >= '0' && c <= '9' )
                v = c - '0';
            else if( c >= 'a' && c <= 'f' )
                v = c - 'a' + 10;
            else if( c >= 'A' && c <= 'F' )
                v = c - 'A' + 10;

            if( v < 0 )
                continue;

            if( hi < 0 )
                hi = v;
            else
            {
                out += char( hi * 16 + v );
                hi = -1;
            }
        }

        if( hi >= 0 )
            out += char( hi * 16 );

        if( p < end )
            p++;

        return out;
    }

    std::string name()
    {
        // after '/'
        std::string out;

        while( p < end && !isWhite( d[p] ) && !isDelim( d[p] ) )
        {
            char c = d[p++];

            if( c == '#' && p + 1 < end && isxdigit( (unsigned char) d[p] ) && isxdigit( (unsigned char) d[p + 1] ) )
            {
                out += char( std::stoi( d.substr( p, 2 ), nullptr, 16 ) );
                p += 2;
            }
            else
            {
                out += c;
            }
        }

        return out;
    }

    /// The next object, or null at the end.  `aOps` lets bare keywords through as OP objects (content streams).
    OBJP next( bool aOps = false, int aDepth = 0 )
    {
        skipWhite();

        if( p >= end || aDepth > 200 )
            return nullptr;

        char c = d[p];

        if( c == '/' )
        {
            p++;
            OBJP o = mk( OBJ::NAME );
            o->s = name();
            return o;
        }

        if( c == '(' )
        {
            p++;
            OBJP o = mk( OBJ::STR );
            o->s = litString();
            return o;
        }

        if( c == '<' )
        {
            if( p + 1 < end && d[p + 1] == '<' )
            {
                p += 2;
                OBJP o = mk( OBJ::DICT );

                while( true )
                {
                    skipWhite();

                    if( p >= end )
                        break;

                    if( d[p] == '>' )
                    {
                        p += ( p + 1 < end && d[p + 1] == '>' ) ? 2 : 1;
                        break;
                    }

                    OBJP key = next( false, aDepth + 1 );

                    if( !key )
                        break;

                    if( key->t != OBJ::NAME )
                        continue;

                    OBJP val = next( false, aDepth + 1 );

                    if( !val )
                        break;

                    o->dict[key->s] = val;
                }

                return o;
            }

            p++;
            OBJP o = mk( OBJ::STR );
            o->s = hexString();
            return o;
        }

        if( c == '[' )
        {
            p++;
            OBJP o = mk( OBJ::ARR );

            while( true )
            {
                skipWhite();

                if( p >= end )
                    break;

                if( d[p] == ']' )
                {
                    p++;
                    break;
                }

                OBJP v = next( aOps, aDepth + 1 );

                if( !v )
                    break;

                o->arr.push_back( v );
            }

            return o;
        }

        if( c == ']' || c == '>' || c == ')' || c == '{' || c == '}' )
        {
            p++;
            return next( aOps, aDepth );
        }

        std::string t = token();

        if( t.empty() )
        {
            p++;
            return next( aOps, aDepth );
        }

        if( isNumber( t ) )
        {
            OBJP o = mk( OBJ::NUM );
            o->num = atof( t.c_str() );

            // "n g R"
            if( !aOps && t.find( '.' ) == std::string::npos && t[0] != '-' && t[0] != '+' )
            {
                size_t save = p;
                skipWhite();
                std::string g = token();

                if( !g.empty() && isNumber( g ) && g.find( '.' ) == std::string::npos )
                {
                    skipWhite();

                    if( p < end && d[p] == 'R' && ( p + 1 >= end || isWhite( d[p + 1] ) || isDelim( d[p + 1] ) ) )
                    {
                        p++;
                        OBJP r = mk( OBJ::REF );
                        r->ref = atoi( t.c_str() );
                        r->gen = atoi( g.c_str() );
                        return r;
                    }
                }

                p = save;
            }

            return o;
        }

        if( t == "true" || t == "false" )
        {
            OBJP o = mk( OBJ::BOOL );
            o->b = t == "true";
            return o;
        }

        if( t == "null" )
            return mk( OBJ::NUL );

        OBJP o = mk( OBJ::OP );
        o->s = t;
        return o;
    }
};

// ------------------------------------------------------------------------------------------------ crypto

struct MD5
{
    static std::string digest( const std::string& aMsg )
    {
        static const uint32_t K[64] = {
            0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
            0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
            0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
            0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
            0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
            0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
            0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
            0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391
        };
        static const int R[64] = { 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9,  14, 20, 5, 9,
                                   14, 20, 5, 9,  14, 20, 5, 9,  14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
                                   4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21 };
        uint32_t h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476;
        std::string m = aMsg;
        uint64_t    bits = uint64_t( aMsg.size() ) * 8;
        m += char( 0x80 );

        while( m.size() % 64 != 56 )
            m += char( 0 );

        for( int i = 0; i < 8; i++ )
            m += char( ( bits >> ( 8 * i ) ) & 0xFF );

        for( size_t off = 0; off < m.size(); off += 64 )
        {
            uint32_t w[16];

            for( int i = 0; i < 16; i++ )
            {
                const unsigned char* b = (const unsigned char*) m.data() + off + i * 4;
                w[i] = uint32_t( b[0] ) | ( uint32_t( b[1] ) << 8 ) | ( uint32_t( b[2] ) << 16 )
                       | ( uint32_t( b[3] ) << 24 );
            }

            uint32_t a = h0, b = h1, c = h2, dd = h3;

            for( int i = 0; i < 64; i++ )
            {
                uint32_t f;
                int      g;

                if( i < 16 )
                {
                    f = ( b & c ) | ( ~b & dd );
                    g = i;
                }
                else if( i < 32 )
                {
                    f = ( dd & b ) | ( ~dd & c );
                    g = ( 5 * i + 1 ) % 16;
                }
                else if( i < 48 )
                {
                    f = b ^ c ^ dd;
                    g = ( 3 * i + 5 ) % 16;
                }
                else
                {
                    f = c ^ ( b | ~dd );
                    g = ( 7 * i ) % 16;
                }

                uint32_t tmp = dd;
                dd = c;
                c = b;
                uint32_t x = a + f + K[i] + w[g];
                b = b + ( ( x << R[i] ) | ( x >> ( 32 - R[i] ) ) );
                a = tmp;
            }

            h0 += a;
            h1 += b;
            h2 += c;
            h3 += dd;
        }

        std::string out;

        for( uint32_t h : { h0, h1, h2, h3 } )
            for( int i = 0; i < 4; i++ )
                out += char( ( h >> ( 8 * i ) ) & 0xFF );

        return out;
    }
};


std::string rc4( const std::string& aKey, const std::string& aData )
{
    unsigned char s[256];

    for( int i = 0; i < 256; i++ )
        s[i] = (unsigned char) i;

    if( aKey.empty() )
        return aData;

    for( int i = 0, j = 0; i < 256; i++ )
    {
        j = ( j + s[i] + (unsigned char) aKey[i % aKey.size()] ) & 0xFF;
        std::swap( s[i], s[j] );
    }

    std::string out( aData.size(), '\0' );
    int         i = 0, j = 0;

    for( size_t k = 0; k < aData.size(); k++ )
    {
        i = ( i + 1 ) & 0xFF;
        j = ( j + s[i] ) & 0xFF;
        std::swap( s[i], s[j] );
        out[k] = char( (unsigned char) aData[k] ^ s[( s[i] + s[j] ) & 0xFF] );
    }

    return out;
}


/// AES-128 in CBC mode, decrypting (the IV is the first block), as the PDF's AESV2 crypt filter stores it.
struct AES128
{
    unsigned char rk[176];

    static unsigned char sbox( int i )
    {
        static const unsigned char box[256] = {
            0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
            0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
            0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
            0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
            0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
            0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
            0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
            0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
            0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
            0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
            0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
            0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
            0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
            0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
            0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
            0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16
        };

        return box[i];
    }

    static unsigned char inv( int i )
    {
        static unsigned char box[256];
        static bool          made = false;

        if( !made )
        {
            for( int k = 0; k < 256; k++ )
                box[sbox( k )] = (unsigned char) k;

            made = true;
        }

        return box[i];
    }

    static unsigned char mul( unsigned char a, unsigned char b )
    {
        unsigned char r = 0;

        while( b )
        {
            if( b & 1 )
                r ^= a;

            a = ( a << 1 ) ^ ( a & 0x80 ? 0x1B : 0 );
            b >>= 1;
        }

        return r;
    }

    explicit AES128( const std::string& aKey )
    {
        memcpy( rk, aKey.data(), 16 );
        unsigned char rcon = 1;

        for( int i = 16; i < 176; i += 4 )
        {
            unsigned char t[4] = { rk[i - 4], rk[i - 3], rk[i - 2], rk[i - 1] };

            if( i % 16 == 0 )
            {
                unsigned char u = t[0];
                t[0] = sbox( t[1] ) ^ rcon;
                t[1] = sbox( t[2] );
                t[2] = sbox( t[3] );
                t[3] = sbox( u );
                rcon = mul( rcon, 2 );
            }

            for( int k = 0; k < 4; k++ )
                rk[i + k] = rk[i - 16 + k] ^ t[k];
        }
    }

    void decryptBlock( unsigned char* s ) const
    {
        for( int k = 0; k < 16; k++ )
            s[k] ^= rk[160 + k];

        for( int round = 9; round >= 0; round-- )
        {
            // inverse shift rows
            unsigned char t[16];

            for( int c = 0; c < 4; c++ )
                for( int r = 0; r < 4; r++ )
                    t[( ( c + r ) % 4 ) * 4 + r] = s[c * 4 + r];

            for( int k = 0; k < 16; k++ )
                s[k] = inv( t[k] ) ^ rk[round * 16 + k];

            if( round == 0 )
                break;

            for( int c = 0; c < 4; c++ )
            {
                unsigned char* col = s + c * 4;
                unsigned char  a0 = col[0], a1 = col[1], a2 = col[2], a3 = col[3];
                col[0] = mul( a0, 14 ) ^ mul( a1, 11 ) ^ mul( a2, 13 ) ^ mul( a3, 9 );
                col[1] = mul( a0, 9 ) ^ mul( a1, 14 ) ^ mul( a2, 11 ) ^ mul( a3, 13 );
                col[2] = mul( a0, 13 ) ^ mul( a1, 9 ) ^ mul( a2, 14 ) ^ mul( a3, 11 );
                col[3] = mul( a0, 11 ) ^ mul( a1, 13 ) ^ mul( a2, 9 ) ^ mul( a3, 14 );
            }
        }
    }

    std::string cbc( const std::string& aData ) const
    {
        if( aData.size() < 32 || aData.size() % 16 )
            return std::string();

        std::string out;
        unsigned char prev[16];
        memcpy( prev, aData.data(), 16 );

        for( size_t off = 16; off < aData.size(); off += 16 )
        {
            unsigned char blk[16];
            memcpy( blk, aData.data() + off, 16 );
            unsigned char save[16];
            memcpy( save, blk, 16 );
            decryptBlock( blk );

            for( int k = 0; k < 16; k++ )
                out += char( blk[k] ^ prev[k] );

            memcpy( prev, save, 16 );
        }

        unsigned char pad = out.empty() ? 0 : (unsigned char) out.back();

        if( pad >= 1 && pad <= 16 && pad <= out.size() )
            out.resize( out.size() - pad );

        return out;
    }
};

// ------------------------------------------------------------------------------------------------ filters

std::string inflate( const std::string& aIn )
{
    std::string out;
    z_stream    zs;
    memset( &zs, 0, sizeof( zs ) );

    if( inflateInit( &zs ) != Z_OK )
        return out;

    zs.next_in = (Bytef*) aIn.data();
    zs.avail_in = (uInt) aIn.size();
    char buf[65536];

    while( true )
    {
        zs.next_out = (Bytef*) buf;
        zs.avail_out = sizeof( buf );
        int r = ::inflate( &zs, Z_NO_FLUSH );
        out.append( buf, sizeof( buf ) - zs.avail_out );

        if( r == Z_STREAM_END || r != Z_OK || out.size() > 200u * 1024 * 1024 )
            break;

        if( zs.avail_in == 0 && zs.avail_out != 0 )
            break;
    }

    inflateEnd( &zs );

    if( out.empty() && aIn.size() > 2 )
    {
        // a raw deflate stream without the zlib header
        memset( &zs, 0, sizeof( zs ) );

        if( inflateInit2( &zs, -15 ) == Z_OK )
        {
            zs.next_in = (Bytef*) aIn.data();
            zs.avail_in = (uInt) aIn.size();

            while( true )
            {
                zs.next_out = (Bytef*) buf;
                zs.avail_out = sizeof( buf );
                int r = ::inflate( &zs, Z_NO_FLUSH );
                out.append( buf, sizeof( buf ) - zs.avail_out );

                if( r != Z_OK || ( zs.avail_in == 0 && zs.avail_out != 0 ) )
                    break;
            }

            inflateEnd( &zs );
        }
    }

    return out;
}


std::string lzw( const std::string& aIn, int aEarly )
{
    std::string              out;
    std::vector<std::string> table;
    auto reset = [&]()
    {
        table.clear();

        for( int i = 0; i < 256; i++ )
            table.push_back( std::string( 1, char( i ) ) );

        table.push_back( "" );
        table.push_back( "" );
    };
    reset();
    int         bits = 9;
    uint32_t    acc = 0;
    int         have = 0;
    std::string prev;
    bool        first = true;

    for( unsigned char c : aIn )
    {
        acc = ( acc << 8 ) | c;
        have += 8;

        while( have >= bits )
        {
            int code = ( acc >> ( have - bits ) ) & ( ( 1 << bits ) - 1 );
            have -= bits;

            if( code == 256 )
            {
                reset();
                bits = 9;
                first = true;
                continue;
            }

            if( code == 257 )
                return out;

            std::string entry;

            if( code < (int) table.size() )
                entry = table[code];
            else if( !first )
                entry = prev + prev[0];
            else
                return out;

            out += entry;

            if( !first )
                table.push_back( prev + entry[0] );

            prev = entry;
            first = false;
            int size = (int) table.size() + aEarly;

            if( size >= 4096 )
                bits = 12;
            else if( size >= 2048 )
                bits = 12;
            else if( size >= 1024 )
                bits = 11;
            else if( size >= 512 )
                bits = 10;
        }
    }

    return out;
}


std::string asciiHex( const std::string& aIn )
{
    std::string out;
    int         hi = -1;

    for( char c : aIn )
    {
        if( c == '>' )
            break;

        int v = -1;

        if( c >= '0' && c <= '9' )
            v = c - '0';
        else if( c >= 'a' && c <= 'f' )
            v = c - 'a' + 10;
        else if( c >= 'A' && c <= 'F' )
            v = c - 'A' + 10;

        if( v < 0 )
            continue;

        if( hi < 0 )
            hi = v;
        else
        {
            out += char( hi * 16 + v );
            hi = -1;
        }
    }

    if( hi >= 0 )
        out += char( hi * 16 );

    return out;
}


std::string ascii85( const std::string& aIn )
{
    std::string out;
    uint32_t    acc = 0;
    int         n = 0;

    for( size_t i = 0; i < aIn.size(); i++ )
    {
        char c = aIn[i];

        if( c == '~' )
            break;

        if( isWhite( c ) || ( c == '<' && i + 1 < aIn.size() && aIn[i + 1] == '~' ) )
        {
            if( c == '<' )
                i++;

            continue;
        }

        if( c == 'z' && n == 0 )
        {
            out.append( 4, '\0' );
            continue;
        }

        if( c < '!' || c > 'u' )
            continue;

        acc = acc * 85 + ( c - '!' );

        if( ++n == 5 )
        {
            for( int k = 3; k >= 0; k-- )
                out += char( ( acc >> ( 8 * k ) ) & 0xFF );

            acc = 0;
            n = 0;
        }
    }

    if( n > 1 )
    {
        for( int k = n; k < 5; k++ )
            acc = acc * 85 + 84;

        for( int k = 3; k >= 5 - n; k-- )
            out += char( ( acc >> ( 8 * k ) ) & 0xFF );
    }

    return out;
}


std::string unpredict( const std::string& aIn, int aPredictor, int aColors, int aBpc, int aColumns )
{
    if( aPredictor < 10 )
        return aIn;

    int         bpp = std::max( 1, ( aColors * aBpc + 7 ) / 8 );
    int         row = ( aColors * aBpc * aColumns + 7 ) / 8;
    std::string out;
    std::string prev( row, '\0' );

    for( size_t off = 0; off + 1 + row <= aIn.size(); off += row + 1 )
    {
        int         type = (unsigned char) aIn[off];
        std::string cur = aIn.substr( off + 1, row );

        for( int i = 0; i < row; i++ )
        {
            int a = i >= bpp ? (unsigned char) cur[i - bpp] : 0;
            int b = (unsigned char) prev[i];
            int c = i >= bpp ? (unsigned char) prev[i - bpp] : 0;
            int x = (unsigned char) cur[i];

            switch( type )
            {
            case 1: x += a; break;
            case 2: x += b; break;
            case 3: x += ( a + b ) / 2; break;
            case 4:
            {
                int pp = a + b - c, pa = std::abs( pp - a ), pb = std::abs( pp - b ), pc = std::abs( pp - c );
                x += ( pa <= pb && pa <= pc ) ? a : ( pb <= pc ? b : c );
                break;
            }
            default: break;
            }

            cur[i] = char( x & 0xFF );
        }

        out += cur;
        prev = cur;
    }

    return out;
}

// ------------------------------------------------------------------------------------------------ the document

std::string utf8( uint32_t cp )
{
    std::string out;

    if( cp < 0x80 )
        out += char( cp );
    else if( cp < 0x800 )
    {
        out += char( 0xC0 | ( cp >> 6 ) );
        out += char( 0x80 | ( cp & 0x3F ) );
    }
    else if( cp < 0x10000 )
    {
        out += char( 0xE0 | ( cp >> 12 ) );
        out += char( 0x80 | ( ( cp >> 6 ) & 0x3F ) );
        out += char( 0x80 | ( cp & 0x3F ) );
    }
    else
    {
        out += char( 0xF0 | ( cp >> 18 ) );
        out += char( 0x80 | ( ( cp >> 12 ) & 0x3F ) );
        out += char( 0x80 | ( ( cp >> 6 ) & 0x3F ) );
        out += char( 0x80 | ( cp & 0x3F ) );
    }

    return out;
}


/// UTF-16BE bytes (a ToUnicode value) as UTF-8.
std::string utf16be( const std::string& aBytes )
{
    std::string out;

    for( size_t i = 0; i + 1 < aBytes.size(); i += 2 )
    {
        uint32_t u = ( (unsigned char) aBytes[i] << 8 ) | (unsigned char) aBytes[i + 1];

        if( u >= 0xD800 && u < 0xDC00 && i + 3 < aBytes.size() )
        {
            uint32_t l = ( (unsigned char) aBytes[i + 2] << 8 ) | (unsigned char) aBytes[i + 3];
            u = 0x10000 + ( ( u - 0xD800 ) << 10 ) + ( l - 0xDC00 );
            i += 2;
        }

        out += utf8( u );
    }

    if( aBytes.size() == 1 )
        out += utf8( (unsigned char) aBytes[0] );

    return out;
}


struct DOC
{
    const std::string&                       data;
    std::map<int, std::pair<size_t, size_t>> where;      // object number -> (file offset, order)
    std::map<int, std::pair<int, int>>       inStream;   // object number -> (object stream, index)
    std::map<int, size_t>                    inStreamOrder;
    std::map<int, OBJP>                      cache;
    std::map<int, std::vector<OBJP>>         streamObjs;
    OBJP                                     trailer = mk( OBJ::DICT );
    // encryption
    bool        encrypted = false;
    bool        aes = false;
    std::string key;
    int         encryptObj = -1;
    std::string error;

    explicit DOC( const std::string& aData ) : data( aData ) {}

    OBJP resolve( const OBJP& o, int aDepth = 0 )
    {
        if( !o || o->t != OBJ::REF || aDepth > 32 )
            return o;

        return resolve( object( o->ref ), aDepth + 1 );
    }

    OBJP get( const OBJP& aDict, const std::string& aKey )
    {
        OBJP d = resolve( aDict );

        if( !d || ( d->t != OBJ::DICT && d->t != OBJ::STREAM ) )
            return nullptr;

        const OBJP* v = d->get( aKey );
        return v ? resolve( *v ) : nullptr;
    }

    double num( const OBJP& aDict, const std::string& aKey, double aDefault )
    {
        OBJP v = get( aDict, aKey );
        return v && v->t == OBJ::NUM ? v->num : aDefault;
    }

    std::string nameOf( const OBJP& aDict, const std::string& aKey )
    {
        OBJP v = get( aDict, aKey );
        return v && v->t == OBJ::NAME ? v->s : std::string();
    }

    void decryptStrings( const OBJP& o, int aNum, int aGen, int aDepth = 0 )
    {
        if( !o || aDepth > 50 )
            return;

        if( o->t == OBJ::STR )
            o->s = decrypt( o->s, aNum, aGen );
        else if( o->t == OBJ::ARR )
            for( OBJP& v : o->arr )
                decryptStrings( v, aNum, aGen, aDepth + 1 );
        else if( o->t == OBJ::DICT || o->t == OBJ::STREAM )
            for( auto& [k, v] : o->dict )
                decryptStrings( v, aNum, aGen, aDepth + 1 );
    }

    std::string objectKey( int aNum, int aGen )
    {
        std::string k = key;
        k += char( aNum & 0xFF );
        k += char( ( aNum >> 8 ) & 0xFF );
        k += char( ( aNum >> 16 ) & 0xFF );
        k += char( aGen & 0xFF );
        k += char( ( aGen >> 8 ) & 0xFF );

        if( aes )
            k += "sAlT";

        std::string h = MD5::digest( k );
        return h.substr( 0, std::min<size_t>( key.size() + 5, 16 ) );
    }

    std::string decrypt( const std::string& aData, int aNum, int aGen )
    {
        if( !encrypted || aNum == encryptObj )
            return aData;

        std::string k = objectKey( aNum, aGen );
        return aes ? AES128( k ).cbc( aData ) : rc4( k, aData );
    }

    /// Reads the indirect object at a file offset ("n g obj ...").
    OBJP parseAt( size_t aOffset, int aNum )
    {
        PARSER ps( data, aOffset );
        OBJP   n = ps.next();
        OBJP   g = ps.next();
        OBJP   kw = ps.next( true );

        if( !n || !g || !kw || kw->t != OBJ::OP || kw->s != "obj" )
            return nullptr;

        int  gen = (int) g->num;
        OBJP o = ps.next();

        if( !o )
            return nullptr;

        decryptStrings( o, aNum, gen );
        ps.skipWhite();

        if( o->t == OBJ::DICT && data.compare( ps.p, 6, "stream" ) == 0 )
        {
            size_t s = ps.p + 6;

            if( s < data.size() && data[s] == '\r' )
                s++;

            if( s < data.size() && data[s] == '\n' )
                s++;

            size_t      len = 0;
            const OBJP* lv = o->get( "Length" );
            OBJP        l = lv ? *lv : nullptr;

            if( l && l->t == OBJ::REF && l->ref != aNum )
                l = resolve( l );

            if( l && l->t == OBJ::NUM && l->num >= 0 )
                len = (size_t) l->num;

            bool ok = len > 0 && s + len <= data.size();

            if( ok )
            {
                // the length must land just before "endstream"
                size_t e = s + len;

                while( e < data.size() && e < s + len + 4 && isWhite( data[e] ) )
                    e++;

                ok = data.compare( e, 9, "endstream" ) == 0;
            }

            if( !ok )
            {
                size_t e = data.find( "endstream", s );

                if( e == std::string::npos )
                    e = data.size();

                len = e - s;

                while( len > 0 && ( data[s + len - 1] == '\n' || data[s + len - 1] == '\r' ) )
                    len--;
            }

            o->t = OBJ::STREAM;
            o->raw = data.substr( s, len );
            o->ref = aNum;
            o->gen = gen;
        }

        return o;
    }

    std::string streamData( const OBJP& aStream )
    {
        OBJP st = resolve( aStream );

        if( !st || st->t != OBJ::STREAM )
            return std::string();

        std::string bytes = st->raw;
        std::string type = nameOf( st, "Type" );

        if( encrypted && type != "XRef" && st->ref > 0 )
        {
            bool identity = false;
            OBJP filters = get( st, "Filter" );

            if( filters && filters->t == OBJ::ARR && !filters->arr.empty() && filters->arr[0]->t == OBJ::NAME
                && filters->arr[0]->s == "Crypt" )
                identity = true;

            if( !identity )
                bytes = decrypt( bytes, st->ref, st->gen );
        }

        OBJP              f = get( st, "Filter" );
        OBJP              parms = get( st, "DecodeParms" );
        std::vector<OBJP> fl, pl;

        if( f && f->t == OBJ::NAME )
            fl.push_back( f );
        else if( f && f->t == OBJ::ARR )
            for( OBJP& x : f->arr )
                fl.push_back( resolve( x ) );

        if( parms && parms->t == OBJ::DICT )
            pl.push_back( parms );
        else if( parms && parms->t == OBJ::ARR )
            for( OBJP& x : parms->arr )
                pl.push_back( resolve( x ) );

        for( size_t i = 0; i < fl.size(); i++ )
        {
            if( !fl[i] || fl[i]->t != OBJ::NAME )
                continue;

            const std::string& name = fl[i]->s;
            OBJP               pp = i < pl.size() ? pl[i] : nullptr;

            if( name == "FlateDecode" || name == "Fl" )
                bytes = inflate( bytes );
            else if( name == "LZWDecode" || name == "LZW" )
                bytes = lzw( bytes, pp ? (int) num( pp, "EarlyChange", 1 ) : 1 );
            else if( name == "ASCIIHexDecode" || name == "AHx" )
                bytes = asciiHex( bytes );
            else if( name == "ASCII85Decode" || name == "A85" )
                bytes = ascii85( bytes );
            else if( name == "Crypt" )
                continue;
            else
                return std::string();   // an image codec: not text

            if( pp && ( name == "FlateDecode" || name == "Fl" || name == "LZWDecode" || name == "LZW" ) )
                bytes = unpredict( bytes, (int) num( pp, "Predictor", 1 ), (int) num( pp, "Colors", 1 ),
                                   (int) num( pp, "BitsPerComponent", 8 ), (int) num( pp, "Columns", 1 ) );
        }

        return bytes;
    }

    void loadObjectStream( int aNum )
    {
        if( streamObjs.count( aNum ) )
            return;

        streamObjs[aNum] = {};
        OBJP st = object( aNum );

        if( !st || st->t != OBJ::STREAM )
            return;

        std::string       bytes = streamData( st );
        int               n = (int) num( st, "N", 0 );
        size_t            first = (size_t) num( st, "First", 0 );
        PARSER            head( bytes, 0, first );
        std::vector<OBJP> objs;
        std::vector<std::pair<int, size_t>> offs;

        for( int i = 0; i < n; i++ )
        {
            OBJP a = head.next(), b = head.next();

            if( !a || !b )
                break;

            offs.push_back( { (int) a->num, (size_t) b->num } );
        }

        for( auto& [objNum, off] : offs )
        {
            PARSER ps( bytes, first + off );
            OBJP   o = ps.next();
            objs.push_back( o ? o : mk( OBJ::NUL ) );
        }

        streamObjs[aNum] = objs;
    }

    OBJP object( int aNum )
    {
        auto c = cache.find( aNum );

        if( c != cache.end() )
            return c->second;

        cache[aNum] = nullptr;   // a loop reads as null
        OBJP o;
        auto w = where.find( aNum );
        auto s = inStream.find( aNum );
        bool useStream = s != inStream.end()
                         && ( w == where.end() || inStreamOrder[aNum] > w->second.second );

        if( useStream )
        {
            loadObjectStream( s->second.first );
            const std::vector<OBJP>& objs = streamObjs[s->second.first];

            if( s->second.second < (int) objs.size() )
                o = objs[s->second.second];
        }
        else if( w != where.end() )
        {
            o = parseAt( w->second.first, aNum );
        }

        cache[aNum] = o;
        return o;
    }

    /// Finds every "n g obj" in the file (a damaged or missing cross-reference does not matter), the object
    /// streams' members, and the trailer.
    void scan()
    {
        size_t order = 0;
        size_t p = 0;
        std::vector<int> objStreams;

        while( true )
        {
            size_t at = data.find( "obj", p );

            if( at == std::string::npos )
                break;

            p = at + 3;

            if( at + 3 < data.size() && !isWhite( data[at + 3] ) && !isDelim( data[at + 3] ) )
                continue;

            // back over "n g "
            size_t q = at;

            while( q > 0 && isWhite( data[q - 1] ) )
                q--;

            size_t ge = q;

            while( q > 0 && isdigit( (unsigned char) data[q - 1] ) )
                q--;

            if( q == ge )
                continue;

            size_t gs = q;

            while( q > 0 && isWhite( data[q - 1] ) )
                q--;

            if( q == gs )
                continue;

            size_t ne = q;

            while( q > 0 && isdigit( (unsigned char) data[q - 1] ) )
                q--;

            if( q == ne || ( q > 0 && !isWhite( data[q - 1] ) && !isDelim( data[q - 1] ) ) )
                continue;

            int num = atoi( data.substr( q, ne - q ).c_str() );
            where[num] = { q, order++ };

            // skip a stream's bytes so nothing inside it reads as an object
            PARSER ps( data, at + 3 );
            OBJP   o = ps.next();
            ps.skipWhite();

            if( o && o->t == OBJ::DICT )
            {
                const OBJP* type = o->get( "Type" );

                if( type && ( *type )->t == OBJ::NAME && ( *type )->s == "ObjStm" )
                    objStreams.push_back( num );

                if( type && ( *type )->t == OBJ::NAME && ( *type )->s == "XRef" )
                    for( auto& [k, v] : o->dict )
                        if( k == "Root" || k == "Encrypt" || k == "ID" || k == "Info" )
                            trailer->dict[k] = v;

                if( data.compare( ps.p, 6, "stream" ) == 0 )
                {
                    size_t e = data.find( "endstream", ps.p );

                    if( e != std::string::npos )
                        p = e + 9;
                }
            }
            else
            {
                p = std::max( p, ps.p );
            }
        }

        // the classic trailers, later ones winning
        for( size_t t = data.find( "trailer" ); t != std::string::npos; t = data.find( "trailer", t + 7 ) )
        {
            PARSER ps( data, t + 7 );
            OBJP   o = ps.next();

            if( o && o->t == OBJ::DICT )
                for( auto& [k, v] : o->dict )
                    trailer->dict[k] = v;
        }

        setupEncryption();

        for( int sn : objStreams )
        {
            OBJP st = object( sn );

            if( !st || st->t != OBJ::STREAM )
                continue;

            std::string bytes = streamData( st );
            int         n = (int) num( st, "N", 0 );
            PARSER      head( bytes, 0, (size_t) num( st, "First", 0 ) );
            size_t      ord = where[sn].second;

            for( int i = 0; i < n; i++ )
            {
                OBJP a = head.next(), b = head.next();

                if( !a || !b )
                    break;

                int on = (int) a->num;
                inStream[on] = { sn, i };
                inStreamOrder[on] = ord;
                cache.erase( on );
            }
        }
    }

    void setupEncryption()
    {
        const OBJP* ev = trailer->get( "Encrypt" );

        if( !ev )
            return;

        if( ( *ev )->t == OBJ::REF )
            encryptObj = ( *ev )->ref;

        OBJP enc = resolve( *ev );

        if( !enc || enc->t != OBJ::DICT )
            return;

        // the /Encrypt dictionary's strings are not encrypted: read it again as stored
        if( encryptObj >= 0 && where.count( encryptObj ) )
        {
            encrypted = false;
            cache.erase( encryptObj );
            enc = object( encryptObj );
        }

        if( nameOf( enc, "Filter" ) != "Standard" )
        {
            error = "the PDF is encrypted with a handler other than the standard one";
            return;
        }

        int v = (int) num( enc, "V", 0 );
        int r = (int) num( enc, "R", 2 );

        if( v >= 5 || r >= 5 )
        {
            error = "the PDF is encrypted with AES-256, which this reader does not open";
            return;
        }

        int length = (int) num( enc, "Length", 40 );

        if( v == 4 )
        {
            OBJP cf = get( enc, "CF" );
            std::string stmf = nameOf( enc, "StmF" );
            OBJP filter = cf ? get( cf, stmf.empty() ? "StdCF" : stmf ) : nullptr;
            std::string cfm = filter ? nameOf( filter, "CFM" ) : std::string();
            aes = cfm == "AESV2";

            if( filter )
                length = (int) num( filter, "Length", 16 );

            if( length <= 32 )
                length *= 8;   // the crypt filter gives bytes
        }

        int n = r == 2 ? 5 : std::max( 5, std::min( 16, length / 8 ) );

        static const unsigned char PAD[32] = { 0x28, 0xBF, 0x4E, 0x5E, 0x4E, 0x75, 0x8A, 0x41, 0x64, 0x00, 0x4E,
                                               0x56, 0xFF, 0xFA, 0x01, 0x08, 0x2E, 0x2E, 0x00, 0xB6, 0xD0, 0x68,
                                               0x3E, 0x80, 0x2F, 0x0C, 0xA9, 0xFE, 0x64, 0x53, 0x69, 0x7A };
        OBJP        o = get( enc, "O" );
        double      pv = num( enc, "P", 0 );
        OBJP        idArr = trailer->get( "ID" ) ? resolve( *trailer->get( "ID" ) ) : nullptr;
        std::string id0;

        if( idArr && idArr->t == OBJ::ARR && !idArr->arr.empty() )
        {
            OBJP first = resolve( idArr->arr[0] );

            if( first && first->t == OBJ::STR )
                id0 = first->s;
        }

        std::string m( (const char*) PAD, 32 );
        m += o && o->t == OBJ::STR ? o->s.substr( 0, 32 ) : std::string();
        int32_t p = (int32_t) (int64_t) pv;

        for( int i = 0; i < 4; i++ )
            m += char( ( uint32_t( p ) >> ( 8 * i ) ) & 0xFF );

        m += id0;
        OBJP em = get( enc, "EncryptMetadata" );

        if( r >= 4 && em && em->t == OBJ::BOOL && !em->b )
            m += std::string( 4, char( 0xFF ) );

        std::string h = MD5::digest( m );

        if( r >= 3 )
            for( int i = 0; i < 50; i++ )
                h = MD5::digest( h.substr( 0, n ) );

        key = h.substr( 0, n );
        encrypted = true;

        // what was read before the key was known is read again
        cache.clear();
    }
};

// ------------------------------------------------------------------------------------------------ fonts

/// Unicode of the glyph names datasheets use (a slice of the Adobe Glyph List), for /Differences.
uint32_t glyphUnicode( const std::string& aName )
{
    static const std::map<std::string, uint32_t> names = {
        { "space", 32 }, { "exclam", 33 }, { "quotedbl", 34 }, { "numbersign", 35 }, { "dollar", 36 },
        { "percent", 37 }, { "ampersand", 38 }, { "quotesingle", 39 }, { "quoteright", 0x2019 },
        { "parenleft", 40 }, { "parenright", 41 }, { "asterisk", 42 }, { "plus", 43 }, { "comma", 44 },
        { "hyphen", 45 }, { "period", 46 }, { "slash", 47 }, { "zero", 48 }, { "one", 49 }, { "two", 50 },
        { "three", 51 }, { "four", 52 }, { "five", 53 }, { "six", 54 }, { "seven", 55 }, { "eight", 56 },
        { "nine", 57 }, { "colon", 58 }, { "semicolon", 59 }, { "less", 60 }, { "equal", 61 }, { "greater", 62 },
        { "question", 63 }, { "at", 64 }, { "bracketleft", 91 }, { "backslash", 92 }, { "bracketright", 93 },
        { "asciicircum", 94 }, { "underscore", 95 }, { "grave", 96 }, { "quoteleft", 0x2018 }, { "braceleft", 123 },
        { "bar", 124 }, { "braceright", 125 }, { "asciitilde", 126 }, { "degree", 0xB0 }, { "plusminus", 0xB1 },
        { "mu", 0x3BC }, { "mu1", 0xB5 }, { "micro", 0xB5 }, { "multiply", 0xD7 }, { "endash", 0x2013 },
        { "emdash", 0x2014 }, { "bullet", 0x2022 }, { "quotedblleft", 0x201C }, { "quotedblright", 0x201D },
        { "periodcentered", 0xB7 }, { "copyright", 0xA9 }, { "registered", 0xAE }, { "trademark", 0x2122 },
        { "Omega", 0x3A9 }, { "Ohm", 0x2126 }, { "minus", 0x2212 }, { "lessequal", 0x2264 },
        { "greaterequal", 0x2265 }, { "section", 0xA7 }, { "paragraph", 0xB6 }, { "fi", 0xFB01 }, { "fl", 0xFB02 },
        { "ff", 0xFB00 }, { "ffi", 0xFB03 }, { "ffl", 0xFB04 }, { "dagger", 0x2020 }, { "daggerdbl", 0x2021 },
        { "ellipsis", 0x2026 }, { "theta", 0x3B8 }, { "Theta", 0x398 }, { "alpha", 0x3B1 }, { "beta", 0x3B2 },
        { "Delta", 0x394 }, { "delta", 0x3B4 }, { "pi", 0x3C0 }, { "approxequal", 0x2248 }, { "infinity", 0x221E },
        { "arrowright", 0x2192 }, { "nbspace", 0xA0 }, { "uni00A0", 0xA0 }, { "dotlessi", 0x131 },
        { "quotesinglbase", 0x201A }, { "quotedblbase", 0x201E }, { "guillemotleft", 0xAB },
        { "guillemotright", 0xBB }, { "exclamdown", 0xA1 }, { "questiondown", 0xBF }, { "sterling", 0xA3 },
        { "yen", 0xA5 }, { "Euro", 0x20AC }, { "cent", 0xA2 }, { "onehalf", 0xBD }, { "onequarter", 0xBC },
        { "threequarters", 0xBE }, { "twosuperior", 0xB2 }, { "threesuperior", 0xB3 }, { "onesuperior", 0xB9 }
    };

    if( aName.size() == 1 && isalpha( (unsigned char) aName[0] ) )
        return (unsigned char) aName[0];

    auto it = names.find( aName );

    if( it != names.end() )
        return it->second;

    if( aName.size() == 7 && aName.compare( 0, 3, "uni" ) == 0 )
        return (uint32_t) strtoul( aName.c_str() + 3, nullptr, 16 );

    if( aName.size() >= 5 && aName[0] == 'u' && isxdigit( (unsigned char) aName[1] ) )
        return (uint32_t) strtoul( aName.c_str() + 1, nullptr, 16 );

    // "a.sc", "one.tf": the name before the suffix
    size_t dot = aName.find( '.' );

    if( dot != std::string::npos && dot > 0 )
        return glyphUnicode( aName.substr( 0, dot ) );

    // accented Latin letters ("eacute", "Adieresis"): the base letter is enough for a pin table
    if( aName.size() > 1 && isalpha( (unsigned char) aName[0] ) )
    {
        static const char* accents[] = { "acute", "grave", "dieresis", "circumflex", "tilde", "ring", "cedilla",
                                         "caron", "macron", "breve", "ogonek", "dotaccent", "hungarumlaut" };

        for( const char* a : accents )
            if( aName.size() == 1 + strlen( a ) && aName.compare( 1, std::string::npos, a ) == 0 )
                return (unsigned char) aName[0];
    }

    return 0;
}


/// WinAnsiEncoding's 0x80-0x9F; the rest of it is Latin-1.
uint32_t winAnsi( int c )
{
    static const uint16_t hi[32] = { 0x20AC, 0,      0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021,
                                     0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0,      0x017D, 0,
                                     0,      0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
                                     0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0,      0x017E, 0x0178 };

    if( c >= 0x80 && c < 0xA0 )
        return hi[c - 0x80];

    return (uint32_t) c;
}


/// The Symbol font's codes that turn up in datasheets (μ, Ω, ±, °, ≤, ≥).
uint32_t symbolFont( int c )
{
    switch( c )
    {
    case 0x6D: return 0x3BC;
    case 0x57: return 0x3A9;
    case 0x57 + 0x20: return 0x3C9;
    case 0xB1: return 0xB1;
    case 0xB0: return 0xB0;
    case 0xA3: return 0x2264;
    case 0xB3: return 0x2265;
    case 0xB4: return 0xD7;
    case 0x44: return 0x394;
    case 0x71: return 0x3B8;
    case 0x2D: return 0x2212;
    case 0x61: return 0x3B1;
    case 0x62: return 0x3B2;
    case 0x70: return 0x3C0;
    default: return (uint32_t) c;
    }
}


struct FONT
{
    bool                                   twoByte = false;
    std::vector<std::pair<int, int>>       codeLengths;   // (bytes, low..high first byte) from codespacerange
    std::vector<std::array<uint32_t, 3>>   ranges;        // codespace ranges: bytes, low, high
    std::map<uint32_t, std::string>        toUnicode;
    std::map<int, std::string>             differences;
    bool                                   symbol = false;
    std::map<uint32_t, double>             widths;        // glyph space / 1000
    double                                 defaultWidth = 0.5;
    double                                 scale = 0.001;   // Type3: FontMatrix
    bool                                   standardText = true;

    double width( uint32_t aCode ) const
    {
        auto it = widths.find( aCode );
        return it != widths.end() ? it->second : defaultWidth;
    }

    std::string unicode( uint32_t aCode ) const
    {
        auto it = toUnicode.find( aCode );

        if( it != toUnicode.end() )
            return it->second;

        if( twoByte )
            return aCode >= 32 && aCode < 0xFFFF && !standardText ? std::string() : std::string();

        auto d = differences.find( (int) aCode );

        if( d != differences.end() )
        {
            uint32_t u = glyphUnicode( d->second );
            return u ? utf8( u ) : std::string();
        }

        if( symbol )
            return utf8( symbolFont( (int) aCode ) );

        if( aCode < 32 )
            return std::string();

        uint32_t u = winAnsi( (int) aCode );
        return u ? utf8( u ) : std::string();
    }

    /// Splits a shown string into codes.
    std::vector<uint32_t> codes( const std::string& aBytes ) const
    {
        std::vector<uint32_t> out;

        if( !twoByte )
        {
            for( unsigned char c : aBytes )
                out.push_back( c );

            return out;
        }

        for( size_t i = 0; i < aBytes.size(); )
        {
            int n = 2;

            if( !ranges.empty() )
            {
                n = 0;

                for( int len = 1; len <= 4 && !n; len++ )
                {
                    if( i + len > aBytes.size() )
                        break;

                    uint32_t v = 0;

                    for( int k = 0; k < len; k++ )
                        v = ( v << 8 ) | (unsigned char) aBytes[i + k];

                    for( const auto& r : ranges )
                        if( (int) r[0] == len && v >= r[1] && v <= r[2] )
                        {
                            n = len;
                            break;
                        }
                }

                if( !n )
                    n = 2;
            }

            uint32_t v = 0;

            for( int k = 0; k < n && i + k < aBytes.size(); k++ )
                v = ( v << 8 ) | (unsigned char) aBytes[i + k];

            out.push_back( v );
            i += n;
        }

        return out;
    }
};


uint32_t bytesValue( const std::string& aBytes )
{
    uint32_t v = 0;

    for( unsigned char c : aBytes )
        v = ( v << 8 ) | c;

    return v;
}


void readCMap( const std::string& aText, FONT& aFont, bool aKeepRanges )
{
    PARSER            ps( aText );
    std::vector<OBJP> stack;

    while( OBJP o = ps.next( true ) )
    {
        if( o->t != OBJ::OP )
        {
            stack.push_back( o );

            if( stack.size() > 100000 )
                stack.erase( stack.begin(), stack.begin() + 50000 );

            continue;
        }

        const std::string& op = o->s;

        if( op == "begincodespacerange" || op == "beginbfchar" || op == "beginbfrange" || op == "begincidrange"
            || op == "begincidchar" )
        {
            stack.clear();
        }
        else if( op == "endcodespacerange" )
        {
            if( aKeepRanges )
                for( size_t i = 0; i + 1 < stack.size(); i += 2 )
                    if( stack[i]->t == OBJ::STR && stack[i + 1]->t == OBJ::STR )
                        aFont.ranges.push_back( { (uint32_t) stack[i]->s.size(), bytesValue( stack[i]->s ),
                                                  bytesValue( stack[i + 1]->s ) } );

            stack.clear();
        }
        else if( op == "endbfchar" )
        {
            for( size_t i = 0; i + 1 < stack.size(); i += 2 )
            {
                if( stack[i]->t != OBJ::STR )
                    continue;

                uint32_t code = bytesValue( stack[i]->s );

                if( stack[i + 1]->t == OBJ::STR )
                    aFont.toUnicode[code] = utf16be( stack[i + 1]->s );
                else if( stack[i + 1]->t == OBJ::NAME )
                {
                    uint32_t u = glyphUnicode( stack[i + 1]->s );

                    if( u )
                        aFont.toUnicode[code] = utf8( u );
                }
            }

            stack.clear();
        }
        else if( op == "endbfrange" )
        {
            for( size_t i = 0; i + 2 < stack.size(); i += 3 )
            {
                if( stack[i]->t != OBJ::STR || stack[i + 1]->t != OBJ::STR )
                    continue;

                uint32_t lo = bytesValue( stack[i]->s ), hi = bytesValue( stack[i + 1]->s );

                if( hi < lo || hi - lo > 65535 )
                    continue;

                if( stack[i + 2]->t == OBJ::STR )
                {
                    std::string base = stack[i + 2]->s;

                    for( uint32_t c = lo; c <= hi; c++ )
                    {
                        std::string v = base;

                        if( !v.empty() )
                        {
                            // add (c - lo) to the last two bytes
                            uint32_t last = v.size() >= 2 ? ( ( (unsigned char) v[v.size() - 2] << 8 )
                                                              | (unsigned char) v.back() )
                                                          : (unsigned char) v.back();
                            last += c - lo;

                            if( v.size() >= 2 )
                            {
                                v[v.size() - 2] = char( ( last >> 8 ) & 0xFF );
                                v.back() = char( last & 0xFF );
                            }
                            else
                            {
                                v.back() = char( last & 0xFF );
                            }
                        }

                        aFont.toUnicode[c] = utf16be( v );
                    }
                }
                else if( stack[i + 2]->t == OBJ::ARR )
                {
                    const auto& arr = stack[i + 2]->arr;

                    for( uint32_t c = lo; c <= hi && c - lo < arr.size(); c++ )
                        if( arr[c - lo]->t == OBJ::STR )
                            aFont.toUnicode[c] = utf16be( arr[c - lo]->s );
                }
            }

            stack.clear();
        }
        else if( op == "endcidrange" || op == "endcidchar" )
        {
            stack.clear();
        }
    }
}

// ------------------------------------------------------------------------------------------------ the text interpreter

struct MATRIX
{
    double a = 1, b = 0, c = 0, d = 1, e = 0, f = 0;

    MATRIX operator*( const MATRIX& m ) const
    {
        // this then m
        return { a * m.a + b * m.c,       a * m.b + b * m.d,       c * m.a + d * m.c,
                 c * m.b + d * m.d,       e * m.a + f * m.c + m.e, e * m.b + f * m.d + m.f };
    }

    void apply( double x, double y, double& ox, double& oy ) const
    {
        ox = a * x + c * y + e;
        oy = b * x + d * y + f;
    }
};


struct GLYPH
{
    double      x, y;        // page space, y up, start of the glyph
    double      ex, ey;      // end of the advance
    double      size;
    double      dx, dy;      // unit direction of the baseline
    std::string text;
    bool        space;
};


struct INTERPRETER
{
    DOC&                         doc;
    std::vector<GLYPH>&          glyphs;
    std::map<const OBJ*, std::shared_ptr<FONT>> fonts;
    int                          depth = 0;
    size_t                       ops = 0;

    INTERPRETER( DOC& aDoc, std::vector<GLYPH>& aOut ) : doc( aDoc ), glyphs( aOut ) {}

    std::shared_ptr<FONT> font( const OBJP& aFontDict )
    {
        OBJP fd = doc.resolve( aFontDict );

        if( !fd )
            return std::make_shared<FONT>();

        auto it = fonts.find( fd.get() );

        if( it != fonts.end() )
            return it->second;

        auto        f = std::make_shared<FONT>();
        std::string sub = doc.nameOf( fd, "Subtype" );
        std::string base = doc.nameOf( fd, "BaseFont" );

        if( base.find( "Symbol" ) != std::string::npos )
            f->symbol = true;

        OBJP tu = doc.get( fd, "ToUnicode" );

        if( sub == "Type0" )
        {
            f->twoByte = true;
            OBJP enc = doc.get( fd, "Encoding" );

            if( enc && enc->t == OBJ::STREAM )
                readCMap( doc.streamData( enc ), *f, true );

            OBJP df = doc.get( fd, "DescendantFonts" );
            OBJP cid = df && df->t == OBJ::ARR && !df->arr.empty() ? doc.resolve( df->arr[0] ) : nullptr;

            if( cid )
            {
                f->defaultWidth = doc.num( cid, "DW", 1000 ) / 1000.0;
                OBJP w = doc.get( cid, "W" );

                if( w && w->t == OBJ::ARR )
                {
                    for( size_t i = 0; i < w->arr.size(); )
                    {
                        OBJP a = doc.resolve( w->arr[i] );
                        OBJP b = i + 1 < w->arr.size() ? doc.resolve( w->arr[i + 1] ) : nullptr;

                        if( !a || !b || a->t != OBJ::NUM )
                            break;

                        if( b->t == OBJ::ARR )
                        {
                            uint32_t c = (uint32_t) a->num;

                            for( const OBJP& x : b->arr )
                            {
                                OBJP xv = doc.resolve( x );
                                f->widths[c++] = xv && xv->t == OBJ::NUM ? xv->num / 1000.0 : f->defaultWidth;
                            }

                            i += 2;
                        }
                        else
                        {
                            OBJP wv = i + 2 < w->arr.size() ? doc.resolve( w->arr[i + 2] ) : nullptr;

                            if( !wv || b->t != OBJ::NUM )
                                break;

                            for( uint32_t c = (uint32_t) a->num; c <= (uint32_t) b->num && c - a->num < 65536; c++ )
                                f->widths[c] = wv->num / 1000.0;

                            i += 3;
                        }
                    }
                }
            }
        }
        else
        {
            int  first = (int) doc.num( fd, "FirstChar", 0 );
            OBJP w = doc.get( fd, "Widths" );
            OBJP desc = doc.get( fd, "FontDescriptor" );

            if( sub == "Type3" )
            {
                OBJP fm = doc.get( fd, "FontMatrix" );

                if( fm && fm->t == OBJ::ARR && !fm->arr.empty() )
                {
                    OBJP v = doc.resolve( fm->arr[0] );

                    if( v && v->t == OBJ::NUM )
                        f->scale = v->num;
                }
            }

            double scale = sub == "Type3" ? f->scale : 0.001;

            if( desc )
                f->defaultWidth = doc.num( desc, "MissingWidth", 0 ) * scale;

            if( f->defaultWidth <= 0 )
                f->defaultWidth = 0.5;

            if( w && w->t == OBJ::ARR )
                for( size_t i = 0; i < w->arr.size(); i++ )
                {
                    OBJP v = doc.resolve( w->arr[i] );

                    if( v && v->t == OBJ::NUM )
                        f->widths[first + (uint32_t) i] = v->num * scale;
                }

            OBJP enc = doc.get( fd, "Encoding" );

            if( enc && enc->t == OBJ::DICT )
            {
                OBJP diff = doc.get( enc, "Differences" );

                if( diff && diff->t == OBJ::ARR )
                {
                    int code = 0;

                    for( const OBJP& x : diff->arr )
                    {
                        OBJP v = doc.resolve( x );

                        if( v && v->t == OBJ::NUM )
                            code = (int) v->num;
                        else if( v && v->t == OBJ::NAME )
                            f->differences[code++] = v->s;
                    }
                }
            }
        }

        if( tu && tu->t == OBJ::STREAM )
            readCMap( doc.streamData( tu ), *f, false );

        f->standardText = !f->toUnicode.empty() || !f->twoByte;
        fonts[fd.get()] = f;
        return f;
    }

    struct STATE
    {
        MATRIX ctm;
        double tc = 0, tw = 0, th = 1, tl = 0, rise = 0, size = 1;
        std::shared_ptr<FONT> font;
    };

    void run( const std::string& aContent, const OBJP& aResources, const MATRIX& aCtm )
    {
        if( ++depth > 12 )
        {
            depth--;
            return;
        }

        PARSER             ps( aContent );
        std::vector<STATE> stack;
        STATE              gs;
        gs.ctm = aCtm;
        gs.font = std::make_shared<FONT>();
        MATRIX            tm, tlm;
        std::vector<OBJP> args;
        OBJP              fontRes = doc.get( aResources, "Font" );
        OBJP              xobjRes = doc.get( aResources, "XObject" );

        auto show = [&]( const std::string& aBytes )
        {
            FONT& f = *gs.font;

            for( uint32_t code : f.codes( aBytes ) )
            {
                double w0 = f.width( code );
                bool   space = !f.twoByte && code == 32;
                double tx = ( w0 * gs.size + gs.tc + ( space ? gs.tw : 0 ) ) * gs.th;
                MATRIX trm = MATRIX{ gs.size * gs.th, 0, 0, gs.size, 0, gs.rise } * tm * gs.ctm;
                GLYPH  g;
                trm.apply( 0, 0, g.x, g.y );
                MATRIX adv = MATRIX{ 1, 0, 0, 1, tx, 0 } * tm;
                MATRIX tre = MATRIX{ gs.size * gs.th, 0, 0, gs.size, 0, gs.rise } * adv * gs.ctm;
                double ex, ey;
                tre.apply( 0, 0, ex, ey );
                // the glyph's own advance only (Tc / Tw are gaps, not ink)
                MATRIX ownAdv = MATRIX{ 1, 0, 0, 1, w0 * gs.size * gs.th, 0 } * tm;
                MATRIX tro = MATRIX{ gs.size * gs.th, 0, 0, gs.size, 0, gs.rise } * ownAdv * gs.ctm;
                tro.apply( 0, 0, g.ex, g.ey );
                double vx = trm.c, vy = trm.d;
                g.size = std::sqrt( vx * vx + vy * vy ) / std::max( 1e-9, std::fabs( gs.size ) ) * std::fabs( gs.size );
                double bx = ex - g.x, by = ey - g.y, bl = std::sqrt( bx * bx + by * by );

                if( bl < 1e-9 )
                {
                    bx = trm.a;
                    by = trm.b;
                    bl = std::sqrt( bx * bx + by * by );
                }

                g.dx = bl > 1e-9 ? bx / bl : 1;
                g.dy = bl > 1e-9 ? by / bl : 0;
                g.text = f.unicode( code );
                g.space = space || g.text == " " || g.text == "\xC2\xA0";
                glyphs.push_back( g );
                tm = adv;
            }
        };

        while( OBJP o = ps.next( true ) )
        {
            if( ++ops > 20000000 )
                break;

            if( o->t != OBJ::OP )
            {
                args.push_back( o );
                continue;
            }

            const std::string& op = o->s;
            auto argNum = [&]( size_t i ) -> double
            {
                return i < args.size() && args[i]->t == OBJ::NUM ? args[i]->num : 0;
            };

            if( op == "BI" )
            {
                // inline image: skip to EI
                size_t e = ps.p;

                while( true )
                {
                    e = aContent.find( "EI", e );

                    if( e == std::string::npos )
                    {
                        ps.p = aContent.size();
                        break;
                    }

                    if( ( e == 0 || isWhite( aContent[e - 1] ) )
                        && ( e + 2 >= aContent.size() || isWhite( aContent[e + 2] ) ) )
                    {
                        ps.p = e + 2;
                        break;
                    }

                    e += 2;
                }
            }
            else if( op == "q" )
                stack.push_back( gs );
            else if( op == "Q" )
            {
                if( !stack.empty() )
                {
                    gs = stack.back();
                    stack.pop_back();
                }
            }
            else if( op == "cm" && args.size() >= 6 )
                gs.ctm = MATRIX{ argNum( 0 ), argNum( 1 ), argNum( 2 ), argNum( 3 ), argNum( 4 ), argNum( 5 ) } * gs.ctm;
            else if( op == "BT" )
                tm = tlm = MATRIX();
            else if( op == "Tf" && args.size() >= 2 )
            {
                gs.size = argNum( 1 );

                if( args[0]->t == OBJ::NAME )
                    gs.font = font( doc.get( fontRes, args[0]->s ) );
            }
            else if( op == "Tc" )
                gs.tc = argNum( 0 );
            else if( op == "Tw" )
                gs.tw = argNum( 0 );
            else if( op == "Tz" )
                gs.th = argNum( 0 ) / 100.0;
            else if( op == "TL" )
                gs.tl = argNum( 0 );
            else if( op == "Ts" )
                gs.rise = argNum( 0 );
            else if( op == "Td" || op == "TD" )
            {
                if( op == "TD" )
                    gs.tl = -argNum( 1 );

                tlm = MATRIX{ 1, 0, 0, 1, argNum( 0 ), argNum( 1 ) } * tlm;
                tm = tlm;
            }
            else if( op == "Tm" && args.size() >= 6 )
                tm = tlm = MATRIX{ argNum( 0 ), argNum( 1 ), argNum( 2 ), argNum( 3 ), argNum( 4 ), argNum( 5 ) };
            else if( op == "T*" )
            {
                tlm = MATRIX{ 1, 0, 0, 1, 0, -gs.tl } * tlm;
                tm = tlm;
            }
            else if( op == "Tj" || op == "'" || op == "\"" )
            {
                if( op != "Tj" )
                {
                    if( op == "\"" )
                    {
                        gs.tw = argNum( 0 );
                        gs.tc = argNum( 1 );
                    }

                    tlm = MATRIX{ 1, 0, 0, 1, 0, -gs.tl } * tlm;
                    tm = tlm;
                }

                if( !args.empty() && args.back()->t == OBJ::STR )
                {
                    show( args.back()->s );
                }
            }
            else if( op == "TJ" )
            {
                if( !args.empty() && args.back()->t == OBJ::ARR )
                {

                    for( const OBJP& e : args.back()->arr )
                    {
                        if( e->t == OBJ::STR )
                            show( e->s );
                        else if( e->t == OBJ::NUM )
                        {
                            double tx = -e->num / 1000.0 * gs.size * gs.th;
                            tm = MATRIX{ 1, 0, 0, 1, tx, 0 } * tm;
                        }
                    }
                }
            }
            else if( op == "Do" && !args.empty() && args[0]->t == OBJ::NAME )
            {
                OBJP xo = doc.get( xobjRes, args[0]->s );

                if( xo && xo->t == OBJ::STREAM && doc.nameOf( xo, "Subtype" ) == "Form" )
                {
                    MATRIX m;
                    OBJP   mm = doc.get( xo, "Matrix" );

                    if( mm && mm->t == OBJ::ARR && mm->arr.size() >= 6 )
                    {
                        double v[6];

                        for( int k = 0; k < 6; k++ )
                        {
                            OBJP x = doc.resolve( mm->arr[k] );
                            v[k] = x && x->t == OBJ::NUM ? x->num : 0;
                        }

                        m = MATRIX{ v[0], v[1], v[2], v[3], v[4], v[5] };
                    }

                    OBJP res = doc.get( xo, "Resources" );
                    run( doc.streamData( xo ), res ? res : aResources, m * gs.ctm );
                }
            }

            args.clear();
        }

        depth--;
    }

};


/// Glyphs into words: same direction, same baseline, each glyph starting where the last ended.
std::vector<PDF_WORD> toWords( std::vector<GLYPH>& aGlyphs, double aWidth, double aHeight, int aRotate )
{
    std::vector<PDF_WORD> words;
    PDF_WORD              cur;
    bool                  open = false;
    double                lastEx = 0, lastEy = 0, lastDx = 1, lastDy = 0, lastX = -1e9, lastY = -1e9;
    std::string           lastText;

    auto toPage = [&]( double x, double y, double& px, double& py )
    {
        // page space (y up, origin bottom left) to the page as shown (y down, origin top left), turned by /Rotate
        switch( aRotate )
        {
        case 90:
            px = y;
            py = x;
            break;
        case 180:
            px = aWidth - x;
            py = y;
            break;
        case 270:
            px = aHeight - y;
            py = aWidth - x;
            break;
        default:
            px = x;
            py = aHeight - y;
        }
    };

    auto close = [&]()
    {
        if( open && !cur.text.empty() )
            words.push_back( cur );

        open = false;
        cur = PDF_WORD();
    };

    for( const GLYPH& g : aGlyphs )
    {
        if( g.space || g.text.empty() )
        {
            if( g.space )
                close();

            continue;
        }

        // a glyph drawn again over itself (a bold made by overprinting) is one glyph
        if( g.text == lastText && std::fabs( g.x - lastX ) < 0.15 * g.size && std::fabs( g.y - lastY ) < 0.15 * g.size )
            continue;

        bool   sameDir = std::fabs( g.dx - lastDx ) < 0.05 && std::fabs( g.dy - lastDy ) < 0.05;
        double along = ( g.x - lastEx ) * lastDx + ( g.y - lastEy ) * lastDy;
        double across = -( g.x - lastEx ) * lastDy + ( g.y - lastEy ) * lastDx;

        if( open && ( !sameDir || std::fabs( across ) > g.size * 0.3 || along > g.size * 0.18
                      || along < -g.size * 0.6 ) )
            close();

        // the glyph's box on the shown page: the baseline from its start to its end, 0.75 of the size up and
        // 0.2 down
        double ux = -g.dy * g.size, uy = g.dx * g.size;
        double pts[4][2] = { { g.x - 0.2 * ux, g.y - 0.2 * uy }, { g.ex - 0.2 * ux, g.ey - 0.2 * uy },
                             { g.x + 0.75 * ux, g.y + 0.75 * uy }, { g.ex + 0.75 * ux, g.ey + 0.75 * uy } };
        double bx0 = 1e18, bx1 = -1e18, by0 = 1e18, by1 = -1e18;

        for( auto& pt : pts )
        {
            double px, py;
            toPage( pt[0], pt[1], px, py );
            bx0 = std::min( bx0, px );
            bx1 = std::max( bx1, px );
            by0 = std::min( by0, py );
            by1 = std::max( by1, py );
        }

        double ox, oy, tx, ty;
        toPage( 0, 0, ox, oy );
        toPage( g.dx, g.dy, tx, ty );
        double vx = tx - ox, vy = ty - oy;
        int    dir = std::fabs( vx ) >= std::fabs( vy ) ? ( vx >= 0 ? 0 : 3 ) : ( vy < 0 ? 1 : 2 );

        if( !open )
        {
            open = true;
            cur.dir = dir;
            cur.size = g.size;
            cur.x0 = bx0;
            cur.x1 = bx1;
            cur.top = by0;
            cur.bottom = by1;
            double px, py;
            toPage( g.x, g.y, px, py );
            cur.y = dir == 0 || dir == 3 ? py : px;
        }

        cur.x0 = std::min( cur.x0, bx0 );
        cur.x1 = std::max( cur.x1, bx1 );
        cur.top = std::min( cur.top, by0 );
        cur.bottom = std::max( cur.bottom, by1 );
        cur.size = std::max( cur.size, g.size );
        cur.text += g.text;
        lastEx = g.ex;
        lastEy = g.ey;
        lastX = g.x;
        lastY = g.y;
        lastText = g.text;
        lastDx = g.dx;
        lastDy = g.dy;
    }

    close();
    return words;
}

} // anonymous namespace


PDF_TEXT ReadPdfText( const std::string& aBytes, int aMaxPages )
{
    PDF_TEXT out;

    if( aBytes.size() < 8 || aBytes.find( "%PDF" ) > 1024 )
    {
        out.error = "the file is not a PDF";
        return out;
    }

    DOC doc( aBytes );
    doc.scan();

    if( !doc.error.empty() )
    {
        out.error = doc.error;
        return out;
    }

    OBJP root = doc.trailer->get( "Root" ) ? doc.resolve( *doc.trailer->get( "Root" ) ) : nullptr;

    if( !root )
    {
        // no trailer: the first catalogue in the file
        for( auto& [n, w] : doc.where )
        {
            OBJP o = doc.object( n );

            if( o && o->t == OBJ::DICT && doc.nameOf( o, "Type" ) == "Catalog" )
            {
                root = o;
                break;
            }
        }
    }

    OBJP pagesRoot = root ? doc.get( root, "Pages" ) : nullptr;

    if( !pagesRoot )
    {
        out.error = "the PDF has no pages that could be read";
        return out;
    }

    struct PAGEREF
    {
        OBJP page, resources, box;
        int  rotate;
    };

    std::vector<PAGEREF>  pages;
    std::set<const OBJ*>  seen;
    std::function<void( const OBJP&, OBJP, OBJP, int, int )> walk =
            [&]( const OBJP& aNode, OBJP aRes, OBJP aBox, int aRot, int aDepth )
    {
        OBJP node = doc.resolve( aNode );

        if( !node || aDepth > 64 || seen.count( node.get() ) )
            return;

        seen.insert( node.get() );
        OBJP res = doc.get( node, "Resources" );
        OBJP box = doc.get( node, "CropBox" );

        if( !box )
            box = doc.get( node, "MediaBox" );

        OBJP rot = doc.get( node, "Rotate" );
        int  r = rot && rot->t == OBJ::NUM ? ( ( (int) rot->num % 360 ) + 360 ) % 360 : aRot;
        OBJP kids = doc.get( node, "Kids" );

        if( kids && kids->t == OBJ::ARR )
        {
            for( const OBJP& k : kids->arr )
                walk( k, res ? res : aRes, box ? box : aBox, r, aDepth + 1 );
        }
        else
        {
            pages.push_back( { node, res ? res : aRes, box ? box : aBox, r } );
        }
    };

    walk( pagesRoot, nullptr, nullptr, 0, 0 );
    out.pageCount = (int) pages.size();

    for( size_t i = 0; i < pages.size() && (int) i < aMaxPages; i++ )
    {
        const PAGEREF& pr = pages[i];
        double         x0 = 0, y0 = 0, x1 = 612, y1 = 792;

        if( pr.box && pr.box->t == OBJ::ARR && pr.box->arr.size() >= 4 )
        {
            double v[4];

            for( int k = 0; k < 4; k++ )
            {
                OBJP x = doc.resolve( pr.box->arr[k] );
                v[k] = x && x->t == OBJ::NUM ? x->num : 0;
            }

            x0 = std::min( v[0], v[2] );
            y0 = std::min( v[1], v[3] );
            x1 = std::max( v[0], v[2] );
            y1 = std::max( v[1], v[3] );
        }

        std::string content;
        OBJP        c = doc.get( pr.page, "Contents" );

        if( c && c->t == OBJ::STREAM )
            content = doc.streamData( c );
        else if( c && c->t == OBJ::ARR )
            for( const OBJP& part : c->arr )
            {
                content += doc.streamData( part );
                content += "\n";
            }

        std::vector<GLYPH> glyphs;
        INTERPRETER        in( doc, glyphs );
        // the box's corner is the origin
        in.run( content, pr.resources, MATRIX{ 1, 0, 0, 1, -x0, -y0 } );

        PDF_PAGE page;
        double   w = x1 - x0, h = y1 - y0;
        bool     turned = pr.rotate == 90 || pr.rotate == 270;
        page.width = turned ? h : w;
        page.height = turned ? w : h;
        page.words = toWords( glyphs, w, h, pr.rotate );
        out.pages.push_back( std::move( page ) );
    }

    return out;
}

} // namespace DATASHEET
