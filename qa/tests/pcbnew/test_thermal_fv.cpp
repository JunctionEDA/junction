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
 * The 3D thermal solver's numeric core against closed-form answers: a slab with heat inside, two materials in
 * series on a graded grid, a plate losing heat to the air (checked by a hand energy balance), superposition, and
 * the multigrid and incomplete Cholesky preconditioners agreeing on a layered board.
 */

#include <qa_utils/wx_utils/unit_test_utils.h>
#include <analysis/thermal_fv.h>

#include <cmath>
#include <vector>

using namespace ANALYSIS::FV;

namespace
{
std::vector<double> lin( double a, double b, int n )
{
    std::vector<double> v;

    for( int i = 0; i <= n; i++ )
        v.push_back( a + ( b - a ) * i / n );

    return v;
}
} // namespace


BOOST_AUTO_TEST_SUITE( ThermalFv )


BOOST_AUTO_TEST_CASE( SlabWithHeat )
{
    // 10 mm slab, k = 1, heat 1e5 W/m3, both faces tied to 25 C through h = 10: centre = Ta + qL/2h + qL^2/8k
    MODEL m;
    m.x = lin( 0, 0.01, 1 );
    m.y = lin( 0, 0.01, 1 );
    m.z = lin( 0, 0.01, 40 );
    m.Allocate();
    SURFACE_GROUP ad;
    ad.adiabatic = true;
    m.groups = { ad };
    const double qv = 1e5;

    for( int c = 0; c < m.Cells(); c++ )
    {
        m.kx[c] = m.ky[c] = m.kz[c] = 1;
        m.q[c] = qv * 1e-4 * ( 0.01 / 40 );
        m.group[c] = 0;
    }

    FACE_LINK a;
    a.cell = m.At( 0, 0, 0 );
    a.dir = ZN;
    a.g = 10 * 1e-4;
    a.temp = 25;
    FACE_LINK b = a;
    b.cell = m.At( 0, 0, 39 );
    b.dir = ZP;
    m.links = { a, b };

    SOLVER s( m );
    RESULT r = s.Solve();
    const double L = 0.01, expect = 25 + qv * L / 20 + qv * L * L / 8;
    const double t = ( r.t[m.At( 0, 0, 19 )] + r.t[m.At( 0, 0, 20 )] ) / 2;
    BOOST_CHECK_CLOSE( t, expect, 0.1 );
    BOOST_CHECK_CLOSE( r.toLinksW, r.inW, 1e-4 );
}


BOOST_AUTO_TEST_CASE( SeriesMaterialsGradedGrid )
{
    MODEL m;
    m.x = { 0, 0.01 };
    m.y = { 0, 0.01 };
    m.z = lin( 0, 0.005, 5 );

    for( double z : { 0.0051, 0.0053, 0.0057, 0.0065, 0.0075, 0.0088, 0.01 } )
        m.z.push_back( z );

    m.Allocate();
    SURFACE_GROUP ad;
    ad.adiabatic = true;
    m.groups = { ad };

    for( int k = 0; k < m.nz(); k++ )
    {
        int c = m.At( 0, 0, k );
        m.kx[c] = m.ky[c] = m.kz[c] = k < 5 ? 1 : 100;
    }

    FACE_LINK top;
    top.cell = m.At( 0, 0, m.nz() - 1 );
    top.dir = ZP;
    top.g = 1e9;
    top.temp = 25;
    m.links = { top };
    m.q[m.At( 0, 0, 0 )] = 1.0;

    SOLVER s( m );
    RESULT r = s.Solve();
    const double R = ( 0.005 - 0.0005 ) / 1e-4 + ( 0.01 - 0.005 ) / ( 100 * 1e-4 );
    BOOST_CHECK_CLOSE( r.t[m.At( 0, 0, 0 )], 25 + R, 0.1 );
}


BOOST_AUTO_TEST_CASE( PlateInAirAndSuperposition )
{
    MODEL m;
    m.x = lin( 0, 0.05, 10 );
    m.y = lin( 0, 0.05, 10 );
    m.z = lin( 0, 0.0016, 2 );
    m.Allocate();
    SURFACE_GROUP g;
    g.length = 0.05 * 0.05 / ( 4 * 0.05 );
    g.height = 0.0016;
    m.groups = { g };

    for( int c = 0; c < m.Cells(); c++ )
        m.kx[c] = m.ky[c] = m.kz[c] = 400;

    m.q[m.At( 5, 5, 1 )] = 1.0;

    SOLVER s( m );
    RESULT r = s.Solve();
    const double T = r.t[m.At( 0, 0, 0 )];

    // by hand: the temperature at which the faces and edges lose 1 W
    double lo = 25, hi = 200;

    for( int it = 0; it < 100; it++ )
    {
        double mid = ( lo + hi ) / 2, d = mid - 25, A = 0.0025;
        double P = d * ( A * ( NaturalH( d, g.length, 1 ) + NaturalH( d, g.length, -1 ) + 2 * RadiationH( 0.9, mid, 25 ) )
                         + 4 * 0.05 * 0.0016 * ( NaturalH( d, 0.0016, 0 ) + RadiationH( 0.9, mid, 25 ) ) );
        ( P > 1 ? hi : lo ) = mid;
    }

    BOOST_CHECK( r.settled );
    BOOST_CHECK_SMALL( T - lo, 0.05 * ( lo - 25 ) );
    BOOST_CHECK_SMALL( r.toAirW - 1, 1e-3 );

    std::vector<double> q( m.Cells(), 0.0 );
    q[m.At( 5, 5, 1 )] = 1.0;
    std::vector<double> rise = s.Response( q );
    BOOST_CHECK_SMALL( rise[m.At( 0, 0, 0 )] - ( T - 25 ), 0.05 * ( T - 25 ) );
}


BOOST_AUTO_TEST_CASE( MultigridMatchesIncompleteCholesky )
{
    // a 4-layer board, 120 x 120 columns: thin copper planes over laminate, 2 W in one spot
    MODEL m;
    m.x = lin( 0, 0.06, 120 );
    m.y = lin( 0, 0.06, 120 );
    std::vector<double> z = { 0 };

    for( double d : { 35e-6, 0.2e-3, 0.2e-3, 35e-6, 0.6e-3, 0.6e-3, 35e-6, 0.2e-3, 0.2e-3, 35e-6 } )
        z.push_back( z.back() + d );

    m.z = z;
    m.Allocate();
    SURFACE_GROUP g;
    g.length = 0.015;
    g.height = 0.0016;
    m.groups = { g };

    for( int k = 0; k < m.nz(); k++ )
    {
        bool cu = k == 0 || k == 3 || k == 6 || k == 9;

        for( int j = 0; j < 120; j++ )
        {
            for( int i = 0; i < 120; i++ )
            {
                int c = m.At( i, j, k );
                m.kx[c] = m.ky[c] = cu ? 385 : 0.8;
                m.kz[c] = cu ? 385 : 0.3;
            }
        }
    }

    m.q[m.At( 60, 60, 9 )] = 2.0;

    SOLVE_OPTIONS amg, ic;
    ic.multigrid = false;
    SOLVER  sa( m ), si( m );
    RESULT  ra = sa.Solve( amg ), ri = si.Solve( ic );
    BOOST_CHECK( ra.settled );
    BOOST_CHECK( ri.settled );
    BOOST_CHECK_LT( ra.cgIterations, ri.cgIterations );
    BOOST_CHECK_SMALL( ra.t[m.At( 60, 60, 9 )] - ri.t[m.At( 60, 60, 9 )], 0.02 );
    BOOST_CHECK_SMALL( ra.toAirW - 2.0, 2e-3 );
}


BOOST_AUTO_TEST_SUITE_END()
