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

// The board as the web editor's router reads it, off a BOARD: pcb-tools route-geom.ts padsOf, distances.ts (padShape,
// shapeGap, shapesTouch, shapeBBox), netlist.ts (conductors, clusterRoots, netlist), drc.ts (designSettings,
// netclassOf, edgeShapes, boardOutline, courtyards), canvas/keepout-layer.ts keepoutShapes and router/impedance.ts
// stackupOf.  Items come in the order a KiCad-written board file lists them (footprints, tracks and vias, zones), the
// order the web's doc.items holds them.

#include "ar_model.h"

#include <algorithm>
#include <cmath>
#include <regex>
#include <unordered_map>

#include <board.h>
#include <board_design_settings.h>
#include <drc/drc_item.h>
#include <board_stackup_manager/board_stackup.h>
#include <footprint.h>
#include <netclass.h>
#include <pad.h>
#include <pcb_shape.h>
#include <pcb_text.h>
#include <pcb_textbox.h>
#include <pcb_field.h>
#include <pcb_track.h>
#include <project/net_settings.h>
#include <zone.h>
#include <geometry/shape_poly_set.h>
#include <convert_basic_shapes_to_polygon.h>
#include <clipper2/clipper.h>

#include "../autoplace.h"
#include "../board_physics.h"
#include "../si_topology.h"

namespace ANALYSIS
{
namespace AR
{

namespace
{

constexpr double EPS = 1e-3;   // transforms.ts EPS: touching copper, mm

/// util.ts rotator(deg): KiCad's RotatePoint with y down.
struct Rotator
{
    double c, s;

    explicit Rotator( double deg )
    {
        const double r = deg * M_PI / 180;
        c = jsCos( r );
        s = jsSin( r );
    }

    Pt operator()( double x, double y ) const { return { x * c + y * s, -x * s + y * c }; }
};

double dPS( const Pt& p, const Pt& a, const Pt& b )
{
    return distSeg( p[0], p[1], a[0], a[1], b[0], b[1] );
}

double jsSignum( double v )
{
    return v > 0 ? 1 : v < 0 ? -1 : 0;
}

bool segsIntersect( const Pt& p1, const Pt& p2, const Pt& p3, const Pt& p4 )
{
    auto o = []( const Pt& a, const Pt& b, const Pt& c )
    {
        const double v = ( b[0] - a[0] ) * ( c[1] - a[1] ) - ( b[1] - a[1] ) * ( c[0] - a[0] );
        return std::abs( v ) < 1e-12 ? 0.0 : jsSignum( v );
    };
    auto on = []( const Pt& a, const Pt& b, const Pt& c )
    {
        return std::min( a[0], b[0] ) - 1e-9 <= c[0] && c[0] <= std::max( a[0], b[0] ) + 1e-9
               && std::min( a[1], b[1] ) - 1e-9 <= c[1] && c[1] <= std::max( a[1], b[1] ) + 1e-9;
    };
    const double o1 = o( p1, p2, p3 ), o2 = o( p1, p2, p4 ), o3 = o( p3, p4, p1 ), o4 = o( p3, p4, p2 );

    if( o1 != o2 && o3 != o4 && o1 && o2 && o3 && o4 )
        return true;

    return ( o1 == 0 && on( p1, p2, p3 ) ) || ( o2 == 0 && on( p1, p2, p4 ) ) || ( o3 == 0 && on( p3, p4, p1 ) )
           || ( o4 == 0 && on( p3, p4, p2 ) );
}

double segSegDist( const Pt& a, const Pt& b, const Pt& c, const Pt& d )
{
    if( segsIntersect( a, b, c, d ) )
        return 0;

    return std::min( { dPS( a, c, d ), dPS( b, c, d ), dPS( c, a, b ), dPS( d, a, b ) } );
}

double polyPolyDist( const std::vector<Pt>& P, const std::vector<Pt>& Q )
{
    for( const Pt& p : P )
    {
        if( pointInPoly( Q, p[0], p[1] ) )
            return 0;
    }

    for( const Pt& q : Q )
    {
        if( pointInPoly( P, q[0], q[1] ) )
            return 0;
    }

    double d = INF;

    for( size_t i = 0; i < P.size(); i++ )
    {
        const Pt& a = P[i];
        const Pt& b = P[( i + 1 ) % P.size()];

        for( size_t j = 0; j < Q.size(); j++ )
        {
            const Pt& c = Q[j];
            const Pt& e = Q[( j + 1 ) % Q.size()];

            if( segsIntersect( a, b, c, e ) )
                return 0;

            d = std::min( { d, dPS( a, c, e ), dPS( c, a, b ) } );
        }
    }

    return d;
}

double polySegDist( const std::vector<Pt>& P, const Pt& a, const Pt& b )
{
    if( pointInPoly( P, a[0], a[1] ) || pointInPoly( P, b[0], b[1] ) )
        return 0;

    double d = INF;

    for( size_t i = 0; i < P.size(); i++ )
    {
        const Pt& c = P[i];
        const Pt& e = P[( i + 1 ) % P.size()];

        if( segsIntersect( a, b, c, e ) )
            return 0;

        d = std::min( { d, dPS( a, c, e ), dPS( b, c, e ), dPS( c, a, b ), dPS( e, a, b ) } );
    }

    return d;
}

double polyPointDist( const std::vector<Pt>& P, const Pt& p )
{
    if( pointInPoly( P, p[0], p[1] ) )
        return 0;

    double d = INF;

    for( size_t i = 0; i < P.size(); i++ )
        d = std::min( d, dPS( p, P[i], P[( i + 1 ) % P.size()] ) );

    return d;
}

std::vector<Pt> rectCore( const Shape& rc )
{
    const Rotator R( rc.rot );
    const double  hw = std::max( rc.w / 2 - rc.rr, 0.0 ), hh = std::max( rc.h / 2 - rc.rr, 0.0 );
    std::vector<Pt> out;

    for( const Pt& l : { Pt{ -hw, -hh }, Pt{ hw, -hh }, Pt{ hw, hh }, Pt{ -hw, hh } } )
    {
        const Pt d = R( l[0], l[1] );
        out.push_back( { rc.x + d[0], rc.y + d[1] } );
    }

    return out;
}

double rectPointDist( const Shape& rc, const Pt& p )
{
    const Pt     l = Rotator( -rc.rot )( p[0] - rc.x, p[1] - rc.y );
    const double hw = std::max( rc.w / 2 - rc.rr, 0.0 ), hh = std::max( rc.h / 2 - rc.rr, 0.0 );
    return jsHypot( std::max( std::abs( l[0] ) - hw, 0.0 ), std::max( std::abs( l[1] ) - hh, 0.0 ) );
}

double shapeOffset( const Shape& s )
{
    return s.t == Shape::POLY ? 0 : s.t == Shape::RECT ? s.rr : s.r;
}

std::vector<std::array<Pt, 2>> shapeSegs( const Shape& s )
{
    std::vector<std::array<Pt, 2>> out;

    if( s.t == Shape::SEG )
        out.push_back( { s.a, s.b } );
    else if( s.t == Shape::PATH )
    {
        for( size_t i = 0; i + 1 < s.pts.size(); i++ )
            out.push_back( { s.pts[i], s.pts[i + 1] } );
    }

    return out;
}

int rankOf( Shape::T t )
{
    switch( t )
    {
    case Shape::CIRCLE: return 0;
    case Shape::SEG:
    case Shape::PATH: return 1;
    case Shape::RECT: return 2;
    default: return 3;
    }
}

double coreDist( const Shape& s1, const Shape& s2 )
{
    if( rankOf( s1.t ) > rankOf( s2.t ) )
        return coreDist( s2, s1 );

    const Shape::T a = s1.t, b = s2.t;

    if( a == Shape::CIRCLE )
    {
        const Pt p{ s1.x, s1.y };

        if( b == Shape::CIRCLE )
            return jsHypot( s2.x - s1.x, s2.y - s1.y );

        if( b == Shape::SEG || b == Shape::PATH )
        {
            double d = INF;

            for( const auto& sg : shapeSegs( s2 ) )
                d = std::min( d, dPS( p, sg[0], sg[1] ) );

            return d;
        }

        if( b == Shape::RECT )
            return rectPointDist( s2, p );

        return polyPointDist( s2.pts, p );
    }

    if( a == Shape::SEG || a == Shape::PATH )
    {
        const auto segs = shapeSegs( s1 );

        if( b == Shape::SEG || b == Shape::PATH )
        {
            double     d = INF;
            const auto other = shapeSegs( s2 );

            for( const auto& pq : segs )
            {
                for( const auto& ce : other )
                {
                    d = std::min( d, segSegDist( pq[0], pq[1], ce[0], ce[1] ) );

                    if( d == 0 )
                        return 0;
                }
            }

            return d;
        }

        const std::vector<Pt> P = b == Shape::RECT ? rectCore( s2 ) : s2.pts;
        double                d = INF;

        for( const auto& pq : segs )
        {
            d = std::min( d, polySegDist( P, pq[0], pq[1] ) );

            if( d == 0 )
                return 0;
        }

        return d;
    }

    if( a == Shape::RECT )
        return polyPolyDist( rectCore( s1 ), b == Shape::RECT ? rectCore( s2 ) : s2.pts );

    if( s1.solid || s2.solid )
        return polyPolyDist( s1.pts, s2.pts );

    return INF;   // zone against zone: the filler's business
}

// ---------------------------------------------------------------- keep-out layers (canvas/keepout-layer.ts)

const std::regex KO_RE( R"(^keep[\s_-]?outs?(?:\s+layer)?$)", std::regex::icase );
const std::regex KO_SIDE_RE( R"(^(.+?)[\s._-]+(keep[\s_-]?outs?(?:\s+layer)?)$)", std::regex::icase );

std::string trim( const std::string& s )
{
    const size_t a = s.find_first_not_of( " \t\r\n" ), b = s.find_last_not_of( " \t\r\n" );
    return a == std::string::npos ? std::string() : s.substr( a, b - a + 1 );
}

std::string lower( std::string s )
{
    for( char& c : s )
        c = (char) std::tolower( (unsigned char) c );

    return s;
}

std::optional<std::vector<std::string>> keepoutTargets( const std::string& aUserName, const std::vector<std::string>& copper )
{
    const std::string n = trim( aUserName );

    if( n.empty() )
        return std::nullopt;

    if( std::regex_match( n, KO_RE ) )
        return copper;

    std::smatch m;

    if( !std::regex_match( n, m, KO_SIDE_RE ) || !std::regex_match( m[2].str(), KO_RE ) )
        return std::nullopt;

    const std::string side = trim( m[1].str() ), lw = lower( side );
    auto              hasCu = [&]( const char* c ) { return std::find( copper.begin(), copper.end(), c ) != copper.end(); };

    if( lw == "f" || lw == "top" || lw == "front" )
        return hasCu( "F.Cu" ) ? std::vector<std::string>{ "F.Cu" } : std::vector<std::string>{};

    if( lw == "b" || lw == "bottom" || lw == "back" )
        return hasCu( "B.Cu" ) ? std::vector<std::string>{ "B.Cu" } : std::vector<std::string>{};

    for( const std::string& c : copper )
    {
        if( lower( c ) == lw || lower( c ) == lw + ".cu" )
            return std::vector<std::string>{ c };
    }

    return std::nullopt;
}

std::vector<Pt> koArcPts( const Pt& c, double r, double a0, double sweep )
{
    const int n = (int) std::max( 4.0, std::min( { 128.0, std::ceil( std::abs( sweep ) * r / 0.1 ),
                                                   std::ceil( std::abs( sweep ) / ( 2 * M_PI ) * 128 ) } ) );
    std::vector<Pt> out;

    for( int i = 0; i <= n; i++ )
    {
        const double t = a0 + ( sweep * i ) / n;
        out.push_back( { c[0] + r * jsCos( t ), c[1] + r * jsSin( t ) } );
    }

    return out;
}

std::vector<std::vector<Pt>> koBand( const std::vector<Pt>& path, double w )
{
    const double                 h = std::max( w, 0.01 ) / 2;
    std::vector<std::vector<Pt>> out;

    for( size_t i = 1; i < path.size(); i++ )
    {
        const Pt &   a = path[i - 1], &b = path[i];
        const double dx = b[0] - a[0], dy = b[1] - a[1], l = jsHypot( dx, dy );

        if( l < 1e-9 )
            continue;

        const double ux = dx / l * h, uy = dy / l * h;
        out.push_back( { { a[0] - ux - uy, a[1] - uy + ux },
                         { b[0] + ux - uy, b[1] + uy + ux },
                         { b[0] + ux + uy, b[1] + uy - ux },
                         { a[0] - ux + uy, a[1] - uy - ux } } );
    }

    return out;
}

Pt mmOf( const VECTOR2I& v )
{
    return { v.x / 1e6, v.y / 1e6 };
}

/// keepout-layer.ts shapePolys, on the drawing's board coordinates.
std::vector<std::vector<Pt>> keepoutPolys( const PCB_SHAPE* s )
{
    const double w = std::max( 0, s->GetWidth() ) / 1e6;

    switch( s->GetShape() )
    {
    case SHAPE_T::RECTANGLE:
    {
        const Pt a = mmOf( s->GetStart() ), b = mmOf( s->GetEnd() );
        return { { a, { b[0], a[1] }, b, { a[0], b[1] } } };
    }

    case SHAPE_T::CIRCLE:
    {
        const Pt     c = mmOf( s->GetCenter() ), e = mmOf( s->GetEnd() );
        const double r = jsHypot( e[0] - c[0], e[1] - c[1] );

        if( r <= 0 )
            return {};

        std::vector<Pt> p = koArcPts( c, r, 0, 2 * M_PI );
        p.pop_back();
        return { p };
    }

    case SHAPE_T::POLY:
    {
        std::vector<Pt> p;

        for( const VECTOR2I& v : s->GetPolyPoints() )
            p.push_back( mmOf( v ) );

        return p.size() >= 3 ? std::vector<std::vector<Pt>>{ p } : std::vector<std::vector<Pt>>{};
    }

    case SHAPE_T::SEGMENT: return koBand( { mmOf( s->GetStart() ), mmOf( s->GetEnd() ) }, w );

    case SHAPE_T::ARC:
    {
        const Pt     a = mmOf( s->GetStart() ), m = mmOf( s->GetArcMid() ), b = mmOf( s->GetEnd() );
        const double d = 2 * ( a[0] * ( m[1] - b[1] ) + m[0] * ( b[1] - a[1] ) + b[0] * ( a[1] - m[1] ) );

        if( std::abs( d ) < 1e-12 )
            return koBand( { a, b }, w );

        auto sq = []( const Pt& p ) { return p[0] * p[0] + p[1] * p[1]; };
        const Pt c{ ( sq( a ) * ( m[1] - b[1] ) + sq( m ) * ( b[1] - a[1] ) + sq( b ) * ( a[1] - m[1] ) ) / d,
                    ( sq( a ) * ( b[0] - m[0] ) + sq( m ) * ( a[0] - b[0] ) + sq( b ) * ( m[0] - a[0] ) ) / d };
        auto ang = [&]( const Pt& p ) { return jsAtan2( p[1] - c[1], p[0] - c[0] ); };
        auto norm = []( double x ) { return jsMod( jsMod( x, 2 * M_PI ) + 2 * M_PI, 2 * M_PI ); };
        const double a0 = ang( a ), am = ang( m ), a1 = ang( b );
        double       sweep = norm( a1 - a0 );

        if( norm( am - a0 ) > sweep )
            sweep -= 2 * M_PI;

        return koBand( koArcPts( c, jsHypot( a[0] - c[0], a[1] - c[1] ), a0, sweep ), w );
    }

    case SHAPE_T::BEZIER:
    {
        const Pt p0 = mmOf( s->GetStart() ), p1 = mmOf( s->GetBezierC1() ), p2 = mmOf( s->GetBezierC2() ),
                 p3 = mmOf( s->GetEnd() );
        std::vector<Pt> path;

        for( int i = 0; i <= 24; i++ )
        {
            const double t = i / 24.0, u = 1 - t;
            path.push_back( { u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
                              u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1] } );
        }

        return koBand( path, w );
    }

    default: return {};
    }
}

/// keepout-layer.ts copperPolys: a graphic shape on copper as the copper it is: the bands of its stroke round its
/// outline (a rectangle, circle or polygon closed), and, when it is filled (solid or hatched), its area too.
std::vector<std::vector<Pt>> copperPolys( const PCB_SHAPE* s )
{
    std::vector<std::vector<Pt>> g = keepoutPolys( s );
    const SHAPE_T                t = s->GetShape();

    if( g.empty() || t == SHAPE_T::SEGMENT || t == SHAPE_T::ARC || t == SHAPE_T::BEZIER )
        return g;

    const double    w = std::max( 0, s->GetWidth() ) / 1e6;
    std::vector<Pt> ring = g[0];
    ring.push_back( ring[0] );
    std::vector<std::vector<Pt>> out = koBand( ring, w );

    if( s->IsAnyFill() )
        out.insert( out.begin(), g[0] );

    return out;
}

// ---------------------------------------------------------------- pads

std::string padType( const PAD* p )
{
    switch( p->GetAttribute() )
    {
    case PAD_ATTRIB::PTH: return "thru_hole";
    case PAD_ATTRIB::SMD: return "smd";
    case PAD_ATTRIB::CONN: return "connect";
    case PAD_ATTRIB::NPTH: return "np_thru_hole";
    default: return "non_component";
    }
}

std::string padShapeName( const PAD* p )
{
    switch( p->GetShape( F_Cu ) )
    {
    case PAD_SHAPE::CIRCLE: return "circle";
    case PAD_SHAPE::RECTANGLE: return "rect";
    case PAD_SHAPE::OVAL: return "oval";
    case PAD_SHAPE::TRAPEZOID: return "trapezoid";
    case PAD_SHAPE::CHAMFERED_RECT:
    case PAD_SHAPE::ROUNDRECT: return "roundrect";
    case PAD_SHAPE::CUSTOM: return "custom";
    default: return "rect";
    }
}


// ---------------------------------------------------------------- fab/prims.ts + fab/plot.ts customPolys + fab/poly union

const double PRIM_MAX_ERROR = 0.005;

/// prims.ts arcSegmentCount (GetArcToSegmentCount on nanometres).
int primArcSegmentCount( double r, double maxErr, double degrees )
{
    const double R = std::max( 1.0, jsRound( r * 1e6 ) ), E = std::max( 1.0, jsRound( maxErr * 1e6 ) );
    const double raw = ( 180 / M_PI ) * jsAcos( 1 - E / R ) * 2, inc = raw < 360.0 / 8 ? raw : 360.0 / 8;
    return (int) std::max( jsRound( std::abs( degrees ) / inc ), 2.0 );
}

/// prims.ts arcPoints.
std::vector<Pt> primArcPoints( double cx, double cy, double r, double a0, double a1, bool acw, double maxErr )
{
    const double TAU = 2 * M_PI;
    double       sweep = acw ? a0 - a1 : a1 - a0;
    sweep = std::fmod( std::fmod( sweep, TAU ) + TAU, TAU );

    if( sweep < 1e-12 && std::abs( a1 - a0 ) > 1e-9 )
        sweep = TAU;

    const double dir = acw ? -1 : 1;
    const Pt     start{ cx + r * jsCos( a0 ), cy + r * jsSin( a0 ) },
            end{ cx + r * jsCos( a0 + dir * sweep ), cy + r * jsSin( a0 + dir * sweep ) };
    const double half = std::max( 1e-6, maxErr / 2 );
    const Pt     mid{ cx + r * jsCos( a0 + dir * sweep / 2 ), cy + r * jsSin( a0 + dir * sweep / 2 ) };
    const double ex = end[0] - start[0], ey = end[1] - start[1], L = jsHypot( ex, ey );
    const double sag = L > 0 ? std::abs( ( mid[0] - start[0] ) * ey - ( mid[1] - start[1] ) * ex ) / L
                             : jsHypot( mid[0] - start[0], mid[1] - start[1] );

    if( r < half || sweep == 0 || sag < half )
        return { start, end };

    const double deg = sweep * 180 / M_PI;
    const int    n = primArcSegmentCount( r, maxErr, deg );
    const double seg360 = std::trunc( n * 360 / deg );
    const double R = std::max( 1.0, jsRound( r * 1e6 ) ), S = seg360 <= 2 ? 3 : seg360;
    const double eff = jsRound( std::abs( R * ( 1 - 1 / jsCos( M_PI / S ) ) ) ) / 1e6;
    const double rr = r + eff / 2;
    std::vector<Pt> out{ start };

    for( int i = 1; i < 2 * n; i += 2 )
    {
        const double a = a0 + dir * sweep * i / ( 2 * n );
        out.push_back( { cx + rr * jsCos( a ), cy + rr * jsSin( a ) } );
    }

    out.push_back( end );
    return out;
}

/// prims.ts circlePoints.
std::vector<Pt> primCirclePoints( double cx, double cy, double r, double maxErr )
{
    const int       n = (int) std::ceil( primArcSegmentCount( r, maxErr, 360 ) / 8.0 ) * 8;
    std::vector<Pt> out;

    for( int i = 0; i < n; i++ )
    {
        const double a = 2 * M_PI * ( i + 0.5 ) / n;
        out.push_back( { cx + r * jsCos( a ), cy - r * jsSin( a ) } );
    }

    return out;
}

/// poly.ts stadium.
std::vector<Pt> primStadium( double x1, double y1, double x2, double y2, double w )
{
    const double r = w / 2;

    if( jsHypot( x2 - x1, y2 - y1 ) < 1e-9 )
        return primCirclePoints( x1, y1, r, PRIM_MAX_ERROR );

    const double    a = jsAtan2( y2 - y1, x2 - x1 );
    std::vector<Pt> out = primArcPoints( x1, y1, r, a + M_PI / 2, a + 3 * M_PI / 2, false, PRIM_MAX_ERROR );
    std::vector<Pt> b = primArcPoints( x2, y2, r, a - M_PI / 2, a + M_PI / 2, false, PRIM_MAX_ERROR );
    out.insert( out.end(), b.begin(), b.end() );
    return out;
}

/// prims.ts area.
double primArea( const std::vector<Pt>& pts )
{
    double a = 0;

    for( size_t i = 0, j = pts.size() - 1; i < pts.size(); j = i++ )
        a += ( pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1] );

    return a / 2;
}

/// plot.ts customPolys: a custom pad's anchor and primitives as polygons, in the pad's own frame.
std::vector<std::vector<Pt>> customPolys( const PAD* aPad )
{
    std::vector<std::vector<Pt>> polys;
    const VECTOR2I               sz = aPad->GetSize( F_Cu );
    const double                 w = sz.x / 1e6, h = sz.y / 1e6;

    if( aPad->GetAnchorPadShape( F_Cu ) == PAD_SHAPE::CIRCLE )
        polys.push_back( primCirclePoints( 0, 0, w / 2, PRIM_MAX_ERROR ) );
    else
        polys.push_back( { { -w / 2, -h / 2 }, { w / 2, -h / 2 }, { w / 2, h / 2 }, { -w / 2, h / 2 } } );

    auto mm = []( const VECTOR2I& v ) -> Pt { return { v.x / 1e6, v.y / 1e6 }; };
    auto stroke = [&]( const std::vector<Pt>& pts, double sw, bool close )
    {
        if( !( sw > 0 ) || pts.empty() )
            return;

        std::vector<Pt> path = pts;

        if( close )
            path.push_back( pts[0] );

        for( size_t i = 0; i + 1 < path.size(); i++ )
            polys.push_back( primStadium( path[i][0], path[i][1], path[i + 1][0], path[i + 1][1], sw ) );
    };

    for( const std::shared_ptr<PCB_SHAPE>& p : aPad->GetPrimitives( F_Cu ) )
    {
        const double sw = p->GetWidth() / 1e6;
        const bool   filled = p->GetFillMode() == FILL_T::FILLED_SHAPE;

        switch( p->GetShape() )
        {
        case SHAPE_T::POLY:
        {
            std::vector<Pt> pts;

            if( p->GetPolyShape().OutlineCount() )
            {
                const SHAPE_LINE_CHAIN& c = p->GetPolyShape().COutline( 0 );

                for( int k = 0; k < c.PointCount(); k++ )
                    pts.push_back( mm( c.CPoint( k ) ) );
            }

            if( pts.size() < 3 )
                break;

            polys.push_back( pts );
            stroke( pts, sw, true );
            break;
        }

        case SHAPE_T::SEGMENT: stroke( { mm( p->GetStart() ), mm( p->GetEnd() ) }, sw, false ); break;

        case SHAPE_T::RECTANGLE:
        {
            const Pt        s = mm( p->GetStart() ), e = mm( p->GetEnd() );
            std::vector<Pt> pts{ { s[0], s[1] }, { e[0], s[1] }, { e[0], e[1] }, { s[0], e[1] } };

            if( filled )
                polys.push_back( pts );

            stroke( pts, sw, true );
            break;
        }

        case SHAPE_T::CIRCLE:
        {
            const Pt     c = mm( p->GetStart() ), e = mm( p->GetEnd() );
            const double r = jsHypot( e[0] - c[0], e[1] - c[1] );

            if( filled )
                polys.push_back( primCirclePoints( c[0], c[1], r + sw / 2, PRIM_MAX_ERROR ) );
            else
                stroke( primCirclePoints( c[0], c[1], r, PRIM_MAX_ERROR ), sw, true );

            break;
        }

        case SHAPE_T::ARC:
        {
            const Pt     s = mm( p->GetStart() ), m = mm( p->GetArcMid() ), e = mm( p->GetEnd() );
            const double ax = s[0], ay = s[1], bx = m[0], by = m[1], cx = e[0], cy = e[1];
            const double d = 2 * ( ax * ( by - cy ) + bx * ( cy - ay ) + cx * ( ay - by ) );
            std::vector<Pt> pts;

            if( std::abs( d ) < 1e-12 )
            {
                pts = { { ax, ay }, { cx, cy } };
            }
            else
            {
                const double ux = ( ( ax * ax + ay * ay ) * ( by - cy ) + ( bx * bx + by * by ) * ( cy - ay )
                                    + ( cx * cx + cy * cy ) * ( ay - by ) ) / d;
                const double uy = ( ( ax * ax + ay * ay ) * ( cx - bx ) + ( bx * bx + by * by ) * ( ax - cx )
                                    + ( cx * cx + cy * cy ) * ( bx - ax ) ) / d;
                const double a0 = jsAtan2( ay - uy, ax - ux ), am = jsAtan2( by - uy, bx - ux ),
                             a1 = jsAtan2( cy - uy, cx - ux );
                auto nm = []( double a ) { return std::fmod( std::fmod( a, 2 * M_PI ) + 2 * M_PI, 2 * M_PI ); };
                pts = primArcPoints( ux, uy, jsHypot( ax - ux, ay - uy ), a0, a1, !( nm( am - a0 ) <= nm( a1 - a0 ) ),
                                     PRIM_MAX_ERROR );
            }

            stroke( pts, sw, false );
            break;
        }

        case SHAPE_T::BEZIER:
        {
            const Pt cp[4] = { mm( p->GetStart() ), mm( p->GetBezierC1() ), mm( p->GetBezierC2() ), mm( p->GetEnd() ) };
            std::vector<Pt> pts;
            const int       n = 32;

            for( int i = 0; i <= n; i++ )
            {
                const double t = (double) i / n, u = 1 - t;
                pts.push_back( { u * u * u * cp[0][0] + 3 * u * u * t * cp[1][0] + 3 * u * t * t * cp[2][0] + t * t * t * cp[3][0],
                                 u * u * u * cp[0][1] + 3 * u * u * t * cp[1][1] + 3 * u * t * t * cp[2][1] + t * t * t * cp[3][1] } );
            }

            stroke( pts, sw, false );
            break;
        }

        default: break;
        }
    }

    for( std::vector<Pt>& q : polys )
    {
        if( primArea( q ) < 0 )
            std::reverse( q.begin(), q.end() );
    }

    return polys;
}

/// poly.ts union (clipper2-ts unionD at precision 6): the points scaled by 10^6 and rounded (Math.round), the integer
/// union, then scaled back by 1/10^6.  Clipper2's own ClipperD scales by a power of two, which lands elsewhere.
std::vector<std::vector<Pt>> unionPolys( const std::vector<std::vector<Pt>>& aPolys )
{
    if( aPolys.empty() )
        return {};

    const double         scale = 1e6, inv = 1 / scale;
    Clipper2Lib::Paths64 in;

    for( const std::vector<Pt>& q : aPolys )
    {
        Clipper2Lib::Path64 path;

        for( const Pt& p : q )
            path.push_back( Clipper2Lib::Point64( (int64_t) jsRound( p[0] * scale ), (int64_t) jsRound( p[1] * scale ) ) );

        in.push_back( std::move( path ) );
    }

    std::vector<std::vector<Pt>> out;

    for( const Clipper2Lib::Path64& path : Clipper2Lib::Union( in, Clipper2Lib::FillRule::NonZero ) )
    {
        std::vector<Pt> q;

        for( const Clipper2Lib::Point64& p : path )
            q.push_back( { p.x * inv, p.y * inv } );

        if( q.size() >= 3 )
            out.push_back( std::move( q ) );
    }

    return out;
}

/// The copper layers of a set as the board file writes them (formatLayers): "*.Cu" for all of the board's copper
/// (and for the two outer layers alone), else each copper layer's name.
std::vector<std::string> fileCuLayers( const LSET& aSet, const LSET& aBoardCu, bool aZone )
{
    const LSET cu = aSet & LSET::AllCuMask();

    if( ( cu & aBoardCu ) == aBoardCu )
        return { "*.Cu" };

    if( ( cu & aBoardCu ) == LSET( { F_Cu, B_Cu } ) )
        return { aZone ? "F&B.Cu" : "*.Cu" };

    std::vector<std::string> out;

    for( PCB_LAYER_ID l : cu.Seq() )
        out.push_back( LSET::Name( l ).ToStdString() );

    return out;
}

/// distances.ts padShape for a pad of padsOf.
ShapeP padCopper( const PAD* pad, const MPad& p0 )
{
    MPad p = p0;
    const VECTOR2I off = pad->Padstack().Offset( F_Cu );

    if( off.x || off.y )
    {
        const Pt d = Rotator( p0.rot )( off.x / 1e6, off.y / 1e6 );
        p.x = p0.x + d[0];
        p.y = p0.y + d[1];
    }

    if( p.shape == "circle" )
        return mk( Shape::Circle( p.x, p.y, std::min( p.w, p.h ) / 2 ) );

    if( p.shape == "oval" )
        return roundPadShape( p.x, p.y, p.w, p.h, p.rot );

    double rr = 0;

    if( p.shape == "roundrect" )
        rr = pad->GetRoundRectRadiusRatio( F_Cu ) * std::min( p.w, p.h );

    const bool   chamfered = pad->GetShape( F_Cu ) == PAD_SHAPE::CHAMFERED_RECT;
    const double cs = chamfered ? pad->GetChamferRectRatio( F_Cu ) * std::min( p.w, p.h ) : 0;

    if( chamfered && cs > 1e-9 )
    {
        const int     cut = pad->GetChamferPositions( F_Cu );
        const double  hw = p.w / 2, hh = p.h / 2;
        const Rotator R( p.rot );
        std::vector<Pt> pts;
        struct CORNER { int flag; double cx, cy, a0; };
        const CORNER corners[] = { { RECT_CHAMFER_TOP_LEFT, -hw, -hh, 180 },
                                   { RECT_CHAMFER_TOP_RIGHT, hw, -hh, 270 },
                                   { RECT_CHAMFER_BOTTOM_RIGHT, hw, hh, 0 },
                                   { RECT_CHAMFER_BOTTOM_LEFT, -hw, hh, 90 } };

        for( const CORNER& k : corners )
        {
            const double sx = jsSignum( k.cx ), sy = jsSignum( k.cy );

            if( cut & k.flag )
            {
                const Pt before = k.a0 == 180 ? Pt{ k.cx, k.cy + cs } : k.a0 == 270 ? Pt{ k.cx - cs, k.cy }
                                  : k.a0 == 0 ? Pt{ k.cx, k.cy - cs } : Pt{ k.cx + cs, k.cy };
                const Pt after = k.a0 == 180 ? Pt{ k.cx + cs, k.cy } : k.a0 == 270 ? Pt{ k.cx, k.cy + cs }
                                 : k.a0 == 0 ? Pt{ k.cx - cs, k.cy } : Pt{ k.cx, k.cy - cs };
                pts.push_back( before );
                pts.push_back( after );
            }
            else if( rr > 1e-9 )
            {
                const double r = std::min( { rr, hw, hh } ), ox = k.cx - sx * r, oy = k.cy - sy * r;

                for( int i = 0; i <= 8; i++ )
                {
                    const double t = ( k.a0 + 90.0 * i / 8 ) * M_PI / 180;
                    pts.push_back( { ox + r * jsCos( t ), oy + r * jsSin( t ) } );
                }
            }
            else
            {
                pts.push_back( { k.cx, k.cy } );
            }
        }

        for( Pt& q : pts )
        {
            const Pt d = R( q[0], q[1] );
            q = { p.x + d[0], p.y + d[1] };
        }

        return mk( Shape::Poly( std::move( pts ), true ) );
    }

    if( p.shape == "custom" || p.shape == "trapezoid" )
    {
        std::vector<Pt> local;

        if( p.shape == "trapezoid" )
        {
            const VECTOR2I dl = pad->GetDelta( F_Cu );
            const double   hx = p.w / 2, hy = p.h / 2, dx = dl.x / 1e6 / 2, dy = dl.y / 1e6 / 2;
            local = { { -hx - dy, hy + dx }, { hx + dy, hy - dx }, { hx - dy, -hy + dx }, { -hx + dy, -hy - dx } };
        }
        else
        {
            // the anchor and its primitives merged, in the pad's own frame: the outline with the largest area
            double best = 0;

            for( const std::vector<Pt>& q : unionPolys( customPolys( pad ) ) )
            {
                double a = 0;

                for( size_t k = 0; k < q.size(); k++ )
                {
                    const Pt &u = q[k], &v = q[( k + 1 ) % q.size()];
                    a += u[0] * v[1] - v[0] * u[1];
                }

                if( std::abs( a ) > best )
                {
                    best = std::abs( a );
                    local = q;
                }
            }

            // without the points in line with their neighbours (on whole nanometres): Clipper2's ports keep different
            // ones where two primitives share an edge, and the outline is the same without them
            std::vector<Pt> kept;
            auto            nmr = []( double v ) { return (int64_t) jsRound( v * 1e6 ); };

            for( size_t k = 0; k < local.size(); k++ )
            {
                const Pt& u = local[k];
                const Pt& a = local[( k + local.size() - 1 ) % local.size()];
                const Pt& b = local[( k + 1 ) % local.size()];

                if( ( nmr( u[0] ) - nmr( a[0] ) ) * ( nmr( b[1] ) - nmr( u[1] ) )
                            - ( nmr( u[1] ) - nmr( a[1] ) ) * ( nmr( b[0] ) - nmr( u[0] ) )
                    != 0 )
                    kept.push_back( u );
            }

            local = std::move( kept );
        }

        if( local.size() >= 3 )
        {
            const Rotator R( p.rot );

            for( Pt& q : local )
            {
                const Pt d = R( q[0], q[1] );
                q = { p.x + d[0], p.y + d[1] };
            }

            return mk( Shape::Poly( std::move( local ), true ) );
        }
    }

    Shape r;
    r.t = Shape::RECT; r.x = p.x; r.y = p.y; r.w = p.w; r.h = p.h; r.rot = p.rot; r.rr = rr;
    return mk( std::move( r ) );
}

std::vector<std::string> padCopperLayers( const MPad& p, const std::vector<std::string>& copper )
{
    std::vector<std::string> out;
    auto add = [&]( const std::string& l )
    {
        if( std::find( out.begin(), out.end(), l ) == out.end() )
            out.push_back( l );
    };

    for( const std::string& l : p.layers )
    {
        if( l == "*.Cu" || l == "F&B.Cu" )
        {
            for( const std::string& c : copper )
                add( c );
        }
        else if( l.size() > 3 && l.compare( l.size() - 3, 3, ".Cu" ) == 0 )
        {
            add( l );
        }
    }

    return out;
}

/// A chain's points as K.ptsOf reads them: (xy ...) points only, an arc's points left out.
std::vector<Pt> ptsOf( const SHAPE_LINE_CHAIN& c )
{
    std::vector<Pt> out;

    for( int i = 0; i < c.PointCount(); i++ )
    {
        if( c.ArcIndex( i ) < 0 )
            out.push_back( mmOf( c.CPoint( i ) ) );
    }

    return out;
}

bool shareLayer( const std::vector<std::string>& a, const std::vector<std::string>& b )
{
    for( const std::string& l : a )
    {
        if( std::find( b.begin(), b.end(), l ) != b.end() )
            return true;
    }

    return false;
}

/// CN_VISITOR::checkZoneZoneConnection.
bool zonesTouch( const MCond& a, const MCond& b )
{
    if( a.net != b.net || a.item == b.item )
        return false;

    const std::vector<Pt>&P = a.shape->pts, &Q = b.shape->pts;
    const Box &           ba = a.bbox, &bb = b.bbox;
    auto inBox = []( const Pt& p, const Box& bx )
    {
        return p[0] >= bx[0] - EPS && p[0] <= bx[2] + EPS && p[1] >= bx[1] - EPS && p[1] <= bx[3] + EPS;
    };

    for( const Pt& p : P )
    {
        if( inBox( p, bb ) && pointInPoly( Q, p[0], p[1] ) )
            return true;
    }

    for( const Pt& q : Q )
    {
        if( inBox( q, ba ) && pointInPoly( P, q[0], q[1] ) )
            return true;
    }

    return false;
}

std::vector<int> clusterRoots( const std::vector<MCond>& conds )
{
    std::vector<int> parent( conds.size() );

    for( size_t i = 0; i < conds.size(); i++ )
        parent[i] = (int) i;

    auto find = [&]( int i )
    {
        while( parent[i] != i )
        {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }

        return i;
    };

    JsMap<std::string, std::vector<int>> byNet;
    std::vector<int>                     freeIdx;

    for( size_t i = 0; i < conds.size(); i++ )
    {
        if( !conds[i].net.empty() )
        {
            if( !byNet.has( conds[i].net ) )
                byNet.set( conds[i].net, {} );

            byNet.at( conds[i].net ).push_back( (int) i );
        }
        else
        {
            freeIdx.push_back( (int) i );
        }
    }

    auto sweep = [&]( std::vector<int> order )
    {
        jsSort( order.begin(), order.end(),
                          [&]( int i, int j ) { return conds[i].bbox[0] - conds[j].bbox[0] < 0; } );

        for( size_t ii = 0; ii < order.size(); ii++ )
        {
            const int    i = order[ii];
            const MCond& a = conds[i];

            for( size_t jj = ii + 1; jj < order.size(); jj++ )
            {
                const int    j = order[jj];
                const MCond& b = conds[j];

                if( b.bbox[0] > a.bbox[2] + EPS )
                    break;

                if( !a.net.empty() && !b.net.empty() && a.net != b.net )
                    continue;

                if( b.bbox[1] > a.bbox[3] + EPS || b.bbox[3] < a.bbox[1] - EPS || !shareLayer( a.layers, b.layers ) )
                    continue;

                if( find( i ) == find( j ) )
                    continue;

                const bool touch = a.kind == MCond::ZONE && b.kind == MCond::ZONE ? zonesTouch( a, b )
                                                                                  : shapesTouch( *a.shape, *b.shape, EPS );

                if( touch )
                    parent[find( i )] = find( j );
            }
        }
    };

    if( byNet.empty() )
    {
        sweep( freeIdx );
    }
    else
    {
        for( auto& [net, g] : byNet )
        {
            if( freeIdx.empty() )
            {
                sweep( g );
            }
            else
            {
                std::vector<int> all = g;
                all.insert( all.end(), freeIdx.begin(), freeIdx.end() );
                sweep( all );
            }
        }
    }

    std::vector<int> roots( conds.size() );

    for( size_t i = 0; i < conds.size(); i++ )
        roots[i] = find( (int) i );

    return roots;
}

MNetclass netclassValues( const NETCLASS* nc )
{
    MNetclass o;

    if( !nc )
        return o;

    o.name = nc->GetName().ToStdString();
    o.isDefault = nc->IsDefault();

    if( nc->HasClearance() ) { o.hasClearance = true; o.clearance = nc->GetClearance() / 1e6; }
    if( nc->HasTrackWidth() ) { o.hasTrack = true; o.track_width = nc->GetTrackWidth() / 1e6; }
    if( nc->HasViaDiameter() ) { o.hasViaD = true; o.via_diameter = nc->GetViaDiameter() / 1e6; }
    if( nc->HasViaDrill() ) { o.hasViaDrill = true; o.via_drill = nc->GetViaDrill() / 1e6; }
    if( nc->HasDiffPairWidth() ) { o.hasDpWidth = true; o.diff_pair_width = nc->GetDiffPairWidth() / 1e6; }
    if( nc->HasDiffPairGap() ) { o.hasDpGap = true; o.diff_pair_gap = nc->GetDiffPairGap() / 1e6; }

    return o;
}

std::string layerTypeName( LAYER_T t )
{
    switch( t )
    {
    case LT_POWER: return "power";
    case LT_MIXED: return "mixed";
    case LT_JUMPER: return "jumper";
    default: return "signal";
    }
}

} // namespace


// ---------------------------------------------------------------- distances.ts

double shapeGap( const Shape& a, const Shape& b )
{
    return std::max( 0.0, coreDist( a, b ) - shapeOffset( a ) - shapeOffset( b ) );
}


bool shapesTouch( const Shape& a, const Shape& b, double slop )
{
    // the web measures a polygon of many corners only near the other shape (polyIndex); the answer is the exact gap's
    return shapeGap( a, b ) <= slop;
}


Box shapeBBox( const Shape& s )
{
    const double    o = shapeOffset( s );
    std::vector<Pt> pts;

    if( s.t == Shape::CIRCLE )
        pts = { { s.x, s.y } };
    else if( s.t == Shape::SEG )
        pts = { s.a, s.b };
    else if( s.t == Shape::PATH || s.t == Shape::POLY )
        pts = s.pts;
    else
        pts = rectCore( s );

    double x0 = INF, y0 = INF, x1 = -INF, y1 = -INF;

    for( const Pt& p : pts )
    {
        x0 = std::min( x0, p[0] );
        y0 = std::min( y0, p[1] );
        x1 = std::max( x1, p[0] );
        y1 = std::max( y1, p[1] );
    }

    return { x0 - o, y0 - o, x1 + o, y1 + o };
}


ShapeP roundPadShape( double x, double y, double w, double h, double rot )
{
    if( w == h )
        return mk( Shape::Circle( x, y, std::min( w, h ) / 2 ) );

    const double lng = std::max( w, h ), shrt = std::min( w, h ), half = ( lng - shrt ) / 2;
    const Pt     d = Rotator( rot )( w >= h ? half : 0, w >= h ? 0 : half );

    if( half > 1e-9 )
        return mk( Shape::Seg( { x - d[0], y - d[1] }, { x + d[0], y + d[1] }, shrt / 2 ) );

    return mk( Shape::Circle( x, y, shrt / 2 ) );
}


// ---------------------------------------------------------------- the model

/// netlist.ts netlist: the islands of touching copper (clusters) and each net's clusters, from the conductors.
void Recluster( MDoc& D )
{
    MNetlist& nl = D.netlist;
    nl.clusters.clear();

    for( auto& [key, net] : nl.nets )
        net.clusters.clear();

    const std::vector<int>  roots = clusterRoots( nl.conductors );
    JsMap<int, MCluster*>   byRoot;
    std::vector<JsSet<std::string>> clNets;
    std::vector<MCluster*>  order;

    for( size_t i = 0; i < nl.conductors.size(); i++ )
    {
        MCluster** cl = byRoot.get( roots[i] );

        if( !cl )
        {
            nl.clusters.push_back( std::make_unique<MCluster>() );
            byRoot.set( roots[i], nl.clusters.back().get() );
            clNets.emplace_back();
            cl = byRoot.get( roots[i] );
        }

        ( *cl )->items.push_back( &nl.conductors[i] );
    }

    auto netEntry = [&]( const std::string& key ) -> MNet&
    {
        if( MNet* e = nl.nets.get( key ) )
            return *e;

        MNet e;
        e.key = key;
        e.name = key;
        return nl.nets.set( key, std::move( e ) );
    };

    for( const MCond& c : nl.conductors )
    {
        if( !c.net.empty() )
            netEntry( c.net );
    }

    for( size_t k = 0; k < nl.clusters.size(); k++ )
    {
        MCluster& cl = *nl.clusters[k];
        std::string net;

        for( const MCond* c : cl.items )
        {
            if( c->kind == MCond::PAD && !c->net.empty() )
            {
                net = c->net;
                break;
            }
        }

        if( net.empty() )
        {
            for( const MCond* c : cl.items )
            {
                if( !c->net.empty() )
                {
                    net = c->net;
                    break;
                }
            }
        }

        if( !net.empty() )
            netEntry( net ).clusters.push_back( &cl );
    }

}


/// A copy of a board model (its conductors point into the copy's own items, its clusters are found again).
std::unique_ptr<MDoc> CloneModel( const MDoc& aDoc )
{
    auto D = std::make_unique<MDoc>();
    D->items = aDoc.items;
    D->copper = aDoc.copper;
    D->layerType = aDoc.layerType;
    D->hasOutline = aDoc.hasOutline;
    D->outline = aDoc.outline;
    D->edgeShapes = aDoc.edgeShapes;
    D->keepoutShapes = aDoc.keepoutShapes;
    D->copperText = aDoc.copperText;
    D->copperShapes = aDoc.copperShapes;
    D->stackup = aDoc.stackup;
    D->settings = aDoc.settings;
    D->netlist.conductors = aDoc.netlist.conductors;

    for( auto& [key, net] : aDoc.netlist.nets )
    {
        MNet n;
        n.key = net.key;
        n.name = net.name;
        n.code = net.code;
        D->netlist.nets.set( key, std::move( n ) );
    }

    Repoint( *D, ConductorIndex( aDoc ) );
    Recluster( *D );
    return D;
}


/// Which item (and pad of it) each conductor stands for, by index.
std::vector<std::pair<long, long>> ConductorIndex( const MDoc& D )
{
    std::vector<std::pair<long, long>> out;
    out.reserve( D.netlist.conductors.size() );

    for( const MCond& c : D.netlist.conductors )
    {
        const long k = c.item ? (long) ( c.item - D.items.data() ) : -1;
        const long p = c.item && c.pad ? (long) ( c.pad - c.item->pads.data() ) : -1;
        out.push_back( { k, p } );
    }

    return out;
}


/// Point each conductor at its item and pad again, by the indexes ConductorIndex took.
void Repoint( MDoc& D, const std::vector<std::pair<long, long>>& aIndex )
{
    for( size_t i = 0; i < D.netlist.conductors.size() && i < aIndex.size(); i++ )
    {
        MCond& c = D.netlist.conductors[i];
        c.item = aIndex[i].first >= 0 ? &D.items[(size_t) aIndex[i].first] : nullptr;
        c.pad = c.item && aIndex[i].second >= 0 ? &c.item->pads[(size_t) aIndex[i].second] : nullptr;
    }
}


/// netlist.ts clusterRoots: which island of touching copper each conductor is in (the index of its root).
std::vector<int> ClusterRoots( const std::vector<MCond>& aConds )
{
    return clusterRoots( aConds );
}

/// route.ts textBoxMicrons: a text box rounded outward to whole micrometres (10 nm slack for last-digit noise).
static Box TextBoxMicrons( const Box& b )
{
    return { std::floor( b[0] * 1000 + 0.01 ) / 1000, std::floor( b[1] * 1000 + 0.01 ) / 1000,
             std::ceil( b[2] * 1000 - 0.01 ) / 1000, std::ceil( b[3] * 1000 - 0.01 ) / 1000 };
}

/// route.ts copperShapes' order: by copper layer (top first), then by the box of the copper.
static void SortCopperShapes( std::vector<MCopperShape>& aShapes, const std::vector<std::string>& aCopper )
{
    auto ix = [&]( const std::string& l ) { return std::find( aCopper.begin(), aCopper.end(), l ) - aCopper.begin(); };

    auto box = []( const MCopperShape& g )
    {
        Box b{ INFINITY, INFINITY, -INFINITY, -INFINITY };

        for( const std::vector<Pt>& q : g.polys )
        {
            for( const Pt& p : q )
                b = { std::min( b[0], p[0] ), std::min( b[1], p[1] ), std::max( b[2], p[0] ), std::max( b[3], p[1] ) };
        }

        return b;
    };

    std::stable_sort( aShapes.begin(), aShapes.end(),
                      [&]( const MCopperShape& a, const MCopperShape& b )
                      {
                          if( ix( a.layer ) != ix( b.layer ) )
                              return ix( a.layer ) < ix( b.layer );

                          const Box ba = box( a ), bb = box( b );

                          if( ba != bb )
                              return ba < bb;

                          return a.polys.size() < b.polys.size();
                      } );
}

/// route.ts copperTexts' order: by copper layer (top first), then by box.
static void SortCopperText( std::vector<MText>& aTexts, const std::vector<std::string>& aCopper )
{
    auto ix = [&]( const std::string& l ) { return std::find( aCopper.begin(), aCopper.end(), l ) - aCopper.begin(); };

    std::stable_sort( aTexts.begin(), aTexts.end(),
                      [&]( const MText& a, const MText& b )
                      {
                          if( ix( a.layer ) != ix( b.layer ) )
                              return ix( a.layer ) < ix( b.layer );

                          return a.box < b.box;
                      } );
}

std::unique_ptr<MDoc> ReadModel( const BOARD* aBoard, const std::vector<const PCB_TRACK*>& aExtra )
{
    auto        doc = std::make_unique<MDoc>();
    MDoc&       D = *doc;
    const LSET  boardCu = aBoard->GetEnabledLayers() & LSET::AllCuMask();

    for( PCB_LAYER_ID l : boardCu.CuStack() )
    {
        const std::string name = LSET::Name( l ).ToStdString();
        D.copper.push_back( name );
        D.layerType.set( name, layerTypeName( aBoard->GetLayerType( l ) ) );
    }

    const std::vector<std::string> copper = D.copper.empty() ? std::vector<std::string>{ "F.Cu", "B.Cu" } : D.copper;

    // ---- items, in file order: footprints, tracks / arcs / vias, zones
    std::vector<const BOARD_ITEM*> src;

    for( const FOOTPRINT* fp : aBoard->Footprints() )
    {
        MItem it;
        it.kind = MItem::FOOTPRINT;
        it.id = fp->m_Uuid.AsStdString();
        it.ref = fp->GetReference().ToStdString();
        it.lib = fp->GetFPID().Format().wx_str().ToStdString();
        it.value = fp->GetValue().ToStdString();

        const double  fx = fp->GetPosition().x / 1e6, fy = fp->GetPosition().y / 1e6;
        const Rotator R( fp->GetOrientation().AsDegrees() );
        int           index = 0;

        for( const PAD* pad : fp->Pads() )
        {
            MPad         p;
            const VECTOR2I rel = pad->GetFPRelativePosition();
            const Pt     r = R( rel.x / 1e6, rel.y / 1e6 );
            const VECTOR2I sz = pad->Padstack().Size( F_Cu );

            p.x = fx + r[0];
            p.y = fy + r[1];
            p.rot = pad->GetOrientation().AsDegrees();
            p.w = sz.x / 1e6;
            p.h = sz.y / 1e6;
            p.net = pad->GetNetCode() > 0 ? pad->GetNetname().ToStdString() : std::string();
            p.number = pad->GetNumber().ToStdString();
            p.type = padType( pad );
            p.shape = padShapeName( pad );
            p.layers = fileCuLayers( pad->GetLayerSet(), boardCu, false );
            p.index = index++;

            const VECTOR2I drill = pad->GetDrillSize();

            if( drill.x > 0 )
                p.drill.push_back( drill.x / 1e6 );

            if( drill.y > 0 && drill.x != drill.y )
                p.drill.push_back( drill.y / 1e6 );

            p.copper = padCopper( pad, p );
            p.zoneConnect = static_cast<int>( pad->GetLocalZoneConnection( F_Cu ) );

            if( p.zoneConnect < 0 )
                p.zoneConnect = static_cast<int>( fp->GetLocalZoneConnection() );

            p.circle = pad->GetShape( F_Cu ) == PAD_SHAPE::CIRCLE
                       || ( pad->GetShape( F_Cu ) == PAD_SHAPE::CUSTOM && pad->GetAnchorPadShape( F_Cu ) == PAD_SHAPE::CIRCLE );
            p.thermalAngle = pad->GetThermalSpokeAngle( F_Cu ).AsDegrees();
            p.thermalGap = pad->GetLocalThermalGapOverride( F_Cu ).has_value() ? *pad->GetLocalThermalGapOverride( F_Cu ) / 1e6 : -1;
            p.thermalSpokeWidth = pad->GetLocalThermalSpokeWidthOverride( F_Cu ).has_value() ? *pad->GetLocalThermalSpokeWidthOverride( F_Cu ) / 1e6 : -1;
            it.pads.push_back( std::move( p ) );
        }

        for( PCB_LAYER_ID side : { F_CrtYd, B_CrtYd } )
        {
            for( const auto& loop : CourtyardLoops( fp, side ) )
                it.courtyard.push_back( loop );
        }

        D.items.push_back( std::move( it ) );
        src.push_back( fp );
    }

    // the board's tracks, then the ones a planner has laid but not committed (a bus's body before its ends are routed)
    std::vector<const PCB_TRACK*> tracks( aBoard->Tracks().begin(), aBoard->Tracks().end() );
    tracks.insert( tracks.end(), aExtra.begin(), aExtra.end() );

    for( const PCB_TRACK* t : tracks )
    {
        MItem it;
        it.kind = t->Type() == PCB_VIA_T ? MItem::VIA : t->Type() == PCB_ARC_T ? MItem::ARC : MItem::SEGMENT;
        it.id = t->m_Uuid.AsStdString();
        D.items.push_back( std::move( it ) );
        src.push_back( t );
    }

    for( const ZONE* z : aBoard->Zones() )
    {
        MItem it;
        it.kind = MItem::ZONE;
        it.id = z->m_Uuid.AsStdString();

        MZone& mz = it.zone;
        mz.net = z->GetNetCode() > 0 ? z->GetNetname().ToStdString() : std::string();

        // the board file enumerates every layer of a zone (an older writer's "F&B.Cu" or "*.Cu" reads the same)
        const LSET zl = z->GetLayerSet() & aBoard->GetEnabledLayers();

        if( zl.count() == 1 )
            mz.layers = { LSET::Name( zl.Seq()[0] ).ToStdString() };
        else
        {
            for( PCB_LAYER_ID l : zl.Seq() )
                mz.layers.push_back( LSET::Name( l ).ToStdString() );
        }

        if( z->Outline() && z->Outline()->OutlineCount() )
        {
            const SHAPE_POLY_SET::POLYGON& poly = z->Outline()->CPolygon( 0 );

            for( const SHAPE_LINE_CHAIN& chain : poly )
            {
                std::vector<Pt> pts = ptsOf( chain );

                if( pts.size() >= 3 )
                    mz.polygons.push_back( std::move( pts ) );
            }
        }

        mz.keepout = z->GetIsRuleArea();
        mz.teardrop = z->IsTeardropArea();

        if( mz.keepout )
        {
            mz.noTracks = z->GetDoNotAllowTracks();
            mz.noVias = z->GetDoNotAllowVias();
            mz.noPour = z->GetDoNotAllowZoneFills();
        }
        else
        {
            mz.hasConnectClearance = true;
            mz.connectClearance = z->GetLocalClearance().value_or( 0 ) / 1e6;
            mz.hasMinThickness = true;
            mz.minThickness = z->GetMinThickness() / 1e6;
            mz.thermalGap = z->GetThermalReliefGap() / 1e6;
            mz.thermalSpokeWidth = z->GetThermalReliefSpokeWidth() / 1e6;
            mz.padConnection = static_cast<int>( z->GetPadConnection() );
        }

        D.items.push_back( std::move( it ) );
        src.push_back( z );
    }

    // ---- conductors (netlist.ts conductors)
    MNetlist& nl = D.netlist;

    auto push = [&]( MCond c )
    {
        c.bbox = shapeBBox( *c.shape );
        nl.conductors.push_back( std::move( c ) );
    };

    nl.conductors.reserve( D.items.size() * 4 );

    for( size_t k = 0; k < D.items.size(); k++ )
    {
        const MItem&      it = D.items[k];
        const BOARD_ITEM* bi = src[k];

        if( it.kind == MItem::FOOTPRINT )
        {
            for( const MPad& p : it.pads )
            {
                std::vector<std::string> layers = padCopperLayers( p, copper );

                if( layers.empty() || p.type == "np_thru_hole" )
                    continue;

                MCond c;
                c.kind = MCond::PAD; c.item = &it; c.pad = &p; c.net = p.net; c.layers = std::move( layers );
                c.shape = p.copper; c.anchors = { { p.x, p.y } };
                push( std::move( c ) );
            }
        }
        else if( it.kind == MItem::SEGMENT || it.kind == MItem::ARC )
        {
            const PCB_TRACK* t = static_cast<const PCB_TRACK*>( bi );
            const Pt         a = mmOf( t->GetStart() ), b = mmOf( t->GetEnd() );
            const double     w = t->GetWidth() / 1e6;
            MCond            c;
            c.item = &it;
            c.net = t->GetNetCode() > 0 ? t->GetNetname().ToStdString() : std::string();
            c.layers = { LSET::Name( t->GetLayer() ).ToStdString() };
            c.anchors = { a, b };
            c.width = w;

            if( it.kind == MItem::SEGMENT )
            {
                c.kind = MCond::SEGMENT;
                c.shape = mk( Shape::Seg( a, b, w / 2 ) );
            }
            else
            {
                const Pt m = mmOf( static_cast<const PCB_ARC*>( t )->GetMid() );
                c.kind = MCond::ARC;
                c.shape = mk( Shape::Path( WebArcPoints( a, m, b ), w / 2 ) );
            }

            push( std::move( c ) );
        }
        else if( it.kind == MItem::VIA )
        {
            const PCB_VIA* v = static_cast<const PCB_VIA*>( bi );
            const Pt       a = mmOf( v->GetPosition() );
            MCond          c;
            c.kind = MCond::VIA; c.item = &it;
            c.net = v->GetNetCode() > 0 ? v->GetNetname().ToStdString() : std::string();
            c.size = v->GetWidth( F_Cu ) / 1e6;
            c.drill = v->GetDrillValue() / 1e6;

            if( v->GetViaType() == VIATYPE::THROUGH )
            {
                c.layers = copper;
            }
            else
            {
                PCB_LAYER_ID top, bottom;
                v->LayerPair( &top, &bottom );
                const std::string n0 = LSET::Name( top ).ToStdString(), n1 = LSET::Name( bottom ).ToStdString();
                auto              i0 = std::find( copper.begin(), copper.end(), n0 ), i1 = std::find( copper.begin(), copper.end(), n1 );

                if( i0 != copper.end() && i1 != copper.end() )
                    c.layers.assign( std::min( i0, i1 ), std::max( i0, i1 ) + 1 );
                else
                    c.layers = n0 == n1 ? std::vector<std::string>{ n0 } : std::vector<std::string>{ n0, n1 };
            }

            c.shape = mk( Shape::Circle( a[0], a[1], c.size / 2 ) );
            c.anchors = { a };
            push( std::move( c ) );
        }
        else if( it.kind == MItem::ZONE && !it.zone.keepout )
        {
            const ZONE* z = static_cast<const ZONE*>( bi );

            for( PCB_LAYER_ID layer : z->GetLayerSet().Seq() )
            {
                const std::shared_ptr<SHAPE_POLY_SET>& fv = z->GetFilledPolysList( layer );

                if( !fv )
                    continue;

                for( int ii = 0; ii < fv->OutlineCount(); ii++ )
                {
                    std::vector<Pt> pts = ptsOf( fv->COutline( ii ) );

                    if( pts.size() < 3 )
                        continue;

                    MCond c;
                    c.kind = MCond::ZONE; c.item = &it; c.net = it.zone.net;
                    c.layers = { LSET::Name( layer ).ToStdString() };
                    c.shape = mk( Shape::Poly( std::move( pts ) ) );
                    push( std::move( c ) );
                }
            }
        }
    }

    Recluster( D );

    // ---- design settings (drc.ts designSettings / netclassOf, from the project's rules)
    const BOARD_DESIGN_SETTINGS& bds = aBoard->GetDesignSettings();
    MSettings&                   S = D.settings;
    std::shared_ptr<NET_SETTINGS> ns = bds.m_NetSettings;
    std::shared_ptr<NETCLASS>    dflt = ns ? ns->GetDefaultNetclass() : nullptr;

    S.edgeClearance = bds.m_CopperEdgeClearance / 1e6;
    S.minClearance = bds.m_MinClearance / 1e6;
    S.minResolvedSpokes = bds.m_MinResolvedSpokes;
    S.minHoleToHole = bds.m_HoleToHoleMin / 1e6;
    S.holeToHoleIsError = bds.GetSeverity( DRCE_DRILLED_HOLES_TOO_CLOSE ) == RPT_SEVERITY_ERROR;
    S.minTrackWidth = bds.m_TrackMinWidth / 1e6;
    S.minViaDiameter = bds.m_ViasMinSize / 1e6;
    S.minThroughDrill = bds.m_MinThroughDrill / 1e6;
    S.minViaAnnular = bds.m_ViasMinAnnularWidth / 1e6;
    S.hasHoleClearance = true;
    S.holeClearance = bds.m_HoleClearance / 1e6;

    const MNetclass dv = netclassValues( dflt.get() );

    if( dflt )
    {
        S.hasDefault = true;
        S.clearance = dv.hasClearance ? dv.clearance : S.clearance;
        S.trackWidth = dv.hasTrack ? dv.track_width : S.trackWidth;
        S.viaDiameter = dv.hasViaD ? dv.via_diameter : S.viaDiameter;
        S.viaDrill = dv.hasViaDrill ? dv.via_drill : S.viaDrill;
        S.netclasses.push_back( dv );
        S.netclasses.back().isDefault = true;
    }

    if( ns )
    {
        for( const auto& [name, nc] : ns->GetNetclasses() )
        {
            if( nc && nc->GetName() != NETCLASS::Default )
                S.netclasses.push_back( netclassValues( nc.get() ) );
        }
    }

    // every net's effective class, worked out here (NET_SETTINGS caches as it goes: not on the routing thread)
    auto classes = std::make_shared<std::unordered_map<std::string, MNetclass>>();
    MNetclass dfltOut = dv;
    dfltOut.isDefault = true;

    if( ns )
    {
        auto addNet = [&]( const std::string& net )
        {
            if( net.empty() || classes->count( net ) )
                return;

            std::shared_ptr<NETCLASS> nc = ns->GetEffectiveNetClass( wxString::FromUTF8( net ) );
            ( *classes )[net] = nc ? netclassValues( nc.get() ) : dfltOut;
        };

        for( const NETINFO_ITEM* ni : aBoard->GetNetInfo() )
            addNet( ni->GetNetname().ToStdString() );

        for( const auto& [key, net] : nl.nets )
            addNet( key );
    }

    S.netclassOf = [classes, dfltOut]( const std::string& net ) -> MNetclass
    {
        auto it = classes->find( net );
        return it == classes->end() ? dfltOut : it->second;
    };

    // ---- Edge.Cuts (drc.ts edgeShapes, boardOutline): footprints first, as the file lists them
    std::vector<std::vector<Pt>> chains;

    auto takeEdge = [&]( const PCB_SHAPE* s )
    {
        const double r = std::max( 0, s->GetWidth() ) / 1e6 / 2;
        const size_t before = chains.size();
        WebShapeChain( s, 48, chains );

        for( size_t i = before; i < chains.size(); i++ )
        {
            if( s->GetShape() == SHAPE_T::SEGMENT && chains[i].size() == 2 )
                D.edgeShapes.push_back( mk( Shape::Seg( chains[i][0], chains[i][1], r ) ) );
            else
                D.edgeShapes.push_back( mk( Shape::Path( chains[i], r ) ) );
        }
    };

    for( const FOOTPRINT* fp : aBoard->Footprints() )
    {
        for( const BOARD_ITEM* g : fp->GraphicalItems() )
        {
            if( g->Type() == PCB_SHAPE_T && g->GetLayer() == Edge_Cuts )
                takeEdge( static_cast<const PCB_SHAPE*>( g ) );
        }
    }

    for( const BOARD_ITEM* g : aBoard->Drawings() )
    {
        if( g->Type() == PCB_SHAPE_T && g->GetLayer() == Edge_Cuts )
            takeEdge( static_cast<const PCB_SHAPE*>( g ) );
    }

    if( !chains.empty() )
    {
        double bestA = 0;

        for( const std::vector<Pt>& l : WebChainLoops( chains, 0.01 ) )
        {
            double a = 0;

            for( size_t i = 0; i < l.size(); i++ )
            {
                const Pt &p = l[i], &q = l[( i + 1 ) % l.size()];
                a += p[0] * q[1] - q[0] * p[1];
            }

            a = std::abs( a / 2 );

            if( a > bestA )
            {
                bestA = a;
                D.outline = l;
                D.hasOutline = true;
            }
        }
    }

    // ---- keep-out layers (canvas/keepout-layer.ts keepoutShapes)
    std::map<PCB_LAYER_ID, std::vector<std::string>> koLayers;

    for( PCB_LAYER_ID l : LSET( aBoard->GetEnabledLayers() & ~LSET::AllCuMask() ).Seq() )
    {
        const std::string canonical = LSET::Name( l ).ToStdString(), user = aBoard->GetLayerName( l ).ToStdString();

        if( user == canonical )
            continue;

        if( auto t = keepoutTargets( user, copper ); t && !t->empty() )
            koLayers[l] = *t;
    }

    if( !koLayers.empty() )
    {
        auto take = [&]( const BOARD_ITEM* g )
        {
            if( g->Type() != PCB_SHAPE_T || !koLayers.count( g->GetLayer() ) )
                return;

            for( std::vector<Pt>& poly : keepoutPolys( static_cast<const PCB_SHAPE*>( g ) ) )
                D.keepoutShapes.push_back( { std::move( poly ), koLayers[g->GetLayer()] } );
        };

        for( const FOOTPRINT* fp : aBoard->Footprints() )
        {
            for( const BOARD_ITEM* g : fp->GraphicalItems() )
                take( g );
        }

        for( const BOARD_ITEM* g : aBoard->Drawings() )
            take( g );
    }

    // ---- graphic shapes on copper (route.ts copperShapes): the board's, and footprints' but for net ties
    {
        auto take = [&]( const BOARD_ITEM* g )
        {
            if( g->Type() != PCB_SHAPE_T || !IsCopperLayer( g->GetLayer() ) )
                return;

            const std::string layer = LSET::Name( g->GetLayer() ).ToStdString();

            if( std::find( copper.begin(), copper.end(), layer ) == copper.end() )
                return;

            const PCB_SHAPE*             sh = static_cast<const PCB_SHAPE*>( g );
            std::vector<std::vector<Pt>> polys = copperPolys( sh );

            if( polys.empty() )
                return;

            for( std::vector<Pt>& q : polys )
            {
                for( Pt& p : q )
                    p = { r6( p[0] ), r6( p[1] ) };
            }

            D.copperShapes.push_back( { layer, sh->GetNetCode() > 0 ? sh->GetNetname().ToStdString() : std::string(), std::move( polys ) } );
        };

        for( const FOOTPRINT* fp : aBoard->Footprints() )
        {
            if( fp->IsNetTie() )
                continue;

            for( const BOARD_ITEM* g : fp->GraphicalItems() )
                take( g );
        }

        for( const BOARD_ITEM* g : aBoard->Drawings() )
            take( g );

        SortCopperShapes( D.copperShapes, copper );
    }

    // ---- text on copper (route.ts copperTexts): board texts, text boxes and footprint texts / fields that are shown,
    // each by its box (PCB_TEXT::GetBoundingBox = EDA_TEXT::GetTextBox turned with the text), rounded outward to whole
    // micrometres so the two engines' last-digit differences cannot move a box, sorted by layer and position
    {
        auto take = [&]( const BOARD_ITEM* aItem, bool aBoardLevel )
        {
            const KICAD_T t = aItem->Type();

            if( t != PCB_TEXT_T && t != PCB_FIELD_T && !( aBoardLevel && t == PCB_TEXTBOX_T ) )
                return;

            if( !IsCopperLayer( aItem->GetLayer() ) )
                return;

            if( t != PCB_TEXTBOX_T && !static_cast<const PCB_TEXT*>( aItem )->IsVisible() )
                return;

            const std::string layer = LSET::Name( aItem->GetLayer() ).ToStdString();

            if( std::find( copper.begin(), copper.end(), layer ) == copper.end() )
                return;

            const BOX2I b = aItem->GetBoundingBox();
            D.copperText.push_back( { layer, TextBoxMicrons( { b.GetLeft() / 1e6, b.GetTop() / 1e6, b.GetRight() / 1e6, b.GetBottom() / 1e6 } ) } );
        };

        for( const BOARD_ITEM* g : aBoard->Drawings() )
            take( g, true );

        for( const FOOTPRINT* fp : aBoard->Footprints() )
        {
            for( const PCB_FIELD* f : fp->GetFields() )
                take( f, false );

            for( const BOARD_ITEM* g : fp->GraphicalItems() )
                take( g, false );
        }

        SortCopperText( D.copperText, copper );
    }

    // ---- the stackup (router/impedance.ts stackupOf)
    if( std::unique_ptr<PHYSICS> phys = ReadBoard( aBoard ) )
    {
        D.stackup = StackupOf( *phys );

        // a dielectric is named as the file names it ("dielectric <id>", one name for all its sublayers)
        if( !phys->stack.assumed )
        {
            std::vector<std::string> names;

            for( const BOARD_STACKUP_ITEM* it : aBoard->GetDesignSettings().GetStackupDescriptor().GetList() )
            {
                if( it->GetType() == BS_ITEM_TYPE_DIELECTRIC )
                    names.push_back( "dielectric " + std::to_string( it->GetDielectricLayerId() ) );
            }

            size_t k = 0;

            for( STACKUP_LAYER& l : D.stackup.layers )
            {
                if( !l.copper && k < names.size() )
                    l.name = names[k++];
            }
        }
    }

    return doc;
}

} // namespace AR
} // namespace ANALYSIS
