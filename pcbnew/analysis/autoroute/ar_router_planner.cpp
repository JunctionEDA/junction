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

// Route > Route Planner (kind "route_plan"): the board's open connections as whoever routes them by hand (a person,
// or the routing AI through MCP) needs to see them before the first track.  Nothing is laid.
//
// The planner is the global half of a router without the detailed half: the router's own picture of the board (rule
// classes, clearances, keep-outs, pads, the fixed copper) and its coarse plan on a tile graph (globalplan, negotiated
// congestion) give each connection a corridor and say where the board is too full.  On top of that each connection is
// tried alone on the board as it stands (the router's search, nothing kept): a connection that cannot be made even
// alone needs something moved, and the straight line between its pads says what is in the way.  The route order puts
// the critical nets first and then the connections with the fewest ways through (contested corridors, long detours,
// a closed-in end), the way a person routes the hard parts while the board is still empty.
//
// Probes answer "what is in the way of this line": every piece of copper, keep-out and edge a track of the net's class
// would come too close to along it, in order, and where a via of that class fits near the first one.

#include <chrono>

#include "ar_router.h"
#include "ar_router_util.h"

namespace ANALYSIS
{
namespace AR
{

namespace
{

double plannerNow()
{
    return std::chrono::duration<double, std::milli>( std::chrono::steady_clock::now().time_since_epoch() ).count();
}

double r2( double x )
{
    return jsRound( x * 100 ) / 100;
}

std::string bareNet( const std::string& n )
{
    return !n.empty() && n[0] == '/' ? n.substr( 1 ) : n;
}

struct Hit
{
    double      t = 0;      ///< along the line, 0..1
    std::string what;       ///< pad, track, via, hole, edge, keep-out
    std::string name;       ///< the pad's name, else ""
    std::string net;
    std::string layer;
    Pt          at{};
    double      gap = 0, need = 0;
};

} // namespace


nlohmann::json Router::plannerReport()
{
    const double         t0 = plannerNow();
    const PlannerOptions& po = opts.planner;

    if( G.layers.empty() || G.W <= 0 || G.H <= 0 )
        return nlohmann::json();

    // probes_only: the probe lines alone (a route that stopped short asks what is in its way), no plan
    if( !po.probesOnly )
    {
        precheck();
        planGlobal();
    }

    const std::optional<PlanResult>& pl = gplan;

    const double g = G.g;
    auto cellAt = [&]( double x, double y )
    {
        const double ix = jsRound( ( x - G.ox ) / g ), iy = jsRound( ( y - G.oy ) / g );
        return ix < 0 || iy < 0 || ix >= G.W || iy >= G.H ? -1 : (int) iy * G.W + (int) ix;
    };
    auto outsideAt = [&]( int c ) { return c < 0 || ( !G.outside.empty() && G.outside[c] ); };
    auto keepAt = [&]( int l, int c ) { return c >= 0 && l < (int) G.keep.size() && !G.keep[l].empty() && G.keep[l][c]; };
    auto layerIndex = [&]( const std::string& name )
    {
        for( int l = 0; l < (int) G.layers.size(); l++ )
        {
            if( G.layers[l] == name )
                return l;
        }

        return -1;
    };

    // What a track of class `cls` (net `net`) would come too close to on the straight line a-b on layer l, in order.
    auto lineHits = [&]( const Pt& a, const Pt& b, int l, const RuleClass& cls, const std::string& net, size_t cap )
    {
        std::vector<Hit> hits;
        const double     len = std::hypot( b[0] - a[0], b[1] - a[1] );
        const int        n = std::max( 1, (int) std::ceil( len / std::max( 0.02, g / 2 ) ) );
        const Box        seg = { std::min( a[0], b[0] ), std::min( a[1], b[1] ), std::max( a[0], b[0] ), std::max( a[1], b[1] ) };

        for( const auto& [key, list] : G.obstacles )
        {
            if( !key.empty() && bareNet( key ) == bareNet( net ) )
                continue;

            for( const ObstacleP& o : list )
            {
                if( !o->shape || !has( o->layers, l ) || ( !net.empty() && bareNet( o->net ) == bareNet( net ) ) )
                    continue;

                const double need = growFor( G, cls, *o );
                const Box    bb = bboxOf( *o->shape );

                if( bb[0] - need > seg[2] || bb[2] + need < seg[0] || bb[1] - need > seg[3] || bb[3] + need < seg[1] )
                    continue;

                double best = INF, bt = 0;
                Pt     bp{};

                for( int i = 0; i <= n; i++ )
                {
                    const double t = (double) i / n;
                    const double x = a[0] + ( b[0] - a[0] ) * t, y = a[1] + ( b[1] - a[1] ) * t;
                    const double d = pointGap( *o->shape, x, y );

                    if( d < best )
                    {
                        best = d;
                        bt = t;
                        bp = { x, y };
                    }
                }

                // a few microns of slack: the grid's own rounding is not a clash
                if( best >= need - 0.002 )
                    continue;

                Hit h;
                h.t = bt;
                h.at = bp;
                h.gap = std::max( 0.0, best - cls.width / 2 );
                h.need = need - cls.width / 2;
                h.net = bareNet( o->net.empty() ? key : o->net );
                h.layer = G.layers[l];

                if( o->edge )
                    h.what = "edge";
                else if( o->pad )
                {
                    h.what = "pad";
                    const std::string* nm = padNames.get( key3( ( bb[0] + bb[2] ) / 2, ( bb[1] + bb[3] ) / 2 ) );
                    h.name = nm ? *nm : std::string();
                }
                else if( o->thru && o->drill )
                    h.what = "via";
                else if( o->thru )
                    h.what = h.net.empty() ? "hole" : "via";
                else if( o->shape->t == Shape::POLY && !o->shape->solid )
                    h.what = "pour";   // a filled zone of another net, as last filled: refill or move it
                else
                    h.what = "track";

                hits.push_back( h );
            }
        }

        // keep-outs and the board edge as the grid has them (cells along the line)
        bool inKeep = false, inOut = false;

        for( int i = 0; i <= n; i++ )
        {
            const double t = (double) i / n;
            const double x = a[0] + ( b[0] - a[0] ) * t, y = a[1] + ( b[1] - a[1] ) * t;
            const int    c = cellAt( x, y );
            const bool   k = keepAt( l, c ), out = outsideAt( c );

            if( k && !inKeep )
                hits.push_back( { t, "keep-out", "", "", G.layers[l], { x, y }, 0, 0 } );

            if( out && !inOut )
                hits.push_back( { t, "edge", "", "", G.layers[l], { x, y }, 0, 0 } );

            inKeep = k;
            inOut = out;
        }

        std::stable_sort( hits.begin(), hits.end(), []( const Hit& x, const Hit& y ) { return x.t < y.t; } );

        // one line per thing in the way (a pour or a long track touches many samples but is one item)
        std::vector<Hit> out;

        for( const Hit& h : hits )
        {
            bool dup = false;

            for( const Hit& k : out )
            {
                if( k.what == h.what && k.net == h.net && k.name == h.name && std::abs( k.t - h.t ) * len < 1.0 )
                    dup = true;
            }

            if( !dup )
                out.push_back( h );

            if( out.size() >= cap )
                break;
        }

        return out;
    };

    auto hitJson = [&]( const Hit& h )
    {
        nlohmann::json j = { { "what", h.what }, { "at", { r2( h.at[0] ), r2( h.at[1] ) } }, { "layer", h.layer } };

        if( !h.name.empty() )
            j["pad"] = h.name;

        if( !h.net.empty() )
            j["net"] = h.net;

        if( h.need > 0 )
        {
            j["gap"] = r2( h.gap );
            j["need"] = r2( h.need );
        }

        return j;
    };

    // Where a via of class cls can stand near p (cell centres, nearest first).
    auto viaSites = [&]( const Pt& p, const RuleClass& cls, size_t cap )
    {
        std::vector<std::pair<double, Pt>> found;
        const int                          R = std::max( 1, (int) std::ceil( 2.5 / g ) );
        const int                          cx = (int) jsRound( ( p[0] - G.ox ) / g ), cy = (int) jsRound( ( p[1] - G.oy ) / g );

        for( int dy = -R; dy <= R; dy++ )
        {
            for( int dx = -R; dx <= R; dx++ )
            {
                const int ix = cx + dx, iy = cy + dy;

                if( ix < 0 || iy < 0 || ix >= G.W || iy >= G.H )
                    continue;

                const int c = iy * G.W + ix;

                if( outsideAt( c ) || !viaFits( G, cls.vfixed, c ) )
                    continue;

                bool kept = false;

                for( int l = 0; l < (int) G.layers.size(); l++ )
                    kept = kept || keepAt( l, c );

                if( kept )
                    continue;

                found.push_back( { std::hypot( dx, dy ) * g, { G.ox + ix * g, G.oy + iy * g } } );
            }
        }

        std::stable_sort( found.begin(), found.end(), []( const auto& x, const auto& y ) { return x.first < y.first; } );
        nlohmann::json out = nlohmann::json::array();

        // keep them apart (a via's diameter) so the list offers real choices, not neighbouring cells
        std::vector<Pt> kept;

        for( const auto& [d, q] : found )
        {
            bool near_ = false;

            for( const Pt& k : kept )
                near_ = near_ || std::hypot( k[0] - q[0], k[1] - q[1] ) < std::max( cls.viaD, g * 2 );

            if( near_ )
                continue;

            kept.push_back( q );
            out.push_back( { r2( q[0] ), r2( q[1] ) } );

            if( kept.size() >= cap )
                break;
        }

        return out;
    };

    // ---- scope: a part, a box, or the whole board -------------------------------------------------------------
    auto inScope = [&]( const Conn& c )
    {
        if( !po.ref.empty() )
        {
            const std::string pre = po.ref + ".";
            return padName( c.a->p ).rfind( pre, 0 ) == 0 || padName( c.b->p ).rfind( pre, 0 ) == 0;
        }

        if( po.box )
        {
            const Box& b = *po.box;
            auto       in = [&]( const Pt& p ) { return p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3]; };
            return in( c.a->p ) || in( c.b->p );
        }

        return true;
    };

    std::map<int, const SealedReport*> sealedOf;

    for( const SealedReport& sp : sealedPads )
    {
        for( const ConnP& c : conns )
        {
            if( c->sealed && c->net == sp.net && ( key3( c->a->p ) == key3( sp.p ) || key3( c->b->p ) == key3( sp.p ) ) )
                sealedOf[c->id] = &sp;
        }
    }

    struct Row
    {
        ConnP          c;
        bool           critical = false, pair = false;
        bool           exitA = true, exitB = true;
        std::string    alone;   ///< "routes", "blocked", "sealed", "not tried"
        double         aloneMm = 0;
        int            aloneVias = 0;
        double         corridorMm = 0, over = 0;
        int            contest = 0, planVias = 0;
        nlohmann::json corridor = nlohmann::json::array();
        std::vector<Hit> blockers;
        std::string    blockLayer;
        double         difficulty = 0;
        std::vector<std::string> why;
    };

    std::vector<Row> plan;

    // the differential pairs the router would lay together (layPairs), so they lead the order
    std::set<int> pairConns;

    if( opts.pairs && !po.probesOnly )
    {
        if( !pairList )
            pairList = findPairs();

        for( const PairP& pr : *pairList )
        {
            if( pr->cp )
                pairConns.insert( pr->cp->id );

            if( pr->cn )
                pairConns.insert( pr->cn->id );
        }
    }
    int              total = 0;

    for( const ConnP& c : conns )
    {
        if( po.probesOnly || c->nodes || c->moot || c->planeOnly || c->stitch )
            continue;

        total++;

        if( !inScope( *c ) )
            continue;

        Row r;
        r.c = c;
        r.critical = isCritical( c->net, kindOf( c->net ) );
        r.pair = c->pair || !!c->pairOnly || pairConns.count( c->id );
        plan.push_back( r );
    }

    const int GT = pl ? pl->nx * pl->ny : 0;
    double    aloneSpent = 0;
    int       tried = 0;

    for( Row& r : plan )
    {
        const ConnP&   c = r.c;
        const NetInfoP net = netOf( c->net );

        // the exits: can a track of the class leave each pad on the board as it stands
        lift( *net, 1, c->cls );
        cur = c;
        curSoft = true;
        r.exitA = !!access( *c->a, c->cls->fixed );
        r.exitB = !!access( *c->b, c->cls->fixed );
        lift( *net, -1, c->cls );
        cur.reset();
        curSoft = false;

        // the corridor the coarse plan gave it
        if( const Corridor* cor = pl ? pl->corridors.get( c->id ) : nullptr; cor && GT > 0 )
        {
            r.over = cor->overflow;
            r.contest = cor->contest;
            r.planVias = cor->vias;
            const std::vector<int>& q = cor->path;
            auto at = [&]( int n ) -> Pt
            {
                const int rr = n % GT;
                return { G.ox + ( ( rr % pl->nx ) + 0.5 ) * pl->T, G.oy + ( ( rr / pl->nx ) + 0.5 ) * pl->T };
            };

            Pt last = c->a->p;

            for( size_t i = 0; i < q.size(); i++ )
            {
                const bool via = i + 1 < q.size() && std::abs( q[i + 1] - q[i] ) >= GT;
                const bool wasVia = i > 0 && std::abs( q[i] - q[i - 1] ) >= GT;
                const bool turn = i > 0 && i + 1 < q.size() && !via && !wasVia && q[i + 1] - q[i] != q[i] - q[i - 1];
                const Pt   p = at( q[i] );

                r.corridorMm += std::hypot( p[0] - last[0], p[1] - last[1] );
                last = p;

                if( i == 0 || i == q.size() - 1 || via || turn )
                    r.corridor.push_back( { r2( p[0] ), r2( p[1] ), G.layers[q[i] / GT] } );
            }

            r.corridorMm += std::hypot( c->b->p[0] - last[0], c->b->p[1] - last[1] );

            if( r.corridor.size() > 24 )
            {
                nlohmann::json cut = nlohmann::json::array();

                for( size_t i = 0; i < 12; i++ )
                    cut.push_back( r.corridor[i] );

                for( size_t i = r.corridor.size() - 12; i < r.corridor.size(); i++ )
                    cut.push_back( r.corridor[i] );

                r.corridor = cut;
            }
        }

        // alone on the board as it stands (the router's own search; nothing is kept)
        if( c->sealed )
        {
            r.alone = "sealed";
        }
        else if( aloneSpent > po.aloneMs || r.pair )
        {
            r.alone = r.pair ? "pair" : "not tried";
        }
        else
        {
            const double t1 = plannerNow();
            std::optional<Found> f = find( c, true );
            aloneSpent += plannerNow() - t1;
            tried++;

            if( f && !f->res.nodes.empty() )
            {
                const Features ft = featuresOf( G, f->res.nodes, pref );
                r.alone = "routes";
                r.aloneMm = ft.length;
                r.aloneVias = (int) ft.vias;
            }
            else
            {
                r.alone = "blocked";
            }
        }

        // what stands on the straight line between the pads, on the layer where the least does
        if( r.alone != "routes" )
        {
            std::vector<int> ls;

            for( int l : c->a->layers )
            {
                if( l < (int) G.routable.size() && G.routable[l] && has( c->b->layers, l ) )
                    ls.push_back( l );
            }

            if( ls.empty() )
            {
                for( int l : c->a->layers )
                {
                    if( l < (int) G.routable.size() && G.routable[l] )
                        ls.push_back( l );
                }
            }

            bool first = true;

            for( int l : ls )
            {
                std::vector<Hit> h = lineHits( c->a->p, c->b->p, l, *c->cls, c->net, 6 );

                if( first || h.size() < r.blockers.size() )
                {
                    r.blockers = h;
                    r.blockLayer = G.layers[l];
                    first = false;
                }
            }
        }

        // how hard: what a person would route first while the board is still empty
        const double direct = std::max( 0.1, c->len );
        const double detour = r.corridorMm > 0 ? r.corridorMm / direct : 1;

        if( r.alone == "sealed" )
        {
            r.difficulty = 100;
            r.why.push_back( "a pad is closed in: move or remove what surrounds it" );
        }
        else if( r.alone == "blocked" )
        {
            r.difficulty = 90;
            r.why.push_back( "no route even alone on the board as it stands" );
        }
        else
        {
            if( !r.exitA || !r.exitB )
            {
                r.difficulty += 30;
                r.why.push_back( std::string( "only a narrow way out of " ) + padName( !r.exitA ? c->a->p : c->b->p ) );
            }

            if( r.over > 0 )
            {
                r.difficulty += std::min( 30.0, r.over * 6 );
                r.why.push_back( "its corridor is over capacity by " + num( r2( r.over ) ) + " mm" );
            }

            if( r.contest > 0 )
            {
                r.difficulty += std::min( 20, r.contest * 5 );
                r.why.push_back( "the plan had to fight for its corridor" );
            }

            if( detour > 1.4 && c->len > 2 )
            {
                r.difficulty += std::min( 20.0, ( detour - 1 ) * 10 );
                r.why.push_back( "the free way round is " + num( jsRound( detour * 10 ) / 10 ) + "x the straight line" );
            }

            if( r.alone == "routes" && r.aloneVias > 0 )
                r.difficulty += 5 * r.aloneVias;

            r.difficulty = std::min( 89.0, r.difficulty );
        }

        if( r.critical )
            r.why.insert( r.why.begin(), "critical net (" + ( kindOf( c->net ).empty() ? std::string( "USB, RF or clock" ) : kindOf( c->net ) ) + ")" );

        if( r.pair )
            r.why.insert( r.why.begin(), "differential pair: route both lines together" );
    }

    // ---- the order: critical and pairs first, then the fewest ways through, then the short ones -----------------
    std::vector<size_t> idx( plan.size() );

    for( size_t i = 0; i < plan.size(); i++ )
        idx[i] = i;

    auto tier = [&]( const Row& r )
    {
        if( r.alone == "sealed" || r.alone == "blocked" )
            return 3;   // needs a change first: listed last, under "blocked"

        if( r.pair )
            return 0;

        return r.critical ? 1 : 2;
    };

    std::stable_sort( idx.begin(), idx.end(),
                      [&]( size_t x, size_t y )
                      {
                          const Row& a = plan[x];
                          const Row& b = plan[y];

                          if( tier( a ) != tier( b ) )
                              return tier( a ) < tier( b );

                          if( std::abs( a.difficulty - b.difficulty ) > 0.5 )
                              return a.difficulty > b.difficulty;

                          return a.c->len < b.c->len;
                      } );

    nlohmann::json conJ = nlohmann::json::array();
    nlohmann::json blockedJ = nlohmann::json::array();
    int            n = 0, routes = 0, blocked = 0, sealed = 0;

    for( size_t i : idx )
    {
        const Row& r = plan[i];

        if( r.alone == "routes" )
            routes++;
        else if( r.alone == "blocked" )
            blocked++;
        else if( r.alone == "sealed" )
            sealed++;

        nlohmann::json j = { { "net", bareNet( r.c->net ) },
                             { "from", padName( r.c->a->p ) },
                             { "to", padName( r.c->b->p ) },
                             { "from_at", { r2( r.c->a->p[0] ), r2( r.c->a->p[1] ) } },
                             { "to_at", { r2( r.c->b->p[0] ), r2( r.c->b->p[1] ) } },
                             { "mm", r2( r.c->len ) },
                             { "width", r2( r.c->cls->width ) },
                             { "clearance", r2( r.c->cls->clr ) },
                             { "alone", r.alone },
                             { "difficulty", (int) jsRound( r.difficulty ) } };

        if( r.alone == "routes" )
        {
            j["alone_mm"] = r2( r.aloneMm );
            j["alone_vias"] = r.aloneVias;
        }

        if( !r.exitA || !r.exitB )
            j["closed_end"] = padName( !r.exitA ? r.c->a->p : r.c->b->p );

        if( !r.corridor.empty() )
        {
            j["corridor"] = r.corridor;
            j["corridor_mm"] = r2( r.corridorMm );

            if( r.planVias )
                j["corridor_vias"] = r.planVias;

            if( r.over > 0 )
                j["over_mm"] = r2( r.over );
        }

        if( !r.why.empty() )
            j["why"] = r.why;

        if( !r.blockers.empty() )
        {
            nlohmann::json b = nlohmann::json::array();

            for( const Hit& h : r.blockers )
                b.push_back( hitJson( h ) );

            j["straight_line"] = { { "layer", r.blockLayer }, { "blocked_by", b } };
        }

        if( auto so = sealedOf.find( r.c->id ); so != sealedOf.end() )
            j["detail"] = so->second->detail;

        if( tier( r ) == 3 )
        {
            blockedJ.push_back( j );
        }
        else if( n < po.maxRows )
        {
            j["order"] = ++n;
            conJ.push_back( j );
        }
    }

    // ---- congestion: the tile borders the plan could not fit, worst first -------------------------------------
    nlohmann::json hot = nlohmann::json::array();

    if( pl )
    {
        for( const Hot& h : pl->hot )
        {
            const double x = G.ox + ( h.tx + ( h.side == 0 ? 1 : 0.5 ) ) * pl->T;
            const double y = G.oy + ( h.ty + ( h.side == 1 ? 1 : 0.5 ) ) * pl->T;

            if( po.box && !( x >= ( *po.box )[0] && x <= ( *po.box )[2] && y >= ( *po.box )[1] && y <= ( *po.box )[3] ) )
                continue;

            nlohmann::json nts = nlohmann::json::array();

            for( const std::string& nm : h.nets )
                nts.push_back( bareNet( nm ) );

            hot.push_back( { { "at", { r2( x ), r2( y ) } },
                             { "layer", h.l >= 0 ? G.layers[h.l] : std::string( "via" ) },
                             { "over_mm", r2( h.over ) },
                             { "nets", nts } } );

            if( hot.size() >= 20 )
                break;
        }
    }

    // ---- probes ----------------------------------------------------------------------------------------------
    nlohmann::json probesJ = nlohmann::json::array();

    for( const PlannerProbe& p : po.probes )
    {
        std::string key = p.net;

        if( !key.empty() && !netMap.get( key ) && netMap.get( "/" + key ) )
            key = "/" + key;

        // no net given: the net of the copper the line starts on (a pad, track or via), so it is not its own obstacle
        std::string found;

        if( key.empty() )
        {
            for( const auto& [okey, list] : G.obstacles )
            {
                for( const ObstacleP& o : list )
                {
                    const std::string n = o->net.empty() ? okey : o->net;

                    if( o->shape && !o->edge && !n.empty() && pointGap( *o->shape, p.a[0], p.a[1] ) <= 0.001 )
                    {
                        found = n;
                        break;
                    }
                }

                if( !found.empty() )
                    break;
            }

            key = found;
        }

        RuleClassP cls = key.empty() ? ( planRef ? planRef : ( !G.classes.empty() ? G.classes.begin()->second : nullptr ) )
                                     : classFor( key );

        if( !cls )
            cls = classFor( std::string() );

        std::vector<int> ls;

        if( !p.layer.empty() )
        {
            const int l = layerIndex( p.layer );

            if( l < 0 )
            {
                probesJ.push_back( { { "from", { p.a[0], p.a[1] } }, { "to", { p.b[0], p.b[1] } },
                                     { "error", "no copper layer \"" + p.layer + "\"" } } );
                continue;
            }

            ls.push_back( l );
        }
        else
        {
            for( int l = 0; l < (int) G.layers.size(); l++ )
            {
                if( G.routable[l] )
                    ls.push_back( l );
            }
        }

        nlohmann::json per = nlohmann::json::array();
        nlohmann::json clearOn = nlohmann::json::array();
        Pt             firstAt = p.b;
        double         firstT = INF;

        for( int l : ls )
        {
            std::vector<Hit> h = lineHits( p.a, p.b, l, *cls, key, 8 );

            if( h.empty() )
            {
                clearOn.push_back( G.layers[l] );
                continue;
            }

            nlohmann::json b = nlohmann::json::array();

            for( const Hit& x : h )
                b.push_back( hitJson( x ) );

            if( h[0].t < firstT )
            {
                firstT = h[0].t;
                firstAt = h[0].at;
            }

            per.push_back( { { "layer", G.layers[l] }, { "blocked_by", b } } );
        }

        nlohmann::json pj = { { "from", { r2( p.a[0] ), r2( p.a[1] ) } },
                              { "to", { r2( p.b[0] ), r2( p.b[1] ) } },
                              { "width", r2( cls->width ) },
                              { "clearance", r2( cls->clr ) },
                              { "clear_on", clearOn } };

        if( !p.net.empty() )
            pj["net"] = p.net;
        else if( !found.empty() )
            pj["net"] = bareNet( found );

        if( !per.empty() )
        {
            pj["blocked"] = per;

            // a via just before the first thing in the way lets the line change layer there
            const double len = std::hypot( p.b[0] - p.a[0], p.b[1] - p.a[1] );
            const double back = len > 0 ? std::min( 1.0, ( cls->viaD + cls->clr ) / len ) : 0;
            const Pt     before = { p.a[0] + ( firstAt[0] - p.a[0] ) * std::max( 0.0, 1 - back ),
                                    p.a[1] + ( firstAt[1] - p.a[1] ) * std::max( 0.0, 1 - back ) };
            pj["via_sites"] = viaSites( before, *cls, 4 );
        }

        probesJ.push_back( pj );
    }

    nlohmann::json layers = nlohmann::json::array();

    for( int l = 0; l < (int) G.layers.size(); l++ )
    {
        if( G.routable[l] )
            layers.push_back( G.layers[l] );
    }

    nlohmann::json out = { { "open", total },
                           { "in_scope", (int) plan.size() },
                           { "routes_alone", routes },
                           { "blocked_alone", blocked },
                           { "sealed", sealed },
                           { "not_tried", (int) plan.size() - routes - blocked - sealed },
                           { "tile", pl ? r2( pl->T ) : 0.0 },
                           { "overflow_mm", pl ? r2( pl->overflow ) : 0.0 },
                           { "layers", layers },
                           { "grid", r2( g ) },
                           { "order", conJ },
                           { "blocked", blockedJ },
                           { "hot", hot },
                           { "ms", (int) jsRound( plannerNow() - t0 ) } };

    if( !po.ref.empty() )
        out["ref"] = po.ref;

    if( po.box )
        out["box"] = { r2( ( *po.box )[0] ), r2( ( *po.box )[1] ), r2( ( *po.box )[2] ), r2( ( *po.box )[3] ) };

    if( !po.probes.empty() )
        out["probes"] = probesJ;

    if( (int) plan.size() - (int) blockedJ.size() > po.maxRows )
        out["cut"] = (int) plan.size() - (int) blockedJ.size() - po.maxRows;

    (void) tried;
    return out;
}

} // namespace AR
} // namespace ANALYSIS
