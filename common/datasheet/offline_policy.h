/*
 * This program source code file is part of Junction, a KiCad fork.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#pragma once

#include <algorithm>
#include <string>
#include <string_view>
#include <picosha2.h>


namespace DATASHEET::OFFLINE
{

inline bool asciiAlnum( char c )
{
    return ( c >= '0' && c <= '9' ) || ( c >= 'a' && c <= 'z' ) || ( c >= 'A' && c <= 'Z' );
}


// Only literal, direct PDF links. A design must never make us substitute environment variables
// into a request, send a login, or copy a query containing secrets into a project.
inline bool DirectLink( std::string_view aUrl )
{
    if( aUrl.size() > 2000 || aUrl.size() < 14 || aUrl.find_first_of( "?@$#{}\\" ) != aUrl.npos )
        return false;

    if( std::any_of( aUrl.begin(), aUrl.end(), []( unsigned char c ){ return c <= 32 || c == 127; } ) )
        return false;

    std::string lower( aUrl );

    for( char& c : lower )
    {
        if( c >= 'A' && c <= 'Z' )
            c += 'a' - 'A';
    }

    if( !lower.starts_with( "https://" ) || !lower.ends_with( ".pdf" ) )
        return false;

    size_t slash = lower.find( '/', 8 );

    if( slash == lower.npos )
        return false;

    std::string_view host( lower.data() + 8, slash - 8 );

    size_t dot = host.rfind( '.' );

    if( dot == host.npos )
        return false;

    std::string_view tld = host.substr( dot + 1 );

    if( tld.size() < 2 || tld.find_first_not_of( "abcdefghijklmnopqrstuvwxyz" ) != tld.npos )
        return false;

    for( const char* local : { "local", "localhost", "internal", "lan", "home", "arpa", "onion", "invalid", "test" } )
    {
        if( tld == local )
            return false;
    }

    return host.size() <= 253 && host.front() != '.' && host.find( ".." ) == host.npos
           && std::all_of( host.begin(), host.end(),
                           []( char c ){ return asciiAlnum( c ) || c == '-' || c == '.'; } );
}


// Shared with the browser. Preserve case, and distinguish parts from different manufacturers
// even when both links end in e.g. datasheet.pdf. Never use a filesystem path from the server.
inline std::string Filename( const std::string& aUrl )
{
    std::string_view last( aUrl );
    last.remove_prefix( last.rfind( '/' ) + 1 );
    last.remove_suffix( 4 ); // .pdf

    std::string slug;
    bool        separator = false;

    for( char c : last )
    {
        if( asciiAlnum( c ) )
        {
            if( separator && !slug.empty() )
                slug += '-';

            slug += c;
            separator = false;
        }
        else
        {
            separator = true;
        }
    }

    if( slug.empty() )
        slug = "datasheet";

    return slug.substr( 0, 64 ) + "-" + picosha2::hash256_hex_string( aUrl ).substr( 0, 16 ) + ".pdf";
}


// IANA special-purpose address ranges. Check the bytes in network order.
inline bool PublicV4( const unsigned char* ip )
{
    return !( ip[0] == 0 || ip[0] == 10 || ip[0] == 127 || ip[0] >= 224
              || ( ip[0] == 100 && ( ip[1] & 0xc0 ) == 64 )
              || ( ip[0] == 169 && ip[1] == 254 )
              || ( ip[0] == 172 && ( ip[1] & 0xf0 ) == 16 )
              || ( ip[0] == 192 && ( ip[1] == 168 || ( ip[1] == 0 && ( ip[2] == 0 || ip[2] == 2 ) )
                                      || ( ip[1] == 88 && ip[2] == 99 ) ) )
              || ( ip[0] == 198 && ( ip[1] == 18 || ip[1] == 19 || ( ip[1] == 51 && ip[2] == 100 ) ) )
              || ( ip[0] == 203 && ip[1] == 0 && ip[2] == 113 ) );
}


inline bool PublicV6( const unsigned char* ip )
{
    // Global unicast only. Exclude protocol assignments, documentation and 6to4.
    return ( ip[0] & 0xe0 ) == 0x20
           && !( ip[0] == 0x20 && ip[1] == 1 && ( ip[2] < 2 || ( ip[2] == 0xd && ip[3] == 0xb8 ) ) )
           && !( ip[0] == 0x20 && ip[1] == 2 )
           && !( ip[0] == 0x3f && ip[1] == 0xff && ip[2] < 0x10 );
}


// Avoid opening an HTML login page, error response or truncated transfer as a PDF.
inline bool PdfEnvelope( std::string_view aHeader, std::string_view aTail )
{
    size_t end = aTail.find_last_not_of( " \t\r\n\f" );
    return aHeader.size() >= 8 && aHeader.starts_with( "%PDF-" )
           && ( aHeader[5] == '1' || aHeader[5] == '2' ) && aHeader[6] == '.'
           && aHeader[7] >= '0' && aHeader[7] <= '9' && end != aTail.npos
           && aTail.substr( 0, end + 1 ).ends_with( "%%EOF" );
}

} // namespace DATASHEET::OFFLINE
