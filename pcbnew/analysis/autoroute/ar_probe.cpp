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

// router/probe.ts, line for line: the path search, a line-probe router (Mikami and Tabuchi's line search, on eight
// directions and several layers).  It is not a maze router and keeps no priority queue of cells: both ends shoot
// straight rays as far as they go; every cell of a ray spawns rays that turn 45 or 90 degrees (or change layer
// through a via) one level later; the search widens level by level (a level is a corner) until rays from the two
// ends meet.  Every meeting is a complete candidate route with the fewest corners; the trained cost picks among the
// candidates of the simplest levels.  Routes never turn back on themselves: a ray only spawns turns of at most 90.

#include "ar_grid.h"

namespace ANALYSIS
{
namespace AR
{

thread_local Work work;

double costOf( const Features& f, const Weights& W )
{
    return ( f.length + f.plane ) * W.length + f.vias * W.via + f.b45 * W.bend45 + f.b90 * W.bend90 + f.wrong * W.wrongDir;
}

int dirOf( int dx, int dy )
{
    const int sx = dx > 0 ? 1 : dx < 0 ? -1 : 0, sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;

    for( int d = 0; d < 8; d++ )
    {
        if( DX[d] == sx && DY[d] == sy )
            return d;
    }

    return 0;
}

Features featuresOf( const Grid& G, const std::vector<Node>& nodes, const std::vector<double>& pref )
{
    Features f;
    int      prev = -1;

    for( size_t i = 0; i + 1 < nodes.size(); i++ )
    {
        const Node& a = nodes[i];
        const Node& b = nodes[i + 1];

        if( a.l != b.l )
        {
            if( !G.thru[a.iy * G.W + a.ix] )
                f.vias++;

            prev = -1;
            continue;
        }

        const int dx = b.ix - a.ix, dy = b.iy - a.iy;

        if( !dx && !dy )
            continue;

        const bool   diag = dx != 0 && dy != 0;
        const double len = std::max( std::abs( dx ), std::abs( dy ) ) * G.g * ( diag ? M_SQRT2 : 1 );
        const int    dir = dirOf( dx, dy );
        f.length += len;
        const double p = (size_t) a.l < pref.size() ? pref[a.l] : 0;
        double       lc = 1;

        if( !G.layerCost.empty() )
            lc = (size_t) a.l < G.layerCost.size() && G.layerCost[a.l] ? G.layerCost[a.l] : 1;

        if( lc != 1 )   // a mm across a plane counts more: it cuts the plane
        {
            f.plane = f.plane + len * ( lc - 1 );
            f.hasPlane = true;
        }

        f.wrong += diag ? len * std::fabs( p ) / 2 : dy == 0 ? len * std::max( 0.0, -p ) : len * std::max( 0.0, p );

        if( prev >= 0 && dir != prev )
        {
            int d = std::abs( dir - prev );
            d = std::min( d, 8 - d );

            if( d == 1 )
                f.b45++;
            else
                f.b90 += d - 1;
        }

        prev = dir;
    }

    return f;
}

std::optional<ProbeResult> probe( const ProbeInput& inp )
{
    const Grid&                 G = *inp.G;
    const std::vector<U16>&     maps = *inp.maps;
    const std::vector<U16>&     vmaps = *inp.vmaps;
    const Win&                  win = inp.win;
    const Weights&              W = inp.W;
    const std::vector<uint8_t>& RT = inp.routable ? *inp.routable : G.routable;
    const int ww = win.x1 - win.x0 + 1, wh = win.y1 - win.y0 + 1, n = ww * wh, L = (int) G.layers.size();

    if( ww <= 0 || wh <= 0 )
        return std::nullopt;

    auto inWin = [&]( const Terminal& t ) { return t.ix >= win.x0 && t.ix <= win.x1 && t.iy >= win.y0 && t.iy <= win.y1; };

    if( !inWin( inp.src ) || ( inp.tgt && !inWin( *inp.tgt ) ) )
        return std::nullopt;

    std::vector<U8>               seen[2];
    std::vector<std::vector<int>> own[2];
    std::vector<U8>               term( L );

    for( int l = 0; l < L; l++ )
    {
        for( int s = 0; s < 2; s++ )
        {
            seen[s].push_back( RT[l] ? U8( n, 0 ) : U8() );
            own[s].push_back( RT[l] ? std::vector<int>( n, -1 ) : std::vector<int>() );
        }
    }

    bool hasTerm = false;

    for( const Node& t : inp.term )
    {
        if( !RT[t.l] || t.ix < win.x0 || t.ix > win.x1 || t.iy < win.y0 || t.iy > win.y1 )
            continue;

        if( term[t.l].empty() )
            term[t.l].assign( n, 0 );

        term[t.l][( t.iy - win.y0 ) * ww + ( t.ix - win.x0 )] = 1;
        hasTerm = true;
    }

    if( !inp.tgt && !hasTerm )
        return std::nullopt;

    U8               viaCache( n, 0 );
    std::vector<int> rl, rd, rs, rn, rp, rv, rside;
    std::vector<std::vector<int>> buckets[2];
    double steps = 0;
    int    meets = 0;
    std::optional<ProbeResult> best;
    double bestCorners = INF;
    int    nRoutable = 0;

    for( uint8_t r : RT )
        nRoutable += r ? 1 : 0;

    const bool   multi = nRoutable > 1;
    const double maxVias = inp.maxVias;
    const int    viaLevel = std::max( 1.0, jsRound( W.viaLevel ) );
    const U8*    blk = inp.block;

    auto toNode = [&]( int li, int l ) -> Node { return { win.x0 + li % ww, win.y0 + li / ww, l }; };

    auto chain = [&]( int id, int li ) -> std::vector<Node>
    {
        std::vector<Node> out{ toNode( li, rl[id] ) };
        int               last = li, r = id;

        while( r >= 0 )
        {
            if( rs[r] != last )
            {
                out.push_back( toNode( rs[r], rl[r] ) );
                last = rs[r];
            }

            const int p = rp[r];

            if( p >= 0 && rl[p] != rl[r] )
                out.push_back( toNode( rs[r], rl[p] ) );

            r = p;
        }

        return out;
    };

    auto consider = [&]( std::vector<Node> nodes, int corners, bool onTerm )
    {
        const Features feat = featuresOf( G, nodes, inp.pref );
        meets++;

        if( feat.vias > maxVias )
            return;

        const double cost = costOf( feat, W ) + ( inp.extra ? inp.extra( nodes ) : 0 );

        if( inp.collect && inp.collect->size() < 4000 )
            inp.collect->push_back( feat );

        if( corners < bestCorners )
            bestCorners = corners;

        if( !best || cost < best->cost )
        {
            ProbeResult r;
            r.nodes = std::move( nodes ); r.feat = feat; r.cost = cost; r.corners = corners; r.onTerm = onTerm; r.steps = steps;
            best = std::move( r );
        }
    };

    auto meet = [&]( int sId, int li, int tId )
    {
        if( meets > 20000 )
            return;

        const int ds = rd[sId], dt = rd[tId];
        int       turn = 0;

        if( ds >= 0 && dt >= 0 )
        {
            const int rev = ( dt + 4 ) & 7;
            int       d = std::abs( ds - rev );
            d = std::min( d, 8 - d );

            if( d > 2 )
                return;

            turn = d ? 1 : 0;
        }

        std::vector<Node> a = chain( sId, li );
        std::reverse( a.begin(), a.end() );
        const std::vector<Node> b = chain( tId, li );
        a.insert( a.end(), b.begin() + 1, b.end() );
        consider( std::move( a ), rv[sId] + rv[tId] + turn, false );
    };

    auto meetTerm = [&]( int sId, int li )
    {
        if( meets <= 20000 )
        {
            std::vector<Node> a = chain( sId, li );
            std::reverse( a.begin(), a.end() );
            consider( std::move( a ), rv[sId], true );
        }
    };

    auto bucket = [&]( int side, int level ) -> std::vector<int>&
    {
        if( (int) buckets[side].size() <= level )
            buckets[side].resize( level + 1 );

        return buckets[side][level];
    };

    auto addRay = [&]( int side, int l, int d, int sx, int sy, int startLi, int parent, int level )
    {
        const U16&        m = maps[l];
        U8&               sn = seen[side][l];
        std::vector<int>& ow = own[side][l];
        std::vector<int>& oo = own[1 - side][l];
        const U8*         tm = side == 0 && !term[l].empty() ? &term[l] : nullptr;
        const uint8_t     bit = 1 << d;
        int               x = sx + DX[d], y = sy + DY[d];

        if( x < 0 || y < 0 || x >= ww || y >= wh || m[( y + win.y0 ) * G.W + x + win.x0]
            || ( blk && ( *blk )[( y + win.y0 ) * G.W + x + win.x0] ) || ( sn[y * ww + x] & bit ) )
        {
            steps++;
            return;
        }

        const int id = (int) rl.size();
        int       len = 0, lastMeet = -2;
        const int dx = DX[d], dy = DY[d], dl = dy * ww + dx, dg = dy * G.W + dx;
        rl.push_back( l ); rd.push_back( d ); rs.push_back( startLi ); rn.push_back( 0 ); rp.push_back( parent );
        rv.push_back( level ); rside.push_back( side );
        int li = y * ww + x, gi = ( y + win.y0 ) * G.W + x + win.x0;

        while( x >= 0 && y >= 0 && x < ww && y < wh )
        {
            if( m[gi] || ( blk && ( *blk )[gi] ) || ( sn[li] & bit ) )
                break;

            sn[li] |= bit;

            if( ow[li] < 0 )
                ow[li] = id;

            const int o = oo[li];

            if( o >= 0 && o != lastMeet )
            {
                lastMeet = o;

                if( side == 0 )
                    meet( id, li, o );
                else
                    meet( o, li, id );
            }

            if( tm && ( *tm )[li] )
                meetTerm( id, li );

            len++; x += dx; y += dy; li += dl; gi += dg;
        }

        steps += len + 1;
        rn[id] = len;
        bucket( side, level ).push_back( id );
    };

    // A point the route may leave in any direction: an end of the connection, or the far side of a via.
    auto hub = [&]( int side, int l, int x, int y, int parent, int level )
    {
        const int li = y * ww + x, id = (int) rl.size();
        rl.push_back( l ); rd.push_back( -1 ); rs.push_back( li ); rn.push_back( 0 ); rp.push_back( parent );
        rv.push_back( level ); rside.push_back( side );

        if( own[side][l][li] < 0 )
            own[side][l][li] = id;

        const int o = own[1 - side][l][li];

        if( o >= 0 )
        {
            if( side == 0 )
                meet( id, li, o );
            else
                meet( o, li, id );
        }

        if( side == 0 && !term[l].empty() && term[l][li] )
            meetTerm( id, li );

        U8& sn = seen[side][l];

        for( int d = 0; d < 8; d++ )
        {
            if( !( sn[li] & ( 1 << d ) ) )
            {
                sn[li] |= 1 << d;
                addRay( side, l, d, x, y, li, id, level );
            }
        }
    };

    auto viaOk = [&]( int li, int x, int y ) -> bool
    {
        uint8_t v = viaCache[li];

        if( !v )
        {
            v = viaFits( G, vmaps, ( y + win.y0 ) * G.W + x + win.x0 ) ? 1 : 2;
            viaCache[li] = v;
        }

        return v == 1;
    };

    static const int TURNS[4] = { 1, 7, 2, 6 };

    auto expand = [&]( int id )
    {
        const int side = rside[id], l = rl[id], d = rd[id], lvl = rv[id];
        const int s = rs[id];
        int       x = s % ww, y = s / ww;
        const int cnt = rn[id];

        for( int i = 0; i < cnt; i++ )
        {
            x += DX[d]; y += DY[d];
            const int li = y * ww + x;

            for( int t : TURNS )
            {
                const int     d2 = ( d + t ) & 7;
                const uint8_t bit = 1 << d2;

                if( !( seen[side][l][li] & bit ) )
                {
                    seen[side][l][li] |= bit;
                    addRay( side, l, d2, x, y, li, id, lvl + 1 );
                }
            }

            if( !multi )
                continue;

            const int  gi = ( y + win.y0 ) * G.W + x + win.x0;
            const bool free = G.thru[gi] != 0;

            if( !free && !( inp.allowVias && viaOk( li, x, y ) ) )
                continue;

            for( int l2 = 0; l2 < L; l2++ )
            {
                if( l2 != l && RT[l2] && !maps[l2][gi] && seen[side][l2][li] != 255 )
                    hub( side, l2, x, y, id, lvl + ( free ? 1 : viaLevel ) );
            }
        }
    };

    // level 0: the two ends
    auto start = [&]( int side, const Terminal& t )
    {
        for( int l : t.layers )
        {
            if( RT[l] )
                hub( side, l, t.ix - win.x0, t.iy - win.y0, -1, 0 );
        }
    };

    if( inp.tgt )
        start( 1, *inp.tgt );

    start( 0, inp.src );

    for( int k = 0; k < 64; k++ )
    {
        if( best && bestCorners <= k + 1 - W.extraLevels )
            break;

        if( steps > inp.maxSteps )
            break;

        bool any = false;

        for( int side = 0; side < 2; side++ )
        {
            if( (int) buckets[side].size() <= k || buckets[side][k].empty() )
                continue;

            // the bucket may grow other levels' lists (and so move this one) while it is walked
            for( size_t i = 0; i < buckets[side][k].size(); i++ )
            {
                expand( buckets[side][k][i] );

                if( steps > inp.maxSteps )
                    break;
            }

            any = true;
        }

        if( !any )
        {
            bool more = false;

            for( int side = 0; side < 2; side++ )
            {
                for( size_t j = k + 1; j < buckets[side].size(); j++ )
                {
                    if( !buckets[side][j].empty() )
                        more = true;
                }
            }

            if( !more )
                break;
        }
    }

    if( best )
        best->steps = steps;

    work.steps += steps;
    return best;
}

} // namespace AR
} // namespace ANALYSIS
