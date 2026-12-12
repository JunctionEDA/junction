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

// router/route.ts, lines 2702 to 2792: the result of a run, and the two runs a board with boxed-in fine-pitch rows
// gets (first without escapes, then with them, the better one kept).

#include "ar_router.h"
#include "ar_router_util.h"
#include <array>
#include <map>
#include <set>
#include <tuple>

namespace ANALYSIS
{
namespace AR
{

int newPid()
{
    static int s_pid = 0;
    return ++s_pid;
}

/// A fan-out report with the note of the two runs laid over it (Object.assign({}, fanReport, fanNote)).
static std::optional<FanReport> fanoutOf( const std::optional<FanReport>& aReport, const std::optional<FanReport>& aNote )
{
    if( !aReport )
        return aNote;

    FanReport out = *aReport;

    if( aNote )
    {
        if( !aNote->noteOnly )
        {
            const FanReport keep = out;
            out = *aNote;
            out.noteOnly = false;
            (void) keep;
        }

        out.kept = aNote->kept;
        out.open = aNote->open;
    }

    return out;
}

/// route.ts uncovered: the parts of the track a-b that no track in aKept (of the same net and layer, at least as
/// wide) lies along.
static std::vector<std::array<Pt, 2>> uncovered( const Pt& a, const Pt& b, double w, const std::vector<std::tuple<Pt, Pt, double>>& aKept )
{
    const double dx = b[0] - a[0], dy = b[1] - a[1], L = jsHypot( dx, dy );
    std::vector<std::array<double, 2>> iv{ { 0, L } };

    for( const auto& [p, q, tw] : aKept )
    {
        if( tw < w - 1e-9 )
            continue;

        if( std::abs( dx * ( p[1] - a[1] ) - dy * ( p[0] - a[0] ) ) / L > 1e-6 || std::abs( dx * ( q[1] - a[1] ) - dy * ( q[0] - a[0] ) ) / L > 1e-6 )
            continue;

        const double s0 = ( dx * ( p[0] - a[0] ) + dy * ( p[1] - a[1] ) ) / L, s1 = ( dx * ( q[0] - a[0] ) + dy * ( q[1] - a[1] ) ) / L;
        const double lo = std::min( s0, s1 ), hi = std::max( s0, s1 );
        std::vector<std::array<double, 2>> next;

        for( const auto& [u, v] : iv )
        {
            if( hi <= u || lo >= v )
            {
                next.push_back( { u, v } );
                continue;
            }

            if( lo > u )
                next.push_back( { u, lo } );

            if( hi < v )
                next.push_back( { hi, v } );
        }

        iv = next;
    }

    auto at = [&]( double t ) -> Pt { return t <= 0 ? a : t >= L ? b : Pt{ r6( a[0] + dx * t / L ), r6( a[1] + dy * t / L ) }; };
    std::vector<std::array<Pt, 2>> out;

    for( const auto& [u, v] : iv )
    {
        if( v - u > 1e-6 )
            out.push_back( { at( u ), at( v ) } );
    }

    return out;
}


RouteResult Router::result()
{
    RouteResult R;
    R.ms = ms;
    R.passes = passes;
    R.log = logLines;
    R.sealed = sealedPads;
    R.selfChecked = selfChecked;
    R.stopped = stopped ? "stopped" : deadline ? "deadline" : "";
    R.heldLayers = heldLayers;
    R.copperLayers = G.layers;

    for( size_t i = 0; i < dropped.size() && i < 40; i++ )
        R.selfCheck.push_back( { dropped[i].net, dropped[i].other, dropped[i].gap, dropped[i].need } );

    const std::vector<std::string> span{ G.layers[0], G.layers.back() };

    auto end = [&]( const Pt& p )
    {
        ConnEnd e;
        e.x = r6( p[0] );
        e.y = r6( p[1] );

        if( const std::string* pad = padNames.get( key3( p ) ) )
        {
            if( !pad->empty() )
                e.pad = *pad;
        }

        return e;
    };

    JsSet<std::string> viaSeen;   // two connections of a net may each hold a via at the same spot: one is laid
    // two routes of a net may run along the same stretch (a stitch between two pads along a row, over a third): the
    // stretch is laid once, as KiCad flags a track lying along another of its own net (track_self_crossing)
    std::map<std::string, std::vector<std::tuple<Pt, Pt, double>>> laidSegs;

    // route.ts danglingStubs: last pieces of routes too short to count: a piece shorter than its width that leads from
    // a joint of its route to a free end lying on other copper of its net (a route landed on another one), when the
    // joint already touches all that copper.  KiCad takes such a piece, both of whose ends touch the same track, for a
    // track with an unconnected end (CONNECTIVITY_DATA::TestTrackEndpointDangling).
    std::set<const Obstacle*> dropped;
    {
        struct E
        {
            const Obstacle* o;
            const Conn*     c;
        };

        auto same = []( const Pt& p, const Pt& q ) { return jsHypot( p[0] - q[0], p[1] - q[1] ) < 1e-6; };
        JsMap<std::string, std::vector<E>> by;
        JsSet<std::string>                 vias;

        for( const ConnP& c : conns )
        {
            if( !c->nodes )
                continue;

            for( const ObstacleP& o : c->shapes )
            {
                if( o->shape->t == Shape::SEG )
                    by.at( c->net + "\n" + std::to_string( o->layers[0] ) ).push_back( { o.get(), c.get() } );
            }

            for( int gi : c->viaCells )
                vias.add( c->net + "\n" + key3( mm( gi % G.W, gi / G.W ) ) );
        }

        for( auto& [k, list] : by )
        {
            const std::string net = k.substr( 0, k.find( '\n' ) );

            for( const E& ex : list )
            {
                const Shape& X = *ex.o->shape;

                if( jsHypot( X.a[0] - X.b[0], X.a[1] - X.b[1] ) >= 2 * X.r )
                    continue;

                for( const auto& [F, J] : { std::pair<Pt, Pt>{ X.a, X.b }, std::pair<Pt, Pt>{ X.b, X.a } } )
                {
                    if( padNames.has( key3( F ) ) || vias.has( net + "\n" + key3( F ) ) )
                        continue;

                    bool joint = false;   // F is a joint too
                    const E* adj = nullptr;

                    for( const E& e : list )
                    {
                        if( e.o != ex.o && !dropped.count( e.o ) && ( same( e.o->shape->a, F ) || same( e.o->shape->b, F ) ) )
                        {
                            joint = true;
                            break;
                        }
                    }

                    if( joint )
                        continue;

                    for( const E& e : list )
                    {
                        if( e.o != ex.o && e.c == ex.c && !dropped.count( e.o ) && ( same( e.o->shape->a, J ) || same( e.o->shape->b, J ) ) )
                        {
                            adj = &e;
                            break;
                        }
                    }

                    if( !adj )
                        continue;

                    const double reach = std::min( X.r, adj->o->shape->r );
                    bool         any = false, all = true;

                    for( const E& e : list )
                    {
                        if( e.o == ex.o || &e == adj || dropped.count( e.o ) || !( pointGap( *e.o->shape, F[0], F[1] ) <= X.r ) )
                            continue;

                        any = true;

                        if( !( pointGap( *e.o->shape, J[0], J[1] ) <= reach ) )
                            all = false;
                    }

                    if( any && all )
                    {
                        dropped.insert( ex.o );
                        break;
                    }
                }
            }
        }
    }

    // route.ts crossCuts: two tracks of one net that cross on a layer (routes laid at different times may) are each cut
    // where they cross, so they meet there end to end instead: KiCad's DRC warns of a track crossing another of its own net.
    std::map<const Obstacle*, std::vector<Pt>> cuts;
    {
        JsMap<std::string, std::vector<const Obstacle*>> by;

        for( const ConnP& c : conns )
        {
            if( !c->nodes )
                continue;

            for( const ObstacleP& o : c->shapes )
            {
                const Shape& sh = *o->shape;

                if( sh.t != Shape::SEG || dropped.count( o.get() ) || jsHypot( sh.a[0] - sh.b[0], sh.a[1] - sh.b[1] ) < 1e-6 )
                    continue;

                const std::string k = c->net + "\n" + std::to_string( o->layers[0] );

                by.at( k ).push_back( o.get() );
            }
        }

        auto cr = []( const Pt& o, const Pt& a, const Pt& b ) { return ( a[0] - o[0] ) * ( b[1] - o[1] ) - ( a[1] - o[1] ) * ( b[0] - o[0] ); };
        auto near_ = []( const Pt& u, const Pt& v ) { return jsHypot( u[0] - v[0], u[1] - v[1] ) < 1e-6; };
        const double eps = 1e-9;

        for( const auto& [k, list] : by )
        {
            for( size_t i = 0; i < list.size(); i++ )
            {
                for( size_t j = i + 1; j < list.size(); j++ )
                {
                    const Pt a = list[i]->shape->a, b = list[i]->shape->b, p = list[j]->shape->a, q = list[j]->shape->b;
                    const double d1 = cr( p, q, a ), d2 = cr( p, q, b ), d3 = cr( a, b, p ), d4 = cr( a, b, q );

                    if( !( ( ( d1 > eps && d2 < -eps ) || ( d1 < -eps && d2 > eps ) ) && ( ( d3 > eps && d4 < -eps ) || ( d3 < -eps && d4 > eps ) ) ) )
                        continue;

                    const double t = d1 / ( d1 - d2 );
                    const Pt     x = { r6( a[0] + ( b[0] - a[0] ) * t ), r6( a[1] + ( b[1] - a[1] ) * t ) };

                    if( near_( a, x ) || near_( b, x ) || near_( p, x ) || near_( q, x ) )
                        continue;

                    cuts[list[i]].push_back( x );
                    cuts[list[j]].push_back( x );
                }
            }
        }
    }

    for( const ConnP& c : conns )
    {
        if( c->moot && !c->nodes )
            continue;

        const AnchorP ea = c->ends ? c->ends->first : c->a, eb = c->ends ? c->ends->second : c->b;
        ConnReport  spare;   // a thermal pad's spoke track is laid but is no connection of its own
        ConnReport& rep = c->spoke ? spare : R.connections.emplace_back();
        rep.net = c->net;
        rep.from = end( ea->p );
        rep.to = end( eb->p );
        rep.routed = !!c->nodes;

        if( !c->nodes )
        {
            R.failed.push_back( { c->net, ea->p, eb->p } );

            if( const Explain* ex = reports.get( c->id ) )
            {
                rep.reason = ex->reason;
                rep.detail = ex->detail;
                rep.hasBlockedBy = ex->hasBlockedBy;
                rep.blockedNets = ex->nets;
            }

            if( fanReport )   // the fan-out found no way out of the pin
            {
                for( const Boxed& bx : fanReport->boxed )
                {
                    if( ( rep.from.pad && bx.pad == *rep.from.pad ) || ( rep.to.pad && bx.pad == *rep.to.pad ) )
                    {
                        std::string d = bx.pad + " is boxed in: " + bx.reason;

                        if( !bx.blockedBy.empty() )
                        {
                            d += " (";

                            for( size_t i = 0; i < bx.blockedBy.size(); i++ )
                                d += ( i ? ", " : "" ) + bx.blockedBy[i];

                            d += ")";
                        }

                        if( rep.detail && !rep.detail->empty() )
                            d += "; " + *rep.detail;

                        rep.detail = d;
                        break;
                    }
                }
            }

            continue;
        }

        {
            double     len = 0;
            JsSet<int> ls;

            for( const ObstacleP& o : c->shapes )
            {
                const Shape& sh = *o->shape;

                if( sh.t == Shape::SEG )
                {
                    len += jsHypot( sh.a[0] - sh.b[0], sh.a[1] - sh.b[1] );
                    ls.add( o->layers[0] );
                }
            }

            rep.length = jsFixed( len, 3 );
            rep.vias = (int) c->viaCells.size();
            rep.bends = c->feat ? (int) ( c->feat->b45 + c->feat->b90 ) : 0;
            std::vector<int> order = ls.values();
            // Array.sort() with no comparator orders numbers as strings
            jsSort( order.begin(), order.end(), []( int a, int b ) { return std::to_string( a ) < std::to_string( b ); } );

            for( int l : order )
                rep.layers.push_back( G.layers[l] );

            rep.detourRatio = c->len > 1e-6 ? jsFixed( len / c->len, 2 ) : 1;
        }

        if( c->zoneEnd )
            R.zoneEnds++;

        for( const ObstacleP& o : c->shapes )   // stubs and runs, each at its own width
        {
            const Shape& sh = *o->shape;

            if( sh.t != Shape::SEG || dropped.count( o.get() ) || jsHypot( sh.a[0] - sh.b[0], sh.a[1] - sh.b[1] ) < 1e-6 )
                continue;

            const double w = jsFixed( sh.r * 2, 4 );
            auto&        kept = laidSegs[c->net + "\n" + std::to_string( o->layers[0] )];
            std::vector<Pt> pts{ sh.a };

            if( auto ct = cuts.find( o.get() ); ct != cuts.end() )
            {
                std::vector<Pt> at = ct->second;
                jsSort( at, [&]( const Pt& p, const Pt& q ) { return jsHypot( p[0] - sh.a[0], p[1] - sh.a[1] ) - jsHypot( q[0] - sh.a[0], q[1] - sh.a[1] ); } );
                pts.insert( pts.end(), at.begin(), at.end() );
            }

            pts.push_back( sh.b );

            for( size_t pi = 0; pi + 1 < pts.size(); pi++ )
            for( const auto& [a, b] : uncovered( pts[pi], pts[pi + 1], w, kept ) )
            {
                kept.emplace_back( a, b, w );
                RouteItem it;
                it.x1 = a[0]; it.y1 = a[1]; it.x2 = b[0]; it.y2 = b[1];
                it.width = w;
                it.layer = G.layers[o->layers[0]];
                it.net = c->net;
                it.conn = c->id;
                R.items.push_back( it );
                R.segments++;
                R.length += jsHypot( a[0] - b[0], a[1] - b[1] );
            }
        }

        for( int gi : c->viaCells )
        {
            const std::string vk = c->net + "\n" + std::to_string( gi );

            if( viaSeen.has( vk ) )
                continue;

            viaSeen.add( vk );
            const Pt  p = mm( gi % G.W, gi / G.W );
            RouteItem it;
            it.via = true;
            it.x1 = p[0]; it.y1 = p[1];
            it.size = c->cls->viaD; it.drill = c->cls->viaDrill;
            it.span = span;
            it.net = c->net;
            it.conn = c->id;
            R.items.push_back( it );
            R.vias++;
        }
    }

    // an escape is laid with the first route that starts from it; one nothing was routed from stays off the board
    int used = 0;

    for( const Laid& L : laid )
    {
        ConnP c;

        for( const ConnP& d : conns )
        {
            if( !d->nodes )
                continue;

            auto in = [&]( const AnchorP& a ) { return a && std::find( L.anchors.begin(), L.anchors.end(), a ) != L.anchors.end(); };

            if( in( d->a ) || in( d->b ) || ( d->ends && ( in( d->ends->first ) || in( d->ends->second ) ) ) )
            {
                c = d;
                break;
            }
        }

        if( !c )
            continue;

        used++;

        for( const ObstacleP& o : L.obs )
        {
            const Shape& sh = *o->shape;
            RouteItem    it;
            it.net = L.e->net;
            it.conn = c->id;

            if( sh.t == Shape::SEG )
            {
                it.x1 = sh.a[0]; it.y1 = sh.a[1]; it.x2 = sh.b[0]; it.y2 = sh.b[1];
                it.width = jsFixed( sh.r * 2, 4 );
                it.layer = G.layers[o->layers[0]];
                R.segments++;
                R.length += jsHypot( sh.a[0] - sh.b[0], sh.a[1] - sh.b[1] );
            }
            else
            {
                it.via = true;
                it.x1 = sh.x; it.y1 = sh.y;
                it.size = jsFixed( sh.r * 2, 4 );
                it.drill = o->drill ? *o->drill : c->cls->viaDrill;
                it.span = span;
                R.vias++;
            }

            R.items.push_back( it );
        }
    }

    if( fanReport )
        fanReport->used = used;

    for( const FenceVia& v : fenceVias )
    {
        RouteItem it;
        it.via = true;
        it.x1 = v.p[0]; it.y1 = v.p[1];
        it.size = v.cls->viaD; it.drill = v.cls->viaDrill;
        it.span = span;
        it.net = v.net;
        it.conn = -1;
        R.items.push_back( it );
        R.vias++;
    }

    for( const FenceVia& v : pourViaList )
    {
        RouteItem it;
        it.via = true;
        it.x1 = v.p[0]; it.y1 = v.p[1];
        it.size = v.cls->viaD; it.drill = v.cls->viaDrill;
        it.span = span;
        it.net = v.net;
        it.conn = -1;
        R.items.push_back( it );
        R.vias++;
    }

    for( auto& [net, c] : pourViaCount )
    {
        PourNetReport rep;
        rep.net = net;
        rep.viasPlaced = c[0];
        rep.viasWanted = c[1];
        rep.stitchVias = c[2];
        R.pourNets.push_back( rep );
    }

    int total = 0;

    for( const ConnP& c : conns )
    {
        if( !c->spoke && ( c->nodes || !c->moot ) )
            total++;
    }

    R.total = total;
    R.routed = total - (int) R.failed.size();
    R.zoneCovered = zoneCovered;
    R.gridPitch = G.g;
    R.gridW = G.W;
    R.gridH = G.H;

    for( size_t i = 0; i < G.layers.size(); i++ )
    {
        if( G.routable[i] )
            R.gridLayers.push_back( G.layers[i] );
    }

    R.nets = (int) nets.size();
    R.pairs.emplace();

    for( auto& [k, v] : pairReports )
        R.pairs->push_back( v );

    R.impedance = zReports;
    R.matched = matchReports;
    R.domains = domainReport();
    R.fences = fenceReports;
    R.groups = groupReport();
    R.fanout = fanoutOf( fanReport, fanNote );
    R.plan = planReport();

    if( ladderRep )
        R.ladder = ladderRep;
    else if( opts.ripup == "ladder" )
        R.ladder = LadderReport();

    return R;
}

/// Drop repeated points and the middle point of straight runs.
std::vector<Node> simplify( const std::vector<Node>& nodes )
{
    std::vector<Node> out;

    for( const Node& n : nodes )
    {
        if( !out.empty() )
        {
            const Node& a = out.back();

            if( a.ix == n.ix && a.iy == n.iy && a.l == n.l )
                continue;

            if( out.size() >= 2 )
            {
                const Node& b = out[out.size() - 2];

                if( a.l == n.l && b.l == a.l && dirOf( a.ix - b.ix, a.iy - b.iy ) == dirOf( n.ix - a.ix, n.iy - a.iy )
                    && ( a.ix != b.ix || a.iy != b.iy ) )
                {
                    out.back() = n;
                    continue;
                }
            }
        }

        out.push_back( n );
    }

    return out;
}

/// Route a board, with escapes the way Copper's engine gates a stage (engine.py: keep-best): first without any, then,
/// when that leaves pins of fine-pitch rows open and escapes are asked for, again with Copper's fan-out (fanout.py) of
/// only those rows.  The second run is kept only when it is strictly better: fewer open connections, then fewer vias,
/// then less track (Copper's second opinion and via-frugal ladder compare the same way); otherwise the first stands,
/// so a board that routes cleanly without escapes comes out exactly as it would with them off.
static RouteResult routeEscapes( const MDoc& aDoc, const RouteOptions& aOpts, const std::function<void( const Progress& )>& aProgress,
                                 const std::function<void( Router* )>& aOnRouter )
{
    struct RUN
    {
        std::unique_ptr<Router> router;
        RouteResult             result;
    };

    auto run = [&]( const RouteOptions& o )
    {
        RUN r;
        r.router = std::make_unique<Router>( aDoc, o );

        if( aOnRouter )
            aOnRouter( r.router.get() );

        r.result = r.router->run( aProgress );
        return r;
    };

    if( aOpts.planner.on )
    {
        Router r( aDoc, aOpts );

        if( aOnRouter )
            aOnRouter( &r );

        const nlohmann::json planner = r.plannerReport();
        RouteResult          result = r.result();
        result.planner = planner;

        if( aOnRouter )
            aOnRouter( nullptr );

        return result;
    }

    if( aOpts.view.on )
    {
        Router r( aDoc, aOpts );

        if( aOnRouter )
            aOnRouter( &r );

        const nlohmann::json view = r.viewReport();
        RouteResult          result = r.result();
        result.view = view;

        if( aOnRouter )
            aOnRouter( nullptr );

        return result;
    }

    // escapes: boolean | number | { depth, spread, small }; the default is on
    if( ( aOpts.escapesSet && aOpts.escapesOff ) || aOpts.hasEscapeRows )
    {
        RUN r = run( aOpts );

        if( aOnRouter )
            aOnRouter( nullptr );

        return r.result;
    }

    RouteOptions o1 = aOpts;
    o1.escapesSet = true;
    o1.escapesOff = true;
    RUN first = run( o1 );
    const std::vector<std::string> rows = first.router->boxedRows();

    if( rows.empty() || first.router->stopped )
    {
        if( aOnRouter )
            aOnRouter( nullptr );

        return first.result;
    }

    RouteOptions o2 = aOpts;
    o2.hasEscapeRows = true;
    o2.escapeRows = rows;
    RUN second = run( o2 );

    auto key = []( const RouteResult& r ) { return std::array<double, 3>{ (double) r.failed.size(), (double) r.vias, jsRound( r.length * 1000 ) }; };

    const auto a = key( first.result ), b = key( second.result );
    const bool better = b[0] != a[0] ? b[0] < a[0] : b[1] != a[1] ? b[1] < a[1] : b[2] < a[2];
    RUN&       kept = better ? second : first;
    FanReport  note;

    // the first run laid no escape: it reports the second's, as tried and not kept
    if( better || !second.result.fanout )
    {
        note.noteOnly = true;
    }
    else
    {
        note = *second.result.fanout;
        note.noteOnly = false;
        note.used = 0;
    }

    note.kept = better;
    note.open = std::array<int, 2>{ (int) a[0], (int) b[0] };
    kept.router->fanNote = note;
    kept.result.fanout = fanoutOf( kept.router->fanReport, kept.router->fanNote );

    if( aOnRouter )
        aOnRouter( nullptr );

    return kept.result;
}

/// Route a board; zero open connections come first.
///  - A layer the stackup types "power" is left to its planes, but a board whose connections stay open that way is
///    routed once more with those layers open to tracks, and that run is kept when it leaves fewer open (a one-sided
///    board drawn with a "power" front, a plane layer that is mostly free).
///  - Connections still open are mostly shut in by routes laid before them: the board is routed again with the nets
///    that stayed open first in the order, up to twice, each kept only when it leaves fewer open.  (A differential
///    pair with no room for a coupled run stays open: it is never laid as two lone tracks unless splitPairs asks.)
/// A board that routes fully the first time comes out exactly as before, and a run that was stopped or ran out of its
/// time allowance is not followed by another.
RouteResult Route( const MDoc& aDoc, const RouteOptions& aOpts, const std::function<void( const Progress& )>& aProgress,
                   const std::function<void( Router* )>& aOnRouter )
{
    if( aOpts.pours.on && !aOpts.view.on )
        return RouteWithPours( aDoc, aOpts, aProgress, aOnRouter );

    RouteResult  best = routeEscapes( aDoc, aOpts, aProgress, aOnRouter );
    RouteOptions used = aOpts;

    if( aOpts.view.on || !aOpts.retryOpen || best.failed.empty() || !best.stopped.empty() )   // stopped, or out of time: no more is spent
        return best;

    auto adopt = [&]( RouteResult& aNext, const std::string& aLine )
    {
        std::vector<std::string> log = best.log;
        log.push_back( aLine );
        log.insert( log.end(), aNext.log.begin(), aNext.log.end() );
        aNext.log = std::move( log );
        aNext.ms += best.ms;
        aNext.layersOpened = best.layersOpened;
        aNext.failedFirst = best.failedFirst;
        best = std::move( aNext );
    };

    if( aOpts.layers.empty() && !best.heldLayers.empty() )
    {
        const std::vector<std::string> held = best.heldLayers;
        RouteOptions o = aOpts;
        o.layers = best.copperLayers;
        RouteResult second = routeEscapes( aDoc, o, aProgress, aOnRouter );
        const bool  better = second.failed.size() < best.failed.size() && second.stopped != "stopped";
        const int   was = (int) best.failed.size(), now = (int) second.failed.size();
        std::string names;

        for( const std::string& l : held )
            names += ( names.empty() ? "" : ", " ) + l;

        const std::string line = std::to_string( was ) + " open with " + names + " left to the planes; routed again with tracks allowed there: "
                                 + std::to_string( now ) + " open, " + ( better ? "kept" : "not kept" );

        if( better )
        {
            adopt( second, line );
            used = o;
        }
        else
        {
            best.log.push_back( line );
            best.ms += second.ms;
        }

        best.layersOpened.tried = true;
        best.layersOpened.layers = held;
        best.layersOpened.kept = better;
        best.layersOpened.open[0] = was;
        best.layersOpened.open[1] = now;

        if( second.stopped == "stopped" || !best.stopped.empty() )
            return best;
    }

    // an order the caller gave is kept: the nets that stayed open are put first only when none was asked for
    for( int round = 0; round < 2 && !best.failed.empty() && aOpts.order.empty(); round++ )
    {
        RouteOptions             o = used;
        std::vector<std::string> first;

        for( const Failed& f : best.failed )
        {
            if( std::find( first.begin(), first.end(), f.net ) == first.end() )
                first.push_back( f.net );
        }

        for( const std::string& n : used.order )
        {
            if( std::find( first.begin(), first.end(), n ) == first.end() )
                first.push_back( n );
        }

        o.order = first;
        RouteResult next = routeEscapes( aDoc, o, aProgress, aOnRouter );
        const bool  better = next.failed.size() < best.failed.size() && next.stopped != "stopped";
        const bool  halt = next.stopped == "stopped";
        const int   was = (int) best.failed.size(), now = (int) next.failed.size();
        const std::string line = std::to_string( was ) + " open; routed again with their nets first: " + std::to_string( now ) + " open, "
                                 + ( better ? "kept" : "not kept" );

        if( better )
        {
            adopt( next, line );
            used = o;
        }
        else
        {
            best.log.push_back( line );
            best.ms += next.ms;
        }

        best.failedFirst.rounds = round + 1;
        best.failedFirst.kept = better || best.failedFirst.kept;

        if( round == 0 )
            best.failedFirst.open[0] = was;

        best.failedFirst.open[1] = (int) best.failed.size();

        if( halt || !better || !best.stopped.empty() )
            break;
    }

    return best;
}

} // namespace AR
} // namespace ANALYSIS
