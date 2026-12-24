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

#include "ar_names.h"

#include <unordered_map>

#include "../board_physics.h"
#include "../si_check.h"

namespace ANALYSIS
{
namespace AR
{

namespace
{

const char* RF_CONTROL =
        R"((^|[/_\-(])(CS|NSS|SS|SCK|SCLK|CLK|MOSI|MISO|SDI|SDO|SDA|SCL|DIO\d*|GPIO\d*|IO\d+|IRQ|INT\d*|RST|RESET|NRST|BUSY|EN|ENABLE|TXD|RXD|CTS|RTS|PWR|SLEEP|WAKE|DATA|D\d+|LED|STATUS|BOOT|SEL|CTRL|CTL)\d*([_\-)]|$))";

template <typename V, typename F>
V memo( std::unordered_map<std::string, V>& aMap, const std::string& aKey, F aMake )
{
    auto it = aMap.find( aKey );

    if( it != aMap.end() )
        return it->second;

    if( aMap.size() > 200000 )
        aMap.clear();

    return aMap.emplace( aKey, aMake() ).first->second;
}

std::string netKindUncached( const std::string& net, bool paired )
{
    if( isSupply( net ) )
        return "supply";

    const std::vector<std::string> m = RxMatch( net, R"(^Net-\((.+)-([^-]+)\)$)", false );
    const bool                     autoNamed = !m.empty();
    std::string                    n;

    if( autoNamed )
    {
        n = m[2];
    }
    else
    {
        const size_t slash = net.rfind( '/' );
        n = slash == std::string::npos ? net : net.substr( slash + 1 );
    }

    // a net KiCad named after a supply pin (Net-(U3-VCC_RF), a GPS module's antenna supply output) is a supply
    if( autoNamed && isSupply( n ) )
        return "supply";

    if( autoNamed && Rx( n, R"(^(Pad)?\d+$)" ) )
        return "digital";

    if( Rx( n, R"(^(GPIO|GP|IO|P[A-Z]?)_?\d+([_.\-]|$))" ) )
        return "digital";   // a general-purpose pin broken out, whatever else it can do

    if( usualImpedance( net, false ) || ( Rx( n, R"(^(ANT\d*|RF\w*|ANTENNA)$)" ) && !Rx( n, RF_CONTROL ) )
        || ( autoNamed && Rx( m[1], R"(^(AE|ANT)\d+$)" ) ) )
        return "rf";

    if( Rx( n, R"((^|[_\-.])(SW|LX|PHASE|PH|BST|SWN|GATE|HG|LG|HDRV|LDRV|UGATE|LGATE)\d*([_\-.]|$))" )
        && !Rx( n, R"(SW(D|O|CLK|DIO))" ) && ( autoNamed || !Rx( n, R"(^SW\d+$)" ) ) )
        return "switching";

    if( autoNamed && Rx( n, R"(^(BOOT|CB|BS)$)" ) )
        return "switching";

    if( Rx( n, R"((^|[_\-.])(AIN|ADC|DAC|VREF|AREF|REF|MIC|AUDIO|AUD|LINE_?IN|LINE_?OUT|HP_?[LR]|SENSE|SNS|ISENSE|ISNS|VSENSE|THERM|NTC|XTAL|XIN|XOUT|XI|XO|XC|XL|OSC_?IN|OSC_?OUT|OSCI|OSCO|COMP|FB|VFB|ANALOG|ANA)[A-Z]?\d*([_\-.+]|$))" ) )
        return "analog";

    if( ( paired && pairName( net ) ) || Rx( n, R"((CLK|SCK|LRCK|CLOCK)\d*(_\w+)?$)" ) || Rx( n, R"((^|[_\-.])CK\d*$)" ) )
        return "fast";

    return "digital";
}

} // namespace

bool isSupply( const std::string& aNet )
{
    static thread_local std::unordered_map<std::string, bool> cache;
    return memo( cache, aNet, [&]() { return IsSupply( aNet ); } );
}

std::optional<PAIR_NAME> pairName( const std::string& aNet )
{
    static thread_local std::unordered_map<std::string, std::optional<PAIR_NAME>> cache;
    return memo( cache, aNet, [&]() { return PairName( aNet ); } );
}

double usualImpedance( const std::string& aNet, bool aPaired )
{
    static thread_local std::unordered_map<std::string, double> cache[2];
    return memo( cache[aPaired ? 1 : 0], aNet, [&]() { return UsualImpedance( aNet, aPaired ); } );
}

std::string netKind( const std::string& aNet, std::optional<bool> aPaired )
{
    const bool paired = aPaired ? *aPaired : Rx( aNet, R"((\+|-|_P|_N)\)?$)", false );
    static thread_local std::unordered_map<std::string, std::string> cache[2];
    return memo( cache[paired ? 1 : 0], aNet, [&]() { return netKindUncached( aNet, paired ); } );
}

bool isCritical( const std::string& aNet, const std::string& aKind )
{
    if( aKind == "rf" || usualImpedance( aNet, true ) == 90 )
        return true;

    static thread_local std::unordered_map<std::string, bool> cache;
    return memo( cache, aNet, [&]()
                 {
                     return Rx( aNet, R"((^|[\/_\-.(])(XTAL|XIN|XOUT|XI|XO|XC\d?|XL\d?|OSC(_?32K?)?_?(IN|OUT|I|O)|OSCI|OSCO|XTAL_?[PN]|X(32K?)_?[PN])\d*([_\-.)]|$))" );
                 } );
}

bool isGroundName( const std::string& aNet )
{
    static thread_local std::unordered_map<std::string, bool> cache;
    return memo( cache, aNet, [&]() { return Rx( aNet, R"(^\/?(GND|AGND|DGND|PGND|VSS))" ); } );
}

} // namespace AR
} // namespace ANALYSIS
