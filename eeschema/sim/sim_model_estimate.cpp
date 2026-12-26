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

#include <sim/sim_model_estimate.h>

#include <datasheet/datasheet_power.h>
#include <lib_symbol.h>
#include <sch_field.h>
#include <sch_pin.h>
#include <sch_screen.h>
#include <sch_sheet_path.h>
#include <sch_symbol.h>
#include <schematic.h>

#include <algorithm>
#include <cctype>
#include <cmath>
#include <functional>
#include <regex>
#include <set>

#include <fmt/format.h>
#include <nlohmann/json.hpp>

using json = nlohmann::json;


namespace
{

std::string up( std::string s )
{
    for( char& c : s )
        c = (char) std::toupper( (unsigned char) c );

    return s;
}


bool rx( const std::string& aText, const char* aPattern )
{
    return std::regex_search( aText, std::regex( aPattern, std::regex::icase ) );
}


/// A pin name for matching: upper case, without spaces, underscores, KiCad's overbar markup and "~" (no name).
std::string pinKey( const std::string& aName )
{
    std::string out;

    for( size_t i = 0; i < aName.size(); ++i )
    {
        char c = aName[i];

        if( c == '~' && i + 1 < aName.size() && aName[i + 1] == '{' )
        {
            ++i;
            continue;
        }

        if( c == '{' || c == '}' || c == ' ' || c == '_' )
            continue;

        out.push_back( (char) std::toupper( (unsigned char) c ) );
    }

    return out == "~" ? std::string() : out;
}


std::string num( double v )
{
    return fmt::format( "{:.6g}", v );
}


bool finite( double v )
{
    return std::isfinite( v );
}


// ---------------------------------------------------------------- the datasheet facts (PowerFactsJson)

struct FACT
{
    double value = NAN;
    int    page = 0;

    bool ok() const { return std::isfinite( value ); }
};


FACT rowBest( const json& r )
{
    FACT f;

    if( !r.is_object() )
        return f;

    for( const char* k : { "typ", "max", "min" } )
    {
        if( r.contains( k ) && r[k].is_number() )
        {
            f.value = r[k].get<double>();
            break;
        }
    }

    f.page = r.value( "page", 0 );
    return f;
}


FACT rowUpper( const json& r )
{
    FACT f;

    if( !r.is_object() )
        return f;

    for( const char* k : { "max", "typ", "min" } )
    {
        if( r.contains( k ) && r[k].is_number() )
        {
            f.value = r[k].get<double>();
            break;
        }
    }

    f.page = r.value( "page", 0 );
    return f;
}


const json* usable( const json* aFacts )
{
    if( !aFacts || !aFacts->is_object() || aFacts->contains( "error" ) )
        return nullptr;

    return aFacts;
}


FACT factOf( const json* aFacts, const char* aKey, bool aUpper = false )
{
    if( !aFacts || !aFacts->contains( aKey ) )
        return {};

    return aUpper ? rowUpper( ( *aFacts )[aKey] ) : rowBest( ( *aFacts )[aKey] );
}


/// The datasheet's working supply current: the largest typical among its active rows (as design_inputs.cpp reads it).
FACT activeCurrent( const json* aFacts )
{
    FACT best;

    if( !aFacts || !aFacts->contains( "active" ) || !( *aFacts )["active"].is_array() )
        return best;

    for( const json& r : ( *aFacts )["active"] )
    {
        FACT f = rowBest( r );

        if( f.ok() && f.value > 0 && f.value < 5 && ( !best.ok() || f.value > best.value ) )
            best = f;
    }

    return best;
}


// ---------------------------------------------------------------- building one estimate

struct BUILDER
{
    SIM_ESTIMATE&                      est;
    const SIM_ESTIMATE_PART&           part;
    std::vector<std::string>           lines;
    std::map<std::string, std::string> node; ///< pin number -> the node inside the subcircuit
    int                                firstPage = 0;

    BUILDER( SIM_ESTIMATE& aEst, const SIM_ESTIMATE_PART& aPart ) :
            est( aEst ),
            part( aPart )
    {
    }

    double param( const std::string& aName, double aValue, const std::string& aUnit, const std::string& aFrom )
    {
        est.params.push_back( { aName, aValue, aUnit, aFrom } );
        return aValue;
    }

    /// A figure from the datasheet when it has it, else the typical one.
    double fact( const std::string& aName, const FACT& aFact, double aTypical, const std::string& aUnit,
                 const std::string& aTypicalFrom = "typical" )
    {
        if( aFact.ok() )
        {
            if( !firstPage && aFact.page )
                firstPage = aFact.page;

            return param( aName, aFact.value, aUnit,
                          aFact.page ? fmt::format( "datasheet p.{}", aFact.page ) : std::string( "datasheet" ) );
        }

        return param( aName, aTypical, aUnit, aTypicalFrom );
    }

    /// Ports: every listed pin number, through its sense source, in pin order.
    void ports( const std::vector<std::string>& aPins )
    {
        int k = 0;

        for( const std::string& p : aPins )
        {
            if( node.count( p ) )
                continue;

            ++k;
            std::string sense = fmt::format( "vi{}", k );
            est.ports.push_back( p );
            est.senses[p] = sense;
            node[p] = fmt::format( "n{}", k );
            lines.push_back( fmt::format( "{} p{} n{} 0", sense, k, k ) );
        }
    }

    std::string n( const std::string& aPin ) const
    {
        auto it = node.find( aPin );
        return it == node.end() ? std::string( "0" ) : it->second;
    }

    void line( const std::string& aLine ) { lines.push_back( aLine ); }

    void finish( const std::string& aNote )
    {
        est.subckt = "EST_" + std::regex_replace( up( part.ref ), std::regex( "[^A-Z0-9]" ), "_" );

        std::string head = ".subckt " + est.subckt;

        for( size_t i = 0; i < est.ports.size(); ++i )
            head += fmt::format( " p{}", i + 1 );

        std::string text = fmt::format(
                "* {} {}: estimated model ({}), {}\n", part.ref, est.kind,
                firstPage ? fmt::format( "datasheet p.{}", firstPage ) : std::string( "typical values" ), aNote );
        text += head + "\n";

        for( const std::string& l : lines )
            text += l + "\n";

        text += ".ends " + est.subckt + "\n";

        est.spice = text;
        est.simulated = true;
        est.note = aNote;
        est.source = firstPage ? fmt::format( "datasheet p.{}", firstPage ) : std::string( "typical values" );
    }
};


SIM_ESTIMATE skipped( SIM_ESTIMATE aEst, const std::string& aNote )
{
    aEst.simulated = false;
    aEst.note = aNote;
    aEst.source = "";
    aEst.spice.clear();
    aEst.ports.clear();
    aEst.senses.clear();
    return aEst;
}


std::string textOf( const SIM_ESTIMATE_PART& p )
{
    return up( p.value + " " + p.mpn + " " + p.description + " " + p.keywords + " " + p.libId );
}


/// The pins that are not "not connected".
std::vector<const SIM_ESTIMATE_PIN*> livePins( const SIM_ESTIMATE_PART& p )
{
    std::vector<const SIM_ESTIMATE_PIN*> out;
    std::set<std::string>                seen;

    for( const SIM_ESTIMATE_PIN& pin : p.pins )
    {
        if( pin.type == ELECTRICAL_PINTYPE::PT_NC || pin.type == ELECTRICAL_PINTYPE::PT_NIC )
            continue;

        if( seen.insert( pin.number ).second )
            out.push_back( &pin );
    }

    return out;
}


std::vector<std::string> numbers( const std::vector<const SIM_ESTIMATE_PIN*>& aPins )
{
    std::vector<std::string> out;

    for( const SIM_ESTIMATE_PIN* p : aPins )
        out.push_back( p->number );

    return out;
}


/// The first pin whose name matches the pattern (whole name).
const SIM_ESTIMATE_PIN* pinNamed( const std::vector<const SIM_ESTIMATE_PIN*>& aPins, const char* aPattern )
{
    std::regex re( aPattern, std::regex::icase );

    for( const SIM_ESTIMATE_PIN* p : aPins )
    {
        if( std::regex_match( pinKey( p->name ), re ) )
            return p;
    }

    return nullptr;
}


std::vector<const SIM_ESTIMATE_PIN*> pinsNamed( const std::vector<const SIM_ESTIMATE_PIN*>& aPins,
                                                const char*                                 aPattern )
{
    std::regex                           re( aPattern, std::regex::icase );
    std::vector<const SIM_ESTIMATE_PIN*> out;

    for( const SIM_ESTIMATE_PIN* p : aPins )
    {
        if( std::regex_match( pinKey( p->name ), re ) )
            out.push_back( p );
    }

    return out;
}


const char* const GND_RE =
        R"((GND|VSS|AGND|DGND|PGND|SGND|GNDA|GNDD|GNDPWR|EP|EPAD|PAD|0V|VSSA|VSSD|THERMALPAD|TAB)\d*)";


/// The two terminals of a two pin part by name (anode/cathode style), else by number.
bool twoTerminals( const SIM_ESTIMATE_PART& aPart, const char* aPlus, const char* aMinus, const std::string& aPlusNum,
                   std::string& aP, std::string& aM )
{
    auto pins = livePins( aPart );

    if( pins.size() != 2 )
        return false;

    const SIM_ESTIMATE_PIN* p = pinNamed( pins, aPlus );
    const SIM_ESTIMATE_PIN* m = pinNamed( pins, aMinus );

    if( p && m && p != m )
    {
        aP = p->number;
        aM = m->number;
        return true;
    }

    // KiCad's diode and LED symbols: 1 = K, 2 = A
    if( pins[0]->number == aPlusNum )
    {
        aP = pins[0]->number;
        aM = pins[1]->number;
    }
    else
    {
        aP = pins[1]->number;
        aM = pins[0]->number;
    }

    return true;
}


/// High impedance leaks to the reference for every port not driven yet, so no node is left floating at DC.
void leakRest( BUILDER& b, const std::set<std::string>& aUsed, const std::string& aRef )
{
    int k = 0;

    for( const std::string& p : b.est.ports )
    {
        if( aUsed.count( p ) )
            continue;

        if( b.n( p ) == aRef )
            continue;

        b.line( fmt::format( "RLK{} {} {} 1G", ++k, b.n( p ), aRef ) );
    }
}


// ---------------------------------------------------------------- classes

SIM_ESTIMATE twoPinR( SIM_ESTIMATE est, const SIM_ESTIMATE_PART& part, double aR, const std::string& aFrom,
                      const std::string& aNote )
{
    auto pins = livePins( part );

    if( pins.size() != 2 )
        return skipped( est, fmt::format( "a {} with {} pins is not estimated", est.kind, pins.size() ) );

    BUILDER b( est, part );
    b.ports( numbers( pins ) );
    double r = b.param( "r", aR, "Ohm", aFrom );
    b.line( fmt::format( "R1 {} {} {}", b.n( pins[0]->number ), b.n( pins[1]->number ), num( r ) ) );
    b.finish( aNote );
    return est;
}


SIM_ESTIMATE ferrite( SIM_ESTIMATE est, const SIM_ESTIMATE_PART& part )
{
    auto pins = livePins( part );

    if( pins.size() != 2 )
        return skipped( est, "a ferrite bead with more than two pins is not estimated" );

    BUILDER     b( est, part );
    std::smatch m;
    std::string v = up( part.value + " " + part.description );
    double      z = NAN;

    if( std::regex_search( v, m, std::regex( R"((\d+(?:\.\d+)?)\s*(?:R|OHM|Ω)?\s*@\s*100\s*MHZ)" ) ) )
        z = std::stod( m[1].str() );

    b.ports( numbers( pins ) );
    double dcr = b.param( "dcr", 0.1, "Ohm", "typical" );

    if( finite( z ) && z > 0 )
    {
        // the classic bead: its DC resistance in series with an inductor that reaches the rated impedance at
        // 100 MHz, damped by that impedance
        b.param( "z_100mhz", z, "Ohm", "value" );
        double l = b.param( "l", z / ( 2 * M_PI * 100e6 ), "H", "value" );
        b.line( fmt::format( "R1 {} m1 {}", b.n( pins[0]->number ), num( dcr ) ) );
        b.line( fmt::format( "L1 m1 {} {}", b.n( pins[1]->number ), num( l ) ) );
        b.line( fmt::format( "R2 m1 {} {}", b.n( pins[1]->number ), num( z ) ) );
        b.finish( "DC resistance with the impedance at 100 MHz" );
    }
    else
    {
        b.line( fmt::format( "R1 {} {} {}", b.n( pins[0]->number ), b.n( pins[1]->number ), num( dcr ) ) );
        b.finish( "its DC resistance" );
    }

    return est;
}


SIM_ESTIMATE battery( SIM_ESTIMATE est, const SIM_ESTIMATE_PART& part )
{
    std::string text = textOf( part );
    double      v = SIM_MODEL_ESTIMATE::VoltageIn( up( part.value ) );
    std::string from = "value";
    double      rint = 0.1;

    if( !finite( v ) )
    {
        from = "part family";

        if( rx( text, R"(CR\d{4}|COIN)" ) )
            v = 3.0, rint = 15;
        else if( rx( text, R"(LIPO|LI-?ION|LI-?PO|18650|21700|LIFEPO)" ) )
            v = rx( text, "LIFEPO" ) ? 3.2 : 3.7;
        else if( rx( text, R"(NIMH|NICD)" ) )
            v = 1.2;
        else if( rx( text, R"(\bAAA?\b|ALKALINE|LR\d)" ) )
            v = 1.5, rint = 0.2;
        else
            return skipped( est, "the battery's voltage is not in its value" );
    }

    std::string p, m;

    if( !twoTerminals( part, R"(\+|POS|PLUS|BAT\+|VBAT)", R"(-|NEG|MINUS|BAT-|GND)", "1", p, m ) )
        return skipped( est, "a battery with more than two pins is not estimated" );

    BUILDER b( est, part );
    b.ports( { p, m } );
    v = b.param( "v", v, "V", from );
    rint = b.param( "r_internal", rint, "Ohm", "typical" );
    b.line( fmt::format( "V1 m1 {} DC {}", b.n( m ), num( v ) ) );
    b.line( fmt::format( "R1 m1 {} {}", b.n( p ), num( rint ) ) );
    b.finish( "a voltage source with its internal resistance" );
    return est;
}


SIM_ESTIMATE diodeLike( SIM_ESTIMATE est, const SIM_ESTIMATE_PART& part, const json* facts )
{
    std::string text = textOf( part );
    std::string a, k;

    if( !twoTerminals( part, R"(A|ANODE|\+)", R"(K|C|CATHODE|-)", "2", a, k ) )
        return skipped( est, fmt::format( "a {} with more than two pins is not estimated", est.kind ) );

    BUILDER      b( est, part );
    const double vt = 0.025852;
    b.ports( { a, k } );

    double      vf, ifwd, nn, rs = 0.5, bv = 0, ibv = 0, cj = 10e-12;
    FACT        fvf = factOf( facts, "vf" );
    std::string note;

    if( est.kind == "led" )
    {
        double      typ = 2.0;
        std::string from = "typical";

        if( rx( text, R"(BLUE|WHITE|\bW\b|UV|VIOLET|TRUE.?GREEN|PURE.?GREEN|RGB)" ) )
            typ = 3.0, from = "colour";
        else if( rx( text, R"(\bIR\b|INFRA|940|850NM)" ) )
            typ = 1.25, from = "colour";
        else if( rx( text, R"(GREEN)" ) )
            typ = 2.1, from = "colour";
        else if( rx( text, R"(YELLOW|AMBER|ORANGE)" ) )
            typ = 2.05, from = "colour";
        else if( rx( text, R"(RED)" ) )
            typ = 1.9, from = "colour";

        vf = b.fact( "vf", fvf, typ, "V", from );
        ifwd = b.param( "if", 0.02, "A", "typical" );
        rs = b.param( "rs", 2, "Ohm", "typical" );
        note = "a diode with the LED's forward voltage at 20 mA";
    }
    else
    {
        bool schottky = rx( text, R"(SCHOTTKY|\bBAT\d|\bSS\d|1N58|MBR|STPS|SB\d|\bB5\d|RB\d|PMEG|BAS40|BAT54)" );
        bool power = rx( text, R"(1N400|1N540|\bSS\d|MBR|STPS|\bS[1-3][A-M]\b|\bM7\b|\bUS1|ES\d|\bB5\d|SB\d)" );
        vf = b.fact( "vf", fvf,
                     schottky ? 0.35
                     : power  ? 0.85
                              : 0.7,
                     "V", schottky || power ? "part family" : "typical" );
        ifwd = b.param( "if", power ? 1.0 : 0.01, "A", power ? "part family" : "typical" );
        rs = b.param( "rs", power ? 0.05 : 0.5, "Ohm", "typical" );
        note = schottky ? "a Schottky diode" : "a silicon diode";

        if( est.kind == "zener" || est.kind == "tvs" )
        {
            double z = SIM_MODEL_ESTIMATE::VoltageIn( up( part.value ) );

            if( !finite( z ) )
                z = SIM_MODEL_ESTIMATE::VoltageIn( up( part.mpn ) );

            if( !finite( z ) )
                return skipped( est, "the breakdown voltage is not in its value" );

            if( est.kind == "tvs" )
            {
                // a TVS is rated by its stand-off voltage; it breaks down about 11 % above it
                b.param( "v_standoff", z, "V", "value" );
                z *= 1.11;
            }

            bv = b.param( "bv", z, "V", "value" );
            ibv = b.param( "ibv", est.kind == "tvs" ? 1e-3 : 5e-3, "A", "typical" );
            note = est.kind == "tvs" ? "a diode breaking down above the stand-off voltage" : "a zener diode";
        }
    }

    // IS from the forward voltage at the forward current; N kept large enough that IS stays above 1e-18 A
    double vj = std::max( 0.1, vf - ifwd * rs );
    nn = std::max( est.kind == "led" ? 1.8 : 1.0, vj / ( vt * std::log( ifwd / 1e-18 ) ) );
    double is = ifwd * std::exp( -vj / ( nn * vt ) );
    b.param( "n", nn, "", "fit" );
    b.param( "is", is, "A", "fit" );

    std::string model =
            fmt::format( ".model DEST D(IS={} N={} RS={} CJO={}", num( is ), num( nn ), num( rs ), num( cj ) );

    if( bv > 0 )
        model += fmt::format( " BV={} IBV={}", num( bv ), num( ibv ) );

    b.line( model + ")" );
    b.line( fmt::format( "D1 {} {} DEST", b.n( a ), b.n( k ) ) );
    b.finish( note );
    return est;
}


struct TRANSISTOR_FIGURE
{
    const char* re;
    bool        p;    ///< PNP / P channel
    double      a, b; ///< BJT: hFE; MOSFET: Vth (V, its magnitude), Rds(on) (Ohm)
};


SIM_ESTIMATE bjt( SIM_ESTIMATE est, const SIM_ESTIMATE_PART& part, const std::map<char, std::string>& aPins )
{
    static const std::vector<TRANSISTOR_FIGURE> T = {
        { "2N3904|MMBT3904|PMBT3904", false, 150 },
        { "2N3906|MMBT3906|PMBT3906", true, 150 },
        { "BC54[6-9]|BC84[6-9]|BC23[7-9]", false, 300 },
        { "BC55[6-9]|BC85[6-9]|BC30[7-9]", true, 300 },
        { "2N2222|MMBT2222|PN2222", false, 150 },
        { "2N2907|MMBT2907", true, 150 },
        { "S8050|SS8050", false, 200 },
        { "S8550|SS8550", true, 200 },
        { "S9013", false, 150 },
        { "S9012", true, 150 },
        { "BC33[78]|BC81[78]", false, 250 },
        { "BC32[78]|BC80[78]", true, 250 },
        { "TIP12[0-2]|BCX56|TIP3[15]", false, 100 },
        { "TIP12[5-7]|TIP3[26]", true, 100 },
    };

    std::string text = textOf( part );
    bool        pnp = rx( text, R"(PNP|Q_PNP)" );
    double      hfe = 100;
    std::string from = "typical";

    for( const TRANSISTOR_FIGURE& f : T )
    {
        if( rx( text, f.re ) )
        {
            pnp = f.p;
            hfe = f.a;
            from = "part family";
            break;
        }
    }

    BUILDER b( est, part );
    b.ports( { aPins.at( 'C' ), aPins.at( 'B' ), aPins.at( 'E' ) } );
    hfe = b.param( "hfe", hfe, "", from );
    b.param( "is", 1e-14, "A", "typical" );
    b.param( "vaf", 100, "V", "typical" );
    b.line( fmt::format( ".model QEST {}(BF={} IS=1e-14 VAF=100 BR=4 CJE=20p CJC=8p TF=0.4n)", pnp ? "PNP" : "NPN",
                         num( hfe ) ) );
    b.line( fmt::format( "Q1 {} {} {} QEST", b.n( aPins.at( 'C' ) ), b.n( aPins.at( 'B' ) ), b.n( aPins.at( 'E' ) ) ) );
    b.finish( pnp ? "a PNP transistor" : "an NPN transistor" );
    return est;
}


SIM_ESTIMATE mosfet( SIM_ESTIMATE est, const SIM_ESTIMATE_PART& part, const std::map<char, std::string>& aPins,
                     const std::vector<const SIM_ESTIMATE_PIN*>& aAll )
{
    static const std::vector<TRANSISTOR_FIGURE> T = {
        { "2N7002", false, 2.1, 2.0 },
        { "BSS138", false, 1.3, 3.5 },
        { "BSS84", true, 1.7, 6.0 },
        { "AO3400", false, 1.05, 0.03 },
        { "AO3401", true, 0.9, 0.05 },
        { "AO3402", false, 1.0, 0.055 },
        { "SI2302|DMG2302|CJ2302", false, 0.8, 0.07 },
        { "SI2301|CJ2301|DMG2301", true, 0.8, 0.12 },
        { "IRLML6344|IRLML2502|IRLML0030", false, 0.8, 0.03 },
        { "IRLML6402|IRLML2244", true, 0.8, 0.065 },
        { "IRF540|IRFZ44", false, 3.0, 0.044 },
        { "IRLZ44|IRL540|IRLB8721", false, 1.5, 0.028 },
        { "IRF9540|IRF9Z34", true, 3.0, 0.2 },
        { "IRF3205", false, 3.0, 0.008 },
        { "IRF520|IRF530", false, 3.0, 0.2 },
    };

    std::string text = textOf( part );
    bool        pch = rx( text, R"(PMOS|P-CH|PCH|P.CHANNEL|Q_PMOS)" );
    double      vth = 1.5, rds = 0.05;
    std::string from = "typical";

    for( const TRANSISTOR_FIGURE& f : T )
    {
        if( rx( text, f.re ) )
        {
            pch = f.p;
            vth = f.a;
            rds = f.b;
            from = "part family";
            break;
        }
    }

    BUILDER                  b( est, part );
    std::vector<std::string> ports = { aPins.at( 'D' ), aPins.at( 'G' ), aPins.at( 'S' ) };

    // SO-8 and the like: several drain and source pins, each tied to the first of its name
    for( const SIM_ESTIMATE_PIN* p : aAll )
    {
        if( std::find( ports.begin(), ports.end(), p->number ) == ports.end() )
            ports.push_back( p->number );
    }

    b.ports( ports );
    vth = b.param( "vth", pch ? -vth : vth, "V", from );
    rds = b.param( "rds_on", rds, "Ohm", from );
    double drive = std::fabs( vth ) >= 2.5 ? 10.0 : 4.5;
    double kp = b.param( "kp", 1.0 / ( rds * ( drive - std::fabs( vth ) ) ), "A/V^2", "fit" );
    b.param( "ciss", 200e-12, "F", "typical" );

    std::string d = b.n( aPins.at( 'D' ) ), g = b.n( aPins.at( 'G' ) ), s = b.n( aPins.at( 'S' ) );
    b.line( fmt::format( ".model MEST {}(LEVEL=1 VTO={} KP={} LAMBDA=0.01)", pch ? "PMOS" : "NMOS", num( vth ),
                         num( kp ) ) );
    b.line( ".model DBODY D(IS=1e-12 RS=0.01 CJO=100p)" );
    b.line( fmt::format( "M1 {} {} {} {} MEST", d, g, s, s ) );
    b.line( pch ? fmt::format( "D1 {} {} DBODY", d, s ) : fmt::format( "D1 {} {} DBODY", s, d ) );
    b.line( fmt::format( "C1 {} {} 200p", g, s ) );
    b.line( fmt::format( "RGL {} {} 1G", g, s ) );

    int k = 0;

    for( const SIM_ESTIMATE_PIN* p : aAll )
    {
        if( p->number == aPins.at( 'D' ) || p->number == aPins.at( 'G' ) || p->number == aPins.at( 'S' ) )
            continue;

        char        role = pinKey( p->name ).empty() ? 0 : pinKey( p->name )[0];
        std::string to = role == 'D' ? d : role == 'S' ? s : role == 'G' ? g : std::string();

        if( to.empty() )
            b.line( fmt::format( "RLK{} {} {} 1G", ++k, b.n( p->number ), s ) );
        else
            b.line( fmt::format( "RT{} {} {} 1m", ++k, b.n( p->number ), to ) );
    }

    b.finish( pch ? "a P channel MOSFET (level 1) with its body diode"
                  : "an N channel MOSFET (level 1) with its body diode" );
    return est;
}


SIM_ESTIMATE transistor( SIM_ESTIMATE est, const SIM_ESTIMATE_PART& part )
{
    auto                        pins = livePins( part );
    std::map<char, std::string> role;

    auto byName = [&]( char aRole, const char* aPattern )
    {
        if( const SIM_ESTIMATE_PIN* p = pinNamed( pins, aPattern ) )
            role[aRole] = p->number;
    };

    byName( 'B', R"(B|BASE)" );
    byName( 'C', R"(C|COLLECTOR)" );
    byName( 'E', R"(E|EMITTER)" );
    byName( 'G', R"(G|GATE)" );
    byName( 'D', R"(D|DRAIN|D\d)" );
    byName( 'S', R"(S|SOURCE|S\d)" );

    // KiCad's Q_NPN_BCE, Q_NMOS_GDS ...: the letters after the last underscore name pins 1, 2, 3
    std::smatch m;
    std::string lib = up( part.libId );

    if( ( role.size() < 3 ) && std::regex_search( lib, m, std::regex( R"(_([BCEGDS]{3,4})(?:_|$))" ) ) )
    {
        std::string order = m[1].str();
        role.clear();

        for( size_t i = 0; i < order.size(); ++i )
            role[order[i]] = std::to_string( i + 1 );
    }

    std::string text = textOf( part );
    bool        isMos = role.count( 'G' ) && role.count( 'D' ) && role.count( 'S' );
    bool        isBjt = role.count( 'B' ) && role.count( 'C' ) && role.count( 'E' );

    if( isMos && ( !isBjt || rx( text, R"(MOS|FET)" ) ) )
    {
        est.kind = "mosfet";
        return mosfet( est, part, role, pins );
    }

    if( isBjt )
    {
        est.kind = "bjt";
        return bjt( est, part, role );
    }

    return skipped( est, "the transistor's pins (B/C/E or G/D/S) could not be told apart" );
}


SIM_ESTIMATE crystal( SIM_ESTIMATE est, const SIM_ESTIMATE_PART& part )
{
    double f = SIM_MODEL_ESTIMATE::FrequencyIn( up( part.value ) );

    if( !finite( f ) )
        f = SIM_MODEL_ESTIMATE::FrequencyIn( up( part.mpn + " " + part.description ) );

    if( !finite( f ) || f <= 0 )
        return skipped( est, "the crystal's frequency is not in its value" );

    auto                                 pins = livePins( part );
    std::vector<const SIM_ESTIMATE_PIN*> ends, gnds;

    // Crystal_GND24 and the like: the digits name the ground pins
    std::smatch           m;
    std::string           lib = up( part.libId );
    std::set<std::string> gndNums;

    if( std::regex_search( lib, m, std::regex( R"(CRYSTAL_GND(\d)(\d)?)" ) ) )
    {
        gndNums.insert( m[1].str() );

        if( m[2].matched )
            gndNums.insert( m[2].str() );
    }

    std::regex gre( GND_RE, std::regex::icase );

    for( const SIM_ESTIMATE_PIN* p : pins )
    {
        if( gndNums.count( p->number ) || std::regex_match( pinKey( p->name ), gre ) )
            gnds.push_back( p );
        else
            ends.push_back( p );
    }

    if( ends.size() != 2 )
        return skipped( est, "the crystal's two terminals could not be told apart" );

    BUILDER b( est, part );
    b.ports( numbers( pins ) );
    bool watch = f < 1e6;
    f = b.param( "f", f, "Hz", "value" );
    double      cm = b.param( "cm", watch ? 2e-15 : 10e-15, "F", "typical" );
    double      rm = b.param( "rm", watch ? 50e3 : 50, "Ohm", "typical" );
    double      c0 = b.param( "c0", watch ? 1.2e-12 : 3e-12, "F", "typical" );
    double      lm = b.param( "lm", 1.0 / ( std::pow( 2 * M_PI * f, 2 ) * cm ), "H", "fit" );
    std::string x1 = b.n( ends[0]->number ), x2 = b.n( ends[1]->number );
    b.line( fmt::format( "R1 {} m1 {}", x1, num( rm ) ) );
    b.line( fmt::format( "L1 m1 m2 {}", num( lm ) ) );
    b.line( fmt::format( "C1 m2 {} {}", x2, num( cm ) ) );
    b.line( fmt::format( "C0 {} {} {}", x1, x2, num( c0 ) ) );
    b.line( fmt::format( "RLA {} 0 1G", x1 ) );
    b.line( fmt::format( "RLB {} 0 1G", x2 ) );

    int k = 0;

    for( const SIM_ESTIMATE_PIN* g : gnds )
        b.line( fmt::format( "RLG{} {} 0 1G", ++k, b.n( g->number ) ) );

    b.finish( "the crystal's motional branch and its shunt capacitance" );
    return est;
}


/// The supply current an IC draws, from its datasheet else its class.
double icCurrent( BUILDER& b, const json* facts, const std::string& kind, const std::string& text )
{
    struct FIG
    {
        const char* re;
        double      amps;
    };

    static const std::vector<FIG> MCU = {
        { "ESP32-S3|ESP32S3", 0.12 },
        { "ESP32-C3|ESP32C3|ESP32-C6|ESP32C6", 0.08 },
        { "ESP32", 0.12 },
        { "ESP8266", 0.08 },
        { "RP2350", 0.03 },
        { "RP2040", 0.025 },
        { "STM32H7", 0.2 },
        { "STM32[FGL]4|STM32F7|STM32G4", 0.04 },
        { "STM32", 0.012 },
        { "NRF5", 0.008 },
        { "ATMEGA|ATTINY", 0.01 },
        { ".", 0.02 },
    };

    static const std::vector<FIG> IC = {
        { "LAN87|KSZ80|DP838|RTL8201|LAN8742|KSZ9031|RTL8211|88E1", 0.12 },
        { "USB2514|USB2517|FE1\\.1|GL850|TUSB", 0.08 },
        { "CODEC|WM8|SGTL|TLV320|PCM5|PCM18", 0.02 },
        { "CP210|CH340|CH343|CH9102|FT232|FT2232|FT230|FT231|PL2303", 0.015 },
        { "FLASH|W25|IS25|MX25|GD25|AT25|SST26|S25FL|N25Q", 0.01 },
        { "EEPROM|24LC|\\b24C\\d|AT24", 0.001 },
        { "WS2812|SK6812|APA102", 0.001 },
        { "74|SN74|TXS|TXB|NC7", 0.001 },
        { "BME|BMP|BMI|LSM|LIS|MPU|ICM|SHT|HDC|TMP|MAX3", 0.001 },
        { "CAN|TCAN|MCP25|SN65HVD|MAX485|THVD|ADM", 0.01 },
        { ".", 0.005 },
    };

    double      typ = 0.005;
    const auto& table = kind == "mcu" ? MCU : IC;

    for( const FIG& f : table )
    {
        if( rx( text, f.re ) )
        {
            typ = f.amps;
            break;
        }
    }

    return b.fact( "idd", activeCurrent( facts ), typ, "A",
                   std::string( typ == table.back().amps ? "typical" : "part family" ) );
}


SIM_ESTIMATE ic( SIM_ESTIMATE est, const SIM_ESTIMATE_PART& part, const json* facts )
{
    auto        pins = livePins( part );
    std::regex  gre( GND_RE, std::regex::icase );
    std::string text = textOf( part );

    std::vector<const SIM_ESTIMATE_PIN*> gnds, supplies;

    for( const SIM_ESTIMATE_PIN* p : pins )
    {
        std::string key = pinKey( p->name );

        if( std::regex_match( key, gre ) )
            gnds.push_back( p );
        else if(
                p->type == ELECTRICAL_PINTYPE::PT_POWER_IN
                || std::regex_match(
                        key,
                        std::regex(
                                R"((VDD|VCC|VBAT|VIO|VDDIO|AVDD|DVDD|VDDA|VDDD|VCCIO|VDDQ|IOVDD|V3P3|3V3|5V|VS|VIN|VBUS|VCCA|VCCB|VDDCORE)\w*)" ) ) )
            supplies.push_back( p );
    }

    if( supplies.empty() )
        return skipped( est, "no supply pin was found (pins of type power input, or named VDD/VCC)" );

    BUILDER b( est, part );
    b.ports( numbers( pins ) );

    std::string           ref = gnds.empty() ? std::string( "0" ) : b.n( gnds[0]->number );
    std::set<std::string> used;

    for( size_t i = 1; i < gnds.size(); ++i )
    {
        b.line( fmt::format( "RG{} {} {} 1m", i, b.n( gnds[i]->number ), ref ) );
        used.insert( gnds[i]->number );
    }

    if( !gnds.empty() )
        used.insert( gnds[0]->number );

    double idd = icCurrent( b, facts, est.kind, text );
    double per = b.param( "idd_per_pin", idd / supplies.size(), "A", "split" );

    // the current rises with the supply up to ~1 V and is flat above it: no current at 0 V for the operating point
    int k = 0;

    for( const SIM_ESTIMATE_PIN* s : supplies )
    {
        b.line( fmt::format( "BS{} {} {} I={}*tanh(V({},{})/0.3)", ++k, b.n( s->number ), ref, num( per ),
                             b.n( s->number ), ref ) );
        used.insert( s->number );
    }

    // an MCU pin the schematic uses as an output (it drives an LED through a resistor) is driven high: a
    // resistance from the supply giving VOH = VDD - 0.4 V at the typical 8 mA (STM32, RP2040, ATmega, nRF all
    // specify about that); every other I/O stays high impedance
    std::vector<std::string> driven;

    if( est.kind == "mcu" )
    {
        double rout = 0;

        for( const SIM_ESTIMATE_PIN* p : pins )
        {
            if( !p->drivesLoad || used.count( p->number ) )
                continue;

            if( driven.empty() )
            {
                double ioh = b.fact( "ioh", factOf( facts, "ioh" ), 8e-3, "A" );
                double drop = b.param( "vdd_minus_voh", 0.4, "V", "typical" );
                rout = b.param( "rout_high", drop / ioh, "Ohm", "fit" );
            }

            b.line( fmt::format( "RO{} {} {} {}", driven.size() + 1, b.n( supplies[0]->number ), b.n( p->number ),
                                 num( rout ) ) );
            used.insert( p->number );
            driven.push_back( p->name.empty() ? p->number : p->name );
        }
    }

    leakRest( b, used, ref );

    std::string outputs = "outputs are not driven";

    if( !driven.empty() )
    {
        std::string list;

        for( const std::string& d : driven )
            list += ( list.empty() ? "" : ", " ) + d;

        outputs = fmt::format( "{} driven high (it drives an LED), other outputs are not driven", list );
    }

    b.finish( fmt::format( "a supply current sink on {} power pin{}, I/O pins high impedance (1 GOhm); {}",
                           supplies.size(), supplies.size() == 1 ? "" : "s", outputs ) );

    if( gnds.empty() )
        b.est.note += "; no ground pin: the current returns to node 0";

    return est;
}


SIM_ESTIMATE regulator( SIM_ESTIMATE est, const SIM_ESTIMATE_PART& part, const json* facts )
{
    auto        pins = livePins( part );
    std::string text = textOf( part );
    std::regex  gre( GND_RE, std::regex::icase );

    const SIM_ESTIMATE_PIN* vin = pinNamed( pins, R"((VIN|IN|VI|INPUT|PVIN|AVIN|VIN\d|VBUS|VBAT)\d*)" );
    const SIM_ESTIMATE_PIN* vout = pinNamed( pins, R"((VOUT|OUT|VO|OUTPUT|VOUT\d|OUT\d))" );
    const SIM_ESTIMATE_PIN* gnd = nullptr;
    const SIM_ESTIMATE_PIN* adj = pinNamed( pins, R"((ADJ|ADJ/GND|GND/ADJ|ADJUST))" );
    const SIM_ESTIMATE_PIN* fb = pinNamed( pins, R"((FB|VFB|FEEDBACK|VSENSE|SENSE))" );
    const SIM_ESTIMATE_PIN* en = pinNamed( pins, R"((EN|ENABLE|SHDN|SHUTDOWN|CE|ON/OFF|ON/OFF|EN/UVLO|INH|RUN|ON))" );
    const SIM_ESTIMATE_PIN* sw = pinNamed( pins, R"((SW|LX|PH|SW\d|LX\d))" );

    for( const SIM_ESTIMATE_PIN* p : pins )
    {
        if( p != adj && std::regex_match( pinKey( p->name ), gre ) )
        {
            gnd = p;
            break;
        }
    }

    // a fixed LDO's output voltage: the datasheet, else the value or part number
    double      vset = NAN;
    std::string vfrom;
    FACT        fvout = factOf( facts, "vout" );
    double      inText = SIM_MODEL_ESTIMATE::VoltageIn( up( part.value ) );

    if( !finite( inText ) )
        inText = SIM_MODEL_ESTIMATE::VoltageIn( up( part.mpn ) );

    bool switching = est.kind == "buck" || est.kind == "boost";

    // a fixed part's "ADJ/GND" pin is its ground
    if( adj && !gnd && rx( pinKey( adj->name ), "GND" ) && ( fvout.ok() || finite( inText ) ) )
    {
        gnd = adj;
        adj = nullptr;
    }

    if( !vin )
        return skipped( est, "the regulator's input pin (VIN/IN) was not found" );

    BUILDER b( est, part );
    b.ports( numbers( pins ) );

    std::string           g = gnd ? b.n( gnd->number ) : adj && !fb ? b.n( adj->number ) : std::string( "0" );
    std::string           ni = b.n( vin->number );
    std::set<std::string> used = { vin->number };

    if( gnd )
        used.insert( gnd->number );

    double      iq = b.fact( "iq", factOf( facts, "iq" ),
                        switching                            ? 2e-3
                             : rx( text, R"(1117|78\d\d|LM317)" ) ? 5e-3
                                                                  : 50e-6,
                             "A", rx( text, R"(1117|78\d\d|LM317)" ) ? "part family" : "typical" );
    FACT        fiout = factOf( facts, "iout", true );
    double      iout = b.fact( "iout_rated", fiout,
                          switching               ? 2.0
                               : rx( text, R"(1117)" ) ? 0.8
                                                       : 0.3,
                               "A", rx( text, R"(1117)" ) ? "part family" : "typical" );
    double      ilim = b.param( "i_limit", 1.5 * iout, "A", "1.5 x rated" );
    std::string enOn = "1";

    if( en )
    {
        // an unconnected enable pulls up to the input, so the part runs as most do when EN is tied high
        b.line( fmt::format( "REN {} {} 10Meg", b.n( en->number ), ni ) );
        enOn = fmt::format( "(0.5+0.5*tanh(20*(V({},{})-0.9)))", b.n( en->number ), g );
        used.insert( en->number );
    }

    const double gm = 100;

    if( !switching )
    {
        if( !vout )
            return skipped( est, "the regulator's output pin (VOUT/OUT) was not found" );

        std::string no = b.n( vout->number );
        used.insert( vout->number );
        double      vdo = b.param( "v_dropout",
                              rx( text, R"(78\d\d)" )              ? 2.0
                                   : rx( text, R"(1117|LM317|LD1117)" ) ? 1.1
                                                                        : 0.3,
                                   "V", rx( text, R"(78\d\d|1117|LM317)" ) ? "part family" : "typical" );
        std::string err;

        if( fvout.ok() || ( finite( inText ) && !fb && !( adj && !gnd ) ) )
        {
            vset = b.fact( "vout", fvout, inText, "V", "value" );
            err = fmt::format( "{}-V({},{})", num( vset ), no, g );
        }
        else if( fb )
        {
            double vfb = b.fact( "vfb", factOf( facts, "vfb" ), 0.8, "V" );
            err = fmt::format( "{}*({}-V({},{}))", num( 10 ), num( vfb ), b.n( fb->number ), g );
            used.insert( fb->number );
        }
        else if( adj )
        {
            // LM317 / 1117-ADJ: the output sits its reference above the ADJ pin, and the ground current leaves there
            double vref = b.fact( "vref", factOf( facts, "vfb" ), 1.25, "V", "part family" );
            err = fmt::format( "{}-V({},{})", num( vref ), no, b.n( adj->number ) );
            used.insert( adj->number );
        }
        else
        {
            return skipped(
                    est, "the regulator's output voltage is not known: add its datasheet, or write it in the value" );
        }

        b.line( fmt::format( "BG {} {} I=max(min(min({}*({}), {}*(V({},{})-{}-V({},{}))), {}), 0)*{}", ni, no,
                             num( gm ), err, num( gm ), ni, g, num( vdo ), no, g, num( ilim ), enOn ) );
        b.line( fmt::format( "BQ {0} {1} I={2}*tanh(V({0},{1})/0.3)", ni, adj && !gnd ? no : g, num( iq ) ) );
        b.line( fmt::format( "RO {} {} 1Meg", no, g ) );
        leakRest( b, used, g );
        b.finish( "a linear regulator: a transconductance stage from input to output with dropout, current limit "
                  "and quiescent current" );
        return est;
    }

    // switchers: an averaged, current mode model
    double eff = b.fact(
            "efficiency",
            FACT{ facts && facts->contains( "efficiency" ) ? ( *facts )["efficiency"].value( "value", NAN ) : NAN,
                  facts && facts->contains( "efficiency" ) ? ( *facts )["efficiency"].value( "page", 0 ) : 0 },
            0.85, "", "typical" );
    eff = std::clamp( eff, 0.3, 0.99 );
    std::string err;

    if( fb )
    {
        double vfb = b.fact( "vfb", factOf( facts, "vfb" ), 0.8, "V" );
        err = fmt::format( "{}*({}-V({},{}))", num( 10 ), num( vfb ), b.n( fb->number ), g );
        used.insert( fb->number );
    }
    else if( vout && ( fvout.ok() || finite( inText ) ) )
    {
        vset = b.fact( "vout", fvout, inText, "V", "value" );
        err = fmt::format( "{}-V({},{})", num( vset ), b.n( vout->number ), g );
    }

    // the node the regulated current is delivered to: a buck's switch node (through its inductor), a boost's output
    const SIM_ESTIMATE_PIN* out = est.kind == "buck" ? ( sw ? sw : vout ) : vout;

    if( err.empty() || !out )
    {
        b.line( fmt::format( "BQ {0} {1} I={2}*tanh(V({0},{1})/0.3)", ni, g, num( iq ) ) );
        leakRest( b, used, g );
        b.finish( est.kind == "boost" && !vout
                          ? "quiescent current only: the switching stage of a boost with no VOUT pin is not modelled, "
                            "so its output is not regulated in this estimate"
                          : "quiescent current only: the feedback pin or output voltage is not known" );
        return est;
    }

    std::string no = b.n( out->number );
    used.insert( out->number );

    // the source cannot raise a buck's switch node above its input
    // (on the switch node through a filter: the node itself jumps with the inductor's L di/dt)
    std::string headroom =
            est.kind == "buck" ? fmt::format( "*min(1,max(0,(V({},{})-V(nf,{}))/0.2))", ni, g, g ) : std::string();

    if( est.kind == "buck" )
    {
        b.line( fmt::format( "RF {} nf 1k", no ) );
        b.line( fmt::format( "CF nf {} 10n", g ) );
    }

    b.line( fmt::format( "CSW {} {} 1n", no, g ) );

    b.line( fmt::format( "BG {} {} I=max(min({}*({}), {}), 0)*{}{}", g, no, num( gm ), err, num( ilim ), enOn,
                         headroom ) );

    // the input pays the power out over the efficiency; a boost's input current flows into its switch pin
    std::string from = est.kind == "boost" && sw ? b.n( sw->number ) : ni;

    if( est.kind == "boost" && sw )
        used.insert( sw->number );

    b.line( fmt::format( "BIN {} {} I=max(V({},{})*(-i({})),0)/({}*max(V({},{}),0.5))", from, g, no, g,
                         b.est.senses.at( out->number ), num( eff ), from, g ) );
    b.line( fmt::format( "BQ {0} {1} I={2}*tanh(V({0},{1})/0.3)", ni, g, num( iq ) ) );
    b.line( fmt::format( "RO {} {} 1Meg", no, g ) );
    leakRest( b, used, g );
    b.finish( est.kind == "buck"
                      ? "an averaged buck: a current-mode source into the switch node regulating the feedback "
                        "pin, the input drawing the output power over the efficiency (no switching ripple)"
                      : "an averaged boost: a current-mode source into VOUT regulating the feedback pin, the "
                        "input drawing the output power over the efficiency (no switching ripple)" );
    return est;
}


struct OPAMP_FIGURE
{
    const char* re;
    double      gbw, slew, headroom, headroomLow;
};


SIM_ESTIMATE opamp( SIM_ESTIMATE est, const SIM_ESTIMATE_PART& part, const json* facts )
{
    static const std::vector<OPAMP_FIGURE> T = {
        { "LM358|LM324|LM2904|LM2902", 1e6, 0.3e6, 1.5, 0.02 },
        { "TL07|TL08|TL06", 3e6, 13e6, 1.5, 1.5 },
        { "NE5532|NE5534", 10e6, 9e6, 1.0, 1.0 },
        { "OP07", 0.6e6, 0.3e6, 1.0, 1.0 },
        { "OPA2?333|OPA2?330", 0.35e6, 0.16e6, 0.05, 0.05 },
        { "MCP600[1-4]|MCP6L", 1e6, 0.6e6, 0.05, 0.05 },
        { "MCP601|MCP602", 2.8e6, 2.3e6, 0.05, 0.05 },
        { "LMV3[2-5]|LMV9", 1e6, 1e6, 0.05, 0.05 },
        { "TLV9[0-9]|TLV27|TLV60", 1e6, 1e6, 0.05, 0.05 },
        { "OPA2?344|OPA2?350", 10e6, 10e6, 0.05, 0.05 },
        { "AD862|AD860|AD8601", 8e6, 5e6, 0.05, 0.05 },
        { "LM741|UA741|\\b741\\b", 1e6, 0.5e6, 2.0, 2.0 },
        { "OPA2?1[3-6]|OPA2?604", 8e6, 20e6, 1.0, 1.0 },
    };

    std::string text = textOf( part );
    auto        pins = livePins( part );

    double      gbw = 1e6, slew = 0.5e6, hr = 1.0, hrLow = 1.0;
    std::string from = "typical";

    for( const OPAMP_FIGURE& f : T )
    {
        if( rx( text, f.re ) )
        {
            gbw = f.gbw;
            slew = f.slew;
            hr = f.headroom;
            hrLow = f.headroomLow;
            from = "part family";
            break;
        }
    }

    if( from == "typical" && rx( text, R"(RAIL.?TO.?RAIL|RRIO|RRO)" ) )
        hr = hrLow = 0.05;

    const SIM_ESTIMATE_PIN* vp = pinNamed( pins, R"((V\+|VCC|VDD|VS\+|\+VS|VCC\+|V\+A|\+V))" );
    const SIM_ESTIMATE_PIN* vn = pinNamed( pins, R"((V-|VEE|VSS|GND|VS-|-VS|VCC-|-V))" );

    // the amplifiers: by unit when the symbol has units, else by the letter after the pin's name (INA+, OUTB ...)
    struct AMP
    {
        const SIM_ESTIMATE_PIN *p = nullptr, *m = nullptr, *o = nullptr;
    };

    std::map<std::string, AMP> amps;
    std::regex                 reP( R"(\+|\+IN([A-D])?|IN([A-D])?\+|IN\+([A-D])?|NONINV\w*|\+IN\d)" );
    std::regex                 reM( R"(-|−|-IN([A-D])?|IN([A-D])?-|IN-([A-D])?|INV\w*|-IN\d)" );
    std::regex                 reO( R"(OUT([A-D])?|VOUT([A-D])?|([A-D])OUT|OUT\d|VO|O)" );
    std::set<int>              units;

    for( const SIM_ESTIMATE_PIN* p : pins )
        units.insert( p->unit );

    for( const SIM_ESTIMATE_PIN* p : pins )
    {
        if( p == vp || p == vn )
            continue;

        std::string key = pinKey( p->name );
        std::smatch m;
        std::string letter;
        int         which = 0;

        if( std::regex_match( key, m, reP ) )
            which = 1;
        else if( std::regex_match( key, m, reM ) )
            which = 2;
        else if( std::regex_match( key, m, reO ) || ( key.empty() && p->type == ELECTRICAL_PINTYPE::PT_OUTPUT ) )
            which = 3;
        else
            continue;

        for( size_t i = 1; i < m.size(); ++i )
        {
            if( m[i].matched )
                letter = m[i].str();
        }

        std::string group = units.size() > 1 ? std::to_string( p->unit ) : letter;
        AMP&        a = amps[group];

        if( which == 1 && !a.p )
            a.p = p;
        else if( which == 2 && !a.m )
            a.m = p;
        else if( which == 3 && !a.o )
            a.o = p;
    }

    std::erase_if( amps,
                   []( const auto& kv )
                   {
                       return !kv.second.p || !kv.second.m || !kv.second.o;
                   } );

    if( amps.empty() )
        return skipped( est, "the op-amp's inputs and output (+, -, OUT) were not found" );

    BUILDER b( est, part );
    b.ports( numbers( pins ) );

    std::string rp = vp ? b.n( vp->number ) : std::string( "rp" );
    std::string rn = vn ? b.n( vn->number ) : std::string( "rn" );

    if( !vp || !vn )
    {
        // no supply pins on the symbol: ideal +-15 V rails, said so
        b.param( "rails", 15, "V", "typical" );

        if( !vp )
            b.line( "VRP rp 0 15" );

        if( !vn )
            b.line( "VRN rn 0 -15" );
    }

    gbw = b.param( "gbw", gbw, "Hz", from );
    slew = b.param( "slew", slew, "V/s", from );
    hr = b.param( "headroom_high", hr, "V", from );
    hrLow = b.param( "headroom_low", hrLow, "V", from );
    double a0 = b.param( "a0", 1e5, "", "typical" );
    double iq = b.fact( "iq_per_amp", factOf( facts, "iq" ).ok() ? factOf( facts, "iq" ) : activeCurrent( facts ),
                        rx( text, R"(OPA2?33|MCP6|TLV9|LMV)" ) ? 100e-6 : 1e-3, "A" );

    if( activeCurrent( facts ).ok() && !factOf( facts, "iq" ).ok() )
        iq /= amps.size();

    const double r1 = 1e6;
    double       gm = a0 / r1, fp = gbw / a0, c1 = 1 / ( 2 * M_PI * r1 * fp ), imax = slew * c1;

    b.line( ".model DCLAMP D(IS=1e-15)" );
    std::set<std::string> used;

    if( vp )
        used.insert( vp->number );

    if( vn )
        used.insert( vn->number );

    int k = 0;

    for( const auto& [group, a] : amps )
    {
        ++k;
        std::string ip = b.n( a.p->number ), im = b.n( a.m->number ), o = b.n( a.o->number );
        used.insert( a.p->number );
        used.insert( a.m->number );
        used.insert( a.o->number );
        b.line( fmt::format( "RIN{0} {1} {2} 10Meg", k, ip, im ) );
        b.line( fmt::format( "RCM{0}A {1} 0 1G", k, ip ) );
        b.line( fmt::format( "RCM{0}B {1} 0 1G", k, im ) );
        b.line( fmt::format( "BM{0} mid{0} 0 V=(V({1})+V({2}))/2", k, rp, rn ) );
        b.line( fmt::format( "BI{0} mid{0} x{0} I=max(min({1}*V({2},{3}),{4}),-{4})", k, num( gm ), ip, im,
                             num( imax ) ) );
        b.line( fmt::format( "R1{0} x{0} mid{0} {1}", k, num( r1 ) ) );
        b.line( fmt::format( "C1{0} x{0} mid{0} {1}", k, num( c1 ) ) );
        b.line( fmt::format( "DP{0} x{0} {1} DCLAMP", k, rp ) );
        b.line( fmt::format( "DN{0} {1} x{0} DCLAMP", k, rn ) );
        b.line( fmt::format( "BO{0} o{0} 0 V=max(min(V(x{0}),V({1})-{2}),V({3})+{4})", k, rp, num( hr ), rn,
                             num( hrLow ) ) );
        b.line( fmt::format( "RO{0} o{0} {1} 50", k, o ) );

        if( vp && vn )
            b.line( fmt::format( "BS{0} {1} {2} I={3}*tanh(V({1},{2})/0.3)", k, rp, rn, num( iq ) ) );
    }

    leakRest( b, used, vn ? rn : std::string( "0" ) );
    b.finish( fmt::format( "{} single pole op-amp{} with slew rate and output limits", amps.size(),
                           amps.size() == 1 ? "" : "s" ) );
    return est;
}


SIM_ESTIMATE oscillator( SIM_ESTIMATE est, const SIM_ESTIMATE_PART& part, const json* facts )
{
    double f = SIM_MODEL_ESTIMATE::FrequencyIn( up( part.value ) );

    if( !finite( f ) )
        f = SIM_MODEL_ESTIMATE::FrequencyIn( up( part.mpn + " " + part.description ) );

    auto                    pins = livePins( part );
    const SIM_ESTIMATE_PIN* out = pinNamed( pins, R"((OUT|OUTPUT|CLK|CLKOUT|FOUT|OUT\d))" );
    const SIM_ESTIMATE_PIN* vdd = pinNamed( pins, R"((VDD|VCC|V\+|VS|VDD\d))" );
    std::regex              gre( GND_RE, std::regex::icase );
    const SIM_ESTIMATE_PIN* gnd = nullptr;

    for( const SIM_ESTIMATE_PIN* p : pins )
    {
        if( std::regex_match( pinKey( p->name ), gre ) )
        {
            gnd = p;
            break;
        }
    }

    if( !finite( f ) || f <= 0 )
        return skipped( est, "the oscillator's frequency is not in its value" );

    if( !out || !vdd )
        return skipped( est, "the oscillator's OUT and VDD pins were not found" );

    BUILDER b( est, part );
    b.ports( numbers( pins ) );
    std::string g = gnd ? b.n( gnd->number ) : std::string( "0" );
    f = b.param( "f", f, "Hz", "value" );
    double idd = b.fact( "idd", activeCurrent( facts ), 5e-3, "A" );
    b.line( fmt::format( "BO o1 {} V=V({},{})*(0.5+0.5*tanh(20*sin(6.283185307*{}*time)))", g, b.n( vdd->number ), g,
                         num( f ) ) );
    b.line( fmt::format( "RO o1 {} 50", b.n( out->number ) ) );
    b.line( fmt::format( "BS {} {} I={}*tanh(V({},{})/0.3)", b.n( vdd->number ), g, num( idd ), b.n( vdd->number ),
                         g ) );

    std::set<std::string> used = { out->number, vdd->number };

    if( gnd )
        used.insert( gnd->number );

    leakRest( b, used, g );
    b.finish( "a square wave at its frequency with the supply's amplitude, through 50 Ohm" );
    return est;
}

/// The nets that light an LED: an LED's anode net, and the far side of a resistor in series with it.  A
/// microcontroller pin on one of them is used as an output.
std::set<wxString> ledDriveNets( const SCHEMATIC& aSch )
{
    std::set<wxString>                            anodes, driven;
    std::vector<std::pair<wxString, wxString>>    resistors;

    for( const SCH_SHEET_PATH& sheet : aSch.Hierarchy() )
    {
        if( !sheet.LastScreen() )
            continue;

        for( SCH_ITEM* item : sheet.LastScreen()->Items().OfType( SCH_SYMBOL_T ) )
        {
            SCH_SYMBOL* sym = static_cast<SCH_SYMBOL*>( item );

            if( sym->IsPower() )
                continue;

            std::string           ref = up( std::string( sym->GetRef( &sheet ).ToUTF8() ) );
            std::vector<SCH_PIN*> pins = sym->GetPins( &sheet );

            // an LED as the estimator classifies it (PartOf only scans the schematic for an MCU: no recursion)
            if( rx( ref, R"(^(D|LED|DS)\d)" )
                && SIM_MODEL_ESTIMATE::Classify( SIM_MODEL_ESTIMATE::PartOf( *sym, &sheet, aSch.GetCurrentVariant() ) )
                           == "led" )
            {
                for( SCH_PIN* pin : pins )
                {
                    std::string name = up( std::string( pin->GetShownName().ToUTF8() ) );

                    if( name == "A" || name == "ANODE" || name == "+" )
                    {
                        if( std::optional<wxString> net = pin->GetConnectionName( &sheet ) )
                            anodes.insert( *net );
                    }
                }
            }
            else if( rx( ref, R"(^R\d)" ) && pins.size() == 2 )
            {
                std::optional<wxString> a = pins[0]->GetConnectionName( &sheet );
                std::optional<wxString> b = pins[1]->GetConnectionName( &sheet );

                if( a && b )
                    resistors.emplace_back( *a, *b );
            }
        }
    }

    driven = anodes;

    for( const auto& [a, b] : resistors )
    {
        if( anodes.count( b ) )
            driven.insert( a );

        if( anodes.count( a ) )
            driven.insert( b );
    }

    return driven;
}

} // namespace


// ---------------------------------------------------------------- public

std::string SIM_ESTIMATE::CurrentVector( const std::string& aItemName, const std::string& aPin ) const
{
    auto it = senses.find( aPin );

    if( it == senses.end() )
        return "";

    std::string item = aItemName;
    std::transform( item.begin(), item.end(), item.begin(),
                    []( unsigned char c )
                    {
                        return (char) std::tolower( c );
                    } );
    return fmt::format( "I(v.{}.{})", item, it->second );
}


double SIM_MODEL_ESTIMATE::VoltageIn( const std::string& aText )
{
    std::string t = up( aText );
    std::smatch m;

    // 3V3, 5V0, BZX84C5V1, 12V
    if( std::regex_search( t, m, std::regex( R"((?:^|[^0-9.])(\d{1,3})V(\d{1,2})(?:[^0-9]|$))" ) ) )
        return std::stod( m[1].str() + "." + m[2].str() );

    if( std::regex_search( t, m, std::regex( R"((?:^|[^0-9.])(\d{1,3}(?:\.\d+)?)\s*V(?:[^A-Z0-9]|$|DC|OLT))" ) ) )
        return std::stod( m[1].str() );

    // 78xx (positive regulators), HT73xx, XC6206P332, AMS1117-3.3, MCP1700-3302, AP2112K-3.3
    if( std::regex_search( t, m, std::regex( R"((?:^|[^0-9])78(?:M|L)?(\d{2})(?:[^0-9]|$))" ) ) )
        return std::stod( m[1].str() );

    if( std::regex_search( t, m, std::regex( R"(HT7[0-9](\d)(\d))" ) ) )
        return std::stod( m[1].str() + "." + m[2].str() );

    if( std::regex_search( t, m, std::regex( R"(XC62\d{2}[A-Z](\d)(\d)\d)" ) ) )
        return std::stod( m[1].str() + "." + m[2].str() );

    if( std::regex_search( t, m, std::regex( R"([-_](\d{1,2}\.\d{1,2})(?:[^0-9]|$))" ) ) )
        return std::stod( m[1].str() );

    if( std::regex_search( t, m, std::regex( R"(-(\d)(\d)0\d(?:[^0-9]|$))" ) ) )
        return std::stod( m[1].str() + "." + m[2].str() );

    // SMAJ5.0A, P6KE6.8A, SMBJ12CA: a TVS's stand-off voltage
    if( std::regex_search( t, m, std::regex( R"((?:SMAJ|SMBJ|SMCJ|P6KE|P4KE|1\.5KE|SMF|SM6T)(\d{1,3}(?:\.\d)?))" ) ) )
        return std::stod( m[1].str() );

    return NAN;
}


double SIM_MODEL_ESTIMATE::FrequencyIn( const std::string& aText )
{
    std::string t = up( aText );
    std::smatch m;

    if( std::regex_search( t, m, std::regex( R"((\d+(?:\.\d+)?)\s*(K|M|G)?\s*HZ)" ) ) )
    {
        double      v = std::stod( m[1].str() );
        std::string s = m[2].str();
        return v * ( s == "K" ? 1e3 : s == "M" ? 1e6 : s == "G" ? 1e9 : 1 );
    }

    if( std::regex_search( t, m, std::regex( R"((?:^|[^A-Z0-9.])(\d+(?:\.\d+)?)\s*(K|M)(?:[^A-Z0-9]|$))" ) ) )
    {
        double v = std::stod( m[1].str() );
        return v * ( m[2].str() == "K" ? 1e3 : 1e6 );
    }

    return NAN;
}


std::string SIM_MODEL_ESTIMATE::Classify( const SIM_ESTIMATE_PART& p )
{
    const std::string ref = up( p.ref );
    const std::string text = textOf( p );
    const auto        pins = livePins( p );

    if( rx( ref, R"(^(TP)\d)" ) || rx( text, R"(TESTPOINT|TEST_POINT|TEST POINT)" ) )
        return "test_point";

    if( rx( ref, R"(^(MH|H|FID|LOGO|G|MK|NT)\d)" )
        || rx( text, R"(MOUNTINGHOLE|MOUNTING_HOLE|FIDUCIAL|NETTIE|NET_TIE|LOGO)" ) )
        return "mounting_hole";

    if( rx( ref, R"(^JP\d)" ) || rx( text, R"(SOLDERJUMPER|SOLDER_JUMPER)" ) )
        return "jumper";

    if( rx( ref, R"(^(J|P|CN|CON|USB|X)\d)" ) && !rx( text, R"(OSC|CRYSTAL|XTAL|\bHZ\b|MHZ|KHZ)" ) )
        return "connector";

    if( rx( text, R"(^CONN|:CONN_|CONNECTOR)" ) )
        return "connector";

    if( rx( ref, R"(^FB\d)" ) || rx( text, R"(FERRITE)" ) )
        return "ferrite";

    if( rx( ref, R"(^(F|PTC)\d)" ) || rx( text, R"(\bFUSE\b|POLYFUSE|:FUSE|\bPTC\b)" ) )
        return "fuse";

    if( rx( ref, R"(^BT\d)" ) || rx( text, R"(:BATTERY|BATTERY_CELL|\bBATTERY\b)" ) )
        return "battery";

    if( rx( ref, R"(^(SW|S|BTN|BUTTON)\d)" ) )
        return "switch";

    if( rx( ref, R"(^(D|LED|CR|DS)\d)" ) )
    {
        // addressable LEDs (WS2812 and the like) are ICs with a reference D
        if( pins.size() > 2 && rx( text, R"(WS28|SK68|APA10|SK9822|NEOPIXEL)" ) )
            return "ic";

        if( rx( text, R"(LED|LIGHT.?EMITTING)" ) || rx( ref, R"(^(LED|DS)\d)" ) )
            return "led";

        if( rx( text, R"(TVS|SMAJ|SMBJ|SMCJ|P6KE|P4KE|1\.5KE|TRANSIL|SM6T)" ) )
            return "tvs";

        if( rx( text, R"(ESD|PESD|USBLC|TPD\d|RCLAMP|PRTR|SRV05)" ) )
            return "tvs";

        if( rx( text, R"(ZENER|BZX|BZT|MMSZ|1N47\d\d|1N52\d\d|1N53\d\d|\bDZ|PLVA|TZX)" ) )
            return "zener";

        return "diode";
    }

    if( rx( ref, R"(^Q\d)" ) )
        return "transistor";

    if( rx( ref, R"(^(Y|XTAL|XT|OSC)\d)" ) || rx( text, R"(CRYSTAL|XTAL|OSCILLATOR)" ) )
    {
        bool osc = pinNamed( pins, R"((OUT|OUTPUT|CLK|CLKOUT|FOUT))" ) && pinNamed( pins, R"((VDD|VCC|V\+|VS))" );
        return osc || rx( text, R"(OSCILLATOR|\bOSC\b|\bASE|\bASV|\bSIT\d|DSC\d)" ) ? ( osc ? "oscillator" : "crystal" )
                                                                                    : "crystal";
    }

    if( rx( text,
            R"(AMPLIFIER_OPERATIONAL|OPAMP|OP-AMP|OPERATIONAL AMPLIFIER|\bLM358|\bLM324|\bLM2904|\bTL07|\bTL08|\bNE553|\bOP07|\bOPA\d|\bMCP60\d|\bMCP6L|\bLMV3|\bTLV9\d|\bAD86\d|\bLM741|\bUA741)" ) )
        return "opamp";

    if( rx( text, R"(BOOST|STEP.?UP|TPS61\d|MT3608|SX1308|TLV61\d|XL6009)" ) )
        return "boost";

    if( rx( text,
            R"(\bLDO\b|LOW.?DROPOUT|LINEAR REG|REGULATOR_LINEAR|AMS1117|AP2112|AP7\d|TLV7\d|TLV1117|LM1117|LP2985|LP5907|LP38|XC62|ME62|HT7\d|RT9\d|MCP17|NCP1117|LD1117|LD39|SPX3819|MIC5\d|TPS7\d|TLV755|\b78\d\d|L78|LM317)" ) )
        return "ldo";

    if( rx( text,
            R"(BUCK|STEP.?DOWN|REGULATOR_SWITCHING|DC.?DC|SYNCHRONOUS.*CONVERTER|TPS6\d|TPS5[4-6]\d|TLV62|LMR\d|MP1[45]\d|MP2\d|SY8\d|AP63|RT8\d|LM267|LM2596|TPS54|TPS56)" ) )
        return "buck";

    if( rx( text,
            R"(STM32|ESP32|ESP8266|RP2040|RP2350|NRF5|ATMEGA|ATTINY|ATSAM|SAMD\d|PIC\d|MSP430|CH32|GD32|EFM32|EFR32|\bLPC\d|MIMXRT|CC26|CC13|MICROCONTROLLER|\bMCU\b|MCU_)" ) )
        return "mcu";

    if( rx( ref, R"(^(U|IC|M|MOD|A|PS|VR|REG)\d)" ) )
        return "ic";

    return "unknown";
}


bool SIM_MODEL_ESTIMATE::WantsDatasheet( const std::string& k )
{
    return k == "ldo" || k == "buck" || k == "boost" || k == "mcu" || k == "ic" || k == "opamp" || k == "led"
           || k == "diode" || k == "oscillator";
}


SIM_ESTIMATE SIM_MODEL_ESTIMATE::For( const SIM_ESTIMATE_PART& aPart, const json* aFacts )
{
    SIM_ESTIMATE est;
    est.ref = aPart.ref;
    est.kind = Classify( aPart );

    const json*        facts = usable( aFacts );
    const std::string& k = est.kind;

    try
    {
        if( k == "connector" || k == "test_point" || k == "mounting_hole" )
            return skipped( est, "not simulated: a " + std::regex_replace( k, std::regex( "_" ), " " ) );

        if( k == "jumper" )
        {
            bool closed = rx( textOf( aPart ), R"(BRIDGED|CLOSED|_CLOSED)" );
            return twoPinR( est, aPart, closed ? 1e-3 : 1e9, "symbol",
                            closed ? "a closed jumper (1 mOhm)" : "an open jumper (1 GOhm)" );
        }

        if( k == "fuse" )
        {
            bool ptc = rx( textOf( aPart ), R"(PTC|POLY|RESETTABLE)" );
            return twoPinR( est, aPart, ptc ? 0.2 : 0.02, "typical", "its cold resistance" );
        }

        if( k == "ferrite" )
            return ferrite( est, aPart );

        if( k == "switch" )
            return twoPinR( est, aPart, 1e9, "typical", "open (1 GOhm): write a Sim model to close it" );

        if( k == "battery" )
            return battery( est, aPart );

        if( k == "led" || k == "diode" || k == "zener" || k == "tvs" )
            return diodeLike( est, aPart, facts );

        if( k == "transistor" )
            return transistor( est, aPart );

        if( k == "crystal" )
            return crystal( est, aPart );

        if( k == "oscillator" )
            return oscillator( est, aPart, facts );

        if( k == "opamp" )
            return opamp( est, aPart, facts );

        if( k == "ldo" || k == "buck" || k == "boost" )
            return regulator( est, aPart, facts );

        if( k == "mcu" || k == "ic" )
            return ic( est, aPart, facts );
    }
    catch( const std::exception& e )
    {
        return skipped( est, std::string( "the estimate failed: " ) + e.what() );
    }

    return skipped( est, "no estimate for a part of this kind: give it a Sim model" );
}


SIM_ESTIMATE_PART SIM_MODEL_ESTIMATE::PartOf( const SCH_SYMBOL& aSymbol, const SCH_SHEET_PATH* aSheet,
                                              const wxString& aVariant )
{
    SIM_ESTIMATE_PART p;
    auto              utf8 = []( const wxString& s )
    {
        return std::string( s.ToUTF8() );
    };

    p.ref = utf8( aSymbol.GetRef( aSheet ) );
    p.value = utf8( aSymbol.GetValue( aSheet, FOR_NETNAME, aVariant ) );
    p.description = utf8( aSymbol.GetDescription() );
    p.keywords = utf8( aSymbol.GetKeyWords() );
    p.libId = utf8( aSymbol.GetLibId().Format() );
    p.footprint = utf8( aSymbol.GetFootprintFieldText( aSheet, FOR_NETNAME, aVariant ) );

    if( const SCH_FIELD* ds = aSymbol.GetField( FIELD_T::DATASHEET ) )
        p.datasheet = utf8( ds->GetShownText( aSheet, FOR_NETNAME, aVariant ) );

    std::regex mpnRe(
            R"(^(mpn|manufacturer[ _]?part[ _]?(number|no\.?)?|mfr[ _.]?part[ _]?(number|no\.?)?|part[ _]?number|mfn|pn)$)",
            std::regex::icase );

    for( const SCH_FIELD& f : aSymbol.GetFields() )
    {
        if( std::regex_match( utf8( f.GetName() ), mpnRe ) )
        {
            p.mpn = utf8( f.GetShownText( aSheet, FOR_NETNAME, aVariant ) );
            break;
        }
    }

    std::set<std::string> seen;

    for( const SCH_PIN* pin : aSymbol.GetAllLibPins() )
    {
        std::string number = utf8( pin->GetNumber() );

        if( !seen.insert( number ).second )
            continue;

        p.pins.push_back( { number, utf8( pin->GetName() ), pin->GetType(), pin->GetUnit() } );
    }

    // the pins the schematic uses as outputs (sim/sim_model_estimate.h SIM_ESTIMATE_PIN::drivesLoad)
    if( aSheet && aSymbol.Schematic() && Classify( p ) == "mcu" )
    {
        std::set<wxString> drives = ledDriveNets( *aSymbol.Schematic() );

        for( const SCH_PIN* pin : aSymbol.GetPins( aSheet ) )
        {
            std::optional<wxString> net = pin->GetConnectionName( aSheet );

            if( !net || !drives.count( *net ) )
                continue;

            for( SIM_ESTIMATE_PIN& ep : p.pins )
            {
                if( ep.number == utf8( pin->GetNumber() ) )
                    ep.drivesLoad = true;
            }
        }
    }

    return p;
}


bool SIM_MODEL_ESTIMATE::HasNoSimFields( const SCH_SYMBOL& aSymbol )
{
    for( const SCH_FIELD& f : aSymbol.GetFields() )
    {
        const wxString& name = f.GetName();

        // Sim.Pins alone names no model: KiCad's own diode and LED symbols carry "1=K 2=A"
        if( name == wxS( "Sim.Pins" ) )
            continue;

        if( name.StartsWith( wxS( "Sim." ) ) || name.StartsWith( wxS( "Spice_" ) ) )
            return false;
    }

    return true;
}


SIM_ESTIMATE SIM_MODEL_ESTIMATE::For( const SCH_SYMBOL& aSymbol, const SCH_SHEET_PATH* aSheet, const json* aFacts,
                                      const wxString& aVariant )
{
    return For( PartOf( aSymbol, aSheet, aVariant ), aFacts );
}


SIM_ESTIMATE SIM_MODEL_ESTIMATE::For( const SCH_SYMBOL& aSymbol, const SCH_SHEET_PATH* aSheet,
                                      const DATASHEET::POWER_FACTS* aFacts, const wxString& aVariant )
{
    if( !aFacts )
        return For( aSymbol, aSheet, static_cast<const json*>( nullptr ), aVariant );

    json facts = DATASHEET::PowerFactsJson( *aFacts );
    return For( aSymbol, aSheet, &facts, aVariant );
}


json SIM_MODEL_ESTIMATE::ToJson( const SIM_ESTIMATE& e )
{
    json params = json::array();

    for( const SIM_ESTIMATE_PARAM& p : e.params )
        params.push_back( { { "name", p.name }, { "value", p.value }, { "unit", p.unit }, { "from", p.from } } );

    json j = { { "ref", e.ref },       { "kind", e.kind }, { "estimated", e.estimated }, { "simulated", e.simulated },
               { "source", e.source }, { "note", e.note }, { "params", params } };

    if( e.simulated )
    {
        j["subckt"] = e.subckt;
        j["spice"] = e.spice;
        j["ports"] = e.ports;
        j["senses"] = e.senses;
    }

    return j;
}
