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
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

#include <boost/test/unit_test.hpp>

#include <analysis/net_states.h>

#include <nlohmann/json.hpp>


namespace
{

NET_STATE_PIN gpio( const std::string& aRef, const std::string& aNum, const std::string& aName, double aSupply )
{
    NET_STATE_PIN p;
    p.ref = aRef;
    p.number = aNum;
    p.name = aName;
    p.type = "bidirectional";
    p.kind = "mcu";
    p.gpio = true;
    p.supply = { aSupply, "rail +3V3" };
    return p;
}


NET_STATE_RESISTOR res( const std::string& aRef, double aOhms, const std::string& aOther )
{
    NET_STATE_RESISTOR r;
    r.ref = aRef;
    r.pin = "1";
    r.otherPin = "2";
    r.ohms = aOhms;
    r.otherNet = aOther;
    return r;
}


const NET_STATE* find( const NET_STATE_RESULT& r, const std::string& aKind, const std::string& aNamePart = "" )
{
    for( const NET_STATE& s : r.states )
    {
        if( s.kind == aKind && s.name.find( aNamePart ) != std::string::npos )
            return &s;
    }

    return nullptr;
}


double currentOf( const NET_STATE& s, const std::string& aPin )
{
    for( const NET_STATE_CURRENT& c : s.currents )
    {
        if( c.pin == aPin )
            return c.current;
    }

    return NAN;
}


std::string readingOf( const NET_STATE& s, const std::string& aPin )
{
    for( const NET_STATE_READING& r : s.readings )
    {
        if( r.pin == aPin )
            return r.reads;
    }

    return "";
}

} // namespace


BOOST_AUTO_TEST_SUITE( NetStates )


BOOST_AUTO_TEST_CASE( RailNames )
{
    BOOST_CHECK_EQUAL( NET_STATES::RailVoltageOfName( "GND" ), 0 );
    BOOST_CHECK_EQUAL( NET_STATES::RailVoltageOfName( "/power/AGND" ), 0 );
    BOOST_CHECK_CLOSE( NET_STATES::RailVoltageOfName( "+3V3" ), 3.3, 1e-9 );
    BOOST_CHECK_CLOSE( NET_STATES::RailVoltageOfName( "+1V8" ), 1.8, 1e-9 );
    BOOST_CHECK_CLOSE( NET_STATES::RailVoltageOfName( "+5V" ), 5, 1e-9 );
    BOOST_CHECK_CLOSE( NET_STATES::RailVoltageOfName( "VCC_3.3V" ), 3.3, 1e-9 );
    BOOST_CHECK_CLOSE( NET_STATES::RailVoltageOfName( "-12V" ), -12, 1e-9 );
    BOOST_CHECK( std::isnan( NET_STATES::RailVoltageOfName( "SDA" ) ) );
    BOOST_CHECK( std::isnan( NET_STATES::RailVoltageOfName( "Net-(R1-Pad1)" ) ) );
}


BOOST_AUTO_TEST_CASE( PullUpToRailOfUnknownVoltage )
{
    // 10k to "VDD", a net whose name gives no voltage: the net is pulled, not floating
    NET_STATE_INPUT in;
    in.net = "/SCL";
    in.pins.push_back( gpio( "U1", "12", "P0.03", 3.3 ) );
    in.resistors.push_back( res( "R5", 10000, "VDD" ) );

    NET_STATE_RESULT r = NET_STATES::Analyze( in );
    BOOST_CHECK( !find( r, "floating" ) );

    const NET_STATE* rel = find( r, "released" );
    BOOST_REQUIRE( rel );
    BOOST_CHECK( rel->name.find( "R5 to VDD" ) != std::string::npos );
    BOOST_CHECK( !std::isfinite( rel->voltage ) );

    for( const std::string& c : rel->conditions )
        BOOST_CHECK( c.find( "add a pull-up" ) == std::string::npos );
}


BOOST_AUTO_TEST_CASE( PowerOutputOfUnknownVoltage )
{
    // a PMIC's VSYS output, its voltage given nowhere: a rail, not floating
    NET_STATE_INPUT in;
    in.net = "VSYS";
    NET_STATE_PIN out;
    out.ref = "U2";
    out.number = "20";
    out.name = "VSYS";
    out.type = "power_out";
    in.pins.push_back( out );

    NET_STATE_RESULT r = NET_STATES::Analyze( in );
    BOOST_CHECK( !find( r, "floating" ) );

    const NET_STATE* rail = find( r, "rail" );
    BOOST_REQUIRE( rail );
    BOOST_CHECK( !std::isfinite( rail->voltage ) );
    BOOST_CHECK( rail->name.find( "U2" ) != std::string::npos );
    BOOST_CHECK_EQUAL( r.role, "rail" );
}


BOOST_AUTO_TEST_CASE( OpenDrainBusWithPullUp )
{
    // I2C: an MCU GPIO, a sensor's open-drain SDA, 4.7k to +3V3
    NET_STATE_INPUT in;
    in.net = "/SDA";
    in.pins.push_back( gpio( "U1", "12", "PB7", 3.3 ) );

    NET_STATE_PIN sensor;
    sensor.ref = "U2";
    sensor.number = "4";
    sensor.name = "SDA";
    sensor.type = "open_collector";
    sensor.kind = "ic";
    sensor.supply = { 3.3, "rail +3V3" };
    sensor.vil = { 0.99, "datasheet p.7" };
    sensor.vih = { 2.31, "datasheet p.7" };
    in.pins.push_back( sensor );
    in.resistors.push_back( res( "R4", 4700, "+3V3" ) );

    NET_STATE_RESULT r = NET_STATES::Analyze( in );
    BOOST_CHECK_EQUAL( r.role, "digital" );

    const NET_STATE* rel = find( r, "released" );
    BOOST_REQUIRE( rel );
    BOOST_CHECK_CLOSE( rel->voltage, 3.3, 1e-6 );
    BOOST_CHECK( rel->name.find( "pulled up by R4" ) != std::string::npos );
    BOOST_CHECK_EQUAL( readingOf( *rel, "U2:4" ), "1" );
    BOOST_CHECK_EQUAL( readingOf( *rel, "U1:12" ), "1" );

    // the sensor pulls low: 3.3 V across 4.7k and its output resistance (typical 50 Ohm)
    const NET_STATE* low = find( r, "driven_low", "U2 SDA" );
    BOOST_REQUIRE( low );
    BOOST_CHECK_LT( low->voltage, 0.05 );
    BOOST_CHECK_CLOSE( currentOf( *low, "U2:4" ), 3.3 / 4750, 1 );   // sinks: into the pin
    BOOST_CHECK_EQUAL( readingOf( *low, "U1:12" ), "0" );
    BOOST_CHECK( low->estimated );                                    // the output resistance is typical

    // an open-drain pin cannot drive high
    BOOST_CHECK( !find( r, "driven_high", "U2 SDA" ) );

    // the GPIO's internal pull-down against the 4.7k pull-up: a divider 40k / 4.7k
    const NET_STATE* pd = find( r, "internal_pull_down", "U1 PB7" );
    BOOST_REQUIRE( pd );
    BOOST_CHECK_CLOSE( pd->voltage, 3.3 * 40e3 / 44.7e3, 1e-3 );
    BOOST_CHECK( pd->estimated );

    // the GPIO driving high while the sensor holds low: a short
    const NET_STATE* fight = find( r, "contention" );
    BOOST_REQUIRE( fight );
    BOOST_CHECK_GT( std::fabs( currentOf( *fight, "U1:12" ) ), 0.02 );
    BOOST_CHECK( !fight->conditions.empty() );
}


BOOST_AUTO_TEST_CASE( FloatingInput )
{
    NET_STATE_INPUT in;
    in.net = "/BTN";
    in.pins.push_back( gpio( "U1", "3", "PA0", 3.3 ) );

    NET_STATE_CAP c;
    c.ref = "C2";
    c.pin = "1";
    c.farads = 100e-9;
    c.otherNet = "GND";
    in.caps.push_back( c );

    NET_STATE_RESULT r = NET_STATES::Analyze( in );
    const NET_STATE* fl = find( r, "floating" );
    BOOST_REQUIRE( fl );
    BOOST_CHECK( std::isnan( fl->voltage ) );
    BOOST_CHECK_EQUAL( readingOf( *fl, "U1:3" ), "undefined" );
    BOOST_CHECK_GE( fl->conditions.size(), 2u );   // add a pull, the cap holds the level

    const NET_STATE* pu = find( r, "internal_pull_up" );
    BOOST_REQUIRE( pu );
    BOOST_CHECK_CLOSE( pu->voltage, 3.3, 1e-6 );
    BOOST_CHECK_EQUAL( readingOf( *pu, "U1:3" ), "1" );
}


BOOST_AUTO_TEST_CASE( DividerIntoAdc )
{
    NET_STATE_INPUT in;
    in.net = "/VSENSE";

    NET_STATE_PIN adc;
    adc.ref = "U1";
    adc.number = "7";
    adc.name = "PA1/ADC1";
    adc.type = "input";
    adc.kind = "mcu";
    adc.analog = true;
    adc.supply = { 3.3, "rail +3V3" };
    in.pins.push_back( adc );
    in.resistors.push_back( res( "R1", 100e3, "+12V" ) );
    in.resistors.push_back( res( "R2", 10e3, "GND" ) );

    NET_STATE_RESULT r = NET_STATES::Analyze( in );
    BOOST_CHECK_EQUAL( r.role, "analog" );

    const NET_STATE* div = find( r, "pulled", "Divider" );
    BOOST_REQUIRE( div );
    BOOST_CHECK_CLOSE( div->voltage, 12.0 * 10 / 110, 1e-6 );
    BOOST_CHECK_CLOSE( currentOf( *div, "R1:1" ), ( 12.0 * 10 / 110 - 12 ) / 100e3, 1e-6 );
    BOOST_CHECK_EQUAL( readingOf( *div, "U1:7" ), "in range" );
    BOOST_CHECK_EQUAL( div->source.find( "typical" ) != std::string::npos, true );   // the ADC span is typical

    const NET_STATE* range = find( r, "analog_range" );
    BOOST_REQUIRE( range );
    BOOST_CHECK_CLOSE( range->vmin, 12.0 * 10 / 110, 1e-6 );
}


BOOST_AUTO_TEST_CASE( RailAndPushPull )
{
    NET_STATE_INPUT in;
    in.net = "+3V3";
    NET_STATE_RESULT r = NET_STATES::Analyze( in );
    BOOST_CHECK_EQUAL( r.role, "rail" );
    BOOST_REQUIRE_EQUAL( r.states.size(), 1u );
    BOOST_CHECK_CLOSE( r.states[0].voltage, 3.3, 1e-9 );

    // a push-pull output into an input: high and low only, no released state
    NET_STATE_INPUT pp;
    pp.net = "/CLK";
    NET_STATE_PIN out;
    out.ref = "U3";
    out.number = "1";
    out.name = "Y";
    out.type = "output";
    out.kind = "ic";
    out.supply = { 5, "rail +5V" };
    NET_STATE_PIN inp = out;
    inp.ref = "U4";
    inp.name = "A";
    inp.type = "input";
    pp.pins = { out, inp };

    r = NET_STATES::Analyze( pp );
    BOOST_CHECK( !find( r, "released" ) && !find( r, "floating" ) );
    const NET_STATE* hi = find( r, "driven_high" );
    BOOST_REQUIRE( hi );
    BOOST_CHECK_CLOSE( hi->voltage, 5, 1e-9 );
    BOOST_CHECK_EQUAL( readingOf( *hi, "U4:1" ), "1" );
    BOOST_CHECK_EQUAL( readingOf( *find( r, "driven_low" ), "U4:1" ), "0" );
}


BOOST_AUTO_TEST_CASE( UnknownSupplyIsNotGuessed )
{
    NET_STATE_INPUT in;
    in.net = "/X";
    NET_STATE_PIN p;
    p.ref = "U9";
    p.number = "2";
    p.type = "tri_state";
    in.pins.push_back( p );

    NET_STATE_RESULT r = NET_STATES::Analyze( in );
    const NET_STATE* hi = find( r, "driven_high" );
    BOOST_REQUIRE( hi );
    BOOST_CHECK( std::isnan( hi->voltage ) );
    BOOST_CHECK( !hi->conditions.empty() );
    BOOST_CHECK_EQUAL( readingOf( *hi, "U9:2" ), "" );   // the driver does not read itself
}


BOOST_AUTO_TEST_CASE( JsonRoundTrip )
{
    nlohmann::json j = { { "net", "/SDA" },
                         { "measured", 3.29 },
                         { "pins", { { { "ref", "U1" }, { "number", "12" }, { "name", "PB7" },
                                       { "type", "bidirectional" }, { "kind", "mcu" }, { "gpio", true },
                                       { "facts", { { "supply", { { "value", 3.3 }, { "source", "rail +3V3" } } },
                                                    { "pull_up", { { "value", 35e3 },
                                                                   { "source", "datasheet p.98" } } } } } } } },
                         { "resistors", { { { "ref", "R4" }, { "pin", "1" }, { "ohms", 4700 },
                                            { "other_net", "+3V3" } } } } };

    NET_STATE_INPUT in = NET_STATES::InputFromJson( j );
    BOOST_CHECK_EQUAL( in.pins.size(), 1u );
    BOOST_CHECK_EQUAL( in.pins[0].pullUp.source, "datasheet p.98" );

    nlohmann::json again = NET_STATES::ToJson( in );
    BOOST_CHECK_EQUAL( NET_STATES::InputFromJson( again ).pins[0].pullUp.value, 35e3 );

    nlohmann::json out = NET_STATES::AnalyzeJson( j );
    BOOST_CHECK_EQUAL( out["net"], "/SDA" );
    BOOST_REQUIRE( out["states"].is_array() );

    bool matched = false;

    for( const auto& s : out["states"] )
    {
        if( s.value( "matches", false ) )
            matched = true;

        if( s["kind"] == "internal_pull_up" )
            BOOST_CHECK( s["source"].get<std::string>().find( "datasheet p.98" ) != std::string::npos );
    }

    BOOST_CHECK( matched );
}


BOOST_AUTO_TEST_SUITE_END()
