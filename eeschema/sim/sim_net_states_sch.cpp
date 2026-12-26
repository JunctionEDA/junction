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

#include <sim/sim_net_states_sch.h>

#include <sim/sim_model_estimate.h>
#include <sim/sim_probe.h>

#include <pin_type.h>
#include <sch_connection.h>
#include <sch_pin.h>
#include <sch_screen.h>
#include <sch_sheet_path.h>
#include <sch_symbol.h>
#include <schematic.h>

#include <algorithm>
#include <cmath>
#include <map>
#include <regex>
#include <set>

#include <nlohmann/json.hpp>

using json = nlohmann::json;


namespace
{

std::string u8( const wxString& s )
{
    return std::string( s.ToUTF8() );
}


std::string up( std::string s )
{
    std::transform( s.begin(), s.end(), s.begin(), []( unsigned char c ) { return (char) std::toupper( c ); } );
    return s;
}


bool rx( const std::string& s, const char* aRe )
{
    return std::regex_search( s, std::regex( aRe, std::regex::icase ) );
}


/// One pin of a part, where it is.
struct PIN_AT
{
    std::string        number;
    std::string        name;
    ELECTRICAL_PINTYPE type = ELECTRICAL_PINTYPE::PT_UNSPECIFIED;
    std::string        net;
};


/// One part of the schematic (all its units together).
struct PART
{
    const SCH_SYMBOL*   symbol = nullptr;
    SCH_SHEET_PATH      sheet;
    SIM_ESTIMATE_PART   est;
    std::string         kind;
    std::vector<PIN_AT> pins;
    bool                power = false;   ///< a power symbol
    std::string         spiceDevice;     ///< its Sim.Device field
    std::string         spiceParams;     ///< its Sim.Params field
};


/// A row of the facts json (a number, or { min, typ, max, page }): its value for a role, and its page.
NET_STATE_FACT rowFact( const json& aRow, const char* aPrefer )
{
    if( aRow.is_number() )
        return { aRow.get<double>(), "datasheet" };

    if( !aRow.is_object() )
        return {};

    auto get = [&]( const char* k ) { return aRow.contains( k ) && aRow[k].is_number() ? aRow[k].get<double>() : NAN; };
    double v = get( aPrefer );

    for( const char* k : { "typ", "min", "max", "value" } )
    {
        if( !std::isfinite( v ) )
            v = get( k );
    }

    int page = aRow.contains( "page" ) && aRow["page"].is_number() ? aRow["page"].get<int>() : 0;
    return { v, page > 0 ? "datasheet p." + std::to_string( page ) : std::string( "datasheet" ) };
}


const json* usableFacts( const json* aDatasheets, const std::string& aRef )
{
    if( !aDatasheets || !aDatasheets->is_object() || !aDatasheets->contains( aRef ) )
        return nullptr;

    const json& f = ( *aDatasheets )[aRef];
    return f.is_object() && !f.contains( "error" ) ? &f : nullptr;
}


/// A DC source's voltage from its value or Sim.Params: "5", "DC 3.3", "3V3", "dc=5".
double sourceVolts( const PART& p )
{
    std::smatch m;
    std::string params = p.spiceParams;

    if( std::regex_search( params, m, std::regex( R"((?:^|\s)(?:dc|v)\s*=\s*([-+]?[0-9.]+(?:e[-+]?\d+)?)([a-zA-Z]*))",
                                                  std::regex::icase ) ) )
    {
        double v = std::stod( m.str( 1 ) );
        double s = SIM_NET_STATES_SCH::ValueOf( "1" + m.str( 2 ) );
        return v * ( std::isfinite( s ) && m.str( 2 ) != "" && up( m.str( 2 ) ) != "V" ? s : 1 );
    }

    double v = SIM_MODEL_ESTIMATE::VoltageIn( up( p.est.value ) );

    if( std::isfinite( v ) )
        return v;

    std::string val = p.est.value;

    if( std::regex_search( val, m, std::regex( R"(^\s*(?:dc\s+)?([-+]?[0-9]*\.?[0-9]+)\s*v?\s*$)", std::regex::icase ) ) )
        return std::stod( m.str( 1 ) );

    return NAN;
}


bool netMatches( const std::string& aName, const wxString& aWant )
{
    wxString name = wxString::FromUTF8( aName );

    if( SIM_PROBE::NetIs( name, aWant ) )
        return true;

    wxString a = name, b = aWant;
    a.Replace( wxS( "/" ), wxEmptyString, false );
    b.Replace( wxS( "/" ), wxEmptyString, false );
    return !a.IsEmpty() && ( a.CmpNoCase( b ) == 0 );
}

} // namespace


std::string SIM_NET_STATES_SCH::PinTypeName( int aType )
{
    switch( (ELECTRICAL_PINTYPE) aType )
    {
    case ELECTRICAL_PINTYPE::PT_INPUT:         return "input";
    case ELECTRICAL_PINTYPE::PT_OUTPUT:        return "output";
    case ELECTRICAL_PINTYPE::PT_BIDI:          return "bidirectional";
    case ELECTRICAL_PINTYPE::PT_TRISTATE:      return "tri_state";
    case ELECTRICAL_PINTYPE::PT_PASSIVE:       return "passive";
    case ELECTRICAL_PINTYPE::PT_NIC:           return "free";
    case ELECTRICAL_PINTYPE::PT_POWER_IN:      return "power_in";
    case ELECTRICAL_PINTYPE::PT_POWER_OUT:     return "power_out";
    case ELECTRICAL_PINTYPE::PT_OPENCOLLECTOR: return "open_collector";
    case ELECTRICAL_PINTYPE::PT_OPENEMITTER:   return "open_emitter";
    case ELECTRICAL_PINTYPE::PT_NC:            return "no_connect";
    default:                                   return "unspecified";
    }
}


double SIM_NET_STATES_SCH::ValueOf( const std::string& aText )
{
    // "4k7", "4K7", "470R", "4R7", "10k", "1M", "2.2uF", "100n", "1 MOhm", "10 kΩ", "0R"
    static const std::regex re( R"(^\s*([0-9]*\.?[0-9]+)\s*(p|n|u|µ|μ|m|k|K|M|Meg|MEG|G|R|r|E)?([0-9]*))" );
    std::smatch m;

    if( !std::regex_search( aText, m, re ) )
        return NAN;

    double      v = std::stod( m.str( 1 ) );
    std::string s = m.str( 2 );
    std::string tail = m.str( 3 );
    double      f = 1;

    if( s == "p" ) f = 1e-12;
    else if( s == "n" ) f = 1e-9;
    else if( s == "u" || s == "µ" || s == "μ" ) f = 1e-6;
    else if( s == "m" ) f = 1e-3;
    else if( s == "k" || s == "K" ) f = 1e3;
    else if( s == "M" || s == "Meg" || s == "MEG" ) f = 1e6;
    else if( s == "G" ) f = 1e9;

    // the RKM code: the digits after the letter are the fraction ("4k7" = 4.7k)
    if( !tail.empty() && !s.empty() && m.str( 1 ).find( '.' ) == std::string::npos )
        v += std::stod( tail ) / std::pow( 10.0, (double) tail.size() );

    return v * f;
}


bool SIM_NET_STATES_SCH::Input( SCHEMATIC& aSch, const wxString& aNet, const json* aDatasheets,
                                NET_STATE_INPUT* aInput, wxString* aError )
{
    std::vector<PART>                     parts;
    std::map<std::string, size_t>         byRef;
    std::map<std::string, NET_STATE_FACT> rails;
    wxString                              variant = aSch.GetCurrentVariant();

    for( const SCH_SHEET_PATH& sheet : aSch.Hierarchy() )
    {
        if( !sheet.LastScreen() )
            continue;

        for( SCH_ITEM* item : sheet.LastScreen()->Items().OfType( SCH_SYMBOL_T ) )
        {
            SCH_SYMBOL* symbol = static_cast<SCH_SYMBOL*>( item );
            std::string ref = u8( symbol->GetRef( &sheet ) );

            if( symbol->IsPower() )
            {
                for( SCH_PIN* pin : symbol->GetPins( &sheet ) )
                {
                    // GetConnectionName reads either connectivity engine; Connection() is legacy-only
                    std::optional<wxString> c = pin->GetConnectionName( &sheet );

                    if( !c )
                        continue;

                    std::string net = u8( *c );
                    std::string value = u8( symbol->GetValue( &sheet, FOR_NETNAME, variant ) );
                    double      v = NET_STATES::IsGroundName( value ) || NET_STATES::IsGroundName( net )
                                            ? 0
                                            : SIM_MODEL_ESTIMATE::VoltageIn( up( value ) );

                    if( !std::isfinite( v ) )
                        v = NET_STATES::RailVoltageOfName( net );

                    if( std::isfinite( v ) && !rails.count( net ) )
                        rails[net] = { v, "power symbol " + value };
                }

                continue;
            }

            size_t idx;

            if( byRef.count( ref ) )
            {
                idx = byRef[ref];
            }
            else
            {
                idx = parts.size();
                byRef[ref] = idx;
                PART p;
                p.symbol = symbol;
                p.sheet = sheet;
                p.est = SIM_MODEL_ESTIMATE::PartOf( *symbol, &sheet, variant );
                p.kind = SIM_MODEL_ESTIMATE::Classify( p.est );

                if( const SCH_FIELD* f = symbol->GetField( wxS( "Sim.Device" ) ) )
                    p.spiceDevice = up( u8( f->GetText() ) );

                if( const SCH_FIELD* f = symbol->GetField( wxS( "Sim.Params" ) ) )
                    p.spiceParams = u8( f->GetText() );

                std::string r = up( ref );

                if( p.spiceDevice == "R" || ( p.spiceDevice.empty() && rx( r, R"(^R\d)" ) ) )
                    p.kind = "resistor";
                else if( p.spiceDevice == "C" || ( p.spiceDevice.empty() && rx( r, R"(^C\d)" ) ) )
                    p.kind = "capacitor";
                else if( p.spiceDevice == "L" || ( p.spiceDevice.empty() && rx( r, R"(^L\d)" ) ) )
                    p.kind = "inductor";
                else if( p.spiceDevice == "V" || ( p.spiceDevice.empty() && rx( r, R"(^V\d)" ) ) )
                    p.kind = "vsource";

                parts.push_back( p );
            }

            PART& p = parts[idx];

            for( SCH_PIN* pin : symbol->GetPins( &sheet ) )
            {
                std::string num = u8( pin->GetNumber() );

                if( std::any_of( p.pins.begin(), p.pins.end(), [&]( const PIN_AT& x ) { return x.number == num; } ) )
                    continue;

                std::optional<wxString> c = pin->GetConnectionName( &sheet );
                p.pins.push_back( { num, u8( pin->GetShownName() ), pin->GetType(), c ? u8( *c ) : "" } );
            }
        }
    }

    // ---- the rails: DC sources to a known rail, then the regulators' outputs
    for( int pass = 0; pass < 2; ++pass )
    {
        for( const PART& p : parts )
        {
            if( p.kind != "vsource" || p.pins.size() != 2 )
                continue;

            double v = sourceVolts( p );

            if( !std::isfinite( v ) )
                continue;

            // pin 1 is the positive terminal of KiCad's simulation sources
            const PIN_AT* pos = p.pins[0].number == "1" ? &p.pins[0] : &p.pins[1];
            const PIN_AT* neg = pos == &p.pins[0] ? &p.pins[1] : &p.pins[0];
            double        vneg = rails.count( neg->net ) ? rails[neg->net].value
                                 : NET_STATES::IsGroundName( neg->net ) ? 0 : NAN;

            if( std::isfinite( vneg ) && !pos->net.empty() && !rails.count( pos->net ) )
                rails[pos->net] = { vneg + v, p.est.ref + " " + p.est.value };
        }
    }

    std::map<std::string, std::string> regulatorOut;   ///< net -> "U3:2"
    std::map<std::string, std::string> regulatorFrom;

    for( const PART& p : parts )
    {
        if( p.kind != "ldo" && p.kind != "buck" && p.kind != "boost" )
            continue;

        SIM_ESTIMATE e = SIM_MODEL_ESTIMATE::For( p.est, usableFacts( aDatasheets, p.est.ref ) );
        auto it = std::find_if( e.params.begin(), e.params.end(),
                                []( const SIM_ESTIMATE_PARAM& x ) { return x.name == "vout"; } );

        if( it == e.params.end() || !std::isfinite( it->value ) )
            continue;

        for( const PIN_AT& pin : p.pins )
        {
            if( !std::regex_match( up( pin.name ), std::regex( R"((VOUT|OUT|VO|OUTPUT)\d*)" ) ) || pin.net.empty() )
                continue;

            std::string from = it->from == "value" ? "its value" : it->from;

            if( !rails.count( pin.net ) )
                rails[pin.net] = { it->value, p.est.ref + " output, estimated from " + from };

            regulatorOut[pin.net] = p.est.ref + ":" + pin.number;
            regulatorFrom[pin.net] = from;
        }
    }

    // ---- the net
    std::string target;
    wxString    want = aNet;
    std::regex  pinRe( R"(^([A-Za-z#_]+[0-9]+[A-Za-z0-9_]*):([A-Za-z0-9_+\-]+)$)" );
    std::smatch pm;
    std::string wantU8 = u8( want );

    if( std::regex_match( wantU8, pm, pinRe ) && byRef.count( pm.str( 1 ) ) )
    {
        for( const PIN_AT& pin : parts[byRef[pm.str( 1 )]].pins )
        {
            if( pin.number == pm.str( 2 ) )
                target = pin.net;
        }
    }

    std::set<std::string> allNets;

    for( const PART& p : parts )
    {
        for( const PIN_AT& pin : p.pins )
        {
            if( !pin.net.empty() )
                allNets.insert( pin.net );
        }
    }

    for( const auto& [n, f] : rails )
        allNets.insert( n );

    if( target.empty() )
    {
        if( allNets.count( wantU8 ) )
        {
            target = wantU8;
        }
        else
        {
            for( const std::string& n : allNets )
            {
                if( netMatches( n, want ) )
                {
                    target = n;
                    break;
                }
            }
        }
    }

    if( target.empty() )
    {
        if( aError )
            *aError = wxString::Format( wxS( "no net %s in the schematic" ), want );

        return false;
    }

    NET_STATE_INPUT in;
    in.net = target;
    in.rails = rails;

    if( rails.count( target ) )
        in.rail = rails[target];

    for( const PART& p : parts )
    {
        std::vector<const PIN_AT*> here;

        for( const PIN_AT& pin : p.pins )
        {
            if( pin.net == target )
                here.push_back( &pin );
        }

        if( here.empty() )
            continue;

        const std::string& ref = p.est.ref;

        if( ( p.kind == "resistor" || p.kind == "capacitor" ) && p.pins.size() == 2 )
        {
            const PIN_AT* mine = here[0];
            const PIN_AT* other = mine == &p.pins[0] ? &p.pins[1] : &p.pins[0];

            if( other->net == target )
                continue;

            double v = ValueOf( p.est.value );

            if( p.kind == "resistor" )
            {
                NET_STATE_RESISTOR r;
                r.ref = ref;
                r.pin = mine->number;
                r.ohms = v;
                r.source = "value";
                r.otherNet = other->net.empty() ? std::string( "(unconnected)" ) : other->net;
                r.otherPin = other->number;
                in.resistors.push_back( r );
            }
            else
            {
                NET_STATE_CAP c;
                c.ref = ref;
                c.pin = mine->number;
                c.farads = v;
                c.otherNet = other->net.empty() ? std::string( "(unconnected)" ) : other->net;
                in.caps.push_back( c );
            }

            continue;
        }

        // the part's I/O supply: the rail on its power pins (an I/O supply pin first)
        NET_STATE_FACT supply;
        int            supplyRank = -1;

        for( const PIN_AT& pin : p.pins )
        {
            std::string nm = up( pin.name );
            bool powerPin = pin.type == ELECTRICAL_PINTYPE::PT_POWER_IN
                            || std::regex_match( nm, std::regex( R"((VDD|VCC|VDDIO|IOVDD|VCCIO|V\+|VS\+?|VIO|DVDD|3V3)\w*)" ) );

            if( !powerPin || !rails.count( pin.net ) )
                continue;

            double v = rails[pin.net].value;

            if( !( v > 0 ) )
                continue;

            int rank = rx( nm, R"(IO)" ) ? 2 : rx( nm, R"(^(VDD|VCC|DVDD|V\+|VS))" ) ? 1 : 0;

            if( rank > supplyRank || ( rank == supplyRank && v > supply.value ) )
            {
                supply = { v, "rail " + pin.net };
                supplyRank = rank;
            }
        }

        const json* facts = usableFacts( aDatasheets, ref );
        const json* io = facts && facts->contains( "io" ) && ( *facts )["io"].is_object() ? &( *facts )["io"] : nullptr;

        for( const PIN_AT* pin : here )
        {
            NET_STATE_PIN s;
            s.ref = ref;
            s.number = pin->number;
            s.name = pin->name;
            s.type = PinTypeName( (int) pin->type );
            s.kind = p.kind;
            s.supply = supply;

            std::string nm = up( pin->name );

            if( p.kind == "mcu"
                && ( pin->type == ELECTRICAL_PINTYPE::PT_BIDI || pin->type == ELECTRICAL_PINTYPE::PT_TRISTATE
                     || std::regex_search( nm, std::regex( R"(^(P[A-Z]\d+|P\d+[._]\d+|GPIO\d+|IO\d+|R[A-G]\d+))" ) ) )
                && pin->type != ELECTRICAL_PINTYPE::PT_POWER_IN && pin->type != ELECTRICAL_PINTYPE::PT_POWER_OUT )
            {
                s.gpio = true;
            }

            if( rx( nm, R"((^|[/_ ])(ADC\d*|AIN\d*|AN\d+|A\d+|VREF[+-]?|DAC\d*|AOUT|ANALOG)($|[/_ ]))" )
                || rx( nm, R"(ADC\d*_IN|_ADC|ADC_)" ) || p.kind == "opamp" )
            {
                s.analog = true;
            }

            if( regulatorOut.count( target ) && regulatorOut[target] == ref + ":" + pin->number )
            {
                s.type = "power_out";
                s.fixed = in.rail;
            }

            if( io )
            {
                static const std::pair<const char*, const char*> keys[] = {
                    { "voh", "min" }, { "vol", "max" }, { "vih", "min" }, { "vil", "max" }, { "pull_up", "typ" },
                    { "pull_down", "typ" }, { "drive", "max" }, { "analog_min", "min" }, { "analog_max", "max" }
                };

                for( const auto& [k, prefer] : keys )
                {
                    if( !io->contains( k ) )
                        continue;

                    NET_STATE_FACT f = rowFact( ( *io )[k], prefer );

                    if( !f.has() )
                        continue;

                    std::string key = k;

                    if( key == "voh" ) s.voh = f;
                    else if( key == "vol" ) s.vol = f;
                    else if( key == "vih" ) s.vih = f;
                    else if( key == "vil" ) s.vil = f;
                    else if( key == "pull_up" ) s.pullUp = f;
                    else if( key == "pull_down" ) s.pullDown = f;
                    else if( key == "drive" ) s.drive = f;
                    else if( key == "analog_min" ) s.analogMin = f;
                    else if( key == "analog_max" ) s.analogMax = f;
                }
            }

            in.pins.push_back( s );
        }
    }

    *aInput = in;
    return true;
}


json SIM_NET_STATES_SCH::AnalyzeJson( SCHEMATIC& aSchematic, const wxString& aNet, const json* aDatasheets,
                                      double aMeasured )
{
    NET_STATE_INPUT in;
    wxString        err;

    if( !Input( aSchematic, aNet, aDatasheets, &in, &err ) )
        return { { "error", u8( err ) } };

    if( std::isfinite( aMeasured ) )
        in.measured = { aMeasured, "simulation" };

    json out = NET_STATES::ToJson( NET_STATES::Analyze( in ) );
    out["input"] = NET_STATES::ToJson( in );
    return out;
}
