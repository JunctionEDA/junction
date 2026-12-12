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

// router/ripcut.ts, line for line (see ar_ripcut.h for where it comes from).

#include "ar_ripcut.h"

#include <set>

namespace ANALYSIS
{
namespace AR
{

namespace
{

const double SHAPE_PIECE = 1.5;

/// Grid cells (window-local) within `grow` of a shape.
template <typename OUT_FN>
void cells( const Grid& G, const Win& win, const Shape& s, double grow, OUT_FN out )
{
    const int ww = win.x1 - win.x0 + 1;

    auto one = [&]( const std::function<double( double, double )>& gap, const Box& bb )
    {
        const int x0 = std::max( (double) win.x0, std::ceil( ( bb[0] - grow - G.ox ) / G.g ) ),
                  x1 = std::min( (double) win.x1, std::floor( ( bb[2] + grow - G.ox ) / G.g ) );
        const int y0 = std::max( (double) win.y0, std::ceil( ( bb[1] - grow - G.oy ) / G.g ) ),
                  y1 = std::min( (double) win.y1, std::floor( ( bb[3] + grow - G.oy ) / G.g ) );

        for( int iy = y0; iy <= y1; iy++ )
        {
            const double y = G.oy + iy * G.g;

            for( int ix = x0; ix <= x1; ix++ )
            {
                if( gap( G.ox + ix * G.g, y ) <= grow )
                    out( ( iy - win.y0 ) * ww + ix - win.x0 );
            }
        }
    };

    auto seg = [&]( const Pt& a, const Pt& b, double r )
    {
        const double len = jsHypot( b[0] - a[0], b[1] - a[1] );
        const int    n = std::max( 1, (int) std::ceil( len / SHAPE_PIECE ) );

        for( int i = 0; i < n; i++ )
        {
            const Pt     p{ a[0] + ( b[0] - a[0] ) * i / n, a[1] + ( b[1] - a[1] ) * i / n },
                         q{ a[0] + ( b[0] - a[0] ) * ( i + 1 ) / n, a[1] + ( b[1] - a[1] ) * ( i + 1 ) / n };
            const double dx = q[0] - p[0], dy = q[1] - p[1], l2 = dx * dx + dy * dy;

            one( [&]( double x, double y )
                 {
                     double t = l2 ? ( ( x - p[0] ) * dx + ( y - p[1] ) * dy ) / l2 : 0;
                     t = t < 0 ? 0 : t > 1 ? 1 : t;
                     return std::max( 0.0, jsHypot( x - p[0] - t * dx, y - p[1] - t * dy ) - r );
                 },
                 { std::min( p[0], q[0] ) - r, std::min( p[1], q[1] ) - r, std::max( p[0], q[0] ) + r, std::max( p[1], q[1] ) + r } );
        }
    };

    if( s.t == Shape::CIRCLE )
    {
        one( [&]( double x, double y ) { return std::max( 0.0, jsHypot( x - s.x, y - s.y ) - s.r ); },
             { s.x - s.r, s.y - s.r, s.x + s.r, s.y + s.r } );
    }
    else if( s.t == Shape::SEG )
    {
        seg( s.a, s.b, s.r );
    }
    else if( s.t == Shape::PATH )
    {
        for( size_t i = 0; i + 1 < s.pts.size(); i++ )
            seg( s.pts[i], s.pts[i + 1], s.r );
    }
}

/// Who owns each cell: -1 nobody, k >= 0 that route, k <= -2 the list lists[-2 - k].
struct Owners
{
    std::vector<int>              own;
    std::vector<std::vector<int>> lists;

    explicit Owners( size_t n ) : own( n, -1 ) {}

    void add( int k, int id )
    {
        const int o = own[k];

        if( o == id )
            return;

        if( o == -1 )
        {
            own[k] = id;
            return;
        }

        if( o >= 0 )
        {
            own[k] = -2 - (int) lists.size();
            lists.push_back( { o, id } );
            return;
        }

        std::vector<int>& l = lists[-2 - o];

        if( std::find( l.begin(), l.end(), id ) == l.end() )
            l.push_back( id );
    }

    std::vector<int> at( int k ) const
    {
        const int o = own[k];
        return o == -1 ? std::vector<int>() : o >= 0 ? std::vector<int>{ o } : lists[-2 - o];
    }
};

/// A binary heap of (cost, node) on plain arrays.
struct Heap
{
    std::vector<double> k;
    std::vector<int>    v;

    size_t size() const { return k.size(); }

    void push( double key, int val )
    {
        size_t i = k.size();
        k.push_back( key );
        v.push_back( val );

        while( i > 0 )
        {
            const size_t p = ( i - 1 ) >> 1;

            if( k[p] <= key )
                break;

            k[i] = k[p];
            v[i] = v[p];
            i = p;
        }

        k[i] = key;
        v[i] = val;
    }

    std::pair<double, int> pop()
    {
        const std::pair<double, int> top{ k[0], v[0] };
        const double                 lk = k.back();
        const int                    lv = v.back();
        k.pop_back();
        v.pop_back();
        const size_t n = k.size();

        if( n )
        {
            size_t i = 0;

            for( ;; )
            {
                size_t c = 2 * i + 1;

                if( c >= n )
                    break;

                if( c + 1 < n && k[c + 1] < k[c] )
                    c++;

                if( k[c] >= lk )
                    break;

                k[i] = k[c];
                v[i] = v[c];
                i = c;
            }

            k[i] = lk;
            v[i] = lv;
        }

        return top;
    }
};

bool has( const std::vector<int>& v, int x )
{
    return std::find( v.begin(), v.end(), x ) != v.end();
}

} // namespace

std::optional<Cut> minCut( const CutInput& inp )
{
    const Grid&                 G = *inp.G;
    const std::vector<U16>&     maps = *inp.maps;
    const std::vector<U16>&     vmaps = *inp.vmaps;
    const Win&                  win = inp.win;
    const std::vector<uint8_t>& RT = inp.routable;
    const int L = (int) G.layers.size();
    const int ww = win.x1 - win.x0 + 1, wh = win.y1 - win.y0 + 1, n = ww * wh;

    if( ww <= 0 || wh <= 0 )
        return std::nullopt;

    // the routes' copper, per layer for tracks and over every layer for a via
    std::vector<Owners> own;

    for( int l = 0; l < L; l++ )
        own.emplace_back( RT[l] ? n : 0 );

    Owners vown( inp.allowVias ? n : 0 );
    std::unordered_map<int, double> price;

    auto bbOf = [&]( const Shape& s, Box& bb ) -> bool
    {
        if( s.t == Shape::CIRCLE )
        {
            bb = { s.x - s.r, s.y - s.r, s.x + s.r, s.y + s.r };
            return true;
        }

        if( s.t == Shape::SEG )
        {
            bb = { std::min( s.a[0], s.b[0] ) - s.r, std::min( s.a[1], s.b[1] ) - s.r, std::max( s.a[0], s.b[0] ) + s.r,
                   std::max( s.a[1], s.b[1] ) + s.r };
            return true;
        }

        return false;
    };

    const double wx0 = G.ox + win.x0 * G.g, wy0 = G.oy + win.y0 * G.g, wx1 = G.ox + win.x1 * G.g, wy1 = G.oy + win.y1 * G.g;

    for( const CutRoute& r : inp.routes )
    {
        price[r.id] = r.price;

        for( const ObstacleP& o : r.shapes )
        {
            const double gt = inp.grow( *o ), gv = inp.vgrow( *o );
            Box          bb;
            const bool   hasBb = bbOf( *o->shape, bb );
            const double m = std::max( gt, gv );

            if( hasBb && ( bb[0] - m > wx1 || bb[2] + m < wx0 || bb[1] - m > wy1 || bb[3] + m < wy0 ) )
                continue;

            for( int l : o->layers )
            {
                if( RT[l] )
                    cells( G, win, *o->shape, gt, [&]( int k ) { own[l].add( k, r.id ); } );
            }

            if( inp.allowVias )
                cells( G, win, *o->shape, gv, [&]( int k ) { vown.add( k, r.id ); } );
        }
    }

    auto P = [&]( int id ) -> double
    {
        auto it = price.find( id );
        return it == price.end() ? INF : it->second;
    };

    // What entering cell b (owners ob) from a cell with owners oa costs; infinity through a wall.
    auto charge = [&]( const std::vector<int>& ob, const std::vector<int>& oa ) -> double
    {
        double c = 0;

        for( int x : ob )
        {
            if( !has( oa, x ) )
                c += P( x );
        }

        return c;
    };

    const int           N = L * n;
    std::vector<double> dist( N, INF );
    std::vector<int>    from( N, -1 );
    U8                  goal( N, 0 );
    int                 goals = 0;

    auto local = [&]( const Node& p ) -> int
    {
        return p.ix >= win.x0 && p.ix <= win.x1 && p.iy >= win.y0 && p.iy <= win.y1 && RT[p.l]
                       ? p.l * n + ( p.iy - win.y0 ) * ww + p.ix - win.x0
                       : -1;
    };

    for( const Node& p : inp.dst )
    {
        const int k = local( p );

        if( k >= 0 )
        {
            goal[k] = 1;
            goals++;
        }
    }

    if( !goals )
        return std::nullopt;

    Heap heap;

    for( const Node& p : inp.src )
    {
        const int k = local( p );

        if( k < 0 )
            continue;

        const double c = charge( own[p.l].at( k - p.l * n ), {} );

        if( c < dist[k] )
        {
            dist[k] = c;
            heap.push( c, k );
        }
    }

    const double D[2] = { G.g, G.g * M_SQRT2 };
    double       steps = 0;
    int          end = -1;
    const double max = inp.maxSteps ? inp.maxSteps : 4e6;

    while( heap.size() )
    {
        const auto [d, k] = heap.pop();

        if( d > dist[k] )
            continue;

        steps++;

        if( goal[k] )
        {
            end = k;
            break;
        }

        if( steps > max )
            break;

        const int l = k / n, li = k - l * n, x = li % ww, y = li / ww;
        const U16&             m = maps[l];
        const Owners&          ow = own[l];
        const std::vector<int> oa = ow.at( li );

        for( int dd = 0; dd < 8; dd++ )
        {
            const int nx = x + DX[dd], ny = y + DY[dd];

            if( nx < 0 || ny < 0 || nx >= ww || ny >= wh )
                continue;

            const int nli = ny * ww + nx;

            if( m[( ny + win.y0 ) * G.W + nx + win.x0] )
                continue;

            const double c = d + D[dd & 1] + ( ow.own[nli] == -1 ? 0 : charge( ow.at( nli ), oa ) );
            const int    nk = l * n + nli;

            if( c < dist[nk] )
            {
                dist[nk] = c;
                from[nk] = k;
                heap.push( c, nk );
            }
        }

        if( inp.allowVias )
        {
            const int  gi = ( y + win.y0 ) * G.W + x + win.x0;
            const bool thru = G.thru[gi] != 0;

            if( !thru && !viaFits( G, vmaps, gi ) )
                continue;

            const double     vc = thru ? 0 : inp.viaMm + charge( vown.at( li ), oa );
            std::vector<int> oav = oa;

            if( !thru )
            {
                const std::vector<int> vo = vown.at( li );
                oav.insert( oav.end(), vo.begin(), vo.end() );
            }

            for( int l2 = 0; l2 < L; l2++ )
            {
                if( l2 == l || !RT[l2] || maps[l2][gi] )
                    continue;

                const double c = d + vc + charge( own[l2].at( li ), oav );
                const int    nk = l2 * n + li;

                if( c < dist[nk] )
                {
                    dist[nk] = c;
                    from[nk] = k;
                    heap.push( c, nk );
                }
            }
        }
    }

    work.steps += steps * 4;

    if( end < 0 || !std::isfinite( dist[end] ) )
        return std::nullopt;

    std::set<int> hit;
    double        length = 0;
    int           vias = 0;

    for( int k = end; k >= 0; k = from[k] )
    {
        const int l = k / n, li = k - l * n;

        for( int x : own[l].at( li ) )
            hit.insert( x );

        const int p = from[k];

        if( p < 0 )
            break;

        const int pl = p / n, pli = p - pl * n;

        if( pl != l )
        {
            const int gi = ( li / ww ) * G.W + win.y0 * G.W + ( li % ww ) + win.x0;

            if( !G.thru[gi] )
            {
                vias++;

                for( int x : vown.at( li ) )
                    hit.insert( x );
            }
        }
        else
        {
            length += pli % ww != li % ww && pli / ww != li / ww ? D[1] : D[0];
        }
    }

    Cut cut;
    cut.victims.assign( hit.begin(), hit.end() );
    double total = 0;

    for( int v : cut.victims )
        total += P( v );

    cut.price = total;
    cut.length = length;
    cut.vias = vias;
    cut.steps = steps;
    return cut;
}

} // namespace AR
} // namespace ANALYSIS
