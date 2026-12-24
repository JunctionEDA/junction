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

// router/fanout.ts, line for line (see ar_fanout.h for where it comes from).

#include "ar_fanout.h"

#include <set>

namespace ANALYSIS
{
namespace AR
{

namespace
{

const int    RINGS = 3, VIA_DEPTHS = 3;
const double LANE_TOL = 1e-4;

using OptStr = std::optional<std::string>;
using SegList = std::vector<std::array<Pt, 2>>;

double fr6( double v ) { return jsRound( v * 1e6 ) / 1e6; }
double dot( const Pt& a, const Pt& b ) { return a[0] * b[0] + a[1] * b[1]; }

Pt at( const Pt& p, const Pt& n, double d )
{
    return { fr6( p[0] + n[0] * d + 0 ), fr6( p[1] + n[1] * d + 0 ) };
}

Pt at( const Pt& p, const Pt& n, double d, const Pt& t, double s )
{
    return { fr6( p[0] + n[0] * d + t[0] * s ), fr6( p[1] + n[1] * d + t[1] * s ) };
}

std::string intStr( double v )
{
    return std::to_string( (long long) v );
}

/// a || b for strings that may be missing: the first that is there and not empty.
OptStr orStr( const OptStr& a, const OptStr& b )
{
    return a && !a->empty() ? a : b;
}

// ---- lanes: the planar order of a row's slots (Copper's _maxh, _blocks, _lane_ok)

/// Highest ring level escape F's copper reaches inside the lateral window [lo, hi] (-1: none there).
double maxH( const Lane& F, double lo, double hi, double rs )
{
    double       h = -1;
    const double tf = F.t;

    if( lo <= tf && tf <= hi )
        h = F.a;

    if( F.b > F.a )
    {
        const double l0 = std::min( tf, F.lane ), l1 = std::max( tf, F.lane );
        const double i0 = std::max( lo, l0 ), i1 = std::min( hi, l1 );

        if( i0 <= i1 )
        {
            const double far_ = std::fabs( i0 - tf ) > std::fabs( i1 - tf ) ? i0 : i1;
            h = std::max( h, F.a + std::fabs( far_ - tf ) / rs );
        }
    }

    return h;
}

/// Does F's copper close the outward lane of E (the ray from E's slot along the row normal)?
bool blocks( const Lane& E, const Lane& F, double rs )
{
    const double sp = ( E.w + F.w ) / 2 + std::max( E.cl, F.cl );

    if( !E.real )   // a pad not escaped yet: only a leg heading across its exit counts
    {
        if( F.b <= F.a )
            return false;

        const double d = F.lane - F.t, off = E.t - F.t;
        return off * d > 0 && std::fabs( off ) < std::fabs( d ) + sp - LANE_TOL;
    }

    return maxH( F, E.lane - sp + LANE_TOL, E.lane + sp - LANE_TOL, rs ) >= E.b - 1e-6;
}

bool laneOK( const Lane& E, const std::vector<Lane>& others, double rs )
{
    for( const Lane& F : others )
    {
        if( ( E.lane - F.lane ) * ( E.t - F.t ) <= 0 && std::fabs( E.t - F.t ) > LANE_TOL )
            return false;   // slot order is pad order

        if( blocks( E, F, rs ) || blocks( F, E, rs ) )
            return false;
    }

    return true;
}

/// Does a via in front of the row at lateral `lat` close the outward lane at `t`?
bool closes( double lat, double vr, double vclr, double t, double w, double clr )
{
    return std::fabs( lat - t ) < vr + std::max( vclr, clr ) + w / 2 - LANE_TOL;
}

struct Geo
{
    Pt                  n{}, t{};
    double              rs = 0;
    std::vector<double> R;
};

using Book = JsMap<std::string, EscapeP>;
using Jobs = JsMap<std::string, FanJobP>;
using Put = std::function<void( const EscapeP& )>;

OptStr viaCheck( const FanJob& j, const Escape& o, const FanCtx& ctx )
{
    for( const auto& [p, q] : o.segs )
    {
        OptStr h = ctx.hit( Shape::Seg( p, q, o.w / 2 ), j.pad->layer, j.net, j.clr );

        if( h )
            return h;
    }

    return ctx.viaHit( *o.via, j );
}

/// Via escapes for some pads of a row, matched to via sites by min-cost flow.  An outward via never closes the lane
/// of another connected pad of the row.  Returns the pads that got one.
std::set<std::string> viaEscape( const std::vector<FanJobP>& js, const FanRow& row, const Geo& geo, Jobs& jobs, Book& book,
                                 const FanCtx& ctx, const Put& put )
{
    std::set<std::string> done;

    if( js.empty() )
        return done;

    std::set<std::string> batch;

    for( const FanJobP& j : js )
        batch.insert( j->pad->name );

    auto tc = [&]( const FanPad& p ) { return dot( p.p, geo.t ); };

    // the lanes an outward via must keep open: every connected pad of the row outside the batch
    std::vector<std::array<double, 3>> hard;

    for( const FanPadP& p : row.pads )
    {
        if( batch.count( p->name ) )
            continue;

        if( EscapeP* e = book.get( p->name ) )
        {
            if( ( *e )->lane )
                hard.push_back( { ( *e )->lane->lane, ( *e )->lane->w, ( *e )->lane->cl } );
        }
        else if( FanJobP* j = jobs.get( p->name ) )
        {
            hard.push_back( { tc( *p ), ( *j )->w, ( *j )->clr } );
        }
    }

    // the neighbouring pad pairs of the row: a stub through the gap between two of them uses one of its tracks
    struct GAP
    {
        FanPadP a, b;
        double  tracks;
    };

    std::vector<GAP> gaps;

    for( size_t i = 0; i + 1 < row.pads.size(); i++ )
    {
        const FanPadP& a = row.pads[i];
        const FanPadP& b = row.pads[i + 1];
        const double   g = jsHypot( b->p[0] - a->p[0], b->p[1] - a->p[1] ) - ( a->across + b->across ) / 2;
        const FanJob&  j = *js[0];
        gaps.push_back( { a, b, std::max( 0.0, std::floor( ( g - j.clr ) / ( j.w + j.clr ) + 1e-9 ) ) } );
    }

    auto cross = [&]( const Pt& p, const Pt& q, const Pt& a, const Pt& b )
    {
        auto o = [&]( const Pt& u, const Pt& v, const Pt& w ) { return ( v[0] - u[0] ) * ( w[1] - u[1] ) - ( v[1] - u[1] ) * ( w[0] - u[0] ); };
        return o( p, q, a ) * o( p, q, b ) < 0 && o( a, b, p ) * o( a, b, q ) < 0;
    };

    JsMap<std::string, std::vector<EscapeP>> opts;
    int                                      seq = 0;

    auto bin = [&]( const Pt& v, double size ) { return intStr( std::floor( v[0] / size ) ) + "," + intStr( std::floor( v[1] / size ) ); };

    double size = INF;

    for( const FanJobP& j : js )
        size = std::min( size, ( j->viaD + j->clr ) * M_SQRT1_2 );

    // congestion: a site among vias already laid costs a track pitch per neighbour, so the vias spread out
    auto crowd = [&]( const Pt& v, double r )
    {
        int k = 0;

        for( auto& [name, e] : book )
        {
            if( e->via && jsHypot( ( *e->via )[0] - v[0], ( *e->via )[1] - v[1] ) < r )
                k++;
        }

        return k;
    };

    for( const FanJobP& jp : js )
    {
        FanJob&              j = *jp;
        std::vector<EscapeP> list;
        const double         vr = j.viaD / 2, lv = j.viaD + j.clr, dl = j.w + j.clr;
        OptStr               first;

        for( int dirI = 0; dirI < 2; dirI++ )
        {
            const bool out = dirI == 0;
            const Pt   d = out ? geo.n : Pt{ -geo.n[0], -geo.n[1] };
            const double base = j.pad->len / 2 + j.clr + vr;

            for( int k = 0; k < VIA_DEPTHS; k++ )
            {
                for( int m : { 0, -1, 1 } )
                {
                    const double dist = base + k * lv;
                    const Pt     v = at( j.pad->p, d, dist, geo.t, m * dl );
                    SegList      segs;

                    if( m == 0 )
                    {
                        segs.push_back( { j.pad->p, v } );
                    }
                    else
                    {
                        segs.push_back( { j.pad->p, at( j.pad->p, d, dist - dl ) } );
                        segs.push_back( { at( j.pad->p, d, dist - dl ), v } );
                    }

                    if( out )
                    {
                        bool shut = false;

                        for( const auto& h : hard )
                        {
                            if( closes( dot( v, geo.t ), vr, j.clr, h[0], h[1], h[2] ) )
                            {
                                shut = true;
                                break;
                            }
                        }

                        if( shut )
                        {
                            first = orStr( first, std::string( "a via would close a neighbour's lane" ) );
                            continue;
                        }
                    }

                    EscapeP o = std::make_shared<Escape>();
                    o->pad = j.pad; o->net = j.net; o->isVia = true; o->segs = segs; o->w = j.w; o->via = v; o->end = v; o->n = d;
                    double len = 0;

                    for( const auto& [p, q] : segs )
                        len = len + jsHypot( q[0] - p[0], q[1] - p[1] );

                    o->cost = len + dl * crowd( v, 2 * lv );
                    o->a = 0; o->b = 0; o->d = m; o->seq = seq++;
                    OptStr h = viaCheck( j, *o, ctx );

                    if( h )
                    {
                        first = orStr( first, h );
                        continue;
                    }

                    const GAP* g = nullptr;

                    for( const GAP& x : gaps )
                    {
                        if( x.a == j.pad || x.b == j.pad )
                            continue;

                        bool any = false;

                        for( const auto& [p, q] : segs )
                        {
                            if( cross( p, q, x.a->p, x.b->p ) )
                            {
                                any = true;
                                break;
                            }
                        }

                        if( any )
                        {
                            g = &x;
                            break;
                        }
                    }

                    if( g )
                    {
                        if( !g->tracks )
                            continue;

                        o->cut = g->a->name + "|" + g->b->name;
                    }

                    o->bin = bin( v, size );
                    list.push_back( o );
                }
            }
        }

        if( list.empty() )
            j.blocker = orStr( orStr( j.blocker, first ), std::string( "no via site" ) );

        opts.set( j.pad->name, list );
    }

    std::set<std::string> used;
    std::vector<FanJobP>  todo;

    for( const FanJobP& j : js )
    {
        if( !opts.get( j->pad->name )->empty() )
            todo.push_back( j );
    }

    for( int round = 0; !todo.empty() && round < 50; round++ )
    {
        // pads -> via columns (capacity 1: vias go through every layer) -> pad-pair gaps (their track capacity) -> sink
        const int S = 0, T = 1;
        int       n = 2 + (int) todo.size();
        std::vector<std::array<double, 4>> edges;
        std::vector<EscapeP>               pick;
        JsMap<std::string, int>            binNode, cutNode;
        std::set<std::string>              tails;

        for( size_t i = 0; i < todo.size(); i++ )
        {
            edges.push_back( { (double) S, 2.0 + i, 1, 0 } );
            pick.push_back( nullptr );
        }

        for( size_t i = 0; i < todo.size(); i++ )
        {
            const FanJobP&             j = todo[i];
            JsMap<std::string, EscapeP> best;

            for( const EscapeP& o : *opts.get( j->pad->name ) )
            {
                if( !used.count( *o->bin ) && ( !best.has( *o->bin ) || o->cost < ( *best.get( *o->bin ) )->cost - 1e-12 ) )
                    best.set( *o->bin, o );
            }

            std::vector<std::pair<std::string, EscapeP>> sorted( best.begin(), best.end() );
            jsSort( sorted.begin(), sorted.end(), []( const auto& x, const auto& y ) { return x.first < y.first; } );

            for( const auto& [b, o] : sorted )
            {
                if( !binNode.has( b ) )
                {
                    binNode.set( b, n );
                    n += 2;
                    edges.push_back( { (double) *binNode.get( b ), (double) *binNode.get( b ) + 1, 1, 0 } );
                    pick.push_back( nullptr );
                }

                edges.push_back( { 2.0 + i, (double) *binNode.get( b ), 1, o->cost } );
                pick.push_back( o );
                tails.insert( b + "\n" + ( o->cut ? *o->cut : std::string() ) );
            }
        }

        std::unordered_map<std::string, double> gapCap;

        for( const GAP& g : gaps )
            gapCap[g.a->name + "|" + g.b->name] = g.tracks;

        for( const std::string& tl : tails )   // a std::set walks in the order Array.sort() gives
        {
            const size_t      cutAt = tl.find( '\n' );
            const std::string b = tl.substr( 0, cutAt ), ck = tl.substr( cutAt + 1 );

            if( ck.empty() )
            {
                edges.push_back( { (double) *binNode.get( b ) + 1, (double) T, 1, 0 } );
            }
            else
            {
                if( !cutNode.has( ck ) )
                    cutNode.set( ck, n++ );

                edges.push_back( { (double) *binNode.get( b ) + 1, (double) *cutNode.get( ck ), 1, 0 } );
            }

            pick.push_back( nullptr );
        }

        // Array.from(cutNode).sort(): the entries as text, "name,node"
        std::vector<std::pair<std::string, int>> cuts( cutNode.begin(), cutNode.end() );
        jsSort( cuts.begin(), cuts.end(), []( const auto& x, const auto& y )
                          { return x.first + "," + std::to_string( x.second ) < y.first + "," + std::to_string( y.second ); } );

        for( const auto& [ck, node] : cuts )
        {
            auto it = gapCap.find( ck );
            edges.push_back( { (double) node, (double) T, it == gapCap.end() ? 0 : it->second, 0 } );
            pick.push_back( nullptr );
        }

        const std::vector<int>      per = minCostFlow( n, edges, S, T, (int) todo.size() );
        JsMap<std::string, EscapeP> choice;

        for( size_t e = 0; e < per.size(); e++ )
        {
            const EscapeP& o = pick[e];

            if( per[e] && o )
                choice.set( o->pad->name, o );
        }

        // the flow proposes, the exact check disposes: escapes placed this round are on the board now
        bool dropped = false;

        for( const FanJobP& j : todo )
        {
            EscapeP* op = choice.get( j->pad->name );

            if( !op )
                continue;

            const EscapeP o = *op;
            OptStr        h = viaCheck( *j, *o, ctx );

            if( !h )
            {
                put( o );
                done.insert( j->pad->name );
                used.insert( *o->bin );
            }
            else
            {
                std::vector<EscapeP>& l = *opts.get( j->pad->name );
                l.erase( std::remove( l.begin(), l.end(), o ), l.end() );
                j->blocker = orStr( j->blocker, h );
                dropped = true;
            }
        }

        std::vector<FanJobP> next;

        for( const FanJobP& j : todo )
        {
            if( !done.count( j->pad->name ) && !opts.get( j->pad->name )->empty() )
                next.push_back( j );
        }

        todo = next;

        if( !dropped )
            break;
    }

    // a pad of the batch left without a via keeps its exit: the batch vias standing in front of it come out again
    std::vector<FanJobP> need;

    for( const FanJobP& j : js )
    {
        if( !done.count( j->pad->name ) )
            need.push_back( j );
    }

    while( !need.empty() )
    {
        const FanJobP j = need.front();
        need.erase( need.begin() );
        const std::vector<std::string> ks( done.begin(), done.end() );

        for( const std::string& k : ks )
        {
            const EscapeP e = *book.get( k );
            const FanJobP jk = *jobs.get( k );

            if( dot( e->n, geo.n ) <= 0 || !closes( dot( *e->via, geo.t ), jk->viaD / 2, jk->clr, tc( *j->pad ), j->w, j->clr ) )
                continue;

            ctx.unplace( e );
            book.erase( k );
            done.erase( k );
            jk->blocker = std::string( "its via would close a neighbour's exit" );
            need.push_back( jk );
        }
    }

    return done;
}

/// The pads of `js` that got no via with their class's try again with the smallest via the rules allow (job.small);
/// a pad that still gets none goes back to its own via.  Returns `done` with the pads that got one now.
std::set<std::string> viaSmall( const std::vector<FanJobP>& js, std::set<std::string> done, const FanRow& row, const Geo& geo,
                                Jobs& jobs, Book& book, const FanCtx& ctx, const Put& put )
{
    std::vector<FanJobP> left;

    for( const FanJobP& j : js )
    {
        if( !done.count( j->pad->name ) && j->hasSmall && j->smallViaD < j->viaD - 1e-9 )
            left.push_back( j );
    }

    if( left.empty() )
        return done;

    struct WAS
    {
        double viaD, viaDrill;
        OptStr blocker;
    };

    std::vector<WAS> was;

    for( const FanJobP& j : left )
        was.push_back( { j->viaD, j->viaDrill, j->blocker } );

    for( const FanJobP& j : left )
    {
        j->viaD = j->smallViaD;
        j->viaDrill = j->smallViaDrill;
        j->blocker.reset();
    }

    const std::set<std::string> got = viaEscape( left, row, geo, jobs, book, ctx, put );

    for( size_t i = 0; i < left.size(); i++ )
    {
        const FanJobP& j = left[i];

        if( got.count( j->pad->name ) )
        {
            done.insert( j->pad->name );
        }
        else
        {
            j->viaD = was[i].viaD;
            j->viaDrill = was[i].viaDrill;
            j->blocker = was[i].blocker;
        }
    }

    return done;
}

} // namespace

std::vector<FanRow> padRows( const std::vector<FanRowPad>& pads, const Pt& c )
{
    // by layer and outward direction, then by distance along it (pads within 0.02 mm of one line are on it)
    struct BY
    {
        Pt                   n{};
        std::vector<FanPadP> pads;
    };

    JsMap<std::string, BY> by;

    for( const FanRowPad& q : pads )
    {
        const double s = dot( { q.p[0] - c[0], q.p[1] - c[1] }, q.axis );

        if( std::fabs( s ) < q.len / 2 )
            continue;   // a pad in the middle

        const Pt          n = s > 0 ? q.axis : Pt{ -q.axis[0], -q.axis[1] };
        const std::string k = std::to_string( q.layer ) + "/" + intStr( jsRound( jsAtan2( n[1], n[0] ) * 180 / M_PI ) );
        BY*               r = by.get( k );

        if( !r )
        {
            r = &by.set( k, BY{ n, {} } );
        }

        FanPadP fp = std::make_shared<FanPad>();
        fp->name = q.name; fp->p = q.p; fp->len = q.len; fp->across = q.across; fp->layer = q.layer;
        r->pads.push_back( fp );
    }

    std::vector<FanRow> out;

    for( auto& [key, r] : by )
    {
        const Pt              n = r.n;
        std::vector<FanPadP>& ps = r.pads;
        jsSort( ps.begin(), ps.end(), [&]( const FanPadP& a, const FanPadP& b ) { return dot( a->p, n ) - dot( b->p, n ) < 0; } );
        const Pt t{ -n[1], n[0] };

        for( size_t i = 0; i < ps.size(); )
        {
            size_t k = i + 1;

            while( k < ps.size() && dot( ps[k]->p, n ) - dot( ps[k - 1]->p, n ) < 0.02 )
                k++;

            std::vector<FanPadP> line( ps.begin() + i, ps.begin() + k );
            i = k;

            if( line.size() < 3 )
                continue;

            jsSort( line.begin(), line.end(), [&]( const FanPadP& a, const FanPadP& b ) { return dot( a->p, t ) - dot( b->p, t ) < 0; } );
            out.push_back( { n, t, line } );
        }
    }

    return out;
}

// ---- min-cost flow (Copper's flow.py): successive shortest paths, Bellman-Ford on the residual graph.  The
// networks are unit-capacity assignments of a few hundred arcs, so the simple form is fast enough; costs are
// rounded to integers (nm) so ties are real ties and the answer never depends on float noise.
std::vector<int> minCostFlow( int n, const std::vector<std::array<double, 4>>& edges, int s, int t, int want )
{
    const size_t                  m = edges.size();
    std::vector<int>              to( 2 * m ), cap( 2 * m );
    std::vector<double>           cost( 2 * m );
    std::vector<std::vector<int>> adj( n );

    for( size_t i = 0; i < m; i++ )
    {
        const int    u = (int) edges[i][0], v = (int) edges[i][1], c = (int) edges[i][2];
        const double k = jsRound( edges[i][3] * 1e6 );
        to[2 * i] = v; cap[2 * i] = c; cost[2 * i] = k;
        to[2 * i + 1] = u; cap[2 * i + 1] = 0; cost[2 * i + 1] = -k;
        adj[u].push_back( 2 * i );
        adj[v].push_back( 2 * i + 1 );
    }

    int flow = 0;

    while( flow < want )
    {
        std::vector<double> dist( n, INF );
        std::vector<int>    via( n, -1 );
        dist[s] = 0;
        bool changed = true;

        for( int round = 0; changed && round < n; round++ )
        {
            changed = false;

            for( int u = 0; u < n; u++ )
            {
                if( dist[u] < INF )
                {
                    for( int a : adj[u] )
                    {
                        if( cap[a] > 0 && dist[u] + cost[a] < dist[to[a]] )
                        {
                            dist[to[a]] = dist[u] + cost[a];
                            via[to[a]] = a;
                            changed = true;
                        }
                    }
                }
            }
        }

        if( dist[t] == INF )
            break;

        int f = want - flow;

        for( int v = t; v != s; v = to[via[v] ^ 1] )
            f = std::min( f, cap[via[v]] );

        for( int v = t; v != s; v = to[via[v] ^ 1] )
        {
            cap[via[v]] -= f;
            cap[via[v] ^ 1] += f;
        }

        flow += f;
    }

    std::vector<int> out( m );

    for( size_t i = 0; i < m; i++ )
        out[i] = (int) edges[i][2] - cap[2 * i];

    return out;
}

FanResult fanout( const std::vector<FanRow>& rows, Jobs& jobs, const FanCtx& ctx, double depth, double spread, bool isSmall )
{
    Book               book;
    std::vector<Boxed> boxed;

    if( isSmall )   // every via escape small, as the AI's hand fan-out of a 0.4 mm QFN has it
    {
        for( auto& [name, j] : jobs )
        {
            if( j->hasSmall && j->smallViaD < j->viaD - 1e-9 )
            {
                j->viaD = j->smallViaD;
                j->viaDrill = j->smallViaDrill;
            }
        }
    }

    for( const FanRow& row : rows )
    {
        std::vector<FanJobP> rj;

        for( const FanPadP& p : row.pads )
        {
            if( FanJobP* j = jobs.get( p->name ) )
                rj.push_back( *j );
        }

        if( rj.empty() )
            continue;

        // the row's usual track pitch sets the rings: one wide supply pin must not push every slot outwards
        JsMap<double, int> count;

        for( const FanJobP& j : rj )
        {
            const double u = fr6( j->w + j->clr );
            count.at( u )++;
        }

        std::vector<std::pair<double, int>> counts( count.begin(), count.end() );
        jsSort( counts.begin(), counts.end(), []( const auto& a, const auto& b )
                          {
                              const double c = b.second - a.second;
                              return ( c ? c : a.first - b.first ) < 0;
                          } );
        const double rs = counts[0].first;
        double       hl = -INF;

        for( const FanPadP& p : row.pads )
            hl = std::max( hl, p->len / 2 );

        const double r1 = hl + std::max( rs, depth );
        Geo          geo;
        geo.n = row.n; geo.t = row.t; geo.rs = rs;

        for( int k = 0; k < RINGS; k++ )
            geo.R.push_back( fr6( r1 + k * rs ) );

        auto tc = [&]( const FanPad& p ) { return dot( p.p, geo.t ); };

        auto lanes = [&]( const std::string& skip )
        {
            std::vector<Lane> out;

            for( const FanPadP& p : row.pads )
            {
                if( p->name == skip )
                    continue;

                if( EscapeP* e = book.get( p->name ) )
                {
                    if( ( *e )->lane )
                        out.push_back( *( *e )->lane );
                }
                else if( FanJobP* j = jobs.get( p->name ) )
                {
                    out.push_back( Lane{ tc( *p ), tc( *p ), 0, 0, ( *j )->w, ( *j )->clr, false } );
                }
            }

            return out;
        };

        auto ring = [&]( const FanJob& j, double a, double b, double d ) -> EscapeP
        {
            const double ra = geo.R[(int) a - 1];
            const Pt     p1 = at( j.pad->p, geo.n, ra );
            SegList      segs{ { j.pad->p, p1 } };
            Pt           end = p1;
            double       sh = 0;

            if( b > a )
            {
                sh = geo.R[(int) b - 1] - ra;
                end = at( j.pad->p, geo.n, ra + sh, geo.t, d * sh );
                segs.push_back( { p1, end } );
            }

            EscapeP o = std::make_shared<Escape>();
            o->pad = j.pad; o->net = j.net; o->isVia = false; o->segs = segs; o->w = j.w; o->end = end; o->n = geo.n;
            o->lane = Lane{ tc( *j.pad ), tc( *j.pad ) + d * sh, a, b, j.w, j.clr, true };
            o->cost = ra + sh * M_SQRT2; o->a = a; o->b = b; o->d = d; o->seq = 0;
            return o;
        };

        auto segHit = [&]( const FanJob& j, const Escape& o ) -> OptStr
        {
            for( const auto& [p, q] : o.segs )
            {
                OptStr h = ctx.hit( Shape::Seg( p, q, o.w / 2 ), j.pad->layer, j.net, j.clr );

                if( h )
                    return h;
            }

            return std::nullopt;
        };

        // legal copper that leaves a way on from the slot: straight ahead or one of the two outward diagonals
        auto check = [&]( const FanJob& j, const Escape& o ) -> OptStr
        {
            OptStr h = segHit( j, o );

            if( h )
                return h;

            const Pt     e = o.end;
            const double len = geo.rs;
            OptStr       ahead;

            for( const Pt& dir : { geo.n, Pt{ geo.n[0] + geo.t[0], geo.n[1] + geo.t[1] }, Pt{ geo.n[0] - geo.t[0], geo.n[1] - geo.t[1] } } )
            {
                OptStr q = ctx.hit( Shape::Seg( e, at( e, dir, len ), o.w / 2 ), j.pad->layer, j.net, j.clr );

                if( !q )
                    return std::nullopt;

                if( !ahead )
                    ahead = q;
            }

            return ahead && !ahead->empty() ? ahead : OptStr( "dead end" );   // what stands straight ahead of the slot
        };

        auto tryRing = [&]( const FanJob& j, const std::vector<std::array<double, 3>>& cands ) -> std::pair<EscapeP, OptStr>
        {
            OptStr last;

            for( const auto& c : cands )
            {
                EscapeP o = ring( j, c[0], c[1], c[2] );

                if( !laneOK( *o->lane, lanes( j.pad->name ), geo.rs ) )
                {
                    last = orStr( last, std::string( "lane taken" ) );
                    continue;
                }

                OptStr r = check( j, *o );

                if( !r )
                    return { o, std::nullopt };

                if( !last || *last == "lane taken" )
                    last = r;
            }

            return { nullptr, last };
        };

        Put put = [&]( const EscapeP& o )
        {
            if( EscapeP* old = book.get( o->pad->name ) )
                ctx.unplace( *old );

            ctx.place( o );
            book.set( o->pad->name, o );
        };

        // a pad whose partner is next to it needs no escape (its lane is still kept)
        const double         shortD = geo.R[0] + 2 * geo.rs;
        std::vector<FanJobP> active;

        for( const FanJobP& j : rj )
        {
            if( j->near_ >= shortD )
                active.push_back( j );
        }

        jsSort( active.begin(), active.end(), [&]( const FanJobP& a, const FanJobP& b ) { return tc( *a->pad ) - tc( *b->pad ) < 0; } );

        // the pads that must change layer try a via first (Copper's auto style); the rest, and those without a via, the ring
        std::vector<FanJobP> viaFirst;

        for( const FanJobP& j : active )
        {
            if( j->offLayer )
                viaFirst.push_back( j );
        }

        const std::set<std::string> viaDone =
                viaSmall( viaFirst, viaEscape( viaFirst, row, geo, jobs, book, ctx, put ), row, geo, jobs, book, ctx, put );
        std::vector<FanJobP> ringJobs;

        for( const FanJobP& j : active )
        {
            if( !viaDone.count( j->pad->name ) )
                ringJobs.push_back( j );
        }

        // pass 0, the spreading fan.  At the pad pitch two neighbours' tracks can only run on straight out side by
        // side, and off a part turned 45 degrees not even that on a routing grid; spread to `spread` x the pitch they
        // can go any way.  Pin k from the middle shifts k (spread - 1) pitches sideways on a 45-degree leg that ends
        // on one common line, H out from the pads; the outer pins turn first, so the legs nest.
        std::set<std::string> fanned;

        if( spread > 1 && ringJobs.size() > 1 )
        {
            double pitch = INF;

            for( size_t i = 1; i < row.pads.size(); i++ )
                pitch = std::min( pitch, tc( *row.pads[i] ) - tc( *row.pads[i - 1] ) );

            const double mid = ( tc( *row.pads[0] ) + tc( *row.pads.back() ) ) / 2, step = ( spread - 1 ) * pitch;
            auto         shift = [&]( const FanJob& j ) { return jsRound( ( tc( *j.pad ) - mid ) / pitch * 2 ) / 2 * step; };
            double       mx = -INF;

            for( const FanJobP& j : ringJobs )
                mx = std::max( mx, std::fabs( shift( *j ) ) );

            const double H = geo.R[0] + mx;
            auto         lvl = [&]( double d ) { return 1 + ( d - geo.R[0] ) / geo.rs; };
            // the outer pins first: an inner pin's leg must nest inside theirs, and a pin not laid yet only objects
            // to a leg that heads across its exit
            std::vector<FanJobP> outer = ringJobs;
            jsSort( outer.begin(), outer.end(), [&]( const FanJobP& a, const FanJobP& b )
                              { return std::fabs( tc( *b->pad ) - mid ) - std::fabs( tc( *a->pad ) - mid ) < 0; } );

            for( const FanJobP& jp : outer )
            {
                const FanJob& j = *jp;
                const double  s = shift( j ), turn = H - std::fabs( s );
                const Pt      p1 = at( j.pad->p, geo.n, turn ), end = at( j.pad->p, geo.n, H, geo.t, s );
                SegList       segs;

                if( std::fabs( s ) < 1e-6 )
                {
                    segs.push_back( { j.pad->p, end } );
                }
                else
                {
                    segs.push_back( { j.pad->p, p1 } );
                    segs.push_back( { p1, end } );
                }

                EscapeP o = std::make_shared<Escape>();
                o->pad = j.pad; o->net = j.net; o->isVia = false; o->segs = segs; o->w = j.w; o->end = end; o->n = geo.n;
                o->lane = Lane{ tc( *j.pad ), tc( *j.pad ) + s, lvl( turn ), lvl( H ), j.w, j.clr, true };
                o->cost = turn + std::fabs( s ) * M_SQRT2; o->a = 0; o->b = 0; o->d = jsSign( s ); o->seq = 0;

                if( laneOK( *o->lane, lanes( j.pad->name ), geo.rs ) && !check( j, *o ) )
                {
                    put( o );
                    fanned.insert( j.pad->name );
                }
            }
        }

        // pass 1: the straight stub to the first ring, in pad order
        std::vector<FanJobP> failed;

        for( const FanJobP& j : ringJobs )
        {
            if( fanned.count( j->pad->name ) )
                continue;

            auto [o, why] = tryRing( *j, { { 1, 1, 0 } } );

            if( o )
            {
                put( o );
            }
            else
            {
                j->blocker = why && !why->empty() ? why : std::nullopt;
                failed.push_back( j );
            }
        }

        // pass 2: pads without a straight exit try a leg, towards the partner first
        auto lean = [&]( const FanJob& j ) -> double
        {
            const Pt     v{ j.partner[0] - j.pad->p[0], j.partner[1] - j.pad->p[1] };
            const double fwd = dot( v, geo.n ), lat = dot( v, geo.t );
            return std::fabs( lat ) < geo.rs || std::fabs( lat ) <= 0.41421356 * std::max( fwd, 0.0 ) + 1e-9 ? 0 : lat > 0 ? 1 : -1;
        };

        std::vector<FanJobP> stuck;

        for( const FanJobP& j : failed )
        {
            const double l = lean( *j );
            const double d0 = l ? l : 1;
            std::vector<std::array<double, 3>> cands;

            for( double d : { d0, -d0 } )
            {
                cands.push_back( { 1, 2, d } );
                cands.push_back( { 1, 3, d } );
                cands.push_back( { 2, 3, d } );
            }

            auto [o, why] = tryRing( *j, cands );

            if( o )
            {
                put( o );
            }
            else
            {
                OptStr b = orStr( j->blocker, why );
                j->blocker = b && !b->empty() ? b : std::nullopt;
                stuck.push_back( j );
            }
        }

        // pass 3: a pad whose partner is off to one side leans its slot that way where a lane is free; the pad
        // nearest the end of the row the fan heads to goes first, so the others nest inside it
        std::vector<std::pair<FanJobP, double>> neg, pos;

        for( const FanJobP& j : ringJobs )
        {
            EscapeP* e = book.get( j->pad->name );

            if( e && !( *e )->isVia && ( *e )->lane->b == 1 )
            {
                const double l = lean( *j );

                if( l < 0 )
                    neg.push_back( { j, l } );
                else if( l > 0 )
                    pos.push_back( { j, l } );
            }
        }

        jsSort( neg.begin(), neg.end(), [&]( const auto& x, const auto& y ) { return tc( *x.first->pad ) - tc( *y.first->pad ) < 0; } );
        jsSort( pos.begin(), pos.end(), [&]( const auto& x, const auto& y ) { return tc( *y.first->pad ) - tc( *x.first->pad ) < 0; } );
        neg.insert( neg.end(), pos.begin(), pos.end() );

        for( const auto& [j, d] : neg )
        {
            auto [o, why] = tryRing( *j, { { 1, 3, d }, { 2, 3, d }, { 1, 2, d } } );

            if( o )
                put( o );
        }

        // the last resort for a pad the ring cannot serve: a via
        std::vector<FanJobP> late;

        for( const FanJobP& j : stuck )
        {
            if( !j->offLayer )
                late.push_back( j );
        }

        const std::set<std::string> got = viaSmall( late, viaEscape( late, row, geo, jobs, book, ctx, put ), row, geo, jobs, book, ctx, put );

        for( const FanJobP& j : stuck )
        {
            if( !book.has( j->pad->name ) && !got.count( j->pad->name ) )
            {
                const std::string        bk = j->blocker ? *j->blocker : std::string();
                std::vector<std::string> bl;

                if( !bk.empty() && bk != "lane taken" && bk != "dead end" )
                    bl.push_back( bk );

                boxed.push_back( { j->pad->name, j->net,
                                   j->blocker && bk == "lane taken" ? "every lane out is another pin's"
                                   : j->blocker && bk == "dead end" ? "no way on past the escape"
                                                                    : "no legal escape",
                                   bl } );
            }
        }
    }

    FanResult res;

    for( auto& [name, e] : book )
        res.escapes.push_back( e );

    res.boxed = boxed;
    return res;
}

} // namespace AR
} // namespace ANALYSIS
