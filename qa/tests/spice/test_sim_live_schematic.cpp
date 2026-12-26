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

// The Simulate pane's schematic side on a real schematic, with the connectivity the editor, kicad-cli
// and the wasm engine build (SCHEMATIC::RebuildConnectivity), not only the legacy connection graph.

#include <qa_utils/wx_utils/unit_test_utils.h>

#include <eeschema_helpers.h>
#include <locale_io.h>
#include <schematic.h>
#include <sch_line.h>
#include <sch_screen.h>
#include <sim/sim_net_states_sch.h>
#include <sim/sim_probe.h>
#include <wildcards_and_files_ext.h>


namespace
{

class SIM_LIVE_SCHEMATIC_FIXTURE
{
public:
    // loaded as kicad-cli and the wasm engine load it: EESCHEMA_HELPERS builds the connectivity the
    // default engine publishes, and nothing fills the legacy per-item SCH_CONNECTION maps
    SIM_LIVE_SCHEMATIC_FIXTURE()
    {
        wxFileName fn( KI_TEST::GetEeschemaTestDataDir() );
        fn.AppendDir( "spice_netlists" );
        fn.AppendDir( "sim_live_led" );
        fn.SetName( "sim_live_led" );
        fn.SetExt( FILEEXT::KiCadSchematicFileExtension );

        m_schematic.reset( EESCHEMA_HELPERS::LoadSchematic( fn.GetFullPath(), true, false ) );
        BOOST_REQUIRE( m_schematic );
    }

    SCH_SHEET_PATH Root() { return m_schematic->Hierarchy().front(); }

protected:
    LOCALE_IO                  m_locale;
    std::unique_ptr<SCHEMATIC> m_schematic;
};

} // namespace


BOOST_FIXTURE_TEST_SUITE( SimLiveSchematic, SIM_LIVE_SCHEMATIC_FIXTURE )


// V1 -> /VIN -> R1 -> /OUT -> R2 -> GND, and /VIN -> R3 -> /LED_A -> D1 -> GND
BOOST_AUTO_TEST_CASE( WireCurrentsOnALoadedSchematic )
{
    // 1 mA down the divider: out of R1 at its pin 2, into R2 at its pin 1
    std::map<wxString, double> pins = { { wxS( "R1:2" ), -1e-3 }, { wxS( "R2:1" ), 1e-3 } };
    SIM_PROBE_REPORT           report;

    std::vector<SIM_WIRE_CURRENT> out = SIM_PROBE::WireCurrents( Root(), wxS( "/OUT" ), pins, &report );

    // the wire from R1 down to R2, in two pieces at the OUT label
    BOOST_REQUIRE_EQUAL( out.size(), 2 );

    for( const SIM_WIRE_CURRENT& c : out )
    {
        BOOST_CHECK_CLOSE( c.current, 1e-3, 1e-3 );
        BOOST_CHECK( c.start.y < c.end.y ? c.dir == 1 : c.dir == -1 ); // downward
    }

    // /VIN: three wires and a tee, 3 mA in from V1, 1 mA into R1 and 2 mA into R3
    std::map<wxString, double> vin = { { wxS( "V1:1" ), -3e-3 }, { wxS( "R1:1" ), 1e-3 }, { wxS( "R3:1" ), 2e-3 } };
    std::vector<SIM_WIRE_CURRENT> vinOut = SIM_PROBE::WireCurrents( Root(), wxS( "/VIN" ), vin );

    BOOST_CHECK_GE( vinOut.size(), 4 );

    double most = 0;

    for( const SIM_WIRE_CURRENT& c : vinOut )
        most = std::max( most, c.current );

    BOOST_CHECK_CLOSE( most, 3e-3, 1e-3 );
}


BOOST_AUTO_TEST_CASE( NetStatesInputOnALoadedSchematic )
{
    NET_STATE_INPUT in;
    wxString        error;

    BOOST_REQUIRE_MESSAGE( SIM_NET_STATES_SCH::Input( *m_schematic, wxS( "/OUT" ), nullptr, &in, &error ),
                           error.ToStdString() );

    // the divider: R1 to /VIN and R2 to GND, with their values
    std::map<std::string, const NET_STATE_RESISTOR*> byRef;

    for( const NET_STATE_RESISTOR& r : in.resistors )
        byRef[r.ref + ":" + r.pin] = &r;

    BOOST_REQUIRE_EQUAL( in.resistors.size(), 2 );
    BOOST_REQUIRE( byRef.count( "R1:2" ) && byRef.count( "R2:1" ) );
    BOOST_CHECK_EQUAL( byRef["R1:2"]->otherNet, "/VIN" );
    BOOST_CHECK_EQUAL( byRef["R2:1"]->otherNet, "GND" );
    BOOST_CHECK_CLOSE( byRef["R1:2"]->ohms, 1e3, 1e-9 );
    BOOST_CHECK_CLOSE( byRef["R2:1"]->ohms, 2e3, 1e-9 );

    NET_STATE_INPUT led;
    BOOST_REQUIRE_MESSAGE( SIM_NET_STATES_SCH::Input( *m_schematic, wxS( "/LED_A" ), nullptr, &led, &error ),
                           error.ToStdString() );

    bool anode = false;

    for( const NET_STATE_PIN& p : led.pins )
        anode |= p.ref == "D1" && p.number == "2";

    BOOST_CHECK( anode );

    BOOST_CHECK( !SIM_NET_STATES_SCH::Input( *m_schematic, wxS( "/NOT_A_NET" ), nullptr, &in, &error ) );
}


BOOST_AUTO_TEST_SUITE_END()
