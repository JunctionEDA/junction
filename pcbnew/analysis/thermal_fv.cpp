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

#include "thermal_fv.h"

#include <algorithm>
#include <cmath>
#include <memory>
#include <stdexcept>

namespace ANALYSIS
{
namespace FV
{

void MODEL::Allocate()
{
    size_t n = (size_t) std::max( 0, Cells() );
    kx.assign( n, 0.f );
    ky.assign( n, 0.f );
    kz.assign( n, 0.f );
    q.assign( n, 0.0 );
    group.assign( n, 0 );

    if( groups.empty() )
        groups.push_back( SURFACE_GROUP() );
}


double NaturalH( double aRise, double aLength, int aFacing )
{
    double dT = std::max( 0.5, std::fabs( aRise ) );
    double L = std::max( 1e-3, aLength );

    // a face below the ambient convects like the opposite face of a hot one
    if( aRise < 0 )
        aFacing = -aFacing;

    double c = aFacing > 0 ? 1.32 : aFacing < 0 ? 0.59 : 1.42;
    return c * std::pow( dT / L, 0.25 );
}


double ForcedH( double aSpeed, double aLength )
{
    if( !( aSpeed > 0 ) )
        return 0;

    return 3.9 * std::sqrt( aSpeed / std::max( 1e-3, aLength ) );
}


double RadiationH( double aEmissivity, double aSurfC, double aAmbientC )
{
    double ts = aSurfC + 273.15, ta = aAmbientC + 273.15;
    return aEmissivity * SIGMA * ( ts * ts + ta * ta ) * ( ts + ta );
}


SOLVER::SOLVER( const MODEL& aModel ) : m( aModel )
{
    const int nx = m.nx(), ny = m.ny(), nz = m.nz();
    const int n = m.Cells();

    if( nx < 1 || ny < 1 || nz < 1 || (int) m.kx.size() != n || (int) m.q.size() != n )
        throw std::runtime_error( "thermal model: the grid and the cell arrays do not agree" );

    // unknowns column by column (z fastest): the stiff couplings through thin foils sit next to each other,
    // which is what the incomplete factorisation preconditions best
    m_id.assign( n, -1 );

    for( int j = 0; j < ny; j++ )
    {
        for( int i = 0; i < nx; i++ )
        {
            for( int k = 0; k < nz; k++ )
            {
                int c = m.At( i, j, k );

                if( m.Solid( c ) )
                {
                    m_id[c] = (int) m_cell.size();
                    m_cell.push_back( c );
                }
            }
        }
    }

    const int U = (int) m_cell.size();

    if( !U )
        throw std::runtime_error( "thermal model: nothing solid" );

    // links by cell and face, so those faces do not also lose heat to the air
    std::vector<uint8_t>          linked( (size_t) n * 6, 0 );

    for( const FACE_LINK& l : m.links )
    {
        if( l.cell >= 0 && l.cell < n && l.dir >= 0 && l.dir < 6 )
            linked[(size_t) l.cell * 6 + l.dir] = 1;
    }

    auto width = [&]( int axis, int idx ) -> double
    {
        const std::vector<double>& e = axis == 0 ? m.x : axis == 1 ? m.y : m.z;
        return e[idx + 1] - e[idx];
    };

    auto kOf = [&]( int c, int axis ) -> double
    {
        return axis == 0 ? m.kx[c] : axis == 1 ? m.ky[c] : m.kz[c];
    };

    m_rs.assign( U + 1, 0 );
    m_diagAt.assign( U, 0 );
    m_baseDiag.assign( U, 0 );

    struct NB
    {
        int    col;
        double g;
    };

    std::vector<NB> nb;
    nb.reserve( 6 );

    for( int r = 0; r < U; r++ )
    {
        int c = m_cell[r];
        int i = c % nx, j = ( c / nx ) % ny, k = c / ( nx * ny );
        int ijk[3] = { i, j, k };
        int dims[3] = { nx, ny, nz };
        double w[3] = { width( 0, i ), width( 1, j ), width( 2, k ) };
        nb.clear();
        double d = 0;

        for( int dir = 0; dir < 6; dir++ )
        {
            int axis = dir / 2, sgn = dir % 2 ? 1 : -1;
            double area = w[( axis + 1 ) % 3] * w[( axis + 2 ) % 3];
            double halfR = w[axis] / 2 / ( kOf( c, axis ) * area );
            int    o = ijk[axis] + sgn;
            int    oc = -1;

            if( o >= 0 && o < dims[axis] )
            {
                int t[3] = { i, j, k };
                t[axis] = o;
                oc = m.At( t[0], t[1], t[2] );

                if( !m.Solid( oc ) )
                    oc = -1;
            }

            if( oc >= 0 )
            {
                double ow = width( axis, o );
                double oR = ow / 2 / ( kOf( oc, axis ) * area );
                double g = 1.0 / ( halfR + oR );
                nb.push_back( { m_id[oc], g } );
                d += g;
            }
            else if( !linked[(size_t) c * 6 + dir] )
            {
                int gi = m.group[c];

                if( gi < 0 || gi >= (int) m.groups.size() )
                    gi = 0;

                if( !m.groups.empty() && m.groups[gi].adiabatic )
                    continue;

                m_exposed.push_back( { c, dir, area, halfR, 0.0, gi } );
            }
        }

        std::sort( nb.begin(), nb.end(), []( const NB& a, const NB& b ) { return a.col < b.col; } );
        bool placed = false;

        for( const NB& e : nb )
        {
            if( !placed && e.col > r )
            {
                m_diagAt[r] = (int) m_ci.size();
                m_ci.push_back( r );
                m_cv.push_back( 0 );
                placed = true;
            }

            m_ci.push_back( e.col );
            m_cv.push_back( -e.g );
        }

        if( !placed )
        {
            m_diagAt[r] = (int) m_ci.size();
            m_ci.push_back( r );
            m_cv.push_back( 0 );
        }

        m_baseDiag[r] = d;
        m_rs[r + 1] = (int) m_ci.size();
    }

    for( const FACE_LINK& l : m.links )
    {
        double g = 0;

        if( l.cell >= 0 && l.cell < n && m.Solid( l.cell ) && l.g > 0 )
        {
            int i = l.cell % nx, j = ( l.cell / nx ) % ny, k = l.cell / ( nx * ny );
            double w[3] = { width( 0, i ), width( 1, j ), width( 2, k ) };
            int    axis = l.dir / 2;
            double area = w[( axis + 1 ) % 3] * w[( axis + 2 ) % 3];
            double halfR = w[axis] / 2 / ( kOf( l.cell, axis ) * area );
            g = 1.0 / ( halfR + 1.0 / l.g );
        }

        m_linkG.push_back( g );
    }
}


void SOLVER::airParts( const EXPOSED& e, double aSurfC, double& aConv, double& aRad ) const
{
    const SURFACE_GROUP& gr = m.groups[e.group];
    int  axis = e.dir / 2;
    bool vertical = axis != m.gravity;

    if( gr.hFixed > 0 )
    {
        aConv = gr.hFixed;
    }
    else
    {
        int facing = 0;

        if( !vertical )
        {
            // flat board (gravity -z): +z faces look up.  Standing board (gravity +y, KiCad's y down): -y looks up.
            bool positive = e.dir % 2 == 1;
            facing = m.gravity == 2 ? ( positive ? 1 : -1 ) : ( positive ? -1 : 1 );
        }

        double nat = NaturalH( aSurfC - m.ambient, vertical ? gr.height : gr.length, facing );
        double fc = ForcedH( m.airflow, m.flowLength );
        aConv = fc > 0 ? std::cbrt( nat * nat * nat + fc * fc * fc ) : nat;
    }

    aRad = RadiationH( gr.emissivity, aSurfC, m.ambient );
}


double SOLVER::airH( const EXPOSED& e, double aSurfC ) const
{
    double conv, rad;
    airParts( e, aSurfC, conv, rad );
    double h = conv + rad;
    double sr = m.groups[e.group].seriesR;

    return sr > 0 ? 1.0 / ( 1.0 / h + sr ) : h;
}


void SOLVER::assemble( std::vector<double>& aDiag ) const
{
    aDiag = m_baseDiag;

    for( const EXPOSED& e : m_exposed )
    {
        double g = 1.0 / ( e.halfR + 1.0 / ( e.h * e.area ) );
        aDiag[m_id[e.cell]] += g;
    }

    for( size_t l = 0; l < m.links.size(); l++ )
    {
        if( m_linkG[l] > 0 )
            aDiag[m_id[m.links[l].cell]] += m_linkG[l];
    }
}


// ---- smoothed-aggregation algebraic multigrid, the preconditioner of the conjugate gradients

namespace
{
struct CSR
{
    int                 n = 0;
    std::vector<int>    rs{ 0 }, ci;
    std::vector<double> v;
};


/// C = A B, both square or not; aCols = B's column count.
CSR spmm( const CSR& A, const CSR& B, int aCols )
{
    CSR C;
    C.n = A.n;
    C.rs.assign( 1, 0 );
    std::vector<int>    mark( aCols, -1 );
    std::vector<double> acc( aCols, 0.0 );
    std::vector<int>    used;

    for( int r = 0; r < A.n; r++ )
    {
        used.clear();

        for( int p = A.rs[r]; p < A.rs[r + 1]; p++ )
        {
            int    k = A.ci[p];
            double a = A.v[p];

            for( int q = B.rs[k]; q < B.rs[k + 1]; q++ )
            {
                int c = B.ci[q];

                if( mark[c] != r )
                {
                    mark[c] = r;
                    acc[c] = 0;
                    used.push_back( c );
                }

                acc[c] += a * B.v[q];
            }
        }

        std::sort( used.begin(), used.end() );

        for( int c : used )
        {
            if( acc[c] != 0 )
            {
                C.ci.push_back( c );
                C.v.push_back( acc[c] );
            }
        }

        C.rs.push_back( (int) C.ci.size() );
    }

    return C;
}


CSR transpose( const CSR& A, int aCols )
{
    CSR T;
    T.n = aCols;
    T.rs.assign( aCols + 1, 0 );

    for( int c : A.ci )
        T.rs[c + 1]++;

    for( int c = 0; c < aCols; c++ )
        T.rs[c + 1] += T.rs[c];

    T.ci.resize( A.ci.size() );
    T.v.resize( A.v.size() );
    std::vector<int> at( T.rs.begin(), T.rs.end() - 1 );

    for( int r = 0; r < A.n; r++ )
    {
        for( int p = A.rs[r]; p < A.rs[r + 1]; p++ )
        {
            int q = at[A.ci[p]]++;
            T.ci[q] = r;
            T.v[q] = A.v[p];
        }
    }

    return T;
}


double diagOf( const CSR& A, int r )
{
    for( int p = A.rs[r]; p < A.rs[r + 1]; p++ )
    {
        if( A.ci[p] == r )
            return A.v[p];
    }

    return 0;
}
} // namespace


struct AMG
{
    struct LEVEL
    {
        CSR                 A, P, R;
        std::vector<double> d;   ///< diagonal of A
        int                 nc = 0;
        mutable std::vector<double> x, b, r;
    };

    std::vector<LEVEL>  levels;
    std::vector<double> chol;   ///< dense Cholesky factor of the coarsest level, row-major lower
    int                 nCoarse = 0;
    bool                direct = false;

    explicit AMG( CSR aA )
    {
        double theta = 0.08;

        while( true )
        {
            LEVEL L;
            L.A = std::move( aA );
            const int n = L.A.n;
            L.d.resize( n );

            for( int r = 0; r < n; r++ )
                L.d[r] = diagOf( L.A, r );

            if( n <= 600 || levels.size() >= 20 )
            {
                levels.push_back( std::move( L ) );
                break;
            }

            // strong connections
            auto strong = [&]( int r, int p ) -> bool
            {
                int c = L.A.ci[p];
                return c != r && std::fabs( L.A.v[p] ) >= theta * std::sqrt( L.d[r] * L.d[c] );
            };

            std::vector<int> agg( n, -1 );
            int              na = 0;

            // 1: a seed whose strong neighbours are all free takes them all
            for( int r = 0; r < n; r++ )
            {
                if( agg[r] >= 0 )
                    continue;

                bool free = true, any = false;

                for( int p = L.A.rs[r]; p < L.A.rs[r + 1] && free; p++ )
                {
                    if( strong( r, p ) )
                    {
                        any = true;
                        free = agg[L.A.ci[p]] < 0;
                    }
                }

                if( !free || !any )
                    continue;

                agg[r] = na;

                for( int p = L.A.rs[r]; p < L.A.rs[r + 1]; p++ )
                {
                    if( strong( r, p ) )
                        agg[L.A.ci[p]] = na;
                }

                na++;
            }

            // 2: the rest join the aggregate they are most strongly tied to
            std::vector<int> agg2 = agg;

            for( int r = 0; r < n; r++ )
            {
                if( agg[r] >= 0 )
                    continue;

                double best = 0;

                for( int p = L.A.rs[r]; p < L.A.rs[r + 1]; p++ )
                {
                    if( strong( r, p ) && agg[L.A.ci[p]] >= 0 && std::fabs( L.A.v[p] ) > best )
                    {
                        best = std::fabs( L.A.v[p] );
                        agg2[r] = agg[L.A.ci[p]];
                    }
                }
            }

            agg.swap( agg2 );

            // 3: what is left groups with its free strong neighbours; a node with none joins the aggregate it is
            // most tied to at all, so the coarsening does not stall on weakly tied nodes
            for( int r = 0; r < n; r++ )
            {
                if( agg[r] >= 0 )
                    continue;

                bool anyFree = false;
                int  bestAgg = -1;
                double best = 0;

                for( int p = L.A.rs[r]; p < L.A.rs[r + 1]; p++ )
                {
                    int c = L.A.ci[p];

                    if( c == r )
                        continue;

                    if( strong( r, p ) && agg[c] < 0 )
                        anyFree = true;

                    if( agg[c] >= 0 && std::fabs( L.A.v[p] ) > best )
                    {
                        best = std::fabs( L.A.v[p] );
                        bestAgg = agg[c];
                    }
                }

                if( !anyFree && bestAgg >= 0 )
                {
                    agg[r] = bestAgg;
                    continue;
                }

                agg[r] = na;

                for( int p = L.A.rs[r]; p < L.A.rs[r + 1]; p++ )
                {
                    if( strong( r, p ) && agg[L.A.ci[p]] < 0 )
                        agg[L.A.ci[p]] = na;
                }

                na++;
            }

            if( na > 0.85 * n )
            {
                levels.push_back( std::move( L ) );
                break;
            }

            // tentative prolongation: piecewise constant
            CSR P0;
            P0.n = n;
            P0.rs.resize( n + 1 );
            P0.ci.resize( n );
            P0.v.assign( n, 1.0 );

            for( int r = 0; r < n; r++ )
            {
                P0.rs[r + 1] = r + 1;
                P0.ci[r] = agg[r];
            }

            // the filtered matrix: strong ties only, the weak ones lumped into the diagonal (keeps P sparse)
            CSR F;
            F.n = n;
            std::vector<double> fd( n );

            for( int r = 0; r < n; r++ )
            {
                double dg = L.d[r];

                for( int p = L.A.rs[r]; p < L.A.rs[r + 1]; p++ )
                {
                    if( L.A.ci[p] == r )
                        continue;

                    if( strong( r, p ) )
                    {
                        F.ci.push_back( L.A.ci[p] );
                        F.v.push_back( L.A.v[p] );
                    }
                    else
                    {
                        dg += L.A.v[p];
                    }
                }

                fd[r] = dg > 1e-12 * L.d[r] ? dg : L.d[r];
                F.rs.push_back( (int) F.ci.size() );
            }

            // the spectral radius of D^-1 A_F, by a few power steps
            double rho = 2;
            {
                std::vector<double> x( n ), y( n );

                for( int r = 0; r < n; r++ )
                    x[r] = 1.0 + 0.37 * ( ( r * 7919 ) % 13 );

                for( int it = 0; it < 12; it++ )
                {
                    double nn = 0, xn = 0;

                    for( int r = 0; r < n; r++ )
                    {
                        double s = fd[r] * x[r];

                        for( int p = F.rs[r]; p < F.rs[r + 1]; p++ )
                            s += F.v[p] * x[F.ci[p]];

                        y[r] = s / fd[r];
                        nn += y[r] * y[r];
                        xn += x[r] * x[r];
                    }

                    rho = std::sqrt( nn / std::max( 1e-300, xn ) );
                    nn = std::sqrt( nn );

                    for( int r = 0; r < n; r++ )
                        x[r] = y[r] / nn;
                }

                rho = std::max( 1.0, std::min( 2.0, rho * 1.05 ) );
            }

            // smoothed, then truncated: P = (I - w D_F^-1 A_F) P0, small weights dropped, row sums kept
            const double w = 4.0 / ( 3.0 * rho );
            CSR P;
            P.n = n;
            std::vector<double> acc( na, 0.0 );
            std::vector<int>    used, mark( na, -1 );

            for( int r = 0; r < n; r++ )
            {
                used.clear();
                auto add = [&]( int c, double v )
                {
                    if( mark[c] != r )
                    {
                        mark[c] = r;
                        acc[c] = 0;
                        used.push_back( c );
                    }

                    acc[c] += v;
                };

                add( agg[r], 1.0 - w );

                for( int p = F.rs[r]; p < F.rs[r + 1]; p++ )
                    add( agg[F.ci[p]], -w * F.v[p] / fd[r] );

                double mx = 0, sum = 0, kept = 0;

                for( int c : used )
                {
                    mx = std::max( mx, std::fabs( acc[c] ) );
                    sum += acc[c];
                }

                std::sort( used.begin(), used.end() );

                for( int c : used )
                {
                    if( std::fabs( acc[c] ) >= 0.2 * mx )
                        kept += acc[c];
                }

                double scale = std::fabs( kept ) > 1e-300 ? sum / kept : 1.0;

                for( int c : used )
                {
                    if( std::fabs( acc[c] ) >= 0.2 * mx )
                    {
                        P.ci.push_back( c );
                        P.v.push_back( acc[c] * scale );
                    }
                }

                P.rs.push_back( (int) P.ci.size() );
            }

            L.P = std::move( P );
            L.R = transpose( L.P, na );
            L.nc = na;
            CSR AP = spmm( L.A, L.P, na );
            CSR Ac = spmm( L.R, AP, na );
            levels.push_back( std::move( L ) );
            aA = std::move( Ac );
            theta *= 0.5;
        }

        // the coarsest: a dense factor when small enough, else many smoothing sweeps
        LEVEL& C = levels.back();
        nCoarse = C.A.n;

        if( nCoarse <= 3000 )
        {
            const int n = nCoarse;
            chol.assign( (size_t) n * n, 0.0 );

            for( int r = 0; r < n; r++ )
            {
                for( int p = C.A.rs[r]; p < C.A.rs[r + 1]; p++ )
                    chol[(size_t) r * n + C.A.ci[p]] = C.A.v[p];
            }

            for( int j = 0; j < n; j++ )
            {
                double s = chol[(size_t) j * n + j];

                for( int k = 0; k < j; k++ )
                    s -= chol[(size_t) j * n + k] * chol[(size_t) j * n + k];

                s = s > 1e-300 ? std::sqrt( s ) : 1e-150;
                chol[(size_t) j * n + j] = s;

                for( int i = j + 1; i < n; i++ )
                {
                    double t = chol[(size_t) i * n + j];

                    for( int k = 0; k < j; k++ )
                        t -= chol[(size_t) i * n + k] * chol[(size_t) j * n + k];

                    chol[(size_t) i * n + j] = t / s;
                }
            }

            direct = true;
        }

        for( LEVEL& L : levels )
        {
            L.x.resize( L.A.n );
            L.b.resize( L.A.n );
            L.r.resize( L.A.n );
        }
    }

    static void gs( const LEVEL& L, const std::vector<double>& b, std::vector<double>& x, bool aForward )
    {
        const int n = L.A.n;

        for( int i = 0; i < n; i++ )
        {
            int    r = aForward ? i : n - 1 - i;
            double s = b[r];

            for( int p = L.A.rs[r]; p < L.A.rs[r + 1]; p++ )
            {
                if( L.A.ci[p] != r )
                    s -= L.A.v[p] * x[L.A.ci[p]];
            }

            x[r] = s / L.d[r];
        }
    }

    void cycle( size_t l ) const
    {
        const LEVEL& L = levels[l];

        if( l + 1 == levels.size() )
        {
            if( direct )
            {
                const int n = nCoarse;
                std::vector<double>& y = L.x;

                for( int i = 0; i < n; i++ )
                {
                    double s = L.b[i];

                    for( int k = 0; k < i; k++ )
                        s -= chol[(size_t) i * n + k] * y[k];

                    y[i] = s / chol[(size_t) i * n + i];
                }

                for( int i = n - 1; i >= 0; i-- )
                {
                    double s = y[i];

                    for( int k = i + 1; k < n; k++ )
                        s -= chol[(size_t) k * n + i] * y[k];

                    y[i] = s / chol[(size_t) i * n + i];
                }
            }
            else
            {
                std::fill( L.x.begin(), L.x.end(), 0.0 );

                for( int s = 0; s < 10; s++ )
                {
                    gs( L, L.b, L.x, true );
                    gs( L, L.b, L.x, false );
                }
            }

            return;
        }

        std::fill( L.x.begin(), L.x.end(), 0.0 );
        gs( L, L.b, L.x, true );

        for( int r = 0; r < L.A.n; r++ )
        {
            double s = L.b[r];

            for( int p = L.A.rs[r]; p < L.A.rs[r + 1]; p++ )
                s -= L.A.v[p] * L.x[L.A.ci[p]];

            L.r[r] = s;
        }

        const LEVEL& C = levels[l + 1];

        for( int c = 0; c < L.nc; c++ )
        {
            double s = 0;

            for( int p = L.R.rs[c]; p < L.R.rs[c + 1]; p++ )
                s += L.R.v[p] * L.r[L.R.ci[p]];

            C.b[c] = s;
        }

        cycle( l + 1 );

        for( int r = 0; r < L.A.n; r++ )
        {
            double s = 0;

            for( int p = L.P.rs[r]; p < L.P.rs[r + 1]; p++ )
                s += L.P.v[p] * C.x[L.P.ci[p]];

            L.x[r] += s;
        }

        gs( L, L.b, L.x, false );
    }

    void apply( const std::vector<double>& b, std::vector<double>& z ) const
    {
        levels[0].b = b;
        cycle( 0 );
        z = levels[0].x;
    }
};




int SOLVER::pcg( const std::vector<double>& aDiag, const std::vector<double>& b, std::vector<double>& x,
                 const SOLVE_OPTIONS& aOpt, double& aRes ) const
{
    const int U = (int) aDiag.size();

    if( aOpt.multigrid && !m_amg && U > 2000 )
    {
        CSR A;
        A.n = U;
        A.rs = m_rs;
        A.ci = m_ci;
        A.v = m_cv;

        for( int r = 0; r < U; r++ )
            A.v[m_diagAt[r]] = aDiag[r];

        m_amg = std::make_shared<AMG>( std::move( A ) );
    }

    // incomplete Cholesky with no fill: on a seven-point stencil no two lower neighbours of a row are neighbours
    // of each other, so the factor is the matrix's own lower part with a new diagonal
    std::vector<double> dd( U );

    for( int r = 0; r < U && !( aOpt.multigrid && m_amg ); r++ )
    {
        double v = aDiag[r];

        for( int p = m_rs[r]; p < m_diagAt[r]; p++ )
            v -= m_cv[p] * m_cv[p] / dd[m_ci[p]];

        dd[r] = v > aDiag[r] * 1e-12 ? v : aDiag[r];
    }

    auto applyA = [&]( const std::vector<double>& v, std::vector<double>& out )
    {
        for( int r = 0; r < U; r++ )
        {
            double s = aDiag[r] * v[r];

            for( int p = m_rs[r]; p < m_rs[r + 1]; p++ )
            {
                if( p != m_diagAt[r] )
                    s += m_cv[p] * v[m_ci[p]];
            }

            out[r] = s;
        }
    };

    const AMG* amg = aOpt.multigrid ? m_amg.get() : nullptr;

    auto precond = [&]( const std::vector<double>& rr, std::vector<double>& z )
    {
        if( amg )
        {
            amg->apply( rr, z );
            return;
        }

        for( int r = 0; r < U; r++ )
        {
            double s = rr[r];

            for( int p = m_rs[r]; p < m_diagAt[r]; p++ )
                s -= m_cv[p] * z[m_ci[p]];

            z[r] = s / dd[r];
        }

        for( int r = U - 1; r >= 0; r-- )
        {
            double s = 0;

            for( int p = m_diagAt[r] + 1; p < m_rs[r + 1]; p++ )
                s += m_cv[p] * z[m_ci[p]];

            z[r] -= s / dd[r];
        }
    };

    std::vector<double> rr( U ), z( U ), p( U ), ap( U );
    applyA( x, ap );
    double bn = 0;

    for( int r = 0; r < U; r++ )
    {
        rr[r] = b[r] - ap[r];
        bn += b[r] * b[r];
    }

    bn = std::sqrt( bn );

    if( bn == 0 )
    {
        std::fill( x.begin(), x.end(), 0.0 );
        aRes = 0;
        return 0;
    }

    precond( rr, z );
    p = z;
    double rz = 0;

    for( int r = 0; r < U; r++ )
        rz += rr[r] * z[r];

    int it = 0;
    double rn = 0;

    for( ; it < aOpt.maxCg; it++ )
    {
        rn = 0;

        for( int r = 0; r < U; r++ )
            rn += rr[r] * rr[r];

        rn = std::sqrt( rn );

        if( rn <= aOpt.cgTol * bn )
            break;

        applyA( p, ap );
        double pap = 0;

        for( int r = 0; r < U; r++ )
            pap += p[r] * ap[r];

        if( !( pap > 0 ) )
            break;

        double a = rz / pap;

        for( int r = 0; r < U; r++ )
        {
            x[r] += a * p[r];
            rr[r] -= a * ap[r];
        }

        precond( rr, z );
        double rz2 = 0;

        for( int r = 0; r < U; r++ )
            rz2 += rr[r] * z[r];

        double beta = rz2 / rz;
        rz = rz2;

        for( int r = 0; r < U; r++ )
            p[r] = z[r] + beta * p[r];
    }

    aRes = rn / bn;

    return it;
}


RESULT SOLVER::Solve( const SOLVE_OPTIONS& aOpt )
{
    const int U = (int) m_cell.size();
    RESULT    res;
    res.unknowns = U;

    // unknown: the rise over the ambient
    std::vector<double> th( U, 0.0 ), b( U, 0.0 ), diag;

    for( int r = 0; r < U; r++ )
        b[r] = m.q[m_cell[r]];

    for( double v : b )
        res.inW += v;

    for( size_t l = 0; l < m.links.size(); l++ )
    {
        if( m_linkG[l] > 0 )
            b[m_id[m.links[l].cell]] += m_linkG[l] * ( m.links[l].temp - m.ambient );
    }

    auto surfC = [&]( const EXPOSED& e, double cellRise ) -> double
    {
        double ra = 1.0 / ( e.h * e.area );
        return m.ambient + cellRise * ra / ( e.halfR + ra );
    };

    for( EXPOSED& e : m_exposed )
    {
        e.h = 0;
        e.h = airH( e, m.ambient + 10 );
    }

    res.settled = false;

    for( int outer = 0; outer < aOpt.maxOuter; outer++ )
    {
        std::vector<double> prev = th;
        assemble( diag );
        double rsd = 0;
        SOLVE_OPTIONS loose = aOpt;
        // the coefficients still move: no need to solve tighter yet (warm starts carry the work over)
        loose.cgTol = std::max( aOpt.cgTol, outer < 2 ? 1e-4 : 1e-5 );
        res.cgIterations += pcg( diag, b, th, loose, rsd );
        res.residual = rsd;
        res.outer = outer + 1;

        double move = 0;

        for( int r = 0; r < U; r++ )
            move = std::max( move, std::fabs( th[r] - prev[r] ) );

        // the coefficients at the new surface temperatures, half-way from the old ones so it does not ring
        for( EXPOSED& e : m_exposed )
        {
            double hn = airH( e, surfC( e, th[m_id[e.cell]] ) );
            e.h = outer == 0 ? hn : 0.5 * ( e.h + hn );
        }

        if( outer > 0 && move < aOpt.tolK )
        {
            res.settled = true;
            assemble( diag );
            res.cgIterations += pcg( diag, b, th, aOpt, rsd );
            res.residual = rsd;
            break;
        }
    }

    m_frozen = true;

    res.t.assign( m.Cells(), m.ambient );

    for( int r = 0; r < U; r++ )
        res.t[m_cell[r]] = m.ambient + th[r];

    res.groups.assign( m.groups.size(), GROUP_FLOW() );

    for( const EXPOSED& e : m_exposed )
    {
        double rise = th[m_id[e.cell]];
        double g = 1.0 / ( e.halfR + 1.0 / ( e.h * e.area ) );
        double w = g * rise;
        double ts = surfC( e, rise );
        double conv, rad;
        airParts( e, ts, conv, rad );
        double radPart = rad / std::max( 1e-12, rad + conv );
        GROUP_FLOW& gf = res.groups[e.group];
        gf.radW += w * radPart;
        gf.convW += w * ( 1 - radPart );
        gf.area += e.area;
        gf.meanH += e.h * e.area;
        res.toAirW += w;
    }

    for( GROUP_FLOW& gf : res.groups )
    {
        if( gf.area > 0 )
            gf.meanH /= gf.area;
    }

    res.linkW.assign( m.links.size(), 0.0 );

    for( size_t l = 0; l < m.links.size(); l++ )
    {
        if( m_linkG[l] > 0 )
        {
            double rise = th[m_id[m.links[l].cell]];
            res.linkW[l] = m_linkG[l] * ( rise - ( m.links[l].temp - m.ambient ) );
            res.toLinksW += res.linkW[l];
        }
    }

    return res;
}


std::vector<double> SOLVER::Response( const std::vector<double>& aQ, const SOLVE_OPTIONS& aOpt )
{
    if( !m_frozen )
        throw std::runtime_error( "thermal model: solve before asking for a response" );

    const int U = (int) m_cell.size();
    std::vector<double> b( U, 0.0 ), x( U, 0.0 ), diag;

    for( int r = 0; r < U; r++ )
        b[r] = aQ[m_cell[r]];

    assemble( diag );
    double rsd = 0;
    pcg( diag, b, x, aOpt, rsd );

    std::vector<double> out( m.Cells(), 0.0 );

    for( int r = 0; r < U; r++ )
        out[m_cell[r]] = x[r];

    return out;
}

} // namespace FV
} // namespace ANALYSIS
