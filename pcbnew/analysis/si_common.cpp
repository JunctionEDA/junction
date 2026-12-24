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

#include "si_common.h"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <map>
#include <mutex>
#include <regex>

namespace ANALYSIS
{

static const std::regex& compiled( const char* aRe, bool aIcase )
{
    // the patterns are few and fixed: compile each once
    static std::map<std::pair<std::string, bool>, std::regex> cache;
    static std::mutex                                       lock;
    std::lock_guard<std::mutex>                             g( lock );
    auto key = std::make_pair( std::string( aRe ), aIcase );
    auto it = cache.find( key );

    if( it == cache.end() )
        it = cache.emplace( key, std::regex( aRe, aIcase ? std::regex::ECMAScript | std::regex::icase
                                                         : std::regex::ECMAScript ) ).first;

    return it->second;
}


bool Rx( const std::string& s, const char* aRe, bool aIcase )
{
    return std::regex_search( s, compiled( aRe, aIcase ) );
}


std::vector<std::string> RxMatch( const std::string& s, const char* aRe, bool aIcase )
{
    std::smatch              m;
    std::vector<std::string> out;

    if( !std::regex_search( s, m, compiled( aRe, aIcase ) ) )
        return out;

    for( size_t i = 0; i < m.size(); i++ )
        out.push_back( m[i].matched ? m[i].str() : std::string() );

    return out;
}


std::string Upper( std::string s )
{
    for( char& c : s )
        c = (char) std::toupper( (unsigned char) c );

    return s;
}


double JsRound( double v )
{
    return std::floor( v + 0.5 );
}


double JR2( double v )
{
    return JsRound( v * 100 ) / 100;
}


double JR3( double v )
{
    return JsRound( v * 1000 ) / 1000;
}


std::string Js( double v )
{
    if( std::isnan( v ) )
        return "NaN";

    if( std::isinf( v ) )
        return v > 0 ? "Infinity" : "-Infinity";

    if( v == 0 )
        return "0";

    char buf[64];

    // the shortest number of digits that reads back the same, as JavaScript prints it
    for( int p = 1; p <= 17; p++ )
    {
        std::snprintf( buf, sizeof buf, "%.*e", p - 1, v );

        if( std::strtod( buf, nullptr ) == v )
            break;
    }

    std::string s( buf );
    size_t      e = s.find( 'e' );
    std::string mant = s.substr( 0, e );
    int         exp = std::atoi( s.c_str() + e + 1 );
    bool        neg = mant[0] == '-';

    if( neg )
        mant = mant.substr( 1 );

    std::string digits;

    for( char c : mant )
        if( c != '.' )
            digits += c;

    while( digits.size() > 1 && digits.back() == '0' )
        digits.pop_back();

    int         n = exp + 1;   // the decimal point after n digits
    int         k = (int) digits.size();
    std::string out;

    if( k <= n && n <= 21 )
        out = digits + std::string( n - k, '0' );
    else if( 0 < n && n <= 21 )
        out = digits.substr( 0, n ) + "." + digits.substr( n );
    else if( -6 < n && n <= 0 )
        out = "0." + std::string( -n, '0' ) + digits;
    else
        out = digits.substr( 0, 1 ) + ( k > 1 ? "." + digits.substr( 1 ) : "" ) + "e" + ( n - 1 >= 0 ? "+" : "-" )
              + std::to_string( std::abs( n - 1 ) );

    return neg ? "-" + out : out;
}


void TrackAt( const PHYS_TRACK& t, double u, double& x, double& y, double& dx, double& dy )
{
    if( t.arc )
    {
        double ang = t.a0 + t.sweep * u;
        double s = t.sweep >= 0 ? 1 : -1;
        x = t.cx + t.r * std::cos( ang );
        y = t.cy + t.r * std::sin( ang );
        dx = -std::sin( ang ) * s;
        dy = std::cos( ang ) * s;
        return;
    }

    double L = std::hypot( t.x2 - t.x1, t.y2 - t.y1 );

    if( !( L > 0 ) )
        L = 1;

    x = t.x1 + ( t.x2 - t.x1 ) * u;
    y = t.y1 + ( t.y2 - t.y1 ) * u;
    dx = ( t.x2 - t.x1 ) / L;
    dy = ( t.y2 - t.y1 ) / L;
}


double TrackLength( const PHYS_TRACK& t )
{
    if( !t.arc )
        return std::hypot( t.x2 - t.x1, t.y2 - t.y1 );

    double s = 0;
    PT     p = t.At( 0 );

    for( int i = 1; i <= 48; i++ )
    {
        PT q = t.At( i / 48.0 );
        s += std::hypot( q.x - p.x, q.y - p.y );
        p = q;
    }

    return s;
}


double SegDist( double x1, double y1, double x2, double y2, double x, double y )
{
    double vx = x2 - x1, vy = y2 - y1, L2 = vx * vx + vy * vy;
    double u = L2 > 0 ? std::clamp( ( ( x - x1 ) * vx + ( y - y1 ) * vy ) / L2, 0.0, 1.0 ) : 0;
    return std::hypot( x1 + vx * u - x, y1 + vy * u - y );
}


double DistToTrack( const PHYS_TRACK& t, double x, double y )
{
    if( !t.arc )
        return SegDist( t.x1, t.y1, t.x2, t.y2, x, y );

    double best = INFINITY;
    PT     p = t.At( 0 );

    for( int i = 1; i <= 48; i++ )
    {
        PT q = t.At( i / 48.0 );
        best = std::min( best, SegDist( p.x, p.y, q.x, q.y, x, y ) );
        p = q;
    }

    return best;
}


bool InsideRing( const RING& pts, double x, double y )
{
    bool c = false;

    for( size_t i = 0, j = pts.size() - 1; i < pts.size(); j = i++ )
    {
        const PT& pi = pts[i];
        const PT& pj = pts[j];

        if( ( pi.y > y ) != ( pj.y > y ) && x < ( pj.x - pi.x ) * ( y - pi.y ) / ( pj.y - pi.y ) + pi.x )
            c = !c;
    }

    return c;
}


std::vector<STACK_ITEM> StackItems( const STACK& s )
{
    std::vector<STACK_ITEM> out;

    for( const CU_LAYER& c : s.cu )
        out.push_back( { true, c.name, c.t, c.z, 0 } );

    for( const DIEL_LAYER& d : s.diel )
        out.push_back( { false, d.name, d.t, d.z, d.er } );

    std::stable_sort( out.begin(), out.end(),
                      []( const STACK_ITEM& a, const STACK_ITEM& b )
                      {
                          return a.z < b.z || ( a.z == b.z && a.cu && !b.cu && a.t > 0 );
                      } );

    // a dielectric KiCad built of sublayers is one item of the stackup (BOARD_STACKUP::GetDrillDepth halves the
    // whole of it): adjacent dielectrics are joined, their er weighted by thickness
    std::vector<STACK_ITEM> joined;

    for( const STACK_ITEM& it : out )
    {
        if( !it.cu && !joined.empty() && !joined.back().cu )
        {
            STACK_ITEM& d = joined.back();
            double      t = d.t + it.t;
            d.er = t > 0 ? ( d.er * d.t + it.er * it.t ) / t : d.er;
            d.t = t;
            continue;
        }

        joined.push_back( it );
    }

    return joined;
}

} // namespace ANALYSIS
