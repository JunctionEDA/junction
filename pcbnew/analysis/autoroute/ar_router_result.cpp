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

RouteResult Router::result()
{
    RouteResult R;
    R.ms = ms;
    R.passes = passes;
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

    for( const ConnP& c : conns )
    {
        if( c->moot && !c->nodes )
            continue;

        const AnchorP ea = c->ends ? c->ends->first : c->a, eb = c->ends ? c->ends->second : c->b;
        R.connections.emplace_back();
        ConnReport& rep = R.connections.back();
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

            if( sh.t != Shape::SEG || jsHypot( sh.a[0] - sh.b[0], sh.a[1] - sh.b[1] ) < 1e-6 )
                continue;

            RouteItem it;
            it.x1 = sh.a[0]; it.y1 = sh.a[1]; it.x2 = sh.b[0]; it.y2 = sh.b[1];
            it.width = jsFixed( sh.r * 2, 4 );
            it.layer = G.layers[o->layers[0]];
            it.net = c->net;
            it.conn = c->id;
            R.items.push_back( it );
            R.segments++;
            R.length += jsHypot( sh.a[0] - sh.b[0], sh.a[1] - sh.b[1] );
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

    int total = 0;

    for( const ConnP& c : conns )
    {
        if( c->nodes || !c->moot )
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
RouteResult Route( const MDoc& aDoc, const RouteOptions& aOpts, const std::function<void( const Progress& )>& aProgress,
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

} // namespace AR
} // namespace ANALYSIS
