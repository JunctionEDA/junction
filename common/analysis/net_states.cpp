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

#include "net_states.h"

#include <algorithm>
#include <cctype>
#include <cstdio>
#include <regex>
#include <set>

#include <nlohmann/json.hpp>

using json = nlohmann::json;


namespace
{

const char* TYPICAL = "typical";

std::string upper( std::string s )
{
    std::transform( s.begin(), s.end(), s.begin(), []( unsigned char c ) { return (char) std::toupper( c ); } );
    return s;
}


/// "3.3 V", "12 mA", "4.7 kOhm" with three significant digits
std::string si( double aValue, const char* aUnit )
{
    if( !std::isfinite( aValue ) )
        return "?";

    static const struct { double f; const char* p; } prefixes[] = {
        { 1e9, "G" }, { 1e6, "M" }, { 1e3, "k" }, { 1, "" }, { 1e-3, "m" }, { 1e-6, "u" }, { 1e-9, "n" }, { 1e-12, "p" }
    };

    double a = std::fabs( aValue );
    const char* p = "";
    double      f = 1;

    if( a > 0 )
    {
        for( const auto& pr : prefixes )
        {
            if( a >= pr.f * 0.9995 )
            {
                f = pr.f;
                p = pr.p;
                break;
            }

            f = pr.f;
            p = pr.p;
        }
    }

    char buf[64];
    std::snprintf( buf, sizeof( buf ), "%.3g %s%s", aValue / f, p, aUnit );
    return buf;
}


bool isTypical( const std::string& aSource )
{
    return aSource.find( TYPICAL ) != std::string::npos;
}


/// A pin's role on the net.
enum class ROLE
{
    RAIL_OUT,   ///< a power output (its voltage may not be known)
    PUSH_PULL,  ///< drives high and low, never lets go (an "output" pin)
    TRI_STATE,  ///< drives high, low, or lets go (bidirectional, tri-state, a GPIO)
    OPEN_DRAIN, ///< drives low or lets go
    OPEN_SOURCE,///< drives high or lets go
    ANALOG_OUT, ///< an op-amp / DAC output: anywhere in its swing
    INPUT,      ///< reads only
    POWER_IN,   ///< a part's supply pin
    OTHER       ///< passive, unspecified, a connector: what it does is not known here
};


ROLE roleOf( const NET_STATE_PIN& p )
{
    const std::string& t = p.type;

    if( t == "power_out" )
        return ROLE::RAIL_OUT;

    if( t == "power_in" )
        return ROLE::POWER_IN;

    if( p.openDrain || t == "open_collector" )
        return ROLE::OPEN_DRAIN;

    if( t == "open_emitter" )
        return ROLE::OPEN_SOURCE;

    if( t == "output" )
        return ( p.analog || p.kind == "opamp" ) ? ROLE::ANALOG_OUT : ROLE::PUSH_PULL;

    if( t == "bidirectional" || t == "tri_state" || p.gpio )
        return ROLE::TRI_STATE;

    if( t == "input" )
        return ROLE::INPUT;

    return ROLE::OTHER;
}


bool reads( ROLE r )
{
    return r == ROLE::INPUT || r == ROLE::TRI_STATE || r == ROLE::OPEN_DRAIN;
}


/// A source on the node: a voltage behind a conductance.
struct SRC
{
    std::string              pin;    ///< "U1:4", "R3:1"
    std::string              what;   ///< "U1 PA3"
    double                   v = NAN;
    double                   g = 0;
    std::vector<std::string> sources;
    NET_STATE_FACT           drive;  ///< a driver's rated current
    bool                     driver = false;
};


struct NODE
{
    const NET_STATE_INPUT*             in = nullptr;
    std::vector<NET_STATE_PIN>         pins;   ///< with their typical figures filled in
    std::vector<ROLE>                  roles;
    std::vector<SRC>                   passive; ///< the resistors to known voltages
    std::vector<std::string>           unknownPulls; ///< "R5 to VDD": resistors to nets whose voltage is not known
    std::vector<std::string>           notes;
    std::vector<const NET_STATE_CAP*>  caps;
};


void addSource( std::vector<std::string>& aList, const std::string& aSource )
{
    if( !aSource.empty() && std::find( aList.begin(), aList.end(), aSource ) == aList.end() )
        aList.push_back( aSource );
}


double knownV( const NET_STATE_INPUT& aIn, const std::string& aNet, const NET_STATE_FACT& aGiven,
               std::string* aSource )
{
    if( aGiven.has() )
    {
        *aSource = aGiven.source;
        return aGiven.value;
    }

    auto it = aIn.rails.find( aNet );

    if( it != aIn.rails.end() && it->second.has() )
    {
        *aSource = it->second.source;
        return it->second.value;
    }

    double v = NET_STATES::RailVoltageOfName( aNet );

    if( std::isfinite( v ) )
        *aSource = "net name " + aNet;

    return v;
}


NET_STATE_READING readingOf( const NET_STATE_PIN& p, double v, bool analogIn )
{
    NET_STATE_READING r;
    r.pin = p.Key();
    r.label = p.Label();

    if( analogIn && p.analogMin.has() && p.analogMax.has() )
    {
        r.vil = p.analogMin.value;
        r.vih = p.analogMax.value;
        r.source = p.analogMax.source;

        if( !std::isfinite( v ) )
            r.reads = "undefined";
        else
            r.reads = ( v >= p.analogMin.value - 1e-9 && v <= p.analogMax.value + 1e-9 ) ? "in range" : "out of range";

        return r;
    }

    if( !p.vih.has() || !p.vil.has() )
    {
        r.reads = std::isfinite( v ) ? "unknown" : "undefined";
        return r;
    }

    r.vil = p.vil.value;
    r.vih = p.vih.value;
    r.source = p.vih.source == p.vil.source ? p.vih.source : p.vil.source + ", " + p.vih.source;

    if( !std::isfinite( v ) )
        r.reads = "undefined";
    else if( v >= p.vih.value )
        r.reads = "1";
    else if( v <= p.vil.value )
        r.reads = "0";
    else
        r.reads = "undefined";

    return r;
}


/**
 * Solve the node with the passive network and the given active sources; fill the voltage, the currents, the
 * readings and the sources.  aSkipReading: the pins that drive in this state (they do not "read" their own level).
 */
NET_STATE solve( const NODE& n, NET_STATE st, const std::vector<SRC>& aActive, const std::set<std::string>& aSkip )
{
    std::vector<SRC> all = n.passive;
    all.insert( all.end(), aActive.begin(), aActive.end() );

    double sg = 0, sgv = 0;
    bool   unknownLevel = false;

    for( const SRC& s : all )
    {
        if( !std::isfinite( s.v ) )
        {
            unknownLevel = true;
            continue;
        }

        sg += s.g;
        sgv += s.g * s.v;
    }

    std::vector<std::string> srcs;

    if( !unknownLevel && sg > 0 && std::isfinite( st.voltage ) == false )
        st.voltage = sgv / sg;

    for( const SRC& s : all )
    {
        for( const std::string& x : s.sources )
            addSource( srcs, x );

        if( !std::isfinite( st.voltage ) || !std::isfinite( s.v ) )
            continue;

        NET_STATE_CURRENT c;
        c.pin = s.pin;
        c.current = ( st.voltage - s.v ) * s.g;

        if( s.driver && s.drive.has() && std::fabs( c.current ) > s.drive.value * 1.0001 )
        {
            c.note = "exceeds the rated " + si( s.drive.value, "A" ) + " (" + s.drive.source + ")";
            st.conditions.push_back( s.what + " " + ( c.current < 0 ? "sources " : "sinks " )
                                     + si( std::fabs( c.current ), "A" ) + ", more than its rated "
                                     + si( s.drive.value, "A" ) + " (" + s.drive.source + ")" );
        }

        if( std::fabs( c.current ) < 1e-15 )
            c.current = 0;

        st.currents.push_back( c );
    }

    if( unknownLevel && !std::isfinite( st.voltage ) )
        st.conditions.push_back( "a driver's level is not known (its supply is not known): connect its part's power "
                                 "pins to a rail with a voltage" );

    for( size_t i = 0; i < n.pins.size(); ++i )
    {
        const NET_STATE_PIN& p = n.pins[i];

        if( !reads( n.roles[i] ) || aSkip.count( p.Key() ) )
            continue;

        bool analogIn = p.analog && n.roles[i] == ROLE::INPUT;

        if( analogIn )
            addSource( srcs, p.analogMax.source );
        else
        {
            addSource( srcs, p.vih.source );
            addSource( srcs, p.vil.source );
        }

        st.readings.push_back( readingOf( p, st.voltage, analogIn ) );
    }

    for( const std::string& s : srcs )
    {
        if( isTypical( s ) )
            st.estimated = true;
    }

    // the sources that say something: "values" when only part values and rails went in
    std::vector<std::string> shown;

    for( const std::string& s : srcs )
    {
        if( s != "value" && s != "given" )
            addSource( shown, isTypical( s ) ? std::string( TYPICAL ) : s );
    }

    if( shown.empty() )
        st.source = "values";
    else
    {
        for( size_t i = 0; i < shown.size(); ++i )
            st.source += ( i ? ", " : "" ) + shown[i];
    }

    const NET_STATE_FACT& m = n.in->measured;

    if( m.has() && std::isfinite( st.voltage ) )
        st.matches = std::fabs( st.voltage - m.value ) <= std::max( 0.05, 0.02 * std::fabs( m.value ) );
    else if( m.has() && std::isfinite( st.vmin ) && std::isfinite( st.vmax ) )
        st.matches = m.value >= st.vmin - 0.05 && m.value <= st.vmax + 0.05;

    return st;
}


/// The driver of pin p at a level: high = its supply (or VOH), low = 0 V, behind its output resistance.
SRC driveSrc( const NET_STATE_PIN& p, bool aHigh )
{
    SRC s;
    s.pin = p.Key();
    s.what = p.Label();
    s.driver = true;
    s.drive = p.drive;

    if( aHigh )
    {
        if( p.supply.has() )
        {
            s.v = p.supply.value;
            addSource( s.sources, p.supply.source );
        }
        else if( p.voh.has() )
        {
            s.v = p.voh.value;
            addSource( s.sources, p.voh.source );
        }
    }
    else
    {
        s.v = 0;
    }

    double r = p.rout.has() ? std::max( p.rout.value, 1e-3 ) : 50;
    s.g = 1.0 / r;
    addSource( s.sources, p.rout.has() ? p.rout.source : std::string( TYPICAL ) );
    return s;
}


SRC pullSrc( const NET_STATE_PIN& p, bool aUp )
{
    SRC s;
    s.pin = p.Key();
    s.what = p.Label();
    const NET_STATE_FACT& r = aUp ? p.pullUp : p.pullDown;
    s.g = 1.0 / std::max( r.value, 1.0 );
    addSource( s.sources, r.source );

    if( aUp )
    {
        s.v = p.supply.value;
        addSource( s.sources, p.supply.source );
    }
    else
    {
        s.v = 0;
    }

    return s;
}


/// What the passive network alone does: "pulled up by R4 to +3V3", "divider R1 / R2", "floating".
std::string passiveName( const NODE& n, double v, std::string* aKind )
{
    if( n.passive.empty() && !n.unknownPulls.empty() )
    {
        // a resistor holds the net, to a net whose voltage is not known: pulled, not floating
        *aKind = "pulled";
        std::string list;

        for( size_t i = 0; i < n.unknownPulls.size(); ++i )
            list += ( i ? ", " : "" ) + n.unknownPulls[i];

        return "Pulled by " + list + " (that voltage is not known)";
    }

    if( n.passive.empty() || !std::isfinite( v ) )
    {
        *aKind = "floating";
        return "Floating";
    }

    *aKind = "pulled";

    if( n.passive.size() == 1 )
    {
        const SRC& s = n.passive[0];
        const NET_STATE_RESISTOR* r = nullptr;

        for( const NET_STATE_RESISTOR& x : n.in->resistors )
        {
            if( x.ref + ":" + x.pin == s.pin )
                r = &x;
        }

        std::string to = r ? r->otherNet : std::string();

        if( std::fabs( s.v ) < 1e-9 )
            return "Pulled down by " + s.what + ( to.empty() ? "" : " to " + to );

        return "Pulled up by " + s.what + ( to.empty() ? "" : " to " + to );
    }

    std::string list;

    for( size_t i = 0; i < n.passive.size(); ++i )
        list += ( i ? ( i + 1 == n.passive.size() ? " and " : ", " ) : "" ) + n.passive[i].what;

    bool up = false, down = false;

    for( const SRC& s : n.passive )
    {
        if( std::fabs( s.v ) < 1e-9 )
            down = true;
        else
            up = true;
    }

    return ( up && down ? "Divider " : "Set by " ) + list;
}


void capNotes( const NODE& n, NET_STATE& st )
{
    double sg = 0;

    for( const SRC& s : n.passive )
        sg += s.g;

    for( const NET_STATE_CAP* c : n.caps )
    {
        if( !std::isfinite( c->farads ) )
            continue;

        if( st.kind == "floating" )
        {
            st.conditions.push_back( c->ref + " (" + si( c->farads, "F" ) + " to " + c->otherNet
                                     + ") holds the last level until leakage discharges it" );
        }
        else if( sg > 0 && ( st.kind == "pulled" || st.kind == "released" ) )
        {
            st.conditions.push_back( "settles in about " + si( 5 * c->farads / sg, "s" ) + " after a change (5 RC, "
                                     + c->ref + " " + si( c->farads, "F" ) + ")" );
        }
    }
}


} // namespace


std::string NET_STATE_PIN::Label() const
{
    if( !name.empty() && name != "~" && name != number )
        return ref + " " + name;

    return ref + " pin " + number;
}


bool NET_STATES::IsGroundName( const std::string& aNet )
{
    std::string s = upper( aNet );

    if( !s.empty() && s[0] == '/' )
        s = s.substr( s.rfind( '/' ) + 1 );

    static const std::regex gnd( R"((0|GND|[ADP]GND|GND[ADP_]?\w*|VSS[A-Z]?|EARTH|CHASSIS|0V))" );
    return std::regex_match( s, gnd );
}


double NET_STATES::RailVoltageOfName( const std::string& aNet )
{
    if( IsGroundName( aNet ) )
        return 0;

    std::string s = upper( aNet );

    if( !s.empty() && s[0] == '/' )
        s = s.substr( s.rfind( '/' ) + 1 );

    // "+3V3", "3V3", "+1V8", "VCC_3V3", "-12V", "+5V", "5V0", "+3.3V", "VDD_1.8V"
    static const std::regex rail( R"((?:^|[_\-+ ])?([+-]?)(\d+)(?:V(\d+)|\.(\d+)V|V)(?:$|[_\- ]))" );
    std::smatch m;

    if( !std::regex_search( s, m, rail ) )
        return NAN;

    // a net name like "R1_10V" is a rail only when it reads as one: start with +/-, V, or be the whole name
    std::string whole = m.str( 0 );
    bool        lead = m.position( 0 ) == 0 || s.rfind( "V", 0 ) == 0 || s.rfind( "+", 0 ) == 0
                || s.rfind( "-", 0 ) == 0 || s.find( "VCC" ) != std::string::npos
                || s.find( "VDD" ) != std::string::npos || s.find( "VBUS" ) != std::string::npos
                || s.find( "VIN" ) != std::string::npos;

    if( !lead )
        return NAN;

    double whole_v = std::stod( m.str( 2 ) );
    std::string frac = m[3].matched ? m.str( 3 ) : m[4].matched ? m.str( 4 ) : std::string();

    if( !frac.empty() )
        whole_v += std::stod( frac ) / std::pow( 10.0, (double) frac.size() );

    if( m.str( 1 ) == "-" || ( s.rfind( "-", 0 ) == 0 && m.str( 1 ).empty() && m.position( 0 ) == 0 ) )
        whole_v = -whole_v;

    return whole_v;
}


void NET_STATES::FillTypical( NET_STATE_PIN& p )
{
    ROLE r = roleOf( p );
    bool io = r == ROLE::PUSH_PULL || r == ROLE::TRI_STATE || r == ROLE::OPEN_DRAIN || r == ROLE::OPEN_SOURCE;

    if( !p.vih.has() && p.supply.has() && ( reads( r ) || p.gpio ) )
        p.vih = { 0.7 * p.supply.value, "typical (CMOS 0.7 VDD)" };

    if( !p.vil.has() && p.supply.has() && ( reads( r ) || p.gpio ) )
        p.vil = { 0.3 * p.supply.value, "typical (CMOS 0.3 VDD)" };

    if( io && !p.drive.has() && ( p.kind == "mcu" || p.gpio ) )
        p.drive = { 8e-3, TYPICAL };

    if( io && !p.rout.has() )
    {
        // VOL is specified at the rated current: 0.4 V there is the usual figure
        if( p.drive.has() && p.vol.has() && p.vol.value > 0 )
            p.rout = { p.vol.value / p.drive.value, p.vol.source };
        else if( p.drive.has() && p.supply.has() && p.voh.has() && p.supply.value > p.voh.value )
            p.rout = { ( p.supply.value - p.voh.value ) / p.drive.value, p.voh.source };
        else if( p.drive.has() )
            p.rout = { 0.4 / p.drive.value, "typical (0.4 V at the rated current)" };
        else
            p.rout = { 50, TYPICAL };
    }

    if( p.gpio && p.supply.has() )
    {
        if( !p.pullUp.has() )
            p.pullUp = { 40e3, TYPICAL };

        if( !p.pullDown.has() )
            p.pullDown = { 40e3, TYPICAL };
    }

    if( p.analog && p.supply.has() )
    {
        if( !p.analogMin.has() )
            p.analogMin = { 0, "typical (rail to rail)" };

        if( !p.analogMax.has() )
            p.analogMax = { p.supply.value, "typical (rail to rail)" };
    }
    else if( r == ROLE::ANALOG_OUT && p.supply.has() )
    {
        if( !p.analogMin.has() )
            p.analogMin = { 0, "typical (rail to rail)" };

        if( !p.analogMax.has() )
            p.analogMax = { p.supply.value, "typical (rail to rail)" };
    }
}


NET_STATE_RESULT NET_STATES::Analyze( const NET_STATE_INPUT& aInput )
{
    NET_STATE_RESULT out;
    out.net = aInput.net;

    NODE n;
    n.in = &aInput;

    for( NET_STATE_PIN p : aInput.pins )
    {
        FillTypical( p );
        n.roles.push_back( roleOf( p ) );
        n.pins.push_back( std::move( p ) );
    }

    for( const NET_STATE_RESISTOR& r : aInput.resistors )
    {
        if( r.ohms == 0 )
        {
            n.notes.push_back( r.ref + " is 0 Ohm: it joins this net to " + r.otherNet
                               + ", so that net's states are this net's too" );
            continue;
        }

        if( !std::isfinite( r.ohms ) || r.ohms < 0 )
        {
            n.notes.push_back( r.ref + " has no value that reads as a resistance: left out" );
            continue;
        }

        if( r.otherNet == aInput.net )
            continue;   // both ends on this net

        std::string src;
        double      v = knownV( aInput, r.otherNet, r.otherV, &src );

        if( !std::isfinite( v ) )
        {
            n.notes.push_back( r.ref + " (" + si( r.ohms, "Ohm" ) + ") goes to " + r.otherNet
                               + ", whose level depends on that net's own state: not counted here" );
            n.unknownPulls.push_back( r.ref + " to " + r.otherNet );
            continue;
        }

        SRC s;
        s.pin = r.ref + ":" + r.pin;
        s.what = r.ref;
        s.v = v;
        s.g = 1.0 / r.ohms;
        addSource( s.sources, r.source.empty() ? std::string( "value" ) : r.source );

        if( src.rfind( "net name", 0 ) != 0 )
            addSource( s.sources, src );

        n.passive.push_back( s );
    }

    for( const NET_STATE_CAP& c : aInput.caps )
        n.caps.push_back( &c );

    // ---- a rail: the net is held at its voltage
    std::string railSrc;
    double      railV = knownV( aInput, aInput.net, aInput.rail, &railSrc );
    const NET_STATE_PIN* railPin = nullptr;

    for( size_t i = 0; i < n.pins.size(); ++i )
    {
        if( n.roles[i] == ROLE::RAIL_OUT && !std::isfinite( railV ) && ( !railPin || n.pins[i].fixed.has() ) )
        {
            railV = n.pins[i].fixed.has() ? n.pins[i].fixed.value : NAN;
            railSrc = n.pins[i].fixed.has() ? n.pins[i].fixed.source : std::string( "pin type" );
            railPin = &n.pins[i];
        }
    }

    // a power output whose voltage nobody gives is still a rail: held by that output, not floating
    if( std::isfinite( railV ) || railPin )
    {
        out.role = "rail";
        NET_STATE st;
        st.kind = "rail";
        st.voltage = railV;
        st.name = ( !std::isfinite( railV )         ? std::string( "Rail, voltage not known" )
                    : std::fabs( railV ) < 1e-12 ? std::string( "Ground, 0 V" )
                                                 : "Rail at " + si( railV, "V" ) )
                  + ( railPin ? " (set by " + railPin->Label() + ")" : std::string() );
        if( railSrc.rfind( "net name", 0 ) == 0 )
            st.conditions.push_back( "the voltage is read from the " + railSrc.substr( 4 ) );

        SRC rs;
        rs.sources = { railSrc };
        st = solve( n, st, { rs }, {} );
        out.states.push_back( st );

        for( size_t i = 0; i < n.pins.size(); ++i )
        {
            if( n.roles[i] == ROLE::PUSH_PULL || n.roles[i] == ROLE::TRI_STATE )
                out.notes.push_back( n.pins[i].Label() + " can drive this rail: driving it the other way would "
                                     "short its output" );
        }

        out.notes.insert( out.notes.end(), n.notes.begin(), n.notes.end() );
        return out;
    }

    // ---- the drivers
    std::vector<size_t> always, tri, od, os, ana;
    bool anyDigital = false, anyAnalog = false;

    for( size_t i = 0; i < n.pins.size(); ++i )
    {
        switch( n.roles[i] )
        {
        case ROLE::PUSH_PULL:   always.push_back( i ); anyDigital = true; break;
        case ROLE::TRI_STATE:   tri.push_back( i ); anyDigital = true; break;
        case ROLE::OPEN_DRAIN:  od.push_back( i ); anyDigital = true; break;
        case ROLE::OPEN_SOURCE: os.push_back( i ); anyDigital = true; break;
        case ROLE::ANALOG_OUT:  ana.push_back( i ); anyAnalog = true; break;
        case ROLE::INPUT:       if( n.pins[i].analog ) anyAnalog = true; else anyDigital = true; break;
        case ROLE::OTHER:
            if( n.pins[i].type == "power_out" )
                n.notes.push_back( n.pins[i].Label() + " is a power output whose voltage is not known" );
            else if( n.pins[i].kind == "connector" || n.pins[i].kind == "test_point" )
                n.notes.push_back( n.pins[i].Label() + ": what is connected off the board is not known" );
            else if( n.pins[i].type != "passive" && n.pins[i].type != "no_connect" && !n.pins[i].type.empty() )
                n.notes.push_back( n.pins[i].Label() + " (" + n.pins[i].type + " pin) is not modelled here" );

            if( n.pins[i].analog )
                anyAnalog = true;

            break;
        default: break;
        }

        if( n.pins[i].analog && n.roles[i] == ROLE::TRI_STATE )
            anyAnalog = true;
    }

    auto add = [&]( NET_STATE st, const std::vector<SRC>& act, const std::set<std::string>& skip )
    {
        st = solve( n, st, act, skip );
        capNotes( n, st );
        out.states.push_back( st );
    };

    if( always.empty() )
    {
        NET_STATE   probe = solve( n, NET_STATE(), {}, {} );
        std::string kind;
        std::string pn = passiveName( n, probe.voltage, &kind );
        NET_STATE   st;
        bool        drivers = !tri.empty() || !od.empty() || !os.empty();

        st.kind = drivers && kind != "floating" ? "released" : kind;
        st.name = drivers ? "All drivers released: " + std::string( 1, (char) std::tolower( pn[0] ) ) + pn.substr( 1 )
                          : pn;

        if( kind == "floating" )
        {
            st.conditions.push_back( "nothing sets the level: an input on it reads noise; add a pull-up or "
                                     "pull-down" );
        }

        if( !ana.empty() )
        {
            // an analog output always drives: no released state
        }
        else
        {
            add( st, {}, {} );
        }
    }

    auto label = [&]( size_t i ) { return n.pins[i].Label(); };

    // one driver at a time, the others released
    auto single = [&]( size_t i, bool high )
    {
        NET_STATE st;
        st.kind = high ? "driven_high" : "driven_low";
        st.name = label( i ) + ( high ? " drives high" : " drives low" );
        add( st, { driveSrc( n.pins[i], high ) }, { n.pins[i].Key() } );
    };

    if( always.size() == 1 )
    {
        single( always[0], true );
        single( always[0], false );
    }
    else if( always.size() > 1 )
    {
        n.notes.push_back( std::to_string( always.size() ) + " outputs always drive this net: they fight whenever "
                           "they disagree" );
    }

    if( always.empty() && ana.empty() )
    {
        for( size_t i : tri )
        {
            single( i, true );
            single( i, false );
        }

        for( size_t i : od )
            single( i, false );

        for( size_t i : os )
            single( i, true );

        // a GPIO's internal pulls, with nothing else driving
        for( size_t i : tri )
        {
            const NET_STATE_PIN& p = n.pins[i];

            if( !p.gpio || !p.supply.has() )
                continue;

            for( bool up : { true, false } )
            {
                if( !( up ? p.pullUp : p.pullDown ).has() )
                    continue;

                NET_STATE st;
                st.kind = up ? "internal_pull_up" : "internal_pull_down";
                st.name = label( i ) + ( up ? " input with internal pull-up" : " input with internal pull-down" );
                add( st, { pullSrc( p, up ) }, {} );
            }
        }
    }

    // two drivers that disagree
    std::vector<std::pair<size_t, size_t>> fights;
    std::vector<size_t> highs, lows;

    for( size_t i : always ) { highs.push_back( i ); lows.push_back( i ); }
    for( size_t i : tri ) { highs.push_back( i ); lows.push_back( i ); }
    for( size_t i : os ) highs.push_back( i );
    for( size_t i : od ) lows.push_back( i );

    for( size_t a : highs )
    {
        for( size_t b : lows )
        {
            if( a != b && fights.size() < 6
                && std::find( fights.begin(), fights.end(), std::make_pair( b, a ) ) == fights.end() )
            {
                fights.emplace_back( a, b );
            }
        }
    }

    for( const auto& [a, b] : fights )
    {
        NET_STATE st;
        st.kind = "contention";
        st.name = "Contention: " + label( a ) + " high, " + label( b ) + " low";
        SRC ha = driveSrc( n.pins[a], true ), lb = driveSrc( n.pins[b], false );
        NET_STATE s = solve( n, st, { ha, lb }, { n.pins[a].Key(), n.pins[b].Key() } );

        for( const NET_STATE_CURRENT& c : s.currents )
        {
            if( c.pin == n.pins[a].Key() )
            {
                s.conditions.insert( s.conditions.begin(), "a short of about " + si( std::fabs( c.current ), "A" )
                                     + " from " + label( a ) + " into " + label( b ) );
            }
        }

        out.states.push_back( s );
    }

    if( fights.size() >= 6 )
        n.notes.push_back( "more drivers could fight: only the first 6 pairs are listed" );

    // analog outputs at the ends of their swing, and the range of the net
    for( size_t i : ana )
    {
        const NET_STATE_PIN& p = n.pins[i];

        for( bool high : { false, true } )
        {
            const NET_STATE_FACT& lim = high ? p.analogMax : p.analogMin;
            NET_STATE st;
            st.kind = high ? "driven_high" : "driven_low";
            st.name = label( i ) + ( high ? " at the top of its swing" : " at the bottom of its swing" );

            if( !lim.has() )
            {
                st.conditions.push_back( "its swing is not known (its supply is not known)" );
                SRC unknown;
                unknown.pin = p.Key();
                unknown.what = label( i );
                unknown.g = 1.0 / 50;
                out.states.push_back( solve( n, st, { unknown }, { p.Key() } ) );
                continue;
            }

            SRC s;
            s.pin = p.Key();
            s.what = label( i );
            s.v = lim.value;
            s.g = 1.0 / ( p.rout.has() ? p.rout.value : 50 );
            s.driver = true;
            s.sources = { lim.source, p.rout.has() ? p.rout.source : std::string( TYPICAL ) };
            add( st, { s }, { p.Key() } );
        }
    }

    bool hasPassive = !n.passive.empty();

    if( anyAnalog || ( !anyDigital && hasPassive ) )
    {
        NET_STATE st;
        st.kind = "analog_range";
        st.name = "Analog range";
        std::vector<std::string> srcs;
        bool est = false;

        for( const NET_STATE& s : out.states )
        {
            if( s.kind == "contention" || !std::isfinite( s.voltage ) )
                continue;

            st.vmin = std::isfinite( st.vmin ) ? std::min( st.vmin, s.voltage ) : s.voltage;
            st.vmax = std::isfinite( st.vmax ) ? std::max( st.vmax, s.voltage ) : s.voltage;
            est = est || s.estimated;
            addSource( srcs, s.source );
        }

        if( std::isfinite( st.vmin ) )
        {
            st.estimated = est;

            for( size_t i = 0; i < srcs.size(); ++i )
                st.source += ( i ? ", " : "" ) + srcs[i];

            if( std::fabs( st.vmax - st.vmin ) < 1e-9 )
            {
                st.voltage = st.vmin;
                st.conditions.push_back( "fixed by the network: nothing on the net moves it" );
            }

            for( size_t i = 0; i < n.pins.size(); ++i )
            {
                const NET_STATE_PIN& p = n.pins[i];

                if( !p.analog || n.roles[i] == ROLE::ANALOG_OUT || !p.analogMin.has() || !p.analogMax.has() )
                    continue;

                NET_STATE_READING r = readingOf( p, st.vmax, true );

                if( r.reads == "in range" && st.vmin < p.analogMin.value - 1e-9 )
                    r.reads = "out of range";

                st.readings.push_back( r );

                if( isTypical( p.analogMax.source ) )
                    st.estimated = true;
            }

            const NET_STATE_FACT& m = aInput.measured;
            st.matches = m.has() && m.value >= st.vmin - 0.05 && m.value <= st.vmax + 0.05;
            out.states.push_back( st );
        }
        else
        {
            n.notes.push_back( "the analog range is not known: no state of the net has a level" );
        }
    }

    out.role = anyDigital ? "digital" : anyAnalog ? "analog" : hasPassive ? "passive"
               : n.pins.size() <= 1 && n.in->resistors.empty() ? "unconnected" : "passive";

    if( out.states.empty() )
    {
        NET_STATE st;
        st.kind = "unknown";
        st.name = "Nothing on this net sets its level";
        out.states.push_back( solve( n, st, {}, {} ) );
    }

    out.notes.insert( out.notes.end(), n.notes.begin(), n.notes.end() );
    return out;
}


// ---------------------------------------------------------------- JSON

namespace
{

NET_STATE_FACT factFrom( const json& j, const char* aKey )
{
    if( !j.is_object() || !j.contains( aKey ) )
        return {};

    const json& v = j[aKey];

    if( v.is_number() )
        return { v.get<double>(), "given" };

    if( v.is_object() && v.contains( "value" ) && v["value"].is_number() )
        return { v["value"].get<double>(), v.value( "source", std::string( "given" ) ) };

    return {};
}


json factJson( const NET_STATE_FACT& f )
{
    if( !f.has() )
        return nullptr;

    return { { "value", f.value }, { "source", f.source } };
}


json num( double v )
{
    return std::isfinite( v ) ? json( v ) : json( nullptr );
}

const char* const PIN_FACTS[] = { "supply", "voh", "vol", "vih", "vil", "pull_up", "pull_down", "drive", "rout",
                                  "analog_min", "analog_max", "fixed" };

NET_STATE_FACT* pinFact( NET_STATE_PIN& p, const std::string& k )
{
    if( k == "supply" ) return &p.supply;
    if( k == "voh" ) return &p.voh;
    if( k == "vol" ) return &p.vol;
    if( k == "vih" ) return &p.vih;
    if( k == "vil" ) return &p.vil;
    if( k == "pull_up" ) return &p.pullUp;
    if( k == "pull_down" ) return &p.pullDown;
    if( k == "drive" ) return &p.drive;
    if( k == "rout" ) return &p.rout;
    if( k == "analog_min" ) return &p.analogMin;
    if( k == "analog_max" ) return &p.analogMax;
    if( k == "fixed" ) return &p.fixed;
    return nullptr;
}

std::string strOf( const json& j, const char* k )
{
    if( j.is_object() && j.contains( k ) )
    {
        if( j[k].is_string() )
            return j[k].get<std::string>();

        if( j[k].is_number() )
        {
            char buf[32];
            std::snprintf( buf, sizeof( buf ), "%g", j[k].get<double>() );
            return buf;
        }
    }

    return {};
}

double numOf( const json& j, const char* k )
{
    return j.is_object() && j.contains( k ) && j[k].is_number() ? j[k].get<double>() : NAN;
}

} // namespace


NET_STATE_INPUT NET_STATES::InputFromJson( const json& j )
{
    NET_STATE_INPUT in;
    in.net = strOf( j, "net" );
    in.rail = factFrom( j, "rail" );
    in.measured = factFrom( j, "measured" );

    if( j.contains( "pins" ) && j["pins"].is_array() )
    {
        for( const json& pj : j["pins"] )
        {
            NET_STATE_PIN p;
            p.ref = strOf( pj, "ref" );
            p.number = strOf( pj, "number" );
            p.name = strOf( pj, "name" );
            p.type = strOf( pj, "type" );
            p.kind = strOf( pj, "kind" );
            p.gpio = pj.value( "gpio", false );
            p.analog = pj.value( "analog", false );
            p.openDrain = pj.value( "open_drain", false );
            const json& f = pj.contains( "facts" ) ? pj["facts"] : pj;

            for( const char* k : PIN_FACTS )
                *pinFact( p, k ) = factFrom( f, k );

            in.pins.push_back( p );
        }
    }

    if( j.contains( "resistors" ) && j["resistors"].is_array() )
    {
        for( const json& rj : j["resistors"] )
        {
            NET_STATE_RESISTOR r;
            r.ref = strOf( rj, "ref" );
            r.pin = strOf( rj, "pin" );
            r.ohms = numOf( rj, "ohms" );
            r.source = rj.value( "source", std::string( "value" ) );
            r.otherNet = strOf( rj, "other_net" );
            r.otherPin = strOf( rj, "other_pin" );
            r.otherV = factFrom( rj, "other_v" );
            in.resistors.push_back( r );
        }
    }

    if( j.contains( "caps" ) && j["caps"].is_array() )
    {
        for( const json& cj : j["caps"] )
        {
            NET_STATE_CAP c;
            c.ref = strOf( cj, "ref" );
            c.pin = strOf( cj, "pin" );
            c.farads = numOf( cj, "farads" );
            c.otherNet = strOf( cj, "other_net" );
            in.caps.push_back( c );
        }
    }

    if( j.contains( "rails" ) && j["rails"].is_object() )
    {
        for( const auto& [k, v] : j["rails"].items() )
        {
            json w = { { "x", v } };
            NET_STATE_FACT f = factFrom( w, "x" );

            if( f.has() )
                in.rails[k] = f;
        }
    }

    return in;
}


json NET_STATES::ToJson( const NET_STATE_INPUT& aIn )
{
    json pins = json::array(), res = json::array(), caps = json::array(), rails = json::object();

    for( const NET_STATE_PIN& p : aIn.pins )
    {
        json facts = json::object();
        NET_STATE_PIN copy = p;

        for( const char* k : PIN_FACTS )
        {
            if( pinFact( copy, k )->has() )
                facts[k] = factJson( *pinFact( copy, k ) );
        }

        json pj = { { "ref", p.ref }, { "number", p.number }, { "name", p.name }, { "type", p.type },
                    { "kind", p.kind }, { "facts", facts } };

        if( p.gpio ) pj["gpio"] = true;
        if( p.analog ) pj["analog"] = true;
        if( p.openDrain ) pj["open_drain"] = true;

        pins.push_back( pj );
    }

    for( const NET_STATE_RESISTOR& r : aIn.resistors )
    {
        json rj = { { "ref", r.ref }, { "pin", r.pin }, { "ohms", num( r.ohms ) }, { "source", r.source },
                    { "other_net", r.otherNet }, { "other_pin", r.otherPin } };

        if( r.otherV.has() )
            rj["other_v"] = factJson( r.otherV );

        res.push_back( rj );
    }

    for( const NET_STATE_CAP& c : aIn.caps )
        caps.push_back( { { "ref", c.ref }, { "pin", c.pin }, { "farads", num( c.farads ) }, { "other_net", c.otherNet } } );

    for( const auto& [k, f] : aIn.rails )
        rails[k] = factJson( f );

    json j = { { "net", aIn.net }, { "pins", pins }, { "resistors", res }, { "caps", caps }, { "rails", rails } };

    if( aIn.rail.has() )
        j["rail"] = factJson( aIn.rail );

    if( aIn.measured.has() )
        j["measured"] = factJson( aIn.measured );

    return j;
}


json NET_STATES::ToJson( const NET_STATE_RESULT& aResult )
{
    json states = json::array();

    for( const NET_STATE& s : aResult.states )
    {
        json currents = json::array(), readings = json::array();

        for( const NET_STATE_CURRENT& c : s.currents )
        {
            json cj = { { "pin", c.pin }, { "current", c.current } };

            if( !c.note.empty() )
                cj["note"] = c.note;

            currents.push_back( cj );
        }

        for( const NET_STATE_READING& r : s.readings )
        {
            json rj = { { "pin", r.pin }, { "label", r.label }, { "reads", r.reads } };

            if( std::isfinite( r.vil ) ) rj["vil"] = r.vil;
            if( std::isfinite( r.vih ) ) rj["vih"] = r.vih;
            if( !r.source.empty() ) rj["source"] = r.source;

            readings.push_back( rj );
        }

        json sj = { { "name", s.name },       { "kind", s.kind },         { "voltage", num( s.voltage ) },
                    { "currents", currents }, { "readings", readings },   { "conditions", s.conditions },
                    { "estimated", s.estimated }, { "source", s.source } };

        if( std::isfinite( s.vmin ) ) sj["vmin"] = s.vmin;
        if( std::isfinite( s.vmax ) ) sj["vmax"] = s.vmax;
        if( s.matches ) sj["matches"] = true;

        states.push_back( sj );
    }

    return { { "net", aResult.net }, { "role", aResult.role }, { "states", states }, { "notes", aResult.notes } };
}


json NET_STATES::AnalyzeJson( const json& aInput )
{
    if( !aInput.is_object() )
        return { { "error", "the input is not an object" } };

    try
    {
        return ToJson( Analyze( InputFromJson( aInput ) ) );
    }
    catch( const std::exception& e )
    {
        return { { "error", e.what() } };
    }
}
