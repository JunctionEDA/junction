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


#include "reliability.h"
#include "board_physics.h"

#include <algorithm>
#include <charconv>
#include <cmath>
#include <regex>
#include <set>

#include <board.h>
#include <footprint.h>
#include <pad.h>
#include <pcb_field.h>

namespace ANALYSIS
{

namespace
{

struct CLASS
{
    const char* key;
    double      fit, ea;
    const char* label;
};

/// Base failure rate (FIT at 40 °C, ground benign) and activation energy (eV) per class.
const std::vector<CLASS>& classes()
{
    static const std::vector<CLASS> list = {
        { "resistor", 0.2, 0.2, "Resistor" },
        { "resistor_network", 0.6, 0.2, "Resistor network" },
        { "potentiometer", 10, 0.3, "Potentiometer" },
        { "cap_ceramic", 0.5, 0.3, "Ceramic capacitor" },
        { "cap_tantalum", 2, 0.4, "Tantalum capacitor" },
        { "cap_electrolytic", 6, 0.5, "Aluminium electrolytic capacitor" },
        { "cap_film", 1, 0.3, "Film capacitor" },
        { "inductor", 0.8, 0.3, "Inductor / ferrite" },
        { "transformer", 5, 0.3, "Transformer" },
        { "diode", 1, 0.4, "Diode" },
        { "diode_power", 3, 0.4, "Rectifier / Schottky / TVS" },
        { "led", 2, 0.4, "LED" },
        { "transistor", 2, 0.5, "Small-signal transistor" },
        { "transistor_power", 8, 0.5, "Power transistor / MOSFET" },
        { "ic_logic", 3, 0.5, "Logic / interface IC" },
        { "ic_analog", 8, 0.5, "Analog IC / op-amp" },
        { "ic_power", 15, 0.6, "Regulator / power IC" },
        { "ic_mcu", 20, 0.5, "Microcontroller / processor / FPGA" },
        { "ic_memory", 10, 0.5, "Memory" },
        { "module", 50, 0.5, "RF or sensor module" },
        { "crystal", 8, 0.3, "Crystal" },
        { "oscillator", 15, 0.4, "Oscillator" },
        { "connector", 0.4, 0.1, "Connector (per contact)" },
        { "switch", 6, 0.1, "Switch / button" },
        { "relay", 25, 0.3, "Relay" },
        { "fuse", 3, 0.2, "Fuse / PTC" },
        { "battery", 40, 0.5, "Battery / holder" },
        { "other", 5, 0.4, "Other" },
    };

    return list;
}


const CLASS* classByKey( const std::string& k )
{
    for( const CLASS& c : classes() )
    {
        if( k == c.key )
            return &c;
    }

    return nullptr;
}


const double JOINT_SMD = 0.02, JOINT_THT = 0.04;
const double K_BOLTZ = 8.617e-5, T_REF = 40;


std::regex re( const char* aPattern )
{
    return std::regex( aPattern, std::regex::ECMAScript | std::regex::icase );
}


bool has( const std::regex& r, std::initializer_list<const std::string*> aTexts )
{
    for( const std::string* s : aTexts )
    {
        if( s && !s->empty() && std::regex_search( *s, r ) )
            return true;
    }

    return false;
}


std::string field( const REL_PART& p, const char* aName )
{
    auto it = p.fields.find( aName );
    return it == p.fields.end() ? std::string() : it->second;
}


/// JavaScript's Number( text ): surrounding white space ignored, "" is 0, anything else unreadable is NaN.
double jsNumber( const std::string& aText )
{
    size_t a = 0, b = aText.size();

    while( a < b && std::isspace( (unsigned char) aText[a] ) )
        a++;

    while( b > a && std::isspace( (unsigned char) aText[b - 1] ) )
        b--;

    if( a == b )
        return 0;

    std::string s = aText.substr( a, b - a );
    char*       end = nullptr;
    double      v = std::strtod( s.c_str(), &end );

    if( !end || *end || s.find_first_of( "xXnN" ) != std::string::npos )
        return std::nan( "" );

    return v;
}


/// (+v.toFixed(n)): rounded to n decimals.
double fixedNum( double v, int n )
{
    char buf[64];
    snprintf( buf, sizeof buf, "%.*f", n, v );
    return std::strtod( buf, nullptr );
}


std::string fixedStr( double v, int n )
{
    char buf[64];
    snprintf( buf, sizeof buf, "%.*f", n, v );
    return buf;
}


/// A number as JavaScript prints it.
std::string jsStr( double v )
{
    if( std::isnan( v ) )
        return "NaN";

    if( std::isinf( v ) )
        return v > 0 ? "Infinity" : "-Infinity";

    if( v == 0 )
        return "0";

    char buf[64];
    auto r = std::to_chars( buf, buf + sizeof buf, v );
    return std::string( buf, r.ptr );
}


std::string lower( std::string s )
{
    for( char& c : s )
        c = (char) std::tolower( (unsigned char) c );

    return s;
}

} // namespace


std::string Grouped( double v )
{
    if( std::isinf( v ) )
        return "∞";

    char buf[64];
    snprintf( buf, sizeof buf, "%.0f", std::floor( std::abs( v ) + 0.5 ) );
    std::string d = buf, out;

    for( size_t i = 0; i < d.size(); i++ )
    {
        if( i && ( d.size() - i ) % 3 == 0 )
            out += ',';

        out += d[i];
    }

    return ( v < 0 ? "-" : "" ) + out;
}


const std::vector<REL_ENVIRONMENT>& RelEnvironments()
{
    static const std::vector<REL_ENVIRONMENT> list = {
        { "ground_benign", "Ground, benign (office, lab)", 1 },
        { "ground_fixed", "Ground, fixed (industrial, outdoor enclosure)", 2 },
        { "ground_mobile", "Ground, mobile (vehicles, handheld)", 4 },
        { "naval", "Naval, sheltered", 5 },
        { "airborne", "Airborne, inhabited", 6 },
        { "automotive", "Automotive, under the hood", 8 },
        { "space", "Space, flight", 0.5 },
    };

    return list;
}


/// The reliability class of a part from its reference, value, library id and footprint (reliability.ts classOf).
static std::pair<std::string, std::string> classOf( const REL_PART& p )
{
    std::string ref;

    for( char c : p.ref )
        ref += (char) std::toupper( (unsigned char) c );

    std::string all = p.value + " " + p.lib + " " + p.footprint;
    std::string given = field( p, "Reliability Class" );

    if( given.empty() )
        given = field( p, "Reliability" );

    if( !given.empty() && classByKey( given ) )
        return { given, "Reliability Class field" };

    std::string pre;

    for( char c : ref )
    {
        if( c < 'A' || c > 'Z' )
            break;

        pre += c;
    }

    const std::string* A = &all;
    static const std::regex rNet = re( "array|network|RN\\d|x4|4x" ), rPot = re( "pot|trim" );

    if( pre == "R" || pre == "RN" )
    {
        if( has( rNet, { A } ) || pre == "RN" )
            return { "resistor_network", "reference" };

        if( has( rPot, { A } ) )
            return { "potentiometer", "value" };

        return { "resistor", "reference" };
    }

    if( pre == "RV" || pre == "VR" )
        return { "potentiometer", "reference" };

    if( pre == "C" )
    {
        static const std::regex elec = re( "CP_|Elec|electrolytic|CAP_?ALU|_Radial|CP_Elec|aluminium|aluminum" );
        static const std::regex tant = re( "tant|CP_Tantalum|TAJ|T491|T520|_Tantalum" );
        static const std::regex film = re( "film|MKT|MKP|_Film" );

        if( has( elec, { &p.lib, &p.footprint, &p.value } ) )
            return { "cap_electrolytic", "library / footprint" };

        if( has( tant, { A } ) )
            return { "cap_tantalum", "library / footprint" };

        if( has( film, { A } ) )
            return { "cap_film", "library / footprint" };

        return { "cap_ceramic", "reference" };
    }

    if( pre == "L" || pre == "FB" )
        return { "inductor", "reference" };

    if( pre == "T" || pre == "TR" )
        return { "transformer", "reference" };

    if( pre == "D" || pre == "LED" )
    {
        static const std::regex led = re( "^LED|LED_|:LED|WS28|SK68|APA10" );
        static const std::regex pwr = re( "schottky|SS\\d|SMAJ|SMBJ|TVS|1N54|1N40|MBR|STPS|rectifier|zener|SMF" );

        if( pre == "LED" || has( led, { &p.value, &p.lib } ) )
            return { "led", "library" };

        if( has( pwr, { A } ) )
            return { "diode_power", "value" };

        return { "diode", "reference" };
    }

    if( pre == "Q" || pre == "M" )
    {
        static const std::regex pwr =
                re( "D2PAK|DPAK|TO-220|TO-252|TO-263|PowerPAK|SO-8|PDFN|SON|DFN|CSD|IRF|AO4|SI4|power" );

        if( has( pwr, { &p.footprint, &p.value, &p.lib } ) )
            return { "transistor_power", "footprint" };

        return { "transistor", "reference" };
    }

    if( pre == "Y" || pre == "X" || pre == "XTAL" )
    {
        static const std::regex osc = re( "osc|TCXO|VCXO|SiT|ASE|ASDM" ), osc2 = re( "osc" );

        if( has( osc, { A } ) || ( p.pins >= 4 && has( osc2, { A } ) ) )
            return { "oscillator", "value" };

        return { "crystal", "reference" };
    }

    if( pre == "J" || pre == "P" || pre == "CN" || pre == "CON" || pre == "X" || pre == "USB" )
        return { "connector", "reference" };

    if( pre == "SW" || pre == "S" || pre == "BTN" )
        return { "switch", "reference" };

    if( pre == "K" || pre == "RL" )
        return { "relay", "reference" };

    if( pre == "F" || pre == "PTC" )
        return { "fuse", "reference" };

    if( pre == "BT" || pre == "B" || pre == "BAT" )
        return { "battery", "reference" };

    if( pre == "U" || pre == "IC" || pre == "A" || pre == "MOD" || pre == "M" )
    {
        static const std::regex mod = re( "ESP32-|ESP8266|WROOM|WROVER|nRF52\\d+-?mod|module|RFM\\d|SX12|BME|BMP|MPU|"
                                          "ICM|SIM\\d{3}|NINA|BM\\d{2}|E73|_Module|RF_Module" );
        static const std::regex mcu = re( "STM32|ATSAM|ATMEGA|ATTINY|RP2040|RP2350|ESP32|nRF5|PIC\\d|MSP430|LPC\\d|"
                                          "iCE40|ECP5|XC7|GD32|CH5\\d|CH32|EFM32|SAMD|IMX|FPGA|MCU|Processor" );
        static const std::regex mem = re( "flash|eeprom|sram|dram|ddr|W25Q|AT24|IS62|MX25|24LC|25LC|AT25|psram|memory" );
        static const std::regex pwr = re( "LDO|regulator|buck|boost|TPS|LM1117|AMS1117|AP2112|MP\\d{4}|LT\\d{4}|TLV7|"
                                          "XC62|charger|BQ\\d|MCP738|power|converter|Regulator_" );
        static const std::regex ana = re( "opamp|op-amp|OPA\\d|LM358|TL07|MCP60|AD8|INA\\d|comparator|ADC|DAC|"
                                          "Amplifier_|Analog|LMV|TLV9" );

        if( has( mod, { A } ) )
            return { "module", "library" };

        if( has( mcu, { A } ) )
            return { "ic_mcu", "value" };

        if( has( mem, { A } ) )
            return { "ic_memory", "value" };

        if( has( pwr, { A } ) )
            return { "ic_power", "value" };

        if( has( ana, { A } ) )
            return { "ic_analog", "value" };

        return { "ic_logic", "reference" };
    }

    return { "other", "no class from the reference" };
}


REL_RESULT Reliability( const std::vector<REL_PART>& aParts, const REL_OPTIONS& o )
{
    double ambient = o.ambientC && std::isfinite( *o.ambientC ) ? *o.ambientC : 40;

    const REL_ENVIRONMENT* env = &RelEnvironments()[0];

    for( const REL_ENVIRONMENT& e : RelEnvironments() )
    {
        if( e.key == o.environment )
            env = &e;
    }

    double piE = env->pi;
    double mission = o.missionH && *o.missionH > 0 ? *o.missionH : 5 * 8760;

    auto piT = []( double ea, double t )
    {
        return std::exp( ( ea / K_BOLTZ ) * ( 1 / ( T_REF + 273.15 ) - 1 / ( t + 273.15 ) ) );
    };

    REL_RESULT           res;
    std::vector<REL_ROW> rows;
    static const std::regex noPart = re( "^(TP|MH|H|FID|NT|JP|SB|G|LOGO)\\d" );
    static const std::regex fitUnit = re( "\\s*FIT$" ), degC = re( "\\s*°?C$" );

    for( const REL_PART& p : aParts )
    {
        if( p.dnp )
        {
            res.skipped.push_back( p.ref + " (do not populate)" );
            continue;
        }

        if( ( !p.ref.empty() && p.ref[0] == '#' ) || std::regex_search( p.ref, noPart ) )
        {
            res.skipped.push_back( p.ref + " (no part fitted)" );
            continue;
        }

        auto [cls, source] = classOf( p );
        const CLASS* c = classByKey( cls );

        std::string fitText = field( p, "FIT" );

        if( fitText.empty() )
            fitText = field( p, "Failure Rate" );

        double fitField = jsNumber( std::regex_replace( fitText, fitUnit, "" ) );
        bool   fitGiven = std::isfinite( fitField ) && fitField > 0;
        auto   ov = o.overrides.find( p.ref );

        double      base = ov != o.overrides.end() ? ov->second : fitGiven ? fitField : c->fit;
        std::string src = ov != o.overrides.end() ? "given" : fitGiven ? "FIT field" : source;

        if( cls == "connector" && !fitGiven )
        {
            base = c->fit * std::max( 1, p.pins );
            src += ", " + std::to_string( p.pins ) + " contacts";
        }

        if( cls == "ic_mcu" || cls == "ic_logic" || cls == "ic_memory" )
            base += 0.02 * std::max( 0, p.pins - 8 );

        std::string tempText = field( p, "Temperature" );
        std::string tText = tempText.empty() ? field( p, "Operating Temperature" ) : tempText;
        double      t = jsNumber( std::regex_replace( tText, degC, "" ) );
        bool        tempGiven = tempText.find_first_not_of( " \t\r\n" ) != std::string::npos;
        double      temp = std::isfinite( t ) && tempGiven ? t : ambient;

        double pt = piT( c->ea, temp );
        double joints = std::max( 1, p.pins ) * ( p.tht ? JOINT_THT : JOINT_SMD );

        REL_ROW r;
        r.ref = p.ref;
        r.cls = c->label;
        r.baseFit = fixedNum( base, 3 );
        r.piT = fixedNum( pt, 3 );
        r.piE = piE;
        r.joints = fixedNum( joints, 3 );
        r.fit = ( base * pt + joints ) * piE;
        r.source = src;
        rows.push_back( r );
    }

    double total = 0;

    for( const REL_ROW& r : rows )
        total += r.fit;

    for( REL_ROW& r : rows )
        r.share = total ? r.fit / total : 0;

    std::stable_sort( rows.begin(), rows.end(), []( const REL_ROW& a, const REL_ROW& b ) { return b.fit < a.fit; } );

    std::vector<std::pair<std::string, std::pair<int, double>>> byClass;

    for( const REL_ROW& r : rows )
    {
        auto it = std::find_if( byClass.begin(), byClass.end(), [&]( auto& e ) { return e.first == r.cls; } );

        if( it == byClass.end() )
        {
            byClass.push_back( { r.cls, { 0, 0.0 } } );
            it = byClass.end() - 1;
        }

        it->second.first++;
        it->second.second += r.fit;
    }

    double mtbf = total > 0 ? 1e9 / total : INFINITY;

    res.parts = (int) rows.size();
    res.fit = fixedNum( total, 2 );
    res.mtbfH = std::isinf( mtbf ) ? mtbf : std::floor( mtbf + 0.5 );
    res.mtbfYears = fixedNum( mtbf / 8760, 1 );
    res.missionH = mission;
    res.reliability = fixedNum( std::exp( -total * 1e-9 * mission ), 5 );
    res.ambientC = ambient;
    res.environment = env->label;

    for( const auto& [k, v] : byClass )
        res.byClass.push_back( { k, v.first, fixedNum( v.second, 2 ), fixedNum( total ? v.second / total : 0, 3 ) } );

    std::stable_sort( res.byClass.begin(), res.byClass.end(),
                      []( const REL_CLASS_ROW& a, const REL_CLASS_ROW& b ) { return b.fit < a.fit; } );

    for( REL_ROW& r : rows )
    {
        r.fit = fixedNum( r.fit, 3 );
        r.share = fixedNum( r.share, 4 );
    }

    res.rows = rows;

    std::vector<REL_FINDING>& F = res.findings;
    F.push_back( { "reliability.mtbf", "note",
                   "Predicted " + jsStr( res.fit ) + " FIT for " + std::to_string( res.parts ) + " parts at "
                           + jsStr( ambient ) + " °C, " + lower( res.environment ) + ": MTBF " + Grouped( res.mtbfH )
                           + " h (" + jsStr( res.mtbfYears ) + " years), " + fixedStr( res.reliability * 100, 2 )
                           + " % surviving " + jsStr( std::floor( mission / 8760 * 10 + 0.5 ) / 10 )
                           + " years. Parts-count method with typical commercial rates; it ranks what limits the "
                             "board.",
                   {} } );

    if( o.targetMtbfH && *o.targetMtbfH && mtbf < *o.targetMtbfH )
    {
        REL_FINDING f{ "reliability.target", "error",
                       "The predicted MTBF (" + Grouped( res.mtbfH ) + " h) is below the target of "
                               + Grouped( *o.targetMtbfH )
                               + " h. The largest contributors are listed under reliability.hotspot.",
                       {} };

        for( size_t i = 0; i < rows.size() && i < 6; i++ )
            f.items.push_back( rows[i].ref );

        F.push_back( f );
    }

    std::vector<const REL_ROW*> top, elec, unknown;

    for( const REL_ROW& r : rows )
    {
        if( r.share >= 0.2 )
            top.push_back( &r );

        if( r.cls.rfind( "Aluminium", 0 ) == 0 )
            elec.push_back( &r );

        if( r.cls == "Other" )
            unknown.push_back( &r );
    }

    auto refs = []( const std::vector<const REL_ROW*>& l )
    {
        std::string s;

        for( size_t i = 0; i < l.size(); i++ )
            s += ( i ? ", " : "" ) + l[i]->ref;

        return s;
    };

    auto items = []( const std::vector<const REL_ROW*>& l )
    {
        std::vector<std::string> v;

        for( const REL_ROW* r : l )
            v.push_back( r->ref );

        return v;
    };

    if( !top.empty() )
    {
        std::string list;

        for( size_t i = 0; i < top.size(); i++ )
        {
            list += ( i ? ", " : "" ) + top[i]->ref + " (" + lower( top[i]->cls ) + ", "
                    + fixedStr( top[i]->share * 100, 0 ) + " %)";
        }

        F.push_back( { "reliability.hotspot", "warning",
                       list + " " + ( top.size() == 1 ? "carries" : "carry" )
                               + " a fifth or more of the board's failure rate: a better grade, a lower temperature or "
                                 "derating there moves the MTBF most.",
                       items( top ) } );
    }

    if( !elec.empty() )
    {
        F.push_back( { "reliability.electrolytic", "warning",
                       "Aluminium electrolytic capacitors wear out (their life halves for every 10 °C): " + refs( elec )
                               + ". Check the rated life at the ripple current and temperature, or use ceramic or "
                                 "polymer parts.",
                       items( elec ) } );
    }

    if( ambient > 70 )
    {
        std::string factor = "several";

        if( !rows.empty() )
        {
            static const std::regex semi = re( "IC|transistor" );
            double                  v = piT( 0.5, ambient );

            for( const REL_ROW& r : rows )
            {
                if( std::regex_search( r.cls, semi ) )
                {
                    v = r.piT;
                    break;
                }
            }

            factor = fixedStr( v, 1 );
        }

        F.push_back( { "reliability.temperature", "warning",
                       "At " + jsStr( ambient ) + " °C every semiconductor fails " + factor
                               + " times as often as at 40 °C; check each part's temperature range and derating.",
                       {} } );
    }

    if( !unknown.empty() )
    {
        F.push_back( { "reliability.unclassified", "note",
                       "No class could be read for " + refs( unknown )
                               + "; they count as 5 FIT. Give them a \"Reliability Class\" or \"FIT\" field.",
                       items( unknown ) } );
    }

    return res;
}


std::vector<REL_PART> ReliabilityParts( const BOARD* aBoard )
{
    std::vector<REL_PART> out;

    for( const FOOTPRINT* fp : aBoard->Footprints() )
    {
        std::string ref = fp->GetReference().ToStdString();

        if( ref.empty() )
            continue;

        std::set<std::string> numbers;
        bool                  tht = false;
        int                   pads = 0;

        for( const PAD* p : fp->Pads() )
        {
            if( p->GetNumber().IsEmpty() || p->GetAttribute() == PAD_ATTRIB::NPTH )
                continue;

            pads++;
            numbers.insert( p->GetNumber().ToStdString() );

            if( p->GetAttribute() == PAD_ATTRIB::PTH )
                tht = true;
        }

        if( fp->IsBoardOnly() && !pads )
            continue;

        REL_PART part;
        part.ref = ref;
        part.value = fp->GetValue().ToStdString();
        part.lib = fp->GetFPID().Format().c_str();
        part.footprint = part.lib;
        part.pins = (int) numbers.size();
        part.dnp = fp->IsDNP();
        part.tht = tht;

        for( const PCB_FIELD* f : fp->GetFields() )
        {
            if( f )
                part.fields[f->GetName().ToStdString()] = f->GetText().ToStdString();
        }

        out.push_back( part );
    }

    return out;
}

} // namespace ANALYSIS
