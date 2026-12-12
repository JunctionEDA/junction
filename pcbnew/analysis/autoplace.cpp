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

#include "autoplace.h"
#include "analysis_job.h"
#include "printed.h"      // ToFixed
#include "testpoints.h"   // BoardOutlineRing

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <deque>
#include <functional>
#include <limits>
#include <map>
#include <memory>
#include <regex>
#include <set>
#include <unordered_map>

#include <board.h>
#include <footprint.h>
#include <pad.h>
#include <lset.h>
#include <pcb_field.h>
#include <pcb_shape.h>
#include <pcb_text.h>

namespace ANALYSIS
{

namespace
{

const double CRITICAL_PULL = 4, SQUARE_GAIN = 0.05, ESCAPE = 1.5, LANE = 0.7;
const double INF = std::numeric_limits<double>::infinity();

struct P2
{
    double x = 0, y = 0;
};

using BOX = BOX4;

double jsRound( double v )
{
    return std::floor( v + 0.5 );
}

double r3( double v )
{
    double x = std::stod( ToFixed( v, 3 ) );
    return x == 0 ? 0 : x;
}

std::string jsNum( double v )
{
    // String(number) for the short decimals the choices use
    char buf[64];
    snprintf( buf, sizeof buf, "%.15g", v );
    return buf;
}

P2 rotv( double deg, double x, double y )
{
    double r = deg * M_PI / 180, c = std::cos( r ), s = std::sin( r );
    return { x * c + y * s, -x * s + y * c };
}

double norm( double d )
{
    return std::fmod( std::fmod( jsRound( d ), 360 ) + 360, 360 );
}

BOX turnBox( const BOX& b, double deg )
{
    double x0 = INF, y0 = INF, x1 = -INF, y1 = -INF;
    double pts[4][2] = { { b[0], b[1] }, { b[2], b[1] }, { b[2], b[3] }, { b[0], b[3] } };

    for( auto& q : pts )
    {
        P2 p = rotv( deg, q[0], q[1] );
        x0 = std::min( x0, p.x );
        y0 = std::min( y0, p.y );
        x1 = std::max( x1, p.x );
        y1 = std::max( y1, p.y );
    }

    return { x0, y0, x1, y1 };
}

BOX shift( const BOX& b, double x, double y )
{
    return { b[0] + x, b[1] + y, b[2] + x, b[3] + y };
}

bool hit( const BOX& a, const BOX& b, double gap )
{
    return a[0] < b[2] + gap - 1e-6 && a[2] > b[0] - gap + 1e-6 && a[1] < b[3] + gap - 1e-6
           && a[3] > b[1] - gap + 1e-6;
}

bool crosses( const P2& a, const P2& b, const P2& c, const P2& d )
{
    auto o = []( const P2& p, const P2& q, const P2& r )
    {
        double v = ( q.x - p.x ) * ( r.y - p.y ) - ( q.y - p.y ) * ( r.x - p.x );
        return std::abs( v ) < 1e-9 ? 0 : v > 0 ? 1 : -1;
    };

    auto same = []( const P2& p, const P2& q )
    {
        return std::hypot( p.x - q.x, p.y - q.y ) < 1e-6;
    };

    if( same( a, c ) || same( a, d ) || same( b, c ) || same( b, d ) )
        return false;

    return o( a, b, c ) * o( a, b, d ) < 0 && o( c, d, a ) * o( c, d, b ) < 0;
}

double segDist( double px, double py, const P2& a, const P2& b )
{
    double vx = b.x - a.x, vy = b.y - a.y, L = vx * vx + vy * vy;
    double t = L < 1e-12 ? 0 : std::max( 0.0, std::min( 1.0, ( ( px - a.x ) * vx + ( py - a.y ) * vy ) / L ) );
    return std::hypot( px - a.x - t * vx, py - a.y - t * vy );
}

// ---- the web's net names (router/netkind.ts, impedance.ts, route.ts)

const std::regex GROUNDISH( "^/?(.*/)?([ADP]?GND\\w*|VSS\\w*|EARTH)$", std::regex::icase );
const std::regex GLOBAL_NAME( "^/?(GND|AGND|DGND|PGND|VSS|VCC|VDD|VBUS|VIN|VBAT|\\+?\\d+V\\d*|\\+?\\d+\\.\\d+V|\\+\\d*V\\d*[A-Z]*)$",
                              std::regex::icase );

bool isSupplyNetUncached( const std::string& n )
{
    static const std::regex a( "^/?(.*/)?(A|D|P)?(GND|VSS|VEE)\\w*$|^/?(.*/)?[+-]?\\d+(V\\d*|\\.\\d+V)\\w*$|^/?(.*/)?"
                               "(VCC|VDD|VBUS|VBAT|VIN|VSYS|VPP|VAA|VREF|VOUT|VTT|V\\d+V\\d*|PWR|\\+BATT|-BATT)\\w*$",
                               std::regex::icase );
    static const std::regex b( "(_|\\b)(EN|SENSE|SNS|FB|PG|OK|DET|MON|ADC)\\w*$", std::regex::icase );
    return std::regex_search( n, a ) && !std::regex_search( n, b );
}

/// The placer asks these of the same few hundred net names millions of times; std::regex is slow, so each answer is
/// kept by name (per thread: Place Candidates may run placements side by side).
bool isSupplyNet( const std::string& n )
{
    thread_local std::unordered_map<std::string, bool> memo;
    auto                                               it = memo.find( n );

    if( it != memo.end() )
        return it->second;

    return memo.emplace( n, isSupplyNetUncached( n ) ).first->second;
}

bool pairBaseUncached( const std::string& net, std::string& aBase )
{
    static const std::regex re( "^(.*?)(\\+|-|_P|_N|DP|DM|P|N)(\\)?)$" );
    static const std::regex v( "(^|[/_(])V$", std::regex::icase );
    static const std::regex alnum( "[A-Z0-9]$" );
    std::smatch             m;

    if( !std::regex_match( net, m, re ) || m[1].str().empty() || isSupplyNet( net ) )
        return false;

    std::string m1 = m[1].str();

    if( std::regex_search( m1, v ) )
        return false;

    std::string t = m[2].str();

    if( ( t == "P" || t == "N" ) && !std::regex_search( m1, alnum ) )
        return false;

    aBase = m1 + ( t.size() == 2 && t[0] == 'D' ? "D" : "" ) + "~" + m[3].str();
    return true;
}

bool pairBase( const std::string& net, std::string& aBase )
{
    thread_local std::unordered_map<std::string, std::pair<bool, std::string>> memo;
    auto                                                                       it = memo.find( net );

    if( it == memo.end() )
    {
        std::string b;
        bool        ok = pairBaseUncached( net, b );
        it = memo.emplace( net, std::make_pair( ok, b ) ).first;
    }

    if( it->second.first )
        aBase = it->second.second;

    return it->second.first;
}

bool isCriticalNetUncached( const std::string& n )
{
    static const std::regex usb( "USB|(^|[/_(])D[+\\-PM]\\)?$", std::regex::icase );
    static const std::regex xtal( "(^|[/_\\-.(])(XTAL|XIN|XOUT|XI|XO|XC\\d?|XL\\d?|OSC(_?32K?)?_?(IN|OUT|I|O)|OSCI|OSCO|"
                                  "XTAL_?[PN]|X(32K?)_?[PN])\\d*([_\\-.)]|$)",
                                  std::regex::icase );
    return std::regex_search( n, usb ) || std::regex_search( n, xtal );
}

bool isCriticalNet( const std::string& n )
{
    thread_local std::unordered_map<std::string, bool> memo;
    auto                                               it = memo.find( n );

    if( it != memo.end() )
        return it->second;

    return memo.emplace( n, isCriticalNetUncached( n ) ).first->second;
}

bool isGroundish( const std::string& n )
{
    thread_local std::unordered_map<std::string, bool> memo;
    auto                                               it = memo.find( n );

    if( it != memo.end() )
        return it->second;

    return memo.emplace( n, std::regex_search( n, GROUNDISH ) ).first->second;
}

bool isMotionSensor( const FOOTPRINT* fp )
{
    static const std::regex notRef( "^(C|R|L|D|J|P|TP|SW|Y|X|FB|F)\\d", std::regex::icase );
    static const std::regex fieldName( "^(Value|Description|MPN|Part ?Number|Manufacturer_Part_Number|LCSC)$",
                                       std::regex::icase );
    static const std::regex motion( "\\b(IMU|accelerometer|accel|gyro\\w*|magnetometer|compass|inertial|6-?axis|"
                                    "9-?axis)\\b|^(ICM-?\\d|MPU-?\\d|BMI\\d|BMX\\d|BNO\\d|BMM\\d|BMA\\d|LSM\\d|LIS\\d|"
                                    "ASM330|ISM330|IIS\\d|IAM-?\\d|ADXL\\d|ADXRS|MMA\\d|FXOS|FXAS|KX\\w?\\d|MMC\\d|"
                                    "QMC\\d|HMC\\d|AK09|SCH16|MC34X)",
                                    std::regex::icase );

    if( std::regex_search( fp->GetReference().ToStdString(), notRef ) )
        return false;

    for( const PCB_FIELD* f : fp->GetFields() )
    {
        if( !f || !std::regex_match( f->GetName().ToStdString(), fieldName ) )
            continue;

        std::string v = f->GetText().ToStdString();
        size_t      a = v.find_first_not_of( " \t\r\n" ), b = v.find_last_not_of( " \t\r\n" );
        v = a == std::string::npos ? "" : v.substr( a, b - a + 1 );

        if( std::regex_search( v, motion ) )
            return true;
    }

    return false;
}

// ---- footprint courtyards as pcb-tools courtyards(): primitives chained into closed loops 0.02 mm apart

struct ARC3
{
    double x, y, r, a0, a1;
    bool   anticlockwise;
};

bool arcFrom3( const P2& p0, const P2& pm, const P2& p1, ARC3& out )
{
    double ax = p0.x, ay = p0.y, bx = pm.x, by = pm.y, cx = p1.x, cy = p1.y;
    double d = 2 * ( ax * ( by - cy ) + bx * ( cy - ay ) + cx * ( ay - by ) );

    if( std::abs( d ) < 1e-9 )
        return false;

    double ux = ( ( ax * ax + ay * ay ) * ( by - cy ) + ( bx * bx + by * by ) * ( cy - ay ) + ( cx * cx + cy * cy ) * ( ay - by ) ) / d;
    double uy = ( ( ax * ax + ay * ay ) * ( cx - bx ) + ( bx * bx + by * by ) * ( ax - cx ) + ( cx * cx + cy * cy ) * ( bx - ax ) ) / d;
    double r = std::hypot( ax - ux, ay - uy );
    double a0 = std::atan2( ay - uy, ax - ux ), am = std::atan2( by - uy, bx - ux ), a1 = std::atan2( cy - uy, cx - ux );
    auto   nrm = []( double a ) { return std::fmod( std::fmod( a, 2 * M_PI ) + 2 * M_PI, 2 * M_PI ); };
    bool   ccw = nrm( am - a0 ) <= nrm( a1 - a0 );
    out = { ux, uy, r, a0, a1, !ccw };
    return true;
}

std::vector<P2> arcPoints( const ARC3& arc, const P2& start, const P2& end )
{
    double sweep = arc.anticlockwise ? arc.a0 - arc.a1 : arc.a1 - arc.a0;
    sweep = std::fmod( std::fmod( sweep, 2 * M_PI ) + 2 * M_PI, 2 * M_PI );

    if( sweep == 0 )
        sweep = 2 * M_PI;

    double step = arc.r > 1e-4 ? 2 * std::acos( std::max( -1.0, 1 - 1e-4 / arc.r ) ) : M_PI / 24;
    int    n = (int) std::min( 4096.0, std::max( 4.0, std::ceil( sweep / step ) ) );

    std::vector<P2> out = { start };

    for( int i = 1; i < n; i++ )
    {
        double t = arc.a0 + ( arc.anticlockwise ? -1 : 1 ) * sweep * i / n;
        out.push_back( { arc.x + arc.r * std::cos( t ), arc.y + arc.r * std::sin( t ) } );
    }

    out.push_back( end );
    return out;
}

std::vector<std::vector<P2>> chainLoops( const std::vector<std::vector<P2>>& chains, double tol )
{
    auto same = [&]( const P2& a, const P2& b )
    {
        return std::abs( a.x - b.x ) <= tol && std::abs( a.y - b.y ) <= tol;
    };

    std::vector<std::vector<P2>> loops, open;

    for( const auto& c : chains )
    {
        if( std::any_of( c.begin(), c.end(), [&]( const P2& q ) { return !same( q, c[0] ); } ) )
            open.push_back( c );
    }

    while( !open.empty() )
    {
        std::vector<P2> cur = open.back();
        open.pop_back();

        if( cur.size() > 2 && same( cur[0], cur.back() ) )
        {
            loops.push_back( std::vector<P2>( cur.begin(), cur.end() - 1 ) );
            continue;
        }

        bool grew = true;

        while( grew && !same( cur[0], cur.back() ) )
        {
            grew = false;
            P2 tail = cur.back();

            for( size_t i = 0; i < open.size(); i++ )
            {
                const std::vector<P2>& c = open[i];

                if( same( c[0], tail ) )
                {
                    cur.insert( cur.end(), c.begin() + 1, c.end() );
                    open.erase( open.begin() + i );
                    grew = true;
                    break;
                }

                if( same( c.back(), tail ) )
                {
                    std::vector<P2> rev( c.begin(), c.end() - 1 );
                    std::reverse( rev.begin(), rev.end() );
                    cur.insert( cur.end(), rev.begin(), rev.end() );
                    open.erase( open.begin() + i );
                    grew = true;
                    break;
                }
            }
        }

        if( cur.size() > 2 && same( cur[0], cur.back() ) )
            loops.push_back( std::vector<P2>( cur.begin(), cur.end() - 1 ) );
    }

    return loops;
}

P2 mm( const VECTOR2I& v )
{
    return { v.x / 1e6, v.y / 1e6 };
}

/// A drawing as pcb-tools edgeShapes / courtyards take it: one open or closed polyline (circles as `aCircleN` points).
void shapeChain( const PCB_SHAPE* s, int aCircleN, std::vector<std::vector<P2>>& chains )
{
    switch( s->GetShape() )
    {
    case SHAPE_T::SEGMENT: chains.push_back( { mm( s->GetStart() ), mm( s->GetEnd() ) } ); break;

    case SHAPE_T::RECTANGLE:
    {
        std::vector<VECTOR2I> c = s->GetRectCorners();
        std::vector<P2>       pts;

        for( const VECTOR2I& v : c )
            pts.push_back( mm( v ) );

        if( pts.size() == 4 )
        {
            pts.push_back( pts[0] );
            chains.push_back( pts );
        }

        break;
    }

    case SHAPE_T::CIRCLE:
    {
        P2              c = mm( s->GetCenter() ), e = mm( s->GetEnd() );
        double          r = std::hypot( e.x - c.x, e.y - c.y );
        std::vector<P2> pts;

        for( int i = 0; i < aCircleN; i++ )
        {
            pts.push_back( { c.x + r * std::cos( i * M_PI / ( aCircleN / 2 ) ),
                             c.y + r * std::sin( i * M_PI / ( aCircleN / 2 ) ) } );
        }

        pts.push_back( pts[0] );
        chains.push_back( pts );
        break;
    }

    case SHAPE_T::ARC:
    {
        P2   a = mm( s->GetStart() ), m = mm( s->GetArcMid() ), b = mm( s->GetEnd() );
        ARC3 arc;
        chains.push_back( arcFrom3( a, m, b, arc ) ? arcPoints( arc, a, b ) : std::vector<P2>{ a, b } );
        break;
    }

    case SHAPE_T::POLY:
    {
        std::vector<P2> pts;

        for( const VECTOR2I& v : s->GetPolyPoints() )
            pts.push_back( mm( v ) );

        if( pts.size() > 2 )
        {
            pts.push_back( pts[0] );
            chains.push_back( pts );
        }

        break;
    }

    case SHAPE_T::BEZIER:
    {
        // canvas bezierPts: 16 even steps of t
        P2              a = mm( s->GetStart() ), b = mm( s->GetBezierC1() ), c = mm( s->GetBezierC2() ),
                        d = mm( s->GetEnd() );
        std::vector<P2> pts;

        for( int i = 0; i <= 16; i++ )
        {
            double t = i / 16.0, u = 1 - t;
            pts.push_back( { u * u * u * a.x + 3 * u * u * t * b.x + 3 * u * t * t * c.x + t * t * t * d.x,
                             u * u * u * a.y + 3 * u * u * t * b.y + 3 * u * t * t * c.y + t * t * t * d.y } );
        }

        chains.push_back( pts );
        break;
    }

    default: break;
    }
}

std::vector<std::vector<P2>> courtyardLoops( const FOOTPRINT* fp, PCB_LAYER_ID layer )
{
    std::vector<std::vector<P2>> chains;

    for( const BOARD_ITEM* item : fp->GraphicalItems() )
    {
        // courtyards() takes no curves
        if( item->Type() == PCB_SHAPE_T && item->GetLayer() == layer
            && static_cast<const PCB_SHAPE*>( item )->GetShape() != SHAPE_T::BEZIER )
            shapeChain( static_cast<const PCB_SHAPE*>( item ), 32, chains );
    }

    return chains.empty() ? chains : chainLoops( chains, 0.02 );
}

std::vector<P2> courtyardPoints( const FOOTPRINT* fp )
{
    std::vector<P2> out;

    for( PCB_LAYER_ID layer : { F_CrtYd, B_CrtYd } )
    {
        for( const auto& loop : courtyardLoops( fp, layer ) )
            out.insert( out.end(), loop.begin(), loop.end() );
    }

    return out;
}

/// The points of one net with a nearest-point question that a grid answers without looking at every point: the
/// placer asks it for every pad of a block at every grid position, and a supply net can have thousands of pads.
/// The answer is the same number a plain scan gives (the same sum for each point, and the smallest of them).
struct NEAR_SET
{
    std::vector<P2> pts;

    double nearestL1( double x, double y, double dx, double dy )
    {
        auto dist = [&]( const P2& q ) { return std::abs( q.x - x - dx ) + std::abs( q.y - y - dy ); };
        double best = INF;

        if( pts.size() < 64 )
        {
            for( const P2& q : pts )
                best = std::min( best, dist( q ) );

            return best;
        }

        if( m_indexed != pts.size() )
            build();

        double px = x + dx, py = y + dy;
        long   ci = (long) std::floor( ( px - m_x0 ) / m_cell ), cj = (long) std::floor( ( py - m_y0 ) / m_cell );
        long   far_ = std::max( { std::abs( ci ), std::abs( ci - m_nx + 1 ), std::abs( cj ), std::abs( cj - m_ny + 1 ) } );

        for( long r = 0; r <= far_; r++ )
        {
            // a point in ring r is more than r - 1 cells away along one axis, so at least that far in L1
            if( r >= 1 && best < ( r - 1 ) * m_cell - 1e-7 )
                break;

            for( long i = ci - r; i <= ci + r; i++ )
            {
                if( i < 0 || i >= m_nx )
                    continue;

                bool edgeCol = i == ci - r || i == ci + r;

                for( long j = cj - r; j <= cj + r; j += ( edgeCol ? 1 : 2 * r ) )
                {
                    if( j >= 0 && j < m_ny )
                    {
                        for( int k = m_start[i * m_ny + j]; k < m_start[i * m_ny + j + 1]; k++ )
                            best = std::min( best, dist( pts[m_order[k]] ) );
                    }

                    if( r == 0 )
                        break;
                }
            }
        }

        return best;
    }

private:
    void build()
    {
        double x0 = INF, y0 = INF, x1 = -INF, y1 = -INF;

        for( const P2& q : pts )
        {
            x0 = std::min( x0, q.x );
            y0 = std::min( y0, q.y );
            x1 = std::max( x1, q.x );
            y1 = std::max( y1, q.y );
        }

        double area = std::max( 1.0, ( x1 - x0 ) * ( y1 - y0 ) );
        m_cell = std::max( 0.5, std::sqrt( area / pts.size() ) * 2 );
        m_x0 = x0;
        m_y0 = y0;
        m_nx = (long) std::floor( ( x1 - x0 ) / m_cell ) + 1;
        m_ny = (long) std::floor( ( y1 - y0 ) / m_cell ) + 1;

        std::vector<long> cellOf( pts.size() );
        m_start.assign( m_nx * m_ny + 1, 0 );

        for( size_t k = 0; k < pts.size(); k++ )
        {
            long i = std::min( m_nx - 1, (long) std::floor( ( pts[k].x - x0 ) / m_cell ) );
            long j = std::min( m_ny - 1, (long) std::floor( ( pts[k].y - y0 ) / m_cell ) );
            cellOf[k] = i * m_ny + j;
            m_start[cellOf[k] + 1]++;
        }

        for( size_t c = 1; c < m_start.size(); c++ )
            m_start[c] += m_start[c - 1];

        std::vector<int> fill( m_start.begin(), m_start.end() - 1 );
        m_order.assign( pts.size(), 0 );

        for( size_t k = 0; k < pts.size(); k++ )
            m_order[fill[cellOf[k]]++] = (int) k;

        m_indexed = pts.size();
    }

    size_t           m_indexed = 0;
    double           m_x0 = 0, m_y0 = 0, m_cell = 1;
    long             m_nx = 1, m_ny = 1;
    std::vector<int> m_start, m_order;
};

// ---- parts and blocks

struct PADL
{
    double      x, y;
    std::string net;
    bool        thru;
};

struct PART
{
    std::string         ref, id, sheet;
    const FOOTPRINT*    fp = nullptr;
    double              cur[3] = { 0, 0, 0 };
    bool                flip = false, back = false, thru = false;
    std::optional<BOX>  edgeBox;
    std::vector<PADL>   pads;
    BOX                 box{}, padBox{};
    std::vector<BOX>    holes;
    const PLACE_SPEC*   spec = nullptr;
    bool                movable = false;
    std::string         group;
    double              x = 0, y = 0, rot = 0;
    bool                placed = false;
};

struct BLOCK
{
    std::string        name;
    std::vector<PART*> parts;
    PART*              anchor = nullptr;
    BOX                box{}, padBox{};
    double             x = 0, y = 0, rot = 0;
    bool               placed = false, fixed = false;
    std::string        edge;
};

std::unique_ptr<PART> partOf( const FOOTPRINT* src, const PLACE_SPEC* spec )
{
    auto p = std::make_unique<PART>();
    p->cur[0] = src->GetPosition().x / 1e6;
    p->cur[1] = src->GetPosition().y / 1e6;
    p->cur[2] = src->GetOrientation().AsDegrees();
    bool isBack = src->GetLayer() == B_Cu;
    bool wantBack = spec && !spec->side.empty() ? spec->side == "back" : isBack;
    p->flip = wantBack != isBack;

    std::unique_ptr<FOOTPRINT> copy;
    const FOOTPRINT*           fp = src;

    if( p->flip )
    {
        copy.reset( static_cast<FOOTPRINT*>( src->Clone() ) );
        copy->Flip( src->GetPosition(), FLIP_DIRECTION::LEFT_RIGHT );
        fp = copy.get();
    }

    double fx = fp->GetPosition().x / 1e6, fy = fp->GetPosition().y / 1e6, frot = fp->GetOrientation().AsDegrees();
    BOX    pb = { INF, INF, -INF, -INF };
    double x0 = INF, y0 = INF, x1 = -INF, y1 = -INF;
    bool   thru = false;

    auto take = [&]( double ax, double ay, double m )
    {
        P2 l = rotv( -frot, ax - fx, ay - fy );
        x0 = std::min( x0, l.x - m );
        y0 = std::min( y0, l.y - m );
        x1 = std::max( x1, l.x + m );
        y1 = std::max( y1, l.y + m );
    };

    for( const PAD* pad : fp->Pads() )
    {
        bool t = pad->GetAttribute() == PAD_ATTRIB::PTH || pad->GetAttribute() == PAD_ATTRIB::NPTH;

        if( t )
            thru = true;

        P2       l = rotv( -frot, pad->GetPosition().x / 1e6 - fx, pad->GetPosition().y / 1e6 - fy );
        VECTOR2I sz = pad->GetSize( PADSTACK::ALL_LAYERS );
        double   m = std::max( sz.x, sz.y ) / 2e6;

        p->pads.push_back( { l.x, l.y, pad->GetNetname().ToStdString(), t } );
        pb = { std::min( pb[0], l.x - m ), std::min( pb[1], l.y - m ), std::max( pb[2], l.x + m ), std::max( pb[3], l.y + m ) };

        if( t )
            p->holes.push_back( { l.x - m, l.y - m, l.x + m, l.y + m } );
    }

    bool any = false;

    for( const P2& q : courtyardPoints( fp ) )
    {
        take( q.x, q.y, 0 );
        any = true;
    }

    if( !any )
    {
        for( const PAD* pad : fp->Pads() )
        {
            VECTOR2I sz = pad->GetSize( PADSTACK::ALL_LAYERS );
            take( pad->GetPosition().x / 1e6, pad->GetPosition().y / 1e6, std::max( sz.x, sz.y ) / 2e6 + 0.25 );
        }
    }

    if( x0 > x1 )
    {
        x0 = y0 = -0.5;
        x1 = y1 = 0.5;
    }

    // where the edge of the board belongs on a connector that hangs over it
    auto cut = [&]( int side, double v )
    {
        BOX e = { x0, y0, x1, y1 };
        e[side] = v;
        p->edgeBox = e;
    };

    static const std::regex edgeText( "pcb.?edge|board.?edge", std::regex::icase );
    bool                    saysEdge = false;

    for( const BOARD_ITEM* item : fp->GraphicalItems() )
    {
        if( item->Type() == PCB_TEXT_T
            && std::regex_search( static_cast<const PCB_TEXT*>( item )->GetText().ToStdString(), edgeText ) )
            saysEdge = true;
    }

    if( saysEdge )
    {
        for( const BOARD_ITEM* item : fp->GraphicalItems() )
        {
            if( item->Type() != PCB_SHAPE_T || static_cast<const PCB_SHAPE*>( item )->GetShape() != SHAPE_T::SEGMENT )
                continue;

            std::string layer = LSET::Name( item->GetLayer() ).ToStdString();

            if( layer.size() < 5 || layer.substr( layer.size() - 5 ) != ".User" )
                continue;

            const PCB_SHAPE* s = static_cast<const PCB_SHAPE*>( item );
            // the line in the footprint's own frame, as the file has it
            P2     a = rotv( -frot, s->GetStart().x / 1e6 - fx, s->GetStart().y / 1e6 - fy );
            P2     b = rotv( -frot, s->GetEnd().x / 1e6 - fx, s->GetEnd().y / 1e6 - fy );
            double ax = r3( a.x ), ay = r3( a.y ), bx = r3( b.x ), by = r3( b.y );

            if( std::abs( ay - by ) < 1e-3 && std::abs( ax - bx ) >= ( x1 - x0 ) / 2 && ay > y0 && ay < y1 )
                cut( ay > ( y0 + y1 ) / 2 ? 3 : 1, ay );
            else if( std::abs( ax - bx ) < 1e-3 && std::abs( ay - by ) >= ( y1 - y0 ) / 2 && ax > x0 && ax < x1 )
                cut( ax > ( x0 + x1 ) / 2 ? 2 : 0, ax );
        }
    }

    static const std::regex recept( "USB|HDMI|DisplayPort|RJ\\d\\d|SD_?Card|microSD|Jack", std::regex::icase );
    static const std::regex vert( "Vertical", std::regex::icase );
    std::string             fpName = fp->GetFPID().Format().c_str();

    if( !p->edgeBox && !p->pads.empty() && std::regex_search( fpName, recept ) && !std::regex_search( fpName, vert ) )
    {
        double front[4] = { pb[0] - x0, pb[1] - y0, x1 - pb[2], y1 - pb[3] };
        int    side = (int) ( std::max_element( front, front + 4 ) - front );
        double over = std::min( 1.0, front[side] - 0.75 );

        if( over >= 0.2 )
        {
            double lo[2] = { x0, y0 }, hi[2] = { x1, y1 };
            cut( side, side < 2 ? lo[side] + over : hi[side - 2] - over );
        }
    }

    wxString sheet = src->GetSheetname();

    if( sheet.IsEmpty() )
        sheet = src->GetPath().AsString();

    std::string sh = sheet.ToStdString();
    size_t      slash = sh.rfind( '/' );

    p->sheet = slash == std::string::npos ? sh : sh.substr( 0, slash );
    p->ref = src->GetReference().ToStdString();
    p->id = src->m_Uuid.AsStdString();
    p->fp = src;
    p->back = wantBack;
    p->thru = thru;
    p->box = { x0, y0, x1, y1 };
    p->padBox = pb[0] <= pb[2] ? pb : p->box;
    p->spec = spec;
    return p;
}

bool isFixedAt( const PART* p )
{
    return p->spec && p->spec->fixedAt;
}

struct GEO
{
    PART*              p;
    BOX                b;
    double             rot, x, y;
    std::vector<P2>    poly;   ///< the true outline of a part off the 90° steps
};

std::vector<P2> corners( const BOX& b )
{
    return { { b[0], b[1] }, { b[2], b[1] }, { b[2], b[3] }, { b[0], b[3] } };
}

GEO geo( PART* p, double rot, double x, double y )
{
    GEO g{ p, shift( turnBox( p->box, rot ), x, y ), rot, x, y, {} };

    if( std::fmod( norm( rot ), 90 ) != 0 )
    {
        for( const P2& c : corners( p->box ) )
        {
            P2 a = rotv( rot, c.x, c.y );
            g.poly.push_back( { a.x + x, a.y + y } );
        }
    }

    return g;
}

bool apart( const std::vector<P2>& A, const std::vector<P2>& B, double g )
{
    for( const std::vector<P2>* poly : { &A, &B } )
    {
        for( size_t i = 0; i < poly->size(); i++ )
        {
            const P2& p0 = ( *poly )[i];
            const P2& p1 = ( *poly )[( i + 1 ) % poly->size()];
            double    L = std::hypot( p1.x - p0.x, p1.y - p0.y );

            if( !L )
                continue;

            double nx = -( p1.y - p0.y ) / L, ny = ( p1.x - p0.x ) / L;
            double a0 = INF, a1 = -INF, b0 = INF, b1 = -INF;

            for( const P2& q : A )
            {
                double d = q.x * nx + q.y * ny;
                a0 = std::min( a0, d );
                a1 = std::max( a1, d );
            }

            for( const P2& q : B )
            {
                double d = q.x * nx + q.y * ny;
                b0 = std::min( b0, d );
                b1 = std::max( b1, d );
            }

            if( a0 >= b1 + g - 1e-6 || b0 >= a1 + g - 1e-6 )
                return true;
        }
    }

    return false;
}

double mst( const std::vector<P2>& pts )
{
    size_t n = pts.size();

    if( n < 2 )
        return 0;

    std::vector<double> d( n, INF );
    std::vector<char>   used( n, 0 );
    double              sum = 0;
    size_t              k = 0;
    used[0] = 1;

    for( size_t c = 1; c < n; c++ )
    {
        long j = -1;

        for( size_t i = 0; i < n; i++ )
        {
            if( used[i] )
                continue;

            double v = std::hypot( pts[i].x - pts[k].x, pts[i].y - pts[k].y );

            if( v < d[i] )
                d[i] = v;

            if( j < 0 || d[i] < d[j] )
                j = (long) i;
        }

        used[j] = 1;
        sum += d[j];
        k = (size_t) j;
    }

    return sum;
}

struct ARRANGED
{
    std::vector<PLACEMENT>   placements;
    PLACE_SCORE              score;
    std::vector<PLACE_GROUP> groups;
    int                      squeezed = 0;
    BOX                      O{};
    double                   fill = 0;
};

} // namespace


std::vector<std::vector<std::array<double, 2>>> CourtyardLoops( const FOOTPRINT* aFootprint, PCB_LAYER_ID aLayer )
{
    std::vector<std::vector<std::array<double, 2>>> out;

    for( const auto& loop : courtyardLoops( aFootprint, aLayer ) )
    {
        std::vector<std::array<double, 2>> r;

        for( const P2& p : loop )
            r.push_back( { p.x, p.y } );

        out.push_back( r );
    }

    return out;
}


namespace
{
std::vector<P2> toP2( const std::vector<std::array<double, 2>>& v )
{
    std::vector<P2> o;
    o.reserve( v.size() );

    for( const auto& q : v )
        o.push_back( { q[0], q[1] } );

    return o;
}

std::vector<std::array<double, 2>> fromP2( const std::vector<P2>& v )
{
    std::vector<std::array<double, 2>> o;
    o.reserve( v.size() );

    for( const P2& q : v )
        o.push_back( { q.x, q.y } );

    return o;
}
} // namespace


void WebShapeChain( const PCB_SHAPE* aShape, int aCircleN, std::vector<std::vector<std::array<double, 2>>>& aChains )
{
    std::vector<std::vector<P2>> chains;
    shapeChain( aShape, aCircleN, chains );

    for( const auto& c : chains )
        aChains.push_back( fromP2( c ) );
}


std::vector<std::array<double, 2>> WebArcPoints( const std::array<double, 2>& a, const std::array<double, 2>& m,
                                                 const std::array<double, 2>& b )
{
    P2   pa{ a[0], a[1] }, pm{ m[0], m[1] }, pb{ b[0], b[1] };
    ARC3 arc;

    if( !arcFrom3( pa, pm, pb, arc ) )
        return { a, b };

    return fromP2( arcPoints( arc, pa, pb ) );
}


std::vector<std::vector<std::array<double, 2>>> WebChainLoops( const std::vector<std::vector<std::array<double, 2>>>& aChains,
                                                               double aTol )
{
    std::vector<std::vector<P2>> chains;

    for( const auto& c : aChains )
        chains.push_back( toP2( c ) );

    std::vector<std::vector<std::array<double, 2>>> out;

    for( const auto& l : chainLoops( chains, aTol ) )
        out.push_back( fromP2( l ) );

    return out;
}


bool EdgeOutlineRing( const BOARD* aBoard, std::vector<std::array<double, 2>>& aRing )
{
    // pcb-tools boardOutline: every Edge.Cuts drawing (board and footprints) as a polyline, chained 0.01 mm apart
    // into loops; the loop with the largest area
    std::vector<std::vector<P2>> chains;

    for( const BOARD_ITEM* d : aBoard->Drawings() )
    {
        if( d->Type() == PCB_SHAPE_T && d->GetLayer() == Edge_Cuts )
            shapeChain( static_cast<const PCB_SHAPE*>( d ), 48, chains );
    }

    for( const FOOTPRINT* fp : aBoard->Footprints() )
    {
        for( const BOARD_ITEM* g : fp->GraphicalItems() )
        {
            if( g->Type() == PCB_SHAPE_T && g->GetLayer() == Edge_Cuts )
                shapeChain( static_cast<const PCB_SHAPE*>( g ), 48, chains );
        }
    }

    aRing.clear();

    if( chains.empty() )
        return false;

    double bestA = 0;

    for( const std::vector<P2>& l : chainLoops( chains, 0.01 ) )
    {
        double a = 0;

        for( size_t i = 0; i < l.size(); i++ )
        {
            const P2& p = l[i];
            const P2& q = l[( i + 1 ) % l.size()];
            a += p.x * q.y - q.x * p.y;
        }

        a = std::abs( a / 2 );

        if( a > bestA )
        {
            bestA = a;
            aRing.clear();

            for( const P2& p : l )
                aRing.push_back( { p.x, p.y } );
        }
    }

    return true;
}


PLACE_OPTIONS PlaceOptions( const nlohmann::json& a )
{
    PLACE_OPTIONS o;

    if( !a.is_object() )
        return o;

    if( a.contains( "footprints" ) && a["footprints"].is_array() )
    {
        for( const auto& f : a["footprints"] )
        {
            if( !f.is_object() || !f.contains( "ref" ) || !f["ref"].is_string() )
                continue;

            PLACE_SPEC s;
            s.ref = f["ref"].get<std::string>();
            s.group = f.value( "group", std::string() );
            s.near_ = f.value( "near", std::string() );
            s.side = f.value( "side", std::string() );
            s.edge = f.value( "edge", std::string() );
            s.anchor = f.value( "anchor", false );

            if( f.contains( "rot" ) && f["rot"].is_number() )
                s.rot = f["rot"].get<double>();

            if( f.contains( "fixed" ) )
            {
                if( f["fixed"].is_boolean() )
                {
                    s.fixedFlag = f["fixed"].get<bool>();
                }
                else if( f["fixed"].is_object() )
                {
                    s.fixedAt = true;
                    s.fx = f["fixed"].value( "x", 0.0 );
                    s.fy = f["fixed"].value( "y", 0.0 );

                    if( f["fixed"].contains( "rot" ) && f["fixed"]["rot"].is_number() )
                        s.frot = f["fixed"]["rot"].get<double>();
                }
            }

            o.footprints.push_back( s );
        }
    }

    if( a.contains( "outline" ) && a["outline"].is_array() && a["outline"].size() == 4 )
    {
        BOX4 b;

        for( int i = 0; i < 4; i++ )
            b[i] = a["outline"][i].is_number() ? a["outline"][i].get<double>() : 0;

        o.outline = b;
    }

    if( a.contains( "spacing" ) && a["spacing"].is_number() )
        o.spacing = std::max( 0.0, a["spacing"].get<double>() );

    if( a.contains( "grid" ) && a["grid"].is_number() )
        o.grid = a["grid"].get<double>();

    if( a.contains( "maxFill" ) && a["maxFill"].is_number() )
        o.maxFill = a["maxFill"].get<double>();

    if( a.contains( "seed" ) && a["seed"].is_number() )
        o.seed = (int) a["seed"].get<double>();

    o.fit = a.value( "fit", false );
    return o;
}


PLACE_RESULT Autoplace( const BOARD* aBoard, const PLACE_OPTIONS& opts )
{
    const double                             gap = opts.spacing;
    std::map<std::string, const PLACE_SPEC*> specs;
    std::vector<std::string>                 specOrder;

    for( const PLACE_SPEC& s : opts.footprints )
    {
        if( s.ref.empty() )
            continue;

        if( !specs.count( s.ref ) )
            specOrder.push_back( s.ref );

        specs[s.ref] = &s;
    }

    std::vector<std::unique_ptr<PART>>       owned;
    std::deque<PLACE_SPEC>                   madeSpecs;   // a motion sensor's turn and side
    std::vector<PART*>                       all;
    std::map<std::string, PART*>             byRef;
    std::vector<std::string>                 motion;

    for( const FOOTPRINT* fp : aBoard->Footprints() )
    {
        std::string       ref = fp->GetReference().ToStdString();
        const PLACE_SPEC* sp = specs.count( ref ) ? specs[ref] : nullptr;

        if( isMotionSensor( fp ) )
        {
            motion.push_back( ref );
            PLACE_SPEC m = sp ? *sp : PLACE_SPEC();
            m.ref = ref;

            if( !sp || ( !sp->rot && !( sp->fixedAt && sp->frot ) ) )
                m.rot = 0;

            if( m.side.empty() )
                m.side = "front";

            madeSpecs.push_back( m );
            sp = &madeSpecs.back();
        }

        owned.push_back( partOf( fp, sp ) );
        PART* p = owned.back().get();
        all.push_back( p );

        if( !ref.empty() && !byRef.count( ref ) )
            byRef[ref] = p;
    }

    std::vector<std::string> unknown;

    for( const std::string& r : specOrder )
    {
        if( !byRef.count( r ) )
            unknown.push_back( r );
    }

    bool listed = !specs.empty();

    // ---- nets: which ones pull
    std::map<std::string, int> netPads;
    std::vector<std::string>   netOrder;
    int                        total = 0;

    for( PART* p : all )
    {
        for( const PADL& d : p->pads )
        {
            if( d.net.empty() )
                continue;

            if( !netPads.count( d.net ) )
                netOrder.push_back( d.net );

            netPads[d.net]++;
            total++;
        }
    }

    double                        wide = std::max( 8.0, total * 0.12 );
    std::map<std::string, double> weight;

    for( const std::string& n : netOrder )
    {
        int         c = netPads[n];
        std::string base;

        weight[n] = c < 2 ? 0
                    : std::regex_search( n, GLOBAL_NAME ) || c > wide
                            ? 0.03
                            : ( isCriticalNet( n ) || pairBase( n, base ) ? CRITICAL_PULL : 1 ) / std::sqrt( c - 1 );
    }

    auto w = [&]( const std::string& n ) -> double
    {
        auto it = weight.find( n );
        return it == weight.end() ? 0 : it->second;
    };

    for( PART* p : all )
    {
        if( listed )
        {
            p->movable = p->spec && !p->spec->fixedFlag;
        }
        else
        {
            bool tied = std::any_of( p->pads.begin(), p->pads.end(),
                                     [&]( const PADL& d ) { return netPads.count( d.net ) && netPads[d.net] > 1; } );
            p->movable = !p->fp->IsLocked() && tied;
        }
    }

    std::vector<PART*> moving, still;

    for( PART* p : all )
        ( p->movable ? moving : still ).push_back( p );

    // ---- groups
    std::map<std::string, std::vector<PART*>> groupOf;
    std::vector<std::string>                  groupNames;

    auto join = [&]( const std::string& g, PART* p )
    {
        p->group = g;

        if( !groupOf.count( g ) )
            groupNames.push_back( g );

        groupOf[g].push_back( p );
    };

    std::vector<PART*>    loose;
    std::set<std::string> hasFixed, hasEdge;
    int                   solo = 0;

    for( PART* p : moving )
    {
        if( !( p->spec && !p->spec->group.empty() ) )
        {
            loose.push_back( p );
            continue;
        }

        const std::string& g = p->spec->group;

        if( isFixedAt( p ) )
        {
            if( hasFixed.count( g ) )
            {
                join( g + "~" + std::to_string( ++solo ), p );
                continue;
            }

            hasFixed.insert( g );
        }

        if( !p->spec->edge.empty() )
        {
            if( hasEdge.count( g ) )
            {
                join( g + "~" + std::to_string( ++solo ), p );
                continue;
            }

            hasEdge.insert( g );
        }

        join( g, p );
    }

    for( PART* p : loose )
    {
        if( p->spec && !p->spec->near_.empty() && byRef.count( p->spec->near_ ) && !byRef[p->spec->near_]->group.empty() )
            join( byRef[p->spec->near_]->group, p );
    }

    std::vector<PART*> rest, big;

    for( PART* p : loose )
    {
        if( p->group.empty() )
            rest.push_back( p );
    }

    for( PART* p : rest )
    {
        if( p->pads.size() > 3 || ( p->spec && ( !p->spec->edge.empty() || p->spec->fixedFlag || p->spec->fixedAt ) ) )
            big.push_back( p );
    }

    for( PART* p : big )
        join( "~" + p->ref, p );

    for( PART* p : rest )
    {
        if( !p->group.empty() )
            continue;

        PART*  best = nullptr;
        double bs = 0;

        for( PART* q : big )
        {
            double s = 0;

            for( const PADL& a : p->pads )
            {
                for( const PADL& b : q->pads )
                {
                    if( !a.net.empty() && a.net == b.net )
                        s += w( a.net );
                }
            }

            if( !p->sheet.empty() && p->sheet == q->sheet )
                s *= 2;

            if( s > bs )
            {
                bs = s;
                best = q;
            }
        }

        join( best ? best->group : "~" + p->ref, p );
    }

    // ---- 1. each group as a block round its anchor
    std::deque<BLOCK> blockStore;
    std::vector<BLOCK*> blocks;

    auto padAt = []( const PART* p, const PADL& d ) -> P2
    {
        P2 r = rotv( p->rot, d.x, d.y );
        return { p->x + r.x, p->y + r.y };
    };

    auto boxAt = []( const PART* p ) -> BOX
    {
        return shift( turnBox( p->box, p->rot ), p->x, p->y );
    };

    std::map<const PART*, bool> fineMemo;

    auto fine = [&]( PART* p ) -> bool
    {
        auto it = fineMemo.find( p );

        if( it != fineMemo.end() )
            return it->second;

        bool f = false;

        if( p->pads.size() >= 20 && !p->thru )
        {
            double m = INF;

            for( size_t i = 0; i < p->pads.size(); i++ )
            {
                for( size_t j = i + 1; j < p->pads.size(); j++ )
                    m = std::min( m, std::hypot( p->pads[i].x - p->pads[j].x, p->pads[i].y - p->pads[j].y ) );
            }

            f = m <= 0.65 + 1e-6;
        }

        fineMemo[p] = f;
        return f;
    };

    auto holesAt = []( const GEO& a )
    {
        std::vector<BOX> out;

        for( const BOX& h : a.p->holes )
            out.push_back( shift( turnBox( h, a.rot ), a.x, a.y ) );

        return out;
    };

    auto clash = [&]( const GEO& a, const GEO& b, double g0 ) -> bool
    {
        // apart even at the widest gap: no need to ask more
        if( !hit( a.b, b.b, g0 > 0 ? g0 + ESCAPE : g0 ) )
            return false;

        double g = g0 > 0 && a.p->back == b.p->back && ( fine( a.p ) || fine( b.p ) ) ? g0 + ESCAPE : g0;

        if( !hit( a.b, b.b, g ) )
            return false;

        if( a.p->back == b.p->back )
        {
            if( a.poly.empty() && b.poly.empty() )
                return true;

            return !apart( a.poly.empty() ? corners( a.b ) : a.poly, b.poly.empty() ? corners( b.b ) : b.poly, g );
        }

        if( !a.p->thru && !b.p->thru )
            return false;

        for( const BOX& h : holesAt( a ) )
        {
            if( hit( h, b.b, g ) )
                return true;
        }

        for( const BOX& h : holesAt( b ) )
        {
            if( hit( h, a.b, g ) )
                return true;
        }

        return false;
    };

    std::vector<std::string> turnedChips;

    for( const std::string& name : groupNames )
    {
        std::vector<PART*>& parts = groupOf[name];
        PART*               anchor = nullptr;

        for( PART* p : parts )
        {
            if( isFixedAt( p ) )
            {
                anchor = p;
                break;
            }
        }

        if( !anchor )
        {
            for( PART* p : parts )
            {
                if( p->spec && p->spec->anchor )
                {
                    anchor = p;
                    break;
                }
            }
        }

        if( !anchor )
        {
            std::vector<PART*> s = parts;
            std::stable_sort( s.begin(), s.end(),
                              []( const PART* a, const PART* b )
                              {
                                  if( a->pads.size() != b->pads.size() )
                                      return a->pads.size() > b->pads.size();

                                  double aa = ( a->box[2] - a->box[0] ) * ( a->box[3] - a->box[1] );
                                  double bb = ( b->box[2] - b->box[0] ) * ( b->box[3] - b->box[1] );
                                  return bb - aa < 0;
                              } );
            anchor = s[0];
        }

        bool square = false;

        if( !anchor->thru && anchor->pads.size() >= 16 && !( anchor->spec && anchor->spec->rot ) && !isFixedAt( anchor ) )
        {
            double bw = anchor->padBox[2] - anchor->padBox[0], bh = anchor->padBox[3] - anchor->padBox[1];
            square = bw > 0 && bh > 0 && std::abs( bw - bh ) <= 0.1 * std::max( bw, bh );
        }

        auto layout = [&]( double arot ) -> double
        {
            for( PART* p : parts )
                p->placed = false;

            anchor->x = 0;
            anchor->y = 0;
            anchor->rot = arot;
            anchor->placed = true;
            std::vector<PART*> down = { anchor };

            auto pull = [&]( const PART* p )
            {
                double s = 0;

                for( const PADL& a : p->pads )
                {
                    for( const PART* q : down )
                    {
                        for( const PADL& b : q->pads )
                        {
                            if( !a.net.empty() && a.net == b.net )
                                s += w( a.net );
                        }
                    }
                }

                return s;
            };

            auto nearDown = [&]( const PART* p ) -> bool
            {
                if( !p->spec || p->spec->near_.empty() )
                    return false;

                return std::any_of( down.begin(), down.end(),
                                    [&]( const PART* q ) { return q->ref == p->spec->near_; } );
            };

            std::vector<PART*> todo;

            for( PART* p : parts )
            {
                if( p != anchor )
                    todo.push_back( p );
            }

            while( !todo.empty() )
            {
                std::map<const PART*, double> pulls;
                std::map<const PART*, int>    nears;

                for( PART* p : todo )
                {
                    pulls[p] = pull( p );
                    nears[p] = nearDown( p ) ? 1 : 0;
                }

                std::stable_sort( todo.begin(), todo.end(),
                                  [&]( const PART* a, const PART* b )
                                  {
                                      double c = (double) ( nears[b] - nears[a] );

                                      if( c == 0 )
                                          c = pulls[b] - pulls[a];

                                      if( c == 0 )
                                          c = (double) b->pads.size() - (double) a->pads.size();

                                      return c < 0;
                                  } );

                PART* p = todo.front();
                todo.erase( todo.begin() );
                PART* nearPart = nullptr;

                if( p->spec && !p->spec->near_.empty() )
                {
                    for( PART* q : down )
                    {
                        if( q->ref == p->spec->near_ )
                        {
                            nearPart = q;
                            break;
                        }
                    }
                }

                struct TARGET
                {
                    P2          at;
                    double      wt;
                    std::string net;
                };

                std::vector<TARGET> targets;
                std::vector<PART*>  from = nearPart ? std::vector<PART*>{ nearPart } : down;

                for( PART* q : from )
                {
                    for( const PADL& b : q->pads )
                    {
                        if( !b.net.empty()
                            && std::any_of( p->pads.begin(), p->pads.end(), [&]( const PADL& a ) { return a.net == b.net; } ) )
                            targets.push_back( { padAt( q, b ), w( b.net ), b.net } );
                    }
                }

                if( nearPart && targets.empty() )
                    targets.push_back( { { nearPart->x, nearPart->y }, 1, "" } );

                P2 focus = { 0, 0 };
                {
                    double bw = -1;

                    for( const TARGET& t : targets )
                    {
                        if( t.wt > bw )
                        {
                            bw = t.wt;
                            focus = t.at;
                        }
                    }
                }

                double size = std::max( p->box[2] - p->box[0], p->box[3] - p->box[1] );
                double core = std::max( 0.15, std::min( p->padBox[2] - p->padBox[0], p->padBox[3] - p->padBox[1] ) * 0.35 );

                // each pad's own targets, in order, worked out once for every position tried
                std::vector<std::vector<const TARGET*>> padTargets( p->pads.size() );

                for( size_t k = 0; k < p->pads.size(); k++ )
                {
                    for( const TARGET& t : targets )
                    {
                        if( !p->pads[k].net.empty() && t.net == p->pads[k].net )
                            padTargets[k].push_back( &t );
                    }
                }

                auto cost = [&]( double rot, double x, double y ) -> double
                {
                    double                          c = 0;
                    std::vector<std::pair<P2, P2>> lines;

                    for( size_t k = 0; k < p->pads.size(); k++ )
                    {
                        const PADL& a = p->pads[k];

                        if( a.net.empty() )
                            continue;

                        double dmin = INF;
                        bool   have = false;
                        P2     best;
                        P2     dd = rotv( rot, a.x, a.y );
                        P2     at = { x + dd.x, y + dd.y };

                        for( const TARGET* tp : padTargets[k] )
                        {
                            const TARGET& t = *tp;

                            {
                                double d = std::hypot( t.at.x - at.x, t.at.y - at.y );

                                if( d < dmin )
                                {
                                    dmin = d;
                                    best = t.at;
                                    have = true;
                                }
                            }
                        }

                        if( dmin < INF )
                        {
                            c += dmin * std::max( w( a.net ), 0.03 );

                            if( have && !isGroundish( a.net ) && !isSupplyNet( a.net ) )
                                lines.push_back( { at, best } );
                        }
                    }

                    double pen = 0;

                    for( size_t i = 0; i < lines.size(); i++ )
                    {
                        for( size_t j = i + 1; j < lines.size(); j++ )
                        {
                            if( crosses( lines[i].first, lines[i].second, lines[j].first, lines[j].second ) )
                                pen += 1;
                        }

                        const P2& a = lines[i].first;
                        const P2& b = lines[i].second;

                        if( std::hypot( b.x - x, b.y - y ) > std::hypot( a.x - x, a.y - y ) && segDist( x, y, a, b ) < core )
                            pen += 0.6;
                    }

                    return c + pen * std::max( 1.0, size * 0.8 ) + std::hypot( x - focus.x, y - focus.y ) * ( nearPart ? 0.3 : 0.02 )
                           + std::hypot( x, y ) * 0.005;
                };

                const double        step = 0.25;
                bool                haveBest = false;
                double              bc = 0, brot = 0, bx = 0, by = 0;
                std::vector<double> rots = p->spec && p->spec->rot ? std::vector<double>{ norm( *p->spec->rot ) }
                                                                    : std::vector<double>{ 0, 90, 180, 270 };
                double              found = INF;

                std::vector<GEO> downGeo;

                for( PART* q : down )
                    downGeo.push_back( geo( q, q->rot, q->x, q->y ) );

                for( int ring = 0; ring < 400 && ring * step <= found + size + 1.5; ring++ )
                {
                    for( int i = -ring; i <= ring; i++ )
                    {
                        std::vector<std::pair<int, int>> offs;

                        if( ring == 0 )
                            offs = { { 0, 0 } };
                        else
                            offs = { { i, -ring }, { i, ring }, { -ring, i }, { ring, i } };

                        for( auto [ox, oy] : offs )
                        {
                            if( ring && std::abs( ox ) == ring && std::abs( oy ) == ring && ox != i )
                                continue;

                            double x = jsRound( focus.x / step ) * step + ox * step;
                            double y = jsRound( focus.y / step ) * step + oy * step;

                            for( double rot : rots )
                            {
                                GEO  ge = geo( p, rot, x, y );
                                bool blocked = false;

                                for( const GEO& q : downGeo )
                                {
                                    if( clash( ge, q, gap ) )
                                    {
                                        blocked = true;
                                        break;
                                    }
                                }

                                if( blocked )
                                    continue;

                                if( found == INF )
                                    found = ring * step;

                                double c = cost( rot, x, y );

                                if( !haveBest || c < bc )
                                {
                                    haveBest = true;
                                    bc = c;
                                    brot = rot;
                                    bx = x;
                                    by = y;
                                }
                            }
                        }
                    }
                }

                if( haveBest )
                {
                    p->x = bx;
                    p->y = by;
                    p->rot = brot;
                }
                else
                {
                    p->x = focus.x;
                    p->y = focus.y;
                    p->rot = 0;
                }

                p->placed = true;
                down.push_back( p );
            }

            BOX bb = { INF, INF, -INF, -INF };

            for( PART* p : parts )
            {
                BOX b = boxAt( p );
                bb = { std::min( bb[0], b[0] ), std::min( bb[1], b[1] ), std::max( bb[2], b[2] ), std::max( bb[3], b[3] ) };
            }

            return ( bb[2] - bb[0] ) * ( bb[3] - bb[1] );
        };

        if( square && parts.size() > 1 )
        {
            double flat = layout( 0 ), turned = layout( 45 );

            if( !( turned < ( 1 - SQUARE_GAIN ) * flat ) )
                layout( 0 );
            else
                turnedChips.push_back( anchor->ref );
        }
        else
        {
            layout( 0 );
        }

        BOX box = { INF, INF, -INF, -INF }, padBox = { INF, INF, -INF, -INF };

        for( PART* p : parts )
        {
            BOX b = boxAt( p );
            box = { std::min( box[0], b[0] ), std::min( box[1], b[1] ), std::max( box[2], b[2] ), std::max( box[3], b[3] ) };
            BOX q = shift( turnBox( p->padBox, p->rot ), p->x, p->y );
            padBox = { std::min( padBox[0], q[0] ), std::min( padBox[1], q[1] ), std::max( padBox[2], q[2] ),
                       std::max( padBox[3], q[3] ) };
        }

        PART* edgePart = nullptr;
        PART* fixedPart = nullptr;

        for( PART* p : parts )
        {
            if( !edgePart && p->spec && !p->spec->edge.empty() )
                edgePart = p;

            if( !fixedPart && isFixedAt( p ) )
                fixedPart = p;
        }

        BLOCK blk;
        blk.name = name;
        blk.parts = parts;
        blk.anchor = fixedPart ? fixedPart : edgePart ? edgePart : anchor;
        blk.box = box;
        blk.padBox = padBox;
        blk.fixed = !!fixedPart;
        blk.edge = edgePart ? edgePart->spec->edge : "";
        blockStore.push_back( blk );
        blocks.push_back( &blockStore.back() );
    }

    // ---- the board
    std::optional<BOX> outline;
    bool               fromBoard = false;

    if( opts.outline )
    {
        const BOX4& o = *opts.outline;
        outline = BOX{ std::min( o[0], o[2] ), std::min( o[1], o[3] ), std::max( o[0], o[2] ), std::max( o[1], o[3] ) };
    }

    if( !outline )
    {
        BOX4 b;

        if( BoardOutlineBox( aBoard, b ) )
        {
            outline = b;
            fromBoard = true;
        }
    }

    if( !outline )
    {
        double area = 0, widest = 0;

        for( BLOCK* b : blocks )
        {
            double bw = b->box[2] - b->box[0] + 2 * gap, bh = b->box[3] - b->box[1] + 2 * gap;
            area += bw * bh;
            widest = std::max( { widest, bw, bh } );
        }

        for( PART* p : still )
            area += ( p->box[2] - p->box[0] ) * ( p->box[3] - p->box[1] );

        double side = std::max( widest + 4, std::ceil( std::sqrt( area * 2.2 ) ) );
        outline = BOX{ 100, 100, 100 + side, 100 + side };
    }

    const double inset = std::max( gap, 0.3 );

    struct STATE
    {
        PART*  p;
        double x, y, rot;
        bool   placed;
    };

    std::vector<STATE> partState;

    for( PART* p : all )
        partState.push_back( { p, p->x, p->y, p->rot, p->placed } );

    std::vector<BLOCK> blocks0;

    for( BLOCK* b : blocks )
        blocks0.push_back( *b );

    auto pairOf = []( const std::string& net, std::string& base ) { return pairBase( net, base ); };

    auto arrange = [&]( const BOX& O, double coarse ) -> ARRANGED
    {
        for( STATE& st : partState )
        {
            st.p->x = st.x;
            st.p->y = st.y;
            st.p->rot = st.rot;
            st.p->placed = st.placed;
        }

        std::deque<BLOCK>   store;
        std::vector<BLOCK*> blocks;

        for( const BLOCK& b : blocks0 )
        {
            BLOCK c = b;
            c.x = c.y = c.rot = 0;
            c.placed = false;
            store.push_back( c );
            blocks.push_back( &store.back() );
        }

        int squeezed = 0;

        // ---- 2. the blocks on the board
        std::vector<GEO> stillBoxes;

        for( PART* p : still )
            stillBoxes.push_back( geo( p, p->cur[2], p->cur[0], p->cur[1] ) );

        std::map<std::string, NEAR_SET> placedPads;
        size_t                          padsVersion = 0;   // a block pad's cached set is good while this holds
        std::vector<std::string>               placedOrder;

        auto addPad = [&]( const std::string& net, const P2& at )
        {
            auto it = placedPads.find( net );

            if( it == placedPads.end() )
            {
                placedOrder.push_back( net );
                placedPads[net].pts = { at };
                padsVersion++;
            }
            else
            {
                it->second.pts.push_back( at );
            }
        };

        struct BPAD
        {
            double      x, y;
            std::string net;
            NEAR_SET*   set = nullptr;   // placedPads[net] when `version` == padsVersion
            size_t      version = (size_t) -1;
            double      wt = 0;
        };

        auto blockPads = [&]( const BLOCK* b )
        {
            std::vector<BPAD> out;

            for( const PART* p : b->parts )
            {
                for( const PADL& d : p->pads )
                {
                    if( !d.net.empty() && w( d.net ) > 0 )
                    {
                        P2 a = padAt( p, d );
                        out.push_back( { a.x, a.y, d.net, nullptr, (size_t) -1, w( d.net ) } );
                    }
                }
            }

            return out;
        };

        auto partBoxes = [&]( const BLOCK* b, double rot, double x, double y )
        {
            std::vector<GEO> out;

            for( PART* p : b->parts )
            {
                P2 pp = rotv( rot, p->x, p->y );
                out.push_back( geo( p, p->rot + rot, x + pp.x, y + pp.y ) );
            }

            return out;
        };

        auto rebuildPads = [&]()
        {
            placedPads.clear();
            placedOrder.clear();
            padsVersion++;

            for( PART* p : still )
            {
                for( const PADL& d : p->pads )
                {
                    if( !d.net.empty() )
                    {
                        P2 r = rotv( p->cur[2], d.x, d.y );
                        addPad( d.net, { p->cur[0] + r.x, p->cur[1] + r.y } );
                    }
                }
            }

            for( BLOCK* b : blocks )
            {
                if( !b->placed )
                    continue;

                for( const BPAD& d : blockPads( b ) )
                {
                    P2 r = rotv( b->rot, d.x, d.y );
                    addPad( d.net, { b->x + r.x, b->y + r.y } );
                }
            }
        };

        rebuildPads();

        auto inside = []( const BOX& q, const BOX& o, double m )
        {
            return q[0] >= o[0] + m - 1e-6 && q[1] >= o[1] + m - 1e-6 && q[2] <= o[2] - m + 1e-6 && q[3] <= o[3] - m + 1e-6;
        };

        auto edgeOk = [&]( const BLOCK* b, const BOX& bb )
        {
            return bb[0] >= O[0] - 1e-6 - ( b->edge == "left" ? 1e3 : 0 ) && bb[1] >= O[1] - 1e-6 - ( b->edge == "top" ? 1e3 : 0 )
                   && bb[2] <= O[2] + 1e-6 + ( b->edge == "right" ? 1e3 : 0 )
                   && bb[3] <= O[3] + 1e-6 + ( b->edge == "bottom" ? 1e3 : 0 );
        };

        auto pairsIn = [&]( const BLOCK* b )
        {
            std::set<std::string> out;

            for( const PART* p : b->parts )
            {
                for( const PADL& d : p->pads )
                {
                    std::string base;

                    if( !d.net.empty() && pairOf( d.net, base ) )
                        out.insert( base );
                }
            }

            return out;
        };

        struct LANEL
        {
            std::string base;
            P2          a, b;
        };

        std::vector<LANEL> lanes;

        auto rebuildLanes = [&]()
        {
            lanes.clear();
            std::map<std::string, std::map<std::string, std::vector<P2>>> at;
            std::vector<std::string>                                       atOrder;
            std::map<std::string, std::vector<std::string>>                partOrder;

            for( BLOCK* o : blocks )
            {
                if( !o->placed )
                    continue;

                for( PART* p : o->parts )
                {
                    for( const PADL& d : p->pads )
                    {
                        std::string k;

                        if( d.net.empty() || !pairOf( d.net, k ) )
                            continue;

                        P2 pp = rotv( o->rot, p->x, p->y ), dd = rotv( o->rot + p->rot, d.x, d.y );

                        if( !at.count( k ) )
                            atOrder.push_back( k );

                        auto& m = at[k];

                        if( !m.count( p->ref ) )
                            partOrder[k].push_back( p->ref );

                        m[p->ref].push_back( { o->x + pp.x + dd.x, o->y + pp.y + dd.y } );
                    }
                }
            }

            for( const std::string& base : atOrder )
            {
                std::vector<P2> pts;

                for( const std::string& ref : partOrder[base] )
                {
                    const std::vector<P2>& l = at[base][ref];
                    double                 sx = 0, sy = 0;

                    for( const P2& q : l )
                        sx += q.x;

                    for( const P2& q : l )
                        sy += q.y;

                    pts.push_back( { sx / l.size(), sy / l.size() } );
                }

                if( pts.size() < 2 )
                    continue;

                std::vector<bool> inT( pts.size(), false );
                inT[0] = true;

                for( size_t n = 1; n < pts.size(); n++ )
                {
                    long   bi = -1, bj = -1;
                    double bd = INF;

                    for( size_t i = 0; i < pts.size(); i++ )
                    {
                        if( !inT[i] )
                            continue;

                        for( size_t j = 0; j < pts.size(); j++ )
                        {
                            if( inT[j] )
                                continue;

                            double d = std::hypot( pts[i].x - pts[j].x, pts[i].y - pts[j].y );

                            if( d < bd )
                            {
                                bd = d;
                                bi = (long) i;
                                bj = (long) j;
                            }
                        }
                    }

                    if( bj < 0 )
                        break;

                    inT[bj] = true;
                    lanes.push_back( { base, pts[bi], pts[bj] } );
                }
            }
        };

        std::map<const BLOCK*, std::set<std::string>> pairsMemo;   // a block's pairs never change while it is arranged

        auto inLane = [&]( const BLOCK* b, const BOX& q )
        {
            if( lanes.empty() )
                return false;

            auto mi = pairsMemo.find( b );

            if( mi == pairsMemo.end() )
                mi = pairsMemo.emplace( b, pairsIn( b ) ).first;

            const std::set<std::string>& mine = mi->second;

            for( const LANEL& ln : lanes )
            {
                if( mine.count( ln.base ) )
                    continue;

                // the samples lie on the lane: one that misses the box by more than rounding misses every sample
                if( std::max( ln.a.x, ln.b.x ) < q[0] - LANE - 1e-6 || std::min( ln.a.x, ln.b.x ) > q[2] + LANE + 1e-6
                    || std::max( ln.a.y, ln.b.y ) < q[1] - LANE - 1e-6 || std::min( ln.a.y, ln.b.y ) > q[3] + LANE + 1e-6 )
                {
                    continue;
                }

                double L = std::hypot( ln.b.x - ln.a.x, ln.b.y - ln.a.y );
                int    n = (int) std::max( 1.0, std::ceil( L / 0.25 ) );

                for( int i = 0; i <= n; i++ )
                {
                    double x = ln.a.x + ( ln.b.x - ln.a.x ) * i / n, y = ln.a.y + ( ln.b.y - ln.a.y ) * i / n;

                    if( x > q[0] - LANE && x < q[2] + LANE && y > q[1] - LANE && y < q[3] + LANE )
                        return true;
                }
            }

            return false;
        };

        auto freeAt = [&]( const BLOCK* b, double rot, double x, double y, const BOX& bb ) -> bool
        {
            std::optional<std::vector<GEO>> mine;

            if( !lanes.empty() )
            {
                mine = partBoxes( b, rot, x, y );

                for( const GEO& a : *mine )
                {
                    if( inLane( b, a.b ) )
                        return false;
                }
            }

            for( BLOCK* o : blocks )
            {
                if( o == b || !o->placed )
                    continue;

                BOX ob = shift( turnBox( o->box, o->rot ), o->x, o->y );

                if( !hit( bb, ob, gap + ESCAPE ) )
                    continue;

                if( !mine )
                    mine = partBoxes( b, rot, x, y );

                std::vector<GEO> theirs = partBoxes( o, o->rot, o->x, o->y );

                for( const GEO& a : *mine )
                {
                    for( const GEO& t : theirs )
                    {
                        if( clash( a, t, gap ) )
                            return false;
                    }
                }
            }

            for( const GEO& t : stillBoxes )
            {
                if( !hit( bb, t.b, gap + ESCAPE ) )
                    continue;

                if( !mine )
                    mine = partBoxes( b, rot, x, y );

                for( const GEO& a : *mine )
                {
                    if( clash( a, t, gap ) )
                        return false;
                }
            }

            return true;
        };

        auto legal = [&]( const BLOCK* b, double rot, double x, double y ) -> bool
        {
            BOX bb = shift( turnBox( b->box, rot ), x, y ), pb = shift( turnBox( b->padBox, rot ), x, y );

            if( pb[0] < O[0] + inset - 1e-6 || pb[1] < O[1] + inset - 1e-6 || pb[2] > O[2] - inset + 1e-6
                || pb[3] > O[3] - inset + 1e-6 )
            {
                if( b->edge.empty() || !edgeOk( b, bb ) )
                    return false;
            }

            if( !inside( bb, O, 0 ) )
            {
                for( const GEO& q : partBoxes( b, rot, x, y ) )
                {
                    if( !b->edge.empty() && q.p == b->anchor )
                    {
                        if( !edgeOk( b, q.b ) )
                            return false;

                        continue;
                    }

                    if( !inside( q.b, O, inset ) )
                        return false;
                }
            }

            return freeAt( b, rot, x, y, bb );
        };

        const double cx = ( O[0] + O[2] ) / 2, cy = ( O[1] + O[3] ) / 2;

        auto isLong = [&]( const BLOCK* b )
        {
            return std::max( b->box[2] - b->box[0], b->box[3] - b->box[1] ) >= 0.6 * std::max( O[2] - O[0], O[3] - O[1] );
        };

        const BLOCK* hug = nullptr;

        auto costAt = [&]( const std::vector<BPAD>& pads, double rot, double x, double y ) -> double
        {
            double c = 0;
            int    tied = 0;

            if( hug )
            {
                BOX  bb = shift( turnBox( hug->padBox, rot ), x, y );
                bool wideBox = bb[2] - bb[0] >= bb[3] - bb[1];
                c += 2 * ( wideBox ? std::min( bb[1] - O[1], O[3] - bb[3] ) : std::min( bb[0] - O[0], O[2] - bb[2] ) );
            }

            for( const BPAD& d0 : pads )
            {
                BPAD& d = const_cast<BPAD&>( d0 );   // only its cached set changes

                if( d.version != padsVersion )
                {
                    auto it = placedPads.find( d.net );
                    d.set = it == placedPads.end() ? nullptr : &it->second;
                    d.version = padsVersion;
                }

                if( !d.set )
                    continue;

                P2     dd = rotv( rot, d.x, d.y );
                double dmin = d.set->nearestL1( x, y, dd.x, dd.y );

                c += dmin * d.wt;
                tied++;
            }

            return c + ( std::abs( x - cx ) + std::abs( y - cy ) ) * ( tied ? 0.01 : 0.2 );
        };

        const double g = coarse
                         * ( opts.grid > 0 ? opts.grid
                                           : std::max( 0.5, std::min( 1.27, jsRound( std::max( O[2] - O[0], O[3] - O[1] ) / 80 * 4 ) / 4 ) ) );

        std::function<bool( BLOCK*, double )> put = [&]( BLOCK* b, double grid ) -> bool
        {
            hug = isLong( b ) && b->edge.empty() ? b : nullptr;
            std::vector<BPAD> pads = blockPads( b );
            PART*             ap = b->anchor;
            const PLACE_SPEC* spec = ap->spec;

            if( b->fixed && spec && spec->fixedAt )
            {
                double rot = norm( ( spec->frot ? *spec->frot : spec->rot ? *spec->rot : ap->cur[2] ) - ap->rot );
                P2     pp = rotv( rot, ap->x, ap->y );
                b->rot = rot;
                b->x = spec->fx - pp.x;
                b->y = spec->fy - pp.y;
                b->placed = true;
                return true;
            }

            std::vector<double> rots = { 0, 90, 180, 270 };
            PART*               held = nullptr;

            if( spec && spec->rot )
            {
                held = ap;
            }
            else
            {
                for( PART* q : b->parts )
                {
                    if( q->spec && q->spec->rot && b->edge.empty() )
                    {
                        held = q;
                        break;
                    }
                }
            }

            if( held )
            {
                rots = { norm( *held->spec->rot - held->rot ) };
            }
            else if( !b->edge.empty() )
            {
                P2 pc = { 0, 0 };

                for( const PADL& d : ap->pads )
                {
                    pc.x += d.x / ap->pads.size();
                    pc.y += d.y / ap->pads.size();
                }

                P2 bc = { ( ap->box[0] + ap->box[2] ) / 2, ( ap->box[1] + ap->box[3] ) / 2 };
                P2 inward = b->edge == "left" ? P2{ 1, 0 } : b->edge == "right" ? P2{ -1, 0 } : b->edge == "top" ? P2{ 0, 1 } : P2{ 0, -1 };
                double              bestDot = -INF;
                std::vector<double> pick = rots;

                for( double r : { 0.0, 90.0, 180.0, 270.0 } )
                {
                    P2     v = rotv( r + ap->rot, pc.x - bc.x, pc.y - bc.y );
                    double dot = v.x * inward.x + v.y * inward.y;

                    if( dot > bestDot + 1e-6 )
                    {
                        bestDot = dot;
                        pick = { r };
                    }
                    else if( std::abs( dot - bestDot ) <= 1e-6 )
                    {
                        pick.push_back( r );
                    }
                }

                if( std::hypot( pc.x - bc.x, pc.y - bc.y ) > 0.2 )
                {
                    rots = pick;
                }
                else
                {
                    std::vector<double> lying;

                    for( double r : rots )
                    {
                        BOX  t = turnBox( ap->box, ap->rot + r );
                        bool along = b->edge == "top" || b->edge == "bottom" ? t[2] - t[0] >= t[3] - t[1] - 1e-6
                                                                             : t[3] - t[1] >= t[2] - t[0] - 1e-6;

                        if( along )
                            lying.push_back( r );
                    }

                    if( !lying.empty() )
                        rots = lying;
                }
            }

            bool   haveBest = false;
            double bc = 0, brot = 0, bx = 0, by = 0;

            for( double rot : rots )
            {
                BOX tb = turnBox( !b->edge.empty() ? b->box : b->padBox, rot );

                if( !b->edge.empty() )
                {
                    P2     a = rotv( rot, ap->x, ap->y );
                    BOX    abx = turnBox( ap->edgeBox ? *ap->edgeBox : ap->box, ap->rot + rot );
                    bool   horiz = b->edge == "top" || b->edge == "bottom";
                    double fx = b->edge == "left" ? O[0] - ( a.x + abx[0] ) : O[2] - ( a.x + abx[2] );
                    double fy = b->edge == "top" ? O[1] - ( a.y + abx[1] ) : O[3] - ( a.y + abx[3] );
                    double lo = horiz ? O[0] + inset - tb[0] : O[1] + inset - tb[1];
                    double hi = horiz ? O[2] - inset - tb[2] : O[3] - inset - tb[3];

                    for( double v = std::ceil( lo / grid ) * grid; v <= hi + 1e-6; v += grid / 2 )
                    {
                        double x = horiz ? v : fx, y = horiz ? fy : v;

                        if( !legal( b, rot, x, y ) )
                            continue;

                        double c = costAt( pads, rot, x, y );

                        if( !haveBest || c < bc )
                        {
                            haveBest = true;
                            bc = c;
                            brot = rot;
                            bx = x;
                            by = y;
                        }
                    }

                    continue;
                }

                for( double y = std::ceil( ( O[1] + inset - tb[1] ) / grid ) * grid; y <= O[3] - inset - tb[3] + 1e-6; y += grid )
                {
                    for( double x = std::ceil( ( O[0] + inset - tb[0] ) / grid ) * grid; x <= O[2] - inset - tb[2] + 1e-6;
                         x += grid )
                    {
                        double c = costAt( pads, rot, x, y );

                        if( haveBest && c >= bc )
                            continue;

                        if( !legal( b, rot, x, y ) )
                            continue;

                        haveBest = true;
                        bc = c;
                        brot = rot;
                        bx = x;
                        by = y;
                    }
                }
            }

            if( haveBest )
            {
                b->rot = brot;
                b->x = bx;
                b->y = by;
                b->placed = true;
                return true;
            }

            return false;
        };

        auto squeeze = [&]( BLOCK* b )
        {
            squeezed++;
            bool              haveBest = false;
            double            bc = 0, bx = 0, by = 0;
            BOX               tb = turnBox( b->padBox, 0 );
            std::vector<BPAD> pads = blockPads( b );
            bool              side = b->anchor->back;
            std::vector<BOX>  others;

            for( const GEO& t : stillBoxes )
            {
                if( t.p->back == side )
                    others.push_back( t.b );
            }

            for( BLOCK* o : blocks )
            {
                if( o == b || !o->placed )
                    continue;

                for( const GEO& t : partBoxes( o, o->rot, o->x, o->y ) )
                {
                    if( t.p->back == side )
                        others.push_back( t.b );
                }
            }

            for( double y = O[1] + inset - tb[1]; y <= O[3] - inset - tb[3] + 1e-6; y += g )
            {
                for( double x = O[0] + inset - tb[0]; x <= O[2] - inset - tb[2] + 1e-6; x += g )
                {
                    BOX    bb = shift( tb, x, y );
                    double ov = 0;

                    for( const BOX& o : others )
                    {
                        double wv = std::min( bb[2], o[2] ) - std::max( bb[0], o[0] );
                        double hv = std::min( bb[3], o[3] ) - std::max( bb[1], o[1] );

                        if( wv > 0 && hv > 0 )
                            ov += wv * hv;
                    }

                    double c = ov * 50 + costAt( pads, 0, x, y );

                    if( !haveBest || c < bc )
                    {
                        haveBest = true;
                        bc = c;
                        bx = x;
                        by = y;
                    }
                }
            }

            b->rot = 0;

            if( haveBest )
            {
                b->x = bx;
                b->y = by;
            }
            else
            {
                b->x = cx - ( tb[0] + tb[2] ) / 2;
                b->y = cy - ( tb[1] + tb[3] ) / 2;
            }

            b->placed = true;
        };

        auto settle = [&]( BLOCK* b )
        {
            if( put( b, g ) )
                return;

            if( b->parts.size() == 1 )
            {
                if( !put( b, g / 4 ) )
                    squeeze( b );

                return;
            }

            auto it = std::find( blocks.begin(), blocks.end(), b );

            if( it != blocks.end() )
                blocks.erase( it );

            std::vector<PART*> parts = { b->anchor };

            for( PART* p : b->parts )
            {
                if( p != b->anchor )
                    parts.push_back( p );
            }

            for( PART* p : parts )
            {
                p->x = 0;
                p->y = 0;
                p->rot = 0;
                BLOCK nb;
                nb.name = b->name;
                nb.parts = { p };
                nb.anchor = p;
                nb.box = p->box;
                nb.padBox = p->padBox;
                nb.edge = p->spec && !p->spec->edge.empty() ? p->spec->edge : "";
                store.push_back( nb );
                BLOCK* nbp = &store.back();
                blocks.push_back( nbp );

                if( !put( nbp, g ) && !put( nbp, g / 4 ) )
                    squeeze( nbp );

                rebuildPads();
            }
        };

        auto sizeOf = []( const BLOCK* b )
        {
            size_t s = 0;

            for( const PART* p : b->parts )
                s += p->pads.size();

            return (double) s;
        };

        std::vector<BLOCK*> order = blocks;
        std::map<const BLOCK*, int> hasPairs;

        for( BLOCK* b : order )
            hasPairs[b] = pairsIn( b ).empty() ? 0 : 1;

        std::stable_sort( order.begin(), order.end(),
                          [&]( const BLOCK* a, const BLOCK* b )
                          {
                              double c = (double) b->fixed - (double) a->fixed;

                              if( c == 0 )
                                  c = (double) !b->edge.empty() - (double) !a->edge.empty();

                              if( c == 0 )
                                  c = hasPairs[b] - hasPairs[a];

                              if( c == 0 )
                                  c = (double) isLong( b ) - (double) isLong( a );

                              if( c == 0 )
                                  c = sizeOf( b ) - sizeOf( a );

                              if( c == 0 )
                                  c = a->name < b->name ? -1 : 1;

                              return c < 0;
                          } );

        // a seed (Layout Candidates) jitters the order of the free blocks: each may trade places with the next two or
        // three, so every seed is a different but still largest-first placement.  Seed 0 keeps the order above.
        if( opts.seed != 0 )
        {
            uint32_t st = (uint32_t) opts.seed * 2654435761u + 0x6D2B79F5u;
            auto     rnd = [&st]()
            {
                // mulberry32: the same numbers on every platform
                uint32_t t = ( st += 0x6D2B79F5u );
                t = ( t ^ ( t >> 15 ) ) * ( t | 1u );
                t ^= t + ( t ^ ( t >> 7 ) ) * ( t | 61u );
                return (double) ( t ^ ( t >> 14 ) ) / 4294967296.0;
            };

            std::vector<size_t> slots;

            for( size_t i = 0; i < order.size(); i++ )
            {
                if( !order[i]->fixed && order[i]->edge.empty() )
                    slots.push_back( i );
            }

            std::vector<std::pair<double, BLOCK*>> keyed;

            for( size_t k = 0; k < slots.size(); k++ )
                keyed.emplace_back( (double) k + rnd() * 3.0, order[slots[k]] );

            std::stable_sort( keyed.begin(), keyed.end(),
                              []( const std::pair<double, BLOCK*>& a, const std::pair<double, BLOCK*>& b ) { return a.first < b.first; } );

            for( size_t k = 0; k < slots.size(); k++ )
                order[slots[k]] = keyed[k].second;
        }

        lanes.clear();

        for( BLOCK* b : order )
        {
            settle( b );
            rebuildPads();
            rebuildLanes();
        }

        for( int round = 0; round < 2; round++ )
        {
            std::vector<BLOCK*> snapshot = blocks;

            for( BLOCK* b : snapshot )
            {
                if( b->fixed )
                    continue;

                double kx = b->x, ky = b->y, krot = b->rot;
                bool   wasLegal = legal( b, krot, kx, ky );
                b->placed = false;
                rebuildPads();
                hug = isLong( b ) && b->edge.empty() ? b : nullptr;
                double before = costAt( blockPads( b ), krot, kx, ky );

                if( !put( b, g ) || ( wasLegal && costAt( blockPads( b ), b->rot, b->x, b->y ) > before - 1e-9 ) )
                {
                    b->x = kx;
                    b->y = ky;
                    b->rot = krot;
                }

                b->placed = true;
                rebuildPads();
                rebuildLanes();
            }
        }

        // ---- out
        ARRANGED                          res;
        std::map<const PART*, BOX>        finalBox;
        std::vector<const PART*>          finalOrder;
        std::vector<GEO>                  finalGeo;
        std::vector<std::pair<std::string, P2>> finalPads;

        for( BLOCK* b : blocks )
        {
            for( PART* p : b->parts )
            {
                P2     pp = rotv( b->rot, p->x, p->y );
                bool   exact = b->fixed && p == b->anchor && isFixedAt( p );
                double x = exact ? p->spec->fx : r3( jsRound( ( b->x + pp.x ) / 0.05 ) * 0.05 );
                double y = exact ? p->spec->fy : r3( jsRound( ( b->y + pp.y ) / 0.05 ) * 0.05 );
                double rot = norm( p->rot + b->rot );
                std::string grp;

                if( b->name.rfind( "~", 0 ) != 0 )
                {
                    static const std::regex tail( "~\\d+$" );
                    grp = std::regex_replace( b->name, tail, "" );
                }

                res.placements.push_back( { p->ref, p->id, p->back ? "back" : "front", grp, x, y, rot } );
                finalBox[p] = shift( turnBox( p->box, rot ), x, y );
                finalOrder.push_back( p );
                finalGeo.push_back( geo( p, rot, x, y ) );

                for( const PADL& d : p->pads )
                {
                    if( !d.net.empty() )
                    {
                        P2 dd = rotv( rot, d.x, d.y );
                        finalPads.push_back( { d.net, { x + dd.x, y + dd.y } } );
                    }
                }
            }
        }

        for( const GEO& t : stillBoxes )
        {
            if( !finalBox.count( t.p ) )
                finalOrder.push_back( t.p );

            finalBox[t.p] = t.b;
            finalGeo.push_back( t );

            for( const PADL& d : t.p->pads )
            {
                if( !d.net.empty() )
                {
                    P2 dd = rotv( t.p->cur[2], d.x, d.y );
                    finalPads.push_back( { d.net, { t.p->cur[0] + dd.x, t.p->cur[1] + dd.y } } );
                }
            }
        }

        std::set<const PART*> onEdge;

        for( BLOCK* b : blocks )
        {
            if( !b->edge.empty() )
                onEdge.insert( b->anchor );
        }

        {
            std::map<std::string, std::vector<P2>> by;
            std::vector<std::string>               byOrder;

            for( const auto& [net, at] : finalPads )
            {
                if( !by.count( net ) )
                    byOrder.push_back( net );

                by[net].push_back( at );
            }

            double sum = 0;

            for( const std::string& n : byOrder )
                sum += mst( by[n] );

            res.score.ratsnest = r3( sum );
        }

        for( size_t i = 0; i < finalGeo.size(); i++ )
        {
            const GEO& a = finalGeo[i];
            BOX        pq = shift( turnBox( a.p->padBox, a.rot ), a.x, a.y );

            if( !onEdge.count( a.p ) && !a.p->pads.empty()
                && ( pq[0] < O[0] - 1e-6 || pq[1] < O[1] - 1e-6 || pq[2] > O[2] + 1e-6 || pq[3] > O[3] + 1e-6 ) )
            {
                res.score.outside++;
                res.score.outsideRefs.push_back( a.p->ref );
            }

            for( size_t j = i + 1; j < finalGeo.size(); j++ )
            {
                if( clash( a, finalGeo[j], 0 ) )
                {
                    res.score.courtyardClashes++;
                    res.score.overlaps++;
                    res.score.clashes.push_back( { a.p->ref, finalGeo[j].p->ref } );
                }
                else if( gap > 0 && clash( a, finalGeo[j], gap * 0.999 ) )
                {
                    res.score.overlaps++;
                }
            }
        }

        res.score.area = r3( ( O[2] - O[0] ) * ( O[3] - O[1] ) );

        for( BLOCK* b0 : blocks )
        {
            bool tilde = b0->name.rfind( "~", 0 ) == 0;

            if( !tilde )
            {
                BLOCK* first = nullptr;

                for( BLOCK* o : blocks )
                {
                    if( o->name == b0->name )
                    {
                        first = o;
                        break;
                    }
                }

                if( first != b0 )
                    continue;
            }

            std::vector<PART*> parts;

            if( tilde )
            {
                parts = b0->parts;
            }
            else
            {
                for( BLOCK* o : blocks )
                {
                    if( o->name == b0->name )
                        parts.insert( parts.end(), o->parts.begin(), o->parts.end() );
                }
            }

            BOX box = { INF, INF, -INF, -INF };
            PLACE_GROUP pg;

            for( PART* p : parts )
            {
                const BOX& q = finalBox[p];
                box = { std::min( box[0], q[0] ), std::min( box[1], q[1] ), std::max( box[2], q[2] ), std::max( box[3], q[3] ) };
                pg.refs.push_back( p->ref );
            }

            pg.name = tilde ? b0->anchor->ref : b0->name;
            pg.anchor = b0->anchor->ref;
            pg.box = { r3( box[0] ), r3( box[1] ), r3( box[2] ), r3( box[3] ) };
            res.groups.push_back( pg );
        }

        double fill = 0;

        for( const PART* p : finalOrder )
        {
            if( !p->movable )
                continue;

            const BOX& q = finalBox[p];
            fill += std::max( 0.0, std::min( q[2], O[2] ) - std::max( q[0], O[0] ) )
                    * std::max( 0.0, std::min( q[3], O[3] ) - std::max( q[1], O[1] ) );
        }

        res.fill = fill / ( ( O[2] - O[0] ) * ( O[3] - O[1] ) );
        res.squeezed = squeezed;
        res.O = O;
        return res;
    };

    std::set<std::string> stillRefs;

    for( PART* p : still )
        stillRefs.insert( p->ref );

    const BOX O0 = *outline;
    ARRANGED  res = arrange( O0, 1 );
    double    maxFill = opts.maxFill > 0 ? opts.maxFill : 0.45;

    auto good = [&]( const ARRANGED& r, bool fit )
    {
        return !r.squeezed
               && std::all_of( r.score.outsideRefs.begin(), r.score.outsideRefs.end(),
                               [&]( const std::string& ref ) { return stillRefs.count( ref ) > 0; } )
               && r.score.courtyardClashes == 0 && ( !fit || r.fill <= maxFill );
    };

    if( opts.fit && good( res, false ) )
    {
        double W0 = O0[2] - O0[0], H0 = O0[3] - O0[1];

        auto sized = [&]( double s ) -> BOX
        {
            return { O0[0], O0[1], O0[0] + std::ceil( W0 * s ), O0[1] + std::ceil( H0 * s ) };
        };

        double   lo = 0.3, hi = 1;
        ARRANGED best = res;

        for( int i = 0; i < 7; i++ )
        {
            double   mid = ( lo + hi ) / 2;
            ARRANGED r = arrange( sized( mid ), 2 );

            if( good( r, true ) )
            {
                best = r;
                hi = mid;
            }
            else
            {
                lo = mid;
            }
        }

        bool pinned = false;

        for( const PLACE_SPEC& s : opts.footprints )
            pinned |= s.fixedAt;

        BOX O2 = best.O;

        for( int side : { 2, 3 } )
        {
            double a = side == 2 ? O2[0] + 5 : O2[1] + 5, b = O2[side];

            while( b - a > 1 )
            {
                double   m = jsRound( ( a + b ) / 2 );
                BOX      t = O2;
                t[side] = m;
                ARRANGED r = arrange( t, 2 );

                if( good( r, true ) )
                {
                    best = r;
                    b = m;
                    O2 = t;
                }
                else
                {
                    a = m;
                }
            }
        }

        if( pinned )
        {
            for( int side : { 0, 1 } )
            {
                double a = O2[side], b = O2[side + 2] - 5;

                while( b - a > 1 )
                {
                    double   m = jsRound( ( a + b ) / 2 );
                    BOX      t = O2;
                    t[side] = m;
                    ARRANGED r = arrange( t, 2 );

                    if( good( r, true ) )
                    {
                        best = r;
                        a = m;
                        O2 = t;
                    }
                    else
                    {
                        b = m;
                    }
                }
            }
        }

        res = arrange( O2, 1 );

        for( int i = 0; i < 6 && !good( res, false ); i++ )
        {
            O2 = { O2[0], O2[1], O2[2] + 1, O2[3] + 1 };
            res = arrange( O2, 1 );
        }

        if( !good( res, false ) )
            res = best;
    }

    PLACE_RESULT out;
    out.placements = res.placements;
    out.score = res.score;
    out.groups = res.groups;
    out.fill = r3( res.fill );
    out.outline = { r3( res.O[0] ), r3( res.O[1] ), r3( res.O[2] ), r3( res.O[3] ) };
    out.outlineFromBoard = fromBoard;
    out.unknown = unknown;
    out.turned = turnedChips;

    if( !motion.empty() )
    {
        static const char* xs[] = { "right", "up", "left", "down" };
        static const char* ys[] = { "up", "left", "down", "right" };
        nlohmann::json     list = nlohmann::json::array();

        for( const std::string& ref : motion )
        {
            const PLACEMENT* pl = nullptr;

            for( const PLACEMENT& q : out.placements )
            {
                if( q.ref == ref )
                {
                    pl = &q;
                    break;
                }
            }

            nlohmann::json e = { { "ref", ref } };
            e["rot"] = pl ? nlohmann::json( pl->rot ) : nlohmann::json( nullptr );

            if( pl && std::fmod( norm( pl->rot ), 90 ) == 0 )
            {
                int k = (int) ( norm( pl->rot ) / 90 );
                e["axes"] = std::string( "sensor X points " ) + xs[k] + " and Y " + ys[k]
                            + " on the board seen from the top (pin 1 top left at 0°, as in most datasheets' top view)"
                            + ( pl->side == "back" ? "; on the back, so X is mirrored and Z points down" : "" );
            }
            else
            {
                e["axes"] = "not square to the board";
            }

            list.push_back( e );
        }

        out.motionSensors = list;
    }

    return out;
}


double PlacementCost( const PLACE_SCORE& s )
{
    return std::stod( ToFixed( s.ratsnest + 50 * ( s.overlaps + s.courtyardClashes + s.outside ) + 0.02 * s.area, 2 ) );
}


namespace
{
bool g_placeCancelled = false;   ///< the host cancelled the last PlaceCandidates run
}

std::vector<PLACE_CANDIDATE> PlaceCandidates( const BOARD* aBoard, const PLACE_OPTIONS& base, int n )
{
    double sp = base.spacing, fill = base.maxFill > 0 ? base.maxFill : 0.45;
    auto   fx = []( double v, int d ) { return std::stod( ToFixed( v, d ) ); };

    struct CHOICE
    {
        std::string           text;
        std::optional<double> spacing, maxFill, grid;
    };

    std::vector<CHOICE> choices = {
        { "as given", {}, {}, {} },
        { "spacing " + jsNum( fx( sp * 1.6, 2 ) ) + " mm", fx( sp * 1.6, 2 ), {}, {} },
        { "spacing " + jsNum( fx( sp * 0.6, 2 ) ) + " mm", fx( sp * 0.6, 2 ), {}, {} },
        { "fill " + jsNum( std::floor( fill * 0.75 * 100 + 0.5 ) ) + " %", {}, fx( fill * 0.75, 2 ), {} },
        { "fill " + jsNum( std::floor( std::min( 0.6, fill * 1.2 ) * 100 + 0.5 ) ) + " %", {}, fx( std::min( 0.6, fill * 1.2 ), 2 ), {} },
        { "spacing " + jsNum( fx( sp * 2.4, 2 ) ) + " mm", fx( sp * 2.4, 2 ), {}, {} },
        { "spacing " + jsNum( fx( sp * 1.6, 2 ) ) + " mm, fill " + jsNum( std::floor( fill * 0.75 * 100 + 0.5 ) ) + " %",
          fx( sp * 1.6, 2 ), fx( fill * 0.75, 2 ), {} },
        { "grid 0.5 mm", {}, {}, 0.5 }
    };

    std::vector<PLACE_CANDIDATE> out;
    int                          count = std::max( 2, std::min( 8, n ) );
    // the candidates as a job (analysis_job.h): the host hears each one start and may stop after any of them
    JOB_TALK                     talk( "autoplace" );

    for( int i = 0; i < count; i++ )
    {
        if( i && talk.Stop( 0 ) )
        {
            talk.Log( "stopped after " + std::to_string( i ) + " of " + std::to_string( count ) + " candidates" );
            break;
        }

        talk.Progress( { { "stage", "candidate" }, { "done", i }, { "total", count }, { "choice", choices[i].text }, { "progress", (double) i / count } }, 0 );
        PLACE_OPTIONS o = base;

        if( choices[i].spacing )
            o.spacing = *choices[i].spacing;

        if( choices[i].maxFill )
            o.maxFill = *choices[i].maxFill;

        if( choices[i].grid )
            o.grid = *choices[i].grid;

        PLACE_CANDIDATE c;
        c.choice = choices[i].text;
        c.result = Autoplace( aBoard, o );
        c.cost = PlacementCost( c.result.score );
        talk.Log( "candidate " + std::to_string( i + 1 ) + " (" + c.choice + "): cost " + jsNum( jsRound( c.cost ) ) + ", ratsnest "
                  + jsNum( jsRound( c.result.score.ratsnest ) ) + " mm, " + std::to_string( c.result.score.overlaps ) + " overlaps" );
        out.push_back( std::move( c ) );
    }

    g_placeCancelled = talk.control == JOB_CANCEL;

    std::stable_sort( out.begin(), out.end(), []( const PLACE_CANDIDATE& a, const PLACE_CANDIDATE& b ) { return a.cost < b.cost; } );

    for( size_t i = 0; i < out.size(); i++ )
        out[i].rank = (int) i + 1;

    return out;
}


nlohmann::json PlaceResultJson( const PLACE_RESULT& r )
{
    using json = nlohmann::json;
    json placements = json::array(), groups = json::array(), clashes = json::array();

    for( const PLACEMENT& p : r.placements )
    {
        placements.push_back( { { "ref", p.ref }, { "id", p.id }, { "x", p.x }, { "y", p.y }, { "rot", p.rot },
                                { "side", p.side }, { "group", p.group } } );
    }

    for( const PLACE_GROUP& g : r.groups )
        groups.push_back( { { "name", g.name }, { "anchor", g.anchor }, { "refs", g.refs }, { "box", g.box } } );

    for( const auto& [a, b] : r.score.clashes )
        clashes.push_back( { a, b } );

    json out = { { "placements", placements },
                 { "score",
                   { { "ratsnest", r.score.ratsnest },
                     { "overlaps", r.score.overlaps },
                     { "courtyardClashes", r.score.courtyardClashes },
                     { "outside", r.score.outside },
                     { "area", r.score.area },
                     { "clashes", clashes },
                     { "outsideRefs", r.score.outsideRefs } } },
                 { "fill", r.fill },
                 { "outline", r.outline },
                 { "outlineFromBoard", r.outlineFromBoard },
                 { "groups", groups },
                 { "unknown", r.unknown } };

    if( !r.turned.empty() )
        out["turned"] = r.turned;

    if( !r.motionSensors.is_null() )
        out["motion_sensors"] = r.motionSensors;

    return out;
}


nlohmann::json AutoplaceJson( const BOARD* aBoard, const nlohmann::json& a )
{
    PLACE_OPTIONS o = PlaceOptions( a );
    int           n = a.value( "candidates", 0 );

    if( n > 1 )
    {
        nlohmann::json list = nlohmann::json::array();

        for( const PLACE_CANDIDATE& c : PlaceCandidates( aBoard, o, n ) )
        {
            list.push_back( { { "rank", c.rank }, { "choice", c.choice }, { "cost", c.cost },
                              { "result", PlaceResultJson( c.result ) } } );
        }

        if( g_placeCancelled )
            return { { "cancelled", true } };

        return { { "candidates", list } };
    }

    JOB_TALK talk( "autoplace" );
    talk.Progress( { { "stage", "place" }, { "done", 0 }, { "total", 1 }, { "progress", 0.0 } }, 0 );
    PLACE_RESULT r = Autoplace( aBoard, o );
    talk.Log( "placed " + std::to_string( r.placements.size() ) + " footprints: ratsnest " + jsNum( jsRound( r.score.ratsnest ) ) + " mm, "
              + std::to_string( r.score.overlaps ) + " overlaps, " + std::to_string( r.score.outside ) + " outside the outline" );

    // one placement is one step: the host's answer is heard once it is done
    if( talk.Stop( 0 ) && talk.control == JOB_CANCEL )
        return { { "cancelled", true } };

    return PlaceResultJson( r );
}

} // namespace ANALYSIS
