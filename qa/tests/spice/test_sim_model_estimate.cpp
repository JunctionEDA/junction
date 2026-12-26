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

#include <sim/sim_model_estimate.h>

#include <nlohmann/json.hpp>

using T = ELECTRICAL_PINTYPE;


namespace
{

SIM_ESTIMATE_PART part( const std::string& aRef, const std::string& aValue, const std::string& aLib,
                        std::vector<SIM_ESTIMATE_PIN> aPins )
{
    SIM_ESTIMATE_PART p;
    p.ref = aRef;
    p.value = aValue;
    p.libId = aLib;
    p.pins = std::move( aPins );
    return p;
}


const SIM_ESTIMATE_PARAM* param( const SIM_ESTIMATE& e, const std::string& aName )
{
    for( const SIM_ESTIMATE_PARAM& p : e.params )
    {
        if( p.name == aName )
            return &p;
    }

    return nullptr;
}


SIM_ESTIMATE_PART ams1117()
{
    return part( "U1", "AMS1117-3.3", "Regulator_Linear:AMS1117-3.3",
                 { { "1", "GND", T::PT_POWER_IN }, { "2", "VO", T::PT_POWER_OUT }, { "3", "VI", T::PT_POWER_IN } } );
}

} // namespace


BOOST_AUTO_TEST_SUITE( SimModelEstimate )


BOOST_AUTO_TEST_CASE( VoltagesAndFrequenciesInText )
{
    BOOST_CHECK_CLOSE( SIM_MODEL_ESTIMATE::VoltageIn( "3V3" ), 3.3, 1e-9 );
    BOOST_CHECK_CLOSE( SIM_MODEL_ESTIMATE::VoltageIn( "AMS1117-3.3" ), 3.3, 1e-9 );
    BOOST_CHECK_CLOSE( SIM_MODEL_ESTIMATE::VoltageIn( "LM7805" ), 5.0, 1e-9 );
    BOOST_CHECK_CLOSE( SIM_MODEL_ESTIMATE::VoltageIn( "BZX84C5V1" ), 5.1, 1e-9 );
    BOOST_CHECK_CLOSE( SIM_MODEL_ESTIMATE::VoltageIn( "HT7333" ), 3.3, 1e-9 );
    BOOST_CHECK( std::isnan( SIM_MODEL_ESTIMATE::VoltageIn( "STM32F103" ) ) );

    BOOST_CHECK_CLOSE( SIM_MODEL_ESTIMATE::FrequencyIn( "16MHz" ), 16e6, 1e-9 );
    BOOST_CHECK_CLOSE( SIM_MODEL_ESTIMATE::FrequencyIn( "32.768kHz" ), 32768, 1e-9 );
    BOOST_CHECK_CLOSE( SIM_MODEL_ESTIMATE::FrequencyIn( "8M" ), 8e6, 1e-9 );
}


BOOST_AUTO_TEST_CASE( Classes )
{
    BOOST_CHECK_EQUAL( SIM_MODEL_ESTIMATE::Classify( ams1117() ), "ldo" );
    BOOST_CHECK_EQUAL( SIM_MODEL_ESTIMATE::Classify( part( "D1", "LED_Red", "Device:LED", {} ) ), "led" );
    BOOST_CHECK_EQUAL( SIM_MODEL_ESTIMATE::Classify( part( "D2", "BZX84C5V1", "Diode:BZX84Cxx", {} ) ), "zener" );
    BOOST_CHECK_EQUAL( SIM_MODEL_ESTIMATE::Classify( part( "J1", "USB_C", "Connector:USB_C_Receptacle", {} ) ),
                       "connector" );
    BOOST_CHECK_EQUAL( SIM_MODEL_ESTIMATE::Classify( part( "U3", "LM358", "Amplifier_Operational:LM358", {} ) ),
                       "opamp" );
    BOOST_CHECK_EQUAL(
            SIM_MODEL_ESTIMATE::Classify( part( "U2", "STM32F103C8T6", "MCU_ST_STM32F1:STM32F103C8Tx", {} ) ), "mcu" );
    BOOST_CHECK_EQUAL( SIM_MODEL_ESTIMATE::Classify( part( "TP1", "TestPoint", "Connector:TestPoint", {} ) ),
                       "test_point" );
}


BOOST_AUTO_TEST_CASE( LdoFromValue )
{
    SIM_ESTIMATE e = SIM_MODEL_ESTIMATE::For( ams1117(), nullptr );

    BOOST_CHECK( e.estimated );
    BOOST_CHECK( e.simulated );
    BOOST_CHECK_EQUAL( e.kind, "ldo" );
    BOOST_CHECK_EQUAL( e.source, "typical values" );
    BOOST_CHECK_EQUAL( e.subckt, "EST_U1" );
    BOOST_REQUIRE_EQUAL( e.ports.size(), 3 );
    BOOST_CHECK( e.spice.find( ".subckt EST_U1 p1 p2 p3" ) != std::string::npos );
    BOOST_CHECK( e.spice.find( ".ends EST_U1" ) != std::string::npos );

    const SIM_ESTIMATE_PARAM* vout = param( e, "vout" );
    BOOST_REQUIRE( vout );
    BOOST_CHECK_CLOSE( vout->value, 3.3, 1e-9 );
    BOOST_CHECK_EQUAL( vout->from, "value" );

    // every port is sensed: the current into pin 3 (VI) is a vector of the instance
    BOOST_CHECK_EQUAL( e.CurrentVector( "XU1", "3" ), "I(v.xu1.vi3)" );
}


BOOST_AUTO_TEST_CASE( LdoFromDatasheet )
{
    nlohmann::json facts = { { "part", "TLV75533" },
                             { "vout", { { "typ", 3.3 }, { "page", 5 } } },
                             { "iq", { { "typ", 25e-6 }, { "page", 6 } } },
                             { "iout", { { "max", 0.5 }, { "page", 1 } } } };

    SIM_ESTIMATE_PART p = part( "U5", "TLV75533PDBV", "Regulator_Linear:TLV75533PDBV",
                                { { "1", "IN", T::PT_POWER_IN },
                                  { "2", "GND", T::PT_POWER_IN },
                                  { "3", "EN", T::PT_INPUT },
                                  { "4", "NC", T::PT_NC },
                                  { "5", "OUT", T::PT_POWER_OUT } } );

    SIM_ESTIMATE e = SIM_MODEL_ESTIMATE::For( p, &facts );

    BOOST_CHECK( e.simulated );
    BOOST_CHECK_EQUAL( e.source.rfind( "datasheet p.", 0 ), 0 );
    BOOST_REQUIRE( param( e, "iq" ) );
    BOOST_CHECK_CLOSE( param( e, "iq" )->value, 25e-6, 1e-9 );
    BOOST_CHECK_EQUAL( param( e, "iq" )->from, "datasheet p.6" );
    BOOST_REQUIRE( param( e, "i_limit" ) );
    BOOST_CHECK_CLOSE( param( e, "i_limit" )->value, 0.75, 1e-9 );

    // the NC pin is no port
    BOOST_CHECK_EQUAL( e.ports.size(), 4 );
}


BOOST_AUTO_TEST_CASE( LedAndDiodes )
{
    SIM_ESTIMATE led = SIM_MODEL_ESTIMATE::For(
            part( "D1", "LED_Blue", "Device:LED", { { "1", "K", T::PT_PASSIVE }, { "2", "A", T::PT_PASSIVE } } ),
            nullptr );

    BOOST_CHECK( led.simulated );
    BOOST_REQUIRE( param( led, "vf" ) );
    BOOST_CHECK_CLOSE( param( led, "vf" )->value, 3.0, 1e-9 );
    // anode first
    BOOST_REQUIRE_EQUAL( led.ports.size(), 2 );
    BOOST_CHECK_EQUAL( led.ports[0], "2" );
    BOOST_CHECK( led.spice.find( ".model DEST D(" ) != std::string::npos );

    nlohmann::json facts = { { "vf", { { "typ", 2.9 }, { "page", 3 } } } };
    SIM_ESTIMATE   ds = SIM_MODEL_ESTIMATE::For(
            part( "D1", "LED_Blue", "Device:LED", { { "1", "K", T::PT_PASSIVE }, { "2", "A", T::PT_PASSIVE } } ),
            &facts );
    BOOST_CHECK_CLOSE( param( ds, "vf" )->value, 2.9, 1e-9 );
    BOOST_CHECK_EQUAL( ds.source, "datasheet p.3" );

    SIM_ESTIMATE z = SIM_MODEL_ESTIMATE::For(
            part( "D2", "BZX84C5V1", "Diode:BZX84Cxx", { { "1", "K", T::PT_PASSIVE }, { "2", "A", T::PT_PASSIVE } } ),
            nullptr );
    BOOST_REQUIRE( param( z, "bv" ) );
    BOOST_CHECK_CLOSE( param( z, "bv" )->value, 5.1, 1e-9 );
}


BOOST_AUTO_TEST_CASE( OpampUnits )
{
    SIM_ESTIMATE e = SIM_MODEL_ESTIMATE::For( part( "U3", "LM358", "Amplifier_Operational:LM358",
                                                    { { "1", "~", T::PT_OUTPUT, 1 },
                                                      { "2", "-", T::PT_INPUT, 1 },
                                                      { "3", "+", T::PT_INPUT, 1 },
                                                      { "5", "+", T::PT_INPUT, 2 },
                                                      { "6", "-", T::PT_INPUT, 2 },
                                                      { "7", "~", T::PT_OUTPUT, 2 },
                                                      { "4", "V-", T::PT_POWER_IN, 3 },
                                                      { "8", "V+", T::PT_POWER_IN, 3 } } ),
                                              nullptr );

    BOOST_CHECK( e.simulated );
    BOOST_CHECK_EQUAL( e.kind, "opamp" );
    BOOST_CHECK( e.note.find( "2 single pole op-amps" ) == 0 );
    BOOST_CHECK_EQUAL( param( e, "gbw" )->from, "part family" );
}


BOOST_AUTO_TEST_CASE( McuSupplyPins )
{
    nlohmann::json facts = { { "active",
                               { { { "typ", 0.036 }, { "page", 41 }, { "label", "IDD run" } },
                                 { { "typ", 0.02 }, { "page", 41 } } } } };

    SIM_ESTIMATE e = SIM_MODEL_ESTIMATE::For( part( "U2", "STM32F103C8T6", "MCU_ST_STM32F1:STM32F103C8Tx",
                                                    { { "1", "VBAT", T::PT_POWER_IN },
                                                      { "10", "PA0", T::PT_BIDI },
                                                      { "23", "VSS", T::PT_POWER_IN },
                                                      { "24", "VDD", T::PT_POWER_IN },
                                                      { "35", "VSS", T::PT_POWER_IN },
                                                      { "36", "VDD", T::PT_POWER_IN } } ),
                                              &facts );

    BOOST_CHECK( e.simulated );
    BOOST_CHECK_CLOSE( param( e, "idd" )->value, 0.036, 1e-9 );
    BOOST_CHECK_EQUAL( param( e, "idd" )->from, "datasheet p.41" );
    BOOST_CHECK_CLOSE( param( e, "idd_per_pin" )->value, 0.012, 1e-9 );
}


BOOST_AUTO_TEST_CASE( ExcludedAndUnknown )
{
    SIM_ESTIMATE j = SIM_MODEL_ESTIMATE::For(
            part( "J1", "Conn_01x02", "Connector:Conn_01x02", { { "1", "Pin_1", T::PT_PASSIVE } } ), nullptr );
    BOOST_CHECK( !j.simulated );
    BOOST_CHECK( j.estimated );
    BOOST_CHECK( j.spice.empty() );

    // an LDO whose output voltage nothing says
    SIM_ESTIMATE l = SIM_MODEL_ESTIMATE::For(
            part( "U9", "LDO", "Regulator_Linear:Generic_LDO",
                  { { "1", "IN", T::PT_POWER_IN }, { "2", "GND", T::PT_POWER_IN }, { "3", "OUT", T::PT_POWER_OUT } } ),
            nullptr );
    BOOST_CHECK( !l.simulated );

    nlohmann::json j2 = SIM_MODEL_ESTIMATE::ToJson( l );
    BOOST_CHECK_EQUAL( j2["estimated"].get<bool>(), true );
    BOOST_CHECK_EQUAL( j2["simulated"].get<bool>(), false );
}


BOOST_AUTO_TEST_CASE( McuDrivesAPinThatLightsAnLed )
{
    SIM_ESTIMATE_PART mcu = part( "U2", "STM32G031K8Tx", "MCU_ST_STM32G0:STM32G031K8Tx",
                                  { { "1", "VDD", T::PT_POWER_IN },
                                    { "2", "VSS", T::PT_POWER_IN },
                                    { "3", "PA5", T::PT_BIDI },
                                    { "4", "PA6", T::PT_BIDI } } );

    // nothing on the schematic uses it as an output: every I/O is high impedance
    SIM_ESTIMATE idle = SIM_MODEL_ESTIMATE::For( mcu, nullptr );
    BOOST_REQUIRE( idle.simulated );
    BOOST_CHECK( idle.spice.find( "RO1" ) == std::string::npos );
    BOOST_CHECK( idle.note.find( "outputs are not driven" ) != std::string::npos );

    // PA6 drives an LED through a resistor: driven high through VDD - VOH at the typical 8 mA (50 Ohm)
    mcu.pins[3].drivesLoad = true;
    SIM_ESTIMATE e = SIM_MODEL_ESTIMATE::For( mcu, nullptr );

    BOOST_REQUIRE( e.simulated );
    BOOST_CHECK( e.spice.find( "RO1 n1 n4 50" ) != std::string::npos );
    BOOST_CHECK( e.note.find( "PA6 driven high" ) != std::string::npos );
    BOOST_REQUIRE( param( e, "rout_high" ) );
    BOOST_CHECK_CLOSE( param( e, "rout_high" )->value, 50, 1e-9 );
    BOOST_CHECK( e.spice.find( "RLK" ) != std::string::npos ); // PA5 still leaks to ground only
}


BOOST_AUTO_TEST_SUITE_END()
