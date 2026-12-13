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

#include "design_inputs.h"

#include <algorithm>
#include <cmath>
#include <map>
#include <regex>
#include <set>

using json = nlohmann::json;

namespace ANALYSIS
{

namespace
{

bool rx( const std::string& s, const char* re )
{
    return std::regex_search( s, std::regex( re, std::regex::icase ) );
}


std::string up( std::string s )
{
    std::transform( s.begin(), s.end(), s.begin(), []( unsigned char c ) { return std::toupper( c ); } );
    return s;
}


/// "4.7k", "4k7", "453k", "39", "0R", "1M", "100R", "2.2 Ω" as ohms; < 0 when it does not read.
double parseOhms( const std::string& aText )
{
    std::smatch m;
    std::string t = aText;

    if( std::regex_search( t, m, std::regex( R"(^\s*(\d+)([RKM])(\d+))", std::regex::icase ) ) )
    {
        double v = std::stod( m[1].str() + "." + m[3].str() );
        char   u = (char) std::toupper( m[2].str()[0] );
        return v * ( u == 'K' ? 1e3 : u == 'M' ? 1e6 : 1 );
    }

    if( std::regex_search( t, m, std::regex( R"(^\s*(\d+(?:\.\d+)?)\s*([kKmM]|meg|MEG)?\s*(R|Ω|ohms?|\xE2\x84\xA6)?\b)" ) ) )
    {
        double      v = std::stod( m[1].str() );
        std::string u = m[2].str();

        if( u == "k" || u == "K" )
            v *= 1e3;
        else if( u == "M" || u == "meg" || u == "MEG" )
            v *= 1e6;
        else if( u == "m" )
            v *= 1e-3;

        return v;
    }

    return -1;
}


/// "50mA", "0.2 A", "120uA" as amps; < 0 when it does not read.
double parseAmps( const std::string& aText )
{
    std::smatch m;

    if( !std::regex_search( aText, m, std::regex( R"((\d+(?:\.\d+)?)\s*(m|u|µ|μ|n)?A\b)" ) ) )
    {
        if( std::regex_match( aText, m, std::regex( R"(\s*(\d+(?:\.\d+)?)\s*)" ) ) )
            return std::stod( m[1].str() );

        return -1;
    }

    double      v = std::stod( m[1].str() );
    std::string u = m[2].str();
    return u == "m" ? v * 1e-3 : u == "n" ? v * 1e-9 : u.empty() ? v : v * 1e-6;
}


std::string mpnOf( const PHYS_FP& f )
{
    std::string m = f.Field( R"(^(mpn|manufacturer[ _]?part[ _]?(number|no\.?)?|mfr[ _.]?part[ _]?(number|no\.?)?|part[ _]?number|mfn|pn)$)" );
    return m.empty() ? f.value : m;
}


std::string descOf( const PHYS_FP& f )
{
    return f.Field( R"(^(description|desc|ki_description)$)" );
}


std::string urlOf( const PHYS_FP& f )
{
    std::string u = f.Field( R"(^datasheet$)" );

    if( u == "~" || u.empty() )
        return "";

    if( !rx( u, R"(^https?://|\.pdf$)" ) )
        return "";

    return u;
}


std::string sci( double v, const char* aUnit )
{
    if( !std::isfinite( v ) )
        return "?";

    double a = std::fabs( v );

    if( a >= 1 || a == 0 )
        return Num( v, 3 ) + " " + aUnit;

    if( a >= 1e-3 )
        return Num( v * 1e3, 2 ) + " m" + aUnit;

    return Num( v * 1e6, 1 ) + " µ" + aUnit;
}


const json* factOf( const json& aFacts, const std::string& aRef )
{
    if( !aFacts.is_object() )
        return nullptr;

    auto it = aFacts.find( aRef );

    if( it == aFacts.end() || !it->is_object() || it->contains( "error" ) )
        return nullptr;

    return &*it;
}


double rowBest( const json& r )
{
    if( !r.is_object() )
        return NAN;

    for( const char* k : { "typ", "max", "min" } )
        if( r.contains( k ) && r[k].is_number() )
            return r[k].get<double>();

    return NAN;
}


double rowUpper( const json& r )
{
    if( !r.is_object() )
        return NAN;

    for( const char* k : { "max", "typ", "min" } )
        if( r.contains( k ) && r[k].is_number() )
            return r[k].get<double>();

    return NAN;
}


int rowPage( const json& r )
{
    return r.is_object() ? r.value( "page", 0 ) : 0;
}


// ---------------------------------------------------------------- what a part is

std::string kindOf( const PHYS_FP& f )
{
    const std::string& ref = f.ref;
    std::string        text = up( f.value + " " + mpnOf( f ) + " " + descOf( f ) + " " + f.lib );

    if( rx( ref, R"(^(FID|TP|MH|H|MK|LOGO|G)\d)" ) || rx( text, R"(FIDUCIAL|TESTPOINT|MOUNTINGHOLE)" ) )
        return "none";

    if( rx( ref, R"(^C\d)" ) )
        return "capacitor";

    if( rx( ref, R"(^(R|RN|RA)\d)" ) )
        return "resistor";

    if( rx( ref, R"(^FB\d)" ) || rx( text, R"(FERRITE)" ) )
        return "ferrite";

    if( rx( ref, R"(^L\d)" ) )
        return "inductor";

    if( rx( ref, R"(^(F|PTC)\d)" ) || rx( text, R"(\bFUSE\b|POLYFUSE|PTC)" ) )
        return "fuse";

    if( rx( ref, R"(^(D|LED)\d)" ) )
        return rx( text, R"(LED|LIGHT EMITTING)" ) ? "led" : rx( text, R"(TVS|ESD|ZENER)" ) ? "esd" : "diode";

    if( rx( ref, R"(^(J|P|CN|USB|X|CON)\d)" ) && !rx( text, R"(OSC|CRYSTAL|XTAL)" ) )
        return "connector";

    if( rx( ref, R"(^(SW|S|BTN|K)\d)" ) )
        return "switch";

    if( rx( ref, R"(^Q\d)" ) )
        return "transistor";

    if( rx( ref, R"(^(Y|X)\d)" ) )
        return f.pads.size() >= 4 && rx( text, R"(OSC|\bASE|\bASV|\bSIT\d|DSC\d|CLOCK)" ) ? "oscillator" : "crystal";

    if( rx( text, R"(TPS5120|TPS51100|TPS51206|TPS51116|RT9199|LP2996|LP2997|LP2998|NCP51\d\d|SINK.{0,10}SOURCE|DDR TERMINATION|VTT REG|TERMINATION REGULATOR)" ) )
        return "vtt";

    if( rx( text, R"(BOOST|STEP.?UP|TPS61\d|MT3608|SX1308|TLV61\d|XL6009)" ) )
        return "boost";

    if( rx( text, R"(\bLDO\b|LOW.?DROPOUT|LINEAR REG|AMS1117|AP2112|AP7\d|TLV7\d|TLV1117|LM1117|LP2985|LP5907|LP38|XC62|ME62|HT7\d|RT9\d|MCP17|NCP1117|LD1117|LD39|SPX3819|MIC5\d|TPS7\d|TLV755|\b78\d\d|L78|\b79\d\d)" ) )
        return "ldo";

    if( rx( text, R"(BUCK|STEP.?DOWN|DC.?DC|SYNCHRONOUS.*CONVERTER|TPS6\d|TPS5[4-6]\d|TLV62|LMR\d|MP1[45]\d|MP2\d|SY8\d|AP63|RT8\d|LM267|LM2596|TPS54|TPS56)" ) )
        return "buck";

    if( rx( text, R"(^XC\d|\bXC[0-9]|XCZU|ICE40|ICE5LP|LFE5|LCMXO|LIFCL|EP4C|\b10M\d|5CE[A-Z]|GW1N|GW2A|FPGA)" ) )
        return "fpga";

    if( rx( text, R"(FLASH|EEPROM|\bW25|IS25|MX25|GD25|AT25|SST26|S25FL|N25Q|MT25|24LC|\b24C\d|AT24)" ) )
        return "flash";

    if( rx( text, R"(DDR|SDRAM|\bMT4[0-2]|\bMT5[2-3]|\bMT6[0-2]|\bK4[ABEFHU]|\bH5[ATAN]|\bH9|\bIS4[36]|\bNT5|\bW63|\bW97|\bW94|AS4C|\bEDB|LPDDR)" ) )
        return "dram";

    if( rx( text, R"(CP210|CH340|CH343|CH9102|FT232|FT2232|FT230|FT231|PL2303|CY7C65|USB.{0,8}UART|USB.{0,8}SERIAL)" ) )
        return "usb_bridge";

    if( rx( text, R"(\bTPD\d|USBLC|\bESD|\bTVS|PESD|SRV05|PRTR|RCLAMP)" ) )
        return "esd";

    if( rx( text, R"(STM32|ESP32|ESP8266|RP2040|RP2350|NRF5|ATMEGA|ATTINY|ATSAM|SAMD\d|PIC\d|MSP430|CH32|CH5[5-9]\d|GD32|EFM32|EFR32|\bLPC\d|MIMXRT|IMX\d|CC26|CC13|BL60|W80|MICROCONTROLLER|\bMCU\b)" ) )
        return "mcu";

    if( rx( ref, R"(^(U|IC|M|MOD|A|PS|VR|REG)\d)" ) )
        return "ic";

    return "other";
}


bool isRegulator( const std::string& k )
{
    return k == "ldo" || k == "buck" || k == "vtt" || k == "boost";
}


/// The figures for a kind with no datasheet and no field: amps at its supply (a typical design, said so).
struct CLASS_FIGURE
{
    const char* re;
    double      amps;
    const char* what;
};

const std::vector<CLASS_FIGURE>& mcuFigures()
{
    static const std::vector<CLASS_FIGURE> T = {
        { "ESP32-S3|ESP32S3", 0.12, "an ESP32-S3 working with its radio (peaks of 0.35 A)" },
        { "ESP32-C3|ESP32C3|ESP32-C6|ESP32C6", 0.08, "an ESP32-C3/C6 working with its radio" },
        { "ESP32", 0.12, "an ESP32 working with its radio (peaks of 0.35 A)" },
        { "ESP8266", 0.08, "an ESP8266 working with its radio" },
        { "RP2350", 0.03, "an RP2350 at full speed" },
        { "RP2040", 0.025, "an RP2040 at full speed" },
        { "STM32H7", 0.2, "an STM32H7 at full speed" },
        { "STM32MP2", 0.8, "an STM32MP2 running Linux" },
        { "STM32MP1", 0.5, "an STM32MP1 running Linux" },
        { "STM32[FGL]4|STM32F7|STM32G4", 0.04, "an STM32 Cortex-M4/M7 at full speed" },
        { "STM32", 0.012, "an STM32 at full speed" },
        { "NRF5", 0.008, "an nRF52 with its radio" },
        { "ATMEGA|ATTINY", 0.01, "an AVR at full speed" },
        { "IMX8|IMX9", 1.0, "an i.MX application processor" },
        { "IMX", 0.5, "an i.MX application processor" },
        { "CH5[5-9]", 0.008, "a WCH BLE MCU" },
        { ".", 0.02, "a microcontroller at full speed" },
    };
    return T;
}


const std::vector<CLASS_FIGURE>& icFigures()
{
    static const std::vector<CLASS_FIGURE> T = {
        { "LAN87|KSZ80|DP838|RTL8201|LAN8742|KSZ9031|RTL8211|88E1", 0.12, "an Ethernet PHY linked" },
        { "USB2514|USB2517|FE1\\.1|GL850|TUSB", 0.08, "a USB hub working" },
        { "CODEC|WM8|SGTL|TLV320|PCM5|PCM18", 0.02, "an audio codec playing" },
        { "OPA|LMV|LM358|MCP60|TLV9|AD8|ADA4", 0.001, "an op-amp" },
        { "74|SN74|TXS|TXB|NC7", 0.001, "a logic part" },
        { "BME|BMP|BMI|LSM|LIS|MPU|ICM|SHT|HDC|TMP|MAX3", 0.001, "a sensor" },
        { "CAN|TCAN|MCP25|SN65HVD|MAX485|THVD|ADM", 0.01, "a line transceiver idle" },
        { ".", 0.005, "a small chip" },
    };
    return T;
}


double sizeFactor( const std::string& text, double aDefault )
{
    std::smatch m;

    // Xilinx 7 series: XC7A35T -> 35 (thousand-ish logic cells x 1000)
    if( std::regex_search( text, m, std::regex( R"(XC7[ASKZ](\d{2,3}))" ) ) )
        return std::stod( m[1].str() ) / 35.0;

    if( std::regex_search( text, m, std::regex( R"(LFE5U?M?-?(\d{2}))" ) ) )
        return std::stod( m[1].str() ) / 45.0;

    return aDefault;
}


// ---------------------------------------------------------------- DDR

std::string ddrFamilyOf( const std::string& text )
{
    if( rx( text, R"(LPDDR4|MT53|K4F|H9H)" ) )
        return "lpddr4";

    if( rx( text, R"(DDR4|MT40A|K4A|H5AN|IS43QR|NT5AD|AS4C\d+M\d+D4|W634GU)" ) )
        return "ddr4";

    if( rx( text, R"(DDR2|MT47H|K4T|H5PS|IS43DR|NT5TU)" ) )
        return "ddr2";

    if( rx( text, R"(DDR3|MT41[JK]|K4B|H5TQ|H5TC|IS43TR|NT5CC|NT5CB|AS4C\d+M\d+D3|W63[1-2])" ) )
        return "ddr3";

    return "";
}


/// The memory's speed grade as a data rate (MT/s), from its part number.
double memoryRate( const std::string& mpn, std::string& aGrade )
{
    std::string u = up( mpn );
    std::smatch m;

    struct G
    {
        const char* re;
        double      rate;
    };

    // Micron DDR3 / DDR4 (-062E 3200, -075E 2666, -083E 2400, -093 2133, -107 1866, -125 1600, -15E 1333, -187E 1066)
    static const G MICRON[] = { { "-062", 3200 }, { "-068", 2933 }, { "-075", 2666 }, { "-083", 2400 }, { "-093", 2133 },
                                { "-107", 1866 }, { "-125", 1600 }, { "-15", 1333 },  { "-187", 1066 }, { "-25", 800 },
                                { "-3", 667 } };

    if( rx( u, R"(^MT4[01])" ) || rx( u, R"(^MT47)" ) )
    {
        for( const G& g : MICRON )
        {
            if( std::regex_search( u, m, std::regex( std::string( g.re ) + R"([A-Z]?(\b|:|$))" ) ) )
            {
                aGrade = g.re;
                return g.rate;
            }
        }
    }

    // ISSI IS43TR...-107M 1866, -125K 1600, -15H 1333; Alliance AS4C...-10 1866, -12 1600, -15 1333
    if( std::regex_search( u, m, std::regex( R"(-(\d{2,3})[A-Z]{0,2}\b)" ) ) && rx( u, R"(^(IS4[36]|AS4C|NT5))" ) )
    {
        int g = std::stoi( m[1].str() );
        aGrade = "-" + m[1].str();

        static const std::map<int, double> T = { { 75, 2666 }, { 83, 2400 }, { 93, 2133 }, { 107, 1866 }, { 10, 1866 },
                                                 { 125, 1600 }, { 12, 1600 }, { 15, 1333 }, { 187, 1066 }, { 18, 1066 },
                                                 { 25, 800 } };
        auto it = T.find( g );

        if( it != T.end() )
            return it->second;
    }

    // Samsung K4B/K4A: the speed letters after the package (-BCMA 1866, -BCK0 1600, -BCH9 1333, -BCPB 2133)
    if( rx( u, R"(^K4[AB])" ) && std::regex_search( u, m, std::regex( R"(-[A-Z]{2}(MA|K0|H9|PB|RC|TD|WE)\b)" ) ) )
    {
        static const std::map<std::string, double> T = { { "MA", 1866 }, { "K0", 1600 }, { "H9", 1333 }, { "PB", 2133 },
                                                          { "RC", 2400 }, { "TD", 2666 }, { "WE", 3200 } };
        aGrade = m[1].str();
        return T.at( m[1].str() );
    }

    // SK hynix H5TQ...-PB 1600, -RD 1866, -H9 1333; H5AN...-UH 2400, -VK 2666, -XN 3200
    if( rx( u, R"(^H5)" ) && std::regex_search( u, m, std::regex( R"(-?(PB|RD|H9|TE|UH|VK|XN)[A-Z]?$)" ) ) )
    {
        static const std::map<std::string, double> T = { { "PB", 1600 }, { "RD", 1866 }, { "H9", 1333 }, { "TE", 2133 },
                                                          { "UH", 2400 }, { "VK", 2666 }, { "XN", 3200 } };
        aGrade = m[1].str();
        return T.at( m[1].str() );
    }

    return 0;
}


/// The fastest the controller runs the memory (MT/s): AMD DS181/DS182/DS189 memory PHY rates, and a few processors.
double controllerRate( const std::string& text, const std::string& family, bool lowVoltage, std::string& aWhy )
{
    std::string u = up( text );
    std::smatch m;

    if( std::regex_search( u, m, std::regex( R"(XC7([ASKZ])\d+[A-Z]*-(\d)L?)" ) ) )
    {
        char fam = m[1].str()[0];
        int  grade = std::stoi( m[2].str() );
        double r = 0;

        if( fam == 'K' )
            r = family == "ddr3" ? ( grade >= 3 ? 1866 : grade == 2 ? 1600 : 1333 ) : 0;
        else if( fam == 'Z' )
            r = family == "ddr3" ? 1066 : 0;   // the processor's own DDR controller
        else   // Artix-7, Spartan-7: wire-bond and flip-chip HR banks
            r = family == "ddr3" ? ( lowVoltage ? ( grade >= 2 ? 800 : 667 ) : ( grade >= 3 ? 1066 : grade == 2 ? 800 : 667 ) )
                : family == "ddr2" ? ( grade >= 2 ? 800 : 667 ) : 0;

        if( r > 0 )
        {
            aWhy = std::string( fam == 'K' ? "Kintex-7" : fam == 'Z' ? "Zynq-7000" : fam == 'A' ? "Artix-7" : "Spartan-7" ) + " speed grade -"
                   + std::to_string( grade ) + " runs " + up( family ) + ( lowVoltage ? "L" : "" ) + " at up to " + Num( r, 0 )
                   + " MT/s (AMD data sheet, memory interface PHY rates)";
            return r;
        }
    }

    struct P
    {
        const char* re;
        const char* fam;
        double      rate;
        const char* name;
    };

    static const P T[] = { { "STM32MP25", "ddr4", 2400, "STM32MP25" }, { "STM32MP25", "lpddr4", 2400, "STM32MP25" },
                           { "STM32MP25", "ddr3", 2133, "STM32MP25" }, { "STM32MP1", "ddr3", 1066, "STM32MP1" },
                           { "IMX8M", "ddr4", 2400, "i.MX 8M" },       { "IMX8M", "lpddr4", 3200, "i.MX 8M" },
                           { "IMX6", "ddr3", 1066, "i.MX 6" },         { "AM335", "ddr3", 800, "AM335x" },
                           { "XCZU", "ddr4", 2400, "Zynq UltraScale+" } };

    for( const P& p : T )
    {
        if( rx( u, p.re ) && family == p.fam )
        {
            aWhy = std::string( p.name ) + " runs " + up( family ) + " at up to " + Num( p.rate, 0 ) + " MT/s";
            return p.rate;
        }
    }

    return 0;
}

} // namespace


DESIGN_INPUTS DesignInputs( const PHYSICS& m, const json& aFacts )
{
    DESIGN_INPUTS out;
    const int     F = (int) m.footprints.size();

    std::map<std::string, std::vector<int>> netPads;

    for( size_t i = 0; i < m.pads.size(); i++ )
        if( !m.pads[i].net.empty() )
            netPads[m.pads[i].net].push_back( (int) i );

    std::vector<std::string> kinds( F );
    std::map<std::string, int> byRef;

    for( int i = 0; i < F; i++ )
    {
        kinds[i] = m.footprints[i].dnp ? "none" : kindOf( m.footprints[i] );
        byRef[m.footprints[i].ref] = i;
    }

    auto padsOn = [&]( int fi, const std::string& net )
    {
        std::vector<int> r;

        for( int p : m.footprints[fi].pads )
            if( m.pads[p].net == net )
                r.push_back( p );

        return r;
    };

    auto netsOf = [&]( int fi )
    {
        std::vector<std::string> r;

        for( int p : m.footprints[fi].pads )
        {
            const std::string& n = m.pads[p].net;

            if( !n.empty() && !IsGround( n ) && std::find( r.begin(), r.end(), n ) == r.end() )
                r.push_back( n );
        }

        return r;
    };

    // ---- the supply rails by name
    std::set<std::string> rails;

    for( const auto& [net, pads] : netPads )
    {
        if( IsGround( net ) || rx( net, R"(^unconnected-)" ) )
            continue;

        std::string b = Bare( net );

        if( IsSupply( net ) || rx( b, R"(^[+-]?\d+V\d*|^\+|^(V(USB|IN|SYS|BUS|BAT|CC\w*|DD\w*|IO|TT|REF|PP|MAIN|EXT|5|3V3))\b|(^|_)(VTT|VDDQ|VCCO\w*|VCCINT|VCCAUX|VCORE|PWR)$)" ) )
            rails.insert( net );
    }

    std::map<std::string, DI_RAIL> railInfo;

    auto railOf = [&]( const std::string& net ) -> DI_RAIL&
    {
        DI_RAIL& r = railInfo[net];

        if( r.net.empty() )
        {
            r.net = net;
            double v = VoltsOf( net );

            if( v > 0 )
            {
                r.volts = v;
                r.voltsFrom = "its name";
            }
        }

        return r;
    };

    // ---- the regulators: input, output (through the inductor of a buck), feedback divider
    struct REG
    {
        int                      fi;
        std::string              kind;
        std::vector<std::string> inputs;
        std::string              output;
        std::string              outPad;   ///< the pad holding the output: the regulator's pin, or the inductor's
        int                      inductor = -1;
        std::string              bias;     ///< a VTT regulator's own supply
        double                   iout = 0, iin = 0, loss = 0, inductorLoss = 0;
        double                   eff = NAN;
        std::string              effFrom;
    };

    std::vector<REG> regs;
    static const std::regex OUT_PIN( R"(^(V?OUT\d*|VO\d*|OUTPUT|VREG|VDD_?OUT|LDO_?OUT|VTT|VO_?TT)$)", std::regex::icase );
    static const std::regex IN_PIN( R"(^(VIN|IN|INPUT|VI|VCC_?IN|V_?IN\d*|PVIN|AVIN|VLDOIN)$)", std::regex::icase );
    static const std::regex SW_PIN( R"(^(SW\d*|LX\d*|PH|L)$)", std::regex::icase );
    static const std::regex FB_PIN( R"(^(FB|ADJ|VFB|VSENSE|VOSNS|SENSE)$)", std::regex::icase );

    for( int fi = 0; fi < F; fi++ )
    {
        if( !isRegulator( kinds[fi] ) )
            continue;

        const PHYS_FP&           f = m.footprints[fi];
        REG                      g;
        g.fi = fi;
        g.kind = kinds[fi];
        std::vector<std::string> nets = netsOf( fi );

        // a pin's name says it
        for( int p : f.pads )
        {
            const PHYS_PAD& pd = m.pads[p];

            if( pd.net.empty() || IsGround( pd.net ) )
                continue;

            if( std::regex_match( pd.pinFunction, OUT_PIN ) && g.output.empty() )
            {
                g.output = pd.net;
                g.outPad = pd.Name( m );
            }
            else if( std::regex_match( pd.pinFunction, IN_PIN )
                     && std::find( g.inputs.begin(), g.inputs.end(), pd.net ) == g.inputs.end() )
            {
                g.inputs.push_back( pd.net );
            }
        }

        // a buck: the net of a pin that goes through an inductor to another net is its switch node
        if( g.kind == "buck" || g.kind == "boost" )
        {
            for( const std::string& n : nets )
            {
                if( rails.count( n ) )
                    continue;

                for( int p : netPads[n] )
                {
                    int ofi = m.pads[p].fp;

                    if( ofi == fi || kinds[ofi] != "inductor" || m.footprints[ofi].pads.size() != 2 )
                        continue;

                    for( int q : m.footprints[ofi].pads )
                    {
                        if( m.pads[q].net != n && !m.pads[q].net.empty() && !IsGround( m.pads[q].net ) )
                        {
                            if( g.kind == "buck" )
                            {
                                g.output = m.pads[q].net;
                                g.outPad = m.pads[q].Name( m );
                            }
                            else if( std::find( g.inputs.begin(), g.inputs.end(), m.pads[q].net ) == g.inputs.end() )
                            {
                                g.inputs.push_back( m.pads[q].net );
                            }

                            g.inductor = ofi;
                        }
                    }
                }

                if( g.inductor >= 0 )
                    break;
            }
        }

        if( g.kind == "vtt" && g.output.empty() )
        {
            for( const std::string& n : nets )
            {
                if( rx( Bare( n ), R"(VTT)" ) )
                {
                    g.output = n;
                    g.outPad = m.pads[padsOn( fi, n ).front()].Name( m );
                    break;
                }
            }
        }

        // the rails it touches, by voltage: an LDO's output is its lowest, its input the highest
        std::vector<std::string> touched;

        for( const std::string& n : nets )
            if( rails.count( n ) && n != g.output && !rx( Bare( n ), R"(VREF)" ) )
                touched.push_back( n );

        std::stable_sort( touched.begin(), touched.end(),
                          []( const std::string& a, const std::string& b ) { return VoltsOf( a ) > VoltsOf( b ); } );

        if( g.output.empty() && touched.size() >= 2 && g.kind != "boost" )
        {
            g.output = touched.back();
            g.outPad = m.pads[padsOn( fi, g.output ).front()].Name( m );
            touched.pop_back();
        }

        if( g.kind == "vtt" )
        {
            // the power comes from the memory's supply (twice VTT), the rest is the chip's own bias supply
            double vtt = VoltsOf( g.output );

            for( const std::string& n : touched )
            {
                double v = VoltsOf( n );

                if( g.inputs.empty() && ( v < 0 || v < 2.0 || ( vtt > 0 && std::fabs( v - 2 * vtt ) < 0.2 ) ) )
                    g.inputs.push_back( n );
                else if( g.bias.empty() && n != ( g.inputs.empty() ? "" : g.inputs[0] ) )
                    g.bias = n;
            }
        }
        else if( g.inputs.empty() )
        {
            for( const std::string& n : touched )
                if( n != g.output )
                    g.inputs.push_back( n );
        }

        if( g.output.empty() )
        {
            out.notes.push_back( f.ref + " looks like a regulator but its output was not found." );
            continue;
        }

        rails.insert( g.output );

        for( const std::string& n : g.inputs )
            rails.insert( n );

        regs.push_back( g );
    }

    // ---- power management chips not recognised by name (multi-output PMICs such as IRPS5401): a switch pin (SW, LX,
    // PHASE ...) whose net runs through an inductor to another net is a buck output, one per inductor
    std::set<int> pmicInductors;   // every phase's inductor, also those of a second phase into the same rail

    {
        static const std::regex PHASE_PIN( R"(^(SW|LX|PH|PHASE|SWN|SWOUT)(_?[A-Z0-9]{1,3})?$)", std::regex::icase );
        static const std::regex VIN_PIN( R"(^(P?VIN|VCC_?IN|PVCC|VDD_?IN)(_?[A-Z0-9]{1,3})?$)", std::regex::icase );
        std::set<int> taken;
        std::set<std::string> outs;

        for( const REG& g : regs )
        {
            if( g.inductor >= 0 )
                taken.insert( g.inductor );

            outs.insert( g.output );
        }

        for( int fi = 0; fi < F; fi++ )
        {
            const std::string& k = kinds[fi];

            if( k == "inductor" || k == "connector" || k == "resistor" || k == "capacitor" || k == "ferrite" || k == "led"
                || k == "diode" || k == "transistor" || k == "fuse" || k == "ldo" || k == "vtt" || k == "boost" )
                continue;

            const PHYS_FP&           f = m.footprints[fi];
            std::vector<REG>         found;
            std::vector<std::string> ins;

            for( int p : f.pads )
            {
                const PHYS_PAD& pd = m.pads[p];

                if( !pd.net.empty() && !IsGround( pd.net ) && std::regex_match( pd.pinFunction, VIN_PIN )
                    && std::find( ins.begin(), ins.end(), pd.net ) == ins.end() )
                    ins.push_back( pd.net );
            }

            for( int p : f.pads )
            {
                const PHYS_PAD& pd = m.pads[p];

                if( pd.net.empty() || rails.count( pd.net ) || IsGround( pd.net ) || !std::regex_match( pd.pinFunction, PHASE_PIN ) )
                    continue;

                for( int q : netPads[pd.net] )
                {
                    int ofi = m.pads[q].fp;

                    if( ofi == fi || kinds[ofi] != "inductor" || m.footprints[ofi].pads.size() != 2 || taken.count( ofi ) )
                        continue;

                    for( int r : m.footprints[ofi].pads )
                    {
                        const std::string& o = m.pads[r].net;

                        if( o == pd.net || o.empty() || IsGround( o ) )
                            continue;

                        taken.insert( ofi );
                        pmicInductors.insert( ofi );

                        // two phases into one rail: one output with both inductors' current
                        bool again = false;

                        for( const REG& h : found )
                            if( h.output == o )
                                again = true;

                        if( again || outs.count( o ) )
                            continue;

                        REG g;
                        g.fi = fi;
                        g.kind = "buck";
                        g.output = o;
                        g.outPad = m.pads[r].Name( m );
                        g.inductor = ofi;
                        found.push_back( g );
                        outs.insert( o );
                    }
                }
            }

            if( found.empty() )
                continue;

            // the input: the highest rail on its VIN pins that it does not make itself
            std::vector<std::string> in;

            for( const std::string& n : ins )
                if( !outs.count( n ) )
                    in.push_back( n );

            std::stable_sort( in.begin(), in.end(), []( const std::string& a, const std::string& b ) { return VoltsOf( a ) > VoltsOf( b ); } );

            for( REG& g : found )
            {
                if( !in.empty() )
                    g.inputs = { in.front() };

                rails.insert( g.output );
                regs.push_back( g );
            }

            for( const std::string& n : in )
                rails.insert( n );

            kinds[fi] = "buck";
        }
    }

    // ---- each regulator's output voltage when the net's name does not say: its feedback divider
    for( REG& g : regs )
    {
        DI_RAIL& r = railOf( g.output );
        const json* fa = factOf( aFacts, m.footprints[g.fi].ref );

        if( r.volts > 0 && g.kind != "vtt" )
            continue;

        if( fa && fa->contains( "vout" ) && g.kind == "ldo" && r.volts <= 0 )
        {
            r.volts = rowBest( ( *fa )["vout"] );
            r.voltsFrom = "the datasheet (page " + std::to_string( rowPage( ( *fa )["vout"] ) ) + ")";
            continue;
        }

        if( g.kind == "vtt" )
            continue;   // half the memory's supply, below

        double vfb = fa && fa->contains( "vfb" ) ? rowBest( ( *fa )["vfb"] ) : NAN;

        for( const std::string& n : netsOf( g.fi ) )
        {
            if( rails.count( n ) || n == g.output )
                continue;

            double rTop = -1, rBot = -1;

            for( int p : netPads[n] )
            {
                int rfi = m.pads[p].fp;

                if( kinds[rfi] != "resistor" || m.footprints[rfi].pads.size() != 2 )
                    continue;

                for( int q : m.footprints[rfi].pads )
                {
                    if( q == p )
                        continue;

                    double ohm = parseOhms( m.footprints[rfi].value );

                    if( m.pads[q].net == g.output )
                        rTop = ohm;
                    else if( IsGround( m.pads[q].net ) )
                        rBot = ohm;
                }
            }

            if( rTop > 0 && rBot > 0 )
            {
                bool   given = std::isfinite( vfb );
                double fb = given ? vfb : 0.6;
                r.volts = R3( fb * ( 1 + rTop / rBot ) );
                r.voltsFrom = "the feedback divider (" + Num( rTop / 1e3, 1 ) + "k over " + Num( rBot / 1e3, 1 ) + "k, "
                              + Num( fb ) + " V " + ( given ? "reference from the datasheet" : "reference assumed" ) + ")";
                break;
            }
        }
    }

    // ---- series parts between two rails: fuses, ferrites, inductors, 0 ohm links (upstream is the side with a source)
    struct BRIDGE
    {
        int         fi;
        std::string a, b;   ///< a feeds b
        double      ohms;
    };

    std::vector<BRIDGE> bridges;
    std::set<std::string> regOut;

    for( const REG& g : regs )
        regOut.insert( g.output );

    std::set<int> buckInductors;

    for( const REG& g : regs )
        if( g.inductor >= 0 )
            buckInductors.insert( g.inductor );

    buckInductors.insert( pmicInductors.begin(), pmicInductors.end() );

    auto hasConnector = [&]( const std::string& net )
    {
        for( int p : netPads[net] )
            if( kinds[m.pads[p].fp] == "connector" )
                return true;

        return false;
    };

    for( int fi = 0; fi < F; fi++ )
    {
        const std::string& k = kinds[fi];
        const PHYS_FP&     f = m.footprints[fi];

        if( f.pads.size() != 2 || buckInductors.count( fi ) )
            continue;

        double ohm = -1;

        if( k == "fuse" )
        {
            double hold = parseAmps( f.value );
            ohm = hold > 0 ? std::min( 1.0, 0.15 / hold ) : 0.1;
        }
        else if( k == "ferrite" )
            ohm = 0.05;
        else if( k == "inductor" )
            ohm = 0.08;
        else if( k == "resistor" && parseOhms( f.value ) >= 0 && parseOhms( f.value ) <= 0.5 )
            ohm = std::max( 0.002, parseOhms( f.value ) );
        else
            continue;

        std::string n1 = m.pads[f.pads[0]].net, n2 = m.pads[f.pads[1]].net;

        if( n1.empty() || n2.empty() || n1 == n2 || IsGround( n1 ) || IsGround( n2 ) )
            continue;

        if( !rails.count( n1 ) && !rails.count( n2 ) )
            continue;

        auto upstream = [&]( const std::string& n ) { return ( regOut.count( n ) ? 2 : 0 ) + ( hasConnector( n ) ? 1 : 0 ); };
        bool flip = upstream( n2 ) > upstream( n1 ) || ( upstream( n2 ) == upstream( n1 ) && VoltsOf( n2 ) > VoltsOf( n1 ) );

        bridges.push_back( { fi, flip ? n2 : n1, flip ? n1 : n2, ohm } );
        rails.insert( n1 );
        rails.insert( n2 );
    }

    for( const std::string& n : rails )
        railOf( n );

    // a VTT rail: half the memory supply its regulator draws from
    for( const REG& g : regs )
    {
        if( g.kind != "vtt" )
            continue;

        DI_RAIL& r = railOf( g.output );

        if( r.volts <= 0 && !g.inputs.empty() && railOf( g.inputs[0] ).volts > 0 )
        {
            r.volts = R3( railOf( g.inputs[0] ).volts / 2 );
            r.voltsFrom = "half of " + Bare( g.inputs[0] ) + " (a DDR termination supply)";
        }
    }

    // the rails' sources
    for( const REG& g : regs )
    {
        DI_RAIL& r = railOf( g.output );

        if( r.sourceRef.empty() )
        {
            r.sourceRef = m.footprints[g.fi].ref;
            r.sourceKind = g.kind;
        }

        r.source.push_back( g.outPad );
    }

    for( const BRIDGE& b : bridges )
    {
        DI_RAIL& r = railOf( b.b );

        if( r.source.empty() )
        {
            r.sourceRef = m.footprints[b.fi].ref;
            r.sourceKind = kinds[b.fi];

            for( int p : m.footprints[b.fi].pads )
                if( m.pads[p].net == b.b )
                    r.source.push_back( m.pads[p].Name( m ) );
        }

        if( r.volts <= 0 && railOf( b.a ).volts > 0 )
        {
            r.volts = railOf( b.a ).volts;
            r.voltsFrom = "the same as " + Bare( b.a ) + " (through " + m.footprints[b.fi].ref + ")";
        }
    }

    for( auto& [net, r] : railInfo )
    {
        if( !r.source.empty() )
            continue;

        for( int p : netPads[net] )
        {
            if( kinds[m.pads[p].fp] == "connector" )
            {
                r.sourceRef = m.footprints[m.pads[p].fp].ref;
                r.sourceKind = "connector";

                for( int q : netPads[net] )
                    if( m.pads[q].fp == m.pads[p].fp )
                        r.source.push_back( m.pads[q].Name( m ) );

                break;
            }
        }
    }

    // ---- what each part draws
    std::vector<DI_PART> parts( F );
    std::set<std::string> regRefs;

    for( const REG& g : regs )
        regRefs.insert( m.footprints[g.fi].ref );

    auto supplyRails = [&]( int fi )
    {
        std::vector<std::pair<std::string, int>> r;   // net, pins

        for( int p : m.footprints[fi].pads )
        {
            const std::string& n = m.pads[p].net;

            if( n.empty() || !rails.count( n ) || rx( Bare( n ), R"(VREF)" ) )
                continue;

            auto it = std::find_if( r.begin(), r.end(), [&]( auto& e ) { return e.first == n; } );

            if( it == r.end() )
                r.push_back( { n, 1 } );
            else
                it->second++;
        }

        return r;
    };

    auto spread = [&]( DI_PART& p, int fi, double amps )
    {
        auto sr = supplyRails( fi );
        int  pins = 0;

        for( auto& [n, c] : sr )
            pins += c;

        for( auto& [n, c] : sr )
            p.rails.push_back( { n, amps * c / pins } );
    };

    for( int fi = 0; fi < F; fi++ )
    {
        const PHYS_FP&     f = m.footprints[fi];
        const std::string& k = kinds[fi];
        DI_PART&           p = parts[fi];
        p.ref = f.ref;
        p.value = f.value;
        p.mpn = mpnOf( f );
        p.kind = k;
        p.at = { f.x, f.y };

        const json* fa = factOf( aFacts, f.ref );

        // the junction's limit and junction-to-board resistance, from the datasheet
        if( fa )
        {
            if( fa->contains( "tj_max" ) && std::isfinite( rowUpper( ( *fa )["tj_max"] ) ) )
                p.tjMax = rowUpper( ( *fa )["tj_max"] );

            double psi = fa->contains( "psi_jb" ) ? rowBest( ( *fa )["psi_jb"] ) : NAN;
            double tjb = fa->contains( "theta_jb" ) ? rowBest( ( *fa )["theta_jb"] ) : NAN;
            p.thetaJb = std::isfinite( psi ) ? psi : tjb;
            p.thetaJa = fa->contains( "theta_ja" ) ? rowBest( ( *fa )["theta_ja"] ) : NAN;

            if( std::isfinite( p.tjMax ) || std::isfinite( p.thetaJb ) )
                p.thermalFrom = "datasheet";
        }

        if( isRegulator( k ) || k == "none" || k == "capacitor" || k == "connector" || k == "switch" || k == "crystal"
            || k == "esd" || k == "inductor" || k == "ferrite" || k == "fuse" || k == "diode" || k == "transistor" || k == "other" )
            continue;

        if( k == "resistor" || k == "led" )
            continue;   // below, from the circuit around them

        if( supplyRails( fi ).empty() )
            continue;

        // a Current or Power field wins
        std::string cf = f.Field( R"(^(current|idd|icc|supply[ _]?current|i[ _]?supply|i[ _]?dd)$)" );
        std::string pf = f.Field( R"(^(power|pd|p_?d|power[ _-]?dissipation|dissipation|heat|watts?)$)" );

        if( !cf.empty() && parseAmps( cf ) > 0 )
        {
            spread( p, fi, parseAmps( cf ) );
            p.from = "field";
            p.why = "its Current field (" + cf + ")";
            continue;
        }

        if( !pf.empty() )
        {
            double w = -1;
            std::smatch mm;

            if( std::regex_search( pf, mm, std::regex( R"((\d+(?:\.\d+)?)\s*(m)?W)" ) ) )
                w = std::stod( mm[1].str() ) * ( mm[2].matched ? 1e-3 : 1 );

            auto sr = supplyRails( fi );

            if( w > 0 && !sr.empty() )
            {
                double v = railOf( sr[0].first ).volts > 0 ? railOf( sr[0].first ).volts : 3.3;
                spread( p, fi, w / v );
                p.from = "field";
                p.why = "its Power field (" + pf + ")";
                continue;
            }
        }

        std::string text = up( f.value + " " + p.mpn + " " + descOf( f ) );

        if( k == "fpga" )
        {
            // by the rail's job: core (about 1 V), auxiliary (1.8 V), the memory bank, the other banks
            double s = sizeFactor( text, 1 );
            bool   ice = rx( text, R"(ICE40|ICE5)" );

            for( auto& [n, c] : supplyRails( fi ) )
            {
                double v = railOf( n ).volts;
                double a;
                std::string role;

                bool dramHere = false;

                for( int q : netPads[n] )
                    dramHere = dramHere || kinds[m.pads[q].fp] == "dram";

                std::string pinNames;

                for( int q : padsOn( fi, n ) )
                    pinNames += " " + up( m.pads[q].pinFunction );

                if( rx( pinNames, R"(VCCINT|VCCBRAM|VCC_?CORE|VCC\b)" ) || ( pinNames.find( "VCC" ) == std::string::npos && v > 0 && v <= 1.25 ) )
                {
                    a = ice ? 0.01 : 0.3 * s;
                    role = "core";
                }
                else if( rx( pinNames, R"(VCCAUX|VCCADC|VCCPLL)" ) || ( pinNames.find( "VCC" ) == std::string::npos && v > 1.7 && v < 1.9 && !dramHere ) )
                {
                    a = ice ? 0.002 : 0.06 + 0.02 * s;
                    role = "auxiliary";
                }
                else if( dramHere )
                {
                    a = 0.12;
                    role = "memory bank I/O";
                }
                else
                {
                    a = ice ? 0.005 : 0.02 + 0.002 * c;
                    role = "I/O banks";
                }

                p.rails.push_back( { n, a } );
                p.why += ( p.why.empty() ? "" : "; " ) + Bare( n ) + " " + role + " " + sci( a, "A" );
            }

            p.from = "estimate";
            p.why = "a typical moderately full design of this FPGA (" + p.why
                    + "); the vendor's power estimator gives the real figure";
            continue;
        }

        if( k == "dram" )
        {
            double a = NAN;

            if( fa && fa->contains( "idd" ) )
            {
                const json& idd = ( *fa )["idd"];
                double      r = idd.contains( "IDD4R" ) ? rowBest( idd["IDD4R"] ) : NAN;
                double      w = idd.contains( "IDD4W" ) ? rowBest( idd["IDD4W"] ) : NAN;
                double      s = idd.contains( "IDD3N" ) ? rowBest( idd["IDD3N"] ) : idd.contains( "IDD2N" ) ? rowBest( idd["IDD2N"] ) : NAN;

                if( std::isfinite( r ) && std::isfinite( s ) )
                {
                    a = 0.25 * r + 0.25 * ( std::isfinite( w ) ? w : r ) + 0.5 * s;
                    p.from = "datasheet";
                    p.page = rowPage( idd["IDD4R"] );
                    p.why = "a quarter reading (IDD4R " + sci( r, "A" ) + "), a quarter writing" + ( std::isfinite( w ) ? " (IDD4W " + sci( w, "A" ) + ")" : "" )
                            + ", half idle with banks open (" + sci( s, "A" ) + "), from the datasheet's IDD table";
                }
            }

            if( !std::isfinite( a ) )
            {
                std::string fam = ddrFamilyOf( text );
                a = fam == "ddr4" ? 0.1 : fam == "lpddr4" ? 0.08 : fam == "ddr2" ? 0.12 : 0.11;
                p.from = "estimate";
                p.why = "a typical " + up( fam.empty() ? "DDR" : fam ) + " chip half busy (" + sci( a, "A" ) + ")";
            }

            spread( p, fi, a );
            continue;
        }

        // the datasheet's working supply current: the largest typical among its active rows
        if( fa && fa->contains( "active" ) && ( *fa )["active"].is_array() && !( *fa )["active"].empty() )
        {
            double best = 0;
            const json* row = nullptr;

            for( const json& r : ( *fa )["active"] )
            {
                double v = rowBest( r );

                if( std::isfinite( v ) && v > best && v < 5 )
                {
                    best = v;
                    row = &r;
                }
            }

            if( row && best > 0 )
            {
                spread( p, fi, best );
                p.from = "datasheet";
                p.page = rowPage( *row );
                p.why = "the datasheet's supply current " + sci( best, "A" ) + " (" + row->value( "label", std::string( "active" ) ) + ")";
                continue;
            }
        }

        double      a = 0.005;
        std::string what = "a small chip";

        if( k == "mcu" )
        {
            for( const CLASS_FIGURE& c : mcuFigures() )
                if( rx( text, c.re ) ) { a = c.amps; what = c.what; break; }
        }
        else if( k == "flash" )
        {
            a = rx( text, R"(EEPROM|24LC|24C|AT24)" ) ? 0.001 : 0.01;
            what = a < 0.005 ? "an EEPROM" : "a SPI flash reading";
        }
        else if( k == "usb_bridge" )
        {
            a = 0.015;
            what = "a USB to serial bridge working";
        }
        else if( k == "oscillator" )
        {
            a = 0.01;
            what = "a clock oscillator";
        }
        else
        {
            for( const CLASS_FIGURE& c : icFigures() )
                if( rx( text, c.re ) ) { a = c.amps; what = c.what; break; }
        }

        spread( p, fi, a );
        p.from = "estimate";
        p.why = "typical for " + what + " (" + sci( a, "A" ) + ")";
    }

    // ---- LEDs: the current their resistor sets from the supply, the forward drop by colour
    for( int fi = 0; fi < F; fi++ )
    {
        if( kinds[fi] != "led" || m.footprints[fi].pads.size() != 2 )
            continue;

        const PHYS_FP& f = m.footprints[fi];
        DI_PART&       p = parts[fi];
        std::string    text = up( f.value + " " + p.mpn + " " + descOf( f ) );
        const json*    fa = factOf( aFacts, f.ref );
        double         vf = fa && fa->contains( "vf" ) ? rowBest( ( *fa )["vf"] ) : NAN;

        if( !std::isfinite( vf ) )
            vf = rx( text, R"(BLUE|WHITE|\bW\b|\bB\b|VIOLET|UV|PURE GREEN|TRUE GREEN|\bPG\b)" ) ? 3.0
                 : rx( text, R"(GREEN|\bG\b|SGC|\bGN\b)" ) ? 2.1 : rx( text, R"(YELLOW|AMBER|ORANGE)" ) ? 2.0 : 1.9;

        // walk: rail - [R] - LED - [R] - ground or a pin
        double      vTop = -1, ohms = -1;
        std::string railNet, rRef;

        for( int p0 : f.pads )
        {
            const std::string& n = m.pads[p0].net;

            if( n.empty() )
                continue;

            if( rails.count( n ) )
            {
                railNet = n;
                vTop = railOf( n ).volts;
            }

            for( int q : netPads[n] )
            {
                int rfi = m.pads[q].fp;

                if( rfi == fi || kinds[rfi] != "resistor" || m.footprints[rfi].pads.size() != 2 )
                    continue;

                double r = parseOhms( m.footprints[rfi].value );

                if( r < 10 )
                    continue;

                for( int s : m.footprints[rfi].pads )
                {
                    if( s == q )
                        continue;

                    const std::string& o = m.pads[s].net;

                    if( rails.count( o ) && railOf( o ).volts > 0 )
                    {
                        railNet = o;
                        vTop = railOf( o ).volts;
                    }
                    else if( vTop < 0 )
                    {
                        // driven by a pin: the pin's chip's highest supply
                        int dfi = -1;

                        for( int t : netPads[o] )
                            if( m.pads[t].fp != rfi && ( kinds[m.pads[t].fp] == "fpga" || kinds[m.pads[t].fp] == "mcu" || kinds[m.pads[t].fp] == "ic" ) )
                                dfi = m.pads[t].fp;

                        if( dfi >= 0 )
                            for( auto& [rn, c] : supplyRails( dfi ) )
                                vTop = std::max( vTop, railOf( rn ).volts );
                    }
                }

                ohms = r;
                rRef = m.footprints[rfi].ref;
            }
        }

        if( ohms <= 0 || vTop <= vf )
            continue;

        double i = ( vTop - vf ) / ohms;
        p.watts = vf * i;
        p.from = "led";
        p.why = "on through " + rRef + " (" + Num( ohms, 0 ) + " Ω) from " + Num( vTop ) + " V with a " + Num( vf ) + " V drop: "
                + sci( i, "A" );

        if( !railNet.empty() )
            p.rails.push_back( { railNet, i } );

        if( byRef.count( rRef ) )
        {
            DI_PART& rp = parts[byRef[rRef]];
            rp.watts += i * i * ohms;
            rp.from = "led";
            rp.why = "the current of " + f.ref + " (" + sci( i, "A" ) + ")";
        }
    }

    // ---- terminations to VTT: each line pulls (VDDQ / 2) / (R + driver) both ways; resistors across rails
    for( REG& g : regs )
    {
        if( g.kind != "vtt" )
            continue;

        DI_RAIL& vr = railOf( g.output );
        double   vtt = vr.volts > 0 ? vr.volts : 0.675;
        int      lines = 0;
        double   iSum = 0, pReg = 0;

        for( int p0 : netPads[g.output] )
        {
            int rfi = m.pads[p0].fp;

            if( kinds[rfi] != "resistor" )
                continue;

            double r = parseOhms( m.footprints[rfi].value );

            if( r <= 0 )
                continue;

            // the pad across from it in the part (a resistor pack pairs pad n with pad N + 1 - n)
            int    N = (int) m.footprints[rfi].pads.size();
            int    idx = (int) ( std::find( m.footprints[rfi].pads.begin(), m.footprints[rfi].pads.end(), p0 ) - m.footprints[rfi].pads.begin() );
            int    other = m.footprints[rfi].pads[N - 1 - idx];
            const std::string& sig = m.pads[other].net;

            if( sig.empty() || sig == g.output || rails.count( sig ) )
                continue;

            double i = vtt / ( r + 34 );
            lines++;
            iSum += i;
            pReg += vtt * i;
            DI_PART& rp = parts[rfi];
            rp.watts += i * i * r;
            rp.from = "termination";
            rp.why = "DDR terminations to " + Bare( g.output ) + ": " + sci( i, "A" ) + " per line both ways";

            // the rail carries every line's current at once when they all drive the same way
            bool had = false;

            for( auto& [n, a] : rp.rails )
                if( n == g.output )
                {
                    a += i;
                    had = true;
                }

            if( !had )
                rp.rails.push_back( { g.output, i } );
        }

        g.iout = iSum / 2;
        g.loss = pReg;

        if( lines )
            out.notes.push_back( Bare( g.output ) + ": " + std::to_string( lines ) + " terminated lines at " + sci( vtt / 74, "A" )
                                 + " each, sourced and sunk by " + m.footprints[g.fi].ref + "." );
    }

    for( int fi = 0; fi < F; fi++ )
    {
        if( kinds[fi] != "resistor" || m.footprints[fi].pads.size() != 2 || parts[fi].watts > 0 )
            continue;

        const std::string& a = m.pads[m.footprints[fi].pads[0]].net;
        const std::string& b = m.pads[m.footprints[fi].pads[1]].net;
        double             r = parseOhms( m.footprints[fi].value );

        if( r <= 0.5 || a.empty() || b.empty() || a == b )
            continue;

        auto vOf = [&]( const std::string& n ) { return IsGround( n ) ? 0.0 : rails.count( n ) ? railOf( n ).volts : -1.0; };
        double va = vOf( a ), vb = vOf( b );

        if( va < 0 || vb < 0 )
            continue;

        double i = std::fabs( va - vb ) / r;

        if( i <= 0 )
            continue;

        parts[fi].watts = i * i * r;
        parts[fi].from = "resistor";
        parts[fi].why = "across " + Bare( a ) + " and " + Bare( b ) + ": " + sci( i, "A" );
        parts[fi].rails.push_back( { va > vb ? a : b, i } );
    }

    // ---- the rails' currents walked up from the loads through regulators and series parts
    std::map<std::string, std::vector<std::pair<std::string, double>>> loads;

    for( int pass = 0; pass < 16; pass++ )
    {
        loads.clear();

        for( const DI_PART& p : parts )
            for( auto& [n, a] : p.rails )
                if( a > 0 )
                    loads[n].push_back( { p.ref, a } );

        for( const REG& g : regs )
        {
            if( !g.inputs.empty() && g.iin > 0 )
                loads[g.inputs[0]].push_back( { m.footprints[g.fi].ref, g.iin } );

            if( !g.bias.empty() )
            {
                const json* fa = factOf( aFacts, m.footprints[g.fi].ref );
                double      iq = fa && fa->contains( "iq" ) ? rowBest( ( *fa )["iq"] ) : 0.001;
                loads[g.bias].push_back( { m.footprints[g.fi].ref, std::isfinite( iq ) ? iq : 0.001 } );
            }
        }

        std::map<std::string, double> total;

        for( auto& [n, l] : loads )
            for( auto& [r, a] : l )
                total[n] += a;

        for( const BRIDGE& b : bridges )
        {
            double ib = total[b.b];

            if( ib > 0 )
            {
                loads[b.a].push_back( { m.footprints[b.fi].ref, ib } );
                total[b.a] += ib;
            }
        }

        bool changed = false;

        for( REG& g : regs )
        {
            const PHYS_FP& f = m.footprints[g.fi];
            const json*    fa = factOf( aFacts, f.ref );
            int            sources = std::max<int>( 1, (int) railOf( g.output ).source.size() );
            double         vout = railOf( g.output ).volts;
            double         vin = !g.inputs.empty() ? railOf( g.inputs[0] ).volts : -1;
            double         was = g.iin;

            if( g.kind == "vtt" )
            {
                g.iin = g.iout;
            }
            else
            {
                g.iout = total[g.output] / sources;
                double iq = fa && fa->contains( "iq" ) ? rowBest( ( *fa )["iq"] ) : NAN;

                if( !std::isfinite( iq ) || iq > 0.02 )
                    iq = g.kind == "ldo" ? 1e-4 : 5e-5;

                if( g.kind == "ldo" || vout <= 0 || vin <= 0 )
                {
                    g.iin = g.iout + iq;
                    g.loss = vin > vout && vout > 0 ? ( vin - vout ) * g.iout + vin * iq : 0;
                }
                else
                {
                    double eta = fa && fa->contains( "efficiency" ) ? ( *fa )["efficiency"].value( "value", NAN ) : NAN;
                    g.effFrom = std::isfinite( eta ) ? "the datasheet's efficiency" : "typical";

                    if( !std::isfinite( eta ) )
                        eta = vout >= 1.5 ? 0.88 : 0.82;

                    // light loads lose more to the switching itself
                    if( g.iout < 0.05 )
                        eta *= 0.85;

                    g.eff = eta;
                    double pout = vout * g.iout;
                    double pin = pout / eta + vin * iq;
                    g.iin = pin / vin;
                    g.loss = pin - pout;

                    if( g.inductor >= 0 )
                    {
                        g.inductorLoss = std::min( g.loss * 0.5, g.iout * g.iout * 0.06 );
                        g.loss -= g.inductorLoss;
                    }
                }
            }

            if( std::fabs( g.iin - was ) > 1e-7 )
                changed = true;
        }

        if( !changed && pass > 0 )
            break;
    }

    // ---- regulators' and series parts' heat
    std::set<int> regSeen;

    for( const REG& g : regs )
    {
        DI_PART& p = parts[g.fi];
        bool     more = !regSeen.insert( g.fi ).second;   // one more output of a multi-output chip
        std::string before = more ? p.why + "; " : std::string();
        p.watts = ( more ? p.watts : 0 ) + g.loss;
        p.from = "regulator";
        double vin = !g.inputs.empty() ? railOf( g.inputs[0] ).volts : -1;
        double vout = railOf( g.output ).volts;

        if( g.kind == "vtt" )
            p.why = "sourcing and sinking the terminations of " + Bare( g.output ) + " (" + Num( vout ) + " V)";
        else if( g.kind == "ldo" )
            p.why = "a linear regulator: (" + Num( vin ) + " - " + Num( vout ) + " V) x " + sci( g.iout, "A" );
        else
            p.why = "a switching regulator: " + sci( g.iout, "A" ) + " at " + Num( vout ) + " V from " + Num( vin ) + " V, "
                    + Num( std::isfinite( g.eff ) ? g.eff * 100 : 0, 0 ) + " % efficient (" + g.effFrom + ")";

        p.why = before + p.why;

        if( !g.inputs.empty() )
            p.rails.push_back( { g.inputs[0], g.iin } );

        if( g.inductor >= 0 && g.inductorLoss > 0 )
        {
            DI_PART& lp = parts[g.inductor];
            lp.watts += g.inductorLoss;
            lp.from = "regulator";
            lp.why = "the inductor of " + m.footprints[g.fi].ref + ": " + sci( g.iout, "A" ) + " through its winding";
        }
    }

    for( const BRIDGE& b : bridges )
    {
        double   i = 0;

        for( auto& [r, a] : loads[b.a] )
            if( r == m.footprints[b.fi].ref )
                i += a;

        DI_PART& p = parts[b.fi];
        p.watts = i * i * b.ohms;
        p.from = "series";
        p.why = sci( i, "A" ) + " from " + Bare( b.a ) + " to " + Bare( b.b ) + " through about " + Num( b.ohms, 3 ) + " Ω";
    }

    // the consumers' heat is what they draw
    for( DI_PART& p : parts )
    {
        if( p.from == "field" || p.from == "datasheet" || p.from == "estimate" )
        {
            p.watts = 0;

            for( auto& [n, a] : p.rails )
                p.watts += a * ( railOf( n ).volts > 0 ? railOf( n ).volts : 3.3 );
        }

        if( p.from == "datasheet" )
            out.fromDatasheet++;
        else if( p.from == "estimate" )
            out.estimated++;
    }

    // ---- the rails, largest current first
    for( auto& [net, r] : railInfo )
    {
        r.loads = loads[net];
        r.current = 0;

        // regulators drawing their bias are listed apart from their power path, so join a part's entries
        std::map<std::string, double> joined;

        for( auto& [ref, a] : r.loads )
            joined[ref] += a;

        r.loads.assign( joined.begin(), joined.end() );

        for( auto& [ref, a] : r.loads )
            r.current += a;

        if( r.volts <= 0 )
        {
            r.volts = 3.3;
            r.voltsFrom = "assumed (the name does not say)";
        }

        if( r.current > 0 || !r.source.empty() )
            out.rails.push_back( r );
    }

    std::stable_sort( out.rails.begin(), out.rails.end(), []( const DI_RAIL& a, const DI_RAIL& b ) { return a.current > b.current; } );

    for( DI_PART& p : parts )
    {
        if( p.from.empty() && p.thermalFrom.empty() )
            continue;

        out.parts.push_back( p );
    }

    std::stable_sort( out.parts.begin(), out.parts.end(), []( const DI_PART& a, const DI_PART& b ) { return a.watts > b.watts; } );

    // ---- the DDR bus: family by the memory, rate by its speed grade and the controller's limit
    std::vector<int> mems;

    for( int fi = 0; fi < F; fi++ )
        if( kinds[fi] == "dram" )
            mems.push_back( fi );

    if( !mems.empty() )
    {
        DI_DDR&     d = out.ddr;
        std::string text = up( m.footprints[mems[0]].value + " " + mpnOf( m.footprints[mems[0]] ) + " " + descOf( m.footprints[mems[0]] ) );
        d.found = true;
        d.family = ddrFamilyOf( text );

        for( int fi : mems )
            d.memories.push_back( m.footprints[fi].ref );

        // the controller: the chip sharing most nets with the memories
        std::map<int, int> shared;
        std::set<std::string> memNets;

        for( int fi : mems )
            for( int p : m.footprints[fi].pads )
                if( !m.pads[p].net.empty() && !rails.count( m.pads[p].net ) && !IsGround( m.pads[p].net ) )
                    memNets.insert( m.pads[p].net );

        for( const std::string& n : memNets )
            for( int p : netPads[n] )
                if( std::find( mems.begin(), mems.end(), m.pads[p].fp ) == mems.end()
                    && ( kinds[m.pads[p].fp] == "fpga" || kinds[m.pads[p].fp] == "mcu" || kinds[m.pads[p].fp] == "ic" ) )
                    shared[m.pads[p].fp]++;

        int ctrl = -1;

        for( auto& [fi, n] : shared )
            if( ctrl < 0 || n > shared[ctrl] )
                ctrl = fi;

        if( ctrl >= 0 )
            d.controller = m.footprints[ctrl].ref;

        std::string grade;
        double      memRate = memoryRate( mpnOf( m.footprints[mems[0]] ), grade );
        const json* fa = factOf( aFacts, m.footprints[mems[0]].ref );

        if( memRate <= 0 && fa && fa->contains( "speed_grades" ) && !grade.empty() )
        {
            for( auto it = ( *fa )["speed_grades"].begin(); it != ( *fa )["speed_grades"].end(); ++it )
                if( it.key() == grade )
                    memRate = it->get<double>();
        }

        bool        lowV = rx( text, R"(DDR3L|MT41K|1\.35\s*V|\bD3L|TC\b)" ) || ( d.family == "ddr3" && rx( text, R"(1V35|1\.35)" ) );
        std::string why;
        double      ctrlRate = ctrl >= 0
                                  ? controllerRate( m.footprints[ctrl].value + " " + mpnOf( m.footprints[ctrl] ), d.family, lowV, why )
                                  : 0;

        std::string memWhy = memRate > 0 ? m.footprints[mems[0]].ref + " " + mpnOf( m.footprints[mems[0]] ) + " is rated "
                                                   + up( d.family ) + "-" + Num( memRate, 0 ) + ( grade.empty() ? "" : " (speed grade " + grade + ")" )
                                         : "";

        if( memRate > 0 && ctrlRate > 0 )
        {
            d.rateMts = std::min( memRate, ctrlRate );
            d.rateFrom = d.rateMts < memRate ? why + "; " + memWhy : memWhy + "; " + why;
        }
        else if( memRate > 0 )
        {
            d.rateMts = memRate;
            d.rateFrom = memWhy;
        }
        else if( ctrlRate > 0 )
        {
            d.rateMts = ctrlRate;
            d.rateFrom = why;
        }
        else
        {
            d.rateFrom = "neither the memory's part number nor the controller says: the family's top rate is checked";
        }
    }

    // ---- the datasheets worth reading
    for( int fi = 0; fi < F; fi++ )
    {
        const std::string& k = kinds[fi];

        if( !( isRegulator( k ) || k == "mcu" || k == "dram" || k == "ic" || k == "flash" || k == "usb_bridge" || k == "oscillator" ) )
            continue;

        std::string url = urlOf( m.footprints[fi] );

        if( url.empty() )
            continue;

        auto it = std::find_if( out.datasheets.begin(), out.datasheets.end(), [&]( const DI_DATASHEET& d ) { return d.url == url; } );

        if( it != out.datasheets.end() )
        {
            it->refs.push_back( m.footprints[fi].ref );
            continue;
        }

        DI_DATASHEET d;
        d.url = url;
        d.mpn = mpnOf( m.footprints[fi] );
        d.footprint = m.footprints[fi].lib;
        d.pins = (int) m.footprints[fi].pads.size();
        d.refs.push_back( m.footprints[fi].ref );
        out.datasheets.push_back( d );
    }

    return out;
}


static json pairs( const std::vector<std::pair<std::string, double>>& v )
{
    json j = json::object();

    for( auto& [k, a] : v )
        j[k] = R3( a * 1000 ) / 1000;

    return j;
}


json DesignInputsJson( const PHYSICS& aPhys, const json& aRequest )
{
    json          facts = aRequest.value( "facts", json::object() );
    DESIGN_INPUTS d = DesignInputs( aPhys, facts );
    json          parts = json::array(), rails = json::array(), sheets = json::array();
    json          powers = json::object(), limits = json::object(), thetaJb = json::object();

    for( const DI_PART& p : d.parts )
    {
        json j = { { "ref", p.ref }, { "value", p.value }, { "kind", p.kind }, { "watts", R3( p.watts * 1000 ) / 1000 },
                   { "from", p.from }, { "why", p.why }, { "rails", pairs( p.rails ) }, { "at", { R2( p.at.x ), R2( p.at.y ) } } };

        if( p.page )
            j["page"] = p.page;

        if( std::isfinite( p.tjMax ) )
            j["tj_max_c"] = p.tjMax;

        if( std::isfinite( p.thetaJb ) )
            j["theta_jb"] = p.thetaJb;

        if( std::isfinite( p.thetaJa ) )
            j["theta_ja"] = p.thetaJa;

        parts.push_back( j );

        if( p.watts >= 0.0005 )
            powers[p.ref] = R3( p.watts * 10000 ) / 10000;

        if( std::isfinite( p.tjMax ) )
            limits[p.ref] = p.tjMax;

        if( std::isfinite( p.thetaJb ) )
            thetaJb[p.ref] = p.thetaJb;
    }

    for( const DI_RAIL& r : d.rails )
        rails.push_back( { { "net", r.net }, { "volts", r.volts }, { "volts_from", r.voltsFrom }, { "source", r.source },
                           { "source_ref", r.sourceRef }, { "source_kind", r.sourceKind }, { "current_a", R3( r.current * 1000 ) / 1000 },
                           { "loads", pairs( r.loads ) } } );

    for( const DI_DATASHEET& s : d.datasheets )
        sheets.push_back( { { "url", s.url }, { "mpn", s.mpn }, { "footprint", s.footprint }, { "pins", s.pins }, { "refs", s.refs } } );

    json out = { { "parts", parts }, { "rails", rails }, { "powers", powers }, { "limits", limits }, { "theta_jb", thetaJb },
                 { "datasheets", sheets }, { "notes", d.notes },
                 { "counts", { { "from_datasheet", d.fromDatasheet }, { "estimated", d.estimated }, { "facts", facts.is_object() ? facts.size() : 0 } } } };

    if( d.ddr.found )
        out["ddr"] = { { "family", d.ddr.family }, { "rate_mts", d.ddr.rateMts }, { "rate_from", d.ddr.rateFrom },
                       { "controller", d.ddr.controller }, { "memories", d.ddr.memories } };

    // the request the named analysis would run with (kind "design_inputs", for: "thermal" ...)
    std::string forKind = aRequest.value( "for", std::string() );

    if( !forKind.empty() )
    {
        json rq = aRequest;
        rq.erase( "for" );
        rq["kind"] = forKind;
        FillAnalysisInputs( aPhys, rq );
        rq.erase( "facts" );
        out["filled"] = rq;
    }

    return out;
}


void FillAnalysisInputs( const PHYSICS& aPhys, json& rq )
{
    if( rq.value( "auto", true ) == false )
        return;

    std::string kind = rq.value( "kind", std::string() );

    if( kind != "thermal" && kind != "thermal3d" && kind != "ir_drop" && kind != "pdn_ac" && kind != "ddr_timing" )
        return;

    DESIGN_INPUTS d = DesignInputs( aPhys, rq.value( "facts", json::object() ) );
    json          filled = json::object();

    auto railNamed = [&]( const std::string& net ) -> const DI_RAIL*
    {
        for( const DI_RAIL& r : d.rails )
            if( r.net == net || Bare( r.net ) == Bare( net ) )
                return &r;

        return nullptr;
    };

    auto absent = [&]( const char* k ) { return !rq.contains( k ) || rq[k].is_null() || ( rq[k].is_object() && rq[k].empty() ); };

    if( kind == "thermal" || kind == "thermal3d" )
    {
        if( absent( "powers" ) )
        {
            json powers = json::object();

            for( const DI_PART& p : d.parts )
                if( p.watts >= 0.0005 )
                    powers[p.ref] = R3( p.watts * 10000 ) / 10000;

            rq["powers"] = powers;
            filled["powers"] = powers.size();
        }

        if( absent( "limits" ) )
        {
            json l = json::object();

            for( const DI_PART& p : d.parts )
                if( std::isfinite( p.tjMax ) )
                    l[p.ref] = p.tjMax;

            if( !l.empty() )
            {
                rq["limits"] = l;
                filled["limits"] = l.size();
            }
        }

        if( absent( "theta_jb" ) && kind == "thermal" )
        {
            json l = json::object();

            for( const DI_PART& p : d.parts )
                if( std::isfinite( p.thetaJb ) )
                    l[p.ref] = p.thetaJb;

            if( !l.empty() )
            {
                rq["theta_jb"] = l;
                filled["theta_jb"] = l.size();
            }
        }

        // the rails that carry real current heat their copper too (the four largest, each a DC drop solve)
        if( absent( "rails" ) && rq.value( "auto_rails", true ) )
        {
            json rails = json::object();
            int  n = 0;

            for( const DI_RAIL& r : d.rails )
            {
                if( r.current < 0.1 || r.source.empty() || r.loads.empty() || n >= 4 )
                    continue;

                rails[r.net] = { { "loads", pairs( r.loads ) }, { "source", r.source }, { "volts", r.volts } };
                n++;
            }

            if( !rails.empty() )
            {
                rq["rails"] = rails;
                filled["rails"] = rails.size();
            }
        }
    }
    else if( kind == "ir_drop" || kind == "pdn_ac" )
    {
        std::string net = rq.value( "net", std::string() );

        // no net named: the busiest rail (rails are sorted by current)
        if( net.empty() && !d.rails.empty() && d.rails.front().current > 0 )
        {
            net = d.rails.front().net;
            rq["net"] = net;
            filled["net"] = net;
        }

        const DI_RAIL* r = net.empty() ? nullptr : railNamed( net );

        if( r )
        {
            if( absent( "volts" ) && r->voltsFrom != "its name" )
            {
                rq["volts"] = r->volts;
                filled["volts"] = r->volts;
            }

            if( kind == "ir_drop" )
            {
                if( absent( "source" ) && !r->source.empty() )
                {
                    rq["source"] = r->source;
                    filled["source"] = r->source;
                }

                if( absent( "loads" ) && !( rq.contains( "current" ) && rq["current"].is_number() && rq["current"].get<double>() > 0 )
                    && !r->loads.empty() )
                {
                    rq["loads"] = pairs( r->loads );
                    filled["loads"] = r->loads.size();
                }
            }
            else
            {
                if( absent( "transient_a" ) && r->current > 0 )
                {
                    double step = std::max( 0.05, R3( r->current * 0.5 ) );
                    rq["transient_a"] = step;
                    filled["transient_a"] = step;
                }

                if( absent( "load" ) && !r->loads.empty() )
                {
                    std::string best;
                    double      most = 0;

                    for( auto& [ref, a] : r->loads )
                    {
                        bool series = false;

                        for( const DI_PART& p : d.parts )
                            if( p.ref == ref && ( p.from == "series" || p.from == "regulator" ) )
                                series = true;

                        if( !series && a > most )
                        {
                            most = a;
                            best = ref;
                        }
                    }

                    if( !best.empty() )
                    {
                        rq["load"] = best;
                        filled["load"] = best;
                    }
                }
            }
        }
    }
    else if( kind == "ddr_timing" && d.ddr.found )
    {
        if( absent( "family" ) && !d.ddr.family.empty() )
        {
            rq["family"] = d.ddr.family;
            filled["family"] = d.ddr.family;
        }

        if( ( absent( "rate_mts" ) || ( rq["rate_mts"].is_number() && rq["rate_mts"].get<double>() <= 0 ) ) && d.ddr.rateMts > 0 )
        {
            rq["rate_mts"] = d.ddr.rateMts;
            filled["rate_mts"] = d.ddr.rateMts;
            filled["rate_from"] = d.ddr.rateFrom;
        }

        if( absent( "controller" ) && !d.ddr.controller.empty() )
        {
            rq["controller"] = d.ddr.controller;
            filled["controller"] = d.ddr.controller;
        }

        if( ( absent( "memories" ) || ( rq["memories"].is_array() && rq["memories"].empty() ) ) && !d.ddr.memories.empty() )
        {
            rq["memories"] = d.ddr.memories;
            filled["memories"] = d.ddr.memories;
        }
    }

    if( !filled.empty() )
        rq["auto_filled"] = filled;
}

} // namespace ANALYSIS
