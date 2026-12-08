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

// router/ladder.ts, line for line.  The repair ladder: what to do, rung by rung, with the connections the routing
// passes left open.
//
// Ported from Copper's router v2 (src/copper_kicad/pcb/v2/repair.py, its S5 "bounded stuck ladder": run(), _passes(),
// rescue(), mincut_rip(), _cluster(), permute_cluster() and _feedback(); MIT licence, Clay Nicholson,
// github.com/claynicholson/copper-kicad-mcp).  As there, with RESCUE_FIRST:
// - one rung is tried on every open connection before the next rung starts, so a connection that needs the expensive
//   rungs cannot starve one a cheap rung repairs;
// - rescue: the open connection alone, laid again with one extra via, then on a lattice of half the search pitch,
//   then at neck width, then from the other side of its escape.  It disturbs nobody;
// - min-cut rip (ar_ripcut): the cheapest set of routes in its way comes up, it is laid, they are laid again;
// - permutation: the open connection and the routed connections that fight for its channel (at most 5 in all) all
//   come up and are laid in every order (lexicographic, at most 120 orders, a shared prefix laid once, a prefix that
//   cannot beat the best order so far cut off);
// - feedback (only with a global plan): the capacity of the tile borders where it failed is booked away, the plan is
//   made again for the connections that cross them, and they are laid again.
// Every rung is a transaction: it is kept only when fewer connections are open and none that was laid before is open
// now; otherwise everything goes back exactly as it was.  No clock and no randomness chooses anything.

#ifndef AR_LADDER_H
#define AR_LADDER_H

#include <algorithm>
#include <functional>
#include <optional>
#include <set>
#include <string>
#include <vector>

namespace ANALYSIS
{
namespace AR
{

constexpr double CLUSTER_BOX_MM = 12;
constexpr int    CLUSTER_MAX = 5, PERM_MAX = 120;
constexpr int    FEEDBACK_LOOPS = 2, FEEDBACK_MAX_CONNS = 12;

enum RescueRung { RUNG_VIA, RUNG_HALF, RUNG_NECK, RUNG_ESCAPE };

struct LadderReport
{
    int rescued = 0, mincut = 0, permuted = 0, orders = 0, feedback = 0;
    int rungs[4] = { 0, 0, 0, 0 };   ///< via, half, neck, escape
    int tried = 0, rolledBack = 0;
};

/// What the ladder needs from the router.  Connections are named by id.
template <typename S>
struct LadderHost
{
    std::function<std::vector<int>()>       open;      ///< the open connections the ladder may work on, in order
    std::function<bool( int )>              routed;
    std::function<bool()>                   timeUp;
    std::function<S()>                      snap;
    std::function<void( const S& )>         back;
    std::function<bool( int, RescueRung )>  rescue;    ///< lay the connection alone with this rescue rung
    std::function<bool( int )>              mincut;    ///< lay it by taking up the cheapest set of routes in its way
    std::function<std::vector<int>( int )>  contesting;   ///< the routed connections that fight for its channel
    std::function<std::vector<int>( const std::vector<int>& )> rip;   ///< take up; returns every connection taken up
    std::function<bool( int )>              lay;       ///< lay one connection with the ordinary search
    /// Book away the tile borders where these failed and plan again: the connections to lay again, or nothing.
    std::function<std::optional<std::vector<int>>( const std::vector<int>& )> replan;
    std::function<void( bool )>             replanned;
};

template <typename S>
class Ladder
{
public:
    LadderReport  rep;
    LadderHost<S> h;

    /// Run every rung over every open connection; returns how many connections it laid.
    int run()
    {
        const int start = (int) h.open().size();

        for( int rung = 0; rung < 3; rung++ )
        {
            for( int id : h.open() )
            {
                if( h.timeUp() )
                    return start - (int) h.open().size();

                if( !h.routed( id ) )
                {
                    if( rung == 0 )
                        rescue( id );
                    else if( rung == 1 )
                        mincut( id );
                    else
                        permute( id );
                }
            }
        }

        while( h.replan && m_loops < FEEDBACK_LOOPS && !h.timeUp() )
        {
            const std::vector<int> open = h.open();

            if( open.empty() || !feedback( open ) )
                break;
        }

        return start - (int) h.open().size();
    }

private:
    static bool in( const std::vector<int>& v, int x ) { return std::find( v.begin(), v.end(), x ) != v.end(); }

    /// Keep what was done since `s` when fewer are open and nobody laid before is open now (members of `own` may
    /// trade places while the count drops); else put everything back.
    bool settle( const S& s, const std::vector<int>& before, const std::vector<int>* own = nullptr )
    {
        const std::vector<int> open = h.open();
        double                 lost = 0;

        for( int id : open )
        {
            if( !in( before, id ) )
            {
                if( !own || !in( *own, id ) )
                {
                    lost = -1;
                    break;
                }

                lost++;
            }
        }

        if( open.size() < before.size() && lost != -1 )
            return true;

        h.back( s );
        rep.rolledBack++;
        return false;
    }

    bool rescue( int id )
    {
        for( RescueRung rung : { RUNG_VIA, RUNG_HALF, RUNG_NECK, RUNG_ESCAPE } )
        {
            if( h.timeUp() )
                return false;

            rep.tried++;
            const std::vector<int> before = uniq( h.open() );
            const S                s = h.snap();

            if( h.rescue( id, rung ) && h.routed( id ) )
            {
                if( settle( s, before ) )
                {
                    rep.rescued++;
                    rep.rungs[rung]++;
                    return true;
                }
            }
            else
            {
                h.back( s );
            }
        }

        return false;
    }

    bool mincut( int id )
    {
        rep.tried++;
        const std::vector<int> before = uniq( h.open() );
        const S                s = h.snap();

        if( h.mincut( id ) )
        {
            if( settle( s, before ) )
            {
                rep.mincut++;
                return true;
            }
        }
        else
        {
            h.back( s );
            rep.rolledBack++;
        }

        return false;
    }

    /// Copper's permute_cluster: the cluster comes up and is laid in every order.
    bool permute( int id )
    {
        std::vector<int> members{ id };

        for( int x : h.contesting( id ) )
        {
            if( x != id )
                members.push_back( x );
        }

        if( (int) members.size() > CLUSTER_MAX )
            members.resize( CLUSTER_MAX );

        if( members.size() < 2 )
            return false;

        std::vector<int> sorted = members;
        std::sort( sorted.begin(), sorted.end() );
        std::string key;

        for( size_t i = 0; i < sorted.size(); i++ )
            key += ( i ? "," : "" ) + std::to_string( sorted[i] );

        if( m_tabu.count( key ) )
            return false;

        m_tabu.insert( key );
        rep.tried++;
        const std::vector<int> before = uniq( h.open() );
        const S                s0 = h.snap();
        int                    base = 0;
        std::vector<int>       toRip;

        for( int m : members )
        {
            if( !h.routed( m ) )
                base++;
        }

        for( int m : members )
        {
            if( h.routed( m ) )
                toRip.push_back( m );
        }

        const std::vector<int> ripped = h.rip( toRip );
        const std::vector<int> order = members;   // lexicographic over the given order
        std::vector<int>       tail;              // what hung on a member: laid after every order

        for( int x : ripped )
        {
            if( !in( members, x ) )
                tail.push_back( x );
        }

        std::sort( tail.begin(), tail.end() );
        // a member left open that cannot be laid even with the whole cluster up fails in every order
        int stuck = 0;

        for( int m : members )
        {
            if( in( before, m ) && !h.timeUp() )
            {
                const S t = h.snap();

                if( !h.lay( m ) )
                    stuck++;

                h.back( t );
            }
        }

        if( stuck >= base )
        {
            h.back( s0 );
            rep.rolledBack++;
            return false;
        }

        int              bestFails = base;
        bool             hasBest = false;
        std::vector<int> bestOrder;
        int              orders = 0;
        bool             found = false;

        auto laid = [&]( const std::vector<int>& ids ) -> int
        {
            int f = 0;

            for( int x : ids )
            {
                if( !h.lay( x ) )
                {
                    f++;

                    if( f >= bestFails )
                        break;
                }
            }

            return f;
        };

        std::function<void( const std::vector<int>&, const std::vector<int>&, int )> dfs =
                [&]( const std::vector<int>& rest, const std::vector<int>& prefix, int fails )
        {
            if( rest.empty() )
            {
                orders++;
                const S   t = h.snap();
                const int f = fails + laid( tail );

                if( f < bestFails )
                {
                    bestFails = f;
                    bestOrder = prefix;
                    hasBest = true;
                }

                if( f == 0 )
                {
                    found = true;
                    return;
                }

                h.back( t );
                return;
            }

            for( int m : rest )
            {
                if( found || orders >= PERM_MAX || h.timeUp() )
                    return;

                const S   t = h.snap();
                const int f2 = fails + ( h.lay( m ) ? 0 : 1 );

                if( f2 < bestFails )
                {
                    std::vector<int> r2, p2 = prefix;

                    for( int x : rest )
                    {
                        if( x != m )
                            r2.push_back( x );
                    }

                    p2.push_back( m );
                    dfs( r2, p2, f2 );
                }
                else
                {
                    orders++;   // this prefix cannot beat the best: its orders are skipped
                }

                if( found )
                    return;

                h.back( t );
            }
        };

        dfs( order, {}, 0 );
        rep.orders += orders;

        if( !found && hasBest )
        {
            for( int m : bestOrder )
                h.lay( m );

            for( int x : tail )
                h.lay( x );
        }

        std::vector<int> own = members;
        own.insert( own.end(), tail.begin(), tail.end() );

        if( ( found || hasBest ) && settle( s0, before, &own ) )
        {
            rep.permuted++;
            return true;
        }

        if( !found && !hasBest )
        {
            h.back( s0 );
            rep.rolledBack++;
        }

        return false;
    }

    /// Copper's _feedback: one loop.  True when it was kept.
    bool feedback( const std::vector<int>& open )
    {
        if( !h.replan || !h.replanned )
            return false;

        const std::vector<int> before = uniq( open );
        const S                s = h.snap();
        const std::optional<std::vector<int>> todo = h.replan( open );

        if( !todo )
            return false;

        m_loops++;
        rep.tried++;

        for( int id : *todo )
        {
            if( h.timeUp() )
                break;

            if( !h.routed( id ) )
                h.lay( id );
        }

        if( settle( s, before ) )
        {
            h.replanned( true );
            rep.feedback += (int) before.size() - (int) h.open().size();
            return true;
        }

        h.replanned( false );
        return false;
    }

    /// new Set(list): each id once, first place kept.
    static std::vector<int> uniq( const std::vector<int>& v )
    {
        std::vector<int> out;

        for( int x : v )
        {
            if( !in( out, x ) )
                out.push_back( x );
        }

        return out;
    }

    std::set<std::string> m_tabu;
    int                   m_loops = 0;
};

} // namespace AR
} // namespace ANALYSIS

#endif
