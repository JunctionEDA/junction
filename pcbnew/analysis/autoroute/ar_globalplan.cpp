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

// router/globalplan.ts line for line: global routing on a tile graph with negotiated congestion (PathFinder),
// forced-crossing detection and a Viterbi layer assignment.  Ported there from Copper's router v2
// (github.com/claynicholson/copper-kicad-mcp, MIT licence).  See the TypeScript for the reasoning behind each step.

#include "ar_globalplan.h"

#include <chrono>
#include <unordered_map>
#include <unordered_set>

namespace ANALYSIS
{
namespace AR
{

namespace
{

constexpr double WALL = 8, WALL_VIA = 2;
constexpr double DIR_BIAS = 0.3;
constexpr int    MAX_ITERS = 16, BOX_MARGIN = 8;
constexpr int    MAX_DP_VIAS = 6;
constexpr double TURN_AT_TRAFFIC = 1;
constexpr double MAX_NODES = 60000;
constexpr double MOVED_MM = 1;
constexpr int    GIVEN_CONTEST = 99;

double planNowMs()
{
    return std::chrono::duration<double, std::milli>( std::chrono::steady_clock::now().time_since_epoch() ).count();
}

int jsSignInt( int v )
{
    return v > 0 ? 1 : v < 0 ? -1 : 0;
}

struct ND
{
    int    n = 0;
    double d = 0;
};

struct XRun
{
    double           over = 0;
    std::vector<int> run;
    int              a = 0, b = 0;
};

} // namespace


double tileFor( double minPitch, double w, double h, int layers )
{
    double t = minPitch <= 0.5 + 1e-6 ? 0.5 : 1;

    while( std::max( 1.0, std::ceil( w / t - 1e-9 ) ) * std::max( 1.0, std::ceil( h / t - 1e-9 ) ) * layers > MAX_NODES )
        t *= 2;

    return t;
}


PlanResult globalPlan( const PlanInput& inp, const std::vector<PlanConn>& aConns )
{
    const double t0 = planNowMs();
    const Grid&  G = *inp.G;
    const double g = G.g;
    const int    L = (int) G.layers.size();
    int          nRoutable = 0;

    for( uint8_t r : G.routable )
        nRoutable += r ? 1 : 0;

    const double tmm = inp.tile && *inp.tile ? *inp.tile
                                             : tileFor( inp.minPitch ? *inp.minPitch : INF, G.W * g, G.H * g,
                                                        nRoutable ? nRoutable : L );
    const int    k = std::max( 2, (int) jsRound( tmm / g ) );
    const double T = k * g;
    const int    nx = std::max( 1, (int) std::ceil( (double) G.W / k ) ), ny = std::max( 1, (int) std::ceil( (double) G.H / k ) );
    const int    GT = nx * ny, N = GT * L;
    const double p = inp.pitch;
    const std::vector<uint8_t>& rt = G.routable;
    auto rtAt = [&]( int l ) { return l >= 0 && l < (int) rt.size() && rt[l]; };

    auto layersOf = [&]( const std::vector<int>& ls )
    {
        std::vector<int> out;

        for( int l : ls )
        {
            if( l >= 0 && l < L && rtAt( l ) )
                out.push_back( l );
        }

        if( !out.empty() )
            return out;

        for( int l = 0; l < (int) rt.size(); l++ )
        {
            if( rt[l] )
                out.push_back( l );
        }

        return out;
    };

    // ---- capacities
    std::vector<double> capE( N, 0 ), capN( N, 0 );
    std::vector<int>    capV( GT, 0 );
    auto tracksOf = [&]( int n ) { return n > 0 ? (int) std::floor( ( ( n - 1 ) * g ) / p + 1e-9 ) + 1 : 0; };
    std::vector<std::vector<int>> runs( 2 * (size_t) N );
    auto spanOf = [&]( int code )
    {
        const int r = ( code >> 1 ) % GT, i = code & 1 ? r % nx : r / nx;
        return std::min( code & 1 ? G.W : G.H, ( i + 1 ) * k ) - i * k;
    };

    for( int l = 0; l < L; l++ )
    {
        if( !rtAt( l ) )
            continue;

        const U16& m = ( *inp.maps )[l];

        for( int ty = 0; ty < ny; ty++ )
        {
            for( int tx = 0; tx < nx; tx++ )
            {
                const int s = l * GT + ty * nx + tx;

                for( int side = 0; side < 2; side++ )
                {
                    if( side == 0 ? tx + 1 >= nx : ty + 1 >= ny )
                        continue;

                    const int line = ( side == 0 ? tx + 1 : ty + 1 ) * k;

                    if( line >= ( side == 0 ? G.W : G.H ) )
                        continue;

                    const int a0 = ( side == 0 ? ty : tx ) * k, a1 = std::min( side == 0 ? G.H : G.W, a0 + k );
                    std::vector<int> out;
                    int              st = -1;

                    for( int i = a0; i <= a1; i++ )
                    {
                        const bool fr = i < a1
                                        && ( side == 0 ? !m[i * G.W + line] && !m[i * G.W + line - 1]
                                                       : !m[line * G.W + i] && !m[( line - 1 ) * G.W + i] );

                        if( fr )
                        {
                            if( st < 0 )
                                st = i;
                        }
                        else if( st >= 0 )
                        {
                            out.push_back( st - a0 );
                            out.push_back( i - st );
                            st = -1;
                        }
                    }

                    if( !out.empty() )
                        runs[s * 2 + side] = std::move( out );
                }
            }
        }
    }

    auto piece = [&]( int code, int end, int& cells, bool& whole ) -> bool
    {
        const std::vector<int>& f = runs[code];

        if( f.empty() )
            return false;

        const int span = spanOf( code );
        const int i = end ? (int) f.size() - 2 : 0, a = f[i], n = f[i + 1];

        if( end ? a + n < span : a > 0 )
            return false;

        cells = n;
        whole = a == 0 && a + n >= span;
        return true;
    };

    for( int code = 0; code < 2 * N; code++ )
    {
        const std::vector<int>& f = runs[code];

        if( f.empty() )
            continue;

        const int  s = code >> 1, side = code & 1, r = s % GT, tx = r % nx, ty = r / nx, span = spanOf( code );
        const int  step = ( side ? 1 : nx ) * 2;
        const bool first = side ? tx == 0 : ty == 0, last = side ? tx == nx - 1 : ty == ny - 1;
        int        n = 0;
        double     slack = 0;

        for( size_t i = 0; i < f.size(); i += 2 )
        {
            const int  a = f[i], ln = f[i + 1];
            int        own = tracksOf( ln );
            double     rem = own > 0 ? ( ln - 1 ) * g - ( own - 1 ) * p : 0;
            const bool atLo = a == 0, atHi = a + ln >= span;

            if( atLo != atHi )
            {
                int  oln = 0;
                bool whole = false, got = false, later = false;

                if( atLo && !first )
                {
                    got = piece( code - step, 1, oln, whole );
                    later = true;
                }
                else if( atHi && !last )
                {
                    got = piece( code + step, 0, oln, whole );
                }

                if( got && ( whole || oln > ln || ( oln == ln && later ) ) )
                {
                    own = std::max( 0, tracksOf( ln + oln ) - tracksOf( oln ) );
                    rem = 0;
                }
            }

            n += own;

            if( own > 0 && rem > slack )
                slack = rem;
        }

        ( side ? capN : capE )[s] = n * p + ( n > 0 ? slack : 0 );
    }

    for( const auto& bk : inp.book )
    {
        const int l = (int) bk[0], tx = (int) bk[1], ty = (int) bk[2], side = (int) bk[3];

        if( l < 0 || l >= L || tx < 0 || ty < 0 || tx >= nx || ty >= ny )
            continue;

        const int s = l * GT + ty * nx + tx;
        std::vector<double>& cap = side ? capN : capE;
        cap[s] = std::max( 0.0, cap[s] - bk[4] );
    }

    const double per = std::max( 1.0, ( inp.viaPitch * inp.viaPitch ) / ( g * g ) );

    for( int ty = 0; ty < ny; ty++ )
    {
        for( int tx = 0; tx < nx; tx++ )
        {
            int n = 0;

            for( int iy = ty * k; iy < std::min( G.H, ( ty + 1 ) * k ); iy++ )
            {
                for( int ix = tx * k; ix < std::min( G.W, ( tx + 1 ) * k ); ix++ )
                {
                    const int gi = iy * G.W + ix;

                    if( !( !G.outside.empty() && G.outside[gi] ) && viaFits( G, *inp.vmaps, gi ) )
                        n++;
                }
            }

            capV[ty * nx + tx] = n > 0 ? std::max( 1, (int) std::floor( n / per ) ) : 0;
        }
    }

    // ---- a connection's own pads' borders
    std::unordered_map<int, std::unordered_set<int>> freeOf;
    const double nd = inp.need ? *inp.need : p / 2;
    auto cx = [&]( double x ) { return ( x - G.ox ) / g + 0.5; };
    auto cy = [&]( double y ) { return ( y - G.oy ) / g + 0.5; };
    std::vector<PlanFixed>        fixed = inp.fixed;
    const std::vector<PlanGiven>& given = inp.given;

    {
        std::vector<const PlanConn*> all;

        for( const PlanConn& c : aConns )
            all.push_back( &c );

        for( const PlanFixed& f : fixed )
            all.push_back( &f.conn );

        for( const PlanGiven& q : given )
            all.push_back( &q.conn );

        for( const PlanConn* c : all )
        {
            std::unordered_set<int> set;

            for( const PlanEnd* e : { &c->a, &c->b } )
            {
                if( !e->box )
                    continue;

                const Box&   bx = *e->box;
                const double x0 = cx( bx[0] - nd ), y0 = cy( bx[1] - nd ), x1 = cx( bx[2] + nd ), y1 = cy( bx[3] + nd );
                const std::vector<int> ls = layersOf( e->layers );

                for( int K = std::max( 1, (int) std::ceil( x0 / k ) ); K <= std::min( nx - 1, (int) std::floor( x1 / k ) ); K++ )
                    for( int j = std::max( 0, (int) std::floor( y0 / k ) ); j <= std::min( ny - 1, (int) std::floor( y1 / k ) ); j++ )
                        for( int l : ls )
                            set.insert( ( l * GT + j * nx + K - 1 ) * 2 );

                for( int K = std::max( 1, (int) std::ceil( y0 / k ) ); K <= std::min( ny - 1, (int) std::floor( y1 / k ) ); K++ )
                    for( int i = std::max( 0, (int) std::floor( x0 / k ) ); i <= std::min( nx - 1, (int) std::floor( x1 / k ) ); i++ )
                        for( int l : ls )
                            set.insert( ( l * GT + ( K - 1 ) * nx + i ) * 2 + 1 );
            }

            if( !set.empty() )
                freeOf[c->id] = std::move( set );
        }
    }

    // ---- negotiation state
    std::vector<double> useE( N, 0 ), useN( N, 0 );
    std::vector<int>    useV( GT, 0 );
    std::vector<double> histE( N, 0 ), histN( N, 0 ), histV( GT, 0 ), histX( N, 0 );
    std::vector<double> hT( N, 0 ), vT( N, 0 );
    std::unordered_map<int, JsMap<std::string, ND>> shared;

    auto tileOf0 = [&]( double x, double y ) -> std::array<int, 2>
    {
        return { std::min( nx - 1, std::max( 0, (int) std::floor( ( x - G.ox ) / g / k ) ) ),
                 std::min( ny - 1, std::max( 0, (int) std::floor( ( y - G.oy ) / g / k ) ) ) };
    };
    auto okLayer = [&]( int l ) { return l >= 0 && l < L && rtAt( l ); };

    auto written = [&]( const PlanConn& c, const std::vector<std::array<double, 3>>& pts0 ) -> std::vector<int>
    {
        auto d2 = []( const Pt& a, const std::array<double, 3>& q )
        {
            return ( a[0] - q[0] ) * ( a[0] - q[0] ) + ( a[1] - q[1] ) * ( a[1] - q[1] );
        };
        std::vector<std::array<double, 3>> pts;

        for( const auto& q : pts0 )
        {
            if( okLayer( (int) q[2] ) )
                pts.push_back( q );
        }

        if( pts.empty() )
            return {};

        if( d2( c.a.p, pts[0] ) + d2( c.b.p, pts.back() ) > d2( c.a.p, pts.back() ) + d2( c.b.p, pts[0] ) )
            std::reverse( pts.begin(), pts.end() );

        std::vector<int> out;
        int              cx0 = -1, cy0 = -1, cl = -1;

        auto put = [&]( int tx, int ty, int l )
        {
            if( cl < 0 )
            {
                out.push_back( l * GT + ty * nx + tx );
                cx0 = tx; cy0 = ty; cl = l;
                return;
            }

            if( l != cl )
            {
                out.push_back( l * GT + cy0 * nx + cx0 );
                cl = l;
            }

            while( cx0 != tx || cy0 != ty )
            {
                if( cx0 != tx && ( cy0 == ty || std::abs( tx - cx0 ) >= std::abs( ty - cy0 ) ) )
                    cx0 += jsSignInt( tx - cx0 );
                else
                    cy0 += jsSignInt( ty - cy0 );

                out.push_back( l * GT + cy0 * nx + cx0 );
            }
        };
        auto line = [&]( const Pt& a, const Pt& b, int l )
        {
            const int n = std::max( 1, (int) std::ceil( jsHypot( b[0] - a[0], b[1] - a[1] ) / ( T / 4 ) ) );

            for( int i = 0; i <= n; i++ )
            {
                const auto t = tileOf0( a[0] + ( b[0] - a[0] ) * i / n, a[1] + ( b[1] - a[1] ) * i / n );
                put( t[0], t[1], l );
            }
        };

        const std::vector<int> la = layersOf( c.a.layers ), lb = layersOf( c.b.layers );
        const int              firstL = (int) pts[0][2], lastL = (int) pts.back()[2];
        const auto             ta = tileOf0( c.a.p[0], c.a.p[1] );
        put( ta[0], ta[1], std::find( la.begin(), la.end(), firstL ) != la.end() ? firstL : la[0] );
        line( c.a.p, { pts[0][0], pts[0][1] }, firstL );

        for( size_t i = 0; i + 1 < pts.size(); i++ )
            line( { pts[i][0], pts[i][1] }, { pts[i + 1][0], pts[i + 1][1] }, (int) pts[i][2] );

        line( { pts.back()[0], pts.back()[1] }, c.b.p, lastL );

        if( std::find( lb.begin(), lb.end(), lastL ) == lb.end() )
        {
            const auto tb = tileOf0( c.b.p[0], c.b.p[1] );
            put( tb[0], tb[1], lb[0] );
        }

        return out;
    };

    struct GIVEN_PATH
    {
        std::vector<int> path;
        double           ring;
    };

    JsMap<int, GIVEN_PATH> givenPath;

    for( const PlanGiven& q : given )
    {
        std::vector<int> path = written( q.conn, q.pts );

        if( !path.empty() )
        {
            givenPath.set( q.conn.id, { path, q.ring ? *q.ring : 0.5 } );
            fixed.push_back( { q.conn, path } );
        }
    }

    std::vector<PlanConn> conns;

    for( const PlanConn& c : aConns )
    {
        if( !givenPath.has( c.id ) )
            conns.push_back( c );
    }

    JsMap<int, std::vector<int>>            paths;
    std::unordered_map<int, const PlanConn*> byId;

    for( const PlanConn& c : conns )
        byId[c.id] = &c;

    for( const PlanFixed& f : fixed )
        byId[f.conn.id] = &f.conn;

    bool   anyX = false;
    double pres = 0;
    int    margin = BOX_MARGIN;

    auto tileOf = [&]( const Pt& q )
    {
        const int tx = std::min( nx - 1, std::max( 0, (int) std::floor( ( q[0] - G.ox ) / g / k ) ) );
        const int ty = std::min( ny - 1, std::max( 0, (int) std::floor( ( q[1] - G.oy ) / g / k ) ) );
        return ty * nx + tx;
    };
    auto netOn = [&]( int code, const std::string& net )
    {
        auto it = shared.find( code );

        if( it == shared.end() )
            return false;

        const ND* e = it->second.get( net );
        return e && e->n > 0;
    };
    auto freeHas = [&]( int id, int code )
    {
        auto it = freeOf.find( id );
        return it != freeOf.end() && it->second.count( code );
    };

    auto apply = [&]( const PlanConn& c, const std::vector<int>& path, int sign )
    {
        int  pd = 0;
        auto frIt = freeOf.find( c.id );
        const std::unordered_set<int>* fr = frIt == freeOf.end() ? nullptr : &frIt->second;

        for( size_t i = 0; i + 1 < path.size(); i++ )
        {
            const int a = path[i], b = path[i + 1];
            int       st = b - a;
            const int lo = std::min( a, b ), df = std::abs( st );

            if( df >= GT )
            {
                useV[lo % GT] += sign;
                st = 0;
            }
            else
            {
                const bool vert = df == nx && ( ( a % GT ) % nx ) == ( ( b % GT ) % nx );
                const int  code = lo * 2 + ( vert ? 1 : 0 );

                if( fr && fr->count( code ) )
                {
                    if( st == pd )
                        ( vert ? vT : hT )[a] += sign * c.demand;

                    pd = st;
                    continue;
                }

                JsMap<std::string, ND>& m = shared[code];
                ND*                     ep = m.get( c.net );
                ND                      tmp{ 0, c.demand };
                ND&                     e = ep ? *ep : tmp;

                if( sign > 0 )
                {
                    if( !e.n )
                    {
                        e.d = c.demand;
                        ( vert ? useN : useE )[lo] += e.d;
                    }

                    e.n++;

                    if( !ep )
                        m.set( c.net, e );
                }
                else
                {
                    e.n--;

                    if( !e.n )
                    {
                        ( vert ? useN : useE )[lo] -= e.d;
                        m.erase( c.net );
                    }
                }

                if( st == pd )
                    ( vert ? vT : hT )[a] += sign * c.demand;
            }

            pd = st;
        }
    };

    auto ecost = [&]( int l, int ra, int rb, const PlanConn& c, double pr ) -> double
    {
        const int    lo = ra < rb ? ra : rb;
        const bool   vert = std::abs( rb - ra ) == nx && ( ra % nx ) == ( rb % nx );
        const int    s = l * GT + lo, code = s * 2 + ( vert ? 1 : 0 );
        const bool   own = freeHas( c.id, code );
        const double cap = ( vert ? capN[s] : capE[s] ) + ( own ? c.demand : 0 ), use = vert ? useN[s] : useE[s];
        const double hist = vert ? histN[s] : histE[s];
        const double pf = l < (int) inp.pref.size() ? inp.pref[l] : 0;
        const double against = vert ? std::max( 0.0, pf ) : std::max( 0.0, -pf );
        double       cost = T * ( 1 + DIR_BIAS * against ) * ( 1 + hist + ( cap <= 0 && !own ? WALL : 0 ) );
        const double o = netOn( code, c.net ) ? use - cap : use + c.demand - cap;

        if( pr && o > 0 )
            cost *= 1 + pr * o / p;

        const int sa = l * GT + ra, sb = l * GT + rb;

        if( pr )
        {
            const std::vector<double>& other = vert ? hT : vT;
            const double               x = ( other[sa] + other[sb] ) / 2;

            if( x > 0 )
                cost *= 1 + pr * std::min( x, c.demand ) / p;
        }

        if( anyX )
            cost *= 1 + histX[sa] + histX[sb];

        return cost;
    };
    auto vcost = [&]( int r, double pr ) -> double
    {
        double    v = inp.viaMm * ( 1 + histV[r] + ( capV[r] <= 0 ? WALL_VIA : 0 ) );
        const int o = useV[r] + 1 - capV[r];

        if( pr && o > 0 )
            v *= 1 + pr * o;

        return v;
    };

    // ---- Dijkstra over the tile graph
    std::vector<double> dist( N, 0 );
    std::vector<int>    prev( N, 0 ), seen( N, 0 );
    int                 gen = 0;
    std::vector<double> hk;
    std::vector<int>    hn;

    auto hpush = [&]( double key, int n )
    {
        size_t i = hk.size();
        hk.push_back( key );
        hn.push_back( n );

        while( i > 0 )
        {
            const size_t j = ( i - 1 ) >> 1;

            if( hk[j] <= key )
                break;

            hk[i] = hk[j];
            hn[i] = hn[j];
            i = j;
        }

        hk[i] = key;
        hn[i] = n;
    };
    auto hpop = [&]() -> int
    {
        const int    top = hn[0];
        const double lk = hk.back();
        const int    ln = hn.back();
        hk.pop_back();
        hn.pop_back();
        const size_t n = hk.size();

        if( n )
        {
            size_t i = 0;

            for( ;; )
            {
                size_t j = 2 * i + 1;

                if( j >= n )
                    break;

                if( j + 1 < n && hk[j + 1] < hk[j] )
                    j++;

                if( hk[j] >= lk )
                    break;

                hk[i] = hk[j];
                hn[i] = hn[j];
                i = j;
            }

            hk[i] = lk;
            hn[i] = ln;
        }

        return top;
    };

    auto search = [&]( const PlanConn& c, double pr, const std::array<int, 4>* box ) -> std::optional<std::vector<int>>
    {
        gen++;
        hk.clear();
        hn.clear();
        const int               ra = tileOf( c.a.p ), rb = tileOf( c.b.p );
        std::unordered_set<int> tgt;

        for( int l : layersOf( c.b.layers ) )
            tgt.insert( l * GT + rb );

        for( int l : layersOf( c.a.layers ) )
        {
            const int n = l * GT + ra;
            seen[n] = gen;
            dist[n] = 0;
            prev[n] = -1;
            hpush( 0, n );
        }

        auto relax = [&]( int n, int m, double w )
        {
            if( w == INF )
                return;

            const double d = dist[n] + w;

            if( seen[m] != gen || d < dist[m] - 1e-12 )
            {
                seen[m] = gen;
                dist[m] = d;
                prev[m] = n;
                hpush( d, m );
            }
        };

        while( !hk.empty() )
        {
            const double key = hk[0];
            const int    n = hpop();

            if( key > dist[n] + 1e-12 )
                continue;

            if( tgt.count( n ) )
            {
                std::vector<int> out;

                for( int x = n; x >= 0; x = prev[x] )
                    out.push_back( x );

                std::reverse( out.begin(), out.end() );
                return out;
            }

            const int l = n / GT, r = n - l * GT, tx = r % nx, ty = r / nx;
            auto      inBox = [&]( int x, int y )
            {
                return x >= 0 && y >= 0 && x < nx && y < ny
                       && ( !box || ( x >= ( *box )[0] && x <= ( *box )[2] && y >= ( *box )[1] && y <= ( *box )[3] ) );
            };

            if( inBox( tx + 1, ty ) )
                relax( n, n + 1, ecost( l, r, r + 1, c, pr ) );

            if( inBox( tx - 1, ty ) )
                relax( n, n - 1, ecost( l, r, r - 1, c, pr ) );

            if( inBox( tx, ty + 1 ) )
                relax( n, n + nx, ecost( l, r, r + nx, c, pr ) );

            if( inBox( tx, ty - 1 ) )
                relax( n, n - nx, ecost( l, r, r - nx, c, pr ) );

            for( int l2 = 0; l2 < L; l2++ )
            {
                if( l2 != l && rtAt( l2 ) )
                    relax( n, l2 * GT + r, vcost( r, pr ) );
            }
        }

        return std::nullopt;
    };

    auto route = [&]( const PlanConn& c, double pr ) -> bool
    {
        const int ra = tileOf( c.a.p ), rb = tileOf( c.b.p );
        const std::array<int, 4> box{ std::min( ra % nx, rb % nx ) - margin, std::min( ra / nx, rb / nx ) - margin,
                                      std::max( ra % nx, rb % nx ) + margin, std::max( ra / nx, rb / nx ) + margin };
        std::optional<std::vector<int>> path = search( c, pr, &box );

        if( !path )
            path = search( c, pr, nullptr );

        if( !path )
            return false;

        paths.set( c.id, *path );
        apply( c, *path, 1 );
        return true;
    };
    auto rip = [&]( const PlanConn& c )
    {
        if( const std::vector<int>* q = paths.get( c.id ) )
        {
            const std::vector<int> copy = *q;
            apply( c, copy, -1 );
            paths.erase( c.id );
        }
    };

    // ---- forced same-layer crossings
    auto crossings = [&]( std::optional<int> only ) -> std::vector<XRun>
    {
        JsMap<int, std::vector<int>> occ;
        std::unordered_set<int>      mineSet;

        if( only )
        {
            if( const std::vector<int>* q = paths.get( *only ) )
                mineSet.insert( q->begin(), q->end() );
        }

        for( const auto& [id, q] : paths )
        {
            for( int n : q )
            {
                if( only && !mineSet.count( n ) )
                    continue;

                if( !occ.has( n ) )
                    occ.set( n, {} );

                std::vector<int>& l = occ.at( n );

                if( l.empty() || l.back() != id )
                    l.push_back( id );
            }
        }

        JsMap<int64_t, std::vector<int>> pairs;

        for( const auto& [n, ids] : occ )
        {
            if( ids.size() < 2 )
                continue;

            for( size_t i = 0; i < ids.size(); i++ )
            {
                for( size_t j = i + 1; j < ids.size(); j++ )
                {
                    const int x = std::min( ids[i], ids[j] ), y = std::max( ids[i], ids[j] );

                    if( byId.at( x )->net == byId.at( y )->net || ( only && x != *only && y != *only ) )
                        continue;

                    const int64_t key = ( (int64_t) x << 32 ) | (uint32_t) y;

                    if( !pairs.has( key ) )
                        pairs.set( key, {} );

                    pairs.at( key ).push_back( n );
                }
            }
        }

        std::vector<XRun> out;
        std::unordered_map<int, std::unordered_map<int, int>> pos;
        auto posOf = [&]( int id ) -> std::unordered_map<int, int>&
        {
            auto it = pos.find( id );

            if( it != pos.end() )
                return it->second;

            std::unordered_map<int, int>& m = pos[id];
            const std::vector<int>&       q = *paths.get( id );

            for( size_t i = 0; i < q.size(); i++ )
                m[q[i]] = (int) i;

            return m;
        };
        auto xy = [&]( int n ) -> std::array<int, 2>
        {
            const int r = n % GT;
            return { r % nx, r / nx };
        };

        for( const auto& [key, nodes] : pairs )
        {
            const int               ip = (int) ( key >> 32 ), iq = (int) ( key & 0xffffffff );
            const std::vector<int>& P = *paths.get( ip );
            const std::vector<int>& Q = *paths.get( iq );
            std::unordered_map<int, int>& pp = posOf( ip );
            std::unordered_map<int, int>& pq = posOf( iq );
            auto pqGet = [&]( int n ) -> std::optional<int>
            {
                auto it = pq.find( n );
                return it == pq.end() ? std::nullopt : std::optional<int>( it->second );
            };
            std::vector<int> common;

            for( int n : nodes )
                common.push_back( pp.at( n ) );

            std::stable_sort( common.begin(), common.end() );

            for( size_t kk = 0; kk < common.size(); )
            {
                const int i = common[kk];
                int       j = i;

                while( kk + 1 < common.size() && common[kk + 1] == j + 1 && std::abs( P[j + 1] - P[j] ) < GT )
                {
                    const std::optional<int> u = pqGet( P[j + 1] ), v = pqGet( P[j] );

                    if( !u || !v || std::abs( *u - *v ) != 1 )
                        break;

                    j++;
                    kk++;
                }

                kk++;

                if( i == 0 || j == (int) P.size() - 1 )
                    continue;

                const int a = P[i - 1], b = P[j + 1], t0n = P[i], tm = P[j];

                if( std::abs( t0n - a ) >= GT || std::abs( b - tm ) >= GT )
                    continue;

                const int qi = *pqGet( t0n ), qj = *pqGet( tm );
                int       ci, di;

                if( i == j )
                {
                    ci = qi - 1;
                    di = qi + 1;
                }
                else
                {
                    const int dq = qj > qi ? 1 : -1;
                    ci = qi - dq;
                    di = qj + dq;
                }

                if( ci < 0 || di < 0 || ci >= (int) Q.size() || di >= (int) Q.size() )
                    continue;

                const int cc = Q[ci], dd = Q[di];

                if( std::abs( cc - t0n ) >= GT || std::abs( dd - tm ) >= GT || cc == a || dd == b )
                    continue;

                const auto A = xy( a ), B = xy( b ), X0 = xy( t0n ), XM = xy( tm ), X1 = xy( P[i + 1] ), XL = xy( P[j - 1] ),
                           C = xy( cc ), D = xy( dd );
                double ux = ( X0[0] - A[0] ) + ( X1[0] - X0[0] ), uy = ( X0[1] - A[1] ) + ( X1[1] - X0[1] );
                const double s0 = ux * ( C[1] - X0[1] ) - uy * ( C[0] - X0[0] );
                ux = ( XM[0] - XL[0] ) + ( B[0] - XM[0] );
                uy = ( XM[1] - XL[1] ) + ( B[1] - XM[1] );
                const double sm = ux * ( D[1] - XM[1] ) - uy * ( D[0] - XM[0] );

                if( s0 * sm < 0 )
                {
                    XRun x;
                    x.over = std::min( byId.at( ip )->demand, byId.at( iq )->demand );
                    x.run.assign( P.begin() + i, P.begin() + j + 1 );
                    x.a = ip;
                    x.b = iq;
                    out.push_back( std::move( x ) );
                }
            }
        }

        return out;
    };

    const double pv = inp.viaPitch;

    struct OV
    {
        double                              tot = 0;
        std::vector<std::pair<double, int>> edges, cols;
        std::vector<XRun>                   xruns;
    };

    auto overflow = [&]() -> OV
    {
        OV o;

        for( int s = 0; s < N; s++ )
        {
            if( useE[s] > 1e-9 )
            {
                const double x = useE[s] - capE[s];

                if( x > 1e-6 ) { o.tot += x; o.edges.push_back( { x, s * 2 } ); }
            }

            if( useN[s] > 1e-9 )
            {
                const double x = useN[s] - capN[s];

                if( x > 1e-6 ) { o.tot += x; o.edges.push_back( { x, s * 2 + 1 } ); }
            }
        }

        for( int r = 0; r < GT; r++ )
        {
            if( useV[r] > 0 )
            {
                const int x = useV[r] - capV[r];

                if( x > 0 ) { o.tot += x * pv; o.cols.push_back( { (double) x, r } ); }
            }
        }

        o.xruns = crossings( std::nullopt );

        for( const XRun& x : o.xruns )
            o.tot += x.over;

        return o;
    };
    auto wire = [&]()
    {
        double w = 0;

        for( const auto& [id, q] : paths )
        {
            for( size_t i = 0; i + 1 < q.size(); i++ )
                w += std::abs( q[i + 1] - q[i] ) >= GT ? inp.viaMm : T;
        }

        return w;
    };
    auto codesOf = [&]( const std::vector<int>& q )
    {
        std::vector<int> out;

        for( size_t i = 0; i + 1 < q.size(); i++ )
        {
            const int a = q[i], b = q[i + 1], lo = std::min( a, b ), df = std::abs( b - a );

            if( df >= GT )
                out.push_back( -1 - ( lo % GT ) );
            else
                out.push_back( lo * 2 + ( df == nx && ( a % nx ) == ( b % nx ) ? 1 : 0 ) );
        }

        return out;
    };

    // ---- negotiation
    const int    maxIters = std::max( 1, inp.iters && *inp.iters ? (int) *inp.iters : MAX_ITERS );
    const double maxMs = inp.maxMs && *inp.maxMs ? *inp.maxMs : 8000;
    std::unordered_set<int> mine;

    for( const PlanConn& c : conns )
        mine.insert( c.id );

    for( const PlanFixed& f : fixed )
    {
        if( !mine.count( f.conn.id ) && !f.path.empty() )
        {
            paths.set( f.conn.id, f.path );
            apply( f.conn, f.path, 1 );
        }
    }

    for( const PlanConn& c : conns )
        route( c, 0 );

    const JsMap<int, std::vector<int>> direct = paths;
    std::unordered_map<int, int>       contest;
    OV                                 ov = overflow();
    const double                       firstOv = ov.tot;

    struct BEST
    {
        double                       tot, wire;
        JsMap<int, std::vector<int>> paths;
    };

    BEST best{ ov.tot, wire(), paths };
    int  its = 1;

    for( int it = 0; ov.tot > 1e-6 && its < maxIters && planNowMs() - t0 < maxMs; it++ )
    {
        pres = 0.5 * jsPow( 1.5, it );
        margin = BOX_MARGIN + 2 * ( it + 1 );
        std::unordered_set<int> hot;

        for( const auto& [o, code] : ov.edges )
        {
            hot.insert( code );
            const int s = code >> 1;

            if( code & 1 )
                histN[s] += o / p;
            else
                histE[s] += o / p;
        }

        for( const auto& [o, r] : ov.cols )
        {
            histV[r] += o;
            hot.insert( -1 - r );
        }

        std::unordered_set<int> hotx;

        for( const XRun& x : ov.xruns )
        {
            for( int n : x.run )
                histX[n] += x.over / p;

            hotx.insert( x.a );
            hotx.insert( x.b );
            anyX = true;
        }

        std::vector<const PlanConn*> redo;

        for( const PlanConn& c : conns )
        {
            const std::vector<int>* q = paths.get( c.id );

            if( !q )
            {
                redo.push_back( &c );
                continue;
            }

            bool hit = hotx.count( c.id ) > 0;

            if( !hit )
            {
                for( int x : codesOf( *q ) )
                {
                    if( hot.count( x ) && !freeHas( c.id, x ) )
                    {
                        hit = true;
                        break;
                    }
                }
            }

            if( hit )
                redo.push_back( &c );
        }

        if( redo.empty() )
            break;

        for( const PlanConn* c : redo )
            contest[c->id]++;

        for( const PlanConn* c : redo )
        {
            std::optional<std::vector<int>> old;

            if( const std::vector<int>* q = paths.get( c->id ) )
                old = *q;

            rip( *c );

            if( !route( *c, pres ) && old )
            {
                paths.set( c->id, *old );
                apply( *c, *old, 1 );
            }

            if( planNowMs() - t0 > maxMs )
                break;
        }

        its++;
        ov = overflow();
        const double w = wire();

        if( ov.tot < best.tot - 1e-9 || ( std::abs( ov.tot - best.tot ) <= 1e-9 && w < best.wire ) )
            best = { ov.tot, w, paths };
    }

    for( const PlanConn& c : conns )
        rip( c );

    for( const auto& [id, q] : best.paths )
    {
        if( mine.count( id ) )
        {
            paths.set( id, q );
            apply( *byId.at( id ), q, 1 );
        }
    }

    // ---- layer assignment
    std::vector<int> lays;

    for( int l = 0; l < (int) rt.size(); l++ )
    {
        if( rt[l] )
            lays.push_back( l );
    }

    auto assign = [&]( const PlanConn& c, const std::vector<int>& cols, const std::vector<int>& start,
                       const std::vector<int>& end ) -> std::optional<std::vector<int>>
    {
        const int           n = (int) cols.size(), VM = MAX_DP_VIAS, S = L * ( VM + 1 );
        std::vector<double> cur( S, INF );

        for( int l : start )
            cur[l * ( VM + 1 )] = 0;

        std::vector<std::vector<int>> back;

        for( int i = 0; i < n; i++ )
        {
            const int           r = cols[i];
            std::vector<double> here( S, INF );
            std::vector<int>    from( S, -1 );
            const bool turn = i > 0 && i < n - 1 && ( cols[i] - cols[i - 1] ) != ( cols[i + 1] - cols[i] );

            for( int st = 0; st < S; st++ )
            {
                if( cur[st] == INF )
                    continue;

                const int l = st / ( VM + 1 );
                double    gc = cur[st];

                if( turn && hT[l * GT + r] + vT[l * GT + r] > 1e-6 )
                    gc += inp.viaMm * TURN_AT_TRAFFIC;

                if( gc < here[st] )
                {
                    here[st] = gc;
                    from[st] = st;
                }
            }

            const double vc = vcost( r, pres );

            for( int st = 0; st < S; st++ )
            {
                if( cur[st] == INF )
                    continue;

                const int l = st / ( VM + 1 ), v = st % ( VM + 1 );

                if( v >= VM )
                    continue;

                for( int l2 : ( i < n - 1 ? lays : end ) )
                {
                    if( l2 == l )
                        continue;

                    const int    s2 = l2 * ( VM + 1 ) + v + 1;
                    const double gc = cur[st] + vc;

                    if( gc < here[s2] - 1e-12 )
                    {
                        here[s2] = gc;
                        from[s2] = st + S;
                    }
                }
            }

            back.push_back( from );

            if( i == n - 1 )
            {
                cur = here;
                break;
            }

            std::vector<double> nxt( S, INF );
            bool                any = false;

            for( int st = 0; st < S; st++ )
            {
                if( here[st] == INF )
                    continue;

                const int    l = st / ( VM + 1 );
                const double e = ecost( l, r, cols[i + 1], c, pres );

                if( e == INF )
                    continue;

                nxt[st] = here[st] + e;
                any = true;
            }

            if( !any )
                return std::nullopt;

            cur = nxt;
        }

        int bs = -1;

        for( int st = 0; st < S; st++ )
        {
            if( cur[st] < INF && std::find( end.begin(), end.end(), st / ( VM + 1 ) ) != end.end()
                && ( bs < 0 || cur[st] < cur[bs] ) )
                bs = st;
        }

        if( bs < 0 )
            return std::nullopt;

        std::vector<std::vector<int>> out;
        int                           st = bs;

        for( int i = n - 1; i >= 0; i-- )
        {
            const int f = back[i][st];
            const int l = st / ( VM + 1 );

            if( f >= S )
            {
                const int l0 = ( f - S ) / ( VM + 1 );
                out.push_back( { l0 * GT + cols[i], l * GT + cols[i] } );
                st = f - S;
            }
            else
            {
                out.push_back( { l * GT + cols[i] } );
                st = f < 0 ? st : f;
            }
        }

        std::reverse( out.begin(), out.end() );
        std::vector<int> flat;

        for( const auto& v : out )
            flat.insert( flat.end(), v.begin(), v.end() );

        return flat;
    };

    auto overAt = [&]( const std::vector<const std::vector<int>*>& qs )
    {
        double      tot = 0;
        JsSet<int>  codes;

        for( const std::vector<int>* q : qs )
        {
            for( int code : codesOf( *q ) )
                codes.add( code );
        }

        for( int code : codes )
        {
            if( code < 0 )
            {
                const int r = -1 - code, o = useV[r] - capV[r];

                if( o > 0 )
                    tot += o * pv;
            }
            else
            {
                const int    s = code >> 1;
                const double o = code & 1 ? useN[s] - capN[s] : useE[s] - capE[s];

                if( o > 1e-6 )
                    tot += o;
            }
        }

        return tot;
    };
    auto crossOf = [&]( int id )
    {
        double s = 0;

        for( const XRun& x : crossings( id ) )
            s += x.over;

        return s;
    };

    int relayered = 0;

    for( const PlanConn& c : conns )
    {
        const std::vector<int>* qp = paths.get( c.id );

        if( !qp || qp->size() < 2 )
            continue;

        const std::vector<int> q = *qp;
        std::vector<int>       cols;

        for( int n : q )
        {
            const int r = n % GT;

            if( cols.empty() || cols.back() != r )
                cols.push_back( r );
        }

        const std::vector<int> start = layersOf( c.a.layers ), end = layersOf( c.b.layers );
        apply( c, q, -1 );
        const std::optional<std::vector<int>> nq = assign( c, cols, start, end );
        apply( c, q, 1 );

        if( !nq || *nq == q )
            continue;

        const double before = overAt( { &q, &*nq } ) + crossOf( c.id );
        apply( c, q, -1 );
        apply( c, *nq, 1 );
        paths.set( c.id, *nq );

        if( overAt( { &q, &*nq } ) + crossOf( c.id ) > before + 1e-9 )
        {
            apply( c, *nq, -1 );
            apply( c, q, 1 );
            paths.set( c.id, q );
        }
        else
        {
            relayered++;
        }
    }

    // ---- corridors
    ov = overflow();
    std::unordered_map<int, double> overOf;

    for( const XRun& x : ov.xruns )
    {
        overOf[x.a] += x.over;
        overOf[x.b] += x.over;
    }

    PlanResult res;
    int        nMoved = 0, nContested = 0;
    const int  R = std::max( 1, (int) std::ceil( MOVED_MM / T - 1e-9 ) );
    U8         nearT( GT, 0 );

    auto fillRange = []( auto& v, int from, int to, auto val )
    {
        for( int i = std::max( 0, from ); i < std::min( (int) v.size(), to ); i++ )
            v[i] = val;
    };

    auto corridorOf = [&]( const std::vector<int>& q, int Rr, Corridor& cor )
    {
        cor.tiles.assign( GT, 0 );
        cor.layer.assign( GT, -2 );
        cor.vias = 0;

        for( size_t i = 0; i < q.size(); i++ )
        {
            const int r = q[i] % GT, l = q[i] / GT, tx = r % nx, ty = r / nx;

            for( int y = std::max( 0, ty - Rr ); y <= std::min( ny - 1, ty + Rr ); y++ )
                fillRange( cor.tiles, y * nx + std::max( 0, tx - Rr ), y * nx + std::min( nx - 1, tx + Rr ) + 1, (uint8_t) 1 );

            if( i > 0 && q[i - 1] % GT == r )
                cor.vias++;

            cor.layer[r] = cor.layer[r] == -2 || cor.layer[r] == l ? (int8_t) l : (int8_t) -1;
        }

        for( int r = 0; r < GT; r++ )
        {
            if( cor.layer[r] == -2 )
                cor.layer[r] = -1;
        }
    };

    for( const PlanConn& c : conns )
    {
        const std::vector<int>* qp = paths.get( c.id );

        if( !qp )
            continue;

        const std::vector<int>& q = *qp;
        const std::vector<int>* dp = direct.get( c.id );
        const std::vector<int>& d = dp ? *dp : q;
        std::fill( nearT.begin(), nearT.end(), 0 );

        for( int n : d )
        {
            const int r = n % GT, tx = r % nx, ty = r / nx;

            for( int y = std::max( 0, ty - R ); y <= std::min( ny - 1, ty + R ); y++ )
                fillRange( nearT, y * nx + std::max( 0, tx - R ), y * nx + std::min( nx - 1, tx + R ) + 1, (uint8_t) 1 );
        }

        bool moved = false;

        for( int n : q )
        {
            if( !nearT[n % GT] )
            {
                moved = true;
                break;
            }
        }

        Corridor cor;
        corridorOf( q, R, cor );
        const double over = ( overOf.count( c.id ) ? overOf[c.id] : 0 ) + overAt( { &q } );
        const int    fought = ( contest.count( c.id ) ? contest[c.id] : 0 ) + ( over > 1e-6 ? 1 : 0 );

        if( moved )
            nMoved++;

        if( fought )
            nContested++;

        cor.overflow = over;
        cor.path = q;
        cor.moved = moved;
        cor.contest = fought;
        res.corridors.set( c.id, std::move( cor ) );
    }

    for( const auto& [id, gp] : givenPath )
    {
        if( mine.count( id ) )
            continue;

        const int Rg = std::max( 0, (int) std::ceil( gp.ring / T - 1e-9 ) );
        Corridor  cor;
        corridorOf( gp.path, Rg, cor );
        cor.overflow = ( overOf.count( id ) ? overOf[id] : 0 ) + overAt( { &gp.path } );
        cor.path = gp.path;
        cor.moved = true;
        cor.contest = GIVEN_CONTEST;
        cor.given = true;
        res.corridors.set( id, std::move( cor ) );
    }

    for( const auto& [o, code] : ov.edges )
    {
        const int s0 = code >> 1, side = code & 1, l = s0 / GT, r = s0 % GT;
        Hot       h;
        h.l = l; h.tx = r % nx; h.ty = r / nx; h.side = side; h.over = o;
        auto it = shared.find( code );

        if( it != shared.end() )
        {
            for( const auto& [net, e] : it->second )
                h.nets.push_back( net );
        }

        res.hot.push_back( std::move( h ) );
    }

    for( const auto& [o, r] : ov.cols )
    {
        Hot h;
        h.l = -1; h.tx = r % nx; h.ty = r / nx; h.side = -1; h.over = o;
        res.hot.push_back( std::move( h ) );
    }

    jsSort( res.hot.begin(), res.hot.end(), []( const Hot& a, const Hot& b ) { return b.over - a.over < 0; } );

    res.k = k;
    res.T = T;
    res.nx = nx;
    res.ny = ny;
    res.iterations = its;
    res.overflowFirst = firstOv;
    res.overflow = ov.tot;
    res.crossings = (int) ov.xruns.size();
    res.relayered = relayered;
    res.moved = nMoved;
    res.contested = nContested;
    res.ms = planNowMs() - t0;
    return res;
}

} // namespace AR
} // namespace ANALYSIS
