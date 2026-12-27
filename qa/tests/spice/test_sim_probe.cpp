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

#include <qa_utils/wx_utils/unit_test_utils.h>

#include <sim/sim_probe.h>


BOOST_AUTO_TEST_SUITE( SimProbe )


BOOST_AUTO_TEST_CASE( TreeFollowsKcl )
{
    // a T: 3 mA in at the left end, 1 mA out at the right end, 2 mA out down the branch
    KIID                            a, b;
    std::vector<SIM_WIRE_SEGMENT>   w = { { a, { 0, 0 }, { 20, 0 } }, { b, { 10, 0 }, { 10, 10 } } };
    std::vector<SIM_WIRE_INJECTION> inj = { { { 0, 0 }, 3e-3 }, { { 20, 0 }, -1e-3 }, { { 10, 10 }, -2e-3 } };
    double                          residual = 1;

    std::vector<SIM_WIRE_CURRENT> out = SIM_PROBE::Solve( w, inj, {}, &residual );

    // the first wire is split where the branch meets it
    BOOST_REQUIRE_EQUAL( out.size(), 3 );
    BOOST_CHECK( out[0].wire == a && out[1].wire == a && out[2].wire == b );
    BOOST_CHECK_CLOSE( out[0].current, 3e-3, 1e-6 );
    BOOST_CHECK_CLOSE( out[1].current, 1e-3, 1e-6 );
    BOOST_CHECK_CLOSE( out[2].current, 2e-3, 1e-6 );

    for( const SIM_WIRE_CURRENT& c : out )
        BOOST_CHECK_EQUAL( c.dir, 1 );

    BOOST_CHECK_SMALL( residual, 1e-15 );
}


BOOST_AUTO_TEST_CASE( LoopSplitsByLength )
{
    // two paths from (0,0) to (10,10): 20 long and 60 long, so 3/4 and 1/4 of the current
    KIID                          k;
    std::vector<SIM_WIRE_SEGMENT> w = { { k, { 0, 0 }, { 10, 0 } },
                                        { k, { 10, 0 }, { 10, 10 } },
                                        { k, { 0, 0 }, { 0, 30 } },
                                        { k, { 0, 30 }, { 10, 30 } },
                                        { k, { 10, 30 }, { 10, 10 } } };

    std::vector<SIM_WIRE_CURRENT> out = SIM_PROBE::Solve( w, { { { 0, 0 }, 1 }, { { 10, 10 }, -1 } }, {} );

    BOOST_REQUIRE_EQUAL( out.size(), 5 );
    BOOST_CHECK_CLOSE( out[0].current, 0.75, 1e-6 );
    BOOST_CHECK_CLOSE( out[1].current, 0.75, 1e-6 );
    BOOST_CHECK_CLOSE( out[2].current, 0.25, 1e-6 );
    BOOST_CHECK_CLOSE( out[4].current, 0.25, 1e-6 );
}


BOOST_AUTO_TEST_CASE( DirectionAgainstTheWire )
{
    KIID                          k;
    std::vector<SIM_WIRE_CURRENT> out =
            SIM_PROBE::Solve( { { k, { 10, 0 }, { 0, 0 } } }, { { { 0, 0 }, 2 }, { { 10, 0 }, -2 } }, {} );

    BOOST_REQUIRE_EQUAL( out.size(), 1 );
    BOOST_CHECK_CLOSE( out[0].current, 2, 1e-6 );
    BOOST_CHECK_EQUAL( out[0].dir, -1 );
}


BOOST_AUTO_TEST_CASE( BoundaryTakesTheImbalance )
{
    // 1 A in at the pin, leaving the sheet at the label
    KIID   k;
    double off = 0, residual = 1;

    std::vector<SIM_WIRE_CURRENT> out =
            SIM_PROBE::Solve( { { k, { 0, 0 }, { 10, 0 } } }, { { { 0, 0 }, 1 } }, { { 10, 0 } }, &residual, &off );

    BOOST_REQUIRE_EQUAL( out.size(), 1 );
    BOOST_CHECK_CLOSE( out[0].current, 1, 1e-6 );
    BOOST_CHECK_CLOSE( off, 1, 1e-6 );
    BOOST_CHECK_SMALL( residual, 1e-15 );
}


BOOST_AUTO_TEST_CASE( UnbalancedIslandReportsResidual )
{
    KIID   k;
    double residual = 0;

    SIM_PROBE::Solve( { { k, { 0, 0 }, { 10, 0 } } }, { { { 0, 0 }, 1 } }, {}, &residual );

    BOOST_CHECK_CLOSE( residual, 1, 1e-6 );
}


BOOST_AUTO_TEST_SUITE_END()
