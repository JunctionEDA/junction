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

// router/route.ts, lines 1449 to 1615: the search for one connection, and the global plan's glue.

#include <unordered_set>
#include "ar_router.h"
#include "ar_router_util.h"

namespace ANALYSIS
{
namespace AR
{

namespace
{

// A plain signal's track keeps beside other tracks: a mm with nothing beside it costs this much more.
const double BUNDLE_COST = 0.3;
// The rim of the board: a run along it longer than this (mm) costs RIM_COST times its length.
const double RIM_FREE_MM = 4, RIM_COST = 3;
// A written path: what a mm outside its corridor and a mm off its layer cost at least; and off its layer when strict.
const double GIVEN_OUTSIDE = 2, GIVEN_LAYER = 1, STRICT_LAYER = 12;

using Extra = std::function<double( const std::vector<Node>& )>;

int sgn( int v )
{
    return ( v > 0 ) - ( v < 0 );
}

} // namespace

/// Search a route for the connection in the given maps (the net's own copper is lifted while it runs).
std::optional<Found> Router::find( const ConnP& conn, bool soft, std::vector<Features>* collect )
{
    const NetInfoP net = netOf( conn->net );
    lift( *net, 1, conn->cls );
    cur = conn;
    curSoft = soft;
    std::optional<Found> out = findInner( conn, soft, collect, net );
    lift( *net, -1, conn->cls );
    return out;
}

std::optional<Found> Router::findInner( const ConnP& conn, bool soft, std::vector<Features>* collect, const NetInfoP& net )
{
    const std::vector<U16>& maps = soft ? conn->cls->fixed : conn->cls->full;
    const std::vector<U16>& vmaps = soft ? conn->cls->vfixed : conn->cls->vfull;
    const std::vector<int>  comp = components( *net );
    JsMap<int, int>         owner;
    const int               GW = G.W, GH = G.H;

    auto cells = [&]( int cluster )
    {
        std::vector<Node> out;

        if( collect )
            return out;

        for( const ConnP& c : net->conns )
        {
            if( c->nodes && c != conn && comp[c->a->cluster] == comp[cluster] )
                cellsOf( *c, out, owner );
        }

        return out;
    };

    std::vector<Node> ta = cells( conn->a->cluster ), tb = cells( conn->b->cluster );

    if( conn->planeOnly )   // a way down into a plane: only the plane itself is its goal
    {
        ta.clear();
        tb.clear();
    }

    auto zoneAt = [&]( int cluster ) { return !collect && net->zoneCells && comp[cluster] == comp[net->zoneCluster]; };

    // the larger tree is the target, so the route may join it anywhere along its tracks
    const bool flip = !conn->planeOnly && ( ta.size() > tb.size() || ( zoneAt( conn->a->cluster ) && !zoneAt( conn->b->cluster ) ) );

    if( flip )
        std::swap( ta, tb );

    const AnchorP A = flip ? conn->b : conn->a, B = flip ? conn->a : conn->b;
    // A plan may confine the net to some layers.  Where an end has no copper on them (a surface pad), its own layer
    // stays open so the route can leave the pad, at a price per mm that sends it to the wanted layers quickly.
    const Guide&         gd = net->guide;
    std::vector<uint8_t> rt = G.routable;
    Extra                extra;
    const double         Wlen = W.length, g = G.g;

    if( gd.hasAllowed && !collect )
    {
        std::vector<uint8_t> want( gd.allowed.size() );

        for( size_t l = 0; l < want.size(); l++ )
            want[l] = gd.allowed[l] && G.routable[l];

        std::vector<uint8_t> open = want;
        bool                 relaxed = false;

        if( std::any_of( want.begin(), want.end(), []( uint8_t v ) { return v != 0; } ) )
        {
            for( const AnchorP& e : { A, B } )
            {
                if( std::none_of( e->layers.begin(), e->layers.end(), [&]( int l ) { return want[l] != 0; } ) )
                {
                    for( int l : e->layers )
                    {
                        if( G.routable[l] && !open[l] )
                        {
                            open[l] = 1;
                            relaxed = true;
                        }
                    }
                }
            }

            rt = open;

            if( relaxed )
            {
                extra = [want, g, Wlen]( const std::vector<Node>& nodes )
                {
                    double off = 0;

                    for( size_t i = 0; i + 1 < nodes.size(); i++ )
                    {
                        const Node& a = nodes[i];
                        const Node& b = nodes[i + 1];

                        if( a.l == b.l && !want[a.l] )
                            off += jsHypot( b.ix - a.ix, b.iy - a.iy ) * g;
                    }

                    return off * 4 * Wlen;
                };
            }
        }
    }

    // A strict written path (plan.strict) keeps its corridor even in the ladder's rescue, which drops the steering,
    // and its layers: the route may use only the layers the path names (and an end's own layer where the path has none
    // of its layers, to leave a surface pad).
    const Corridor* cor00 = gplan && !collect && !net->zoneCells ? gplan->corridors.get( conn->id ) : nullptr;
    const bool      strict = cor00 && cor00->given && planOpts().strict;

    if( strict )
    {
        const int            GT = gplan->nx * gplan->ny;
        std::vector<uint8_t> want( G.routable.size(), 0 );

        for( int q : cor00->path )
            want[q / GT] = 1;

        for( const AnchorP& e : { A, B } )
        {
            if( std::none_of( e->layers.begin(), e->layers.end(), [&]( int l ) { return want[l] != 0; } ) )
            {
                for( int l : e->layers )
                    want[l] = 1;
            }
        }

        for( size_t l = 0; l < rt.size(); l++ )
            rt[l] = rt[l] && want[l];
    }

    if( soft && !collect )   // looking through this run's routes: prefer the way that disturbs the fewest of them
    {
        const std::vector<U16>* full = &conn->cls->full;
        const Extra             plan = extra;

        extra = [full, plan, GW, g, Wlen]( const std::vector<Node>& nodes )
        {
            double hit = 0;

            for( size_t i = 0; i + 1 < nodes.size(); i++ )
            {
                const Node& a = nodes[i];
                const Node& b = nodes[i + 1];

                if( a.l != b.l )
                    continue;

                const int  n = std::max( std::abs( b.ix - a.ix ), std::abs( b.iy - a.iy ) ), sx = sgn( b.ix - a.ix ), sy = sgn( b.iy - a.iy );
                const U16& mp = ( *full )[a.l];

                for( int k = 0; k <= n; k++ )
                {
                    if( mp[( a.iy + sy * k ) * GW + a.ix + sx * k] )
                        hit++;
                }
            }

            return hit * g * 12 * Wlen + ( plan ? plan( nodes ) : 0 );
        };
    }

    if( !collect && !rim.empty() && !opts.edgeRuns )   // mm run along the board edge beyond a short approach to a pad there
    {
        const U8*   rimp = &rim;
        const Extra before = extra;

        extra = [rimp, before, GW, g, Wlen]( const std::vector<Node>& nodes )
        {
            double    run = 0;
            const U8& rm = *rimp;

            for( size_t i = 0; i + 1 < nodes.size(); i++ )
            {
                const Node& a = nodes[i];
                const Node& b = nodes[i + 1];

                if( a.l != b.l )
                    continue;

                const int    n = std::max( std::abs( b.ix - a.ix ), std::abs( b.iy - a.iy ) ), sx = sgn( b.ix - a.ix ), sy = sgn( b.iy - a.iy );
                const double step = jsHypot( sx, sy ) * g;

                for( int k = 0; k < n; k++ )
                {
                    if( rm[( a.iy + sy * k ) * GW + a.ix + sx * k] && rm[( a.iy + sy * ( k + 1 ) ) * GW + a.ix + sx * ( k + 1 )] )
                        run += step;
                }
            }

            return std::max( 0.0, run - RIM_FREE_MM ) * RIM_COST * Wlen + ( before ? before( nodes ) : 0 );
        };
    }

    auto matched = [&]()
    {
        for( const MatchSpec& gm : opts.match )
        {
            if( std::find( gm.nets.begin(), gm.nets.end(), conn->net ) != gm.nets.end() )
                return true;
        }

        return false;
    };

    // plain signals only: fast, analog and RF lines keep their distance, and a line that is to be length-matched keeps
    // room for its serpentine
    if( !collect && !soft && opts.bundle && !isSupply( conn->net ) && kindOf( conn->net ) == "digital"
        && !Rx( conn->net, R"(DDR|SDRAM|DRAM|(^|[\/_])DQ[SM]?_?\d)" ) && !matched() )
    {
        // Tracks keep together: every mm a signal runs out in the open, with nothing beside it within about half a
        // millimetre, costs a little, so the escapes of a fine-pitch chip leave side by side as one bus and its vias
        // sit in a row, the way a person draws them.  The copper they do not scatter over stays one piece of ground.
        const bool              tightNow = tight;   // tight: the very next lane (a fan-out being combed)
        const std::vector<U16>* full = &conn->cls->full;
        const Extra             before = extra;
        const int               R = tightNow ? 1 : (int) std::max( 2.0, jsRound( 0.5 / G.g ) );

        extra = [tightNow, full, before, R, GW, GH, g, Wlen]( const std::vector<Node>& nodes )
        {
            double alone = 0;

            for( size_t i = 0; i + 1 < nodes.size(); i++ )
            {
                const Node& a = nodes[i];
                const Node& b = nodes[i + 1];

                if( a.l != b.l )
                    continue;

                const int    n = std::max( std::abs( b.ix - a.ix ), std::abs( b.iy - a.iy ) ), sx = sgn( b.ix - a.ix ), sy = sgn( b.iy - a.iy );
                const double step = jsHypot( sx, sy ) * g;
                const U16&   mp = ( *full )[a.l];

                if( mp.empty() )
                    continue;

                for( int k = 0; k < n; k++ )
                {
                    const int x = a.ix + sx * k, y = a.iy + sy * k;
                    bool      beside = false;

                    for( int j = 1; j <= R && !beside; j++ )
                    {
                        const int x1 = x - sy * j, y1 = y + sx * j, x2 = x + sy * j, y2 = y - sx * j;

                        if( ( x1 >= 0 && y1 >= 0 && x1 < GW && y1 < GH && mp[y1 * GW + x1] ) || ( x2 >= 0 && y2 >= 0 && x2 < GW && y2 < GH && mp[y2 * GW + x2] ) )
                            beside = true;
                    }

                    if( !beside )
                        alone += step;
                }
            }

            return alone * ( tightNow ? 4 : 1 ) * BUNDLE_COST * Wlen + ( before ? before( nodes ) : 0 );
        };
    }

    const bool hasMate = conn->partner && conn->partner->nodes && conn->partner->nodes->size() > 1;

    if( hasMate && !collect )   // the second line of a pair keeps beside the first: every mm farther than a pair pitch from it costs
    {
        const std::vector<Node> mate = *conn->partner->nodes;
        const double            reach = ( 2 * conn->cls->width + 2 * conn->cls->clr + 0.3 ) / G.g;
        const Extra             before = extra;

        extra = [mate, reach, before, g, Wlen]( const std::vector<Node>& nodes )
        {
            auto near_ = [&]( int ix, int iy, int l )
            {
                for( size_t i = 0; i + 1 < mate.size(); i++ )
                {
                    const Node& a = mate[i];
                    const Node& b = mate[i + 1];

                    if( a.l != l || b.l != l )
                        continue;

                    const double vx = b.ix - a.ix, vy = b.iy - a.iy, h = vx * vx + vy * vy;
                    const double t = h ? std::max( 0.0, std::min( 1.0, ( ( ix - a.ix ) * vx + ( iy - a.iy ) * vy ) / h ) ) : 0;

                    if( jsHypot( ix - a.ix - t * vx, iy - a.iy - t * vy ) <= reach )
                        return true;
                }

                return false;
            };

            double lone = 0;

            for( size_t i = 0; i + 1 < nodes.size(); i++ )
            {
                const Node& a = nodes[i];
                const Node& b = nodes[i + 1];

                if( a.l != b.l )
                    continue;

                const int    n = std::max( std::abs( b.ix - a.ix ), std::abs( b.iy - a.iy ) ), sx = sgn( b.ix - a.ix ), sy = sgn( b.iy - a.iy );
                const double step = jsHypot( sx, sy ) * g;

                for( int k = 0; k < n; k++ )
                {
                    if( !near_( a.ix + sx * k, a.iy + sy * k, a.l ) )
                        lone += step;
                }
            }

            return lone * 3 * Wlen + ( before ? before( nodes ) : 0 );
        };
    }

    double used = 0;

    for( const ConnP& c : net->conns )
    {
        if( c->nodes && c != conn && c->feat )
            used += c->feat->vias;
    }

    double maxVias = std::min( { viaBudget( *conn, gd ) - used, viaCap, !opts.maxViasPerConnection ? INF : std::max( 0.0, *opts.maxViasPerConnection ) } );

    if( extraVias && maxVias >= 1 && maxVias < INF )
        maxVias += extraVias;   // the ladder's rescue: one via above the limit (a limit of none stays none)

    const std::optional<Terminal> src = access( *A, maps, &rt ), tgt = access( *B, maps, &rt );

    if( !src )
        return std::nullopt;

    std::vector<Node>                      term = tb;
    std::optional<std::unordered_set<int>> zoneSet;

    if( zoneAt( B->cluster ) )
    {
        zoneSet.emplace();

        for( const Node& z : *net->zoneCells )
        {
            if( ( !conn->planeOnly || z.l == *conn->planeOnly ) && !maps[z.l][z.iy * GW + z.ix] )
            {
                // a plane layer takes no tracks, but a via may drop into the net's own pour on it
                if( !rt[z.l] )
                    rt[z.l] = 1;

                term.push_back( z );
                zoneSet->insert( z.l * GW * GH + z.iy * GW + z.ix );
            }
        }
    }

    if( !tgt && term.empty() )
        return std::nullopt;

    const int x0 = std::min( src->ix, tgt ? tgt->ix : src->ix ), x1 = std::max( src->ix, tgt ? tgt->ix : src->ix ),
              y0 = std::min( src->iy, tgt ? tgt->iy : src->iy ), y1 = std::max( src->iy, tgt ? tgt->iy : src->iy );
    const int span = std::max( x1 - x0, y1 - y0 );

    auto finish = [&]( ProbeResult res )
    {
        Found f;
        res.nodes = mitre( simplify( res.nodes ), maps );

        if( res.onTerm )
        {
            const Node& e = res.nodes.back();
            const int   k = e.l * GW * GH + e.iy * GW + e.ix;

            if( zoneSet && zoneSet->count( k ) && !owner.has( k ) )
                f.zoneEnd = true;
        }

        f.res = std::move( res );
        f.owner = owner;
        f.flip = flip;
        f.esc[0] = src->esc;
        f.esc[1] = tgt ? tgt->esc : std::nullopt;
        return f;
    };

    auto input = [&]( const Win& win, const Extra& ex )
    {
        ProbeInput in;
        in.G = &G; in.maps = &maps; in.vmaps = &vmaps; in.src = *src; in.tgt = tgt; in.term = term; in.win = win; in.pref = pref; in.W = W;
        in.allowVias = gd.allowVias && maxVias > 0; in.maxSteps = 6e6; in.routable = &rt; in.maxVias = maxVias; in.extra = ex;
        return in;
    };

    // A global plan steers the search of a connection its negotiation moved off the direct path (the rest are left to
    // the search alone): every mm outside the connection's corridor and every mm off the layer the plan put a tile on
    // costs extra (`outside`, `layerCost`).  With `mask` the search first looks inside the corridor only, and at the
    // whole board when nothing is found there.  Not a net with a pour (it may end anywhere in it), and not a one-layer
    // try of a connection the plan sends through a via.
    const Corridor*   cor0 = cor00 && ( !noSteer || strict ) ? cor00 : nullptr;
    const std::string steerAs = cor0 ? planOpts().steer : std::string( "none" );
    const Corridor*   cor = cor0 && ( cor0->given || steerAs == "all" || ( steerAs == "moved" && cor0->moved ) ) ? cor0 : nullptr;
    Extra             steer = extra;
    bool              steered = false;

    if( cor && !( cor->vias > 0 && maxVias <= 0 ) )
    {
        const PlanResult* pl = &*gplan;
        const int         kk = pl->k;
        const PlanOpts    po = planOpts();
        const int         nRoutable = (int) std::count_if( G.routable.begin(), G.routable.end(), []( uint8_t r ) { return r != 0; } );
        const double      lc = nRoutable > 1 ? ( cor->given ? std::max( po.layerCost, strict ? STRICT_LAYER : GIVEN_LAYER ) : po.layerCost ) : 0;
        const double      oc = cor->given ? std::max( po.outside, GIVEN_OUTSIDE ) : po.outside;
        const Extra       before = extra;

        if( lc > 0 || oc > 0 )
        {
            steered = true;

            steer = [cor, pl, kk, lc, oc, before, g, Wlen]( const std::vector<Node>& nodes )
            {
                double off = 0, out = 0;

                for( size_t i = 0; i + 1 < nodes.size(); i++ )
                {
                    const Node& a = nodes[i];
                    const Node& b = nodes[i + 1];

                    if( a.l != b.l )
                        continue;

                    const int    n = std::max( std::abs( b.ix - a.ix ), std::abs( b.iy - a.iy ) ), sx = sgn( b.ix - a.ix ), sy = sgn( b.iy - a.iy );
                    const double step = jsHypot( sx, sy ) * g;

                    for( int q = 0; q < n; q++ )
                    {
                        const int r = ( ( a.iy + sy * q ) / kk ) * pl->nx + ( ( a.ix + sx * q ) / kk );

                        if( !cor->tiles[r] )
                        {
                            out += step;
                        }
                        else
                        {
                            const int want = cor->layer[r];

                            if( want >= 0 && want != a.l )
                                off += step;
                        }
                    }
                }

                return ( off * lc + out * oc ) * Wlen + ( before ? before( nodes ) : 0 );
            };
        }

        if( po.mask || cor->given )
        {
            double tx0 = INF, ty0 = INF, tx1 = -INF, ty1 = -INF;

            for( size_t r = 0; r < cor->tiles.size(); r++ )
            {
                if( cor->tiles[r] )
                {
                    const double tx = (int) r % pl->nx, ty = (int) r / pl->nx;
                    tx0 = std::min( tx0, tx );
                    tx1 = std::max( tx1, tx );
                    ty0 = std::min( ty0, ty );
                    ty1 = std::max( ty1, ty );
                }
            }

            const Win win{ (int) std::max( 0.0, std::min( tx0 * kk, (double) x0 ) ), (int) std::max( 0.0, std::min( ty0 * kk, (double) y0 ) ),
                           (int) std::min( (double) GW - 1, std::max( ( tx1 + 1 ) * kk - 1, (double) x1 ) ),
                           (int) std::min( (double) GH - 1, std::max( ( ty1 + 1 ) * kk - 1, (double) y1 ) ) };
            const U8   block = corridorMask( *cor, { A->p, B->p }, po.open, win );
            ProbeInput in = input( win, steer );
            in.block = &block;

            if( std::optional<ProbeResult> res = probe( in ) )
            {
                planStat.inside++;

                if( cor->given )
                    planStat.givenInside++;

                return finish( std::move( *res ) );
            }

            planStat.outside++;
        }
    }

    if( strict )
        return std::nullopt;   // a strict path: inside its corridor or not at all

    const int margins[3] = { (int) std::max( 14.0, jsRound( span * 0.35 ) ), (int) std::max( 50.0, jsRound( span * 1.2 ) ), std::max( GW, GH ) };

    for( int mg : margins )
    {
        const Win  win{ std::max( 0, x0 - mg ), std::max( 0, y0 - mg ), std::min( GW - 1, x1 + mg ), std::min( GH - 1, y1 + mg ) };
        ProbeInput in = input( win, steer );
        in.collect = collect;

        if( std::optional<ProbeResult> res = probe( in ) )
        {
            if( steered )
            {
                bool inside = true;

                for( const Node& x : res->nodes )
                {
                    if( !cor->tiles[( x.iy / gplan->k ) * gplan->nx + ( x.ix / gplan->k )] )
                    {
                        inside = false;
                        break;
                    }
                }

                if( inside )
                    planStat.inside++;
                else
                    planStat.outside++;

                if( !inside && cor->given )
                    givenOut.add( conn->net );
            }

            return finish( std::move( *res ) );
        }

        if( win.x0 == 0 && win.y0 == 0 && win.x1 == GW - 1 && win.y1 == GH - 1 )
            break;
    }

    return std::nullopt;
}

// ------------------------------------------------------------------ global plan (globalplan.ts)
PlanOpts Router::planOpts() const
{
    const PlanOptions& q = opts.plan;
    PlanOpts           o;
    o.tile = q.tile ? *q.tile : 0;
    o.iters = q.iters && *q.iters ? *q.iters : 16;
    o.layerCost = q.layerCost ? *q.layerCost : 0.5;
    o.outside = q.outside ? *q.outside : 0.5;
    o.mask = q.mask;
    o.vias = q.vias;
    o.open = q.open ? *q.open : 1;
    o.steer = !q.steer.empty() ? q.steer : std::string( "moved" );
    o.order = q.order;
    o.rip = q.rip;
    o.paths = q.hasPaths ? &q.paths : nullptr;
    o.ring = q.ring ? *q.ring : 0.5;
    o.strict = q.strict;
    return o;
}

/// How many rounds of the plan's negotiation fought over the connection (0: the plan never had to move it).
int Router::contested( const Conn& c ) const
{
    const Corridor* cor = gplan ? gplan->corridors.get( c.id ) : nullptr;
    return cor && planOpts().rip ? cor->contest : 0;
}

/// The smallest centre distance between two pads of one part with three pads or more (Infinity when there is none).
double Router::minPadPitch() const
{
    double best = INF;

    for( const MItem& it : m.items )
    {
        if( it.kind != MItem::FOOTPRINT || it.pads.size() < 3 )
            continue;

        std::vector<Pt> pts;

        for( const MPad& q : it.pads )
            pts.push_back( { q.x, q.y } );

        jsSort( pts.begin(), pts.end(), []( const Pt& a, const Pt& b ) { return a[0] != b[0] ? a[0] < b[0] : a[1] < b[1]; } );

        for( size_t i = 0; i < pts.size(); i++ )
        {
            for( size_t j = i + 1; j < pts.size(); j++ )
            {
                const double dx = pts[j][0] - pts[i][0];

                if( dx >= best )
                    break;

                const double d = jsHypot( dx, pts[j][1] - pts[i][1] );

                if( d > 1e-6 && d < best )
                    best = d;
            }
        }
    }

    return best;
}

/// Plan every connection still to be laid on the tile graph: the plan sets the order and the routes taken up first,
/// and the corridors of the connections it moved steer find().
void Router::planGlobal()
{
    const PlanOpts     po = planOpts();
    std::vector<ConnP> open;

    for( const ConnP& c : conns )
    {
        if( !c->nodes && !c->moot && !c->planeOnly && !c->pairOnly )
            open.push_back( c );
    }

    if( open.empty() )
        return;

    JsMap<RuleClass*, int> count;

    for( const ConnP& c : open )
        count.at( c->cls.get() )++;

    RuleClassP ref = open[0]->cls;

    for( const ConnP& c : open )   // the first class with the highest count, in the order the classes were first met
    {
        if( count.value( c->cls.get(), 0 ) > count.value( ref.get(), 0 ) )
            ref = c->cls;
    }

    planRef = ref;
    std::vector<PlanConn> pcs;

    for( const ConnP& c : open )
        pcs.push_back( planConnOf( *c ) );

    PlanInput in;
    in.G = &G; in.maps = &ref->fixed; in.vmaps = &ref->vfixed; in.pitch = ref->width + ref->clr; in.viaPitch = ref->viaD + ref->clr;
    in.need = ref->clr + ref->width / 2; in.pref = pref; in.viaMm = W.via / std::max( 1e-6, W.length ); in.minPitch = minPadPitch();

    if( po.tile )
        in.tile = po.tile;

    in.iters = po.iters;
    in.given = givenPaths( open, pcs, po );
    gplan = globalPlan( in, pcs );
}

/// The plan's written paths matched to the open connections: per net, each list of points goes to the connection
/// whose ends lie nearest its ends (the sum of the two distances, the list either way round).
std::vector<PlanGiven> Router::givenPaths( const std::vector<ConnP>& open, const std::vector<PlanConn>& pcs, const PlanOpts& po )
{
    std::vector<PlanGiven> out;
    givenMissed.clear();

    if( !po.paths )
        return out;

    auto lay = [&]( const PathPt& q ) -> double
    {
        if( q.isNum )
            return q.num;

        auto it = std::find( G.layers.begin(), G.layers.end(), q.name );
        return it == G.layers.end() ? -1 : (double) ( it - G.layers.begin() );
    };

    JsMap<std::string, std::vector<int>> byNet;

    for( size_t i = 0; i < open.size(); i++ )
        byNet.at( open[i]->net ).push_back( (int) i );

    auto bare = []( const std::string& n ) { return !n.empty() && n[0] == '/' ? n.substr( 1 ) : n; };

    for( auto& [net0, lists] : *po.paths )
    {
        NetInfoP hit = netOf( net0 );

        if( !hit )
        {
            for( const NetInfoP& n : nets )
            {
                if( bare( n->key ) == bare( net0 ) )
                {
                    hit = n;
                    break;
                }
            }
        }

        const std::string net = hit ? hit->key : net0;
        std::vector<int>  idx = byNet.value( net );

        for( const std::vector<PathPt>& raw : lists )
        {
            std::vector<std::array<double, 3>> pts;

            for( const PathPt& q : raw )
            {
                const double l = lay( q );

                if( l >= 0 && l < (double) G.routable.size() && l == std::floor( l ) && G.routable[(int) l] )
                    pts.push_back( { q.x, q.y, l } );
            }

            if( pts.empty() )
            {
                givenMissed.push_back( bare( net ) + ": no point on a routing layer" );
                continue;
            }

            int    best = -1;
            double bd = INF;
            const std::array<double, 3>& a0 = pts[0];
            const std::array<double, 3>& a1 = pts.back();

            auto d = []( const Pt& p, const std::array<double, 3>& q ) { return jsHypot( p[0] - q[0], p[1] - q[1] ); };

            for( int i : idx )
            {
                const ConnP& c = open[i];
                const double v = std::min( d( c->a->p, a0 ) + d( c->b->p, a1 ), d( c->a->p, a1 ) + d( c->b->p, a0 ) );

                if( v < bd )
                {
                    bd = v;
                    best = i;
                }
            }

            if( best < 0 )
            {
                givenMissed.push_back( bare( net ) + ": no open connection" );
                continue;
            }

            idx.erase( std::find( idx.begin(), idx.end(), best ) );
            out.push_back( { pcs[best], pts, std::max( 0.0, po.ring ) } );
        }
    }

    return out;
}

nlohmann::json Router::planReport()
{
    if( !gplan )
        return nlohmann::json();

    const PlanResult& pl = *gplan;

    auto r3 = []( double v ) { return jsFixed( v, 3 ); };

    int viaConns = 0, given = 0;

    for( auto& [id, c] : pl.corridors )
    {
        if( c.vias > 0 )
            viaConns++;

        if( c.given )
            given++;
    }

    nlohmann::json j = { { "tile", r3( pl.T ) },
                         { "tiles", { pl.nx, pl.ny } },
                         { "conns", pl.corridors.size() },
                         { "iterations", pl.iterations },
                         { "overflowFirst", r3( pl.overflowFirst ) },
                         { "overflow", r3( pl.overflow ) },
                         { "crossings", pl.crossings },
                         { "relayered", pl.relayered },
                         { "moved", pl.moved },
                         { "contested", pl.contested },
                         { "viaConns", viaConns },
                         { "ms", pl.ms },
                         { "inside", planStat.inside },
                         { "outside", planStat.outside } };

    if( given || !givenMissed.empty() )
    {
        j["given"] = given;
        j["givenInside"] = planStat.givenInside;

        if( !givenMissed.empty() )
            j["givenMissed"] = givenMissed;

        if( givenOut.size() )
        {
            nlohmann::json arr = nlohmann::json::array();

            for( const std::string& n : givenOut )
                arr.push_back( !n.empty() && n[0] == '/' ? n.substr( 1 ) : n );

            j["givenOutside"] = arr;
        }
    }

    return j;
}

} // namespace AR
} // namespace ANALYSIS
