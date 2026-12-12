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

#include "sketch_route.h"
#include <lset.h>
#include <pcb_text.h>
#include <pcb_field.h>
#include <pcb_textbox.h>

#include <algorithm>
#include <cmath>
#include <limits>
#include <map>
#include <queue>
#include <set>

#include <board.h>
#include <footprint.h>
#include <netinfo.h>
#include <pad.h>
#include <pcb_track.h>
#include <string_utils.h>

#include "autoplace.h"
#include "autoroute/ar_model.h"
#include "autoroute/ar_router.h"

namespace ANALYSIS
{

using json = nlohmann::json;
using AR::Box;
using AR::MCluster;
using AR::MCond;
using AR::MDoc;
using AR::MItem;
using AR::MNet;
using AR::Pt;
using AR::Shape;
using AR::ShapeP;

namespace
{

const double EPS = 1e-6;
const double SQRT2 = 1.4142135623730951;

Pt     add( const Pt& a, const Pt& b ) { return { a[0] + b[0], a[1] + b[1] }; }
Pt     sub( const Pt& a, const Pt& b ) { return { a[0] - b[0], a[1] - b[1] }; }
Pt     mul( const Pt& a, double k ) { return { a[0] * k, a[1] * k }; }
double dot( const Pt& a, const Pt& b ) { return a[0] * b[0] + a[1] * b[1]; }
double len( const Pt& a ) { return std::hypot( a[0], a[1] ); }
double dist( const Pt& a, const Pt& b ) { return std::hypot( a[0] - b[0], a[1] - b[1] ); }
Pt     perp( const Pt& d ) { return { -d[1], d[0] }; }
double nm( double v ) { return std::round( v * 1e6 ) / 1e6; }

Pt unit( const Pt& a )
{
    const double l = len( a );
    return l > 1e-12 ? Pt{ a[0] / l, a[1] / l } : Pt{ 1, 0 };
}

double distPointSeg( const Pt& p, const Pt& a, const Pt& b )
{
    return AR::distSeg( p[0], p[1], a[0], a[1], b[0], b[1] );
}

std::vector<Pt> pathOf( const json& j )
{
    std::vector<Pt> out;

    if( !j.is_array() )
        return out;

    for( const json& p : j )
    {
        if( p.is_array() && p.size() >= 2 && p[0].is_number() && p[1].is_number() )
        {
            const Pt q{ p[0].get<double>(), p[1].get<double>() };

            if( out.empty() || dist( out.back(), q ) > 1e-6 )
                out.push_back( q );
        }
    }

    return out;
}

/// Douglas-Peucker: a freehand stroke's hundreds of points down to the corners that matter.
void simplifyInto( const std::vector<Pt>& p, size_t a, size_t b, double tol, std::vector<Pt>& out )
{
    double worst = 0;
    size_t at = a;

    for( size_t i = a + 1; i < b; i++ )
    {
        const double d = distPointSeg( p[i], p[a], p[b] );

        if( d > worst )
        {
            worst = d;
            at = i;
        }
    }

    if( worst > tol )
    {
        simplifyInto( p, a, at, tol, out );
        simplifyInto( p, at, b, tol, out );
    }
    else
    {
        out.push_back( p[b] );
    }
}

std::vector<Pt> simplify( const std::vector<Pt>& p, double tol )
{
    if( p.size() < 3 )
        return p;

    std::vector<Pt> out{ p[0] };
    simplifyInto( p, 0, p.size() - 1, tol, out );
    return out;
}

double pathLength( const std::vector<Pt>& p )
{
    double l = 0;

    for( size_t i = 1; i < p.size(); i++ )
        l += dist( p[i - 1], p[i] );

    return l;
}

std::string bare( const std::string& n )
{
    return !n.empty() && n[0] == '/' ? n.substr( 1 ) : n;
}

bool has( const std::vector<std::string>& v, const std::string& s )
{
    return std::find( v.begin(), v.end(), s ) != v.end();
}

// ---------------------------------------------------------------- what a track must keep clear of

struct OBST
{
    enum KIND { COPPER, HOLE, EDGE, KEEPOUT };

    KIND        kind = COPPER;
    ShapeP      shape;
    std::string net;
    Box         bbox{};
};

struct LAID
{
    Shape       shape;
    std::string net;
    Box         bbox{};
};

struct RULES
{
    const MDoc*                   doc = nullptr;
    std::string                   layer;
    std::vector<OBST>             obst;
    std::vector<LAID>             laid;
    std::map<std::string, double> clr;

    double clearance( const std::string& aNet )
    {
        auto it = clr.find( aNet );

        if( it != clr.end() )
            return it->second;

        const double c = std::max( doc->settings.netClearance( aNet ), doc->settings.minClearance );
        clr[aNet] = c;
        return c;
    }

    double need( const std::string& aNet, const OBST& o )
    {
        switch( o.kind )
        {
        case OBST::EDGE: return doc->settings.edgeClearance;
        case OBST::KEEPOUT: return 1e-4;
        case OBST::HOLE: return doc->settings.hasHoleClearance ? doc->settings.holeClearance : clearance( aNet );
        default: return std::max( clearance( aNet ), clearance( o.net ) );
        }
    }

    /// Whether a track segment of this net may lie here: clear of the board's copper, holes, edges and keep-outs, and
    /// of what this run has laid for other nets.
    bool clear( const Pt& a, const Pt& b, double w, const std::string& aNet )
    {
        if( doc->hasOutline && doc->outline.size() >= 3
            && ( !AR::pointInPoly( doc->outline, a[0], a[1] ) || !AR::pointInPoly( doc->outline, b[0], b[1] ) ) )
        {
            return false;
        }

        const Shape  seg = Shape::Seg( a, b, w / 2 );
        const double reachMax = w / 2 + 2.0;
        const Box    bb{ std::min( a[0], b[0] ) - reachMax, std::min( a[1], b[1] ) - reachMax, std::max( a[0], b[0] ) + reachMax,
                         std::max( a[1], b[1] ) + reachMax };

        for( const OBST& o : obst )
        {
            if( o.kind == OBST::COPPER && o.net == aNet && !aNet.empty() )
                continue;

            if( o.bbox[0] > bb[2] || o.bbox[2] < bb[0] || o.bbox[1] > bb[3] || o.bbox[3] < bb[1] )
                continue;

            if( AR::shapeGap( seg, *o.shape ) < need( aNet, o ) - EPS )
                return false;
        }

        for( const LAID& l : laid )
        {
            if( l.net == aNet )
                continue;

            if( l.bbox[0] > bb[2] || l.bbox[2] < bb[0] || l.bbox[1] > bb[3] || l.bbox[3] < bb[1] )
                continue;

            if( AR::shapeGap( seg, l.shape ) < std::max( clearance( aNet ), clearance( l.net ) ) - EPS )
                return false;
        }

        return true;
    }

    bool clearPath( const std::vector<Pt>& p, double w, const std::string& aNet )
    {
        for( size_t i = 1; i < p.size(); i++ )
        {
            if( dist( p[i - 1], p[i] ) > 1e-9 && !clear( p[i - 1], p[i], w, aNet ) )
                return false;
        }

        return true;
    }

    void lay( const std::vector<Pt>& p, double w, const std::string& aNet )
    {
        for( size_t i = 1; i < p.size(); i++ )
        {
            if( dist( p[i - 1], p[i] ) <= 1e-9 )
                continue;

            LAID l;
            l.shape = Shape::Seg( p[i - 1], p[i], w / 2 );
            l.net = aNet;
            l.bbox = AR::shapeBBox( l.shape );
            laid.push_back( std::move( l ) );
        }
    }
};

/// Everything on the layer a new track answers to.  Pours are left out: a pour makes way for a track when it refills.
void readObstacles( const MDoc& D, const std::string& aLayer, RULES& R )
{
    R.doc = &D;
    R.layer = aLayer;

    auto push = [&]( OBST::KIND k, ShapeP s, const std::string& net )
    {
        if( !s )
            return;

        OBST o;
        o.kind = k;
        o.shape = std::move( s );
        o.net = net;
        o.bbox = AR::shapeBBox( *o.shape );
        R.obst.push_back( std::move( o ) );
    };

    for( const MCond& c : D.netlist.conductors )
    {
        if( c.kind != MCond::ZONE && has( c.layers, aLayer ) )
            push( OBST::COPPER, c.shape, c.net );
    }

    for( const MItem& it : D.items )
    {
        if( it.kind == MItem::FOOTPRINT )
        {
            for( const AR::MPad& p : it.pads )
            {
                if( p.type == "np_thru_hole" && !p.drill.empty() )
                {
                    const double w = p.drill[0], h = p.drill.size() > 1 ? p.drill[1] : p.drill[0];
                    push( OBST::HOLE, AR::roundPadShape( p.x, p.y, w, h, p.rot ), std::string() );
                }
            }
        }
        else if( it.kind == MItem::ZONE && it.zone.keepout && it.zone.noTracks
                 && ( it.zone.layers.empty() || has( it.zone.layers, aLayer ) ) )
        {
            for( const std::vector<Pt>& poly : it.zone.polygons )
                push( OBST::KEEPOUT, AR::mk( Shape::Poly( poly, true ) ), std::string() );
        }
    }

    for( const AR::MKeepoutShape& k : D.keepoutShapes )
    {
        if( k.pts.size() >= 3 && ( k.layers.empty() || has( k.layers, aLayer ) ) )
            push( OBST::KEEPOUT, AR::mk( Shape::Poly( k.pts, true ) ), std::string() );
    }

    for( const ShapeP& e : D.edgeShapes )
        push( OBST::EDGE, e, std::string() );
}

// ---------------------------------------------------------------- the nets and their ends

struct MEMBER
{
    std::string              net;
    double                   width = 0.2, clr = 0.2;
    Pt                       a{}, b{};              ///< the two ends of the connection to make (pad or track ends)
    bool                     aOnLayer = true, bOnLayer = true;
    double                   off = 0;               ///< the lane's offset across the bundle
    std::vector<Pt>          lane;                  ///< the lane as laid (with its joins), empty when it has no body
    bool                     body = false;
    std::string              start = "open", end = "open";   ///< "direct" (a jog), "routed" (the autorouter) or "open"
    std::string              reason;
    int                      clusters = 0;
};

struct NET_ENDS
{
    bool   ok = false;
    Pt     a{}, b{};
    double cost = 0;
    std::vector<std::string> aLayers, bLayers;
    int    clusters = 0;
    bool   poured = false;
    bool   open = false;   ///< no far end: the lane stops at the end of the path
};

/// The open connection of a net that the sketch means: an end in one island of the net nearest the sketch's start
/// and an end in another nearest its end.
NET_ENDS endsOf( const MNet& aNet, const Pt& S, const Pt& E )
{
    NET_ENDS out;
    out.clusters = (int) aNet.clusters.size();

    struct NEAR_PT
    {
        double d = std::numeric_limits<double>::infinity();
        Pt     p{};
        const MCond* c = nullptr;
    };

    std::vector<NEAR_PT> ns( aNet.clusters.size() ), ne( aNet.clusters.size() );

    for( size_t i = 0; i < aNet.clusters.size(); i++ )
    {
        for( const MCond* c : aNet.clusters[i]->items )
        {
            if( c->kind == MCond::ZONE )
            {
                out.poured = true;
                continue;
            }

            for( const Pt& p : c->anchors )
            {
                const double ds = dist( p, S ), de = dist( p, E );

                if( ds < ns[i].d )
                    ns[i] = { ds, p, c };

                if( de < ne[i].d )
                    ne[i] = { de, p, c };
            }
        }
    }

    double best = std::numeric_limits<double>::infinity();

    for( size_t i = 0; i < ns.size(); i++ )
    {
        for( size_t j = 0; j < ne.size(); j++ )
        {
            if( i == j || !ns[i].c || !ne[j].c )
                continue;

            const double v = ns[i].d + ne[j].d;

            if( v < best )
            {
                best = v;
                out.ok = true;
                out.a = ns[i].p;
                out.b = ne[j].p;
                out.aLayers = ns[i].c->layers;
                out.bLayers = ne[j].c->layers;
                out.cost = v;
            }
        }
    }

    return out;
}

// ---------------------------------------------------------------- the centre line

/// The centre line of the bundle: an octilinear path from the sketch's start to its end that stays within aCorridor
/// of the sketch and keeps aHalf (the bundle's half width plus clearance) from every obstacle, except near the two
/// ends where the lanes have not gathered yet and only a single track's room (aThin) is asked for.  Runs between two
/// bends are at least aMinRun long, so the inner lanes of a corner keep their length.  Empty when there is no way.
std::vector<Pt> centreLine( const std::vector<Pt>& aSketch, const RULES& R, const std::set<std::string>& aOwn, double aHalf,
                            double aThin, double aEndS, double aEndE, double aCorridor, double aMinRun )
{
    const Pt S = aSketch.front(), E = aSketch.back();
    double   g = std::clamp( aMinRun / 6, 0.1, 0.3 );
    double   x0 = S[0], y0 = S[1], x1 = S[0], y1 = S[1];

    for( const Pt& p : aSketch )
    {
        x0 = std::min( x0, p[0] );
        y0 = std::min( y0, p[1] );
        x1 = std::max( x1, p[0] );
        y1 = std::max( y1, p[1] );
    }

    x0 -= aCorridor + g; y0 -= aCorridor + g; x1 += aCorridor + g; y1 += aCorridor + g;

    while( ( ( x1 - x0 ) / g ) * ( ( y1 - y0 ) / g ) > 2.5e6 )
        g *= 1.25;

    // the grid passes through the sketch's start
    const int ix0 = (int) std::floor( ( x0 - S[0] ) / g ), iy0 = (int) std::floor( ( y0 - S[1] ) / g );
    const int W = (int) std::ceil( ( x1 - S[0] ) / g ) - ix0 + 1, H = (int) std::ceil( ( y1 - S[1] ) / g ) - iy0 + 1;
    const int minRun = std::max( 1, (int) std::ceil( aMinRun / g ) );

    auto cx = [&]( int ix ) { return S[0] + ( ix + ix0 ) * g; };
    auto cy = [&]( int iy ) { return S[1] + ( iy + iy0 ) * g; };

    // 0 free, 1 outside the corridor or blocked
    std::vector<unsigned char> block( (size_t) W * H, 0 );
    std::vector<float>         away( (size_t) W * H, 0 );

    for( int iy = 0; iy < H; iy++ )
    {
        for( int ix = 0; ix < W; ix++ )
        {
            const Pt p{ cx( ix ), cy( iy ) };
            double   d = std::numeric_limits<double>::infinity();

            for( size_t k = 1; k < aSketch.size(); k++ )
                d = std::min( d, distPointSeg( p, aSketch[k - 1], aSketch[k] ) );

            away[(size_t) iy * W + ix] = (float) d;

            if( d > aCorridor )
                block[(size_t) iy * W + ix] = 1;
        }
    }

    for( const OBST& o : R.obst )
    {
        if( o.kind == OBST::COPPER && aOwn.count( o.net ) )
            continue;

        const double extra = o.kind == OBST::EDGE ? R.doc->settings.edgeClearance : 0;
        const double wide = aHalf + extra, thin = aThin + extra;
        const int    ax = std::max( 0, (int) std::floor( ( o.bbox[0] - wide - S[0] ) / g ) - ix0 );
        const int    bx = std::min( W - 1, (int) std::ceil( ( o.bbox[2] + wide - S[0] ) / g ) - ix0 );
        const int    ay = std::max( 0, (int) std::floor( ( o.bbox[1] - wide - S[1] ) / g ) - iy0 );
        const int    by = std::min( H - 1, (int) std::ceil( ( o.bbox[3] + wide - S[1] ) / g ) - iy0 );

        for( int iy = ay; iy <= by; iy++ )
        {
            for( int ix = ax; ix <= bx; ix++ )
            {
                unsigned char& b = block[(size_t) iy * W + ix];

                if( b )
                    continue;

                const Pt     p{ cx( ix ), cy( iy ) };
                const double gap = AR::shapeGap( Shape::Circle( p[0], p[1], 0 ), *o.shape );

                if( gap >= wide )
                    continue;

                const bool nearEnd = dist( p, S ) <= aEndS || dist( p, E ) <= aEndE;

                if( !nearEnd || gap < thin )
                    b = 1;
            }
        }
    }

    auto freeNear = [&]( const Pt& p, int& ox, int& oy )
    {
        const int px = (int) std::lround( ( p[0] - S[0] ) / g ) - ix0, py = (int) std::lround( ( p[1] - S[1] ) / g ) - iy0;
        const int reach = (int) std::ceil( 2.0 / g );

        for( int r = 0; r <= reach; r++ )
        {
            double bestD = std::numeric_limits<double>::infinity();

            for( int dy = -r; dy <= r; dy++ )
            {
                for( int dx = -r; dx <= r; dx++ )
                {
                    if( std::max( std::abs( dx ), std::abs( dy ) ) != r )
                        continue;

                    const int x = px + dx, y = py + dy;

                    if( x < 0 || y < 0 || x >= W || y >= H || block[(size_t) y * W + x] )
                        continue;

                    const double d = std::hypot( dx, dy );

                    if( d < bestD )
                    {
                        bestD = d;
                        ox = x;
                        oy = y;
                    }
                }
            }

            if( bestD < std::numeric_limits<double>::infinity() )
                return true;
        }

        return false;
    };

    int sx = 0, sy = 0, ex = 0, ey = 0;

    if( !freeNear( S, sx, sy ) || !freeNear( E, ex, ey ) )
        return {};

    static const int DX[8] = { 1, 1, 0, -1, -1, -1, 0, 1 }, DY[8] = { 0, 1, 1, 1, 0, -1, -1, -1 };
    const double     BEND = 0.8;
    const size_t     N = (size_t) W * H * 9;
    std::vector<float> cost( N, std::numeric_limits<float>::infinity() );
    std::vector<int>   from( N, -1 );

    auto key = [&]( int ix, int iy, int d ) { return ( (size_t) iy * W + ix ) * 9 + d; };
    auto heur = [&]( int ix, int iy )
    {
        const int dx = std::abs( ix - ex ), dy = std::abs( iy - ey );
        return g * ( std::max( dx, dy ) + ( SQRT2 - 1 ) * std::min( dx, dy ) );
    };
    auto stepCost = [&]( int ix, int iy, int d )
    {
        const double a = away[(size_t) iy * W + ix] / aCorridor;
        return g * ( d % 2 ? SQRT2 : 1.0 ) * ( 1.0 + 2.0 * a * a );
    };

    using QE = std::pair<float, size_t>;
    std::priority_queue<QE, std::vector<QE>, std::greater<QE>> open;
    const size_t start = key( sx, sy, 8 );
    cost[start] = 0;
    open.push( { (float) heur( sx, sy ), start } );
    size_t goal = N;

    while( !open.empty() )
    {
        const auto [f, k] = open.top();
        open.pop();
        const int    d = (int) ( k % 9 );
        const size_t cell = k / 9;
        const int    ix = (int) ( cell % W ), iy = (int) ( cell / W );
        const float  c = cost[k];

        if( f > c + heur( ix, iy ) + 1e-4 )
            continue;

        if( ix == ex && iy == ey )
        {
            goal = k;
            break;
        }

        for( int nd = 0; nd < 8; nd++ )
        {
            int turn = 0;

            if( d != 8 )
            {
                turn = std::abs( nd - d );
                turn = std::min( turn, 8 - turn );

                if( turn > 1 )
                    continue;   // never a right angle or sharper
            }

            // a new direction runs at least the minimum length at once; straight on goes cell by cell
            const int steps = ( d == 8 || turn ) ? minRun : 1;
            int       x = ix, y = iy;
            double    extra = turn ? BEND : 0;
            bool      ok = true;

            for( int s = 0; s < steps; s++ )
            {
                x += DX[nd];
                y += DY[nd];

                if( x < 0 || y < 0 || x >= W || y >= H || block[(size_t) y * W + x] )
                {
                    ok = false;
                    break;
                }

                extra += stepCost( x, y, nd );

                if( x == ex && y == ey )
                    break;   // a run that reaches the end stops there
            }

            if( !ok )
                continue;

            const size_t nk = key( x, y, nd );
            const float  nc = c + (float) extra;

            if( nc < cost[nk] - 1e-6f )
            {
                cost[nk] = nc;
                from[nk] = (int) k;
                open.push( { nc + (float) heur( x, y ), nk } );
            }
        }
    }

    if( goal == N )
        return {};

    std::vector<Pt> cells;

    for( size_t k = goal;; k = (size_t) from[k] )
    {
        const size_t cell = k / 9;
        cells.push_back( { cx( (int) ( cell % W ) ), cy( (int) ( cell / W ) ) } );

        if( from[k] < 0 )
            break;
    }

    std::reverse( cells.begin(), cells.end() );

    // only the corners
    std::vector<Pt> out;

    for( const Pt& p : cells )
    {
        if( out.size() >= 2 )
        {
            const Pt a = sub( out.back(), out[out.size() - 2] ), b = sub( p, out.back() );

            if( std::abs( a[0] * b[1] - a[1] * b[0] ) < 1e-9 && dot( a, b ) > 0 )
            {
                out.back() = p;
                continue;
            }
        }

        if( out.empty() || dist( out.back(), p ) > 1e-9 )
            out.push_back( p );
    }

    return out;
}

/// The line at aOff to the side of the path (along perp() of each run), corners mitred.  A run that an inner lane
/// has no room for is dropped and its neighbours meet instead.  Empty when the lane cannot be drawn.
std::vector<Pt> offsetPath( const std::vector<Pt>& c, double aOff )
{
    struct LINE
    {
        Pt p{}, d{};
    };

    std::vector<LINE> lines;

    for( size_t i = 1; i < c.size(); i++ )
    {
        const Pt d = unit( sub( c[i], c[i - 1] ) );
        lines.push_back( { add( c[i - 1], mul( perp( d ), aOff ) ), d } );
    }

    if( lines.empty() )
        return {};

    const Pt first = lines.front().p;
    const Pt last = add( c.back(), mul( perp( lines.back().d ), aOff ) );

    auto meet = []( const LINE& a, const LINE& b, Pt& out )
    {
        const double den = a.d[0] * b.d[1] - a.d[1] * b.d[0];

        if( std::abs( den ) < 1e-9 )
            return false;

        const Pt     w = sub( b.p, a.p );
        const double t = ( w[0] * b.d[1] - w[1] * b.d[0] ) / den;
        out = add( a.p, mul( a.d, t ) );
        return true;
    };

    for( int guard = 0; guard < 64; guard++ )
    {
        std::vector<Pt> pts{ first };
        int             drop = -1;

        for( size_t i = 1; i < lines.size() && drop < 0; i++ )
        {
            Pt q{};

            if( meet( lines[i - 1], lines[i], q ) )
            {
                pts.push_back( q );
                continue;
            }

            // two parallel runs left side by side after the one between them was dropped: on one line they are one
            // run, apart there is no lane here
            if( std::abs( dot( sub( lines[i].p, lines[i - 1].p ), perp( lines[i].d ) ) ) > 1e-6 )
                return {};

            drop = (int) i;
        }

        if( drop < 0 )
        {
            pts.push_back( last );

            // a run the corners have eaten up runs backwards: drop it (never the first or the last, the ends join there)
            for( size_t i = 0; i < lines.size(); i++ )
            {
                if( dot( sub( pts[i + 1], pts[i] ), lines[i].d ) >= 0.02 )
                    continue;

                if( i == 0 || i + 1 == lines.size() )
                    return {};

                drop = (int) i;
                break;
            }
        }

        if( drop >= 0 )
        {
            lines.erase( lines.begin() + drop );
            continue;
        }

        // 90 degrees or sharper where a dropped run left its neighbours meeting: not a lane we lay
        for( size_t i = 1; i + 1 < pts.size(); i++ )
        {
            if( dot( unit( sub( pts[i], pts[i - 1] ) ), unit( sub( pts[i + 1], pts[i] ) ) ) < 0.5 )
                return {};
        }

        return pts;
    }

    return {};
}

// ---------------------------------------------------------------- joining the pads to the lanes

struct JOIN
{
    bool            ok = false;
    double          T = 0;       ///< where the lane begins, along the frame's direction from its origin
    std::vector<Pt> pts;         ///< from the pad to the lane's first point (the last one is the lane's start)
};

/// A pad at aPad joins the lane that runs along d at lateral position aLaneU (frame: origin O, direction d into the
/// bundle, lateral axis n): straight along d, then one 45 degree jog onto the lane.  The lane then runs to aNext (its
/// first corner, or its far end).  The jog is tried further and further along until it clears.
JOIN joinPad( RULES& R, const MEMBER& m, const Pt& aPad, const Pt& O, const Pt& d, const Pt& n, double aLaneU, double aTmax,
              const Pt& aNext, double aStep )
{
    JOIN         out;
    const double t = dot( sub( aPad, O ), d ), u = dot( sub( aPad, O ), n );
    const double lat = aLaneU - u, tmin = t + std::abs( lat );
    const double stub = std::max( 0.3, m.width );

    if( tmin > aTmax + 1e-9 )
        return out;

    std::vector<double> tries;

    if( std::abs( lat ) < 1e-6 )
    {
        tries.push_back( tmin );
    }
    else
    {
        for( int k = 0; k < 40; k++ )
        {
            const double T = tmin + stub + k * aStep;

            if( T > aTmax )
                break;

            tries.push_back( T );
        }

        tries.push_back( tmin );
    }

    for( double T : tries )
    {
        std::vector<Pt> pts{ aPad };
        const Pt        jog = add( aPad, mul( d, T - tmin ) );
        const Pt        on = add( add( O, mul( d, T ) ), mul( n, aLaneU ) );

        if( dist( jog, aPad ) > 1e-9 )
            pts.push_back( jog );

        if( dist( on, pts.back() ) > 1e-9 )
            pts.push_back( on );

        std::vector<Pt> all = pts;

        if( dot( sub( aNext, on ), d ) < 0.02 )
            continue;   // the lane's first run is used up

        all.push_back( aNext );

        if( R.clearPath( all, m.width, m.net ) )
        {
            out.ok = true;
            out.T = T;
            out.pts = pts;
            return out;
        }
    }

    return out;
}

json segItem( const Pt& a, const Pt& b, double w, const std::string& layer, const std::string& net, int conn )
{
    return { { "kind", "segment" }, { "x1", nm( a[0] ) }, { "y1", nm( a[1] ) }, { "x2", nm( b[0] ) }, { "y2", nm( b[1] ) },
             { "width", w }, { "layer", layer }, { "netName", net }, { "conn", conn } };
}

std::vector<Pt> tidy( const std::vector<Pt>& p )
{
    std::vector<Pt> out;

    for( const Pt& q : p )
    {
        if( !out.empty() && dist( out.back(), q ) < 1e-7 )
            continue;

        if( out.size() >= 2 )
        {
            const Pt a = sub( out.back(), out[out.size() - 2] ), b = sub( q, out.back() );

            if( std::abs( a[0] * b[1] - a[1] * b[0] ) < 1e-9 * std::max( 1.0, len( a ) * len( b ) ) && dot( a, b ) > 0 )
            {
                out.back() = q;
                continue;
            }
        }

        out.push_back( q );
    }

    return out;
}

} // namespace


json SketchRouteJson( const BOARD* aBoard, const json& aRequest )
{
    return SketchRouteWith( aBoard, aRequest, {} );
}


json SketchRouteWith( const BOARD* aBoard, const json& aRequest, const std::vector<const PCB_TRACK*>& aBase )
{
    std::vector<Pt> raw = pathOf( aRequest.value( "path", json::array() ) );
    const bool      info = aRequest.value( "info", false );
    // "open_end": the lanes stop side by side at the end of the path instead of joining pads there (a group of
    // tracks that follows the cursor).  "auto" joins when the nets' far ends lie at the end of the path.
    bool            openEnd = aRequest.contains( "open_end" ) && aRequest["open_end"].is_boolean() && aRequest["open_end"].get<bool>();
    const bool      openAuto = aRequest.contains( "open_end" ) && aRequest["open_end"].is_string()
                               && aRequest["open_end"].get<std::string>() == "auto";

    // (an open ended group starts at its pads: one point, where it has got to, is a path)
    if( raw.size() < ( openEnd || openAuto ? 1u : 2u ) && !info )
        return { { "error", "The sketch needs at least two points." } };

    std::unique_ptr<MDoc> docp = AR::ReadModel( aBoard, aBase );
    const MDoc&           D = *docp;
    const std::vector<std::string> copper = D.copper.empty() ? std::vector<std::string>{ "F.Cu", "B.Cu" } : D.copper;
    const Pt S0 = raw.empty() ? Pt{ 0, 0 } : raw.front(), E0 = raw.empty() ? Pt{ 0, 0 } : raw.back();
    json     notes = json::array();
    json     failed = json::array();

    // ---- the nets
    std::vector<std::string> asked;
    const bool               given = aRequest.contains( "nets" ) && aRequest["nets"].is_array() && !aRequest["nets"].empty();

    if( given )
    {
        for( const json& n : aRequest["nets"] )
        {
            if( n.is_string() )
                asked.push_back( n.get<std::string>() );
        }
    }

    const double        reach = std::max( 0.1, aRequest.value( "reach", 3.0 ) );
    std::vector<MEMBER> members;

    // "ends": { net: [[x, y], [x, y]] } names the connection of a net to make (its two ends), where the caller
    // knows it; otherwise it is the one whose ends lie nearest the ends of the path
    const json pinned = aRequest.contains( "ends" ) && aRequest["ends"].is_object() ? aRequest["ends"] : json::object();

    const json starts = aRequest.contains( "from" ) && aRequest["from"].is_object() ? aRequest["from"] : json::object();

    auto endsFor = [&]( const MNet& net ) -> NET_ENDS
    {
        Pt S = S0, E = E0;

        if( auto it = pinned.find( net.key ); it != pinned.end() )
        {
            const std::vector<Pt> two = pathOf( *it );

            if( two.size() == 2 )
            {
                S = two[0];
                E = two[1];
            }
        }

        // "from": { net: [[x, y], ...] } names where the net may start (the ends of a selected track, a selected
        // pad): the one that is free (nothing else of the net ends there) wins, then the one nearest the path's end
        if( auto it = starts.find( net.key ); it != starts.end() )
        {
            double bestKey = std::numeric_limits<double>::infinity();

            for( const Pt& q : pathOf( *it ) )
            {
                int          touching = 0;
                bool         onPad = false, on = false;
                const Shape  dot = Shape::Circle( q[0], q[1], 0 );

                for( const MCluster* cl : net.clusters )
                {
                    for( const MCond* c : cl->items )
                    {
                        if( c->kind == MCond::ZONE || !c->shape || AR::shapeGap( dot, *c->shape ) > 2e-3 )
                            continue;

                        touching++;
                        on = true;
                        onPad = onPad || c->kind == MCond::PAD;
                    }
                }

                if( !on )
                    continue;

                const double key = ( touching <= 1 || onPad ? 0.0 : 1e6 ) + dist( q, E0 );

                if( key < bestKey )
                {
                    bestKey = key;
                    S = q;
                }
            }
        }

        NET_ENDS e = endsOf( net, S, E );

        if( openEnd || ( openAuto && !e.ok ) )
        {
            // an open end needs only where the net starts: its copper nearest the start
            NET_ENDS o;
            double   best = std::numeric_limits<double>::infinity();

            for( const MCluster* cl : net.clusters )
            {
                for( const MCond* c : cl->items )
                {
                    if( c->kind == MCond::ZONE )
                        continue;

                    for( const Pt& p : c->anchors )
                    {
                        if( dist( p, S ) < best )
                        {
                            best = dist( p, S );
                            o.a = p;
                            o.aLayers = c->layers;
                            o.ok = true;
                        }
                    }
                }
            }

            o.b = E0;
            o.bLayers = copper;
            o.clusters = (int) net.clusters.size();
            o.cost = best;
            o.open = true;
            return o;
        }

        return e;
    };

    auto take = [&]( const MNet& net, bool strict )
    {
        const NET_ENDS e = endsFor( net );

        if( !e.ok )
        {
            if( strict )
                failed.push_back( { { "net", net.key }, { "reason", "Every pad of this net is already connected." } } );

            return;
        }

        if( !strict && ( e.poured || e.clusters > 8 || dist( e.a, S0 ) > reach || dist( e.b, E0 ) > reach ) )
            return;

        MEMBER m;
        m.net = net.key;
        m.a = e.a;
        m.b = e.b;
        m.clusters = e.clusters;
        const AR::MNetclass nc = D.settings.netclassOf( net.key );
        m.width = aRequest.contains( "width" ) && aRequest["width"].is_number() && aRequest["width"].get<double>() > 0
                          ? aRequest["width"].get<double>()
                          : ( nc.hasTrack ? nc.track_width : D.settings.trackWidth );
        m.width = std::max( { m.width, D.settings.minTrackWidth, 0.01 } );
        m.clr = std::max( D.settings.netClearance( net.key ), D.settings.minClearance );
        m.reason = std::string();
        // the layers of the two ends are settled once the bundle's layer is known
        m.aOnLayer = true;
        m.bOnLayer = true;
        members.push_back( std::move( m ) );
    };

    std::map<std::string, NET_ENDS> endsByNet;

    if( given )
    {
        std::set<std::string> seen;

        for( const std::string& name : asked )
        {
            const MNet* hit = D.netlist.nets.get( name );

            if( !hit )
            {
                for( const auto& [key, n] : D.netlist.nets )
                {
                    if( bare( key ) == bare( name ) )
                    {
                        hit = &n;
                        break;
                    }
                }
            }

            if( !hit )
            {
                failed.push_back( { { "net", name }, { "reason", "The board has no net of this name." } } );
                continue;
            }

            if( seen.insert( hit->key ).second )
                take( *hit, true );
        }
    }
    else if( raw.size() >= 2 )
    {
        for( const auto& [key, n] : D.netlist.nets )
        {
            if( n.clusters.size() >= 2 )
                take( n, false );
        }
    }

    for( MEMBER& m : members )
        endsByNet[m.net] = endsFor( *D.netlist.nets.get( m.net ) );

    // "auto": the group joins the far pads when most of its nets have their other end near the end of the path;
    // otherwise all of it stops there, side by side
    if( openAuto && !members.empty() && !raw.empty() )
    {
        int near_ = 0;
        double span = 0;

        for( const MEMBER& m : members )
            span += m.width + m.clr;

        // (pads of one part lie further apart than the group is wide: the middle of the far ends counts as well)
        Pt  mid{ 0, 0 };
        int closedEnds = 0;

        for( const MEMBER& m : members )
        {
            const NET_ENDS& e = endsByNet[m.net];

            if( e.open )
                continue;

            closedEnds++;
            mid = { mid[0] + e.b[0], mid[1] + e.b[1] };

            if( dist( e.b, E0 ) <= std::max( reach, span / 2 ) + 0.5 )
                near_++;
        }

        const bool amid = 2 * closedEnds >= (int) members.size()
                          && dist( { mid[0] / closedEnds, mid[1] / closedEnds }, E0 ) <= std::max( reach, span / 2 ) + 0.5;

        if( 2 * near_ < (int) members.size() && !amid )
        {
            openEnd = true;

            for( MEMBER& m : members )
            {
                endsByNet[m.net] = endsFor( *D.netlist.nets.get( m.net ) );
                m.a = endsByNet[m.net].a;
                m.b = E0;
            }
        }
    }

    // the group joins pads at the far end: a net with no second end to join there is not part of it
    if( !openEnd )
    {
        for( size_t i = members.size(); i-- > 0; )
        {
            if( endsByNet[members[i].net].open )
            {
                failed.push_back( { { "net", members[i].net }, { "reason", "Every pad of this net is already connected." } } );
                members.erase( members.begin() + i );
            }
        }
    }

    // ---- the layer
    std::string layer = aRequest.value( "layer", std::string() );

    if( !has( copper, layer ) )
    {
        std::map<std::string, int> votes;

        for( const MEMBER& m : members )
        {
            const NET_ENDS& e = endsByNet[m.net];

            if( e.aLayers.size() == 1 )
                votes[e.aLayers[0]] += 2;

            if( e.bLayers.size() == 1 )
                votes[e.bLayers[0]] += 1;
        }

        layer = copper[0];
        int top = 0;

        for( const std::string& l : copper )
        {
            if( votes[l] > top )
            {
                top = votes[l];
                layer = l;
            }
        }
    }

    for( MEMBER& m : members )
    {
        const NET_ENDS& e = endsByNet[m.net];
        m.aOnLayer = has( e.aLayers, layer );
        m.bOnLayer = has( e.bLayers, layer );
    }

    // ---- the bundle's measure
    double gapAsked = aRequest.contains( "gap" ) && aRequest["gap"].is_number() ? aRequest["gap"].get<double>() : 0;
    double total = 0, wMax = 0, clrMax = 0;

    for( size_t i = 0; i < members.size(); i++ )
    {
        total += members[i].width;
        wMax = std::max( wMax, members[i].width );
        clrMax = std::max( clrMax, members[i].clr );
    }

    const double gap = std::max( gapAsked, clrMax );
    total += gap * std::max<size_t>( 1, members.size() ) - gap;

    json bus = { { "layer", layer }, { "width", nm( total ) }, { "gap", nm( gap ) }, { "nets", json::array() }, { "centre", json::array() } };
    json out = { { "items", json::array() }, { "total", (int) members.size() }, { "routed", 0 } };

    if( info || members.empty() )
    {
        for( const MEMBER& m : members )
            bus["nets"].push_back( m.net );

        json ms = json::array();

        for( const MEMBER& m : members )
            ms.push_back( { { "net", m.net }, { "width", m.width }, { "clearance", m.clr }, { "from", { nm( m.a[0] ), nm( m.a[1] ) } },
                            { "to", { nm( m.b[0] ), nm( m.b[1] ) } } } );

        out["bus"] = bus;
        out["members"] = ms;
        out["failed"] = failed;

        if( members.empty() && !info )
        {
            out["error"] = given ? "None of these nets has a connection left to route."
                                 : "No unrouted connection has its two ends near the two ends of the sketch. Select the "
                                   "pads or nets to route, or start and end the sketch on them.";
        }

        out["notes"] = notes;
        return out;
    }

    const std::string mode = aRequest.value( "mode", std::string( "auto" ) );
    const bool        vias = aRequest.value( "vias", true );
    const double      timeMs = std::clamp( aRequest.value( "time_ms", 20000.0 ), 1000.0, 600000.0 );
    std::set<std::string> own;

    for( const MEMBER& m : members )
        own.insert( m.net );

    RULES R;
    readObstacles( D, layer, R );

    // text on a copper layer is copper too: the lanes keep clear of it here (the autorouter does so itself)
    {
        const PCB_LAYER_ID lid = aBoard->GetLayerID( wxString::FromUTF8( layer ) );

        auto text = [&]( const BOARD_ITEM* aItem )
        {
            if( !aItem || !IsCopperLayer( aItem->GetLayer() )
                || ( aItem->Type() != PCB_TEXT_T && aItem->Type() != PCB_TEXTBOX_T && aItem->Type() != PCB_FIELD_T ) )
                return;

            if( aItem->Type() != PCB_TEXTBOX_T && !static_cast<const PCB_TEXT*>( aItem )->IsVisible() )
                return;

            const BOX2I b = aItem->GetBoundingBox();
            const double x0 = b.GetLeft() / 1e6, y0 = b.GetTop() / 1e6, x1 = b.GetRight() / 1e6, y1 = b.GetBottom() / 1e6;
            OBST o;
            o.kind = OBST::COPPER;
            o.shape = AR::mk( Shape::Poly( { { x0, y0 }, { x1, y0 }, { x1, y1 }, { x0, y1 } }, true ) );
            o.bbox = AR::shapeBBox( *o.shape );
            if( aItem->GetLayer() == lid )
                R.obst.push_back( std::move( o ) );
        };

        for( const BOARD_ITEM* d : aBoard->Drawings() )
            text( d );

        for( const FOOTPRINT* fp : aBoard->Footprints() )
        {
            for( const PCB_FIELD* f : fp->GetFields() )
                text( f );

            for( const BOARD_ITEM* g : fp->GraphicalItems() )
                text( g );
        }
    }

    // ---- the centre line: from the middle of the start ends to the middle of the far ends, along the sketch
    Pt Sc{ 0, 0 }, Ec{ 0, 0 };
    double spreadS = 0, spreadE = 0;

    for( const MEMBER& m : members )
    {
        Sc = add( Sc, mul( m.a, 1.0 / members.size() ) );
        Ec = add( Ec, mul( m.b, 1.0 / members.size() ) );
    }

    for( const MEMBER& m : members )
    {
        spreadS = std::max( spreadS, dist( m.a, Sc ) );
        spreadE = std::max( spreadE, dist( m.b, Ec ) );
    }

    std::vector<Pt> sketch = simplify( raw, 0.15 );

    if( dist( Sc, sketch.front() ) > 0.05 )
        sketch.insert( sketch.begin(), Sc );

    if( openEnd )
    {
        Ec = sketch.back();
        spreadE = 0;
    }
    else if( dist( Ec, sketch.back() ) > 0.05 )
    {
        sketch.push_back( Ec );
    }

    const double half = total / 2;
    const double minRun = 2 * half * 0.4143 + 0.2;
    std::vector<Pt> centre;

    if( mode != "free" )
    {
        for( double corridor : { half + 1.0, 2 * half + 2.5, 4 * half + 6.0 } )
        {
            centre = centreLine( sketch, R, own, half + clrMax, wMax / 2 + clrMax, std::max( 1.5 * half, spreadS ) + 1.0,
                                 openEnd ? 0.0 : std::max( 1.5 * half, spreadE ) + 1.0, corridor, minRun );

            if( centre.size() >= 2 )
                break;
        }

        // a short hook at either end (the last step onto the middle of the pads) is not a run of the bundle: the
        // joins fan out from the run before it
        const double hook = std::max( 1.0, 2 * half );

        while( centre.size() > 2 && dist( centre[0], centre[1] ) < hook )
            centre.erase( centre.begin() );

        while( !openEnd && centre.size() > 2 && dist( centre.back(), centre[centre.size() - 2] ) < hook )
            centre.pop_back();

        if( centre.size() < 2 )
            notes.push_back( "No clear way for the whole bundle along the sketch on " + layer + ": the nets were routed one by one." );
    }

    // ---- the lanes, in the order the ends lie across the bundle
    std::vector<int> order( members.size() );

    for( size_t i = 0; i < order.size(); i++ )
        order[i] = (int) i;

    if( centre.size() >= 2 )
    {
        const Pt d0 = unit( sub( centre[1], centre[0] ) ), n0 = perp( d0 );
        const Pt dl = unit( sub( centre.back(), centre[centre.size() - 2] ) ), nl = perp( dl );
        std::vector<double> us( members.size() ), ue( members.size() );
        double uS0 = 1e18, uS1 = -1e18, uE0 = 1e18, uE1 = -1e18;

        for( size_t i = 0; i < members.size(); i++ )
        {
            us[i] = dot( sub( members[i].a, centre.front() ), n0 );
            ue[i] = dot( sub( members[i].b, centre.back() ), nl );
            uS0 = std::min( uS0, us[i] ); uS1 = std::max( uS1, us[i] );
            uE0 = std::min( uE0, ue[i] ); uE1 = std::max( uE1, ue[i] );
        }

        // the start ends decide, unless they lie in a line along the way and the far ends do not
        const bool byEnd = !openEnd && ( uS1 - uS0 ) < 0.05 * std::max<size_t>( 1, members.size() - 1 ) && ( uE1 - uE0 ) > ( uS1 - uS0 );
        const std::vector<double>& u = byEnd ? ue : us;

        std::stable_sort( order.begin(), order.end(), [&]( int a, int b ) { return u[a] < u[b]; } );

        std::vector<int> other = order;
        const std::vector<double>& v = byEnd ? us : ue;
        std::stable_sort( other.begin(), other.end(), [&]( int a, int b ) { return v[a] < v[b]; } );

        if( other != order && !openEnd )
            notes.push_back( "The nets lie in a different order at the two ends, so some cross over; those were finished by the autorouter." );

        double x = 0;
        std::vector<double> xs( members.size() );

        for( size_t k = 0; k < order.size(); k++ )
        {
            if( k )
                x += members[order[k - 1]].width / 2 + gap + members[order[k]].width / 2;

            xs[k] = x;
        }

        for( size_t k = 0; k < order.size(); k++ )
            members[order[k]].off = xs[k] - x / 2;

        for( const Pt& p : centre )
            bus["centre"].push_back( { nm( p[0] ), nm( p[1] ) } );

        // ---- every lane's body: the runs between the first and the last, which the joins settle
        std::vector<std::vector<Pt>> lanes( members.size() );

        for( size_t i = 0; i < members.size(); i++ )
        {
            MEMBER& m = members[i];
            lanes[i] = offsetPath( centre, m.off );

            if( lanes[i].size() < 2 )
            {
                m.reason = "The lane has no room at a corner of the bundle.";
                continue;
            }

            std::vector<Pt> mid( lanes[i].begin() + 1, lanes[i].end() - 1 );

            if( mid.size() >= 2 && !R.clearPath( mid, m.width, m.net ) )
            {
                lanes[i].clear();
                m.reason = "The lane is blocked along the way.";
                continue;
            }

            m.body = true;
        }

        for( size_t i = 0; i < members.size(); i++ )
        {
            if( members[i].body && lanes[i].size() > 3 )
                R.lay( std::vector<Pt>( lanes[i].begin() + 1, lanes[i].end() - 1 ), members[i].width, members[i].net );
        }

        // ---- the joins: each end, centre out or outside in, whichever joins more pads
        struct END_PLAN
        {
            std::vector<JOIN> joins;
            int               count = 0;
            std::vector<LAID> laid;
        };

        auto planEnd = [&]( bool atStart, bool centreOut, const std::vector<double>& tmaxOf ) -> END_PLAN
        {
            END_PLAN          plan;
            plan.joins.resize( members.size() );
            const size_t      keep = R.laid.size();
            std::vector<int>  seq = order;

            std::stable_sort( seq.begin(), seq.end(), [&]( int a, int b )
            {
                const double fa = std::abs( members[a].off ), fb = std::abs( members[b].off );
                return centreOut ? fa < fb : fa > fb;
            } );

            const Pt O = atStart ? centre.front() : centre.back();
            const Pt d = atStart ? d0 : mul( dl, -1 );
            const Pt n = atStart ? n0 : nl;

            for( int i : seq )
            {
                MEMBER& m = members[i];

                if( !m.body || !( atStart ? m.aOnLayer : m.bOnLayer ) || ( openEnd && !atStart ) )
                    continue;

                const std::vector<Pt>& L = lanes[i];
                const Pt               next = atStart ? L[1] : L[L.size() - 2];
                JOIN j = joinPad( R, m, atStart ? m.a : m.b, O, d, n, m.off, tmaxOf[i], next, ( SQRT2 - 1 ) * ( m.width + gap ) + 0.02 );

                if( j.ok )
                {
                    std::vector<Pt> all = j.pts;
                    all.push_back( next );
                    R.lay( all, m.width, m.net );
                    plan.count++;
                }

                plan.joins[i] = std::move( j );
            }

            plan.laid.assign( R.laid.begin() + keep, R.laid.end() );
            R.laid.resize( keep );
            return plan;
        };

        auto bestEnd = [&]( bool atStart, const std::vector<double>& tmaxOf )
        {
            END_PLAN a = planEnd( atStart, true, tmaxOf ), b = planEnd( atStart, false, tmaxOf );
            END_PLAN& pick = b.count > a.count ? b : a;
            R.laid.insert( R.laid.end(), pick.laid.begin(), pick.laid.end() );
            return pick;
        };

        std::vector<double> tmaxS( members.size(), 0 ), tmaxE( members.size(), 0 );

        for( size_t i = 0; i < members.size(); i++ )
        {
            if( members[i].body )
                tmaxS[i] = dot( sub( lanes[i][1], lanes[i][0] ), d0 ) - 0.05;
        }

        const END_PLAN ps = bestEnd( true, tmaxS );

        for( size_t i = 0; i < members.size(); i++ )
        {
            if( !members[i].body )
                continue;

            const std::vector<Pt>& L = lanes[i];
            tmaxE[i] = dot( sub( L[L.size() - 2], L.back() ), mul( dl, -1 ) ) - 0.05;

            // a straight lane's two joins share its one run
            if( L.size() == 2 )
                tmaxE[i] -= ps.joins[i].ok ? std::max( 0.0, ps.joins[i].T ) + 0.05 : 0.0;
        }

        const END_PLAN pe = bestEnd( false, tmaxE );

        for( size_t i = 0; i < members.size(); i++ )
        {
            MEMBER& m = members[i];

            if( !m.body )
                continue;

            const std::vector<Pt>& L = lanes[i];
            std::vector<Pt>        path;

            if( ps.joins[i].ok )
            {
                path = ps.joins[i].pts;
                m.start = "direct";
            }
            else
            {
                path.push_back( L.front() );
            }

            path.insert( path.end(), L.begin() + 1, L.end() - 1 );

            if( pe.joins[i].ok )
            {
                path.insert( path.end(), pe.joins[i].pts.rbegin(), pe.joins[i].pts.rend() );
                m.end = "direct";
            }
            else
            {
                path.push_back( L.back() );
            }

            const bool endOpen = openEnd;

            path = tidy( path );

            // a lane whose own end stubs were not checked by a join is checked whole here
            if( ( m.start != "direct" || m.end != "direct" ) )
            {
                bool fine = R.clearPath( path, m.width, m.net );

                // an open end that runs into something stops short of it: the lane is cut back along its last run
                if( !fine && endOpen && path.size() >= 2 )
                {
                    std::vector<Pt> cut = path;

                    while( cut.size() >= 2 )
                    {
                        const Pt     p0 = cut[cut.size() - 2], p1 = cut.back();
                        const double run = dist( p0, p1 );
                        std::vector<Pt> head( cut.begin(), cut.end() - 1 );

                        if( head.size() >= 2 && !R.clearPath( head, m.width, m.net ) )
                        {
                            cut.pop_back();
                            continue;
                        }

                        // the head is clear: the longest clear part of the last run, by halving
                        double lo = 0, hi = run;

                        for( int k = 0; k < 12; k++ )
                        {
                            const double mid = ( lo + hi ) / 2;

                            if( R.clear( p0, add( p0, mul( unit( sub( p1, p0 ) ), mid ) ), m.width, m.net ) )
                                lo = mid;
                            else
                                hi = mid;
                        }

                        if( lo > 0.05 )
                            cut.back() = add( p0, mul( unit( sub( p1, p0 ) ), lo ) );
                        else
                            cut.pop_back();

                        break;
                    }

                    if( cut.size() >= 2 && ( m.start == "direct" || cut.size() > 2 ) && R.clearPath( cut, m.width, m.net ) )
                    {
                        path = cut;
                        fine = true;
                        m.reason = "Stopped short: something is in the way further on.";
                    }
                }


                if( !fine )
                {
                    // without the unjoined end runs
                    std::vector<Pt> shorter = path;

                    if( m.start != "direct" && shorter.size() > 2 )
                        shorter.erase( shorter.begin() );

                    if( m.end != "direct" && shorter.size() > 2 )
                        shorter.pop_back();

                    fine = shorter.size() >= 2 && shorter.size() < path.size() && R.clearPath( shorter, m.width, m.net );

                    if( fine )
                        path = shorter;
                }

                if( !fine )
                {
                    m.body = false;
                    m.start = m.end = "open";
                    m.reason = "The lane is blocked near its ends.";
                    R.laid.erase( std::remove_if( R.laid.begin(), R.laid.end(), [&]( const LAID& l ) { return l.net == m.net; } ),
                                  R.laid.end() );
                    continue;
                }

                R.lay( path, m.width, m.net );
            }

            m.lane = path;

            if( openEnd )
                m.end = "direct";   // nothing to join at the far end
        }
    }

    // an open ended group asks nothing of the autorouter at its far end: a net without a lane is left out
    if( openEnd )
    {
        for( MEMBER& m : members )
        {
            if( !m.body )
            {
                m.start = m.end = "open";

                if( m.reason.empty() )
                    m.reason = centre.size() >= 2 ? "No room for this track beside the others." : "No clear way along the path on this layer.";
            }
        }
    }

    // "no_lanes": the planner's own second go at connections whose lanes did not hold (see the check before the
    // report): every net is the autorouter's, along the sketch
    if( aRequest.value( "no_lanes", false ) )
    {
        for( MEMBER& m : members )
        {
            m.lane.clear();
            m.body = false;
            m.start = m.end = "open";
        }
    }

    // ---- the lanes as tracks
    json&                                   items = out["items"];
    std::vector<std::unique_ptr<PCB_TRACK>> extra;
    std::vector<const PCB_TRACK*>           extraPtrs;
    const PCB_LAYER_ID                      layerId = aBoard->GetLayerID( wxString::FromUTF8( layer ) );
    int                                     conn = 0;
    std::map<int, int>                      itemStart;   ///< member -> its lane's first item

    for( const int i : order )
    {
        MEMBER& m = members[i];
        bus["nets"].push_back( m.net );

        if( m.lane.size() < 2 )
            continue;

        NETINFO_ITEM* net = aBoard->FindNet( wxString::FromUTF8( m.net ) );
        itemStart[i] = (int) items.size();

        for( size_t k = 1; k < m.lane.size(); k++ )
        {
            items.push_back( segItem( m.lane[k - 1], m.lane[k], m.width, layer, m.net, conn ) );

            auto t = std::make_unique<PCB_TRACK>( const_cast<BOARD*>( aBoard ) );
            t->SetStart( VECTOR2I( KiROUND( m.lane[k - 1][0] * 1e6 ), KiROUND( m.lane[k - 1][1] * 1e6 ) ) );
            t->SetEnd( VECTOR2I( KiROUND( m.lane[k][0] * 1e6 ), KiROUND( m.lane[k][1] * 1e6 ) ) );
            t->SetWidth( KiROUND( m.width * 1e6 ) );
            t->SetLayer( layerId );

            if( net )
                t->SetNet( net );

            extraPtrs.push_back( t.get() );
            extra.push_back( std::move( t ) );
        }

        conn++;
    }

    // ---- what is left goes to the autorouter, the lanes already on the board, a lost lane along the sketch
    std::vector<std::string> rest;
    json                     paths = json::object();

    for( const MEMBER& m : members )
    {
        if( m.start == "direct" && m.end == "direct" )
            continue;

        if( openEnd && !m.body )
            continue;

        rest.push_back( m.net );

        if( !m.body )
        {
            json p = json::array();

            for( const Pt& q : ( centre.size() >= 2 ? centre : sketch ) )
                p.push_back( { nm( q[0] ), nm( q[1] ), layer } );

            paths[m.net] = json::array( { p } );
        }
    }

    std::set<std::string> stillOpen;

    for( const MEMBER& m : members )
    {
        if( openEnd && !m.body )
            stillOpen.insert( m.net );
    }

    std::vector<const PCB_TRACK*> allExtra = aBase;
    allExtra.insert( allExtra.end(), extraPtrs.begin(), extraPtrs.end() );

    if( !rest.empty() && !aRequest.value( "finish", true ) )
    {
        stillOpen.insert( rest.begin(), rest.end() );
    }
    else if( !rest.empty() )
    {
        std::unique_ptr<MDoc> with = AR::ReadModel( aBoard, allExtra );

        // Only the connection that was sketched: of a net with more islands than the two the line runs between, the
        // others are left as they are (still the net's copper to the router, just not its work this time).
        for( const MEMBER& m : members )
        {
            MNet* net = with->netlist.nets.get( m.net );

            if( !net || net->clusters.size() <= 2 )
                continue;

            std::vector<Pt> keep = { m.a, m.b };
            keep.insert( keep.end(), m.lane.begin(), m.lane.end() );

            std::vector<const MCluster*> mine;

            for( const MCluster* cl : net->clusters )
            {
                bool hit = false;

                for( const MCond* c : cl->items )
                {
                    for( const Pt& p : c->anchors )
                    {
                        for( const Pt& q : keep )
                            hit = hit || dist( p, q ) < 2e-3;
                    }
                }

                if( hit )
                    mine.push_back( cl );
            }

            if( mine.size() >= 2 )
                net->clusters = mine;
        }
        nlohmann::ordered_json o = { { "nets", rest }, { "passes", 1 }, { "timeMs", timeMs }, { "allowVias", vias }, { "matchLengths", false } };

        // "layers": the copper layers the autorouter may use for what is left (all of them when not given)
        if( aRequest.contains( "layers" ) && aRequest["layers"].is_array() && !aRequest["layers"].empty() )
            o["layers"] = nlohmann::ordered_json::parse( aRequest["layers"].dump() );

        if( aRequest.contains( "retry_open" ) && aRequest["retry_open"].is_boolean() )
            o["retryOpen"] = aRequest["retry_open"].get<bool>();

        // "stitch": false keeps the autorouter to the nets it was given (no track of its own on a poured net)
        if( aRequest.contains( "stitch" ) && aRequest["stitch"].is_boolean() )
            o["stitch"] = aRequest["stitch"].get<bool>();

        if( !paths.empty() )
            o["plan"] = nlohmann::ordered_json::parse( json{ { "paths", paths }, { "mask", false } }.dump() );

        const AR::RouteResult rr = AR::Route( *with, AR::OptionsFromJson( o ) );
        const json            rj = AR::ResultToJson( rr );

        for( json it : rj["items"] )
        {
            it["conn"] = conn + it.value( "conn", 0 );
            items.push_back( std::move( it ) );
        }

        for( const AR::Failed& f : rr.failed )
            stillOpen.insert( f.net );
    }

    // ---- the autorouter reaches a lane at one of its ends, running along it when it came in from the side: what it
    // laid on top of the lane goes, and the track that comes in from the side ends on the lane's centre line
    {
        const size_t firstRouted = extra.size();   // the lanes' own items come first, one per temporary track

        for( const MEMBER& m : members )
        {
            if( m.lane.size() < 2 )
                continue;

            const double tol = m.width / 2;

            auto onLane = [&]( const Pt& p, size_t* aSeg ) -> double
            {
                double best = 1e18;

                for( size_t k = 1; k < m.lane.size(); k++ )
                {
                    const double d = distPointSeg( p, m.lane[k - 1], m.lane[k] );

                    if( d < best )
                    {
                        best = d;

                        if( aSeg )
                            *aSeg = k;
                    }
                }

                return best;
            };

            for( size_t k = items.size(); k-- > firstRouted; )
            {
                json& it = items[k];

                if( it.value( "kind", std::string() ) != "segment" || it.value( "netName", std::string() ) != m.net
                    || it.value( "layer", std::string() ) != layer )
                    continue;

                const Pt     a{ it.value( "x1", 0.0 ), it.value( "y1", 0.0 ) }, b{ it.value( "x2", 0.0 ), it.value( "y2", 0.0 ) };
                size_t       sa = 0, sb = 0;
                const double da = onLane( a, &sa ), db = onLane( b, &sb );

                if( da <= tol && db <= tol )
                {
                    items.erase( k );
                    continue;
                }

                if( da > tol && db > tol )
                    continue;

                // the end on the lane, moved along the track's own line onto the lane's centre line
                const bool   aOn = da <= tol;
                const Pt     P = aOn ? a : b, Q = aOn ? b : a;
                const size_t sg = aOn ? sa : sb;
                const Pt     l0 = m.lane[sg - 1], l1 = m.lane[sg];
                const Pt     r = sub( P, Q ), e = sub( l1, l0 );
                const double den = r[0] * e[1] - r[1] * e[0];

                if( std::abs( den ) < 1e-9 )
                    continue;

                const double tq = ( ( l0[0] - Q[0] ) * e[1] - ( l0[1] - Q[1] ) * e[0] ) / den;
                const double tl = ( ( l0[0] - Q[0] ) * r[1] - ( l0[1] - Q[1] ) * r[0] ) / den;
                const Pt     X = add( Q, mul( r, tq ) );

                if( tq > 0.5 && tl >= 0 && tl <= 1 && dist( X, P ) <= 2 * m.width + 0.1 )
                {
                    it[aOn ? "x1" : "x2"] = nm( X[0] );
                    it[aOn ? "y1" : "y2"] = nm( X[1] );
                }
            }
        }
    }

    // a new piece of track against the board, the lanes and everything laid in this run
    auto clearOfNew = [&]( const Pt& A, const Pt& B, double w, const std::string& aNet ) -> bool
    {
        if( !R.clearPath( { A, B }, w, aNet ) )
            return false;

        const Shape cut = Shape::Seg( A, B, w / 2 );

        for( const json& it : items )
        {
            const std::string net = it.value( "netName", std::string() );

            if( net == aNet )
                continue;

            const bool via = it.value( "kind", std::string() ) == "via";

            if( !via && it.value( "layer", std::string() ) != layer )
                continue;

            const Shape sh = via ? Shape::Circle( it.value( "x", 0.0 ), it.value( "y", 0.0 ), it.value( "size", 0.0 ) / 2 )
                                 : Shape::Seg( { it.value( "x1", 0.0 ), it.value( "y1", 0.0 ) },
                                               { it.value( "x2", 0.0 ), it.value( "y2", 0.0 ) }, it.value( "width", 0.0 ) / 2 );

            if( AR::shapeGap( cut, sh ) < std::max( R.clearance( aNet ), R.clearance( net ) ) - 1e-6 )
                return false;
        }

        return true;
    };

    // ---- a lane the autorouter joined part way along does not keep the dead end beyond the join
    {
        std::set<size_t> dead;
        json             added = json::array();

        for( size_t i = 0; i < members.size(); i++ )
        {
            MEMBER& m = members[i];

            if( m.lane.size() < 2 || !itemStart.count( (int) i ) )
                continue;

            const int    first = itemStart[(int) i], count = (int) m.lane.size() - 1;

            // a lane that reached neither of its ends is no use on the board
            if( stillOpen.count( m.net ) && m.start != "direct" && m.end != "direct" )
            {
                for( int k = 0; k < count; k++ )
                    dead.insert( (size_t) first + k );

                m.lane.clear();
                m.body = false;

                if( m.reason.empty() )
                    m.reason = "The lane had room along the sketch, but no way was found from it to the pads.";

                continue;
            }
            struct JOINT
            {
                Pt  p{};
                int item = -1;      ///< the track that ends here (-1: a via)
                bool first = false; ///< at its x1,y1
            };

            std::vector<JOINT> joins;

            for( size_t k = extra.size(); k < items.size(); k++ )
            {
                const json& it = items[k];

                if( it.value( "netName", std::string() ) != m.net )
                    continue;

                if( it.value( "kind", std::string() ) == "via" )
                    joins.push_back( { { it.value( "x", 0.0 ), it.value( "y", 0.0 ) }, -1, false } );
                else if( it.value( "layer", std::string() ) == layer )
                {
                    joins.push_back( { { it.value( "x1", 0.0 ), it.value( "y1", 0.0 ) }, (int) k, true } );
                    joins.push_back( { { it.value( "x2", 0.0 ), it.value( "y2", 0.0 ) }, (int) k, false } );
                }
            }

            for( int side = 0; side < 2 && !joins.empty(); side++ )
            {
                if( ( side == 0 ? m.start : m.end ) == "direct" )
                    continue;

                // from the open end inwards
                for( int n = 0; n < count; n++ )
                {
                    const int  k = side == 0 ? n : count - 1 - n;
                    const Pt   outer = side == 0 ? m.lane[k] : m.lane[k + 1], inner = side == 0 ? m.lane[k + 1] : m.lane[k];
                    double     far_ = -1;
                    Pt         at{};
                    JOINT      joint;
                    int        here = 0;

                    for( const JOINT& j : joins )
                    {
                        if( distPointSeg( j.p, outer, inner ) <= m.width / 2 )
                        {
                            const double d = dist( j.p, inner );
                            here++;

                            if( d > far_ )
                            {
                                far_ = d;
                                at = j.p;
                                joint = j;
                            }
                        }
                    }

                    if( far_ < 0 )
                    {
                        // nothing joins this run: it goes, unless it is the last of the lane
                        if( n == count - 1 )
                            break;

                        dead.insert( (size_t) first + k );
                        continue;
                    }

                    if( far_ < dist( outer, inner ) - 1e-4 && far_ > 1e-4 )
                    {
                        // onto the lane's line
                        const Pt e = unit( sub( outer, inner ) );
                        Pt       X = add( inner, mul( e, dot( sub( at, inner ), e ) ) );

                        // The track that joins must not turn back on what is left of the lane: one that comes in
                        // leaning the wrong way is mirrored to lean with it, one that comes in square gets its
                        // corner cut.  Where neither fits, the dead end stays (a tee is no corner).
                        if( joint.item >= 0 && here == 1 )
                        {
                            json&        ji = items[joint.item];
                            const Pt     Q = joint.first ? Pt{ ji.value( "x2", 0.0 ), ji.value( "y2", 0.0 ) }
                                                         : Pt{ ji.value( "x1", 0.0 ), ji.value( "y1", 0.0 ) };
                            const Pt     r = mul( e, -1 ), v = unit( sub( Q, X ) );
                            const double c = dot( v, r ), w = ji.value( "width", m.width ), room = dist( X, inner );
                            bool         done = c < -1e-3;

                            if( !done && c > 1e-3 && c < 0.999 )
                            {
                                const double along = dot( sub( Q, X ), r );
                                const Pt     X2 = add( X, mul( r, 2 * along ) );

                                if( 2 * along < room - 1e-3 && clearOfNew( Q, X2, w, m.net ) )
                                {
                                    ji[joint.first ? "x1" : "x2"] = nm( X2[0] );
                                    ji[joint.first ? "y1" : "y2"] = nm( X2[1] );
                                    X = X2;
                                    done = true;
                                }
                            }

                            if( !done && c < 0.999 )
                            {
                                const double t = std::min( { room * 0.5, dist( Q, X ) * 0.5, std::max( 0.4, 2 * m.width ) } );
                                const Pt     A = add( X, mul( r, t ) ), B = add( X, mul( v, t ) );

                                if( t >= 0.05 && clearOfNew( A, B, std::min( w, m.width ), m.net ) )
                                {
                                    ji[joint.first ? "x1" : "x2"] = nm( B[0] );
                                    ji[joint.first ? "y1" : "y2"] = nm( B[1] );
                                    added.push_back( segItem( B, A, std::min( w, m.width ), layer, m.net, ji.value( "conn", 0 ) ) );
                                    X = A;
                                    done = true;
                                }
                            }

                            if( !done )
                                break;
                        }
                        else if( here > 1 )
                        {
                            break;
                        }

                        items[first + k][side == 0 ? "x1" : "x2"] = nm( X[0] );
                        items[first + k][side == 0 ? "y1" : "y2"] = nm( X[1] );
                    }
                    else if( far_ <= 1e-4 )
                    {
                        dead.insert( (size_t) first + k );
                    }

                    break;
                }
            }
        }

        // (the corner cutting below looks the lane's end run up by its points, so a trimmed lane is left alone there)
        for( json& a : added )
            items.push_back( std::move( a ) );

        if( !dead.empty() )
        {
            json kept = json::array();

            for( size_t k = 0; k < items.size(); k++ )
            {
                if( !dead.count( k ) )
                    kept.push_back( std::move( items[k] ) );
            }

            items = std::move( kept );
        }
    }

    // ---- where the autorouter took over at the open end of a lane and left it at a right angle or sharper, the
    // corner is cut (two corners of 135 degrees, or wider, in its place)
    for( const MEMBER& m : members )
    {
        if( m.lane.size() < 2 )
            continue;

        for( int side = 0; side < 2; side++ )
        {
            if( ( side == 0 ? m.start : m.end ) == "direct" )
                continue;

            const Pt E = side == 0 ? m.lane.front() : m.lane.back();
            const Pt inner = side == 0 ? m.lane[1] : m.lane[m.lane.size() - 2];
            auto     near_ = [&]( const json& it, const char* x, const char* y )
            {
                return std::abs( it.value( x, 0.0 ) - E[0] ) < 2e-4 && std::abs( it.value( y, 0.0 ) - E[1] ) < 2e-4;
            };

            int laneItem = -1, other = -1, count = 0;
            bool otherAtStart = false, laneAtStart = false;

            for( size_t k = 0; k < items.size(); k++ )
            {
                const json& it = items[k];

                if( it.value( "kind", std::string() ) != "segment" || it.value( "netName", std::string() ) != m.net )
                    continue;

                const bool a = near_( it, "x1", "y1" ), b = near_( it, "x2", "y2" );

                if( !a && !b )
                    continue;

                const Pt far_ = a ? Pt{ it.value( "x2", 0.0 ), it.value( "y2", 0.0 ) } : Pt{ it.value( "x1", 0.0 ), it.value( "y1", 0.0 ) };

                if( dist( far_, inner ) < 2e-4 && laneItem < 0 )
                {
                    laneItem = (int) k;
                    laneAtStart = a;
                }
                else
                {
                    other = (int) k;
                    otherAtStart = a;
                    count++;
                }
            }

            if( laneItem < 0 || count != 1 || items[other].value( "layer", std::string() ) != layer )
                continue;

            const json& oi = items[other];
            const Pt    Q = otherAtStart ? Pt{ oi.value( "x2", 0.0 ), oi.value( "y2", 0.0 ) } : Pt{ oi.value( "x1", 0.0 ), oi.value( "y1", 0.0 ) };
            const Pt    u = unit( sub( inner, E ) ), v = unit( sub( Q, E ) );
            const double c = dot( u, v );

            if( c < -1e-3 || c > 0.999 )
                continue;

            const double w = std::min( m.width, oi.value( "width", m.width ) );
            const double t = std::min( { dist( inner, E ) * 0.5, dist( Q, E ) * 0.5, std::max( 0.4, 2 * m.width ) } );

            if( t < 0.05 )
                continue;

            const Pt A = add( E, mul( u, t ) ), B = add( E, mul( v, t ) );
            bool     fine = R.clearPath( { A, B }, w, m.net );
            const Shape cut = Shape::Seg( A, B, w / 2 );

            for( size_t k = 0; fine && k < items.size(); k++ )
            {
                const json& it = items[k];
                const std::string net = it.value( "netName", std::string() );

                if( net == m.net )
                    continue;

                const bool via = it.value( "kind", std::string() ) == "via";

                if( !via && it.value( "layer", std::string() ) != layer )
                    continue;

                const Shape sh = via ? Shape::Circle( it.value( "x", 0.0 ), it.value( "y", 0.0 ), it.value( "size", 0.0 ) / 2 )
                                     : Shape::Seg( { it.value( "x1", 0.0 ), it.value( "y1", 0.0 ) },
                                                   { it.value( "x2", 0.0 ), it.value( "y2", 0.0 ) }, it.value( "width", 0.0 ) / 2 );

                fine = AR::shapeGap( cut, sh ) >= std::max( R.clearance( m.net ), R.clearance( net ) ) - 1e-6;
            }

            if( !fine )
                continue;

            items[laneItem][laneAtStart ? "x1" : "x2"] = nm( A[0] );
            items[laneItem][laneAtStart ? "y1" : "y2"] = nm( A[1] );
            items[other][otherAtStart ? "x1" : "x2"] = nm( B[0] );
            items[other][otherAtStart ? "y1" : "y2"] = nm( B[1] );
            items.push_back( segItem( A, B, w, layer, m.net, items[other].value( "conn", 0 ) ) );
        }
    }

    // ---- what is left of a lane the autorouter joined elsewhere, or went round, ends in the air: on a routed net
    // every track of this run is cut back to where something holds it (a net that stayed open keeps what was laid,
    // to be finished by hand)
    for( const MEMBER& m : members )
    {
        if( m.lane.size() < 2 || stillOpen.count( m.net ) || openEnd )
            continue;

        for( bool again = true; again; )
        {
            again = false;

            for( size_t k = 0; k < items.size(); k++ )
            {
                const json& it = items[k];

                if( it.value( "kind", std::string() ) != "segment" || it.value( "netName", std::string() ) != m.net
                    || it.value( "layer", std::string() ) != layer )
                    continue;

                const Pt     H{ it.value( "x1", 0.0 ), it.value( "y1", 0.0 ) }, L{ it.value( "x2", 0.0 ), it.value( "y2", 0.0 ) };
                const double length = dist( H, L ), w = it.value( "width", 0.0 );

                if( length < 1e-6 )
                {
                    items.erase( k );
                    again = true;
                    break;
                }

                const Pt u = unit( sub( L, H ) );
                double   t0 = 1e18, t1 = -1e18;
                auto     hold = [&]( double t )
                {
                    t = std::clamp( t, 0.0, length );
                    t0 = std::min( t0, t );
                    t1 = std::max( t1, t );
                };

                for( size_t j = 0; j < items.size(); j++ )
                {
                    const json& o = items[j];

                    if( j == k || o.value( "netName", std::string() ) != m.net )
                        continue;

                    if( o.value( "kind", std::string() ) == "via" )
                    {
                        const Pt c{ o.value( "x", 0.0 ), o.value( "y", 0.0 ) };

                        if( distPointSeg( c, H, L ) <= o.value( "size", 0.0 ) / 2 )
                            hold( dot( sub( c, H ), u ) );

                        continue;
                    }

                    if( o.value( "layer", std::string() ) != layer )
                        continue;

                    const Pt     a{ o.value( "x1", 0.0 ), o.value( "y1", 0.0 ) }, b{ o.value( "x2", 0.0 ), o.value( "y2", 0.0 ) };
                    const double near_ = std::max( w, o.value( "width", 0.0 ) ) / 2;

                    for( const Pt& q : { a, b } )
                    {
                        if( distPointSeg( q, H, L ) <= near_ )
                            hold( dot( sub( q, H ), u ) );
                    }

                    if( distPointSeg( H, a, b ) <= near_ )
                        hold( 0 );

                    if( distPointSeg( L, a, b ) <= near_ )
                        hold( length );
                }

                const Shape self = Shape::Seg( H, L, w / 2 );

                for( const OBST& o : R.obst )
                {
                    if( o.kind != OBST::COPPER || o.net != m.net || AR::shapeGap( self, *o.shape ) > 1e-3 )
                        continue;

                    const bool hIn = AR::shapeGap( Shape::Circle( H[0], H[1], 0 ), *o.shape ) <= 1e-3;
                    const bool lIn = AR::shapeGap( Shape::Circle( L[0], L[1], 0 ), *o.shape ) <= 1e-3;

                    if( hIn )
                        hold( 0 );

                    if( lIn )
                        hold( length );

                    if( !hIn && !lIn )
                        hold( dot( sub( { ( o.bbox[0] + o.bbox[2] ) / 2, ( o.bbox[1] + o.bbox[3] ) / 2 }, H ), u ) );
                }

                if( t1 - t0 < 1e-3 )
                {
                    items.erase( k );
                    again = true;
                    break;
                }

                if( t0 > 1e-3 || t1 < length - 1e-3 )
                {
                    const Pt a = add( H, mul( u, t0 ) ), b = add( H, mul( u, t1 ) );
                    items[k]["x1"] = nm( a[0] );
                    items[k]["y1"] = nm( a[1] );
                    items[k]["x2"] = nm( b[0] );
                    items[k]["y2"] = nm( b[1] );
                    again = true;
                    break;
                }
            }
        }
    }

    // ---- no corner of a right angle or sharper is left where two of this run's tracks meet end to end on a lane's
    // net: it is cut (off the pads: how a track ends inside a pad is no corner)
    for( const MEMBER& m : members )
    {
        if( m.lane.size() < 2 )
            continue;

        for( int guard = 0; guard < 200; guard++ )
        {
            bool cutOne = false;

            for( size_t k = 0; k < items.size() && !cutOne; k++ )
            {
                if( items[k].value( "kind", std::string() ) != "segment" || items[k].value( "netName", std::string() ) != m.net
                    || items[k].value( "layer", std::string() ) != layer )
                    continue;

                for( int e = 0; e < 2 && !cutOne; e++ )
                {
                    const Pt P{ items[k].value( e ? "x2" : "x1", 0.0 ), items[k].value( e ? "y2" : "y1", 0.0 ) };
                    const Pt A0{ items[k].value( e ? "x1" : "x2", 0.0 ), items[k].value( e ? "y1" : "y2", 0.0 ) };
                    int      other = -1, oe = 0, meet = 0;

                    for( size_t j = 0; j < items.size(); j++ )
                    {
                        const json& o = items[j];

                        if( j == k || o.value( "netName", std::string() ) != m.net )
                            continue;

                        if( o.value( "kind", std::string() ) == "via" )
                        {
                            if( dist( P, { o.value( "x", 0.0 ), o.value( "y", 0.0 ) } ) <= o.value( "size", 0.0 ) / 2 )
                                meet += 2;

                            continue;
                        }

                        if( o.value( "layer", std::string() ) != layer )
                            continue;

                        const Pt a{ o.value( "x1", 0.0 ), o.value( "y1", 0.0 ) }, b{ o.value( "x2", 0.0 ), o.value( "y2", 0.0 ) };

                        if( dist( P, a ) < 2e-4 || dist( P, b ) < 2e-4 )
                        {
                            other = (int) j;
                            oe = dist( P, a ) < 2e-4 ? 0 : 1;
                            meet++;
                        }
                        else if( distPointSeg( P, a, b ) <= o.value( "width", 0.0 ) / 2 )
                        {
                            meet += 2;   // a tee
                        }
                    }

                    if( meet != 1 || (size_t) other < k )
                        continue;

                    bool onPad = false;

                    for( const OBST& o : R.obst )
                        onPad = onPad || ( o.kind == OBST::COPPER && o.net == m.net && AR::shapeGap( Shape::Circle( P[0], P[1], 0 ), *o.shape ) <= 1e-3 );

                    if( onPad )
                        continue;

                    const Pt     B0{ items[other].value( oe ? "x1" : "x2", 0.0 ), items[other].value( oe ? "y1" : "y2", 0.0 ) };
                    const Pt     u = unit( sub( A0, P ) ), v = unit( sub( B0, P ) );
                    const double c = dot( u, v );

                    if( c < -1e-3 || dist( A0, P ) < 1e-6 || dist( B0, P ) < 1e-6 )
                        continue;

                    const double w = std::min( items[k].value( "width", m.width ), items[other].value( "width", m.width ) );

                    if( c > 0.999 )
                        continue;   // doubled back on itself: nothing to cut

                    const double t = std::min( { dist( A0, P ) * 0.5, dist( B0, P ) * 0.5, std::max( 0.4, 2 * w ) } );
                    const Pt     A = add( P, mul( u, t ) ), B = add( P, mul( v, t ) );

                    if( t < 0.02 || !clearOfNew( A, B, w, m.net ) )
                    {
                        // No room to cut the corner: one of the two tracks is taken back along itself instead, to
                        // where the other leaves it at 45 degrees (a short hook back to a via, mostly).
                        bool pulled = false;

                        for( int side = 0; side < 2 && !pulled; side++ )
                        {
                            const Pt&    far_ = side == 0 ? A0 : B0;    // the far end of the track taken back
                            const Pt&    to = side == 0 ? B0 : A0;     // where the other one goes
                            const Pt     back = unit( sub( far_, P ) ), rel = sub( to, P );
                            const double along = dot( rel, back );
                            const Pt     off = sub( rel, mul( back, along ) );
                            const double s = along + std::hypot( off[0], off[1] );

                            if( s < 0.02 || s > dist( far_, P ) - 0.02 )
                                continue;

                            const Pt P2 = add( P, mul( back, s ) );

                            if( !clearOfNew( P2, to, w, m.net ) )
                                continue;

                            items[k][e ? "x2" : "x1"] = nm( P2[0] );
                            items[k][e ? "y2" : "y1"] = nm( P2[1] );
                            items[other][oe ? "x2" : "x1"] = nm( P2[0] );
                            items[other][oe ? "y2" : "y1"] = nm( P2[1] );
                            pulled = true;
                        }

                        cutOne = pulled;
                        continue;
                    }

                    items[k][e ? "x2" : "x1"] = nm( A[0] );
                    items[k][e ? "y2" : "y1"] = nm( A[1] );
                    items[other][oe ? "x2" : "x1"] = nm( B[0] );
                    items[other][oe ? "y2" : "y1"] = nm( B[1] );
                    items.push_back( segItem( A, B, w, layer, m.net, items[k].value( "conn", 0 ) ) );
                    cutOne = true;
                }
            }

            if( !cutOne )
                break;
        }
    }

    // ---- a connection is only reported as made when its two ends are one island with the new tracks on the board
    // (a lane that merely grazed its pad is trimmed away above, and would leave the net open without a word).  What
    // does not hold is taken off and given to the autorouter alone, once; what still does not hold is reported open.
    if( !openEnd && aRequest.value( "finish", true ) && !items.empty() )
    {
        auto asTracks = [&]( const json& aItems, std::vector<std::unique_ptr<PCB_TRACK>>& aOwned,
                             std::vector<const PCB_TRACK*>& aPtrs )
        {
            for( const json& it : aItems )
            {
                NETINFO_ITEM* net = aBoard->FindNet( wxString::FromUTF8( it.value( "netName", std::string() ) ) );
                std::unique_ptr<PCB_TRACK> t;

                if( it.value( "kind", std::string() ) == "via" )
                {
                    auto         via = std::make_unique<PCB_VIA>( const_cast<BOARD*>( aBoard ) );
                    PCB_LAYER_ID topL = F_Cu, bottomL = B_Cu;

                    if( it.contains( "span" ) && it["span"].is_array() && it["span"].size() == 2 )
                    {
                        const int a = aBoard->GetLayerID( wxString::FromUTF8( it["span"][0].get<std::string>() ) ),
                                  b = aBoard->GetLayerID( wxString::FromUTF8( it["span"][1].get<std::string>() ) );

                        if( a >= 0 && b >= 0 )
                        {
                            topL = ToLAYER_ID( a );
                            bottomL = ToLAYER_ID( b );
                        }
                    }

                    via->SetPosition( VECTOR2I( KiROUND( it.value( "x", 0.0 ) * 1e6 ), KiROUND( it.value( "y", 0.0 ) * 1e6 ) ) );
                    via->SetViaType( topL == F_Cu && bottomL == B_Cu ? VIATYPE::THROUGH : VIATYPE::BLIND );
                    via->SetLayerPair( topL, bottomL );
                    via->SetWidth( PADSTACK::ALL_LAYERS, KiROUND( it.value( "size", 0.5 ) * 1e6 ) );
                    via->SetDrill( KiROUND( it.value( "drill", 0.2 ) * 1e6 ) );
                    t = std::move( via );
                }
                else
                {
                    const int lid = aBoard->GetLayerID( wxString::FromUTF8( it.value( "layer", std::string() ) ) );

                    if( lid < 0 )
                        continue;

                    t = std::make_unique<PCB_TRACK>( const_cast<BOARD*>( aBoard ) );
                    t->SetStart( VECTOR2I( KiROUND( it.value( "x1", 0.0 ) * 1e6 ), KiROUND( it.value( "y1", 0.0 ) * 1e6 ) ) );
                    t->SetEnd( VECTOR2I( KiROUND( it.value( "x2", 0.0 ) * 1e6 ), KiROUND( it.value( "y2", 0.0 ) * 1e6 ) ) );
                    t->SetWidth( KiROUND( it.value( "width", 0.2 ) * 1e6 ) );
                    t->SetLayer( ToLAYER_ID( lid ) );
                }

                if( net )
                    t->SetNet( net );

                aPtrs.push_back( t.get() );
                aOwned.push_back( std::move( t ) );
            }
        };

        std::vector<size_t> apart;

        {
            std::vector<std::unique_ptr<PCB_TRACK>> owned;
            std::vector<const PCB_TRACK*>           ptrs = aBase;
            asTracks( items, owned, ptrs );

            std::unique_ptr<MDoc> now = AR::ReadModel( aBoard, ptrs );

            for( size_t i = 0; i < members.size(); i++ )
            {
                const MEMBER& m = members[i];
                const bool    direct = m.start == "direct" && m.end == "direct";

                if( !direct && stillOpen.count( m.net ) )
                    continue;

                MNet* net = now->netlist.nets.get( m.net );

                if( !net || net->clusters.size() < 2 )
                    continue;

                int ia = -1, ib = -1;

                for( size_t c = 0; c < net->clusters.size(); c++ )
                {
                    for( const MCond* cd : net->clusters[c]->items )
                    {
                        for( const Pt& p : cd->anchors )
                        {
                            if( ia < 0 && dist( p, m.a ) < 2e-3 )
                                ia = (int) c;

                            if( ib < 0 && dist( p, m.b ) < 2e-3 )
                                ib = (int) c;
                        }
                    }
                }

                if( ia >= 0 && ib >= 0 && ia != ib )
                    apart.push_back( i );
            }
        }

        if( !apart.empty() && aRequest.value( "no_lanes", false ) )
        {
            for( const size_t i : apart )
            {
                MEMBER& m = members[i];
                stillOpen.insert( m.net );
                m.start = m.end = "open";

                if( m.reason.empty() )
                    m.reason = "The tracks that were laid did not join the two ends.";
            }
        }
        else if( !apart.empty() )
        {
            std::set<std::string> again;
            json                  ends = json::object(), nets = json::array();

            for( const size_t i : apart )
            {
                const MEMBER& m = members[i];
                again.insert( m.net );
                nets.push_back( m.net );
                ends[m.net] = json::array( { json::array( { nm( m.a[0] ), nm( m.a[1] ) } ), json::array( { nm( m.b[0] ), nm( m.b[1] ) } ) } );
            }

            json kept = json::array();
            int  top = -1;

            for( const json& it : items )
            {
                if( !again.count( it.value( "netName", std::string() ) ) )
                {
                    top = std::max( top, it.value( "conn", 0 ) );
                    kept.push_back( it );
                }
            }

            items = kept;

            std::vector<std::unique_ptr<PCB_TRACK>> owned;
            std::vector<const PCB_TRACK*>           ptrs = aBase;
            asTracks( items, owned, ptrs );

            json request = aRequest;
            request["nets"] = nets;
            request["ends"] = ends;
            request["no_lanes"] = true;
            request["open_end"] = false;
            request.erase( "from" );

            const json sub = SketchRouteWith( aBoard, request, ptrs );
            std::map<std::string, std::string> lost;

            for( const json& f : sub.value( "failed", json::array() ) )
                lost[f.value( "net", std::string() )] = f.value( "reason", std::string() );

            if( sub.contains( "error" ) )
            {
                for( const std::string& n : again )
                    lost[n] = sub.value( "error", std::string() );
            }

            for( json it : sub.value( "items", json::array() ) )
            {
                it["conn"] = top + 1 + it.value( "conn", 0 );
                items.push_back( std::move( it ) );
            }

            for( const size_t i : apart )
            {
                MEMBER& m = members[i];
                m.lane.clear();
                m.body = false;
                m.start = m.end = "open";

                if( lost.count( m.net ) )
                {
                    stillOpen.insert( m.net );
                    m.reason = "The lane did not reach its pads.";
                }
                else
                {
                    stillOpen.erase( m.net );
                }
            }
        }
    }

    // ---- the report
    json ms = json::array();
    int  routed = 0;

    for( const int i : order )
    {
        MEMBER& m = members[i];
        const bool direct = m.start == "direct" && m.end == "direct";
        const bool open = !direct && stillOpen.count( m.net );

        if( !direct && !open )
        {
            if( m.start != "direct" )
                m.start = "routed";

            if( m.end != "direct" )
                m.end = "routed";
        }

        if( !open )
            routed++;
        else
        {
            // (an open ended group is laid as lanes only: the autorouter has no say in it)
            const std::string why = openEnd ? ( m.reason.empty() ? std::string( "There is no room for this track beside the others here." ) : m.reason )
                                            : m.reason.empty() ? std::string( "The autorouter found no way to finish this net within the design rules." )
                                                               : m.reason + " The autorouter found no other way.";
            failed.push_back( { { "net", m.net }, { "reason", why } } );
        }

        ms.push_back( { { "net", m.net }, { "width", m.width }, { "lane", m.body }, { "start", m.start }, { "end", m.end } } );

        if( !m.reason.empty() )
            ms.back()["note"] = m.reason;
    }

    int segs = 0, viaCount = 0;

    for( const json& it : items )
        ( it.value( "kind", std::string() ) == "via" ? viaCount : segs )++;

    out["routed"] = routed;
    out["failed"] = failed;
    out["segments"] = segs;
    out["vias"] = viaCount;
    out["bus"] = bus;
    out["members"] = ms;
    out["notes"] = notes;
    out["open_end"] = openEnd;
    return out;
}


// ---------------------------------------------------------------------------------------------- sketch placement

namespace
{

struct PART
{
    const FOOTPRINT* fp = nullptr;
    std::string      ref;
    double           x = 0, y = 0, rot = 0;      ///< as it stands
    Box              local{};                    ///< the courtyard's box in the footprint's own frame
    bool             back = false;
    double           nx = 0, ny = 0, nrot = 0;   ///< as placed
    bool             placed = false;
};

Pt rotated( const Pt& p, double deg )
{
    const double r = deg * M_PI / 180, c = std::cos( r ), s = std::sin( r );
    return { p[0] * c + p[1] * s, -p[0] * s + p[1] * c };
}

Pt unrotated( const Pt& p, double deg )
{
    const double r = deg * M_PI / 180, c = std::cos( r ), s = std::sin( r );
    return { p[0] * c - p[1] * s, p[0] * s + p[1] * c };
}

/// The courtyard (or, without one, the pads) as a box in the footprint's frame.
Box localBox( const FOOTPRINT* fp )
{
    const Pt     pos{ fp->GetPosition().x / 1e6, fp->GetPosition().y / 1e6 };
    const double rot = fp->GetOrientation().AsDegrees();
    double       x0 = 1e18, y0 = 1e18, x1 = -1e18, y1 = -1e18;

    auto grow = [&]( const Pt& abs )
    {
        const Pt l = unrotated( sub( abs, pos ), rot );
        x0 = std::min( x0, l[0] ); y0 = std::min( y0, l[1] );
        x1 = std::max( x1, l[0] ); y1 = std::max( y1, l[1] );
    };

    for( PCB_LAYER_ID side : { F_CrtYd, B_CrtYd } )
    {
        for( const auto& loop : CourtyardLoops( fp, side ) )
        {
            for( const auto& p : loop )
                grow( { p[0], p[1] } );
        }
    }

    if( x0 > x1 )
    {
        for( const PAD* pad : fp->Pads() )
        {
            const BOX2I bb = pad->GetBoundingBox();
            grow( { bb.GetLeft() / 1e6 - 0.25, bb.GetTop() / 1e6 - 0.25 } );
            grow( { bb.GetRight() / 1e6 + 0.25, bb.GetTop() / 1e6 - 0.25 } );
            grow( { bb.GetLeft() / 1e6 - 0.25, bb.GetBottom() / 1e6 + 0.25 } );
            grow( { bb.GetRight() / 1e6 + 0.25, bb.GetBottom() / 1e6 + 0.25 } );
        }
    }

    if( x0 > x1 )
        return { -0.5, -0.5, 0.5, 0.5 };

    return { x0, y0, x1, y1 };
}

/// The box of a part's courtyard on the board when it stands at (x, y) turned to rot.
Box boardBox( const Box& l, double x, double y, double rot )
{
    double x0 = 1e18, y0 = 1e18, x1 = -1e18, y1 = -1e18;

    for( const Pt& c : { Pt{ l[0], l[1] }, Pt{ l[2], l[1] }, Pt{ l[2], l[3] }, Pt{ l[0], l[3] } } )
    {
        const Pt a = rotated( c, rot );
        x0 = std::min( x0, x + a[0] ); y0 = std::min( y0, y + a[1] );
        x1 = std::max( x1, x + a[0] ); y1 = std::max( y1, y + a[1] );
    }

    return { x0, y0, x1, y1 };
}

double angleApart( double a, double b )
{
    double d = std::fmod( std::abs( a - b ), 360.0 );
    return d > 180 ? 360 - d : d;
}

double norm360( double a )
{
    a = std::fmod( a, 360.0 );

    if( a < 0 )
        a += 360;

    return std::abs( a - 360 ) < 1e-9 ? 0 : a;
}

/// The point at arc length s along the path and the direction there (past the ends the path runs on straight).
void pathAt( const std::vector<Pt>& p, double s, Pt& at, Pt& dir )
{
    double run = 0;

    for( size_t i = 1; i < p.size(); i++ )
    {
        const double l = dist( p[i - 1], p[i] );

        if( s <= run + l || i + 1 == p.size() )
        {
            dir = unit( sub( p[i], p[i - 1] ) );
            at = add( p[i - 1], mul( dir, s - run ) );
            return;
        }

        run += l;
    }

    at = p.front();
    dir = { 1, 0 };
}

double paramOf( const std::vector<Pt>& p, const Pt& q )
{
    double best = 1e18, at = 0, run = 0;

    for( size_t i = 1; i < p.size(); i++ )
    {
        const Pt     d = sub( p[i], p[i - 1] );
        const double l = len( d );
        const double t = l > 1e-12 ? std::clamp( dot( sub( q, p[i - 1] ), d ) / ( l * l ), 0.0, 1.0 ) : 0;
        const double dd = dist( q, add( p[i - 1], mul( d, t ) ) );

        if( dd < best )
        {
            best = dd;
            at = run + t * l;
        }

        run += l;
    }

    return at;
}

bool boxesMeet( const Box& a, const Box& b, double gap )
{
    return a[0] < b[2] + gap && b[0] < a[2] + gap && a[1] < b[3] + gap && b[1] < a[3] + gap;
}

} // namespace


json SketchPlaceJson( const BOARD* aBoard, const json& aRequest )
{
    std::vector<Pt> path = pathOf( aRequest.value( "path", json::array() ) );

    if( path.size() < 2 )
        return { { "error", "The sketch needs at least two points." } };

    const double      spacing = std::max( 0.0, aRequest.value( "spacing", 0.5 ) );
    const std::string rotate = aRequest.value( "rotate", std::string( "keep" ) );
    const double      step = aRequest.value( "angle_step", 45.0 );
    const double      grid = aRequest.value( "grid", 0.0 );
    const double      total = pathLength( path );
    bool              closed = aRequest.contains( "closed" ) && aRequest["closed"].is_boolean()
                                       ? aRequest["closed"].get<bool>()
                                       : ( path.size() >= 4 && dist( path.front(), path.back() ) < std::max( 1.0, 0.08 * total ) );
    json notes = json::array(), unknown = json::array(), unplaced = json::array();

    // ---- the parts
    std::map<std::string, const FOOTPRINT*> byRef;

    for( const FOOTPRINT* fp : aBoard->Footprints() )
        byRef[fp->GetReference().ToStdString()] = fp;

    std::vector<PART>         parts;
    std::set<const FOOTPRINT*> moving;

    if( aRequest.contains( "footprints" ) && aRequest["footprints"].is_array() )
    {
        for( const json& r : aRequest["footprints"] )
        {
            if( !r.is_string() )
                continue;

            auto it = byRef.find( r.get<std::string>() );

            if( it == byRef.end() )
            {
                unknown.push_back( r );
                continue;
            }

            if( !moving.insert( it->second ).second )
                continue;

            if( it->second->IsLocked() )
            {
                notes.push_back( it->first + " is locked and stays where it is." );
                moving.erase( it->second );
                continue;
            }

            PART p;
            p.fp = it->second;
            p.ref = it->first;
            p.x = p.fp->GetPosition().x / 1e6;
            p.y = p.fp->GetPosition().y / 1e6;
            p.rot = p.fp->GetOrientation().AsDegrees();
            p.back = p.fp->GetLayer() == B_Cu;
            p.local = localBox( p.fp );
            parts.push_back( p );
        }
    }

    if( parts.empty() )
        return { { "error", "Select the footprints to place first." }, { "unknown", unknown } };

    // ---- their order
    std::string order = aRequest.value( "order", std::string( closed ? "net" : "path" ) );

    if( order == "ref" )
    {
        std::stable_sort( parts.begin(), parts.end(), []( const PART& a, const PART& b )
        {
            return StrNumCmp( wxString::FromUTF8( a.ref ), wxString::FromUTF8( b.ref ), CMP_T::IGNORE_CASE ) < 0;
        } );
    }
    else if( order == "net" )
    {
        // the part with the most pads first, then always the one that shares the most small nets with those before it
        std::map<int, int> netUse;
        std::vector<std::set<int>> nets( parts.size() );

        for( size_t i = 0; i < parts.size(); i++ )
        {
            for( const PAD* pad : parts[i].fp->Pads() )
            {
                if( pad->GetNetCode() > 0 )
                    nets[i].insert( pad->GetNetCode() );
            }

            for( int n : nets[i] )
                netUse[n]++;
        }

        std::vector<PART> sorted;
        std::vector<bool> used( parts.size(), false );
        std::set<int>     have;

        for( size_t k = 0; k < parts.size(); k++ )
        {
            int    best = -1;
            double bestScore = -1;

            for( size_t i = 0; i < parts.size(); i++ )
            {
                if( used[i] )
                    continue;

                double score = 0;

                for( int n : nets[i] )
                {
                    if( have.count( n ) && netUse[n] <= 6 )
                        score += 1.0;
                }

                score = score * 1000 + ( sorted.empty() ? (double) parts[i].fp->Pads().size() : 0 ) - i * 1e-3;

                if( score > bestScore )
                {
                    bestScore = score;
                    best = (int) i;
                }
            }

            used[best] = true;
            have.insert( nets[best].begin(), nets[best].end() );
            sorted.push_back( parts[best] );
        }

        parts = sorted;
    }
    else if( !closed )
    {
        std::stable_sort( parts.begin(), parts.end(), [&]( const PART& a, const PART& b )
        {
            return paramOf( path, { a.x, a.y } ) < paramOf( path, { b.x, b.y } );
        } );
    }

    auto snap = [&]( double v ) { return grid > 0 ? std::round( v / grid ) * grid : v; };

    // the part's origin when its courtyard's middle sits at a point
    auto originFor = [&]( const PART& p, const Pt& mid, double rot ) -> Pt
    {
        const Pt c = rotated( { ( p.local[0] + p.local[2] ) / 2, ( p.local[1] + p.local[3] ) / 2 }, rot );
        return { snap( mid[0] - c[0] ), snap( mid[1] - c[1] ) };
    };

    // the courtyards that stay
    struct FIXED
    {
        Box  box{};
        bool back = false;
    };

    std::vector<FIXED> fixed;

    for( const FOOTPRINT* fp : aBoard->Footprints() )
    {
        if( moving.count( fp ) )
            continue;

        fixed.push_back( { boardBox( localBox( fp ), fp->GetPosition().x / 1e6, fp->GetPosition().y / 1e6, fp->GetOrientation().AsDegrees() ),
                           fp->GetLayer() == B_Cu } );
    }

    if( !closed )
    {
        // ---- along the line
        auto rotFor = [&]( const PART& p, const Pt& dir ) -> double
        {
            if( rotate != "along" && rotate != "across" )
                return p.rot;

            double a = std::atan2( dir[1], dir[0] ) * 180 / M_PI;

            if( step > 0 )
                a = std::round( a / step ) * step;

            Pt t{ std::cos( a * M_PI / 180 ), std::sin( a * M_PI / 180 ) };

            if( rotate == "across" )
                t = perp( t );

            const bool   wide = ( p.local[2] - p.local[0] ) >= ( p.local[3] - p.local[1] );
            // the footprint's x axis lies along (cos r, -sin r) on the board, its y axis along (sin r, cos r)
            const double r = wide ? std::atan2( -t[1], t[0] ) * 180 / M_PI : std::atan2( t[0], t[1] ) * 180 / M_PI;
            const double r0 = norm360( r ), r1 = norm360( r + 180 );
            return angleApart( r0, p.rot ) <= angleApart( r1, p.rot ) ? r0 : r1;
        };

        auto extent = [&]( const PART& p, double rot, const Pt& dir )
        {
            double lo = 1e18, hi = -1e18;

            for( const Pt& c : { Pt{ p.local[0], p.local[1] }, Pt{ p.local[2], p.local[1] }, Pt{ p.local[2], p.local[3] }, Pt{ p.local[0], p.local[3] } } )
            {
                const double v = dot( rotated( c, rot ), dir );
                lo = std::min( lo, v );
                hi = std::max( hi, v );
            }

            return hi - lo;
        };

        const size_t        n = parts.size();
        std::vector<double> at( n, 0 ), ext( n, 0 ), rots( n, 0 );

        for( size_t i = 0; i < n; i++ )
            at[i] = n > 1 ? total * i / ( n - 1 ) : total / 2;

        double over = 0;

        for( int pass = 0; pass < 3; pass++ )
        {
            for( size_t i = 0; i < n; i++ )
            {
                Pt p{}, d{};
                pathAt( path, at[i], p, d );
                rots[i] = rotFor( parts[i], d );
                ext[i] = extent( parts[i], rots[i], d );
            }

            double need = n ? ( ext[0] + ext[n - 1] ) / 2 : 0;

            for( size_t i = 1; i < n; i++ )
                need += ( ext[i - 1] + ext[i] ) / 2 + spacing;

            const double slack = n > 1 ? std::max( 0.0, total - need ) / ( n - 1 ) : 0;
            over = std::max( 0.0, need - total );
            double s = n > 1 ? ext[0] / 2 : total / 2;

            for( size_t i = 0; i < n; i++ )
            {
                if( i )
                    s += ( ext[i - 1] + ext[i] ) / 2 + spacing + slack;

                at[i] = s;
            }
        }

        if( over > 0.01 )
        {
            char buf[160];
            snprintf( buf, sizeof( buf ), "The line is %.1f mm shorter than the parts need at this spacing: they run on past its end.", over );
            notes.push_back( buf );
        }

        for( size_t i = 0; i < n; i++ )
        {
            Pt p{}, d{};
            pathAt( path, at[i], p, d );
            const Pt o = originFor( parts[i], p, rots[i] );
            parts[i].nx = o[0];
            parts[i].ny = o[1];
            parts[i].nrot = rots[i];
            parts[i].placed = true;
        }
    }
    else
    {
        // ---- inside the loop: row by row from its top left, each part at the first place it fits
        std::vector<Pt> poly = simplify( path, 0.05 );

        if( dist( poly.front(), poly.back() ) < 1e-6 )
            poly.pop_back();

        if( poly.size() < 3 )
            return { { "error", "The loop needs at least three corners." } };

        double x0 = 1e18, y0 = 1e18, x1 = -1e18, y1 = -1e18;

        for( const Pt& p : poly )
        {
            x0 = std::min( x0, p[0] ); y0 = std::min( y0, p[1] );
            x1 = std::max( x1, p[0] ); y1 = std::max( y1, p[1] );
        }

        const double scan = grid > 0 ? grid : 0.25;

        auto inside = [&]( const Box& b )
        {
            for( const Pt& c : { Pt{ b[0], b[1] }, Pt{ b[2], b[1] }, Pt{ b[2], b[3] }, Pt{ b[0], b[3] }, Pt{ ( b[0] + b[2] ) / 2, b[1] },
                                 Pt{ ( b[0] + b[2] ) / 2, b[3] }, Pt{ b[0], ( b[1] + b[3] ) / 2 }, Pt{ b[2], ( b[1] + b[3] ) / 2 } } )
            {
                if( !AR::pointInPoly( poly, c[0], c[1] ) )
                    return false;
            }

            for( const Pt& v : poly )
            {
                if( v[0] > b[0] && v[0] < b[2] && v[1] > b[1] && v[1] < b[3] )
                    return false;
            }

            return true;
        };

        std::vector<FIXED> taken = fixed;

        for( PART& p : parts )
        {
            const Box    b0 = boardBox( p.local, 0, 0, p.rot );
            const double w = b0[2] - b0[0], h = b0[3] - b0[1];
            bool         done = false;

            for( double y = y0; y + h <= y1 + 1e-9 && !done; y += scan )
            {
                for( double x = x0; x + w <= x1 + 1e-9 && !done; x += scan )
                {
                    Pt  o = originFor( p, { x + w / 2, y + h / 2 }, p.rot );
                    Box b = boardBox( p.local, o[0], o[1], p.rot );

                    if( !inside( b ) )
                        continue;

                    bool clash = false;

                    for( const FIXED& f : taken )
                    {
                        if( f.back == p.back && boxesMeet( b, f.box, spacing - 1e-9 ) )
                        {
                            clash = true;
                            break;
                        }
                    }

                    if( clash )
                        continue;

                    p.nx = o[0];
                    p.ny = o[1];
                    p.nrot = p.rot;
                    p.placed = true;
                    taken.push_back( { b, p.back } );
                    done = true;
                }
            }

            if( !done )
                unplaced.push_back( p.ref );
        }

        if( !unplaced.empty() )
            notes.push_back( "The loop has no room left for " + std::to_string( unplaced.size() ) + ( unplaced.size() == 1 ? " part" : " parts" )
                             + " at this spacing: they stay where they were." );
    }

    json placements = json::array();

    for( const PART& p : parts )
    {
        if( !p.placed )
            continue;

        placements.push_back( { { "ref", p.ref }, { "id", p.fp->m_Uuid.AsStdString() }, { "x", nm( p.nx ) }, { "y", nm( p.ny ) },
                                { "rot", norm360( p.nrot ) }, { "side", p.back ? "back" : "front" } } );
    }

    return { { "mode", closed ? "area" : "line" }, { "placements", placements }, { "unplaced", unplaced }, { "unknown", unknown },
             { "notes", notes } };
}

} // namespace ANALYSIS
