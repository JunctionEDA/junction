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

/**
 * The coupling of two tracks side by side (the web editor's sim/si-coupling.ts): the potential of their cross-section
 * solved on a grid (red-black SOR) with one track at 1 V and the other at 0, and with both at 1 V, once in the
 * dielectric and once in air.  The Maxwell capacitance matrices give Cm/C, the air one (L = mu0 eps0 C_air^-1) Lm/L,
 * and from those the backward coefficient Kb = (Lm/L + Cm/C) / 4 and the forward one Kf = (Cm/C - Lm/L) / 2.
 */

#include "si_topology.h"
#include "si_common.h"

#include <cmath>
#include <map>
#include <mutex>
#include <tuple>
#include <vector>

namespace ANALYSIS
{

static double energy( const TRACE& tr, double w, double s, double res, double va, double vb, bool withDielectric )
{
    double t = tr.t;
    bool   strip = tr.stripline;
    // y down: the tracks' top face at y = -t, their bottom at 0; the plane under them at h
    double hDown = tr.h;
    double hUp = strip ? std::max( tr.h, tr.b - t - tr.h ) : 0;
    double half = s / 2 + w + std::max( 0.5, 4 * tr.h );
    double top = strip ? -t - hUp : -t - std::max( 0.4, 3 * tr.h );
    int    nx = (int) JsRound( ( 2 * half ) / res ) + 1, ny = (int) JsRound( ( hDown - top ) / res ) + 1;

    std::vector<double>  V( (size_t) nx * ny, 0.0 ), eps( (size_t) nx * ny, 0.0 );
    std::vector<uint8_t> fixed( (size_t) nx * ny, 0 );
    auto                 X = [&]( int i ) { return -half + i * res; };
    auto                 Y = [&]( int j ) { return top + j * res; };
    double               ww = std::max( w, 1.01 * res );
    double               xa0 = -s / 2 - ww, xa1 = -s / 2, xb0 = s / 2, xb1 = s / 2 + ww;

    for( int j = 0; j < ny; j++ )
    {
        double y = Y( j );
        bool   inDiel = strip ? true : y >= -1e-9;

        for( int i = 0; i < nx; i++ )
        {
            size_t id = (size_t) j * nx + i;
            double x = X( i );
            eps[id] = withDielectric && inDiel ? tr.er : 1;

            if( j == ny - 1 || ( strip && j == 0 ) )
            {
                fixed[id] = 1;
                V[id] = 0;
                continue;
            }

            if( i == 0 || i == nx - 1 || j == 0 )
            {
                fixed[id] = 1;
                V[id] = 0;
                continue;
            }

            // at least one row of the grid, however thin the copper
            if( y >= -std::max( t, 1.01 * res ) - 1e-9 && y <= 1e-9 )
            {
                if( x >= xa0 - 1e-9 && x <= xa1 + 1e-9 )
                {
                    fixed[id] = 1;
                    V[id] = va;
                    continue;
                }

                if( x >= xb0 - 1e-9 && x <= xb1 + 1e-9 )
                {
                    fixed[id] = 1;
                    V[id] = vb;
                    continue;
                }
            }
        }
    }

    double om = 2 / ( 1 + std::sin( M_PI / std::max( nx, ny ) ) );

    for( int it = 0; it < 4000; it++ )
    {
        double delta = 0;

        for( int colour = 0; colour < 2; colour++ )
        {
            for( int j = 1; j < ny - 1; j++ )
            {
                for( int i = 1 + ( ( j + colour ) & 1 ); i < nx - 1; i += 2 )
                {
                    size_t id = (size_t) j * nx + i;

                    if( fixed[id] )
                        continue;

                    double e0 = eps[id];
                    double ew = ( e0 + eps[id - 1] ) / 2, ee = ( e0 + eps[id + 1] ) / 2;
                    double en = ( e0 + eps[id - nx] ) / 2, es = ( e0 + eps[id + nx] ) / 2;
                    double nv = ( ew * V[id - 1] + ee * V[id + 1] + en * V[id - nx] + es * V[id + nx] )
                                / ( ew + ee + en + es );
                    double d = om * ( nv - V[id] );
                    V[id] += d;

                    if( std::abs( d ) > delta )
                        delta = std::abs( d );
                }
            }
        }

        if( delta < 1e-4 )
            break;
    }

    double e = 0;

    for( int j = 0; j < ny - 1; j++ )
    {
        for( int i = 0; i < nx - 1; i++ )
        {
            size_t id = (size_t) j * nx + i;
            double gx = V[id + 1] - V[id], gy = V[id + nx] - V[id];
            e += eps[id] * ( gx * gx + gy * gy );
        }
    }

    return e;
}


COUPLING Coupling( const TRACE& tr, double w, double s )
{
    // geometries within 10 um of width and 25 um of gap share a solve
    w = JsRound( w * 100 ) / 100;
    s = std::max( 0.02, JsRound( s * 40 ) / 40 );

    using KEY = std::tuple<bool, double, double, double, double, double, double>;
    static std::map<KEY, COUPLING> cache;
    static std::mutex              lock;
    KEY                            key{ tr.stripline, tr.h, tr.b, tr.t, tr.er, w, s };

    {
        std::lock_guard<std::mutex> g( lock );
        auto                        it = cache.find( key );

        if( it != cache.end() )
            return it->second;
    }

    // a fifth of the smallest feature, coarser when the grid would pass 40 000 cells
    double res = std::max( 0.006, std::min( 0.03, std::min( { w, s, tr.h } ) / 5 ) );
    double span = ( s + 2 * w + 2 * std::max( 0.5, 4 * tr.h ) )
                  * ( tr.stripline ? tr.b : tr.h + tr.t + std::max( 0.4, 3 * tr.h ) );

    while( span / ( res * res ) > 12000 )
        res *= 1.2;

    auto ratio = [&]( bool diel )
    {
        double e10 = energy( tr, w, s, res, 1, 0, diel ), e11 = energy( tr, w, s, res, 1, 1, diel );
        // e10 = C11, e11 = 2 C11 + 2 C12 (Maxwell, C12 < 0): -C12 / C11
        double c12 = ( e11 - 2 * e10 ) / 2;
        double r = -c12 / e10;
        return std::isfinite( r ) ? std::max( 0.0, std::min( 0.95, r ) ) : 0.0;
    };

    double   cm = ratio( true ), lm = ratio( false );
    COUPLING out{ ( lm + cm ) / 4, ( cm - lm ) / 2, cm, lm };

    std::lock_guard<std::mutex> g( lock );

    if( cache.size() > 500 )
        cache.clear();

    cache[key] = out;
    return out;
}

} // namespace ANALYSIS
