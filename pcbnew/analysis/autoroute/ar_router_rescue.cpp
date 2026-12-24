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

// router/route.ts, lines 2139 to 2365: the ladder's rescue rungs, its feedback to the global plan, the search on half
// the grid pitch, and the pass that takes vias out again.

#include <unordered_set>
#include "ar_router.h"
#include "ar_ladder.h"
#include "ar_router_util.h"

namespace ANALYSIS
{
namespace AR
{

namespace
{

const double CLUSTER_HALF = 6;      // half the box (mm) round a failure in which connections count as fighting for it
const double FINE_CELLS = 2.5e6;    // the largest half-pitch window searched

} // namespace

/// Copper's rescue(): one rung for one open connection, which disturbs nobody.  True when it was laid.
bool Router::rescueOne( const ConnP& c, RescueRung rung )
{
    if( c->nodes )
        return true;

    auto loose = [&]( const std::function<bool()>& f, int extra )
    {
        noSteer = true;
        extraVias = extra;
        const bool ok = f();
        noSteer = false;
        extraVias = 0;
        return ok;
    };

    if( rung == RUNG_VIA )
        return loose( [&]() { return lay( c ); }, 1 );

    if( rung == RUNG_HALF )
        return loose( [&]() { return fineLay( c ); }, 0 );

    if( rung == RUNG_NECK )
    {
        const RuleClassP wide = c->cls;
        const double     floor_ = std::max( s.minTrackWidth, 0.1 );

        if( wide->width <= floor_ + 1e-9 )
            return false;

        const RuleClassP thin = classFor( c->net, std::min( floor_, wide->width ), 0, opts.smallVias );

        if( thin == wide )
            return false;

        c->cls = thin;
        const bool ok = loose( [&]() { return lay( c ) || fineLay( c ); }, 1 );

        if( !ok )
            c->cls = wide;
        else
            stat.necked++;

        return ok;
    }

    return unescape( c, [&]() { return loose( [&]() { return lay( c ); }, 1 ); } );
}

/// Copper's "other fan-out side" (fanout.re_escape): an end of the connection that starts from an escape laid before
/// routing gives it up and leaves its pad by itself (access() tries both ways along the pad), when nothing else is
/// routed from that escape.  Undone when the connection still cannot be laid.
bool Router::unescape( const ConnP& c, const std::function<bool()>& layIt )
{
    for( const AnchorP& end : { c->a, c->b } )
    {
        int i = -1;

        for( size_t k = 0; k < laid.size(); k++ )
        {
            if( std::find( laid[k].anchors.begin(), laid[k].anchors.end(), end ) != laid[k].anchors.end() )
            {
                i = (int) k;
                break;
            }
        }

        if( i < 0 )
            continue;

        const Laid L = laid[i];

        auto inL = [&]( const AnchorP& a ) { return a && std::find( L.anchors.begin(), L.anchors.end(), a ) != L.anchors.end(); };

        bool shared = false;

        for( const ConnP& o : conns )
        {
            if( o != c && o->nodes && ( inL( o->a ) || inL( o->b ) || ( o->ends && ( inL( o->ends->first ) || inL( o->ends->second ) ) ) ) )
            {
                shared = true;
                break;
            }
        }

        if( shared )
            continue;

        std::vector<Anchor> now;

        for( const AnchorP& a : L.anchors )
            now.push_back( *a );

        auto inObs = [&]( const ObstacleP& o ) { return std::find( L.obs.begin(), L.obs.end(), o ) != L.obs.end(); };

        auto swap = [&]( int sign )
        {
            std::vector<ObstacleP> list = G.obstacles.value( L.e->net );

            if( sign < 0 )
                list.erase( std::remove_if( list.begin(), list.end(), inObs ), list.end() );
            else
                list.insert( list.end(), L.obs.begin(), L.obs.end() );

            G.obstacles.set( L.e->net, list );

            for( auto& [key, cl] : G.classes )
            {
                for( const ObstacleP& o : L.obs )
                    stampClass( G, *cl, *o, sign, true );
            }

            if( sign < 0 )
                escapeObs.erase( std::remove_if( escapeObs.begin(), escapeObs.end(), inObs ), escapeObs.end() );
            else
                escapeObs.insert( escapeObs.end(), L.obs.begin(), L.obs.end() );

            for( size_t k = 0; k < L.anchors.size(); k++ )
            {
                const Anchor& from = sign < 0 ? L.orig[k] : now[k];
                Anchor&       a = *L.anchors[k];
                a.p = from.p; a.pid = from.pid; a.layers = from.layers; a.shape = from.shape; a.narrow = from.narrow; a.axis = from.axis;
            }

            if( sign < 0 )
                laid.erase( laid.begin() + i );
            else
                laid.insert( laid.begin() + i, L );

            oidx.reset();
        };

        swap( -1 );

        if( layIt() )
        {
            stat.unescaped++;
            return true;
        }

        swap( 1 );
    }

    return false;
}

/// Where the connection fails: the middle of the stretch of its soft route (through this run's routes) that runs into
/// other routes (Copper's fail record 'where'), and the routes it runs into.  The middle of its ends when it has no
/// soft route.
Router::Where Router::whereOf( const ConnP& c )
{
    const Pt                   mid{ ( c->a->p[0] + c->b->p[0] ) / 2, ( c->a->p[1] + c->b->p[1] ) / 2 };
    const std::optional<Found> soft = find( c, true );

    if( !soft )
        return { mid, {} };

    std::vector<ConnP> bl;

    for( const ConnP& o : blockers( *c, soft->res ) )
    {
        if( !o->pair )
            bl.push_back( o );
    }

    if( bl.empty() )
        return { mid, {} };

    const std::vector<Node>& nodes = soft->res.nodes;
    const double             r = c->cls->width / 2;
    double                   sx = 0, sy = 0;
    int                      n = 0;

    for( size_t i = 0; i + 1 < nodes.size(); i++ )
    {
        const Node& a = nodes[i];
        const Node& b = nodes[i + 1];

        if( a.l != b.l )
            continue;

        const Pt  pa = mm( a.ix, a.iy ), pb = mm( b.ix, b.iy );
        const int k = (int) std::max( 1.0, std::ceil( jsHypot( pb[0] - pa[0], pb[1] - pa[1] ) / 0.25 ) );

        for( int j = 0; j <= k; j++ )
        {
            const Pt    p{ pa[0] + ( pb[0] - pa[0] ) * j / k, pa[1] + ( pb[1] - pa[1] ) * j / k };
            const Shape dot = Shape::Circle( p[0], p[1], r );
            bool        hit = false;

            for( const ConnP& o : bl )
            {
                for( const ObstacleP& sh : o->shapes )
                {
                    if( has( sh->layers, a.l ) && shapeGap( *sh->shape, dot ) < std::max( c->cls->clr, o->cls->clr ) )
                    {
                        hit = true;
                        break;
                    }
                }

                if( hit )
                    break;
            }

            if( hit )
            {
                sx += p[0];
                sy += p[1];
                n++;
            }
        }
    }

    return { n ? Pt{ sx / n, sy / n } : mid, bl };
}

/// Copper's _cluster(): the connections that fight for the channel where `c` fails, inside a 12 x 12 mm box round it,
/// nearest first in three ranks: other open connections; the routes in its way (its soft route's blockers and its
/// minimum cut); routes taken up twice already.  Pairs and critical nets stay out of it.
std::vector<int> Router::contesting( const ConnP& c )
{
    const Where             wh = whereOf( c );
    const Pt                p = wh.p;
    const double            half = CLUSTER_HALF;
    std::unordered_set<int> named;

    for( const ConnP& o : wh.blockers )
        named.insert( o->id );

    if( const std::optional<std::vector<ConnP>> cut = cutFor( c, []( const ConnP& o ) { return o->pair; } ) )
    {
        for( const ConnP& o : *cut )
            named.insert( o->id );
    }

    auto inBox = [&]( const Pt& q ) { return std::fabs( q[0] - p[0] ) <= half && std::fabs( q[1] - p[1] ) <= half; };

    std::vector<std::array<double, 3>> cands;

    for( const ConnP& o : conns )
    {
        if( o == c || o->moot || o->pair || o->partner || o->pairOnly || ( o->why && *o->why == "budget" ) )
            continue;

        double          prio;
        std::vector<Pt> pts;

        if( !o->nodes )
        {
            prio = 0;
            pts = { o->a->p, o->b->p };
        }
        else
        {
            if( isCritical( o->net, kindOf( o->net ) ) || netOf( o->net )->guide.rank < INF )
                continue;

            if( named.count( o->id ) )
                prio = 1;
            else if( o->rips >= 2 || ripHist.value( o->id, 0 ) > 0 )
                prio = 2;
            else
                continue;

            for( const ObstacleP& sh : o->shapes )
            {
                const Shape& sp = *sh->shape;

                if( sp.t != Shape::SEG )
                {
                    if( sp.t == Shape::CIRCLE )
                        pts.push_back( { sp.x, sp.y } );

                    continue;
                }

                const double dx = sp.b[0] - sp.a[0], dy = sp.b[1] - sp.a[1], L2 = dx * dx + dy * dy;
                const double t = L2 ? std::max( 0.0, std::min( 1.0, ( ( p[0] - sp.a[0] ) * dx + ( p[1] - sp.a[1] ) * dy ) / L2 ) ) : 0;
                pts.push_back( { sp.a[0] + t * dx, sp.a[1] + t * dy } );
            }
        }

        double d = INF;

        for( const Pt& q : pts )
        {
            if( inBox( q ) )
                d = std::min( d, jsHypot( q[0] - p[0], q[1] - p[1] ) );
        }

        if( d < INF )
            cands.push_back( { prio, jsRound( d * 1e6 ) / 1e6, (double) o->id } );
    }

    jsSort( cands.begin(), cands.end(), []( const std::array<double, 3>& x, const std::array<double, 3>& y )
                      {
                          return x[0] != y[0] ? x[0] < y[0] : x[1] != y[1] ? x[1] < y[1] : x[2] < y[2];
                      } );
    std::vector<int> out;

    for( size_t i = 0; i < cands.size() && (int) i < CLUSTER_MAX - 1; i++ )
        out.push_back( (int) cands[i][2] );

    return out;
}

PlanConn Router::planConnOf( const Conn& c ) const
{
    auto end = []( const Anchor& a )
    {
        PlanEnd e;
        e.p = a.p;
        e.layers = a.layers;

        if( a.shape && !a.plane )
            e.box = bboxOf( *a.shape );

        return e;
    };

    return { c.id, c.net, end( *c.a ), end( *c.b ), c.cls->width + c.cls->clr };
}

/// Copper's _feedback(): book away the capacity of the tile borders where the open connections fail (on the layers
/// their corridors put there), plan again for them and the routed connections whose corridors cross those borders (at
/// most FEEDBACK_MAX_CONNS), steer all of them by their new corridors, and take the routed ones up.  Returns what to
/// lay again, or nothing.
std::optional<std::vector<int>> Router::replan( const std::vector<ConnP>& failed )
{
    if( !gplan || !planRef )
        return std::nullopt;

    PlanResult&      pl = *gplan;
    const RuleClassP ref = planRef;
    const int        k = pl.k, nx = pl.nx, ny = pl.ny;
    std::vector<std::array<double, 5>> book;
    std::vector<std::array<int, 2>>    pairs;
    std::vector<ConnP>                 affected;

    for( const ConnP& c : failed )
    {
        const Corridor* cor = pl.corridors.get( c->id );

        if( !cor || ( cor->given && planOpts().strict ) )
            continue;   // a strict written path is never planned again

        const Pt  p = whereOf( c ).p;
        cor = pl.corridors.get( c->id );
        const int tx = (int) std::min( (double) nx - 1, std::max( 0.0, std::floor( ( p[0] - G.ox ) / G.g / k ) ) ),
                  ty = (int) std::min( (double) ny - 1, std::max( 0.0, std::floor( ( p[1] - G.oy ) / G.g / k ) ) ), t = ty * nx + tx;
        std::vector<int> layers;

        if( cor->layer[t] >= 0 )
        {
            layers.push_back( cor->layer[t] );
        }
        else
        {
            for( size_t l = 0; l < G.routable.size(); l++ )
            {
                if( G.routable[l] )
                    layers.push_back( (int) l );
            }
        }

        bool      any = false;
        const int sides[4][5] = { { tx, ty, 0, tx + 1, ty }, { tx - 1, ty, 0, tx - 1, ty }, { tx, ty, 1, tx, ty + 1 }, { tx, ty - 1, 1, tx, ty - 1 } };

        for( const auto& sd : sides )
        {
            const int ex = sd[0], ey = sd[1], side = sd[2], bx = sd[3], by = sd[4];

            if( bx < 0 || by < 0 || bx >= nx || by >= ny || ex < 0 || ey < 0 || !cor->tiles[by * nx + bx] )
                continue;

            for( int l : layers )
                book.push_back( { (double) l, (double) ex, (double) ey, (double) side, c->cls->width + c->cls->clr } );

            pairs.push_back( { t, by * nx + bx } );
            any = true;
        }

        if( any )
            affected.push_back( c );
    }

    stat.replans++;

    if( book.empty() )
        return std::nullopt;

    stat.replanBooked += (int) book.size();
    std::unordered_set<int> have;

    for( const ConnP& c : affected )
        have.insert( c->id );

    std::vector<ConnP> sorted = conns;
    jsSort( sorted.begin(), sorted.end(), []( const ConnP& a, const ConnP& b ) { return a->len != b->len ? a->len < b->len : a->id < b->id; } );

    for( const ConnP& o : sorted )
    {
        if( (int) affected.size() >= FEEDBACK_MAX_CONNS )
            break;

        if( have.count( o->id ) || !o->nodes || o->moot || o->pair || o->partner || o->pairOnly || isCritical( o->net, kindOf( o->net ) )
            || netOf( o->net )->guide.rank < INF )
            continue;

        const Corridor* cor = pl.corridors.get( o->id );

        if( cor && std::any_of( pairs.begin(), pairs.end(), [&]( const std::array<int, 2>& ab ) { return cor->tiles[ab[0]] && cor->tiles[ab[1]]; } ) )
        {
            affected.push_back( o );
            have.insert( o->id );
        }
    }

    std::vector<PlanFixed> fixed;

    for( auto& [id, cor] : pl.corridors )
    {
        if( !have.count( id ) && id >= 0 && id < (int) conns.size() )
            fixed.push_back( { planConnOf( *conns[id] ), cor.path } );
    }

    const PlanOpts po = planOpts();
    PlanInput      in;
    in.G = &G; in.maps = &ref->fixed; in.vmaps = &ref->vfixed; in.pitch = ref->width + ref->clr; in.viaPitch = ref->viaD + ref->clr;
    in.need = ref->clr + ref->width / 2; in.pref = pref; in.viaMm = W.via / std::max( 1e-6, W.length ); in.tile = pl.T; in.iters = po.iters;
    in.book = booked;
    in.book.insert( in.book.end(), book.begin(), book.end() );
    in.fixed = fixed;
    std::vector<PlanConn> pcs;

    for( const ConnP& c : affected )
        pcs.push_back( planConnOf( *c ) );

    const PlanResult res = globalPlan( in, pcs );

    if( res.k != pl.k || res.nx != nx || res.ny != ny )
        return std::nullopt;

    stat.replanConns += (int) affected.size();
    ReplanUndo undo;

    for( const ConnP& c : affected )
    {
        const Corridor* cor = pl.corridors.get( c->id );
        undo.cors.set( c->id, cor ? std::optional<Corridor>( *cor ) : std::nullopt );
    }

    for( auto& [id, cor] : res.corridors )
    {
        Corridor moved = cor;
        moved.moved = true;   // steered by its new corridor
        pl.corridors.set( id, moved );
    }

    undo.book = book;
    replanUndo = undo;
    std::vector<ConnP> out;

    for( const ConnP& c : affected )
    {
        if( c->nodes )
            rip( c, &out );
    }

    std::set<int> ids;

    for( const ConnP& c : affected )
        ids.insert( c->id );

    for( const ConnP& c : out )
        ids.insert( c->id );

    std::vector<ConnP> again;

    for( int id : ids )
        again.push_back( conns[id] );

    jsSort( again.begin(), again.end(), []( const ConnP& a, const ConnP& b ) { return a->len != b->len ? a->len < b->len : a->id < b->id; } );
    std::vector<int> result;

    for( const ConnP& c : again )
        result.push_back( c->id );

    return result;
}

void Router::replanned( bool keep )
{
    const std::optional<ReplanUndo> u = replanUndo;
    replanUndo.reset();

    if( !u || !gplan )
        return;

    if( keep )
    {
        booked.insert( booked.end(), u->book.begin(), u->book.end() );
        return;
    }

    for( auto& [id, cor] : u->cors )
    {
        if( cor )
            gplan->corridors.set( id, *cor );
        else
            gplan->corridors.erase( id );
    }
}

/// Copper's rescue at half the window pitch: the connection alone, searched on a lattice of half the grid's pitch over
/// a window round its ends, where the board's copper and this run's routes are rasterised again; every piece of the
/// result is then checked exactly against the copper round it.  Vias only on cells of the main grid (so the rest of
/// the router can name them), and the route's grid nodes are its nodes rounded onto the main grid (used for tees and
/// lengths; the copper itself is exact).
bool Router::fineLay( const ConnP& conn )
{
    const NetInfoP   net = netOf( conn->net );
    const RuleClassP cls = conn->cls;
    const Guide&     gd = net->guide;
    const double     h = G.g / 2;

    if( conn->planeOnly )
        return false;

    const Corridor* gc = gplan ? gplan->corridors.get( conn->id ) : nullptr;

    if( gc && gc->given && planOpts().strict )
        return false;   // a strict written path is laid in its corridor (find) or not at all

    const std::vector<int> comp = components( *net );

    if( comp[conn->a->cluster] == comp[conn->b->cluster] )
        return false;

    const Pt&    pa = conn->a->p;
    const Pt&    pb = conn->b->p;
    const double span = std::max( std::fabs( pa[0] - pb[0] ), std::fabs( pa[1] - pb[1] ) ), mg = std::max( 2.0, 0.3 * span );
    const int    ix0 = (int) std::max( 0.0, std::floor( ( std::min( pa[0], pb[0] ) - mg - G.ox ) / G.g ) ),
                 ix1 = (int) std::min( (double) G.W - 1, std::ceil( ( std::max( pa[0], pb[0] ) + mg - G.ox ) / G.g ) );
    const int    iy0 = (int) std::max( 0.0, std::floor( ( std::min( pa[1], pb[1] ) - mg - G.oy ) / G.g ) ),
                 iy1 = (int) std::min( (double) G.H - 1, std::ceil( ( std::max( pa[1], pb[1] ) + mg - G.oy ) / G.g ) );
    const int    W2 = 2 * ( ix1 - ix0 ) + 1, H2 = 2 * ( iy1 - iy0 ) + 1;
    const double n2d = (double) W2 * H2;

    if( W2 < 3 || H2 < 3 || n2d > FINE_CELLS )
        return false;

    const int    n2 = W2 * H2;
    const double ox = G.ox + ix0 * G.g, oy = G.oy + iy0 * G.g;

    // a mask of the main grid seen from the fine one: a fine cell between main cells takes all of them (`any`: any of
    // them set, else every one of them), so what the main grid keeps out stays out
    auto sample = [&]( const auto& src, bool any ) -> U8
    {
        if( src.empty() )
            return U8();

        U8 out( n2, 0 );

        for( int fy = 0; fy < H2; fy++ )
        {
            const int ya = iy0 + ( fy >> 1 ), yb = iy0 + ( ( fy + 1 ) >> 1 );

            for( int fx = 0; fx < W2; fx++ )
            {
                const int  xa = ix0 + ( fx >> 1 ), xb = ix0 + ( ( fx + 1 ) >> 1 );
                const bool v0 = src[ya * G.W + xa], v1 = src[ya * G.W + xb], v2 = src[yb * G.W + xa], v3 = src[yb * G.W + xb];
                out[fy * W2 + fx] = ( any ? ( v0 || v1 || v2 || v3 ) : ( v0 && v1 && v2 && v3 ) ) ? 1 : 0;
            }
        }

        return out;
    };

    U16      noVia( n2, 0 );
    const U8 nv = sample( G.noVia, true );

    for( int fy = 0; fy < H2; fy++ )
    {
        for( int fx = 0; fx < W2; fx++ )
        {
            const int i = fy * W2 + fx;
            noVia[i] = nv[i] || ( fx & 1 ) || ( fy & 1 ) ? 1 : 0;
        }
    }

    for( const CellBox& b : gd.viaAvoid )
    {
        for( int fy = std::max( 0, 2 * ( b[1] - iy0 ) ); fy <= std::min( H2 - 1, 2 * ( b[3] - iy0 ) ); fy++ )
        {
            for( int fx = std::max( 0, 2 * ( b[0] - ix0 ) ); fx <= std::min( W2 - 1, 2 * ( b[2] - ix0 ) ); fx++ )
                noVia[fy * W2 + fx] = 1;
        }
    }

    // the copper of every other net near the window: the board's, the escapes and this run's routes
    const double reach = cls->clr + cls->viaD + 2, wx0 = ox - reach, wy0 = oy - reach, wx1 = ox + ( W2 - 1 ) * h + reach, wy1 = oy + ( H2 - 1 ) * h + reach;
    JsMap<std::string, std::vector<ObstacleP>> obs;

    auto put = [&]( const ObstacleP& o )
    {
        const Box bb = bboxOf( *o->shape );

        if( bb[0] > wx1 || bb[2] < wx0 || bb[1] > wy1 || bb[3] < wy0 )
            return;

        obs.at( o->net ).push_back( o );
    };

    for( auto& [k, list] : G.obstacles )
    {
        if( k != conn->net )
        {
            for( const ObstacleP& o : list )
                put( o );
        }
    }

    for( const ConnP& o : conns )
    {
        if( o->nodes && o->net != conn->net )
        {
            for( const ObstacleP& sh : o->shapes )
                put( sh );
        }
    }

    const double rmin = s.clearance + s.trackWidth / 2;
    Grid         G2;
    G2.g = h; G2.ox = ox; G2.oy = oy; G2.W = W2; G2.H = H2; G2.layers = G.layers; G2.routable = G.routable; G2.noVia = noVia;
    G2.thru.assign( n2, 0 );
    G2.outside = sample( G.outside, true );

    for( const U8& k : G.keep )
        G2.keep.push_back( sample( k, true ) );

    G2.quiet = sample( G.quiet, true ); G2.clear = sample( G.clear, true ); G2.edgeClr = G.edgeClr; G2.holeClr = G.holeClr;
    G2.margin = h * h / ( 4 * std::max( rmin, 0.05 ) ) + 0.002; G2.obstacles = obs; G2.weights = G.weights; G2.kinds = G.kinds; G2.sep = G.sep;
    G2.nearPad = sample( G.nearPad, false ); G2.layerCost = G.layerCost;
    std::unordered_set<int> holes;   // the net's own plated holes: changing layer there is free and lays no via

    if( const std::vector<ObstacleP>* list = G.obstacles.get( conn->net ) )
    {
        for( const ObstacleP& o : *list )
        {
            if( !o->thru )
                continue;

            const double fx = jsRound( ( ( *o->thru )[0] - ox ) / h ), fy = jsRound( ( ( *o->thru )[1] - oy ) / h );

            if( fx >= 0 && fy >= 0 && fx < W2 && fy < H2 )
            {
                G2.thru[(int) fy * W2 + (int) fx] = 1;
                holes.insert( (int) fy * W2 + (int) fx );
            }
        }
    }

    const RuleClassP c2 = buildClass( G2, cls->key, cls->width, cls->clr, cls->viaD, cls->viaDrill, cls->kind, cls->open, cls->feed );

    for( const CellBox& b : gd.avoid )
    {
        for( std::vector<U16>* mapsp : { &c2->full, &c2->fixed, &c2->vfull, &c2->vfixed } )
        {
            for( U16& mp : *mapsp )
            {
                for( int fy = std::max( 0, 2 * ( b[1] - iy0 ) ); fy <= std::min( H2 - 1, 2 * ( b[3] - iy0 ) ); fy++ )
                {
                    for( int fx = std::max( 0, 2 * ( b[0] - ix0 ) ); fx <= std::min( W2 - 1, 2 * ( b[2] - ix0 ) ); fx++ )
                        mp[fy * W2 + fx]++;
                }
            }
        }
    }

    const std::vector<U16>& maps = c2->full;
    std::vector<uint8_t>    rt = G.routable;

    if( gd.hasAllowed )
    {
        std::vector<uint8_t> want( gd.allowed.size() );

        for( size_t l = 0; l < want.size(); l++ )
            want[l] = gd.allowed[l] && G.routable[l];

        if( std::any_of( want.begin(), want.end(), []( uint8_t v ) { return v != 0; } ) )
        {
            rt = want;

            for( const AnchorP& e : { conn->a, conn->b } )
            {
                if( std::none_of( e->layers.begin(), e->layers.end(), [&]( int l ) { return want[l] != 0; } ) )
                {
                    for( int l : e->layers )
                    {
                        if( G.routable[l] )
                            rt[l] = 1;
                    }
                }
            }
        }
    }

    // the net's trees on each side (a route may end on one, a tee), and its pour
    JsMap<int, int> owner;

    auto tree = [&]( int cluster )
    {
        std::vector<Node> out;

        for( const ConnP& o : net->conns )
        {
            if( o->nodes && o != conn && comp[o->a->cluster] == comp[cluster] )
            {
                std::vector<Node> cs;
                JsMap<int, int>   none;
                cellsOf( *o, cs, none );

                for( const Node& nd : cs )
                {
                    const int fx = 2 * ( nd.ix - ix0 ), fy = 2 * ( nd.iy - iy0 );

                    if( fx < 0 || fy < 0 || fx >= W2 || fy >= H2 )
                        continue;

                    out.push_back( { fx, fy, nd.l } );
                    owner.set( nd.l * n2 + fy * W2 + fx, o->id );
                }
            }
        }

        return out;
    };

    std::vector<Node> ta = tree( conn->a->cluster ), tb = tree( conn->b->cluster );

    auto zoneAt = [&]( int cluster ) { return net->zoneCells && comp[cluster] == comp[net->zoneCluster]; };

    const bool flip = ta.size() > tb.size() || ( zoneAt( conn->a->cluster ) && !zoneAt( conn->b->cluster ) );

    if( flip )
        std::swap( ta, tb );

    const AnchorP A = flip ? conn->b : conn->a, B = flip ? conn->a : conn->b;

    auto accessFine = [&]( const Anchor& a ) -> std::optional<Terminal>
    {
        const double     cx = ( a.p[0] - ox ) / h, cy = ( a.p[1] - oy ) / h;
        std::vector<int> ls;

        for( int l : a.layers )
        {
            if( rt[l] )
                ls.push_back( l );
        }

        if( ls.empty() )
            return std::nullopt;

        const int               R = a.shape ? (int) std::min( 12.0, std::ceil( 1 / h ) ) : 0;
        std::optional<Terminal> best;
        double                  bd = INF;
        const int               rx = (int) jsRound( cx ), ry = (int) jsRound( cy );

        for( int iy = ry - R; iy <= ry + R; iy++ )
        {
            for( int ix = rx - R; ix <= rx + R; ix++ )
            {
                if( ix < 0 || iy < 0 || ix >= W2 || iy >= H2 )
                    continue;

                const double d = jsHypot( ix - cx, iy - cy );

                if( d >= bd )
                    continue;

                if( R && d > 0.71 && pointGap( *a.shape, ox + ix * h, oy + iy * h ) > 0 )
                    continue;

                std::vector<int> free;

                for( int l : ls )
                {
                    if( !maps[l][iy * W2 + ix] )
                        free.push_back( l );
                }

                if( free.empty() )
                    continue;

                bd = d;
                best = Terminal{ ix, iy, free, std::nullopt };
            }
        }

        return best;
    };

    const std::optional<Terminal> src = accessFine( *A ), tgt = accessFine( *B );

    if( !src )
        return false;

    std::vector<Node>       term = tb;
    std::unordered_set<int> zoneSet;

    if( zoneAt( B->cluster ) )
    {
        for( const Node& z : *net->zoneCells )
        {
            const int fx = 2 * ( z.ix - ix0 ), fy = 2 * ( z.iy - iy0 );

            if( fx < 0 || fy < 0 || fx >= W2 || fy >= H2 || maps[z.l][fy * W2 + fx] )
                continue;

            rt[z.l] = 1;
            term.push_back( { fx, fy, z.l } );
            zoneSet.insert( z.l * n2 + fy * W2 + fx );
        }
    }

    if( !tgt && term.empty() )
        return false;

    double used = 0;

    for( const ConnP& o : net->conns )
    {
        if( o->nodes && o != conn && o->feat )
            used += o->feat->vias;
    }

    double maxVias = std::min( { viaBudget( *conn, gd ) - used, viaCap, !opts.maxViasPerConnection ? INF : std::max( 0.0, *opts.maxViasPerConnection ) } );

    if( extraVias && maxVias >= 1 && maxVias < INF )
        maxVias += extraVias;

    ProbeInput in;
    in.G = &G2; in.maps = &maps; in.vmaps = &c2->vfull; in.src = *src; in.tgt = tgt; in.term = term; in.win = { 0, 0, W2 - 1, H2 - 1 };
    in.pref = pref; in.W = W; in.allowVias = gd.allowVias && maxVias > 0; in.maxSteps = 8e6; in.routable = &rt; in.maxVias = maxVias;
    const std::optional<ProbeResult> res = probe( in );

    if( !res )
        return false;

    const std::vector<Node> nodes = simplify( res->nodes );

    auto mmF = [&]( const Node& n ) -> Pt { return { r6( ox + n.ix * h ), r6( oy + n.iy * h ) }; };

    const double     w = cls->width, clr = cls->clr;
    std::vector<int> all;

    for( size_t i = 0; i < G.layers.size(); i++ )
        all.push_back( (int) i );

    std::vector<ObstacleP> shapes;
    std::vector<int>       viaCells;
    std::vector<Stub>      stubs;
    const double           vclr = std::max( clr, G.holeClr + HOLE_SLACK - ( cls->viaD - cls->viaDrill ) / 2 );

    for( size_t i = 0; i + 1 < nodes.size(); i++ )
    {
        const Node& a = nodes[i];
        const Node& b = nodes[i + 1];

        if( a.l != b.l )
        {
            const int fi = a.iy * W2 + a.ix;

            if( holes.count( fi ) )
                continue;

            if( ( a.ix & 1 ) || ( a.iy & 1 ) )
                return false;

            const int gi = ( iy0 + a.iy / 2 ) * G.W + ix0 + a.ix / 2;

            if( std::find( viaCells.begin(), viaCells.end(), gi ) != viaCells.end() )
                continue;

            viaCells.push_back( gi );
            const Pt  p = mmF( a );
            ObstacleP o = std::make_shared<Obstacle>();
            o->net = conn->net; o->layers = all; o->shape = mk( Shape::Circle( p[0], p[1], cls->viaD / 2 ) ); o->clr = vclr;
            shapes.push_back( o );
        }
        else
        {
            ObstacleP o = std::make_shared<Obstacle>();
            o->net = conn->net; o->layers = { a.l }; o->shape = mk( Shape::Seg( mmF( a ), mmF( b ), w / 2 ) ); o->clr = clr;
            shapes.push_back( o );
        }
    }

    auto piece = [&]( const Pt& from, const Pt& to, int l, double sw, int pid )
    {
        if( jsHypot( to[0] - from[0], to[1] - from[1] ) > 1e-4 )
        {
            stubs.push_back( { from, to, l, pid } );
            ObstacleP o = std::make_shared<Obstacle>();
            o->net = conn->net; o->layers = { l }; o->shape = mk( Shape::Seg( from, to, sw / 2 ) ); o->clr = clr;
            shapes.push_back( o );
        }
    };

    const Node first = nodes[0], last = nodes.back();
    piece( A->p, mmF( first ), first.l, A->narrow && *A->narrow ? std::min( w, *A->narrow ) : w, A->pid );

    if( !res->onTerm )
        piece( B->p, mmF( last ), last.l, B->narrow && *B->narrow ? std::min( w, *B->narrow ) : w, B->pid );

    // every piece exactly against everything round it (the fine maps are a raster too)
    cur = conn;
    curSoft = false;

    for( const ObstacleP& o : shapes )
    {
        for( int l : o->layers )
        {
            if( !clearOf( *o->shape, l, conn->net, o->clr ) )
                return false;
        }
    }

    const int         key = last.l * n2 + last.iy * W2 + last.ix;
    std::vector<Node> main;

    for( const Node& n : nodes )
        main.push_back( { ix0 + ( n.ix >> 1 ), iy0 + ( n.iy >> 1 ), n.l } );

    main = simplify( main );

    if( main.size() < 2 )
        main = { main[0], main[0] };

    conn->nodes = std::make_shared<std::vector<Node>>( main );
    conn->shapes = shapes;
    conn->viaCells = viaCells;
    conn->stubs = stubs;
    conn->feat = featuresOf( G2, nodes, pref );
    conn->zoneEnd = res->onTerm && zoneSet.count( key ) && !owner.has( key );
    conn->landed = res->onTerm ? owner.value( key, -1 ) : -1;
    place( *conn, 1 );
    stat.fine++;
    return true;
}

/// Once everything is laid there is often room that was not there (or not known to be free) when a route chose to
/// change layers.  Each route with vias is tried again on the finished board with none, then with fewer; it is only
/// replaced when that works and does not send it on a long way round.
void Router::fewerVias( const std::function<bool()>& timeUp )
{
    std::vector<ConnP> todo;

    for( const ConnP& c : conns )
    {
        if( c->nodes && !c->viaCells.empty() && !c->zoneEnd )
            todo.push_back( c );
    }

    jsSort( todo.begin(), todo.end(), []( const ConnP& a, const ConnP& b ) { return a->viaCells.size() > b->viaCells.size(); } );

    for( const ConnP& c : todo )
    {
        if( timeUp() )
            break;

        // a plan that names the net's layers stands
        if( !c->nodes || netOf( c->net )->guide.hasAllowed
            || std::any_of( conns.begin(), conns.end(), [&]( const ConnP& o ) { return o->nodes && o->landed == c->id; } ) )
            continue;

        if( gplan )   // and so does a path the routing AI wrote
        {
            const Corridor* cor = gplan->corridors.get( c->id );

            if( cor && cor->given )
                continue;
        }

        const Conn   old = *c;
        const int    n = (int) old.viaCells.size();
        const double len = old.feat ? old.feat->length : c->len;
        rip( c );
        bool done = false;

        for( int cap : n > 2 ? std::vector<int>{ 0, n - 2 } : std::vector<int>{ 0 } )
        {
            viaCap = cap;
            const std::optional<Found> found = find( c, false );
            viaCap = INF;

            if( found && found->res.feat.vias < n && found->res.feat.length <= len * 2.5 + 4 )
            {
                commit( c, *found );
                stat.viasSaved += n - (int) c->viaCells.size();
                done = true;
                break;
            }
        }

        if( !done )
        {
            c->nodes = old.nodes; c->shapes = old.shapes; c->viaCells = old.viaCells; c->landed = old.landed; c->feat = old.feat; c->stubs = old.stubs;
            c->zoneEnd = old.zoneEnd; c->ends = old.ends; c->a = old.a; c->b = old.b;
            place( *c, 1 );
        }
    }
}

} // namespace AR
} // namespace ANALYSIS
