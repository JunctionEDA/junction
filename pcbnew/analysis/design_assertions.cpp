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

#include "design_assertions.h"

#include <algorithm>
#include <cctype>
#include <cmath>
#include <limits>
#include <map>
#include <memory>
#include <set>

#include <board.h>
#include <connectivity/connectivity_algo.h>
#include <connectivity/connectivity_data.h>
#include <footprint.h>
#include <netclass.h>
#include <netinfo.h>
#include <pad.h>
#include <ratsnest/ratsnest_data.h>

#include "board_physics.h"
#include "constraint_model.h"
#include "ir_drop.h"
#include "si_common.h"
#include "si_topology.h"

using json = nlohmann::json;

namespace ANALYSIS
{

namespace
{

std::string lower( std::string s )
{
    std::transform( s.begin(), s.end(), s.begin(), []( unsigned char c ) { return (char) std::tolower( c ); } );
    return s;
}


/// Case-blind glob with * and ?.
bool glob( const std::string& aPat, const std::string& aText )
{
    const std::string p = lower( aPat ), t = lower( aText );
    size_t            pi = 0, ti = 0, star = std::string::npos, mark = 0;

    while( ti < t.size() )
    {
        if( pi < p.size() && ( p[pi] == '?' || p[pi] == t[ti] ) )
        {
            pi++;
            ti++;
        }
        else if( pi < p.size() && p[pi] == '*' )
        {
            star = pi++;
            mark = ti;
        }
        else if( star != std::string::npos )
        {
            pi = star + 1;
            ti = ++mark;
        }
        else
        {
            return false;
        }
    }

    while( pi < p.size() && p[pi] == '*' )
        pi++;

    return pi == p.size();
}


std::string bare( const std::string& aNet )
{
    return !aNet.empty() && aNet[0] == '/' ? aNet.substr( 1 ) : aNet;
}


std::string num( double v, int aDecimals = 2 )
{
    if( !std::isfinite( v ) )
        return "-";

    double m = std::pow( 10.0, aDecimals );
    double r = std::round( v * m ) / m;
    char   buf[64];
    snprintf( buf, sizeof( buf ), "%.*f", aDecimals, r );
    std::string s = buf;

    if( s.find( '.' ) != std::string::npos )
    {
        while( !s.empty() && s.back() == '0' )
            s.pop_back();

        if( !s.empty() && s.back() == '.' )
            s.pop_back();
    }

    return s == "-0" ? "0" : s;
}


struct TOKEN
{
    std::string text;           ///< lower case
    std::string raw;
    bool        number = false;
    double      value = 0;
    std::string unit;           ///< lower case: "mm", "ohm", "%", "mv", "v", "a"
};


bool isOp( const std::string& t )
{
    return t == "<=" || t == ">=" || t == "<" || t == ">" || t == "=" || t == "+-" || t == "within" || t == "diff" || t == "at"
           || t == "from";
}


/// Split a line into words, ops, and numbers with their units ("<=50mm" is three tokens: "<=", 50 "mm").
std::vector<TOKEN> tokenize( std::string aLine )
{
    // "±" (UTF-8 C2 B1) and "Ω" (CE A9) to ASCII
    for( size_t i; ( i = aLine.find( "\xC2\xB1" ) ) != std::string::npos; )
        aLine.replace( i, 2, " +- " );

    for( size_t i; ( i = aLine.find( "\xCE\xA9" ) ) != std::string::npos; )
        aLine.replace( i, 2, "ohm" );

    for( size_t i; ( i = aLine.find( "\xE2\x89\xA4" ) ) != std::string::npos; )   // ≤
        aLine.replace( i, 3, " <= " );

    for( size_t i; ( i = aLine.find( "\xE2\x89\xA5" ) ) != std::string::npos; )   // ≥
        aLine.replace( i, 3, " >= " );

    std::vector<std::string> words;
    std::string              w;

    for( char c : aLine )
    {
        if( std::isspace( (unsigned char) c ) || c == ',' )
        {
            if( !w.empty() )
                words.push_back( w );

            w.clear();
        }
        else
        {
            w += c;
        }
    }

    if( !w.empty() )
        words.push_back( w );

    std::vector<TOKEN> out;

    for( std::string word : words )
    {
        // a leading op glued to the number: "<=50mm", "+-10%" ("+-" only before a digit, so a net "+-12V" stays whole)
        for( const char* op : { "<=", ">=", "+-", "<", ">", "=" } )
        {
            std::string o = op;

            // an op standing alone is a word of its own ("<=" is not "<" and "=")
            if( word == o )
                break;

            if( word.size() <= o.size() || word.compare( 0, o.size(), o ) != 0 )
                continue;

            char next = word[o.size()];

            if( o != "+-" || std::isdigit( (unsigned char) next ) || next == '.' )
            {
                out.push_back( { o, o, false, 0, {} } );
                word = word.substr( o.size() );
            }

            break;
        }

        TOKEN t;
        t.raw = word;
        t.text = lower( word );

        // a number with an optional unit: 50, 0.15mm, 90ohm, 3%, 1.5A, 50mV
        size_t i = 0;

        if( i < word.size() && ( word[i] == '-' ) )
            i++;

        size_t digits = i;

        while( i < word.size() && ( std::isdigit( (unsigned char) word[i] ) || word[i] == '.' ) )
            i++;

        if( i > digits )
        {
            std::string unit = lower( word.substr( i ) );

            if( unit.empty() || unit == "mm" || unit == "ohm" || unit == "ohms" || unit == "%" || unit == "mv" || unit == "v"
                || unit == "a" || unit == "ma" || unit == "r" )
            {
                try
                {
                    t.value = std::stod( word.substr( 0, i ) );
                    t.number = true;
                    t.unit = unit == "ohms" || unit == "r" ? "ohm" : unit;
                }
                catch( ... )
                {
                }
            }
        }

        out.push_back( t );
    }

    // a unit as a word of its own ("50 mm", "90 ohm", "3 %") goes onto the number before it
    std::vector<TOKEN> merged;

    for( const TOKEN& t : out )
    {
        static const std::set<std::string> units = { "mm", "ohm", "ohms", "%", "mv", "v", "a", "ma" };

        if( !merged.empty() && merged.back().number && merged.back().unit.empty() && units.count( t.text ) )
            merged.back().unit = t.text == "ohms" ? "ohm" : t.text;
        else
            merged.push_back( t );
    }

    return merged;
}


bool compare( double aMeasured, const std::string& aOp, double aValue )
{
    const double eps = 1e-9;

    if( aOp == "<=" )
        return aMeasured <= aValue + eps;

    if( aOp == "<" )
        return aMeasured < aValue;

    if( aOp == ">=" )
        return aMeasured >= aValue - eps;

    if( aOp == ">" )
        return aMeasured > aValue;

    if( aOp == "=" )
        return std::fabs( aMeasured - aValue ) <= 1e-6;

    return aMeasured <= aValue + eps;   // within
}


/// For "<=" the worst is the largest; for ">=" the smallest.
bool worse( double a, double b, const std::string& aOp )
{
    return ( aOp == ">=" || aOp == ">" ) ? a < b : a > b;
}


std::string opText( const std::string& aOp )
{
    return aOp == "within" ? "<=" : aOp;
}


/// The board's nets that the targets name: exact names (with or without "/"), the last part of a hierarchical name,
/// globs, or class:<net class>.  "*" alone is every net with a name.
std::vector<std::string> matchNets( const BOARD* aBoard, const std::vector<std::string>& aTargets )
{
    std::vector<std::string> out;
    std::set<std::string>    seen;

    for( NETINFO_ITEM* ni : aBoard->GetNetInfo() )
    {
        if( !ni || ni->GetNetCode() <= 0 )
            continue;

        const std::string name = ni->GetNetname().ToStdString( wxConvUTF8 );

        if( name.empty() )
            continue;

        const std::string b = bare( name );
        const size_t      slash = b.rfind( '/' );
        const std::string leaf = slash == std::string::npos ? b : b.substr( slash + 1 );
        bool              hit = false;

        for( const std::string& t : aTargets )
        {
            if( t.rfind( "class:", 0 ) == 0 )
            {
                const NETCLASS* nc = ni->GetNetClass();

                if( nc && glob( t.substr( 6 ), nc->GetName().ToStdString( wxConvUTF8 ) ) )
                    hit = true;
            }
            else if( glob( t, name ) || glob( t, b ) || glob( t, leaf ) )
            {
                hit = true;
            }
        }

        if( hit && seen.insert( name ).second )
            out.push_back( name );
    }

    std::sort( out.begin(), out.end() );
    return out;
}


ASSERTION_RESULT failed( const ASSERTION& a, const std::string& aWhy )
{
    ASSERTION_RESULT r;
    r.ass = a;
    r.pass = false;
    r.detail = aWhy;
    return r;
}


std::string unitOf( const ASSERTION& a )
{
    if( a.check == "impedance" )
        return "ohm";

    if( a.check == "ir_drop" )
        return a.percent ? "%" : "mV";

    if( a.check == "vias" || a.check == "routed" )
        return "";

    return "mm";
}


std::string limitText( const ASSERTION& a )
{
    const std::string u = unitOf( a );
    const std::string sp = u.empty() || u == "%" ? "" : " ";

    if( a.check == "routed" )
        return "0 open";

    if( a.check == "impedance" )
        return num( a.value ) + " ohm +-" + num( a.tol ) + "%";

    return opText( a.op ) + " " + num( a.value ) + sp + u;
}


void addPer( ASSERTION_RESULT& r, const std::string& aName, double aValue, bool aPass )
{
    if( r.per.size() < 60 )
        r.per.push_back( { { "name", aName }, { "value", std::isfinite( aValue ) ? json( std::round( aValue * 1000 ) / 1000 ) : json() }, { "pass", aPass } } );
}

} // namespace


std::optional<ASSERTION> ParseAssertion( const std::string& aLine, std::string& aError )
{
    std::vector<TOKEN> tk = tokenize( aLine );
    ASSERTION          a;
    a.line = aLine;

    if( tk.empty() )
    {
        aError = "The line is empty.";
        return std::nullopt;
    }

    a.check = tk[0].text;

    if( a.check == "max_length" || a.check == "length_max" )
        a.check = "length";

    if( a.check == "skew" || a.check == "length_match" )
        a.check = "match";

    if( a.check == "z" || a.check == "z0" )
        a.check = "impedance";

    if( a.check == "decoupling" || a.check == "decaps" )
        a.check = "decap";

    if( a.check == "irdrop" || a.check == "ir" )
        a.check = "ir_drop";

    if( a.check == "via" )
        a.check = "vias";

    static const std::set<std::string> checks = { "length", "match", "impedance", "decap", "ir_drop", "vias", "width", "routed", "distance" };

    if( !checks.count( a.check ) )
    {
        aError = "\"" + tk[0].raw + "\" is not a check: length, match, impedance, decap, ir_drop, vias, width, routed or distance.";
        return std::nullopt;
    }

    size_t i = 1;

    // the targets: words up to the first op (impedance: up to its number)
    auto isValue = [&]( size_t k )
    {
        return a.check == "impedance" && tk[k].number && ( tk[k].unit == "ohm" || tk[k].unit.empty() );
    };

    while( i < tk.size() && !isOp( tk[i].text ) && !isValue( i ) )
        a.targets.push_back( tk[i++].raw );

    if( a.targets.empty() )
    {
        aError = a.check == "decap" || a.check == "distance" ? "Name the parts (U1, U*)." : "Name the nets (USB_DP, DDR_DQ*, class:HighSpeed, or * for all).";
        return std::nullopt;
    }

    auto needNumber = [&]( const char* aWhat ) -> bool
    {
        if( i >= tk.size() || !tk[i].number )
        {
            aError = std::string( "A number is missing: " ) + aWhat + ".";
            return false;
        }

        return true;
    };

    if( a.check == "routed" )
    {
        if( i < tk.size() )
        {
            aError = "routed takes only nets (routed * or routed USB_*).";
            return std::nullopt;
        }

        return a;
    }

    if( a.check == "distance" && a.targets.size() != 2 )
    {
        aError = "distance takes two parts: distance Y1 U1 <= 5 mm.";
        return std::nullopt;
    }

    if( a.check == "impedance" )
    {
        if( i < tk.size() && tk[i].text == "diff" )
        {
            a.diff = true;
            i++;
        }

        if( !needNumber( "the impedance in ohm (impedance RF 50 ohm +-10%)" ) )
            return std::nullopt;

        a.value = tk[i++].value;
        a.op = "+-";
        a.tol = 10;

        if( i < tk.size() && tk[i].text == "+-" )
        {
            i++;

            if( !needNumber( "the tolerance in percent (+-10%)" ) )
                return std::nullopt;

            a.tol = tk[i].value;

            if( tk[i].unit == "ohm" )
                a.tol = a.value > 0 ? tk[i].value / a.value * 100 : 0;

            i++;
        }
    }
    else if( a.check == "match" || a.check == "decap" )
    {
        if( i >= tk.size() || ( tk[i].text != "within" && tk[i].text != "<=" && tk[i].text != "<" ) )
        {
            aError = a.check == "match" ? "match takes within: match DDR_DQ* within 0.5 mm." : "decap takes within: decap U1 within 2 mm.";
            return std::nullopt;
        }

        a.op = "within";
        i++;

        if( !needNumber( "the distance in mm" ) )
            return std::nullopt;

        a.value = tk[i++].value;
    }
    else
    {
        if( i >= tk.size() || ( tk[i].text != "<=" && tk[i].text != ">=" && tk[i].text != "<" && tk[i].text != ">" && tk[i].text != "=" ) )
        {
            aError = "A comparison is missing (<=, >=, <, >).";
            return std::nullopt;
        }

        a.op = tk[i++].text;

        if( !needNumber( "the limit" ) )
            return std::nullopt;

        a.value = tk[i].value;

        if( a.check == "ir_drop" )
        {
            const std::string u = tk[i].unit;

            if( u == "%" )
                a.percent = true;
            else if( u == "mv" )
                a.percent = false;
            else if( u == "v" )
            {
                a.percent = false;
                a.value *= 1000;
            }
            else
            {
                aError = "ir_drop's limit is in % or mV (ir_drop +3V3 <= 3 %).";
                return std::nullopt;
            }
        }

        i++;

        if( a.check == "ir_drop" )
        {
            while( i < tk.size() )
            {
                if( tk[i].text == "at" && i + 1 < tk.size() && tk[i + 1].number )
                {
                    a.amps = tk[i + 1].unit == "ma" ? tk[i + 1].value / 1000 : tk[i + 1].value;
                    i += 2;
                }
                else if( tk[i].text == "from" && i + 1 < tk.size() )
                {
                    i++;

                    while( i < tk.size() && !isOp( tk[i].text ) )
                        a.from.push_back( tk[i++].raw );
                }
                else
                {
                    break;
                }
            }
        }
    }

    if( i < tk.size() )
    {
        aError = "\"" + tk[i].raw + "\" is left over.";
        return std::nullopt;
    }

    return a;
}


ASSERTION_RESULT RunAssertion( const BOARD* aBoard, const ASSERTION& a )
{
    ASSERTION_RESULT r;
    r.ass = a;
    r.unit = unitOf( a );
    r.limit = limitText( a );
    BOARD* board = const_cast<BOARD*>( aBoard );

    auto setWorstAt = [&]( double x, double y )
    {
        r.x = std::round( x * 1000 ) / 1000;
        r.y = std::round( y * 1000 ) / 1000;
    };

    if( a.check == "decap" || a.check == "distance" )
    {
        std::unique_ptr<PHYSICS> phys = ReadBoard( aBoard );

        if( a.check == "distance" )
        {
            const PHYS_FP* fa = nullptr;
            const PHYS_FP* fb = nullptr;

            for( const PHYS_FP& f : phys->footprints )
            {
                if( lower( f.ref ) == lower( a.targets[0] ) )
                    fa = &f;

                if( lower( f.ref ) == lower( a.targets[1] ) )
                    fb = &f;
            }

            if( !fa || !fb )
                return failed( a, "There is no part " + ( fa ? a.targets[1] : a.targets[0] ) + " on the board." );

            double d = std::hypot( fa->x - fb->x, fa->y - fb->y );
            r.measured = d;
            r.pass = compare( d, a.op, a.value );
            r.detail = fa->ref + " to " + fb->ref + ": " + num( d ) + " mm";
            setWorstAt( ( fa->x + fb->x ) / 2, ( fa->y + fb->y ) / 2 );

            for( const FOOTPRINT* fp : aBoard->Footprints() )
            {
                std::string ref = fp->GetReference().ToStdString( wxConvUTF8 );

                if( ref == fa->ref || ref == fb->ref )
                    r.ids.push_back( fp->m_Uuid.AsStdString() );
            }

            return r;
        }

        // decap: every supply pin of the chips has a capacitor to ground within the distance
        auto isCap = [&]( const PHYS_FP& f )
        {
            std::string ref = lower( f.ref );
            int         netted = 0;

            for( int p : f.pads )
                if( !phys->pads[p].net.empty() )
                    netted++;

            return ref.size() > 1 && ref[0] == 'c' && std::isdigit( (unsigned char) ref[1] ) && netted == 2;
        };

        int    chips = 0, pins = 0, bad = 0;
        double worst = -1;

        for( const PHYS_FP& f : phys->footprints )
        {
            bool mine = false;

            for( const std::string& t : a.targets )
                if( glob( t, f.ref ) )
                    mine = true;

            if( !mine || isCap( f ) )
                continue;

            chips++;

            for( int pi : f.pads )
            {
                const PHYS_PAD& pad = phys->pads[pi];

                if( pad.net.empty() || IsGround( pad.net ) || !IsSupply( pad.net ) )
                    continue;

                pins++;
                double best = std::numeric_limits<double>::infinity();
                std::string bestCap;

                for( const PHYS_FP& c : phys->footprints )
                {
                    if( !isCap( c ) )
                        continue;

                    const PHYS_PAD* on = nullptr;
                    bool            gnd = false;

                    for( int ci : c.pads )
                    {
                        const PHYS_PAD& cp = phys->pads[ci];

                        if( cp.net == pad.net )
                            on = &cp;
                        else if( IsGround( cp.net ) )
                            gnd = true;
                    }

                    if( !on || !gnd )
                        continue;

                    double d = std::hypot( on->x - pad.x, on->y - pad.y );

                    if( d < best )
                    {
                        best = d;
                        bestCap = c.ref;
                    }
                }

                bool ok = best <= a.value + 1e-9;
                addPer( r, pad.Name( *phys ) + " " + bare( pad.net ) + ( bestCap.empty() ? " (no capacitor)" : " -> " + bestCap ), best, ok );

                if( !ok )
                {
                    bad++;

                    // the chip of a pin without its capacitor, once
                    const FOOTPRINT* chip = pad.pad ? pad.pad->GetParentFootprint() : nullptr;
                    std::string      id = chip ? chip->m_Uuid.AsStdString() : std::string();

                    if( !id.empty() && std::find( r.ids.begin(), r.ids.end(), id ) == r.ids.end() )
                        r.ids.push_back( id );
                }

                if( best > worst )
                {
                    worst = best;
                    setWorstAt( pad.x, pad.y );
                    r.detail = pad.Name( *phys ) + " (" + bare( pad.net ) + ")"
                               + ( bestCap.empty() ? ": no capacitor to ground on this net" : ": nearest capacitor " + bestCap + " at " + num( best ) + " mm" );
                }
            }
        }

        if( !chips )
            return failed( a, "No part matches " + a.targets[0] + "." );

        if( !pins )
            return failed( a, "The parts have no supply pins (nets named like VCC, +3V3, VDD)." );

        r.measured = std::isfinite( worst ) ? std::optional<double>( worst ) : std::nullopt;
        r.pass = bad == 0;

        if( r.pass )
            r.detail = std::to_string( pins ) + " supply pins, each with a capacitor within " + num( a.value ) + " mm (worst " + num( worst ) + " mm)";

        return r;
    }

    std::vector<std::string> nets = matchNets( aBoard, a.targets );

    if( nets.empty() )
        return failed( a, "No net matches " + a.targets[0] + ( a.targets.size() > 1 ? " ..." : "" ) + "." );

    if( a.check == "routed" )
    {
        std::shared_ptr<CONNECTIVITY_DATA> conn = board->GetConnectivity();
        int                                open = 0;
        std::string                        firstNet;

        for( const std::string& n : nets )
        {
            NETINFO_ITEM* ni = aBoard->FindNet( wxString::FromUTF8( n ) );
            RN_NET*       rn = ni && conn ? conn->GetRatsnestForNet( ni->GetNetCode() ) : nullptr;
            int           here = 0;

            if( !rn )
                continue;

            for( const CN_EDGE& e : rn->GetEdges() )
            {
                if( !e.GetSourceNode() || !e.GetTargetNode() )
                    continue;

                if( !here && !r.x )
                {
                    VECTOR2I s = e.GetSourcePos();
                    setWorstAt( s.x / 1e6, s.y / 1e6 );
                }

                here++;
            }

            if( here )
            {
                addPer( r, bare( n ), here, false );

                if( firstNet.empty() )
                    firstNet = bare( n );
            }

            open += here;
        }

        r.measured = open;
        r.pass = open == 0;
        r.detail = open ? std::to_string( open ) + " connection" + ( open == 1 ? "" : "s" ) + " open, first on " + firstNet
                        : "All " + std::to_string( nets.size() ) + " net" + ( nets.size() == 1 ? "" : "s" ) + " routed";
        return r;
    }

    if( a.check == "length" || a.check == "match" || a.check == "vias" )
    {
        std::set<std::string> only( nets.begin(), nets.end() );
        CM::ACTUALS           act = CM::BoardActuals( board, &only );
        double                lo = std::numeric_limits<double>::infinity(), hi = -1, worstV = NAN;
        std::string           loNet, hiNet, worstNet, unrouted;

        for( const std::string& n : nets )
        {
            CM::ACTUAL v = act.Net( n );

            if( a.check != "vias" && !v.routed )
            {
                if( unrouted.empty() )
                    unrouted = bare( n );

                addPer( r, bare( n ), NAN, false );
                continue;
            }

            double val = a.check == "vias" ? v.vias : v.length;

            if( a.check == "match" )
            {
                if( val < lo )
                {
                    lo = val;
                    loNet = bare( n );
                }

                if( val > hi )
                {
                    hi = val;
                    hiNet = bare( n );
                }

                addPer( r, bare( n ), val, true );
            }
            else
            {
                bool ok = compare( val, a.op, a.value );
                addPer( r, bare( n ), val, ok );

                if( std::isnan( worstV ) || worse( val, worstV, a.op ) )
                {
                    worstV = val;
                    worstNet = bare( n );
                }
            }

            if( r.ids.size() < 300 )
            {
                for( BOARD_CONNECTED_ITEM* it : v.items )
                    if( r.ids.size() < 300 )
                        r.ids.push_back( it->m_Uuid.AsStdString() );
            }
        }

        if( !unrouted.empty() )
        {
            r.pass = false;
            r.detail = unrouted + " is not routed yet";

            if( a.check == "length" && !std::isnan( worstV ) )
                r.measured = worstV;

            return r;
        }

        if( a.check == "match" )
        {
            double spread = nets.size() > 1 ? hi - lo : 0;
            r.measured = spread;
            r.pass = spread <= a.value + 1e-9;
            r.detail = nets.size() > 1 ? "Longest " + hiNet + " " + num( hi ) + " mm, shortest " + loNet + " " + num( lo ) + " mm"
                                       : "Only one net matches";

            for( json& p : r.per )
                p["pass"] = r.pass;

            return r;
        }

        r.measured = worstV;
        r.pass = true;

        for( const json& p : r.per )
            if( !p["pass"].get<bool>() )
                r.pass = false;

        r.detail = "Worst " + worstNet + ": " + num( worstV ) + ( a.check == "vias" ? " vias" : " mm" ) + " (" + std::to_string( nets.size() ) + " net"
                   + ( nets.size() == 1 ? ")" : "s)" );
        return r;
    }

    std::unique_ptr<PHYSICS> phys = ReadBoard( aBoard );
    std::set<std::string>    netSet( nets.begin(), nets.end() );

    if( a.check == "width" )
    {
        std::map<std::string, double> narrow;
        std::map<std::string, PT>     at;

        for( const PHYS_TRACK& t : phys->tracks )
        {
            if( !netSet.count( t.net ) )
                continue;

            auto it = narrow.find( t.net );

            if( it == narrow.end() || t.w < it->second )
            {
                narrow[t.net] = t.w;
                at[t.net] = t.At( 0.5 );
            }
        }

        double      worstV = NAN;
        std::string worstNet;
        r.pass = true;

        for( const std::string& n : nets )
        {
            auto it = narrow.find( n );

            if( it == narrow.end() )
            {
                addPer( r, bare( n ), NAN, false );
                r.pass = false;

                if( worstNet.empty() )
                    r.detail = bare( n ) + " has no tracks yet";

                continue;
            }

            bool ok = compare( it->second, a.op, a.value );
            addPer( r, bare( n ), it->second, ok );
            r.pass = r.pass && ok;

            if( std::isnan( worstV ) || worse( it->second, worstV, a.op ) )
            {
                worstV = it->second;
                worstNet = bare( n );
                setWorstAt( at[n].x, at[n].y );
            }
        }

        if( !std::isnan( worstV ) )
        {
            r.measured = worstV;

            if( r.detail.empty() )
                r.detail = "Narrowest on " + worstNet + ": " + num( worstV, 3 ) + " mm";
        }

        return r;
    }

    if( a.check == "impedance" )
    {
        STACKUP     stack = StackupOf( *phys );
        double      worstDev = -1, worstZ = NAN, checkedLen = 0, uncoupledLen = 0;
        std::string worstNet;
        std::map<std::string, std::pair<double, double>> perNet;   // net -> (sum Z * len, len)

        for( const PHYS_TRACK& t : phys->tracks )
        {
            if( !netSet.count( t.net ) )
                continue;

            double len = t.Length();

            if( len < 0.5 || t.li < 0 || t.li >= (int) phys->copper.size() )
                continue;

            std::optional<TRACE> tr = TraceOn( stack, phys->copper[t.li].name );

            if( !tr )
                continue;

            double z;
            PT     mid = t.At( 0.5 );

            if( a.diff )
            {
                std::string partner = PartnerNet( *phys, t.net );
                double      gap = std::numeric_limits<double>::infinity();

                for( const PHYS_TRACK& o : phys->tracks )
                {
                    if( o.net != partner || o.li != t.li || partner.empty() )
                        continue;

                    double d = DistToTrack( o, mid.x, mid.y ) - t.w / 2 - o.w / 2;
                    gap = std::min( gap, d );
                }

                if( !std::isfinite( gap ) || gap > 5 * t.w || gap <= 0 )
                {
                    uncoupledLen += len;
                    continue;
                }

                z = Zdiff( *tr, t.w, gap );
            }
            else
            {
                z = Z0( *tr, t.w );
            }

            if( !std::isfinite( z ) )
                continue;

            checkedLen += len;
            perNet[t.net].first += z * len;
            perNet[t.net].second += len;
            double dev = std::fabs( z - a.value ) / a.value * 100;

            if( dev > worstDev )
            {
                worstDev = dev;
                worstZ = z;
                worstNet = bare( t.net );
                setWorstAt( mid.x, mid.y );
            }
        }

        if( checkedLen <= 0 )
            return failed( a, uncoupledLen > 0 ? "The pair's tracks do not run side by side anywhere."
                                               : "Those nets have no tracks to measure yet." );

        for( const auto& [n, s] : perNet )
        {
            double z = s.first / s.second;
            addPer( r, bare( n ), z, std::fabs( z - a.value ) / a.value * 100 <= a.tol + 1e-9 );
        }

        r.measured = worstZ;
        r.pass = worstDev <= a.tol + 1e-9;
        r.detail = "Worst " + num( worstZ, 1 ) + " ohm on " + worstNet + " (" + num( worstDev, 1 ) + "% off), stackup " + ( stack.assumed ? "assumed" : "from Board Setup" );

        if( uncoupledLen > 0 )
            r.detail += "; " + num( uncoupledLen, 1 ) + " mm not side by side was left out";

        return r;
    }

    if( a.check == "ir_drop" )
    {
        if( nets.size() != 1 )
            return failed( a, "ir_drop takes one supply net (" + std::to_string( nets.size() ) + " match)." );

        IR_OPTIONS o;
        o.net = nets[0];
        o.source = a.from;

        if( a.amps )
            o.current = *a.amps;

        IR_RESULT       ir = IrDrop( *phys, o );
        const IR_LOAD*  w = ir.Worst();

        if( !w )
            return failed( a, "No load on " + bare( nets[0] ) + " to measure the drop at." );

        double v = a.percent ? w->dropPct : w->dropMv;

        for( const IR_LOAD& l : ir.loads )
        {
            double lv = a.percent ? l.dropPct : l.dropMv;
            addPer( r, l.pad.empty() ? l.ref : l.pad, lv, compare( lv, a.op, a.value ) );
        }

        r.measured = v;
        r.pass = compare( v, a.op, a.value );
        setWorstAt( w->at.x, w->at.y );
        r.detail = "Worst at " + ( w->pad.empty() ? w->ref : w->pad ) + ": " + num( w->dropMv, 1 ) + " mV (" + num( w->dropPct, 2 ) + "%) at "
                   + num( ir.current, 2 ) + " A from " + ( ir.source.empty() ? std::string( "?" ) : ir.source[0] );
        return r;
    }

    return failed( a, "Unknown check " + a.check + "." );
}


std::string AssertionResultText( const ASSERTION_RESULT& r )
{
    std::string t = std::string( r.pass ? "PASS " : "FAIL " ) + r.ass.line;

    if( r.measured )
        t += ": " + num( *r.measured ) + ( r.unit.empty() ? "" : ( r.unit == "%" ? "%" : " " + r.unit ) );

    if( !r.detail.empty() )
        t += " - " + r.detail;

    return t;
}


json AssertionResultJson( const ASSERTION_RESULT& r )
{
    json o = { { "line", r.ass.line }, { "check", r.ass.check }, { "pass", r.pass }, { "limit", r.limit }, { "unit", r.unit }, { "detail", r.detail } };

    if( r.measured && std::isfinite( *r.measured ) )
        o["measured"] = std::round( *r.measured * 1000 ) / 1000;

    if( r.x && r.y )
        o["at"] = { *r.x, *r.y };

    if( !r.ids.empty() )
        o["ids"] = r.ids;

    if( !r.per.empty() )
        o["per"] = r.per;

    return o;
}


json DesignAssertionsJson( const BOARD* aBoard, const json& aRequest )
{
    auto linesOf = []( const std::string& aText )
    {
        std::vector<std::string> out;
        size_t                   s = 0;

        while( s <= aText.size() )
        {
            size_t      e = aText.find_first_of( "\n;", s );
            std::string l = aText.substr( s, e == std::string::npos ? std::string::npos : e - s );

            while( !l.empty() && std::isspace( (unsigned char) l.back() ) )
                l.pop_back();

            size_t b = 0;

            while( b < l.size() && std::isspace( (unsigned char) l[b] ) )
                b++;

            l = l.substr( b );

            if( !l.empty() && l[0] != '#' )
                out.push_back( l );

            if( e == std::string::npos )
                break;

            s = e + 1;
        }

        return out;
    };

    if( aRequest.contains( "parse" ) && aRequest["parse"].is_string() )
    {
        json lines = json::array(), errors = json::array();

        for( const std::string& l : linesOf( aRequest["parse"].get<std::string>() ) )
        {
            std::string             err;
            std::optional<ASSERTION> a = ParseAssertion( l, err );

            if( !a )
            {
                errors.push_back( { { "line", l }, { "message", err } } );
                continue;
            }

            json o = { { "line", l }, { "check", a->check }, { "targets", a->targets }, { "limit", limitText( *a ) } };
            lines.push_back( o );
        }

        return { { "lines", lines }, { "errors", errors } };
    }

    if( !aRequest.contains( "assertions" ) || !aRequest["assertions"].is_array() )
        throw ANALYSIS_ERROR( "assertions is a list of {id, text}, or parse is the text to read." );

    json results = json::array();
    int  passed = 0, failedN = 0;

    for( const json& item : aRequest["assertions"] )
    {
        json        id = item.contains( "id" ) ? item["id"] : json();
        std::string text = item.value( "text", std::string() );
        json        lines = json::array();
        bool        pass = true;

        for( const std::string& l : linesOf( text ) )
        {
            std::string             err;
            std::optional<ASSERTION> a = ParseAssertion( l, err );
            ASSERTION_RESULT        res;

            if( !a )
            {
                ASSERTION bad;
                bad.line = l;
                bad.check = "?";
                res = failed( bad, err );
            }
            else
            {
                try
                {
                    res = RunAssertion( aBoard, *a );
                }
                catch( const ANALYSIS_ERROR& e )
                {
                    res = failed( *a, e.what() );
                }
            }

            pass = pass && res.pass;
            lines.push_back( AssertionResultJson( res ) );
        }

        if( lines.empty() )
            continue;

        ( pass ? passed : failedN )++;
        json o = { { "pass", pass }, { "lines", lines } };

        if( !id.is_null() )
            o["id"] = id;

        if( item.contains( "key" ) )
            o["key"] = item["key"];

        results.push_back( o );
    }

    return { { "results", results }, { "passed", passed }, { "failed", failedN } };
}

} // namespace ANALYSIS
