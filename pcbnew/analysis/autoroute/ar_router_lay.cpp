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

// router/route.ts, lines 1701 to 1892: mitred corners, laying a found route and taking one up again, and which
// routes to take up for a connection that cannot get through.

#include <unordered_set>
#include "ar_router.h"
#include "ar_ripcut.h"
#include "ar_router_util.h"

namespace ANALYSIS
{
namespace AR
{

namespace
{

// Rip-up by minimum cut: what taking a route up costs (mm of detour), and what a route the plan fought for costs of it.
const double CUT_RIP_MM = 4, PLAN_RIP = 0.5;
/// corners.ts: a corner this sharp or sharper counts as square.
const double SQUARE_MAX = 91;

int sgn( int v )
{
    return ( v > 0 ) - ( v < 0 );
}

/// corners.ts cornerAngle: the interior angle at v between the pieces to p and to q, in degrees.
double cornerAngle( const Pt& v, const Pt& p, const Pt& q )
{
    const double ux = p[0] - v[0], uy = p[1] - v[1], wx = q[0] - v[0], wy = q[1] - v[1];
    const double lu = jsHypot( ux, uy ), lw = jsHypot( wx, wy );

    if( lu < 1e-6 || lw < 1e-6 )
        return 180;

    return jsAcos( std::max( -1.0, std::min( 1.0, ( ux * wx + uy * wy ) / ( lu * lw ) ) ) ) * 180 / M_PI;
}

Box bbOf( const Shape& s )
{
    if( s.t == Shape::CIRCLE )
        return { s.x - s.r, s.y - s.r, s.x + s.r, s.y + s.r };

    return { std::min( s.a[0], s.b[0] ) - s.r, std::min( s.a[1], s.b[1] ) - s.r, std::max( s.a[0], s.b[0] ) + s.r, std::max( s.a[1], s.b[1] ) + s.r };
}

} // namespace

/// The grid cells a search inside the corridor may not enter, outside its tiles except near the ends (written only
/// inside the search window: the search reads nothing beyond it).
U8 Router::corridorMask( const Corridor& cor, const std::vector<Pt>& ends, double open, const Win& win )
{
    const PlanResult& pl = *gplan;
    const int         k = pl.k;
    U8                mk_( (size_t) G.W * G.H, 0 );

    for( int iy = win.y0; iy <= win.y1; iy++ )
        std::fill( mk_.begin() + iy * G.W + win.x0, mk_.begin() + iy * G.W + win.x1 + 1, 1 );

    for( size_t r = 0; r < cor.tiles.size(); r++ )
    {
        if( !cor.tiles[r] )
            continue;

        const int tx = (int) r % pl.nx, ty = (int) r / pl.nx;

        for( int iy = ty * k; iy < std::min( G.H, ( ty + 1 ) * k ); iy++ )
            std::fill( mk_.begin() + iy * G.W + tx * k, mk_.begin() + iy * G.W + std::min( G.W, ( tx + 1 ) * k ), 0 );
    }

    const int R = (int) std::ceil( open / G.g );

    for( const Pt& p : ends )
    {
        const int cx = (int) jsRound( ( p[0] - G.ox ) / G.g ), cy = (int) jsRound( ( p[1] - G.oy ) / G.g );

        for( int iy = std::max( 0, cy - R ); iy <= std::min( G.H - 1, cy + R ); iy++ )
        {
            const int from = iy * G.W + std::max( 0, cx - R ), to = iy * G.W + std::min( G.W, cx + R + 1 );

            if( to > from )
                std::fill( mk_.begin() + from, mk_.begin() + to, 0 );
        }
    }

    return mk_;
}

/// Chamfer the 90 degree corners the search was forced into, as far as the neighbouring copper allows.
std::vector<Node> Router::mitre( const std::vector<Node>& nodes, const std::vector<U16>& maps )
{
    const int         maxCells = (int) std::max( 1.0, jsRound( W.mitre / G.g ) );
    std::vector<Node> out{ nodes[0] };
    const int         nn = (int) nodes.size();

    auto run = []( const Node& a, const Node& b ) { return std::max( std::abs( b.ix - a.ix ), std::abs( b.iy - a.iy ) ); };

    auto corner = [&]( int i )
    {
        if( i <= 0 || i >= nn - 1 )
            return 0;

        const Node& a = nodes[i - 1];
        const Node& b = nodes[i];
        const Node& c = nodes[i + 1];

        if( a.l != b.l || b.l != c.l )
            return 0;

        int d = std::abs( dirOf( b.ix - a.ix, b.iy - a.iy ) - dirOf( c.ix - b.ix, c.iy - b.iy ) );
        return std::min( d, 8 - d );
    };

    for( int i = 1; i < nn; i++ )
    {
        const Node b = nodes[i];

        if( corner( i ) == 2 )
        {
            const Node a = out.back(), c = nodes[i + 1];
            const int  la = run( a, b ), lc = run( b, c );
            const int  ia[2] = { sgn( b.ix - a.ix ), sgn( b.iy - a.iy ) }, oc[2] = { sgn( c.ix - b.ix ), sgn( c.iy - b.iy ) };
            const bool endA = corner( i - 1 ) == 0 && out.size() == 1, endC = i + 1 == nn - 1;
            int        mm_ = std::min( { maxCells, endA ? la : la >> 1, endC ? lc : lc >> 1 } );
            bool       done = false;

            for( ; mm_ >= 1 && !done; mm_-- )
            {
                const Node p1{ b.ix - ia[0] * mm_, b.iy - ia[1] * mm_, b.l }, p2{ b.ix + oc[0] * mm_, b.iy + oc[1] * mm_, b.l };
                const int  sx = sgn( p2.ix - p1.ix ), sy = sgn( p2.iy - p1.iy ), n = run( p1, p2 );
                bool       ok = true;

                for( int k = 1; k < n && ok; k++ )
                {
                    if( maps[b.l][( p1.iy + sy * k ) * G.W + p1.ix + sx * k] )
                        ok = false;
                }

                if( ok )
                {
                    if( p1.ix != a.ix || p1.iy != a.iy )
                        out.push_back( p1 );

                    out.push_back( p2 );
                    done = true;

                    if( p2.ix == c.ix && p2.iy == c.iy )
                        i++;
                }
            }

            if( done )
                continue;
        }

        out.push_back( b );
    }

    return simplify( out );
}

/// No square corners (the person's rule): wherever two tracks of a net meet end to end on a layer at 90 degrees or
/// sharper, cut the corner with a 45 degree piece, as long as it keeps every clearance.  The grid search already
/// mitres what it can (mitre()); this catches the rest: bends it was squeezed into, and the bends between a pad's stub
/// and the route.  Antenna and RF nets keep their corners, those are drawn on purpose.  What cannot be cut even by a
/// hair is left for review_design to report.
void Router::unsquare()
{
    struct End
    {
        ConnP     c;
        ObstacleP o;
        bool      atA;
    };

    std::vector<ConnP> live;

    for( const ConnP& c : conns )
    {
        if( c->nodes && kindOf( c->net ) != "rf" )
            live.push_back( c );
    }

    if( live.empty() )
        return;

    auto kf = []( int l, const std::string& net, const Pt& p ) { return std::to_string( l ) + "\n" + net + "\n" + key3( p ); };
    auto kc = []( int l, const std::string& net ) { return std::to_string( l ) + "\n" + net; };

    // the board's own copper of each net: a bend on a pad or via is hidden under it, and a track already on the board
    // is not ours to move
    std::unordered_set<std::string>                      fixedEnds;
    std::unordered_map<std::string, std::vector<ShapeP>> cover;

    for( auto& [net, list] : G.obstacles )
    {
        if( net.empty() )
            continue;

        for( const ObstacleP& ob : list )
        {
            if( ob->pad || ob->shape->t == Shape::CIRCLE )
            {
                for( int l : ob->layers )
                    cover[kc( l, net )].push_back( ob->shape );
            }
            else if( ob->shape->t == Shape::SEG || ob->shape->t == Shape::PATH )
            {
                for( int l : ob->layers )
                {
                    if( ob->shape->t == Shape::SEG )
                    {
                        fixedEnds.insert( kf( l, net, ob->shape->a ) );
                        fixedEnds.insert( kf( l, net, ob->shape->b ) );
                    }
                    else
                    {
                        for( const Pt& q : ob->shape->pts )
                            fixedEnds.insert( kf( l, net, q ) );
                    }

                    Shape bare = *ob->shape;
                    bare.r = 0;
                    cover[kc( l, net )].push_back( mk( bare ) );
                }
            }
            else
            {
                for( int l : ob->layers )
                    cover[kc( l, net )].push_back( ob->shape );
            }
        }
    }

    for( const ConnP& c : live )
        place( *c, -1 );

    for( int round = 0; round < 4; round++ )
    {
        JsMap<std::string, std::vector<End>> ends;
        std::vector<ConnP>                   all;

        for( const ConnP& c : conns )
        {
            if( c->nodes )
                all.push_back( c );
        }

        for( const ConnP& c : all )
        {
            for( const ObstacleP& o : c->shapes )
            {
                const ShapeP& sh = o->shape;

                if( sh->t == Shape::CIRCLE )
                {
                    for( int l : o->layers )
                    {
                        std::vector<ShapeP>& e = cover[kc( l, c->net )];

                        if( std::find( e.begin(), e.end(), sh ) == e.end() )
                            e.push_back( sh );
                    }

                    continue;
                }

                if( sh->t != Shape::SEG )
                    continue;

                for( bool atA : { true, false } )
                    ends.at( kf( o->layers[0], c->net, atA ? sh->a : sh->b ) ).push_back( { c, o, atA } );
            }
        }

        auto degree = [&]( const std::string& k )
        {
            const std::vector<End>* e = ends.get( k );
            return ( e ? (int) e->size() : 0 ) + ( fixedEnds.count( k ) ? 1 : 0 );
        };

        std::unordered_set<const Obstacle*> touched;
        int                                 cut = 0;

        // cutting a corner adds no key to `ends` and only reads the lists, so the walk is over the keys as they stood
        for( auto& [k, list] : ends )
        {
            if( list.size() != 2 || fixedEnds.count( k ) )
                continue;

            const End   e1 = list[0], e2 = list[1];
            const ConnP c = e1.c;

            if( kindOf( c->net ) == "rf" || touched.count( e1.o.get() ) || touched.count( e2.o.get() ) )
                continue;

            // changed in place, as route.ts does: whoever holds the shape sees the cut corner
            Shape&   s1 = const_cast<Shape&>( *e1.o->shape );
            Shape&   s2 = const_cast<Shape&>( *e2.o->shape );
            const Pt v = e1.atA ? s1.a : s1.b;
            const Pt o1 = e1.atA ? s1.b : s1.a, o2 = e2.atA ? s2.b : s2.a;

            if( cornerAngle( v, o1, o2 ) > SQUARE_MAX )
                continue;

            const int l = e1.o->layers[0];
            bool      covered = false;

            if( auto it = cover.find( kc( l, c->net ) ); it != cover.end() )
            {
                for( const ShapeP& sh : it->second )
                {
                    if( pointGap( *sh, v[0], v[1] ) <= 1e-6 )
                    {
                        covered = true;
                        break;
                    }
                }
            }

            if( covered )
                continue;

            // another route of the net that tees in here, onto the middle of one of these two: cutting would leave it hanging
            bool tee = false;

            for( const ConnP& d : all )
            {
                if( d->net != c->net )
                    continue;

                for( const ObstacleP& o : d->shapes )
                {
                    if( o != e1.o && o != e2.o && o->layers[0] == l && o->shape->t == Shape::SEG )
                    {
                        Shape bare = *o->shape;
                        bare.r = 0;

                        if( pointGap( bare, v[0], v[1] ) <= 1e-4 )
                        {
                            tee = true;
                            break;
                        }
                    }
                }

                if( tee )
                    break;
            }

            if( tee )
                continue;

            const double L1 = jsHypot( o1[0] - v[0], o1[1] - v[1] ), L2 = jsHypot( o2[0] - v[0], o2[1] - v[1] );

            // the far end may be a bend of its own, which needs room too
            auto cap = [&]( double L, const Pt& o ) { return degree( kf( l, c->net, o ) ) == 2 ? L / 2 : L - 0.02; };

            const double most = std::min( cap( L1, o1 ), cap( L2, o2 ) );

            if( most <= 0.01 )
                continue;

            const Pt     u1{ ( o1[0] - v[0] ) / L1, ( o1[1] - v[1] ) / L1 }, u2{ ( o2[0] - v[0] ) / L2, ( o2[1] - v[1] ) / L2 };
            const double w = std::max( s1.r, s2.r );
            const double clr = std::max( e1.o->clr, e2.o->clr );

            for( double d : { std::min( 1.0, 4 * w ), 3 * w, 2 * w, 1.5 * w, w, 0.75 * w, 0.5 * w, 0.3 * w, 0.02 } )
            {
                if( !( d <= most + 1e-9 ) )
                    continue;

                const Pt    p1{ r6( v[0] + u1[0] * d ), r6( v[1] + u1[1] * d ) }, p2{ r6( v[0] + u2[0] * d ), r6( v[1] + u2[1] * d ) };
                const Shape piece = Shape::Seg( p1, p2, w );
                cur.reset();
                curSoft = false;

                if( !clearOf( piece, l, c->net, clr ) )
                    continue;

                ( e1.atA ? s1.a : s1.b ) = p1;
                ( e2.atA ? s2.a : s2.b ) = p2;
                ObstacleP ob = std::make_shared<Obstacle>();
                ob->net = c->net; ob->layers = { l }; ob->shape = mk( piece ); ob->clr = clr;
                c->shapes.push_back( ob );
                touched.insert( e1.o.get() );
                touched.insert( e2.o.get() );
                touched.insert( ob.get() );
                cut++;
                stat.cornersCut++;
                break;
            }
        }

        if( !cut )
            break;
    }

    for( const ConnP& c : live )
        place( *c, 1 );
}

/// Lay a found route: its copper becomes an obstacle for every other net.
void Router::commit( const ConnP& conn, const Found& found )
{
    const ProbeResult&       res = found.res;
    const bool               flip = found.flip;
    const std::vector<Node>& nodes = res.nodes;
    const double             w = conn->cls->width;
    std::vector<int>         all;

    for( size_t i = 0; i < G.layers.size(); i++ )
        all.push_back( (int) i );

    std::vector<ObstacleP> shapes;
    std::vector<int>       viaCells;
    const double           clr = conn->cls->clr;
    const NetInfoP         net = netOf( conn->net );
    // thru cells are only known while the net is lifted
    // Only a plated hole of a pad or of copper already on the board saves a via.  A via of another connection of this
    // net does not: that connection may be ripped and laid elsewhere later, which would leave this one changing layer
    // in thin air.
    std::unordered_set<int> holes;

    if( const std::vector<ObstacleP>* list = G.obstacles.get( conn->net ) )
    {
        for( const ObstacleP& o : *list )
        {
            if( o->thru )
                holes.insert( (int) ( jsRound( ( ( *o->thru )[1] - G.oy ) / G.g ) * G.W + jsRound( ( ( *o->thru )[0] - G.ox ) / G.g ) ) );
        }
    }

    lift( *net, 1, conn->cls );

    for( size_t i = 0; i + 1 < nodes.size(); i++ )
    {
        const Node& a = nodes[i];
        const Node& b = nodes[i + 1];

        if( a.l != b.l )
        {
            const int gi = a.iy * G.W + a.ix;

            if( ( !G.thru[gi] || !holes.count( gi ) ) && std::find( viaCells.begin(), viaCells.end(), gi ) == viaCells.end() )
            {
                viaCells.push_back( gi );
                const Pt  p = mm( a.ix, a.iy );
                ObstacleP o = std::make_shared<Obstacle>();
                o->net = conn->net; o->layers = all; o->shape = mk( Shape::Circle( p[0], p[1], conn->cls->viaD / 2 ) );
                o->clr = std::max( clr, G.holeClr + HOLE_SLACK - ( conn->cls->viaD - conn->cls->viaDrill ) / 2 );
                shapes.push_back( o );
            }
        }
        else
        {
            ObstacleP o = std::make_shared<Obstacle>();
            o->net = conn->net; o->layers = { a.l }; o->shape = mk( Shape::Seg( mm( a.ix, a.iy ), mm( b.ix, b.iy ), w / 2 ) ); o->clr = clr;
            shapes.push_back( o );
        }
    }

    lift( *net, -1, conn->cls );
    conn->nodes = std::make_shared<std::vector<Node>>( nodes );
    conn->shapes = shapes;
    conn->viaCells = viaCells;
    conn->stubs.clear();
    conn->feat = featuresOf( G, nodes, pref );
    conn->zoneEnd = found.zoneEnd;
    const AnchorP A = flip ? conn->b : conn->a, B = flip ? conn->a : conn->b;
    const Node    first = nodes[0], last = nodes.back();

    // the stub from a pad's centre to the first grid node necks down to the pad's own width: a wide supply track drawn
    // from the middle of a narrow pad would reach past the pad towards its neighbour (Ledify U6: 0.08 mm from SW)
    auto piece = [&]( const Pt& from, const Pt& to, int l, double sw, int pid )
    {
        if( jsHypot( to[0] - from[0], to[1] - from[1] ) > 1e-4 )
        {
            conn->stubs.push_back( { from, to, l, pid } );
            ObstacleP o = std::make_shared<Obstacle>();
            o->net = conn->net; o->layers = { l }; o->shape = mk( Shape::Seg( from, to, sw / 2 ) ); o->clr = clr;
            conn->shapes.push_back( o );
        }
    };

    auto stub = [&]( const Anchor& anchor, const Node& n, const std::optional<Pt>& esc )
    {
        const Pt     p = mm( n.ix, n.iy );
        const double sw = anchor.narrow && *anchor.narrow ? std::min( w, *anchor.narrow ) : w;

        if( esc )
        {
            piece( anchor.p, *esc, n.l, sw, anchor.pid );
            piece( *esc, p, n.l, sw, 0 );
        }
        else
        {
            piece( anchor.p, p, n.l, sw, anchor.pid );
        }
    };

    stub( *A, first, found.esc[0] );

    if( !res.onTerm )
        stub( *B, last, found.esc[1] );

    conn->landed = -1;

    if( res.onTerm )
    {
        if( const int* o = found.owner.get( last.l * G.W * G.H + last.iy * G.W + last.ix ) )
            conn->landed = *o;
    }

    place( *conn, 1 );
}

/// Take a laid route (and every route that joined it mid-track) off the board again.
void Router::rip( const ConnP& conn, std::vector<ConnP>* out )
{
    if( !conn->nodes )
        return;

    place( *conn, -1 );
    conn->nodes.reset();
    conn->shapes.clear();
    conn->viaCells.clear();
    conn->stubs.clear();
    conn->pair = false;

    if( out )
        out->push_back( conn );

    if( conn->ends )
    {
        conn->a = conn->ends->first;
        conn->b = conn->ends->second;
        conn->ends.reset();
    }

    for( size_t i = 0; i < conns.size(); i++ )
    {
        const ConnP c = conns[i];

        if( c->nodes && c->landed == conn->id )
            rip( c, out );
    }
}

/// Routes of other nets laid in this run that a candidate route would run into.
std::vector<ConnP> Router::blockers( const Conn& conn, const ProbeResult& res )
{
    struct MINE
    {
        std::vector<int> l;
        Shape            s;
        Box              bb;
    };

    const double             w = conn.cls->width;
    std::vector<MINE>        mine;
    const std::vector<Node>& nodes = res.nodes;
    std::vector<int>         all;

    for( size_t k = 0; k < G.layers.size(); k++ )
        all.push_back( (int) k );

    for( size_t i = 0; i + 1 < nodes.size(); i++ )
    {
        const Node& a = nodes[i];
        const Node& b = nodes[i + 1];

        if( a.l != b.l )
        {
            const Pt    p = mm( a.ix, a.iy );
            const Shape sh = Shape::Circle( p[0], p[1], conn.cls->viaD / 2 );
            mine.push_back( { all, sh, bbOf( sh ) } );
        }
        else
        {
            const Shape sh = Shape::Seg( mm( a.ix, a.iy ), mm( b.ix, b.iy ), w / 2 );
            mine.push_back( { { a.l }, sh, bbOf( sh ) } );
        }
    }

    std::vector<ConnP> out;

    for( const ConnP& o : conns )
    {
        if( !o->nodes || o->net == conn.net )
            continue;

        const double need = std::max( conn.cls->clr, o->cls->clr ) + G.margin + G.g * 1.5;
        bool         hit = false;

        for( const ObstacleP& sh : o->shapes )
        {
            const Box ob = bbOf( *sh->shape );

            for( const MINE& mn : mine )
            {
                if( ob[0] > mn.bb[2] + need || ob[2] < mn.bb[0] - need || ob[1] > mn.bb[3] + need || ob[3] < mn.bb[1] - need )
                    continue;

                if( std::none_of( sh->layers.begin(), sh->layers.end(), [&]( int x ) { return has( mn.l, x ); } ) )
                    continue;

                if( shapeGap( *sh->shape, mn.s ) < need )
                {
                    hit = true;
                    break;
                }
            }

            if( hit )
                break;
        }

        if( hit )
            out.push_back( o );
    }

    return out;
}

/// What taking a laid route up and laying it again costs, in mm of detour (Copper's rip price): 4 mm, times its width
/// over the narrowest, eight times for a critical net, less for a route that already wanders, and more each time
/// taking it up did not pay.  A route the global plan had to fight for costs PLAN_RIP of that: it is taken up first.
double Router::ripPrice( const Conn& o )
{
    if( !wmin )
    {
        double w = INF;

        for( const ConnP& c : conns )
            w = std::min( w, c->cls->width );

        wmin = std::max( 0.05, std::isfinite( w ) ? w : 0.2 );
    }

    const bool   crit = isCritical( o.net, kindOf( o.net ) ) || netOf( o.net )->guide.rank < INF;
    const double wander = std::max( 1.0, ( o.feat ? o.feat->length : o.len ) / std::max( o.len, 0.1 ) );
    return CUT_RIP_MM * std::max( 1.0, o.cls->width / wmin ) * ( crit ? 8 : 1 ) * ( contested( o ) ? PLAN_RIP : 1 ) / wander + ripHist.value( o.id, 0 );
}

/// The routes of other nets to take up so that `conn` gets through: the minimum cut (ripcut.ts).  `wall`: routes that
/// may not come up.  Nothing when there is no way even through every route that may.
std::optional<std::vector<ConnP>> Router::cutFor( const ConnP& conn, const std::function<bool( const ConnP& )>& wall )
{
    const NetInfoP net = netOf( conn->net );
    lift( *net, 1, conn->cls );
    std::optional<std::vector<ConnP>> out = cutForInner( conn, wall, net );
    lift( *net, -1, conn->cls );
    return out;
}

std::optional<std::vector<ConnP>> Router::cutForInner( const ConnP& conn, const std::function<bool( const ConnP& )>& wall, const NetInfoP& net )
{
    const std::vector<U16>& maps = conn->cls->fixed;
    const std::vector<U16>& vmaps = conn->cls->vfixed;
    const std::vector<int>  comp = components( *net );

    if( comp[conn->a->cluster] == comp[conn->b->cluster] )
        return std::nullopt;

    const Guide&         gd = net->guide;
    std::vector<uint8_t> rt = G.routable;
    bool                 anyAllowed = false;

    if( gd.hasAllowed )
    {
        for( size_t l = 0; l < gd.allowed.size(); l++ )
        {
            if( gd.allowed[l] && G.routable[l] )
                anyAllowed = true;
        }
    }

    if( anyAllowed )
    {
        for( size_t l = 0; l < rt.size(); l++ )
            rt[l] = gd.allowed[l] && G.routable[l];

        for( const AnchorP& e : { conn->a, conn->b } )
        {
            if( std::none_of( e->layers.begin(), e->layers.end(), [&]( int l ) { return rt[l] != 0; } ) )
            {
                for( int l : e->layers )
                {
                    if( G.routable[l] )
                        rt[l] = 1;
                }
            }
        }
    }

    auto ends = [&]( const AnchorP& an )
    {
        std::vector<Node> out;

        if( const std::optional<Terminal> t = access( *an, maps, &rt ) )
        {
            for( int l : t->layers )
                out.push_back( { t->ix, t->iy, l } );
        }

        JsMap<int, int> owner;

        for( const ConnP& o : net->conns )
        {
            if( o->nodes && o != conn && comp[o->a->cluster] == comp[an->cluster] )
                cellsOf( *o, out, owner );
        }

        if( net->zoneCells && comp[an->cluster] == comp[net->zoneCluster] )
        {
            for( const Node& z : *net->zoneCells )
            {
                if( !maps[z.l][z.iy * G.W + z.ix] )
                {
                    out.push_back( z );
                    rt[z.l] = 1;
                }
            }
        }

        return out;
    };

    const std::vector<Node> src = ends( conn->a ), dst = ends( conn->b );

    if( src.empty() || dst.empty() )
        return std::nullopt;

    std::unordered_map<int, ConnP> byId;
    std::vector<CutRoute>          routes;

    for( const ConnP& o : conns )
    {
        if( o->nodes && o->net != conn->net )
        {
            byId[o->id] = o;
            routes.push_back( { o->id, o->shapes, wall && wall( o ) ? INF : ripPrice( *o ) } );
        }
    }

    if( routes.empty() )
        return std::nullopt;

    const RuleClassP cls = conn->cls;
    const double     slack = G.g * 0.5;
    const int        cx[2] = { (int) jsRound( ( conn->a->p[0] - G.ox ) / G.g ), (int) jsRound( ( conn->b->p[0] - G.ox ) / G.g ) },
                     cy[2] = { (int) jsRound( ( conn->a->p[1] - G.oy ) / G.g ), (int) jsRound( ( conn->b->p[1] - G.oy ) / G.g ) };
    const int        span = std::max( std::abs( cx[0] - cx[1] ), std::abs( cy[0] - cy[1] ) );
    const bool       vias = allowVias && gd.allowVias && viaBudget( *conn, gd ) > 0 && !( opts.maxViasPerConnection && *opts.maxViasPerConnection <= 0 )
                            && std::count_if( rt.begin(), rt.end(), []( uint8_t r ) { return r != 0; } ) > 1;

    for( int mg : { (int) std::max( 40.0, jsRound( span * 0.5 ) ), std::max( G.W, G.H ) } )
    {
        const Win win{ std::max( 0, std::min( cx[0], cx[1] ) - mg ), std::max( 0, std::min( cy[0], cy[1] ) - mg ),
                       std::min( G.W - 1, std::max( cx[0], cx[1] ) + mg ), std::min( G.H - 1, std::max( cy[0], cy[1] ) + mg ) };
        CutInput  in;
        in.G = &G; in.maps = &maps; in.vmaps = &vmaps; in.routable = rt; in.allowVias = vias; in.viaMm = W.via / std::max( 1e-6, W.length );
        in.src = src; in.dst = dst; in.win = win; in.routes = routes;
        in.grow = [this, cls, slack]( const Obstacle& o ) { return growFor( G, *cls, o ) + domainGap( G, *cls, o ) + slack; };
        in.vgrow = [this, cls, slack]( const Obstacle& o ) { return growVia( G, *cls, o ) + domainGap( G, *cls, o ) + slack; };

        if( const std::optional<Cut> cut = minCut( in ) )
        {
            std::vector<ConnP> victims;

            for( int id : cut->victims )
            {
                auto it = byId.find( id );

                if( it != byId.end() )
                    victims.push_back( it->second );
            }

            return victims;
        }

        if( win.x0 == 0 && win.y0 == 0 && win.x1 == G.W - 1 && win.y1 == G.H - 1 )
            break;
    }

    return std::nullopt;
}

/// Is every cell of a route free in the full map (after its blockers were ripped)?
bool Router::fits( const Conn& conn, const ProbeResult& res )
{
    const NetInfoP net = netOf( conn.net );
    lift( *net, 1, conn.cls );
    const std::vector<U16>&  maps = conn.cls->full;
    const std::vector<Node>& nodes = res.nodes;
    bool                     ok = true;

    for( size_t i = 0; i + 1 < nodes.size() && ok; i++ )
    {
        const Node& a = nodes[i];
        const Node& b = nodes[i + 1];

        if( a.l != b.l )
        {
            if( !G.thru[a.iy * G.W + a.ix] && !viaFits( G, conn.cls->vfull, a.iy * G.W + a.ix ) )
                ok = false;

            continue;
        }

        const int n = std::max( std::abs( b.ix - a.ix ), std::abs( b.iy - a.iy ) ), sx = sgn( b.ix - a.ix ), sy = sgn( b.iy - a.iy );

        for( int k = 0; k <= n; k++ )
        {
            if( maps[a.l][( a.iy + sy * k ) * G.W + a.ix + sx * k] )
            {
                ok = false;
                break;
            }
        }
    }

    lift( *net, -1, conn.cls );
    return ok;
}

} // namespace AR
} // namespace ANALYSIS
