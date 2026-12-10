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

// router/route.ts, lines 1894 to 2012: the run.

#include <unordered_set>
#include <chrono>
#include <deque>

#include "ar_router.h"
#include "ar_router_util.h"

namespace ANALYSIS
{
namespace AR
{

namespace
{

// Search steps an ordinary machine does in a millisecond: the budget is counted in work, not on the clock.
const double STEPS_PER_MS = 12000;
// A one-layer route that is longer than this many times the straight line plus the slack gives way to a layer change.
const double FLAT_DETOUR = 1.6, FLAT_SLACK_MM = 5;
// A route the global plan had to fight for may be taken up this many times more.
const int    PLAN_RIPS = 1;
const double GROUP_REACH = 5;

struct Snap
{
    RuleClassP                       cls;
    bool                             pair = false;
    NodesP                           nodes;
    std::vector<ObstacleP>           shapes;
    std::vector<int>                 viaCells;
    int                              landed = -1;
    std::optional<Features>          feat;
    std::vector<Stub>                stubs;
    bool                             zoneEnd = false;
};

double nowMs()
{
    return std::chrono::duration<double, std::milli>( std::chrono::steady_clock::now().time_since_epoch() ).count();
}

} // namespace

void Router::say( const std::string& aLine )
{
    if( logLines.size() < 4000 )
        logLines.push_back( aLine );

    if( onLog )
        onLog( aLine );
}

// The connections no track can make on the board as it stands, found before anything is routed: a pad outside the
// outline, under a keep-out, or closed in by pads and fixed copper at the narrowest width its net may use.  The passes
// then spend nothing on them, and the report names them at the start instead of after minutes of routing.  The cheap
// look (access) only picks the candidates; the search itself, on the empty board, has the last word.  A pad of a group
// that is already joined by copper is only called sealed when no connection of its group finds a way.
void Router::precheck()
{
    std::unordered_map<int, AnchorP> shut;   // by connection: the end that has no way out

    for( const ConnP& c : conns )
    {
        if( c->moot || c->nodes || c->pair || c->pairOnly || c->planeOnly || c->stitch )
            continue;

        const NetInfoP net = netOf( c->net );

        if( net->zoneCells )   // a pour may still reach it
            continue;

        lift( *net, 1, c->cls );
        cur = c;
        curSoft = true;
        const bool end0 = !!access( *c->a, c->cls->fixed ), end1 = !!access( *c->b, c->cls->fixed );
        lift( *net, -1, c->cls );

        if( end0 && end1 )
            continue;

        if( !find( c, true ) )
            shut[c->id] = !end0 ? c->a : c->b;
    }

    cur.reset();
    curSoft = false;

    for( const ConnP& c : conns )
    {
        auto it = shut.find( c->id );

        if( it == shut.end() )
            continue;

        const AnchorP  e = it->second;
        const NetInfoP net = netOf( c->net );
        bool           every = true;

        for( const ConnP& d : net->conns )
        {
            if( ( d->a->cluster == e->cluster || d->b->cluster == e->cluster ) && !shut.count( d->id ) )
                every = false;
        }

        if( !every )
            continue;

        c->sealed = true;
        SealedReport rep;
        rep.net = c->net;
        rep.pad = padName( e->p );
        rep.p = e->p;
        rep.detail = "no " + num( c->cls->width ) + " mm track can leave " + rep.pad
                     + " on the board as it stands: pads, keep-outs, the edge or fixed copper close it in";
        sealedPads.push_back( rep );
        say( "precheck: " + c->net + ": " + rep.detail );
    }

    if( sealedPads.empty() )
        say( "precheck: every connection has a way out of both its pads" );
}

RouteResult Router::run( const std::function<void( const Progress& )>& aProgress )
{
    const double t0 = nowMs();
    {
        std::string ls;

        for( size_t i = 0; i < G.layers.size(); i++ )
        {
            if( G.routable[i] )
                ls += ( ls.empty() ? "" : " " ) + G.layers[i];
        }

        int open = 0;

        for( const ConnP& c : conns )
        {
            if( !c->nodes && !c->moot )
                open++;
        }

        say( "grid " + num( G.g ) + " mm, " + std::to_string( G.W ) + " x " + std::to_string( G.H ) + " cells on " + ls + "; "
             + std::to_string( nets.size() ) + " nets, " + std::to_string( open ) + " connections to make"
             + ( laid.empty() ? std::string() : ", " + std::to_string( laid.size() ) + " fine-pitch escapes reserved" ) );
    }

    if( opts.precheck )
        precheck();

    const int    passes = std::max( 1, opts.passes && *opts.passes ? *opts.passes : 3 );
    const bool   ripUp = opts.ripUp;
    std::unordered_map<std::string, const Guide*> gOf;

    for( const NetInfoP& n : nets )
        gOf[n->key] = &n->guide;

    auto cmp = []( double x, double y ) { return x == y ? 0 : x < y ? -1 : 1; };

    // Short hops first (decoupling, crystals).  Then a fine-pitch chip is fanned out, the longest connection first:
    // its pins leave side by side, and the one that travels furthest must turn away first for the others to nest
    // inside it.  Everything else follows, shortest first.
    // The order a person routes in: differential pairs first (layPairs, before this queue, so they take the clean
    // direct path), then the short connections inside each block and the escapes from fine-pitch chips, then power,
    // then the remaining signals.
    // The critical nets go in before all of that, the way a person starts a board: after the coupled pairs come the
    // other USB data stubs, the RF feed and the crystal (short, on one layer, no via), then power.  Only then does the
    // bulk of the signals fill in round them.  Laid the other way round, the USB line and the antenna feed get what
    // is left: a detour and two vias.
    auto critical = [&]( const Conn& c ) { return isCritical( c.net, kindOf( c.net ) ); };

    // Then every cluster is wired inside itself (a chip to its own capacitors, crystal, pull-ups, inductor: short, on
    // the parts' layer), cluster by cluster, before any track runs from one cluster to another: the way a person plans
    // a group's routing first and only then joins the groups up.
    std::unordered_map<int, std::string> inGroup;

    for( const ConnP& c : conns )
    {
        const std::string g = !opts.groupsFirst ? std::string() : groupFor( *c );

        if( !g.empty() && c->len <= GROUP_REACH * 2 )
            inGroup[c->id] = g;
    }

    std::unordered_set<int> first;

    for( const ConnP& c : conns )
    {
        if( critical( *c ) || gOf[c->net]->rank < INF )
            first.insert( c->id );
    }

    auto narrowOf = []( const AnchorP& a ) { return a->narrow && *a->narrow ? *a->narrow : INF; };

    auto rest = [&]( const Conn& c )
    {
        return isSupply( c.net ) && !netOf( c.net )->zoneCells ? -1 : c.len < 3 ? 0 : std::min( narrowOf( c.a ), narrowOf( c.b ) ) <= 0.35 ? 1 : isSupply( c.net ) ? 2 : 3;
    };

    // the tier of each connection, worked out once (the web works it out in every comparison, to the same value)
    std::unordered_map<int, int> tierOf;

    for( const ConnP& c : conns )
    {
        const bool grp = inGroup.count( c->id ) != 0;
        tierOf[c->id] = opts.criticalFirst ? ( critical( *c ) ? -3 : grp ? -2 : rest( *c ) ) : grp ? -3 : critical( *c ) ? -2 : rest( *c );
    }

    auto tier = [&]( const Conn& c ) { return tierOf[c.id]; };

    // A global plan (globalplan.ts) orders each tier further: the connections its negotiation had to fight for go
    // before the ones it never had to move, the most fought over first (Copper: the most constrained corridor first).
    const bool planned = opts.plan.on;

    if( planned )
        planGlobal();

    const bool byPlan = planned && planOpts().order;

    auto fought = [&]( const Conn& c )
    {
        const Corridor* cor = byPlan && gplan ? gplan->corridors.get( c.id ) : nullptr;
        return cor ? cor->contest : 0;
    };

    auto compare = [&]( const ConnP& a, const ConnP& b ) -> double
    {
        const Guide& ga = *gOf[a->net];
        const Guide& gb = *gOf[b->net];
        double       v = cmp( ga.rank, gb.rank );

        if( v )
            return v;

        v = gb.priority - ga.priority;

        if( v )
            return v;

        v = tier( *a ) - tier( *b );

        if( v )
            return v;

        if( inGroup.count( a->id ) && tier( *a ) == tier( *b ) && inGroup.count( b->id ) )
        {
            const int sc = inGroup[a->id].compare( inGroup[b->id] );
            v = sc < 0 ? -1 : sc > 0 ? 1 : 0;

            if( v )
                return v;
        }

        v = fought( *b ) - fought( *a );

        if( v )
            return v;

        v = tier( *a ) == 1 ? b->len - a->len : a->len - b->len;

        if( v )
            return v;

        const int sc = a->net.compare( b->net );
        return sc < 0 ? -1 : sc > 0 ? 1 : a->id - b->id;
    };

    std::vector<ConnP> order = conns;
    jsSort( order.begin(), order.end(), [&]( const ConnP& a, const ConnP& b ) { return compare( a, b ) < 0; } );

    bool                    haveBest = false;
    double                  bestScore = 0;
    std::vector<Snap>       bestSnap;
    std::unordered_set<int> failedLast;
    int                     pass = 0;
    const int               RC = opts.connRips && *opts.connRips ? *opts.connRips : 4, RB = opts.blockerRips && *opts.blockerRips ? *opts.blockerRips : 3;
    // The budget is work done (search steps), not the clock: the same board then routes the same way on a fast machine,
    // a slow one and a busy server.  STEPS_PER_MS is what an ordinary machine does; the clock only stops a run that
    // takes four times its allowance.
    const double w0 = work.steps;
    const double budget = opts.timeMs && *opts.timeMs ? *opts.timeMs * STEPS_PER_MS : 0;

    const std::function<bool()> timeUp = [&]()
    {
        if( !stopped && onPoll && onPoll() )   // the host stops the run: it keeps its best
            stopped = true;

        if( stopped )
            return true;

        if( budget && ( work.steps - w0 > budget || nowMs() - t0 > 4 * *opts.timeMs ) )
        {
            if( !deadline )
                say( "the time allowance is used up: the best state so far is kept" );

            deadline = true;
            return true;
        }

        return false;
    };

    std::unordered_set<int> later;   // connections found to need a layer change: in the next pass they go first and may take it at once

    if( planned && gplan )
    {
        for( auto& [id, cor] : gplan->corridors )
        {
            if( cor.vias > 0 && ( cor.given || planOpts().vias ) )
                later.insert( id );   // a written path through a via is laid with it at once
        }
    }

    auto countRouted = [&]()
    {
        int n = 0;

        for( const ConnP& x : conns )
        {
            if( x->nodes )
                n++;
        }

        return n;
    };

    for( ; pass < passes; pass++ )
    {
        const size_t laterAtStart = later.size();

        for( size_t i = 0; i < conns.size(); i++ )
        {
            if( conns[i]->nodes )
                rip( conns[i] );
        }

        for( const ConnP& c : conns )
            c->rips = 0;

        layPairs();
        // later passes take what failed last time first, but never ahead of the critical nets: those go first in every pass
        std::deque<ConnP> queue;

        if( pass == 0 )
        {
            queue.assign( order.begin(), order.end() );
        }
        else
        {
            for( const ConnP& c : order )
            {
                if( first.count( c->id ) )
                    queue.push_back( c );
            }

            for( const ConnP& c : order )
            {
                if( !first.count( c->id ) && failedLast.count( c->id ) )
                    queue.push_back( c );
            }

            for( const ConnP& c : order )
            {
                if( !first.count( c->id ) && !failedLast.count( c->id ) )
                    queue.push_back( c );
            }
        }

        std::unordered_set<int> failed;
        int                     done = 0;

        while( !queue.empty() )
        {
            if( timeUp() )
            {
                for( const ConnP& c : queue )
                {
                    failed.insert( c->id );

                    if( !c->nodes )
                        c->why = "budget";
                }

                break;
            }

            const ConnP c = queue.front();
            queue.pop_front();

            if( c->nodes )
                continue;

            if( c->sealed )   // precheck(): nothing can leave its pad; the repair steps have their own go at it
            {
                failed.insert( c->id );
                done++;
                continue;
            }

            c->why.reset();
            // One layer first: a signal is laid without a via while that can be done, taking routes in its way out and
            // laying them again (they get the same chance).  Only what cannot be made on one layer comes back at the
            // end of the queue and may change layer.  Laid the other way round, an early track takes the direct line
            // and every later one that has to cross it pays two vias.
            const NetInfoP net = netOf( c->net );
            // a plan that names the net's layers stands
            const bool flat = opts.planarFirst && !later.count( c->id ) && !isSupply( c->net ) && !net->zoneCells && net->guide.allowVias && !net->guide.hasAllowed;

            if( flat )
                viaCap = 0;

            // the two lines of a differential pair run together or not at all: never one on its own path
            if( c->pairOnly && !opts.splitPairs )
            {
                c->why = "pair: " + *c->pairOnly;
                failed.insert( c->id );
                done++;
                viaCap = INF;
                continue;
            }

            std::optional<Found> found = find( c, false );

            if( !found && ripUp && c->rips < RC )
            {
                std::optional<Found> soft = find( c, true );

                if( !soft )
                    stat.noSoft++;

                if( soft )
                {
                    const std::vector<ConnP> bl = blockers( *c, soft->res );

                    // a route the global plan had to fight for may be taken up once more than the others (PLAN_RIPS)
                    auto mayRip = [&]( const ConnP& b ) { return b->rips < RB + ( contested( *b ) ? PLAN_RIPS : 0 ) && !first.count( b->id ); };

                    const bool every = std::all_of( bl.begin(), bl.end(), mayRip );

                    if( bl.empty() )
                        stat.noBlockers++;
                    else if( bl.size() > 14 )
                        stat.tooMany++;
                    else if( every )
                        stat.ripped++;
                    else
                        stat.ripLimit++;

                    // a critical net keeps the path it was given: nothing laid later takes it up
                    if( !bl.empty() && bl.size() <= 14 && every )
                    {
                        std::vector<ConnP> ripped;

                        for( const ConnP& b : bl )
                        {
                            b->rips++;
                            rip( b, &ripped );
                        }

                        c->rips++;

                        if( fits( *c, soft->res ) )
                            found = soft;
                        else
                            found = find( c, false );

                        for( const ConnP& r : ripped )
                        {
                            failed.erase( r->id );
                            queue.push_front( r );
                        }
                    }
                }
            }

            // one layer at any price is not what a person does: a flat route that wanders far round the board (a loop
            // round the edge boxes in everything inside it and cuts the pour) gives way to one that changes layer
            if( found && flat && found->res.feat.length > FLAT_DETOUR * c->len + FLAT_SLACK_MM )
                found.reset();

            // a critical net does not wait for the end of the queue: what it cannot have on one layer it takes now,
            // with a layer change, while the board is still empty round it
            if( !found && flat && first.count( c->id ) )
            {
                viaCap = INF;
                found = find( c, false );
            }

            if( !found && flat )
            {
                later.insert( c->id );
                queue.push_back( c );
                viaCap = INF;
                continue;
            }

            if( found )
            {
                commit( c, *found );
                failed.erase( c->id );
            }
            else
            {
                failed.insert( c->id );
            }

            viaCap = INF;
            done++;

            if( aProgress )
                aProgress( { std::min( done, (int) conns.size() ), (int) conns.size(), countRouted(), pass, c->net } );
        }

        double cost = 0;
        int    nRouted = 0;

        for( const ConnP& c : conns )
        {
            if( c->nodes )
            {
                nRouted++;
                cost = cost + costOf( *c->feat, W );
            }
        }

        const double score = nRouted * 1e6 - cost;

        const bool isBest = !haveBest || score > bestScore;
        say( "pass " + std::to_string( pass + 1 ) + ": " + std::to_string( nRouted ) + " of " + std::to_string( conns.size() ) + " routed, cost "
             + num( jsRound( cost ) ) + ( isBest ? " (best so far)" : " (the earlier best is kept)" ) );

        if( !haveBest || score > bestScore )
        {
            haveBest = true;
            bestScore = score;
            bestSnap.clear();

            for( const ConnP& c : conns )
                bestSnap.push_back( { c->cls, c->pair, c->nodes, c->shapes, c->viaCells, c->landed, c->feat, c->stubs, c->zoneEnd } );
        }

        if( onPass )
            onPass( pass, isBest );

        // the next pass takes what failed first, then the rest in the same order: with the same failures and the same
        // connections allowed a layer change as this one had, it would lay this pass again
        const bool repeat = opts.earlyStop && pass > 0 && failed == failedLast && later.size() == laterAtStart;
        failedLast = failed;

        if( failed.empty() || timeUp() || repeat )
        {
            if( repeat && pass + 1 < passes )
                say( "pass " + std::to_string( pass + 2 ) + " would repeat this one: stopping the passes early" );

            pass++;
            break;
        }
    }

    if( haveBest )   // the maps follow the routes that are kept, so the board can still be questioned afterwards
    {
        for( const ConnP& c : conns )
        {
            if( c->nodes )
                place( *c, -1 );
        }

        for( size_t i = 0; i < conns.size(); i++ )
        {
            Conn&       c = *conns[i];
            const Snap& sn = bestSnap[i];
            c.cls = sn.cls; c.pair = sn.pair; c.nodes = sn.nodes; c.shapes = sn.shapes; c.viaCells = sn.viaCells; c.landed = sn.landed;
            c.feat = sn.feat; c.stubs = sn.stubs; c.zoneEnd = sn.zoneEnd;
        }

        for( const ConnP& c : conns )
        {
            if( c->nodes )
                place( *c, 1 );
        }
    }

    auto anyOpen = [&]( bool stitchOnly )
    {
        for( const ConnP& c : conns )
        {
            if( !c->nodes && !c->moot && ( stitchOnly ? c->stitch : !( c->why && *c->why == "budget" ) ) )
                return true;
        }

        return false;
    };

    auto openNow = [&]()
    {
        int n = 0;

        for( const ConnP& c : conns )
        {
            if( !c->nodes && !c->moot )
                n++;
        }

        return n;
    };

    if( opts.zones && !stopped )
        stitch( timeUp );

    if( ripUp && !stopped )
    {
        const int before = openNow();

        if( before )
            say( "repair: " + std::to_string( before ) + " connections still open" );

        repair( timeUp );

        if( before )
            say( "repair: " + std::to_string( before - openNow() ) + " more made, " + std::to_string( openNow() ) + " left" );

        if( opts.zones )
            stitch( timeUp );
    }

    if( opts.fewerVias && !stopped )
        fewerVias( timeUp );

    if( opts.planeShortcuts && !stopped )
    {
        const int before = stat.planeShortcuts;
        planeShortcuts( timeUp );

        // track taken up into a plane leaves room: what is still open gets another go at it
        if( ripUp && stat.planeShortcuts > before && anyOpen( false ) )
            repair( timeUp );
    }

    widen();

    if( opts.zones && !stopped )
        stitch( timeUp );   // what the last two steps moved may have cut a pour again

    if( ripUp && opts.zones && !stopped && anyOpen( true ) )   // a cut-off pad still not joined: let it push others aside
    {
        repair( timeUp );
        stitch( timeUp );
    }

    if( opts.matchLengths && !stopped )
        tune();

    // a serpentine laid by tune() can close a loop round a ground pad and cut it off the pour: join it up again
    if( opts.zones && !stopped && opts.matchLengths )
        stitch( timeUp );

    unsquare();
    {
        const size_t before = dropped.size();
        validate();
        say( "self-check: " + std::to_string( selfChecked ) + " routes checked exactly against the rules, "
             + ( dropped.size() == before ? std::string( "all clean" ) : std::to_string( dropped.size() - before ) + " taken off again" ) );
    }

    if( opts.joinOwn )
        joinOwn();

    if( !opts.fenceOff && !stopped )
        fence();

    if( !opts.pourVias.empty() && !stopped )
    {
        pourStitch();
        int n = 0;

        for( auto& [net, c] : pourViaCount )
            n += c[0] + c[2];

        say( "pours: " + std::to_string( n ) + " stitching and array vias added" );
    }

    if( opts.explain )
        explain();

    ms = nowMs() - t0;
    this->passes = pass;
    workSteps = work.steps - w0;
    say( std::string( stopped ? "stopped" : deadline ? "finished at the time allowance" : "finished" ) + ": " + std::to_string( countRouted() )
         + " routed, " + std::to_string( openNow() ) + " open, " + num( jsRound( ms ) ) + " ms" );
    return result();
}

} // namespace AR
} // namespace ANALYSIS
