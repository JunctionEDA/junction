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

// router/route.ts, lines 2014 to 2138: what the passes left open, and the repair ladder's glue.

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

// Rip-up by minimum cut: tries per connection, how deep the taken-up routes may take up others, and what a route
// costs more each time taking it up did not pay.
const int    CUT_TRIES = 3, CUT_DEPTH = 2;
const double CUT_HISTORY_MM = 0.3;

using Keep = std::unordered_set<const Conn*>;

} // namespace

RepairSnaps Router::snapOf() const
{
    RepairSnaps out;
    out.reserve( conns.size() );

    for( const ConnP& c : conns )
        out.push_back( { c->cls, c->nodes, c->shapes, c->viaCells, c->landed, c->feat, c->stubs, c->zoneEnd } );

    return out;
}

void Router::back( const RepairSnaps& snap )
{
    for( const ConnP& c : conns )
    {
        if( c->nodes != snap[c->id].nodes && c->nodes )
            place( *c, -1 );
    }

    for( size_t i = 0; i < conns.size(); i++ )
    {
        Conn& c = *conns[i];

        if( c.nodes != snap[i].nodes )
        {
            const RepairSnap& sn = snap[i];
            c.cls = sn.cls; c.nodes = sn.nodes; c.shapes = sn.shapes; c.viaCells = sn.viaCells; c.landed = sn.landed; c.feat = sn.feat;
            c.stubs = sn.stubs; c.zoneEnd = sn.zoneEnd;

            if( c.nodes )
                place( c, 1 );
        }
    }
}

bool Router::lay( const ConnP& c )
{
    if( c->pairOnly && !opts.splitPairs )
        return false;

    const std::optional<Found> f = find( c, false );

    if( f )
        commit( c, *f );

    return !!f;
}

int Router::routedCount() const
{
    int n = 0;

    for( const ConnP& x : conns )
    {
        if( x->nodes )
            n++;
    }

    return n;
}

/// What the passes left open, one connection at a time: take out the routes in its way, lay it, lay those again
/// around it.  Kept only when nothing else is lost, so every step is a gain.
void Router::repair( const std::function<bool()>& timeUp )
{
    auto snapRouted = []( const RepairSnaps& sn )
    {
        int n = 0;

        for( const RepairSnap& x : sn )
        {
            if( x.nodes )
                n++;
        }

        return n;
    };

    // lay c whatever it takes: routes in its way come out and are laid again the same way, a few levels deep; a route
    // laid in this attempt is never taken out again
    std::function<bool( const ConnP&, int, Keep& )> force = [&]( const ConnP& c, int depth, Keep& keep ) -> bool
    {
        if( c->pairOnly && !opts.splitPairs )
            return false;   // one line of a pair is never forced through alone

        if( lay( c ) )
        {
            keep.insert( c.get() );
            return true;
        }

        if( depth <= 0 || timeUp() )
            return false;

        const std::optional<Found> soft = find( c, true );

        if( !soft )
            return false;

        const std::vector<ConnP> bl = blockers( *c, soft->res );

        if( bl.empty() || bl.size() > 12 || std::any_of( bl.begin(), bl.end(), [&]( const ConnP& b ) { return keep.count( b.get() ) || b->pair; } ) )
            return false;

        std::vector<ConnP> ripped;

        for( const ConnP& b : bl )
            rip( b, &ripped );

        if( std::any_of( ripped.begin(), ripped.end(), [&]( const ConnP& r ) { return keep.count( r.get() ) != 0; } ) )
            return false;

        if( fits( *c, soft->res ) )
            commit( c, *soft );
        else if( !lay( c ) )
            return false;

        keep.insert( c.get() );
        jsSort( ripped.begin(), ripped.end(), [&]( const ConnP& a, const ConnP& b )
                          {
                              const int d = contested( *b ) - contested( *a );
                              return d ? d < 0 : a->len < b->len;
                          } );

        for( const ConnP& r : ripped )
        {
            if( !r->nodes && !force( r, depth - 1, keep ) )
                return false;
        }

        return true;
    };

    // The min-cut variant (ripcut.ts, after Copper's repair): take up only the cheapest set of routes in the way, lay
    // c, lay them again (each may in turn take up its own cut, one level less deep).  A set that did not pay is not
    // tried again for c, its routes cost a little more from then on, and those that could not be laid again are walls
    // on the next try (at most three tries).
    std::unordered_set<std::string> tabu;

    std::function<bool( const ConnP&, int, Keep& )> cutForce = [&]( const ConnP& c, int depth, Keep& keep ) -> bool
    {
        if( c->pairOnly && !opts.splitPairs )
            return false;

        if( lay( c ) )
        {
            keep.insert( c.get() );
            return true;
        }

        if( depth <= 0 || timeUp() )
            return false;

        std::unordered_set<int> hard;

        for( int attempt = 0; attempt < CUT_TRIES && !timeUp(); attempt++ )
        {
            const std::optional<std::vector<ConnP>> cut =
                    cutFor( c, [&]( const ConnP& o ) { return keep.count( o.get() ) || o->pair || hard.count( o->id ); } );
            stat.cuts++;

            if( !cut || cut->empty() )
            {
                stat.noCut++;
                return false;
            }

            std::string key = std::to_string( c->id ) + ":";

            for( size_t i = 0; i < cut->size(); i++ )
                key += ( i ? "," : "" ) + std::to_string( ( *cut )[i]->id );

            if( tabu.count( key ) )
            {
                for( const ConnP& o : *cut )
                    hard.insert( o->id );

                continue;
            }

            tabu.insert( key );
            const RepairSnaps  snap = snapOf();
            std::vector<ConnP> ripped;

            for( const ConnP& b : *cut )
                rip( b, &ripped );

            std::vector<ConnP> blamed = *cut;
            bool               ok = lay( c );

            if( ok )
            {
                keep.insert( c.get() );
                jsSort( ripped.begin(), ripped.end(), []( const ConnP& a, const ConnP& b ) { return a->len != b->len ? a->len < b->len : a->id < b->id; } );

                for( const ConnP& r : ripped )
                {
                    if( !r->nodes && !cutForce( r, depth - 1, keep ) )
                    {
                        ok = false;
                        blamed = { r };
                        break;
                    }
                }
            }

            if( ok )
            {
                stat.cutRipped += (int) ripped.size();
                return true;
            }

            back( snap );
            keep.erase( c.get() );

            for( const ConnP& o : *cut )
                ripHist.set( o->id, ripHist.value( o->id, 0 ) + CUT_HISTORY_MM );

            for( const ConnP& o : blamed )
                hard.insert( o->id );
        }

        return false;
    };

    const std::string ripup = !opts.ripup.empty() ? opts.ripup : std::string( "near" );
    const bool        mincut = ripup != "near";   // the ladder's min-cut rung is this one

    auto forceAny = [&]( const ConnP& c, int depth )
    {
        Keep keep;

        if( !mincut )
            return force( c, depth, keep );

        if( cutForce( c, std::min( depth, CUT_DEPTH ), keep ) )
            return true;

        Keep fresh;
        return !timeUp() && force( c, depth, fresh );
    };

    auto anyOpen = [&]()
    {
        for( const ConnP& c : conns )
        {
            if( !c->nodes && !( c->why && *c->why == "budget" ) )
                return true;
        }

        return false;
    };

    if( ripup == "ladder" )
    {
        if( !anyOpen() )
            return;

        for( int round = 0; round < 2 && !timeUp(); round++ )
        {
            if( !ladder( timeUp, [&]( const ConnP& c ) { return forceAny( c, 3 ); } ) )
                break;
        }
    }
    else
    {
        for( int round = 0; round < 3; round++ )
        {
            std::vector<ConnP> open;

            for( const ConnP& c : conns )
            {
                if( !c->nodes && !( c->why && *c->why == "budget" ) )
                    open.push_back( c );
            }

            if( open.empty() )
                return;

            bool gained = false;

            for( const ConnP& c : open )
            {
                if( timeUp() )
                    return;

                if( c->nodes )
                    continue;

                const RepairSnaps snap = snapOf();
                const int         n0 = snapRouted( snap );

                if( forceAny( c, 3 ) && routedCount() > n0 )
                    gained = true;
                else
                    back( snap );
            }

            if( !gained )
                break;
        }
    }

    // A pin boxed in by its neighbours in a fine-pitch row (each took the lane that suited it, and the one laid last
    // found none left): the row's routes near it come out together and are laid again in pin order, from one end of
    // the row and then from the other.  The route next to the obstacle goes first and takes the lane against it, and
    // each one after it nests beside the last, the way a person combs a fan-out.
    auto fineEnd = []( const Conn& o, const Pt* at ) -> AnchorP
    {
        std::vector<AnchorP> es;

        for( const AnchorP& x : { o.a, o.b } )
        {
            if( x->narrow && *x->narrow && *x->narrow <= 0.35 )
                es.push_back( x );
        }

        if( es.empty() )
            return nullptr;

        if( at )
        {
            jsSort( es.begin(), es.end(), [&]( const AnchorP& p, const AnchorP& q )
                              {
                                  return jsHypot( p->p[0] - ( *at )[0], p->p[1] - ( *at )[1] ) < jsHypot( q->p[0] - ( *at )[0], q->p[1] - ( *at )[1] );
                              } );
        }

        return es[0];
    };

    for( size_t ci = 0; ci < conns.size(); ci++ )
    {
        const ConnP c = conns[ci];

        if( c->nodes || ( c->why && *c->why == "budget" ) || timeUp() || c->pair )
            continue;

        const AnchorP e = fineEnd( *c, nullptr );

        if( !e )
            continue;

        const Pt           ep = e->p;
        std::vector<ConnP> near_;

        for( const ConnP& o : conns )
        {
            if( o == c || !o->nodes || o->pair )
                continue;

            const AnchorP x = fineEnd( *o, &ep );

            if( x && jsHypot( x->p[0] - ep[0], x->p[1] - ep[1] ) <= 2.6 )
                near_.push_back( o );
        }

        double sx = 0, sy = 0;

        for( const ConnP& o : near_ )
        {
            const AnchorP x = fineEnd( *o, &ep );
            sx = std::max( sx, std::fabs( x->p[0] - ep[0] ) );
            sy = std::max( sy, std::fabs( x->p[1] - ep[1] ) );
        }

        const int          ax = sx >= sy ? 0 : 1;   // the row runs along this axis; pads round the corner of the package are another row
        std::vector<ConnP> row;

        for( const ConnP& o : near_ )
        {
            if( std::fabs( fineEnd( *o, &ep )->p[1 - ax] - ep[1 - ax] ) < 0.3 )
                row.push_back( o );
        }

        if( row.empty() )
            continue;

        // signals in pin order; the supplies after them (a supply pin's via fits around the signal lanes, not the
        // other way round)
        auto key = [&]( const Conn& o )
        {
            const AnchorP x = fineEnd( o, &ep );
            return !x || std::fabs( x->p[1 - ax] - ep[1 - ax] ) >= 0.3 ? INF : x->p[ax];
        };

        auto late = [&]( const Conn& o ) { return key( o ) == INF ? 2 : isSupply( o.net ) ? 1 : 0; };

        const RepairSnaps snap = snapOf();
        const int         n0 = snapRouted( snap );

        for( int dir : { 1, -1 } )
        {
            std::vector<ConnP> ripped;

            for( const ConnP& b : row )
            {
                if( b->nodes )
                    rip( b, &ripped );
            }

            std::vector<ConnP> all{ c };

            for( const ConnP& r : ripped )
            {
                if( r != c )
                    all.push_back( r );
            }

            jsSort( all.begin(), all.end(), [&]( const ConnP& p, const ConnP& q )
                              {
                                  const int lp = late( *p ), lq = late( *q );

                                  if( lp != lq )
                                      return lp < lq;

                                  if( lp != 2 )
                                  {
                                      const double d = dir * ( key( *p ) - key( *q ) );

                                      if( d )
                                          return d < 0;
                                  }

                                  return p->id < q->id;
                              } );
            bool good = true;
            tight = true;

            for( const ConnP& r : all )
            {
                if( !r->nodes && !lay( r ) )
                {
                    good = false;
                    break;
                }
            }

            tight = false;

            if( good && routedCount() > n0 )
            {
                stat.combed++;
                break;
            }

            back( snap );
        }
    }

    // Last resort for what is still open: the narrowest track the board allows gets through gaps the class width does
    // not.  Narrower than the net class asks for, never narrower than the design rules permit.
    const double floor_ = std::max( s.minTrackWidth, 0.1 );

    for( size_t ci = 0; ci < conns.size(); ci++ )
    {
        const ConnP c = conns[ci];

        if( c->nodes || ( c->why && *c->why == "budget" ) || timeUp() || c->pair )
            continue;

        const RuleClassP wide = c->cls;

        for( bool rl : !wide->kind.empty() ? std::vector<bool>{ false, true } : std::vector<bool>{ false } )
        {
            // last of all, without the gap its signal domain asks for
            relax = rl;
            const RuleClassP thin = classFor( c->net, std::min( floor_, wide->width ), 0, opts.smallVias );
            relax = false;

            if( thin == wide )
                continue;

            c->cls = thin;
            const RepairSnaps snap = snapOf();
            const int         n0 = snapRouted( snap );

            if( forceAny( c, 3 ) && routedCount() > n0 )
            {
                if( rl )
                    relaxed.add( c->net );

                break;
            }

            c->cls = wide;
            back( snap );
        }
    }
}

// ------------------------------------------------------------------ the repair ladder (ladder.ts, after Copper's repair.py)

/// One run of the ladder over what is open; true when it laid something.  The transactions are repair()'s snapshots;
/// `cut` is the min-cut rip as ripup "mincut" does it.
bool Router::ladder( const std::function<bool()>& timeUp, const std::function<bool( const ConnP& )>& cut )
{
    auto alone = [this]( const Conn& c ) { return c.pair || ( c.pairOnly && !opts.splitPairs ); };
    auto budget = []( const Conn& c ) { return c.why && *c.why == "budget"; };

    LadderHost<RepairSnaps> host;

    host.open = [this]()
    {
        std::vector<ConnP> open;

        for( const ConnP& c : conns )
        {
            if( !c->nodes && !c->moot )
                open.push_back( c );
        }

        jsSort( open.begin(), open.end(), []( const ConnP& a, const ConnP& b ) { return a->len != b->len ? a->len < b->len : a->id < b->id; } );
        std::vector<int> ids;

        for( const ConnP& c : open )
            ids.push_back( c->id );

        return ids;
    };

    host.routed = [this]( int id ) { return !!conns[id]->nodes; };
    host.timeUp = timeUp;
    host.snap = [this]() { return snapOf(); };
    host.back = [this]( const RepairSnaps& sn ) { back( sn ); };

    host.rescue = [=, this]( int id, RescueRung rung )
    {
        const ConnP c = conns[id];
        return !alone( *c ) && !budget( *c ) && rescueOne( c, rung );
    };

    host.mincut = [=, this]( int id )
    {
        const ConnP c = conns[id];
        return !alone( *c ) && !budget( *c ) && cut( c );
    };

    host.contesting = [=, this]( int id )
    {
        const ConnP c = conns[id];
        return alone( *c ) || budget( *c ) ? std::vector<int>() : contesting( c );
    };

    host.rip = [this]( const std::vector<int>& ids )
    {
        std::vector<ConnP> out;

        for( int id : ids )
        {
            if( conns[id]->nodes )
                rip( conns[id], &out );
        }

        std::vector<int> res;

        for( const ConnP& c : out )
            res.push_back( c->id );

        return res;
    };

    host.lay = [=, this]( int id ) { return !alone( *conns[id] ) && lay( conns[id] ); };

    if( gplan )
    {
        host.replan = [=, this]( const std::vector<int>& ids )
        {
            std::vector<ConnP> failed;

            for( int id : ids )
            {
                const ConnP c = conns[id];

                if( !alone( *c ) && !budget( *c ) )
                    failed.push_back( c );
            }

            return replan( failed );
        };
    }

    host.replanned = [this]( bool keep ) { replanned( keep ); };

    if( !ladderRun )
        ladderRun = std::make_unique<Ladder<RepairSnaps>>();

    ladderRun->h = host;

    const int n = ladderRun->run();
    ladderRep = ladderRun->rep;
    return n > 0;
}

} // namespace AR
} // namespace ANALYSIS
