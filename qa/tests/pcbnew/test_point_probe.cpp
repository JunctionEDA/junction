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
 * Point Analysis (pcbnew/analysis/point_probe.cpp) against hand calculations on a board built by hand: a 2-layer
 * 1.6 mm FR4 board with one 20 mm supply track from a connector pad to a chip's pad.
 *
 *   - the line's Z0 on F.Cu is si_topology's Z0() on the same stackup;
 *   - with 1 A drawn, the voltage half way along is V - I R, R = rho(25 C) l / (w t) over the bare track from the
 *     source pad to the midpoint, and the current is 1 A;
 *   - a point on bare board answers item "board" with the stackup filled in.
 */

#include <qa_utils/wx_utils/unit_test_utils.h>

#include <analysis/board_physics.h>
#include <analysis/point_probe.h>
#include <analysis/si_topology.h>

#include <cmath>
#include <set>

using namespace ANALYSIS;
using nlohmann::json;

namespace
{

constexpr double LEN = 20, W = 0.15, T = 0.035;


RING rect( double cx, double cy, double w, double h )
{
    return { { cx - w / 2, cy - h / 2 }, { cx + w / 2, cy - h / 2 }, { cx + w / 2, cy + h / 2 }, { cx - w / 2, cy + h / 2 } };
}


std::unique_ptr<PHYSICS> board()
{
    auto m = std::make_unique<PHYSICS>();

    CU_LAYER f;
    f.name = "F.Cu";
    f.id = F_Cu;
    f.index = 0;
    f.t = T;
    f.z = 0;

    CU_LAYER b = f;
    b.name = "B.Cu";
    b.id = B_Cu;
    b.index = 1;
    b.z = 1.6 - T;

    DIEL_LAYER d;
    d.name = "dielectric 1";
    d.t = 1.6 - 2 * T;
    d.er = 4.5;
    d.z = T;
    d.tand = 0.02;

    m->copper = { f, b };
    m->stack.cu = { f, b };
    m->stack.diel = { d };
    m->stack.total = 1.6;
    m->stack.assumed = false;
    m->stack.text = "F.Cu 0.035, dielectric 1 1.53 er 4.5, B.Cu 0.035";
    m->thickness = 1.6;
    m->outline = { rect( LEN / 2, 0, LEN + 10, 20 ) };

    auto part = [&]( const std::string& ref, const std::string& value, double x )
    {
        PHYS_FP fp;
        fp.ref = ref;
        fp.value = value;
        fp.x = x;
        fp.pads = { (int) m->pads.size() };

        PHYS_PAD p;
        p.fp = (int) m->footprints.size();
        p.number = "1";
        p.net = "+3V3";
        p.x = x;
        p.y = 0;
        p.w = p.h = 1;
        p.on = { true, false };

        // no PAD object behind it: give the pad's outline straight to the cache PadRings reads
        m->padRingCache[{ (int) m->pads.size(), 0 }] = { rect( x, 0, 1, 1 ) };
        m->pads.push_back( p );
        m->footprints.push_back( fp );
    };

    part( "J1", "Conn_01x02", 0 );
    part( "U1", "MCU", LEN );

    PHYS_TRACK t;
    t.net = "+3V3";
    t.li = 0;
    t.w = W;
    t.x1 = 0;
    t.y1 = 0;
    t.x2 = LEN;
    t.y2 = 0;
    m->tracks.push_back( t );
    return m;
}

} // namespace


BOOST_AUTO_TEST_SUITE( PointProbe )


BOOST_AUTO_TEST_CASE( MicrostripZ0 )
{
    auto m = board();
    json a = ANALYSIS::PointProbe( *m, { { "kind", "point_probe" }, { "x", 5 }, { "y", 0 }, { "layer", "F.Cu" },
                               { "analyses", json::array() }, { "auto", false } } );

    BOOST_REQUIRE_MESSAGE( a.value( "ok", false ), a.dump() );
    BOOST_CHECK_EQUAL( a["item"]["type"].get<std::string>(), "track" );
    BOOST_CHECK_EQUAL( a["stackup"]["line"].get<std::string>(), "microstrip" );

    std::optional<TRACE> tr = TraceOn( StackupOf( *m ), "F.Cu" );
    BOOST_REQUIRE( tr );
    BOOST_CHECK_CLOSE( a["line"]["z0_ohm"].get<double>(), Z0( *tr, W ), 0.1 );
    BOOST_CHECK_CLOSE( a["stackup"]["ref"][0]["h_mm"].get<double>(), 1.6 - 2 * T, 0.1 );

    // L C = er_eff / c^2 and sqrt(L / C) = Z0
    double l = a["line"]["l_nh_mm"].get<double>(), c = a["line"]["c_pf_mm"].get<double>();
    BOOST_CHECK_CLOSE( std::sqrt( l * 1e-6 / ( c * 1e-9 ) ), Z0( *tr, W ), 1 );
}


BOOST_AUTO_TEST_CASE( SupplyTrackDrop )
{
    auto m = board();
    json a = ANALYSIS::PointProbe( *m, { { "kind", "point_probe" }, { "x", LEN / 2 }, { "y", 0 }, { "layer", "F.Cu" },
                               { "current", 1.0 }, { "source", json::array( { "J1.1" } ) },
                               { "analyses", json::array( { "dc" } ) }, { "auto", false } } );

    BOOST_REQUIRE_MESSAGE( a.contains( "dc" ), a.dump() );

    // the track's last 0.5 mm at each end lies inside its 1 mm pad, whose copper shorts it: from the source pad's
    // edge to the midpoint is LEN / 2 - 0.5 mm of track alone
    const double R = RhoCu( 25 ) * ( ( LEN / 2 - 0.5 ) * 1e-3 ) / ( ( W * 1e-3 ) * ( T * 1e-3 ) );   // ohm
    const double v = 3.3 - 1.0 * R;

    BOOST_CHECK_CLOSE( a["dc"]["volts"].get<double>(), v, 0.1 );        // 0.1 % of 3.27 V
    BOOST_CHECK_CLOSE( a["dc"]["drop_mv"].get<double>(), R * 1000, 3 ); // within 3 %
    BOOST_CHECK_CLOSE( a["dc"]["current_a"].get<double>(), 1.0, 3 );
    BOOST_CHECK( a["dc"]["limit_a"].get<double>() > 0 );

    // the profile runs from the source through the probe to the load
    BOOST_REQUIRE( a.contains( "profile" ) );
    BOOST_CHECK_CLOSE( a["profile"]["probe_s_mm"].get<double>(), LEN / 2, 2 );
    BOOST_CHECK( a["profile"]["s_mm"].back().get<double>() > LEN * 0.95 );
}


BOOST_AUTO_TEST_CASE( BareBoard )
{
    auto m = board();
    json a = ANALYSIS::PointProbe( *m, { { "kind", "point_probe" }, { "x", LEN / 2 }, { "y", 5 }, { "auto", false } } );

    BOOST_REQUIRE_MESSAGE( a.value( "ok", false ), a.dump() );
    BOOST_CHECK_EQUAL( a["item"]["type"].get<std::string>(), "board" );
    BOOST_CHECK_EQUAL( a["at"]["layer"].get<std::string>(), "F.Cu" );
    BOOST_CHECK_CLOSE( a["stackup"]["copper_um"].get<double>(), 35, 0.1 );
    BOOST_CHECK_EQUAL( a["stackup"]["ref"][0]["layer"].get<std::string>(), "B.Cu" );
    BOOST_CHECK( !a.contains( "dc" ) );
    BOOST_CHECK( !a.contains( "line" ) );
}


BOOST_AUTO_TEST_CASE( GpioStates )
{
    // an MCU GPIO pulled up by a 10k to +3V3: it can be driven low or high, or released and pulled up
    auto m = board();
    auto pad = [&]( int fp, const std::string& num, const std::string& net, const std::string& fn,
                    const std::string& type )
    {
        PHYS_PAD p;
        p.fp = fp;
        p.number = num;
        p.net = net;
        p.pinFunction = fn;
        p.pinType = type;
        p.x = 30;
        p.y = 30;
        p.w = p.h = 0.5;
        p.on = { true, false };
        m->footprints[fp].pads.push_back( (int) m->pads.size() );
        m->pads.push_back( p );
    };

    PHYS_FP u;
    u.ref = "U2";
    u.value = "STM32F042K6";
    m->footprints.push_back( u );
    int ui = (int) m->footprints.size() - 1;
    pad( ui, "9", "SW", "PA3", "bidirectional" );
    pad( ui, "1", "+3V3", "VDD", "power_in" );

    PHYS_FP r;
    r.ref = "R1";
    r.value = "10k";
    m->footprints.push_back( r );
    int ri = (int) m->footprints.size() - 1;
    pad( ri, "1", "SW", "", "passive" );
    pad( ri, "2", "+3V3", "", "passive" );

    PHYS_TRACK t;
    t.net = "SW";
    t.li = 0;
    t.w = 0.2;
    t.x1 = 0;
    t.y1 = 8;
    t.x2 = 20;
    t.y2 = 8;
    m->tracks.push_back( t );

    json a = ANALYSIS::PointProbe( *m, { { "kind", "point_probe" }, { "x", 10 }, { "y", 8 }, { "layer", "F.Cu" },
                               { "analyses", json::array( { "states" } ) }, { "auto", false } } );

    BOOST_REQUIRE_MESSAGE( a.contains( "states" ), a.dump() );
    std::set<std::string> kinds;

    for( const json& st : a["states"]["states"] )
        kinds.insert( st.value( "kind", std::string() ) );

    BOOST_CHECK_MESSAGE( kinds.count( "driven_low" ), a["states"].dump() );
    BOOST_CHECK_MESSAGE( kinds.count( "released" ), a["states"].dump() );

    bool row = false;

    for( const json& v : a["values"] )
        row |= v.value( "group", std::string() ) == "states";

    BOOST_CHECK( row );
}


BOOST_AUTO_TEST_CASE( GpioLevelFromIoSupply )
{
    // a PMIC GPIO: VDDIO on "VDD" (no voltage in the name) and VBAT on +3V7. The GPIO's high level is VDD's,
    // which is not known; VBAT does not stand in for it
    auto m = board();
    auto pad = [&]( int fp, const std::string& num, const std::string& net, const std::string& fn,
                    const std::string& type )
    {
        PHYS_PAD p;
        p.fp = fp;
        p.number = num;
        p.net = net;
        p.pinFunction = fn;
        p.pinType = type;
        p.x = 30;
        p.y = 30;
        p.w = p.h = 0.5;
        p.on = { true, false };
        m->footprints[fp].pads.push_back( (int) m->pads.size() );
        m->pads.push_back( p );
    };

    PHYS_FP u;
    u.ref = "U2";
    u.value = "nPM1300-QEXX";
    m->footprints.push_back( u );
    int ui = (int) m->footprints.size() - 1;
    pad( ui, "8", "EN", "GPIO1", "bidirectional" );
    pad( ui, "12", "VDD", "VDDIO", "power_in" );
    pad( ui, "19", "+3V7", "VBAT", "power_in" );

    PHYS_TRACK t;
    t.net = "EN";
    t.li = 0;
    t.w = 0.2;
    t.x1 = 0;
    t.y1 = 8;
    t.x2 = 20;
    t.y2 = 8;
    m->tracks.push_back( t );

    json a = ANALYSIS::PointProbe( *m, { { "kind", "point_probe" }, { "x", 10 }, { "y", 8 }, { "layer", "F.Cu" },
                                         { "analyses", json::array( { "states" } ) }, { "auto", false } } );

    BOOST_REQUIRE_MESSAGE( a.contains( "states" ), a.dump() );

    for( const json& st : a["states"]["states"] )
    {
        if( st.value( "kind", std::string() ) == "driven_high" )
            BOOST_CHECK_MESSAGE( !st["voltage"].is_number() || st["voltage"].get<double>() < 3.6, st.dump() );

        BOOST_CHECK_MESSAGE( st.value( "source", std::string() ).find( "+3V7" ) == std::string::npos, st.dump() );
    }
}


BOOST_AUTO_TEST_SUITE_END()
