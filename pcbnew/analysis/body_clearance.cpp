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

#include "body_clearance.h"
#include "constraint_model.h"   // JsNum

#include <algorithm>
#include <cmath>
#include <deque>
#include <functional>
#include <limits>
#include <map>
#include <regex>
#include <set>

#include <board.h>
#include <board_design_settings.h>
#include <board_stackup_manager/board_stackup.h>
#include <footprint.h>
#include <geometry/shape_poly_set.h>
#include <pad.h>
#include <pcb_field.h>
#include <pcb_shape.h>
#include <zone.h>

using json = nlohmann::json;

namespace ANALYSIS
{

using CM::JsNum;

namespace
{

const double INF = std::numeric_limits<double>::infinity();

double jsRound( double v ) { return std::floor( v + 0.5 ); }
double r3( double v ) { return jsRound( v * 1000 ) / 1000; }
double clampd( double v, double lo, double hi ) { return std::max( lo, std::min( hi, v ) ); }
double mm( int v ) { return v / 1e6; }
std::string s8( const wxString& s ) { return std::string( s.ToUTF8() ); }

bool rx( const std::string& s, const char* pattern, bool icase = true )
{
    auto f = std::regex::ECMAScript | ( icase ? std::regex::icase : std::regex::ECMAScript );
    return std::regex_search( s, std::regex( pattern, f ) );
}

std::string upper( std::string s )
{
    for( char& c : s )
        c = (char) std::toupper( (unsigned char) c );

    return s;
}

/// parseFloat: the leading number of a string (0 when there is none).
double parseF( const std::string& s )
{
    try
    {
        return std::stod( s );
    }
    catch( ... )
    {
        return std::nan( "" );
    }
}

BV3 sub( const BV3& a, const BV3& b ) { return { a[0] - b[0], a[1] - b[1], a[2] - b[2] }; }
BV3 add( const BV3& a, const BV3& b ) { return { a[0] + b[0], a[1] + b[1], a[2] + b[2] }; }
BV3 mul( const BV3& a, double s ) { return { a[0] * s, a[1] * s, a[2] * s }; }
double dot( const BV3& a, const BV3& b ) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
BV3 cross( const BV3& a, const BV3& b )
{
    return { a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0] };
}
BV3 norm( const BV3& a )
{
    double l = std::sqrt( a[0] * a[0] + a[1] * a[1] + a[2] * a[2] );

    if( l == 0 )
        l = 1;

    return { a[0] / l, a[1] / l, a[2] / l };
}

// ------------------------------------------------------------------------------------------- parts.ts

using BOX = BODY_BOX2;

double bw( const BOX& b ) { return b.x1 - b.x0; }
double bl( const BOX& b ) { return b.y1 - b.y0; }
BOX centred( double cx, double cy, double w, double l ) { return { cx - w / 2, cy - l / 2, cx + w / 2, cy + l / 2 }; }
std::vector<BPT> rectPts( const BOX& b ) { return { { b.x0, b.y0 }, { b.x1, b.y0 }, { b.x1, b.y1 }, { b.x0, b.y1 } }; }

std::vector<BPT> circlePts( double x, double y, double r, int n = 28 )
{
    std::vector<BPT> out;

    for( int i = 0; i < n; i++ )
    {
        double a = 2 * M_PI * i / n;
        out.push_back( { x + r * std::cos( a ), y + r * std::sin( a ) } );
    }

    return out;
}

BOX boxOf( const std::vector<BODY_PAD>& pts, double grow = 0 )
{
    double x0 = INF, y0 = INF, x1 = -INF, y1 = -INF;

    for( const BODY_PAD& p : pts )
    {
        x0 = std::min( x0, p.x );
        y0 = std::min( y0, p.y );
        x1 = std::max( x1, p.x );
        y1 = std::max( y1, p.y );
    }

    return { x0 - grow, y0 - grow, x1 + grow, y1 + grow };
}

BODY_SOLID prism( const BOX& b, double z0, double z1 )
{
    BODY_SOLID s;
    s.k = BODY_SOLID::PRISM;
    s.pts = rectPts( b );
    s.z0 = z0;
    s.z1 = z1;
    return s;
}

BODY_SOLID prismPts( std::vector<BPT> pts, double z0, double z1 )
{
    BODY_SOLID s;
    s.k = BODY_SOLID::PRISM;
    s.pts = std::move( pts );
    s.z0 = z0;
    s.z1 = z1;
    return s;
}

BODY_SOLID disc( double x, double y, double r, double z0, double z1 )
{
    return prismPts( circlePts( x, y, r ), z0, z1 );
}

BODY_SOLID cyl( BPT a, BPT b, double r, double z )
{
    BODY_SOLID s;
    s.k = BODY_SOLID::CYL;
    s.a = a;
    s.b = b;
    s.r = r;
    s.z = z;
    return s;
}

BODY_SOLID sweep( BPT a, BPT b, std::vector<BPT> outer )
{
    BODY_SOLID s;
    s.k = BODY_SOLID::SWEEP;
    s.a = a;
    s.b = b;
    s.outer = std::move( outer );
    return s;
}

/// The number in a library name after "_<key>" and before "mm" (0: none).
double mmIn( const std::string& name, const std::string& key )
{
    std::smatch m;

    if( std::regex_search( name, m, std::regex( "(?:^|_)" + key + "(\\d+(?:\\.\\d+)?)mm" ) ) )
        return parseF( m[1].str() );

    return 0;
}

bool farthest( const std::vector<BODY_PAD>& pads, size_t& i0, size_t& i1 )
{
    if( pads.size() < 2 )
        return false;

    i0 = 0;
    i1 = 1;
    double d = -1;

    for( size_t i = 0; i < pads.size(); i++ )
    {
        for( size_t j = i + 1; j < pads.size(); j++ )
        {
            double e = std::hypot( pads[i].x - pads[j].x, pads[i].y - pads[j].y );

            if( e > d )
            {
                d = e;
                i0 = i;
                i1 = j;
            }
        }
    }

    return true;
}

size_t distinct( const std::vector<double>& vs )
{
    std::set<double> s;

    for( double v : vs )
        s.insert( jsRound( v * 100 ) );

    return s.size();
}

size_t padOne( const std::vector<BODY_PAD>& pads )
{
    for( size_t i = 0; i < pads.size(); i++ )
    {
        if( pads[i].num == "1" )
            return i;
    }

    return 0;
}

void thtLeads( const std::vector<BODY_PAD>& pads, double z, std::vector<BODY_SOLID>& out, double size = 0.5 )
{
    for( const BODY_PAD& p : pads )
    {
        if( p.drill )
            out.push_back( prism( centred( p.x, p.y, size, size ), 0, z ) );
    }
}

std::vector<BPT> stadium( double w, double h, double z0, int n = 9 )
{
    double           r = h / 2, cx = std::max( 0.0, w / 2 - r );
    std::vector<BPT> out;

    for( int i = 0; i <= n; i++ )
    {
        double t = -M_PI / 2 + M_PI * i / n;
        out.push_back( { cx + r * std::cos( t ), z0 + r + r * std::sin( t ) } );
    }

    for( int i = 0; i <= n; i++ )
    {
        double t = M_PI / 2 + M_PI * i / n;
        out.push_back( { -cx + r * std::cos( t ), z0 + r + r * std::sin( t ) } );
    }

    return out;
}

std::vector<BPT> slab( double w, double z0, double z1 )
{
    return { { w / 2, z0 }, { w / 2, z1 }, { -w / 2, z1 }, { -w / 2, z0 } };
}

bool usbC( const std::vector<BODY_PAD>& pads, const BOX& fab, std::vector<BODY_SOLID>& out )
{
    std::vector<BODY_PAD> sig, stakes;

    for( const BODY_PAD& p : pads )
        ( p.drill ? stakes : sig ).push_back( p );

    if( sig.empty() )
        return false;

    double fx = ( fab.x0 + fab.x1 ) / 2, fy = ( fab.y0 + fab.y1 ) / 2;
    double sx = 0, sy = 0;

    for( const BODY_PAD& p : sig )
    {
        sx += p.x;
        sy += p.y;
    }

    sx /= sig.size();
    sy /= sig.size();
    bool alongY = std::fabs( sy - fy ) >= std::fabs( sx - fx );
    BPT  dir = alongY ? BPT{ 0, sy > fy ? -1.0 : 1.0 } : BPT{ sx > fx ? -1.0 : 1.0, 0 };
    double half = ( alongY ? bl( fab ) : bw( fab ) ) / 2;

    if( half < 2 )
        return false;

    auto at = [&]( double t, double u = 0 ) -> BPT
    {
        return { fx + dir[0] * t - dir[1] * u, fy + dir[1] * t + dir[0] * u };
    };

    const double W = 8.94, H = 3.16, wall = 0.3, back = -half, mouth = half, mid = back + 0.42 * 2 * half;
    out.push_back( sweep( at( back + 0.3 ), at( mouth ), stadium( W, H, 0 ) ) );
    out.push_back( sweep( at( back ), at( mid ), stadium( W - 2 * wall - 0.04, H - 2 * wall - 0.04, wall + 0.02 ) ) );
    double tz0 = H / 2 - 0.35, tz1 = H / 2 + 0.35, tip = mouth - 0.75;
    out.push_back( sweep( at( mid ), at( tip ), slab( 6.69, tz0, tz1 ) ) );

    for( int i = 0; i < 12; i++ )
    {
        double u = ( i - 5.5 ) * 0.5, lng = ( i == 0 || i == 3 || i == 8 || i == 11 ) ? 0.25 : 0.75;
        auto   quad = [&]( double z0, double z1 )
        {
            return prismPts( { at( mid, u - 0.13 ), at( tip - lng, u - 0.13 ), at( tip - lng, u + 0.13 ),
                               at( mid, u + 0.13 ) },
                             z0, z1 );
        };
        out.push_back( quad( tz1, tz1 + 0.03 ) );
        out.push_back( quad( tz0 - 0.03, tz0 ) );
    }

    for( const BODY_PAD& p : stakes )
    {
        out.push_back( prism( alongY ? centred( p.x, p.y, 0.3, std::min( 1.1, p.h * 0.7 ) )
                                     : centred( p.x, p.y, std::min( 1.1, p.w * 0.7 ), 0.3 ),
                              0, 1.3 ) );
    }

    for( const BODY_PAD& p : sig )
        out.push_back( prism( centred( p.x, p.y, p.w * ( alongY ? 0.55 : 0.9 ), p.h * ( alongY ? 0.9 : 0.55 ) ), 0,
                              0.14 ) );

    return true;
}

} // namespace


std::optional<std::vector<BODY_SOLID>> PartSolids( const std::string& aLib, const std::string& aRef,
                                                   const std::vector<BODY_PAD>& pads,
                                                   const std::optional<BODY_BOX2>& fab,
                                                   const std::optional<std::array<double, 3>>& fabCircle, bool smd )
{
    std::string name = aLib;
    size_t      colon = name.rfind( ':' );

    if( colon != std::string::npos )
        name = name.substr( colon + 1 );

    while( !name.empty() && std::isspace( (unsigned char) name.back() ) )
        name.pop_back();

    while( !name.empty() && std::isspace( (unsigned char) name.front() ) )
        name.erase( name.begin() );

    if( name.empty() || pads.size() < 2 )
        return std::nullopt;

    std::vector<BODY_SOLID> out;
    BOX                     pbox = boxOf( pads );
    std::string             prefix;

    for( char c : aRef )
    {
        if( !std::isalpha( (unsigned char) c ) )
            break;

        prefix += (char) std::toupper( (unsigned char) c );
    }

    // ---- axial two-terminal parts lying along their leads
    bool axial = rx( name, "Axial|DO-35|DO-34|DO-41|DO-15|DO-201|SOD27|SOD68|SOD57|SOD64|SOD81" )
                 && !rx( name, "Vertical" );

    if( axial && !smd )
    {
        size_t i0, i1;

        if( !farthest( pads, i0, i1 ) )
            return std::nullopt;

        const BODY_PAD& p0 = pads[i0];
        const BODY_PAD& p1 = pads[i1];
        double          span = std::hypot( p1.x - p0.x, p1.y - p0.y );

        if( span < 1 )
            return std::nullopt;

        double ux = ( p1.x - p0.x ) / span, uy = ( p1.y - p0.y ) / span;
        bool   isDiode = rx( name, "^D_|Diode|DO-|SOD" ) || prefix == "D";
        double L = mmIn( name, "L" ), D = mmIn( name, "D" );
        auto   orv = []( double& v, double d ) { if( !( v != 0 && !std::isnan( v ) ) ) v = d; };

        if( rx( name, "DIN0207" ) ) { orv( L, 6.3 ); orv( D, 2.5 ); }
        else if( rx( name, "DIN0204" ) ) { orv( L, 3.6 ); orv( D, 1.6 ); }
        else if( rx( name, "DIN0309" ) ) { orv( L, 9 ); orv( D, 3.2 ); }

        if( rx( name, "DO-35|SOD27" ) ) { orv( L, 4 ); orv( D, 2 ); }
        else if( rx( name, "DO-34|SOD68" ) ) { orv( L, 3 ); orv( D, 1.6 ); }
        else if( rx( name, "DO-41|SOD81" ) ) { orv( L, 5.2 ); orv( D, 2.7 ); }
        else if( rx( name, "DO-15" ) ) { orv( L, 7.6 ); orv( D, 3.6 ); }
        else if( rx( name, "DO-201" ) ) { orv( L, 9.5 ); orv( D, 5.3 ); }

        bool alongX = std::fabs( ux ) > std::fabs( uy );

        if( !( L != 0 && !std::isnan( L ) ) && fab )
            L = alongX ? bw( *fab ) : bl( *fab );

        if( !( D != 0 && !std::isnan( D ) ) && fab )
            D = alongX ? bl( *fab ) : bw( *fab );

        orv( L, span * 0.6 );
        orv( D, 2.5 );
        L = clampd( L, 1, span - 1 );
        D = clampd( D, 0.8, 12 );
        double r = D / 2, z = r + 0.15, mx = ( p0.x + p1.x ) / 2, my = ( p0.y + p1.y ) / 2;
        BPT    a{ mx - ux * L / 2, my - uy * L / 2 }, b{ mx + ux * L / 2, my + uy * L / 2 };
        out.push_back( cyl( a, b, r, z ) );

        if( isDiode )
        {
            bool   atA = padOne( pads ) == i0;
            BPT    k = atA ? a : b;
            double dir = atA ? 1 : -1, w = std::min( 0.6, L * 0.15 );
            out.push_back( cyl( { k[0] + dir * ux * 0.25 * w, k[1] + dir * uy * 0.25 * w },
                                { k[0] + dir * ux * 1.25 * w, k[1] + dir * uy * 1.25 * w }, r * 1.03, z ) );
        }

        out.push_back( cyl( { p0.x, p0.y }, a, 0.25, z ) );
        out.push_back( cyl( b, { p1.x, p1.y }, 0.25, z ) );
        thtLeads( { p0, p1 }, z, out );
        return out;
    }

    // ---- DIP packages and their sockets; ZIF sockets
    if( rx( name, "(^|_)(PDIP|CERDIP|DIP)-?\\d+" ) && !smd )
    {
        std::vector<double> xs, ys;

        for( const BODY_PAD& p : pads )
        {
            xs.push_back( p.x );
            ys.push_back( p.y );
        }

        bool Wx = distinct( xs ) == 2 ? true : distinct( ys ) == 2 ? false : bw( pbox ) <= bl( pbox );
        BOX  body = Wx ? BOX{ pbox.x0 + 0.65, pbox.y0 - 1.27, pbox.x1 - 0.65, pbox.y1 + 1.27 }
                       : BOX{ pbox.x0 - 1.27, pbox.y0 + 0.65, pbox.x1 + 1.27, pbox.y1 - 0.65 };
        bool   socket = rx( name, "Socket" );
        double base = socket ? 3.2 : 0.5;

        if( socket )
            out.push_back( prism( { body.x0 - 0.6, body.y0 - 0.4, body.x1 + 0.6, body.y1 + 0.4 }, 0, base ) );

        out.push_back( prism( body, base, base + 3.3 ) );
        const BODY_PAD& p1 = pads[padOne( pads )];
        double          nr = std::min( 0.9, ( Wx ? bw( body ) : bl( body ) ) * 0.14 );
        double nx = Wx ? ( body.x0 + body.x1 ) / 2
                       : ( std::fabs( p1.x - body.x0 ) < std::fabs( p1.x - body.x1 ) ? body.x0 : body.x1 );
        double ny = Wx ? ( std::fabs( p1.y - body.y0 ) < std::fabs( p1.y - body.y1 ) ? body.y0 : body.y1 )
                       : ( body.y0 + body.y1 ) / 2;
        out.push_back( disc( nx, ny, nr, base + 3.3, base + 3.32 ) );
        thtLeads( pads, base + 0.4, out, 0.45 );
        return out;
    }

    if( rx( name, "tex|ZIF" ) && !smd )
    {
        BOX b = fab && bw( *fab ) > bw( pbox ) ? *fab : BOX{ pbox.x0 - 2, pbox.y0 - 3, pbox.x1 + 2, pbox.y1 + 3 };
        out.push_back( prism( b, 0, 8.5 ) );
        thtLeads( pads, 0.6, out );
        return out;
    }

    // ---- gull-wing / leadless ICs
    std::smatch icM;
    std::regex  icRx( "(^|_)(SOIC|SO|SOP|SSOP|TSSOP|MSOP|VSSOP|HTSSOP|QSOP|TSOP|LQFP|TQFP|PQFP|QFP|VQFP|PLCC|QFN|DFN|"
                      "VQFN|WQFN|BGA|LGA|SOT-?\\d*|SC-70|TO-252|TO-263|TO-268|SOD-?\\d+|SMA|SMB|SMC|MiniMELF|MELF)"
                      "([-_]|\\d|$)",
                      std::regex::ECMAScript | std::regex::icase );

    if( smd && std::regex_search( name, icM, icRx ) )
    {
        std::string fam = upper( icM[2].str() );
        auto        famIs = [&]( const char* p ) { return rx( fam, p, false ); };
        std::smatch dims;
        bool hasDims = std::regex_search( name, dims,
                                          std::regex( "_(\\d+(?:\\.\\d+)?)x(\\d+(?:\\.\\d+)?)(?:x(\\d+(?:\\.\\d+)?))?mm" ) );
        BOX body;

        if( fab && bw( *fab ) > 0.3 && bl( *fab ) > 0.3 )
        {
            body = *fab;
        }
        else if( hasDims )
        {
            double              w = parseF( dims[1].str() ), l = parseF( dims[2].str() );
            std::vector<double> xs, ys;

            for( const BODY_PAD& p : pads )
            {
                xs.push_back( p.x );
                ys.push_back( p.y );
            }

            size_t nx = distinct( xs ), ny = distinct( ys );

            if( nx == 2 ? false : ny == 2 ? true : ( bw( pbox ) > bl( pbox ) ) != ( w > l ) )
                std::swap( w, l );

            body = centred( ( pbox.x0 + pbox.x1 ) / 2, ( pbox.y0 + pbox.y1 ) / 2, w, l );
        }
        else
        {
            body = centred( ( pbox.x0 + pbox.x1 ) / 2, ( pbox.y0 + pbox.y1 ) / 2, std::max( 0.6, bw( pbox ) * 0.7 ),
                            std::max( 0.6, bl( pbox ) * 0.7 ) );
        }

        double H = hasDims && dims[3].matched ? parseF( dims[3].str() )
                   : famIs( "PQFP|PLCC" )                          ? 3.2
                   : famIs( "TQFP|TSSOP|MSOP|VSSOP|HTSSOP|TSOP" )   ? 1.05
                   : famIs( "QFN|DFN|LGA" )                        ? 0.85
                   : famIs( "BGA" )                                ? 1.2
                   : famIs( "SOT" )                                ? ( bw( body ) * bl( body ) > 20 ? 1.65 : 1.0 )
                   : famIs( "TO-2" )                               ? 2.3
                   : famIs( "SOD|SM[ABC]|MELF" )                   ? 1.1
                   : famIs( "SSOP|QSOP" )                          ? 1.5
                   : famIs( "QFP" )                                ? 1.45
                                                                   : 1.5;
        bool   leadless = famIs( "QFN|DFN|LGA|BGA" );
        double stand = leadless ? 0 : 0.1;
        out.push_back( prism( body, stand, stand + H ) );

        if( !leadless )
        {
            for( const BODY_PAD& p : pads )
            {
                double             lw = std::max( 0.15, std::min( p.w, p.h ) * 0.55 );
                std::optional<BOX> lb;

                if( p.x < body.x0 || p.x > body.x1 )
                {
                    double e = p.x < body.x0 ? body.x0 : body.x1;
                    lb = BOX{ std::min( e, p.x ), p.y - lw / 2, std::max( e, p.x ), p.y + lw / 2 };
                }
                else if( p.y < body.y0 || p.y > body.y1 )
                {
                    double e = p.y < body.y0 ? body.y0 : body.y1;
                    lb = BOX{ p.x - lw / 2, std::min( e, p.y ), p.x + lw / 2, std::max( e, p.y ) };
                }

                if( lb )
                    out.push_back( prism( *lb, 0, std::min( 0.35, stand + H * 0.4 ) ) );
            }
        }

        if( pads.size() > 3 && !famIs( "SOT|SOD|SM[ABC]|MELF|TO-2" ) )
        {
            const BODY_PAD& p1 = pads[padOne( pads )];
            double r = clampd( std::min( bw( body ), bl( body ) ) * 0.07, 0.2, 0.6 );
            double x = p1.x < ( body.x0 + body.x1 ) / 2 ? body.x0 + 2.2 * r : body.x1 - 2.2 * r;
            double y = p1.y < ( body.y0 + body.y1 ) / 2 ? body.y0 + 2.2 * r : body.y1 - 2.2 * r;
            out.push_back( disc( x, y, r, stand + H, stand + H + 0.01 ) );
        }

        return out;
    }

    // ---- chip passives
    std::smatch chip, tant;
    bool isChip = std::regex_search( name, chip,
                                     std::regex( "^(R|C|L|D|LED|Fuse|F|CP|FB)_(\\d{4})_(\\d{2})(\\d{2})Metric",
                                                 std::regex::ECMAScript | std::regex::icase ) );
    bool isTant = std::regex_search( name, tant, std::regex( "^CP_EIA-(\\d{2})(\\d{2})-(\\d{2})",
                                                             std::regex::ECMAScript | std::regex::icase ) );

    if( ( isChip || isTant ) && smd && pads.size() == 2 )
    {
        const BODY_PAD& p0 = pads[0];
        const BODY_PAD& p1 = pads[1];
        double          span = std::hypot( p1.x - p0.x, p1.y - p0.y );

        if( span < 0.1 )
            return std::nullopt;

        double L = isChip ? std::stoi( chip[3].str() ) / 10.0 : std::stoi( tant[1].str() ) / 10.0;
        double W = isChip ? std::stoi( chip[4].str() ) / 10.0 : std::stoi( tant[2].str() ) / 10.0;
        std::string kind = isTant ? "T" : upper( chip[1].str() );
        double H = isTant                          ? std::stoi( tant[3].str() ) / 10.0
                   : kind == "R" || kind == "FB"   ? clampd( 0.3 * W, 0.3, 0.6 )
                   : kind == "C" || kind == "CP"   ? clampd( 0.6 * W, 0.45, 1.6 )
                   : kind == "LED" || kind == "D"  ? clampd( 0.5 * W, 0.4, 1.2 )
                                                   : clampd( 0.7 * W, 0.5, 2 );
        bool   along = std::fabs( p1.x - p0.x ) >= std::fabs( p1.y - p0.y );
        double cx = ( p0.x + p1.x ) / 2, cy = ( p0.y + p1.y ) / 2;
        BOX    body = along ? centred( cx, cy, L, W ) : centred( cx, cy, W, L );
        double end = std::min( L * 0.2, 0.6 );

        if( along )
        {
            out.push_back( prism( { body.x0 + end, body.y0, body.x1 - end, body.y1 }, 0, H ) );
            out.push_back( prism( { body.x0, body.y0, body.x0 + end, body.y1 }, 0, H ) );
            out.push_back( prism( { body.x1 - end, body.y0, body.x1, body.y1 }, 0, H ) );
        }
        else
        {
            out.push_back( prism( { body.x0, body.y0 + end, body.x1, body.y1 - end }, 0, H ) );
            out.push_back( prism( { body.x0, body.y0, body.x1, body.y0 + end }, 0, H ) );
            out.push_back( prism( { body.x0, body.y1 - end, body.x1, body.y1 }, 0, H ) );
        }

        return out;
    }

    // ---- radial cans
    if( rx( name, "CP_Radial|C_Radial|CP_THT|LED_D\\d|L_Radial|Radial_D" ) && !smd )
    {
        double D = mmIn( name, "D" );

        if( !( D != 0 && !std::isnan( D ) ) )
            D = fabCircle ? 2 * ( *fabCircle )[2] : std::max( 3.0, bw( pbox ) + 2 );

        double x = fabCircle ? ( *fabCircle )[0] : ( pbox.x0 + pbox.x1 ) / 2;
        double y = fabCircle ? ( *fabCircle )[1] : ( pbox.y0 + pbox.y1 ) / 2, r = D / 2;

        if( rx( name, "LED" ) )
        {
            double H = D <= 3.2 ? 5.3 : D <= 5.2 ? 8.6 : 1.6 * D;
            out.push_back( disc( x, y, r * 1.1, 0.8, 1.8 ) );
            out.push_back( disc( x, y, r, 1.8, H ) );
            thtLeads( pads, 0.8, out );
        }
        else if( rx( name, "^L_" ) )
        {
            out.push_back( disc( x, y, r, 0.3, 0.9 * D + 3 ) );
        }
        else
        {
            double H = D <= 8 ? 11 : clampd( 12.5 + ( D - 10 ) * 1.6, 12.5, 40 );
            out.push_back( disc( x, y, r, 0.4, H ) );
            out.push_back( disc( x, y, r * 0.82, H, H + 0.02 ) );
            thtLeads( pads, 0.4, out );
        }

        return out;
    }

    std::smatch discM;

    if( std::regex_search( name, discM, std::regex( "C_Disc_D(\\d+(?:\\.\\d+)?)mm_W(\\d+(?:\\.\\d+)?)mm",
                                                    std::regex::ECMAScript | std::regex::icase ) )
        && !smd )
    {
        size_t i0, i1;

        if( !farthest( pads, i0, i1 ) )
            return std::nullopt;

        const BODY_PAD& p0 = pads[i0];
        const BODY_PAD& p1 = pads[i1];
        double          D = parseF( discM[1].str() ), W = parseF( discM[2].str() );
        double          mx = ( p0.x + p1.x ) / 2, my = ( p0.y + p1.y ) / 2;
        double          d = std::hypot( p1.x - p0.x, p1.y - p0.y );

        if( d == 0 )
            d = 1;

        double nx = -( p1.y - p0.y ) / d, ny = ( p1.x - p0.x ) / d, z = D / 2 + 1.5;
        out.push_back( cyl( { mx - nx * W / 2, my - ny * W / 2 }, { mx + nx * W / 2, my + ny * W / 2 }, D / 2, z ) );
        thtLeads( { p0, p1 }, 1.6, out );
        return out;
    }

    // ---- TO-220 / TO-92
    if( rx( name, "TO-220|TO-247|TO-3P" ) && !smd )
    {
        bool   along = bw( pbox ) >= bl( pbox );
        double cx = ( pbox.x0 + pbox.x1 ) / 2, cy = ( pbox.y0 + pbox.y1 ) / 2;

        if( rx( name, "Horizontal" ) && fab )
        {
            const BOX& f = *fab;
            double far_ = along ? ( std::fabs( f.y0 - cy ) > std::fabs( f.y1 - cy ) ? f.y0 : f.y1 )
                               : ( std::fabs( f.x0 - cx ) > std::fabs( f.x1 - cx ) ? f.x0 : f.x1 );
            double nearE = along ? ( far_ == f.y0 ? f.y1 : f.y0 ) : ( far_ == f.x0 ? f.x1 : f.x0 );
            double split = nearE + ( far_ - nearE ) * 0.55;
            BOX    pb = along ? BOX{ f.x0, std::min( nearE, split ), f.x1, std::max( nearE, split ) }
                              : BOX{ std::min( nearE, split ), f.y0, std::max( nearE, split ), f.y1 };
            BOX    tb = along ? BOX{ f.x0, std::min( split, far_ ), f.x1, std::max( split, far_ ) }
                              : BOX{ std::min( split, far_ ), f.y0, std::max( split, far_ ), f.y1 };
            out.push_back( prism( tb, 0, 1.3 ) );
            out.push_back( prism( pb, 0, 4.4 ) );
            thtLeads( pads, 1.5, out );
        }
        else
        {
            double w = 10.2, t = 4.5;
            BOX    body = along ? centred( cx, cy, w, t ) : centred( cx, cy, t, w );
            BOX    tab = along ? BOX{ body.x0, body.y1 - 1.3, body.x1, body.y1 }
                               : BOX{ body.x1 - 1.3, body.y0, body.x1, body.y1 };
            out.push_back( prism( body, 3, 12.2 ) );
            out.push_back( prism( tab, 3, 18.5 ) );
            thtLeads( pads, 3, out );
        }

        return out;
    }

    if( rx( name, "TO-92" ) && !smd )
    {
        bool   along = bw( pbox ) >= bl( pbox );
        double cx = ( pbox.x0 + pbox.x1 ) / 2, cy = ( pbox.y0 + pbox.y1 ) / 2, r = 2.4;
        std::vector<BPT> pts;

        for( int i = 0; i <= 16; i++ )
        {
            double a = M_PI * i / 16;
            pts.push_back( along ? BPT{ cx + r * std::cos( a ), cy - 0.6 + r * std::sin( a ) }
                                 : BPT{ cx - 0.6 + r * std::sin( a ), cy + r * std::cos( a ) } );
        }

        out.push_back( prismPts( pts, 2.5, 7.3 ) );
        thtLeads( pads, 2.5, out, 0.42 );
        return out;
    }

    // ---- crystals
    if( rx( name, "Crystal_HC|HC-?49|HC-?18" ) && !smd )
    {
        if( rx( name, "Horizontal" ) && fab )
        {
            out.push_back( prism( *fab, 0, 4.65 ) );
        }
        else
        {
            bool   along = bw( pbox ) >= bl( pbox );
            double cx = ( pbox.x0 + pbox.x1 ) / 2, cy = ( pbox.y0 + pbox.y1 ) / 2;
            out.push_back( prism( along ? centred( cx, cy, 11, 4.65 ) : centred( cx, cy, 4.65, 11 ), 0, 13.2 ) );
        }

        return out;
    }

    // ---- headers, sockets, SIPs
    double pitch = mmIn( name, "P" );

    if( !( pitch != 0 && !std::isnan( pitch ) ) )
        pitch = 2.54;

    if( rx( name, "PinHeader|Pin_Header|^Header_" ) && !smd )
    {
        out.push_back( prism( boxOf( pads, pitch / 2 ), 0, 2.5 ) );

        for( const BODY_PAD& p : pads )
            out.push_back( prism( centred( p.x, p.y, 0.64, 0.64 ), 0, 8.5 ) );

        return out;
    }

    if( rx( name, "PinSocket|Socket_Strip|SIP_Socket" ) && !smd )
    {
        out.push_back( prism( boxOf( pads, pitch / 2 ), 0, 8.5 ) );

        for( const BODY_PAD& p : pads )
            out.push_back( prism( centred( p.x, p.y, 0.9, 0.9 ), 8.5, 8.51 ) );

        return out;
    }

    if( rx( name, "SIP\\d|_SIP|R_Array_SIP" ) && !smd )
    {
        bool along = bw( pbox ) >= bl( pbox );
        BOX  b = along ? BOX{ pbox.x0 - 1.3, pbox.y0 - 1.25, pbox.x1 + 1.3, pbox.y0 + 1.25 }
                       : BOX{ pbox.x0 - 1.25, pbox.y0 - 1.3, pbox.x0 + 1.25, pbox.y1 + 1.3 };
        out.push_back( prism( b, 1, 6 ) );
        thtLeads( pads, 1, out, 0.45 );
        return out;
    }

    // ---- connectors
    if( rx( name, "DSUB|D-Sub|DB\\d+" ) && fab )
    {
        out.push_back( prism( *fab, 0, std::min( 12.5, 0.45 * std::min( bw( *fab ), bl( *fab ) ) + 6 ) ) );
        return out;
    }

    if( rx( name, "TerminalBlock" ) && fab )
    {
        out.push_back( prism( *fab, 0, 10 ) );
        return out;
    }

    if( rx( name, "Potentiometer|Trimmer" ) && fab )
    {
        out.push_back( prism( *fab, 0.3, rx( name, "Vertical" ) ? 5 : 3 ) );
        return out;
    }

    if( rx( name, "USB_C_Receptacle|USB-C|Type-C" ) && !rx( name, "Vertical|Plug" ) && fab
        && usbC( pads, *fab, out ) )
        return out;

    if( rx( name, "^Conn|Connector|^JST|Molex|USB|RJ45|BarrelJack" ) && fab )
    {
        out.push_back( prism( *fab, 0, clampd( 0.6 * std::min( bw( *fab ), bl( *fab ) ), 3, 9 ) ) );
        return out;
    }

    return std::nullopt;
}


// ------------------------------------------------------------------------------------------- bodies.ts

namespace
{

/// bodies.ts bodyStyle: the estimated height of a part from its class, reference prefix and size.
double bodyHeight( const std::string& cls, const std::string& ref, double w, double l, bool round )
{
    std::string p;

    for( char c : ref )
    {
        if( !std::isalpha( (unsigned char) c ) )
            break;

        p += (char) std::toupper( (unsigned char) c );
    }

    double m = std::min( w, l );
    auto   is = [&]( std::initializer_list<const char*> l2 )
    {
        for( const char* s : l2 )
            if( p == s )
                return true;

        return false;
    };

    if( cls == "smd" )
    {
        if( is( { "R", "RN", "FB" } ) ) return clampd( 0.3 * m, 0.35, 0.65 );
        if( p == "C" ) return clampd( 0.55 * m, 0.5, 2.0 );
        if( p == "L" ) return clampd( 0.6 * m, 0.8, 4 );
        if( is( { "D", "LED" } ) ) return clampd( 0.5 * m, 0.6, 1.5 );
        if( is( { "Y", "X" } ) ) return clampd( 0.3 * m, 0.7, 1.4 );
        if( is( { "U", "IC", "Q" } ) ) return clampd( 0.12 * m + 0.6, 0.8, 1.8 );
        if( is( { "J", "P", "CN", "CON" } ) ) return clampd( 0.5 * m, 1.5, 6 );
        return clampd( 0.4 * m, 0.5, 3 );
    }

    if( p == "R" ) return clampd( 0.9 * m, 1.6, 2.6 );
    if( p == "C" ) return round ? clampd( 1.4 * m, 4, 12 ) : clampd( 0.9 * m, 2.5, 6 );
    if( is( { "D", "LED" } ) ) return round ? clampd( 1.6 * m, 4, 9 ) : clampd( 0.9 * m, 1.8, 4 );
    if( is( { "U", "IC" } ) ) return 3.6;
    if( p == "Q" ) return clampd( 1.0 * m, 4, 9 );
    if( is( { "J", "P", "CN", "CON", "K" } ) ) return clampd( 0.6 * m, 2.5, 8.5 );
    if( is( { "Y", "X" } ) ) return clampd( 0.8 * m, 3, 5 );
    if( is( { "SW", "S" } ) ) return clampd( 0.6 * m, 3, 8 );
    if( is( { "L", "T", "TR" } ) ) return clampd( 0.8 * m, 3, 14 );
    return clampd( 0.5 * m, 2, 6 );
}

struct EXTENT
{
    std::vector<BPT>                     pts;
    std::optional<std::array<double, 3>> circle;   ///< x, y, r when the layer holds circles only
};

/// The points a layer's graphics of one footprint span, as the web's geometry lists them (an arc and a circle
/// by the box round their whole circle, curves and ellipses by their flattened points).
EXTENT layerExtent( const FOOTPRINT* fp, PCB_LAYER_ID layer, std::optional<std::array<double, 3>>* aLargestCircle =
                                                                     nullptr )
{
    EXTENT out;
    int    circles = 0, others = 0;
    std::optional<std::array<double, 3>> circle;

    for( BOARD_ITEM* item : fp->GraphicalItems() )
    {
        if( item->GetLayer() != layer )
            continue;

        const PCB_SHAPE* s = nullptr;

        if( item->Type() == PCB_SHAPE_T )
            s = static_cast<const PCB_SHAPE*>( item );
        else
            continue;

        auto P = [&]( const VECTOR2I& v ) { out.pts.push_back( { mm( v.x ), mm( v.y ) } ); };

        switch( s->GetShape() )
        {
        case SHAPE_T::SEGMENT:
            P( s->GetStart() );
            P( s->GetEnd() );
            others++;
            break;

        case SHAPE_T::RECTANGLE:
            for( const VECTOR2I& c : s->GetRectCorners() )
                P( c );

            others++;
            break;

        case SHAPE_T::POLY:
            for( int o = 0; o < s->GetPolyShape().OutlineCount(); o++ )
            {
                const SHAPE_LINE_CHAIN& ch = s->GetPolyShape().COutline( o );

                for( int i = 0; i < ch.PointCount(); i++ )
                    P( ch.CPoint( i ) );
            }

            others++;
            break;

        case SHAPE_T::CIRCLE:
        case SHAPE_T::ARC:
        {
            double x = mm( s->GetCenter().x ), y = mm( s->GetCenter().y ), r = mm( s->GetRadius() );
            out.pts.push_back( { x - r, y - r } );
            out.pts.push_back( { x + r, y - r } );
            out.pts.push_back( { x + r, y + r } );
            out.pts.push_back( { x - r, y + r } );

            if( s->GetShape() == SHAPE_T::CIRCLE )
            {
                circles++;

                if( !circle || r > ( *circle )[2] )
                    circle = std::array<double, 3>{ x, y, r };
            }
            else
            {
                others++;
            }

            break;
        }

        case SHAPE_T::BEZIER:
        {
            // pcb sexpr.ts bezierPts: 16 segments
            BPT c[4] = { { mm( s->GetStart().x ), mm( s->GetStart().y ) },
                         { mm( s->GetBezierC1().x ), mm( s->GetBezierC1().y ) },
                         { mm( s->GetBezierC2().x ), mm( s->GetBezierC2().y ) },
                         { mm( s->GetEnd().x ), mm( s->GetEnd().y ) } };

            for( int i = 0; i <= 16; i++ )
            {
                double t = i / 16.0, u = 1 - t;
                out.pts.push_back( { u * u * u * c[0][0] + 3 * u * u * t * c[1][0] + 3 * u * t * t * c[2][0]
                                             + t * t * t * c[3][0],
                                     u * u * u * c[0][1] + 3 * u * u * t * c[1][1] + 3 * u * t * t * c[2][1]
                                             + t * t * t * c[3][1] } );
            }

            others++;
            break;
        }

        default:
        {
            BOX2I b = s->GetBoundingBox();
            int   hw = s->GetWidth() / 2;
            b.Inflate( -hw );
            P( b.GetOrigin() );
            P( b.GetEnd() );
            others++;
            break;
        }
        }
    }

    if( aLargestCircle )
        *aLargestCircle = circle;

    if( circles > 0 && others == 0 )
        out.circle = circle;

    return out;
}

bool hasDrill( const FOOTPRINT* fp )
{
    for( const PAD* p : fp->Pads() )
    {
        if( p->GetAttribute() == PAD_ATTRIB::PTH || p->GetAttribute() == PAD_ATTRIB::NPTH )
            return true;
    }

    return false;
}

} // namespace


std::optional<BODY> FootprintBody( const FOOTPRINT* fp, bool aWithDnp )
{
    int attrs = fp->GetAttributes();

    if( ( attrs & FP_BOARD_ONLY ) || ( fp->IsDNP() && !aWithDnp ) )
        return std::nullopt;

    if( fp->Pads().size() < 2 )
        return std::nullopt;

    std::string lib = s8( fp->GetFPID().Format().wx_str() );

    if( rx( lib, "SolderJumper|TestPoint|MountingHole|Fiducial|NetTie|Logo" ) )
        return std::nullopt;

    bool        back = fp->GetLayer() == B_Cu;
    std::string cls = ( attrs & FP_SMD ) ? "smd" : ( attrs & FP_THROUGH_HOLE ) ? "tht" : "virtual";
    double      inset = 0.25;
    EXTENT      ext = layerExtent( fp, back ? B_CrtYd : F_CrtYd );

    if( ext.pts.size() < 2 )
    {
        ext = layerExtent( fp, back ? B_Fab : F_Fab );
        inset = 0;
    }

    if( ext.pts.size() < 2 )
        return std::nullopt;

    BODY body;
    body.id = s8( fp->m_Uuid.AsString() );
    body.ref = s8( fp->GetReference() );
    body.back = back;

    if( PCB_FIELD* f = fp->GetField( wxS( "Embedded Layer" ) ) )
    {
        std::string v = s8( f->GetText() );

        while( !v.empty() && std::isspace( (unsigned char) v.back() ) )
            v.pop_back();

        while( !v.empty() && std::isspace( (unsigned char) v.front() ) )
            v.erase( v.begin() );

        if( v.size() > 3 && v.compare( v.size() - 3, 3, ".Cu" ) == 0 )
            body.inner = v;
    }

    bool   drill = hasDrill( fp );
    double fx = mm( fp->GetPosition().x ), fy = mm( fp->GetPosition().y );
    double a = fp->GetOrientation().AsDegrees() * M_PI / 180, c = std::cos( a ), s = std::sin( a );
    auto   local = [&]( const BPT& p ) -> BPT
    {
        double dx = p[0] - fx, dy = p[1] - fy;
        return { dx * c - dy * s, dx * s + dy * c };
    };
    auto world = [&]( double lx, double ly ) -> BPT { return { fx + lx * c + ly * s, fy - lx * s + ly * c }; };

    // the modelled solids (bodies.ts modelSolids)
    {
        bool                                 smd = cls == "smd" || ( cls == "virtual" && !drill );
        EXTENT                               fabExt = layerExtent( fp, back ? B_Fab : F_Fab );
        std::optional<BODY_BOX2>             box;
        std::optional<std::array<double, 3>> circle;

        if( fabExt.pts.size() >= 2 )
        {
            BODY_BOX2 b{ INF, INF, -INF, -INF };

            for( const BPT& p : fabExt.pts )
            {
                BPT l = local( p );
                b.x0 = std::min( b.x0, l[0] );
                b.x1 = std::max( b.x1, l[0] );
                b.y0 = std::min( b.y0, l[1] );
                b.y1 = std::max( b.y1, l[1] );
            }

            box = b;
        }

        for( PCB_LAYER_ID layer : { back ? B_Fab : F_Fab, back ? B_SilkS : F_SilkS } )
        {
            std::optional<std::array<double, 3>> big;
            layerExtent( fp, layer, &big );

            if( big )
            {
                BPT l = local( { ( *big )[0], ( *big )[1] } );
                circle = std::array<double, 3>{ l[0], l[1], ( *big )[2] };
                break;
            }
        }

        std::vector<BODY_PAD> pads;

        for( const PAD* p : fp->Pads() )
        {
            BODY_PAD q;
            q.num = s8( p->GetNumber() );
            VECTOR2I rel = p->GetFPRelativePosition();
            q.x = mm( rel.x );
            q.y = mm( rel.y );
            VECTOR2I sz = p->GetSize( PADSTACK::ALL_LAYERS );
            q.w = mm( sz.x );
            q.h = mm( sz.y );
            q.drill = p->GetAttribute() == PAD_ATTRIB::PTH || p->GetAttribute() == PAD_ATTRIB::NPTH;
            pads.push_back( q );
        }

        std::optional<std::vector<BODY_SOLID>> solids;

        try
        {
            solids = PartSolids( lib, body.ref, pads, box, circle, smd );
        }
        catch( ... )
        {
            solids.reset();
        }

        if( solids && !solids->empty() )
        {
            for( BODY_SOLID& so : *solids )
            {
                if( so.k == BODY_SOLID::PRISM )
                {
                    for( BPT& p : so.pts )
                        p = world( p[0], p[1] );
                }
                else
                {
                    so.a = world( so.a[0], so.a[1] );
                    so.b = world( so.b[0], so.b[1] );
                }
            }

            body.solids = std::move( solids );
        }
    }

    if( ext.circle )
    {
        double r = std::max( 0.15, ( *ext.circle )[2] - inset );

        for( int i = 0; i < 32; i++ )
        {
            double t = 2 * M_PI * i / 32;
            body.pts.push_back( { ( *ext.circle )[0] + r * std::cos( t ), ( *ext.circle )[1] + r * std::sin( t ) } );
        }

        body.height = bodyHeight( cls == "virtual" ? "tht" : cls, body.ref, 2 * r, 2 * r, true );
        return body;
    }

    double x0 = INF, y0 = INF, x1 = -INF, y1 = -INF;

    for( const BPT& p : ext.pts )
    {
        BPT l = local( p );
        x0 = std::min( x0, l[0] );
        x1 = std::max( x1, l[0] );
        y0 = std::min( y0, l[1] );
        y1 = std::max( y1, l[1] );
    }

    auto shrink = [&]( double& lo, double& hi )
    {
        if( hi - lo > 2 * inset + 0.3 )
        {
            lo += inset;
            hi -= inset;
        }
    };
    shrink( x0, x1 );
    shrink( y0, y1 );

    if( !( x1 - x0 > 0.05 ) || !( y1 - y0 > 0.05 ) )
        return std::nullopt;

    body.pts = { world( x0, y0 ), world( x1, y0 ), world( x1, y1 ), world( x0, y1 ) };
    body.height = bodyHeight( cls == "virtual" ? ( drill ? "tht" : "smd" ) : cls, body.ref, x1 - x0, y1 - y0, false );
    return body;
}


// ------------------------------------------------------------------------------------------- body3d.ts

namespace
{

std::vector<BPT> hull( std::vector<BPT> p )
{
    std::stable_sort( p.begin(), p.end(),
                      []( const BPT& a, const BPT& b ) { return a[0] < b[0] || ( a[0] == b[0] && a[1] < b[1] ); } );

    if( p.size() < 3 )
        return p;

    auto cr = []( const BPT& o, const BPT& a, const BPT& b )
    {
        return ( a[0] - o[0] ) * ( b[1] - o[1] ) - ( a[1] - o[1] ) * ( b[0] - o[0] );
    };
    std::vector<BPT> lo, up;

    for( const BPT& q : p )
    {
        while( lo.size() >= 2 && cr( lo[lo.size() - 2], lo[lo.size() - 1], q ) <= 0 )
            lo.pop_back();

        lo.push_back( q );
    }

    for( int i = (int) p.size() - 1; i >= 0; i-- )
    {
        const BPT& q = p[i];

        while( up.size() >= 2 && cr( up[up.size() - 2], up[up.size() - 1], q ) <= 0 )
            up.pop_back();

        up.push_back( q );
    }

    lo.pop_back();
    up.pop_back();
    lo.insert( lo.end(), up.begin(), up.end() );
    return lo;
}

struct MINRECT
{
    BPT    c, u;
    double hu, hv;
};

MINRECT minRect( const std::vector<BPT>& pts )
{
    std::vector<BPT> h = hull( pts );
    bool             found = false;
    MINRECT          best{};
    double           bestA = 0;

    for( size_t i = 0; i < h.size(); i++ )
    {
        const BPT& p = h[i];
        const BPT& q = h[( i + 1 ) % h.size()];
        double     l = std::hypot( q[0] - p[0], q[1] - p[1] );

        if( l < 1e-9 )
            continue;

        BPT    u{ ( q[0] - p[0] ) / l, ( q[1] - p[1] ) / l }, v{ -u[1], u[0] };
        double a0 = INF, a1 = -INF, b0 = INF, b1 = -INF;

        for( const BPT& r : h )
        {
            double a = r[0] * u[0] + r[1] * u[1], b = r[0] * v[0] + r[1] * v[1];
            a0 = std::min( a0, a );
            a1 = std::max( a1, a );
            b0 = std::min( b0, b );
            b1 = std::max( b1, b );
        }

        double area = ( a1 - a0 ) * ( b1 - b0 );

        if( !found || area < bestA - 1e-9 )
        {
            double ca = ( a0 + a1 ) / 2, cb = ( b0 + b1 ) / 2;
            best = { { u[0] * ca + v[0] * cb, u[1] * ca + v[1] * cb }, u, ( a1 - a0 ) / 2, ( b1 - b0 ) / 2 };
            bestA = area;
            found = true;
        }
    }

    if( !found )
    {
        BPT p = pts.empty() ? BPT{ 0, 0 } : pts[0];
        return { p, { 1, 0 }, 0.01, 0.01 };
    }

    return best;
}

BOX3 prismBox( const std::vector<BPT>& pts, double z0, double z1, bool back, double thick,
               std::optional<double> face )
{
    double  f = face ? *face : back ? -thick : 0;
    MINRECT r = minRect( pts );
    double  lo = back ? f - z1 : f + z0, hi = back ? f - z0 : f + z1;
    BOX3    b;
    b.c = { r.c[0], r.c[1], ( lo + hi ) / 2 };
    b.ax = { BV3{ r.u[0], r.u[1], 0 }, BV3{ -r.u[1], r.u[0], 0 }, BV3{ 0, 0, 1 } };
    b.h = { std::max( r.hu, 0.005 ), std::max( r.hv, 0.005 ), std::max( ( hi - lo ) / 2, 0.005 ) };
    return b;
}

/// fab/cavities.ts stackGeometry: the depth of the top and bottom of each copper layer below the front face.
void stackGeometry( const BOARD* aBoard, std::map<std::string, double>& top, std::map<std::string, double>& bot )
{
    const BOARD_STACKUP& st = aBoard->GetDesignSettings().GetStackupDescriptor();
    double               z = 0;
    bool                 anyCopper = false;

    for( BOARD_STACKUP_ITEM* it : st.GetList() )
    {
        if( it->GetType() == BS_ITEM_TYPE_COPPER )
        {
            std::string name = s8( LSET::Name( it->GetBrdLayerId() ) );
            double      t = mm( it->GetThickness( 0 ) );
            top[name] = z;
            z += t;
            bot[name] = z;
            anyCopper = true;
        }
        else if( it->GetType() == BS_ITEM_TYPE_DIELECTRIC && anyCopper )
        {
            for( int k = 0; k < it->GetSublayersCount(); k++ )
                z += mm( it->GetThickness( k ) );
        }
    }
}

std::vector<BV3> corners( const BOX3& b )
{
    std::vector<BV3> out;

    for( int i : { -1, 1 } )
        for( int j : { -1, 1 } )
            for( int k : { -1, 1 } )
                out.push_back( add( add( add( b.c, mul( b.ax[0], i * b.h[0] ) ), mul( b.ax[1], j * b.h[1] ) ),
                                    mul( b.ax[2], k * b.h[2] ) ) );

    return out;
}

} // namespace


std::vector<BODY_PART> BodyParts( const BOARD* aBoard, double thickness )
{
    std::vector<BODY_PART>        out;
    std::map<std::string, double> top, bot;
    bool                          geo = false;

    for( const FOOTPRINT* fp : aBoard->Footprints() )
    {
        std::optional<BODY> ob = FootprintBody( fp );

        if( !ob || ob->pts.size() < 3 )
            continue;

        BODY& b = *ob;

        if( !b.inner.empty() && !b.face )
        {
            if( !geo )
            {
                stackGeometry( aBoard, top, bot );
                geo = true;
            }

            if( top.count( b.inner ) )
                b.face = -( b.back ? bot[b.inner] : top[b.inner] );
        }

        std::optional<double> field;
        std::regex            hRx( "^\\s*(\\d+(?:[.,]\\d+)?)\\s*(mm)?\\s*$", std::regex::ECMAScript | std::regex::icase );

        for( const PCB_FIELD* f : fp->GetFields() )
        {
            if( !f || s8( f->GetName() ).empty() )
                continue;

            std::string n = upper( s8( f->GetName() ) );

            if( n != "HEIGHT" )
                continue;

            std::smatch m;
            std::string v = s8( f->GetText() );

            if( std::regex_search( v, m, hRx ) )
            {
                std::string num = m[1].str();
                std::replace( num.begin(), num.end(), ',', '.' );
                double d = parseF( num );

                if( d != 0 && !std::isnan( d ) )
                    field = d;
                else
                    field.reset();
            }
        }

        BODY_PART part;
        double    topZ = 0;
        part.source = "estimate";

        if( field )
        {
            part.boxes.push_back( prismBox( b.pts, 0, *field, b.back, thickness, b.face ) );
            topZ = *field;
            part.source = "field";
        }
        else if( b.solids && !b.solids->empty() )
        {
            part.source = "model";

            for( const BODY_SOLID& s : *b.solids )
            {
                if( s.k == BODY_SOLID::PRISM )
                {
                    if( s.pts.size() >= 3 && s.z1 > s.z0 )
                    {
                        part.boxes.push_back( prismBox( s.pts, s.z0, s.z1, b.back, thickness, b.face ) );
                        topZ = std::max( topZ, s.z1 );
                    }
                }
                else if( s.k == BODY_SOLID::CYL )
                {
                    double dx = s.b[0] - s.a[0], dy = s.b[1] - s.a[1], l = std::hypot( dx, dy );

                    if( l == 0 )
                        l = 1;

                    double nx = -dy / l * s.r, ny = dx / l * s.r;
                    part.boxes.push_back( prismBox( { { s.a[0] + nx, s.a[1] + ny }, { s.b[0] + nx, s.b[1] + ny },
                                                      { s.b[0] - nx, s.b[1] - ny }, { s.a[0] - nx, s.a[1] - ny } },
                                                    std::max( 0.0, s.z - s.r ), s.z + s.r, b.back, thickness,
                                                    b.face ) );
                    topZ = std::max( topZ, s.z + s.r );
                }
                else
                {
                    double off = 0, z1 = 0, zmin = INF;

                    for( const BPT& o : s.outer )
                    {
                        off = std::max( off, std::fabs( o[0] ) );
                        z1 = std::max( z1, o[1] );
                        zmin = std::min( zmin, o[1] );
                    }

                    double z0 = std::max( 0.0, zmin );
                    double dx = s.b[0] - s.a[0], dy = s.b[1] - s.a[1], l = std::hypot( dx, dy );

                    if( l == 0 )
                        l = 1;

                    double nx = -dy / l * off, ny = dx / l * off;

                    if( z1 > z0 )
                    {
                        part.boxes.push_back(
                                prismBox( { { s.a[0] + nx, s.a[1] + ny }, { s.b[0] + nx, s.b[1] + ny },
                                            { s.b[0] - nx, s.b[1] - ny }, { s.a[0] - nx, s.a[1] - ny } },
                                          z0, z1, b.back, thickness, b.face ) );
                        topZ = std::max( topZ, z1 );
                    }
                }
            }
        }

        if( part.boxes.empty() )
        {
            part.boxes.push_back( prismBox( b.pts, 0, b.height, b.back, thickness, b.face ) );
            topZ = b.height;
        }

        double cx = 0, cy = 0;

        for( const BPT& p : b.pts )
        {
            cx += p[0];
            cy += p[1];
        }

        part.id = b.id;
        part.ref = b.ref;
        part.back = b.back;
        part.height = r3( topZ );
        part.x = cx / b.pts.size();
        part.y = cy / b.pts.size();
        out.push_back( std::move( part ) );
    }

    return out;
}


double BoxGap( const BOX3& a, const BOX3& b )
{
    std::vector<BV3> axes = { a.ax[0], a.ax[1], a.ax[2], b.ax[0], b.ax[1], b.ax[2] };

    for( const BV3& x : a.ax )
    {
        for( const BV3& y : b.ax )
        {
            BV3 c = cross( x, y );

            if( std::sqrt( c[0] * c[0] + c[1] * c[1] + c[2] * c[2] ) > 1e-6 )
                axes.push_back( norm( c ) );
        }
    }

    BV3    d = sub( b.c, a.c );
    double best = -INF;

    for( const BV3& L : axes )
    {
        double ra = a.h[0] * std::fabs( dot( a.ax[0], L ) ) + a.h[1] * std::fabs( dot( a.ax[1], L ) )
                    + a.h[2] * std::fabs( dot( a.ax[2], L ) );
        double rb = b.h[0] * std::fabs( dot( b.ax[0], L ) ) + b.h[1] * std::fabs( dot( b.ax[1], L ) )
                    + b.h[2] * std::fabs( dot( b.ax[2], L ) );
        best = std::max( best, std::fabs( dot( d, L ) ) - ra - rb );
    }

    if( best > 0 && a.ax[2][2] > 0.999 && b.ax[2][2] > 0.999 && std::fabs( dot( a.ax[0], b.ax[0] ) ) > 0.999 )
    {
        auto ext = []( const BOX3& bx )
        {
            std::array<std::array<double, 2>, 3> e;

            for( auto& v : e )
                v = { INF, -INF };

            for( const BV3& c : corners( bx ) )
            {
                for( int i = 0; i < 3; i++ )
                {
                    e[i][0] = std::min( e[i][0], c[i] );
                    e[i][1] = std::max( e[i][1], c[i] );
                }
            }

            return e;
        };
        auto   ea = ext( a ), eb = ext( b );
        double g[3];

        for( int i = 0; i < 3; i++ )
            g[i] = std::max( { 0.0, eb[i][0] - ea[i][1], ea[i][0] - eb[i][1] } );

        return std::sqrt( g[0] * g[0] + g[1] * g[1] + g[2] * g[2] );
    }

    return best;
}


namespace
{

using BOXES_OF = std::function<const std::vector<BOX3>&( const BODY_PART& )>;

std::vector<BODY_CLASH> pairs( const std::vector<const BODY_PART*>& parts, double clearance, const std::string& side,
                               const std::function<bool( const BODY_PART&, const BODY_PART& )>& same,
                               const BOXES_OF& boxesOf )
{
    std::vector<BODY_CLASH>                              out;
    std::vector<std::array<std::array<double, 2>, 3>> aabb;

    for( const BODY_PART* p : parts )
    {
        std::array<std::array<double, 2>, 3> e;

        for( auto& v : e )
            v = { INF, -INF };

        for( const BOX3& b : boxesOf( *p ) )
        {
            for( const BV3& c : corners( b ) )
            {
                for( int i = 0; i < 3; i++ )
                {
                    e[i][0] = std::min( e[i][0], c[i] );
                    e[i][1] = std::max( e[i][1], c[i] );
                }
            }
        }

        for( auto& v : e )
        {
            v[0] -= clearance;
            v[1] += clearance;
        }

        aabb.push_back( e );
    }

    for( size_t i = 0; i < parts.size(); i++ )
    {
        for( size_t j = i + 1; j < parts.size(); j++ )
        {
            if( !same( *parts[i], *parts[j] ) )
                continue;

            const auto& A = aabb[i];
            const auto& B = aabb[j];

            if( A[0][1] < B[0][0] || B[0][1] < A[0][0] || A[1][1] < B[1][0] || B[1][1] < A[1][0]
                || A[2][1] < B[2][0] || B[2][1] < A[2][0] )
                continue;

            double gap = INF;
            BV3    at{ 0, 0, 0 };

            for( const BOX3& x : boxesOf( *parts[i] ) )
            {
                for( const BOX3& y : boxesOf( *parts[j] ) )
                {
                    double g = BoxGap( x, y );

                    if( g < gap )
                    {
                        gap = g;
                        at = mul( add( x.c, y.c ), 0.5 );
                    }
                }
            }

            if( gap >= clearance - 1e-9 )
                continue;

            const BODY_PART& a = *parts[i];
            const BODY_PART& b = *parts[j];
            BODY_CLASH       c;
            c.kind = gap < -1e-6 ? "collision" : "clearance";
            std::vector<std::string> est;

            for( const BODY_PART* p : { &a, &b } )
            {
                if( p->source == "estimate" )
                    est.push_back( p->ref );
            }

            std::string fold = side == "folded" ? " with the board folded" : "";
            c.text = c.kind == "collision"
                             ? a.ref + " and " + b.ref + ": component bodies collide (" + JsNum( r3( -gap ) )
                                       + " mm into each other" + fold + ")"
                             : a.ref + " and " + b.ref + ": component bodies " + JsNum( r3( gap ) ) + " mm apart"
                                       + fold + " (clearance " + JsNum( r3( clearance ) ) + " mm)";

            if( !est.empty() )
            {
                std::string list;

                for( size_t k = 0; k < est.size(); k++ )
                    list += ( k ? ", " : "" ) + est[k];

                c.text += "; " + list + " estimated from " + ( est.size() == 1 ? "its" : "their" )
                          + " courtyard (give a Height field or a 3D model)";
            }

            c.a = a.ref;
            c.b = b.ref;
            c.ids = { a.id, b.id };
            c.gap = r3( gap );
            c.x = r3( at[0] );
            c.y = r3( at[1] );
            c.z = r3( at[2] );
            c.side = side;
            out.push_back( c );
        }
    }

    std::stable_sort( out.begin(), out.end(),
                      []( const BODY_CLASH& p, const BODY_CLASH& q ) { return p.gap < q.gap; } );
    return out;
}

} // namespace


std::vector<BODY_CLASH> BodyClearance( const std::vector<BODY_PART>& aParts, double aClearance )
{
    std::vector<const BODY_PART*> ptrs;

    for( const BODY_PART& p : aParts )
        ptrs.push_back( &p );

    std::vector<BODY_CLASH> out = pairs(
            ptrs, aClearance, "top", []( const BODY_PART& a, const BODY_PART& b ) { return a.back == b.back; },
            []( const BODY_PART& p ) -> const std::vector<BOX3>& { return p.boxes; } );

    for( BODY_CLASH& c : out )
    {
        for( const BODY_PART& p : aParts )
        {
            if( p.id == c.ids[0] )
            {
                c.side = p.back ? "bottom" : "top";
                break;
            }
        }
    }

    return out;
}


// ------------------------------------------------------------------------------------------- bends

namespace
{

bool pointInPolygon( const std::vector<BPT>& pts, double x, double y )
{
    bool inside = false;

    for( size_t i = 0, j = pts.size() - 1; i < pts.size(); j = i++ )
    {
        double xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1];

        if( ( yi > y ) != ( yj > y ) && x < ( xj - xi ) * ( y - yi ) / ( yj - yi ) + xi )
            inside = !inside;
    }

    return inside;
}

double r6( double x ) { return jsRound( x * 1e6 ) / 1e6; }

/// pcb-tools/rigid-flex.ts bendLine: the middle line along the bend area's smallest enclosing rectangle.
bool bendLine( const std::vector<BPT>& poly, BPT& aA, BPT& aB )
{
    std::vector<BPT> h = hull( poly );

    if( h.size() < 3 )
        return false;

    bool   found = false;
    double bArea = 0, bMinU = 0, bMaxU = 0, bMinV = 0, bMaxV = 0;
    BPT    bu{}, bv{};

    for( size_t i = 0; i < h.size(); i++ )
    {
        const BPT& p = h[i];
        const BPT& q = h[( i + 1 ) % h.size()];
        double     l = std::hypot( q[0] - p[0], q[1] - p[1] );

        if( l < 1e-9 )
            continue;

        BPT    u{ ( q[0] - p[0] ) / l, ( q[1] - p[1] ) / l }, v{ -u[1], u[0] };
        double minU = INF, maxU = -INF, minV = INF, maxV = -INF;

        for( const BPT& r : h )
        {
            double a = r[0] * u[0] + r[1] * u[1], b = r[0] * v[0] + r[1] * v[1];
            minU = std::min( minU, a );
            maxU = std::max( maxU, a );
            minV = std::min( minV, b );
            maxV = std::max( maxV, b );
        }

        double area = ( maxU - minU ) * ( maxV - minV );

        if( !found || area < bArea - 1e-9 )
        {
            found = true;
            bArea = area;
            bu = u;
            bv = v;
            bMinU = minU;
            bMaxU = maxU;
            bMinV = minV;
            bMaxV = maxV;
        }
    }

    if( !found )
        return false;

    BPT    u = bu, v = bv;
    double minU = bMinU, maxU = bMaxU, minV = bMinV, maxV = bMaxV;

    if( maxV - minV > maxU - minU )
    {
        BPT nu = v, nv{ -u[0], -u[1] };
        u = nu;
        v = nv;
        double a0 = minU, a1 = maxU;
        minU = minV;
        maxU = maxV;
        minV = -a1;
        maxV = -a0;
    }

    double mv = ( minV + maxV ) / 2;
    auto   at = [&]( double s ) -> BPT { return { u[0] * s + v[0] * mv, u[1] * s + v[1] * mv }; };
    BPT    a = at( minU ), b = at( maxU );
    aA = { r6( a[0] ), r6( a[1] ) };
    aB = { r6( b[0] ), r6( b[1] ) };
    return true;
}

struct OUTLINE
{
    std::vector<BPT>              contour;
    std::vector<std::vector<BPT>> cutouts;
};

std::vector<BPT> chainPts( const SHAPE_LINE_CHAIN& ch )
{
    std::vector<BPT> out;

    for( int i = 0; i < ch.PointCount(); i++ )
        out.push_back( { mm( ch.CPoint( i ).x ), mm( ch.CPoint( i ).y ) } );

    return out;
}

} // namespace


std::vector<BEND_AREA> BoardBends( const BOARD* aBoard )
{
    std::vector<BEND_AREA> out;
    std::regex             flexRx( "^flex\\s*(?:region)?\\s*:\\s*(.+)$", std::regex::ECMAScript | std::regex::icase );
    std::regex             bendRx( "^bend\\b\\s*:?\\s*([\\s\\S]*)$", std::regex::ECMAScript | std::regex::icase );

    for( const ZONE* z : aBoard->Zones() )
    {
        if( !z->GetIsRuleArea() )
            continue;

        std::string name = s8( z->GetZoneName() );

        while( !name.empty() && std::isspace( (unsigned char) name.back() ) )
            name.pop_back();

        while( !name.empty() && std::isspace( (unsigned char) name.front() ) )
            name.erase( name.begin() );

        std::smatch m;

        if( std::regex_search( name, flexRx ) || !std::regex_search( name, m, bendRx ) )
            continue;

        std::string t = m[1].str();
        BEND_AREA   b;
        b.id = s8( z->m_Uuid.AsString() );
        b.name = s8( z->GetZoneName() );
        std::smatch r, a, side;

        if( std::regex_search( t, r, std::regex( "R\\s*=?\\s*([\\d.]+)\\s*(mm|mil)?", std::regex::ECMAScript
                                                                                          | std::regex::icase ) ) )
        {
            double v = parseF( r[1].str() ) * ( r[2].matched && upper( r[2].str() ) == "MIL" ? 0.0254 : 1 );
            b.radius = std::isfinite( v ) ? v : 1;
        }

        if( std::regex_search( t, a, std::regex( "([\\d.]+)\\s*(?:\xC2\xB0|deg)", std::regex::ECMAScript
                                                                                     | std::regex::icase ) ) )
            b.angle = std::min( 360.0, parseF( a[1].str() ) );

        if( std::regex_search( t, side, std::regex( "inner\\s*=?\\s*(top|bottom)", std::regex::ECMAScript
                                                                                     | std::regex::icase ) )
            || std::regex_search( t, side, std::regex( "\\b(top|bottom)\\b", std::regex::ECMAScript
                                                                                | std::regex::icase ) ) )
            b.innerBottom = upper( side[1].str() ) == "BOTTOM";

        if( z->Outline()->OutlineCount() )
            b.poly = chainPts( z->Outline()->COutline( 0 ) );

        if( b.poly.size() < 3 )
            continue;

        b.hasLine = bendLine( b.poly, b.lineA, b.lineB );
        out.push_back( b );
    }

    return out;
}


// ------------------------------------------------------------------------------------------- folding

namespace
{

BV3 applyR( const RIGID& m, const BV3& p )
{
    return { dot( m.R[0], p ) + m.t[0], dot( m.R[1], p ) + m.t[1], dot( m.R[2], p ) + m.t[2] };
}

BV3 rotV( const RIGID& m, const BV3& v ) { return { dot( m.R[0], v ), dot( m.R[1], v ), dot( m.R[2], v ) }; }

RIGID compose( const RIGID& a, const RIGID& b )
{
    auto col = [&]( int j ) { return rotV( a, BV3{ b.R[0][j], b.R[1][j], b.R[2][j] } ); };
    BV3  c0 = col( 0 ), c1 = col( 1 ), c2 = col( 2 );
    RIGID r;
    r.R = { BV3{ c0[0], c1[0], c2[0] }, BV3{ c0[1], c1[1], c2[1] }, BV3{ c0[2], c1[2], c2[2] } };
    r.t = applyR( a, b.t );
    r.identity = false;
    return r;
}

RIGID beyond( const FOLD_BEND& b )
{
    if( b.theta < 1e-6 )
        return RIGID();

    double c = std::cos( b.sigma * b.theta ), s = std::sin( b.sigma * b.theta ), sR = b.sigma * b.R;
    BV3    U{ b.U[0], b.U[1], 0 }, Vv{ b.V[0], b.V[1], 0 }, N{ 0, 0, 1 }, o{ b.s0[0], b.s0[1], 0 };
    BV3    tl{ -b.w * c + sR * s, 0, -b.w * s - sR * c + sR };
    std::array<BV3, 3> Lm{ BV3{ c, 0, -s }, BV3{ 0, 1, 0 }, BV3{ s, 0, c } };
    auto BT = [&]( const BV3& p ) -> BV3 { return { dot( U, p ), dot( Vv, p ), dot( N, p ) }; };
    auto Bx = [&]( const BV3& q ) -> BV3 { return add( add( mul( U, q[0] ), mul( Vv, q[1] ) ), mul( N, q[2] ) ); };
    auto Lx = [&]( const BV3& q ) -> BV3 { return { dot( Lm[0], q ), dot( Lm[1], q ), dot( Lm[2], q ) }; };
    auto Rg = [&]( const BV3& e ) { return Bx( Lx( BT( e ) ) ); };
    BV3  e0 = Rg( { 1, 0, 0 } ), e1 = Rg( { 0, 1, 0 } ), e2 = Rg( { 0, 0, 1 } );
    RIGID r;
    r.R = { BV3{ e0[0], e1[0], e2[0] }, BV3{ e0[1], e1[1], e2[1] }, BV3{ e0[2], e1[2], e2[2] } };
    r.t = add( o, Bx( add( Lx( BT( mul( o, -1 ) ) ), tl ) ) );
    r.identity = false;
    return r;
}

BV3 rollPoint( const FOLD_BEND& b, double x, double y, double z )
{
    if( b.theta < 1e-6 )
        return { x, y, z };

    double u = ( x - b.s0[0] ) * b.U[0] + ( y - b.s0[1] ) * b.U[1];
    double v = ( x - b.s0[0] ) * b.V[0] + ( y - b.s0[1] ) * b.V[1];
    double uu = std::max( 0.0, std::min( b.w, u ) );
    double phi = b.sigma * ( uu / ( b.R != 0 ? b.R : 1 ) ), sR = b.sigma * b.R;
    double lu = -( z - sR ) * std::sin( phi ), lz = ( z - sR ) * std::cos( phi ) + sR;
    return { b.s0[0] + b.U[0] * lu + b.V[0] * v, b.s0[1] + b.U[1] * lu + b.V[1] * v, lz };
}

BOX3 moveBox( const RIGID& mo, const BOX3& b )
{
    BOX3 r;
    r.c = applyR( mo, b.c );
    r.ax = { rotV( mo, b.ax[0] ), rotV( mo, b.ax[1] ), rotV( mo, b.ax[2] ) };
    r.h = b.h;
    return r;
}

int pieceOf( const FOLD_MODEL& m, const BODY_PART& p )
{
    int i = (int) std::floor( ( p.x - m.x0 ) / m.cell ), j = (int) std::floor( ( p.y - m.y0 ) / m.cell );
    int g = i < 0 || j < 0 || i >= m.nx || j >= m.ny ? -1 : m.grid[j * m.nx + i];
    return g >= 0 ? g : -1;
}

} // namespace


FOLD_MODEL FoldModel( const BOARD* aBoard, const std::vector<BEND_AREA>& bends, double thickness, double cellMm )
{
    FOLD_MODEL m;
    m.thickness = thickness;

    // the board's shape (viewer3d/outline.ts boardShape: GetBoardPolygonOutlines)
    std::vector<OUTLINE> outlines;
    SHAPE_POLY_SET       polys;
    const_cast<BOARD*>( aBoard )->GetBoardPolygonOutlines( polys, true );

    for( int i = 0; i < polys.OutlineCount(); i++ )
    {
        OUTLINE o;
        o.contour = chainPts( polys.COutline( i ) );

        for( int h = 0; h < polys.HoleCount( i ); h++ )
            o.cutouts.push_back( chainPts( polys.CHole( i, h ) ) );

        outlines.push_back( std::move( o ) );
    }

    double bx0 = INF, by0 = INF, bx1 = -INF, by1 = -INF;

    for( const OUTLINE& o : outlines )
    {
        for( const BPT& p : o.contour )
        {
            bx0 = std::min( bx0, p[0] );
            bx1 = std::max( bx1, p[0] );
            by0 = std::min( by0, p[1] );
            by1 = std::max( by1, p[1] );
        }
    }

    if( outlines.empty() )
    {
        bx0 = by0 = 0;
        bx1 = by1 = 1;
    }

    double cell = cellMm > 0 ? cellMm : std::max( 0.2, std::min( 1.5, std::max( bx1 - bx0, by1 - by0 ) / 220 ) );
    int    nx = std::max( 1, (int) std::ceil( ( bx1 - bx0 ) / cell ) );
    int    ny = std::max( 1, (int) std::ceil( ( by1 - by0 ) / cell ) );
    m.cell = cell;
    m.x0 = bx0;
    m.y0 = by0;
    m.nx = nx;
    m.ny = ny;
    m.grid.assign( (size_t) nx * ny, -1 );

    auto inBoard = [&]( double x, double y )
    {
        for( const OUTLINE& o : outlines )
        {
            if( !pointInPolygon( o.contour, x, y ) )
                continue;

            bool cut = false;

            for( const auto& c : o.cutouts )
                cut = cut || pointInPolygon( c, x, y );

            if( !cut )
                return true;
        }

        return false;
    };

    std::vector<FOLD_BEND>& B = m.bends;

    for( const BEND_AREA& b : bends )
    {
        if( !b.hasLine || b.poly.size() < 3 )
            continue;

        double dx = b.lineB[0] - b.lineA[0], dy = b.lineB[1] - b.lineA[1], l = std::hypot( dx, dy );

        if( l == 0 )
            l = 1;

        BPT    V{ dx / l, dy / l }, U{ -V[1], V[0] };
        double lo = INF, hi = -INF;

        for( const BPT& p : b.poly )
        {
            double s = ( p[0] - b.lineA[0] ) * U[0] + ( p[1] - b.lineA[1] ) * U[1];
            lo = std::min( lo, s );
            hi = std::max( hi, s );
        }

        double    theta = std::fabs( b.angle ) * M_PI / 180, w = hi - lo;
        FOLD_BEND fb;
        fb.id = b.id;
        fb.name = b.name;
        fb.poly = b.poly;
        fb.s0 = { b.lineA[0] + U[0] * lo, b.lineA[1] + U[1] * lo };
        fb.U = U;
        fb.V = V;
        fb.w = w;
        fb.R = theta > 1e-6 ? w / theta : b.radius;
        fb.theta = theta;
        double ang = b.angle != 0 && !std::isnan( b.angle ) ? b.angle : 1;
        fb.sigma = ( b.innerBottom ? -1 : 1 ) * ( ang > 0 ? 1 : ang < 0 ? -1 : 0 );
        B.push_back( fb );
    }

    const int UNL = -3 - 1000000;

    for( int j = 0; j < ny; j++ )
    {
        for( int i = 0; i < nx; i++ )
        {
            double x = bx0 + ( i + 0.5 ) * cell, y = by0 + ( j + 0.5 ) * cell;

            if( !inBoard( x, y ) )
                continue;

            int bi = -1;

            for( size_t k = 0; k < B.size(); k++ )
            {
                if( pointInPolygon( B[k].poly, x, y ) )
                {
                    bi = (int) k;
                    break;
                }
            }

            m.grid[j * nx + i] = bi >= 0 ? -( 2 + bi ) : UNL;
        }
    }

    // flood fill the rigid pieces
    for( size_t s = 0; s < m.grid.size(); s++ )
    {
        if( m.grid[s] != UNL )
            continue;

        int id = (int) m.regions.size();
        m.regions.push_back( FOLD_REGION() );
        std::vector<int> stack{ (int) s };
        m.grid[s] = id;

        while( !stack.empty() )
        {
            int c = stack.back();
            stack.pop_back();
            m.regions[id].cells++;
            int i = c % nx, j = ( c - i ) / nx;

            for( auto [di, dj] : { std::pair{ 1, 0 }, std::pair{ -1, 0 }, std::pair{ 0, 1 }, std::pair{ 0, -1 } } )
            {
                int a = i + di, b = j + dj;

                if( a < 0 || b < 0 || a >= nx || b >= ny )
                    continue;

                int k = b * nx + a;

                if( m.grid[k] == UNL )
                {
                    m.grid[k] = id;
                    stack.push_back( k );
                }
            }
        }
    }

    auto at = [&]( double x, double y ) -> int
    {
        int i = (int) std::floor( ( x - bx0 ) / cell ), j = (int) std::floor( ( y - by0 ) / cell );
        return i < 0 || j < 0 || i >= nx || j >= ny ? -1 : m.grid[j * nx + i];
    };

    std::vector<std::array<int, 2>> sides;

    for( const FOLD_BEND& b : B )
    {
        auto count = [&]( double off )
        {
            std::vector<std::pair<int, int>> tally;
            double                           maxV = -INF, v0 = INF;

            for( const BPT& p : b.poly )
            {
                double v = ( p[0] - b.s0[0] ) * b.V[0] + ( p[1] - b.s0[1] ) * b.V[1];
                maxV = std::max( maxV, v );
                v0 = std::min( v0, v );
            }

            double L = std::fabs( maxV );
            double v1 = v0 + std::max( L - v0, 0.0 );

            for( int k = 0; k <= 20; k++ )
            {
                double v = v0 + ( v1 - v0 ) * ( k + 0.5 ) / 21;
                double x = b.s0[0] + b.U[0] * off + b.V[0] * v, y = b.s0[1] + b.U[1] * off + b.V[1] * v;
                int    r = at( x, y );

                if( r >= 0 )
                {
                    auto it = std::find_if( tally.begin(), tally.end(), [&]( auto& e ) { return e.first == r; } );

                    if( it == tally.end() )
                        tally.push_back( { r, 1 } );
                    else
                        it->second++;
                }
            }

            int best = -1, n = 0;

            for( auto& [r, c] : tally )
            {
                if( c > n )
                {
                    n = c;
                    best = r;
                }
            }

            return best;
        };

        sides.push_back( { count( -1.5 * cell ), count( b.w + 1.5 * cell ) } );
    }

    int anchor = 0;

    for( size_t i = 0; i < m.regions.size(); i++ )
    {
        if( m.regions[i].cells > m.regions[anchor].cells )
            anchor = (int) i;
    }

    m.anchor = anchor;
    std::set<int>   done{ anchor };
    std::deque<int> queue{ anchor };

    while( !queue.empty() && !m.regions.empty() )
    {
        int r = queue.front();
        queue.pop_front();

        for( size_t bi = 0; bi < B.size(); bi++ )
        {
            FOLD_BEND& b = B[bi];
            int        lo = sides[bi][0], hi = sides[bi][1];

            if( b.near_ >= 0 )
                continue;

            int farSide;

            if( lo == r && hi >= 0 && !done.count( hi ) )
            {
                farSide = hi;
            }
            else if( hi == r && lo >= 0 && !done.count( lo ) )
            {
                farSide = lo;
                b.s0 = { b.s0[0] + b.U[0] * b.w, b.s0[1] + b.U[1] * b.w };
                b.U = { -b.U[0], -b.U[1] };
                b.V = { -b.V[0], -b.V[1] };
            }
            else
            {
                continue;
            }

            b.near_ = r;
            b.far_ = farSide;
            m.regions[farSide].motion = compose( m.regions[r].motion, beyond( b ) );
            m.regions[farSide].via = m.regions[r].via;
            m.regions[farSide].via.push_back( !b.name.empty() ? b.name : b.id );
            done.insert( farSide );
            queue.push_back( farSide );
        }
    }

    for( const FOLD_BEND& b : B )
    {
        if( b.near_ < 0 )
            m.warnings.push_back( ( !b.name.empty() ? b.name : std::string( "A bend" ) )
                                  + " does not join two pieces of the board (it does not cross the flex from edge "
                                    "to edge), so nothing folds there." );
    }

    for( size_t i = 0; i < m.regions.size(); i++ )
    {
        if( !done.count( (int) i ) && m.regions[i].cells > 4 )
            m.warnings.push_back( "A piece of the board is not joined to the rest by a bend; it is drawn where it "
                                  "lies." );
    }

    return m;
}


BV3 FoldPoint( const FOLD_MODEL& m, double x, double y, double z )
{
    int i = (int) std::floor( ( x - m.x0 ) / m.cell ), j = (int) std::floor( ( y - m.y0 ) / m.cell );
    int g = i < 0 || j < 0 || i >= m.nx || j >= m.ny ? -1 : m.grid[j * m.nx + i];

    if( g == -1 )
    {
        int best = std::numeric_limits<int>::max();

        for( int dj = -2; dj <= 2; dj++ )
        {
            for( int di = -2; di <= 2; di++ )
            {
                int a = i + di, b = j + dj;

                if( a < 0 || b < 0 || a >= m.nx || b >= m.ny )
                    continue;

                int v = m.grid[b * m.nx + a];

                if( v != -1 && di * di + dj * dj < best )
                {
                    best = di * di + dj * dj;
                    g = v;
                }
            }
        }
    }

    if( g >= 0 )
        return applyR( m.regions[g].motion, { x, y, z } );

    if( g <= -2 )
    {
        size_t bi = (size_t) ( -g - 2 );

        if( bi < m.bends.size() && m.bends[bi].near_ >= 0 )
            return applyR( m.regions[m.bends[bi].near_].motion, rollPoint( m.bends[bi], x, y, z ) );
    }

    return { x, y, z };
}


std::vector<BODY_CLASH> FoldedClashes( const FOLD_MODEL& m, const std::vector<BODY_PART>& parts, double clearance )
{
    std::map<std::string, int>               piece;
    std::map<std::string, std::vector<BOX3>> moved;
    RIGID                                    ID;

    for( const BODY_PART& p : parts )
    {
        int g = pieceOf( m, p );
        piece[p.id] = g;
        const RIGID&      mo = g >= 0 ? m.regions[g].motion : ID;
        std::vector<BOX3> bx;

        for( const BOX3& b : p.boxes )
            bx.push_back( moveBox( mo, b ) );

        moved[p.id] = std::move( bx );
    }

    std::vector<const BODY_PART*> on;

    for( const BODY_PART& p : parts )
    {
        if( piece[p.id] >= 0 )
            on.push_back( &p );
    }

    std::vector<BODY_CLASH> out = pairs(
            on, clearance, "folded",
            [&]( const BODY_PART& a, const BODY_PART& b ) { return piece[a.id] != piece[b.id]; },
            [&]( const BODY_PART& p ) -> const std::vector<BOX3>& { return moved[p.id]; } );

    for( int r = 0; r < (int) m.regions.size(); r++ )
    {
        if( m.regions[r].motion.identity && r != m.anchor )
            continue;

        std::vector<BOX3> slabs;

        for( int j = 0; j < m.ny; j++ )
        {
            int i = 0;

            while( i < m.nx )
            {
                if( m.grid[j * m.nx + i] != r )
                {
                    i++;
                    continue;
                }

                int k = i;

                while( k < m.nx && m.grid[j * m.nx + k] == r )
                    k++;

                double x0 = m.x0 + i * m.cell, x1 = m.x0 + k * m.cell, y0 = m.y0 + j * m.cell, y1 = y0 + m.cell;
                BOX3   s;
                s.c = { ( x0 + x1 ) / 2, ( y0 + y1 ) / 2, -m.thickness / 2 };
                s.ax = { BV3{ 1, 0, 0 }, BV3{ 0, 1, 0 }, BV3{ 0, 0, 1 } };
                s.h = { ( x1 - x0 ) / 2, m.cell / 2, m.thickness / 2 };
                slabs.push_back( moveBox( m.regions[r].motion, s ) );
                i = k;
            }
        }

        for( const BODY_PART& p : parts )
        {
            int g = piece[p.id];

            if( g < 0 || g == r )
                continue;

            double gap = INF;
            BV3    at{ 0, 0, 0 };

            for( const BOX3& b : moved[p.id] )
            {
                double reach = b.h[0] + b.h[1] + b.h[2];

                for( const BOX3& s : slabs )
                {
                    if( std::fabs( b.c[0] - s.c[0] ) > reach + s.h[0] + 2
                        || std::fabs( b.c[1] - s.c[1] ) > reach + s.h[0] + 2
                        || std::fabs( b.c[2] - s.c[2] ) > reach + s.h[0] + 2 )
                        continue;

                    double d = BoxGap( b, s );

                    if( d < gap )
                    {
                        gap = d;
                        at = b.c;
                    }
                }
            }

            if( gap < clearance - 1e-9 )
            {
                BODY_CLASH c;
                c.a = p.ref;
                c.b = "board";
                c.ids = { p.id, p.id };
                c.gap = r3( gap );
                c.kind = gap < -1e-6 ? "collision" : "clearance";
                c.x = r3( at[0] );
                c.y = r3( at[1] );
                c.z = r3( at[2] );
                c.side = "folded";
                c.text = gap < -1e-6 ? p.ref + " runs " + JsNum( r3( -gap ) ) + " mm into the board with the board folded"
                                     : p.ref + " is " + JsNum( r3( gap ) ) + " mm from the board with the board folded "
                                               "(clearance " + JsNum( r3( clearance ) ) + " mm)";
                out.push_back( c );
            }
        }
    }

    std::stable_sort( out.begin(), out.end(),
                      []( const BODY_CLASH& a, const BODY_CLASH& b ) { return a.gap < b.gap; } );
    return out;
}


std::vector<FOLD_FACE> FoldedFaces( const FOLD_MODEL& m, const std::vector<BODY_PART>& parts, double aYaw,
                                    double aPitch, const std::vector<BODY_CLASH>& clashes,
                                    const unsigned char boardRgb[3] )
{
    double yaw = aYaw * M_PI / 180, pitch = aPitch * M_PI / 180;
    auto   view = [&]( const BV3& p ) -> BV3
    {
        double x = p[0], y = -p[1], z = p[2];
        double x1 = x * std::cos( yaw ) - y * std::sin( yaw ), y1 = x * std::sin( yaw ) + y * std::cos( yaw );
        return { x1, -( y1 * std::sin( pitch ) + z * std::cos( pitch ) ),
                 y1 * std::cos( pitch ) - z * std::sin( pitch ) };
    };
    BV3  light = norm( { 0.3, -0.5, 0.8 } );
    auto shade = [&]( const unsigned char rgb[3], const BV3& n, unsigned char out[3] )
    {
        double k = 0.45 + 0.55 * std::fabs( dot( norm( n ), light ) );

        for( int i = 0; i < 3; i++ )
            out[i] = (unsigned char) jsRound( rgb[i] * k );
    };
    const unsigned char partC[3] = { 0x3c, 0x3c, 0x3c }, clashC[3] = { 0xd2, 0x3c, 0x3c };
    std::set<std::string> bad;

    for( const BODY_CLASH& c : clashes )
    {
        bad.insert( c.ids[0] );
        bad.insert( c.ids[1] );
    }

    std::vector<FOLD_FACE> polys;
    int step = std::max( 1, (int) jsRound( std::max( m.nx, m.ny ) / 160.0 ) );

    for( int j = 0; j < m.ny; j += step )
    {
        int i = 0;

        while( i < m.nx )
        {
            int g = m.grid[j * m.nx + i];

            if( g == -1 )
            {
                i++;
                continue;
            }

            int k = i + step;

            if( g >= 0 )
            {
                while( k < m.nx && m.grid[j * m.nx + k] == g )
                    k += step;
            }

            k = std::min( k, m.nx );
            double x0 = m.x0 + i * m.cell, x1 = m.x0 + k * m.cell, y0 = m.y0 + j * m.cell;
            double y1 = y0 + m.cell * step;
            BV3    q[4] = { FoldPoint( m, x0 + 1e-4, y0 + 1e-4 ), FoldPoint( m, x1 - 1e-4, y0 + 1e-4 ),
                            FoldPoint( m, x1 - 1e-4, y1 - 1e-4 ), FoldPoint( m, x0 + 1e-4, y1 - 1e-4 ) };
            BV3    n = cross( sub( q[1], q[0] ), sub( q[3], q[0] ) );
            FOLD_FACE f;
            double    d = 0;

            for( const BV3& p : q )
            {
                BV3 v = view( p );
                f.pts.push_back( { v[0], v[1] } );
                d += v[2];
            }

            f.depth = d / 4;
            shade( boardRgb, n, f.rgb );
            polys.push_back( f );
            i = k;
        }
    }

    RIGID ID;

    for( const BODY_PART& p : parts )
    {
        int          g = pieceOf( m, p );
        const RIGID& mo = g >= 0 ? m.regions[g].motion : ID;

        for( const BOX3& b0 : p.boxes )
        {
            BOX3             b = moveBox( mo, b0 );
            std::vector<BV3> cs = corners( b );
            static const int faces[6][4] = { { 0, 1, 3, 2 }, { 4, 6, 7, 5 }, { 0, 4, 5, 1 },
                                             { 2, 3, 7, 6 }, { 0, 2, 6, 4 }, { 1, 5, 7, 3 } };

            for( const auto& fc : faces )
            {
                BV3       q[4] = { cs[fc[0]], cs[fc[1]], cs[fc[2]], cs[fc[3]] };
                BV3       n = cross( sub( q[1], q[0] ), sub( q[3], q[0] ) );
                FOLD_FACE f;
                double    d = 0;

                for( const BV3& pt : q )
                {
                    BV3 v = view( pt );
                    f.pts.push_back( { v[0], v[1] } );
                    d += v[2];
                }

                f.depth = d / 4 - 0.01;
                f.part = true;
                shade( bad.count( p.id ) ? clashC : partC, n, f.rgb );
                polys.push_back( f );
            }
        }
    }

    std::stable_sort( polys.begin(), polys.end(),
                      []( const FOLD_FACE& a, const FOLD_FACE& b ) { return a.depth > b.depth; } );
    return polys;
}


double BoardThicknessMm( const BOARD* aBoard )
{
    double t = mm( aBoard->GetDesignSettings().GetBoardThickness() );
    return t > 0 ? t : 1.6;
}


json ClashJson( const BODY_CLASH& c )
{
    return { { "a", c.a },       { "b", c.b },       { "ids", { c.ids[0], c.ids[1] } }, { "gap", c.gap },
             { "kind", c.kind }, { "x", c.x },       { "y", c.y },
             { "z", c.z },       { "side", c.side }, { "text", c.text } };
}


json BodyClearanceJson( const BOARD* aBoard, const json& aRequest )
{
    double clearance = 0.25;

    if( aRequest.contains( "clearance" ) && aRequest["clearance"].is_number() && aRequest["clearance"].get<double>() >= 0 )
        clearance = aRequest["clearance"].get<double>();

    bool                   fold = aRequest.value( "fold", true );
    double                 thick = BoardThicknessMm( aBoard );
    std::vector<BODY_PART> parts = BodyParts( aBoard, thick );
    json                   flat = json::array(), estimated = json::array(), warnings = json::array();
    json                   folded = nullptr;
    int                    bendCount = 0;

    for( const BODY_CLASH& c : BodyClearance( parts, clearance ) )
        flat.push_back( ClashJson( c ) );

    if( fold )
    {
        std::vector<BEND_AREA> bends = BoardBends( aBoard );

        if( !bends.empty() )
        {
            FOLD_MODEL fm = FoldModel( aBoard, bends, thick );
            bendCount = (int) fm.bends.size();

            for( const std::string& w : fm.warnings )
                warnings.push_back( w );

            folded = json::array();

            for( const BODY_CLASH& c : FoldedClashes( fm, parts, clearance ) )
                folded.push_back( ClashJson( c ) );
        }
    }

    for( const BODY_PART& p : parts )
    {
        if( p.source == "estimate" )
            estimated.push_back( p.ref );
    }

    json partList = json::array();

    for( const BODY_PART& p : parts )
        partList.push_back( { { "ref", p.ref }, { "height", p.height }, { "source", p.source },
                              { "boxes", (int) p.boxes.size() } } );

    return { { "flat", flat },
             { "folded", folded },
             { "warnings", warnings },
             { "parts", (int) parts.size() },
             { "estimated", estimated },
             { "bends", bendCount },
             { "bodies", partList } };
}

} // namespace ANALYSIS
