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

#include "constraint_model.h"

#include <algorithm>
#include <charconv>
#include <cmath>
#include <regex>
#include <set>

#include <board.h>
#include <board_design_settings.h>
#include <project/net_settings.h>
#include <board_stackup_manager/board_stackup.h>
#include <drc/drc_chain_topology.h>
#include <drc/drc_engine.h>
#include <footprint.h>
#include <length_delay_calculation/length_delay_calculation.h>
#include <net_chain_bridging.h>
#include <netclass.h>
#include <netinfo.h>
#include <pad.h>
#include <pcb_track.h>

using json = nlohmann::json;
using ojson = nlohmann::ordered_json;

namespace ANALYSIS
{
namespace CM
{

const char* const BEGIN =
        "# --- Junction constraint manager: begin (written by Constraint Manager; edit there, not here) ---";
const char* const END = "# --- Junction constraint manager: end ---";
static const std::string CM_JSON = "# cm-model ";
const double             VIA_PLATING_MM = 0.025;

namespace
{

std::string u8( const wxString& s )
{
    return std::string( s.ToUTF8() );
}

bool finite( const std::optional<double>& v )
{
    return v && std::isfinite( *v );
}

std::optional<double> numOf( const json& j, const char* aKey )
{
    auto it = j.find( aKey );

    if( it == j.end() || !it->is_number() )
        return std::nullopt;

    double v = it->get<double>();
    return std::isfinite( v ) ? std::optional<double>( v ) : std::nullopt;
}

std::optional<MOM> momOf( const json& j, const char* aKey )
{
    auto it = j.find( aKey );

    if( it == j.end() || !it->is_object() )
        return std::nullopt;

    MOM m;
    m.min = numOf( *it, "min" );
    m.opt = numOf( *it, "opt" );
    m.max = numOf( *it, "max" );
    return m;
}

std::string strOf( const json& j, const char* aKey )
{
    auto it = j.find( aKey );
    return it != j.end() && it->is_string() ? it->get<std::string>() : std::string();
}

/// A JSON number as JSON.stringify writes it: integral values without a fraction.
ojson jnum( double v )
{
    if( std::fabs( v ) < 9e15 && v == std::floor( v ) )
        return ojson( static_cast<int64_t>( v ) );

    return ojson( v );
}

ojson momJson( const MOM& m )
{
    ojson o = ojson::object();

    if( finite( m.min ) )
        o["min"] = jnum( *m.min );

    if( finite( m.opt ) )
        o["opt"] = jnum( *m.opt );

    if( finite( m.max ) )
        o["max"] = jnum( *m.max );

    return o;
}

bool momSet( const std::optional<MOM>& m )
{
    return m && ( finite( m->min ) || finite( m->opt ) || finite( m->max ) );
}

std::string trimEnd( std::string s )
{
    while( !s.empty() && std::isspace( (unsigned char) s.back() ) )
        s.pop_back();

    return s;
}

/// The rule text's quoted string escapes (q in the TS: inside a condition, itself inside a string).
std::string q( const std::string& s )
{
    std::string o;

    for( char c : s )
    {
        if( c == '\\' )
            o += "\\\\";
        else if( c == '\'' )
            o += "\\'";
        else if( c == '"' )
            o += "\\\"";
        else
            o += c;
    }

    return o;
}

std::string rn( const std::string& s )
{
    std::string o;

    for( char c : s )
    {
        if( c == '\\' )
            o += "\\\\";
        else if( c == '"' )
            o += "\\\"";
        else
            o += c;
    }

    return o;
}

std::string num( double v )
{
    return JsNum( std::round( v * 1e6 ) / 1e6 );
}

std::string val( double v, const std::string& aUnit = "mm" )
{
    return num( v ) + aUnit;
}

std::string momText( const MOM& m, const std::string& aUnit = "mm" )
{
    std::vector<std::string> p;

    if( finite( m.min ) )
        p.push_back( "(min " + val( *m.min, aUnit ) + ")" );

    if( finite( m.opt ) )
        p.push_back( "(opt " + val( *m.opt, aUnit ) + ")" );

    if( finite( m.max ) )
        p.push_back( "(max " + val( *m.max, aUnit ) + ")" );

    std::string out;

    for( size_t i = 0; i < p.size(); ++i )
        out += ( i ? " " : "" ) + p[i];

    return out;
}

int kindOrder( const std::string& k )
{
    return k == "class" ? 0 : k == "chain" ? 1 : k == "pair" ? 2 : 3;
}

std::vector<std::string> memberNets( const MEMBER& m )
{
    if( m.kind == "pair" )
    {
        PAIR p = PairKey( m.name );
        return { p.P, p.N };
    }

    return { m.name };
}

std::string objectCondition( const std::string& aKind, const std::string& aName )
{
    if( aKind == "net" )
        return "A.NetName == '" + q( aName ) + "'";

    if( aKind == "class" )
        return "A.hasNetclass('" + q( aName ) + "')";

    if( aKind == "chain" )
        return "A.inNetChain('" + q( aName ) + "')";

    PAIR p = PairKey( aName );
    return "A.NetName == '" + q( p.P ) + "' || A.NetName == '" + q( p.N ) + "'";
}

std::string fmt3( double v )
{
    return JsNum( std::round( v * 1000 ) / 1000 );
}

} // namespace


std::string JsNum( double v )
{
    if( !std::isfinite( v ) )
        return std::isnan( v ) ? "NaN" : v > 0 ? "Infinity" : "-Infinity";

    if( v == 0 )
        return "0";

    char buf[64];
    double a = std::fabs( v );
    auto   fmt = ( a >= 1e-6 && a < 1e21 ) ? std::chars_format::fixed : std::chars_format::scientific;
    auto   res = std::to_chars( buf, buf + sizeof( buf ), v, fmt );
    std::string s( buf, res.ptr );

    if( fmt == std::chars_format::scientific )
    {
        // 1e-07 -> 1e-7
        size_t e = s.find( 'e' );

        if( e != std::string::npos )
        {
            std::string mant = s.substr( 0, e ), ex = s.substr( e + 1 );
            char        sign = ex[0] == '-' ? '-' : '+';
            size_t      k = ( ex[0] == '-' || ex[0] == '+' ) ? 1 : 0;

            while( k + 1 < ex.size() && ex[k] == '0' )
                ++k;

            s = mant + "e" + sign + ex.substr( k );
        }
    }

    return s;
}


// ---------------------------------------------------------------- JSON

MODEL ModelFromJson( const json& j )
{
    MODEL m;

    if( !j.is_object() )
        return m;

    if( j.contains( "objects" ) && j["objects"].is_array() )
    {
        for( const json& o : j["objects"] )
        {
            if( !o.is_object() || strOf( o, "name" ).empty() || strOf( o, "kind" ).empty() )
                continue;

            OBJECT c;
            c.kind = strOf( o, "kind" );
            c.name = strOf( o, "name" );
            c.width = momOf( o, "width" );
            c.gap = momOf( o, "gap" );
            c.length = momOf( o, "length" );
            c.clearance = numOf( o, "clearance" );
            c.viaDiameter = numOf( o, "viaDiameter" );
            c.viaDrill = numOf( o, "viaDrill" );
            c.uncoupled = numOf( o, "uncoupled" );
            c.viaCount = numOf( o, "viaCount" );
            c.stub = numOf( o, "stub" );
            c.phase = numOf( o, "phase" );
            c.current = numOf( o, "current" );
            c.tempRise = numOf( o, "tempRise" );
            c.lengthUnit = strOf( o, "lengthUnit" ) == "ps" ? "ps" : "mm";
            c.phaseUnit = strOf( o, "phaseUnit" ) == "ps" ? "ps" : "mm";
            m.objects.push_back( c );
        }
    }

    if( j.contains( "groups" ) && j["groups"].is_array() )
    {
        for( const json& g : j["groups"] )
        {
            if( !g.is_object() || strOf( g, "name" ).empty() )
                continue;

            GROUP c;
            c.name = strOf( g, "name" );

            if( g.contains( "members" ) && g["members"].is_array() )
            {
                for( const json& x : g["members"] )
                {
                    if( x.is_object() )
                        c.members.push_back( { strOf( x, "kind" ), strOf( x, "name" ) } );
                }
            }

            c.tolerance = numOf( g, "tolerance" ).value_or( 0 );
            c.unit = strOf( g, "unit" ) == "ps" ? "ps" : "mm";

            if( g.contains( "target" ) && g["target"].is_object() )
            {
                const json& t = g["target"];
                c.targetKind = strOf( t, "kind" );
                c.targetName = strOf( t, "name" );
                c.targetValue = numOf( t, "value" ).value_or( 0 );

                if( c.targetKind == "value" && !numOf( t, "value" ) )
                    c.targetKind.clear();
            }

            m.groups.push_back( c );
        }
    }

    return m;
}


static ojson orderedModel( const MODEL& aModel )
{
    // ordered_json: the keys in pruneModel's order, so the text is JSON.stringify's
    ojson out;
    out["v"] = 1;
    ojson objs = ojson::array();

    for( const OBJECT& o : aModel.objects )
    {
        ojson c;
        c["kind"] = o.kind;
        c["name"] = o.name;

        if( momSet( o.width ) )
            c["width"] = momJson( *o.width );

        if( finite( o.clearance ) )
            c["clearance"] = jnum( *o.clearance );

        if( finite( o.viaDiameter ) )
            c["viaDiameter"] = jnum( *o.viaDiameter );

        if( finite( o.viaDrill ) )
            c["viaDrill"] = jnum( *o.viaDrill );

        if( momSet( o.gap ) )
            c["gap"] = momJson( *o.gap );

        if( finite( o.uncoupled ) )
            c["uncoupled"] = jnum( *o.uncoupled );

        if( momSet( o.length ) )
        {
            c["length"] = momJson( *o.length );
            c["lengthUnit"] = o.lengthUnit;
        }

        if( finite( o.viaCount ) )
            c["viaCount"] = jnum( *o.viaCount );

        if( finite( o.stub ) )
            c["stub"] = jnum( *o.stub );

        if( finite( o.phase ) )
        {
            c["phase"] = jnum( *o.phase );
            c["phaseUnit"] = o.phaseUnit;
        }

        if( finite( o.current ) )
        {
            c["current"] = jnum( *o.current );

            if( finite( o.tempRise ) )
                c["tempRise"] = jnum( *o.tempRise );
        }

        objs.push_back( c );
    }

    out["objects"] = objs;
    ojson groups = ojson::array();

    for( const GROUP& g : aModel.groups )
    {
        ojson c;
        c["name"] = g.name;
        ojson members = ojson::array();

        for( const MEMBER& x : g.members )
            members.push_back( ojson{ { "kind", x.kind }, { "name", x.name } } );

        c["members"] = members;
        c["tolerance"] = jnum( g.tolerance );
        c["unit"] = g.unit;

        if( g.targetKind == "member" )
            c["target"] = ojson{ { "kind", "member" }, { "name", g.targetName } };
        else if( g.targetKind == "value" )
            c["target"] = ojson{ { "kind", "value" }, { "value", jnum( g.targetValue ) } };

        groups.push_back( c );
    }

    out["groups"] = groups;
    return out;
}


json ModelToJson( const MODEL& aModel )
{
    return json::parse( orderedModel( aModel ).dump() );
}


static std::string modelText( const MODEL& aModel )
{
    return orderedModel( aModel ).dump( -1, ' ', false, nlohmann::detail::error_handler_t::replace );
}


// ---------------------------------------------------------------- storage

MODEL ReadModel( const std::string& aDru )
{
    size_t b = aDru.find( BEGIN );

    if( b == std::string::npos )
        return MODEL();

    size_t      e = aDru.find( END, b );
    std::string block = aDru.substr( b, e == std::string::npos ? std::string::npos : e - b );
    size_t      pos = 0;

    while( pos <= block.size() )
    {
        size_t      nl = block.find( '\n', pos );
        std::string line = block.substr( pos, nl == std::string::npos ? std::string::npos : nl - pos );

        if( !line.empty() && line.back() == '\r' )
            line.pop_back();

        if( line.rfind( CM_JSON, 0 ) == 0 )
        {
            try
            {
                return ModelFromJson( json::parse( line.substr( CM_JSON.size() ) ) );
            }
            catch( ... )
            {
                return MODEL();
            }
        }

        if( nl == std::string::npos )
            break;

        pos = nl + 1;
    }

    return MODEL();
}


std::string WithModel( const std::string& aDru, const MODEL& aModel )
{
    std::string text = aDru;
    size_t      b = text.find( BEGIN );
    size_t      e = b != std::string::npos ? text.find( END, b ) : std::string::npos;

    if( b != std::string::npos && e != std::string::npos )
    {
        std::string head = text.substr( 0, b ), tail = text.substr( e + std::string( END ).size() );

        while( !head.empty() && head.back() == '\n' )
            head.pop_back();

        if( head.size() < b )
            head += "\n";

        size_t k = 0;

        while( k < tail.size() && tail[k] == '\n' )
            ++k;

        text = std::regex_replace( head + tail.substr( k ), std::regex( "\n{3,}" ), "\n\n" );
    }

    MODEL clean = PruneModel( aModel );

    if( !std::regex_search( text, std::regex( "^\\s*\\(version\\s+\\d+\\)" ) ) )
    {
        size_t k = 0;

        while( k < text.size() && std::isspace( (unsigned char) text[k] ) )
            ++k;

        text = "(version 1)\n" + text.substr( k );
    }

    if( clean.objects.empty() && clean.groups.empty() )
        return trimEnd( text ) + "\n";

    std::string rules = ModelRules( clean );
    return trimEnd( text ) + "\n\n" + BEGIN + "\n" + CM_JSON + modelText( clean ) + "\n" + rules
           + ( rules.empty() ? "" : "\n" ) + END + "\n";
}


bool ObjectSet( const OBJECT& o )
{
    return momSet( o.width ) || finite( o.clearance ) || finite( o.viaDiameter ) || finite( o.viaDrill )
           || momSet( o.gap ) || finite( o.uncoupled ) || momSet( o.length ) || finite( o.viaCount )
           || finite( o.stub ) || finite( o.phase ) || finite( o.current );
}


MODEL PruneModel( const MODEL& m )
{
    MODEL out;

    auto mom = []( const std::optional<MOM>& v ) -> std::optional<MOM>
    {
        if( !momSet( v ) )
            return std::nullopt;

        MOM r;

        if( finite( v->min ) )
            r.min = v->min;

        if( finite( v->opt ) )
            r.opt = v->opt;

        if( finite( v->max ) )
            r.max = v->max;

        return r;
    };

    for( const OBJECT& o : m.objects )
    {
        OBJECT c;
        c.kind = o.kind;
        c.name = o.name;
        c.width = mom( o.width );

        if( finite( o.clearance ) )
            c.clearance = o.clearance;

        if( o.kind != "chain" )
        {
            if( finite( o.viaDiameter ) )
                c.viaDiameter = o.viaDiameter;

            if( finite( o.viaDrill ) )
                c.viaDrill = o.viaDrill;
        }

        if( o.kind == "pair" || o.kind == "class" )
        {
            c.gap = mom( o.gap );

            if( finite( o.uncoupled ) )
                c.uncoupled = o.uncoupled;
        }

        c.length = mom( o.length );
        c.lengthUnit = o.lengthUnit == "ps" ? "ps" : "mm";

        if( finite( o.viaCount ) )
            c.viaCount = std::max( 0.0, std::trunc( *o.viaCount ) );

        if( o.kind == "chain" && finite( o.stub ) )
            c.stub = o.stub;

        if( o.kind == "pair" && finite( o.phase ) )
        {
            c.phase = o.phase;
            c.phaseUnit = o.phaseUnit == "ps" ? "ps" : "mm";
        }

        if( finite( o.current ) && *o.current > 0 )
        {
            c.current = o.current;

            if( finite( o.tempRise ) && *o.tempRise > 0 )
                c.tempRise = o.tempRise;
        }

        if( ObjectSet( c ) )
            out.objects.push_back( c );
    }

    for( const GROUP& g : m.groups )
    {
        if( g.name.empty() || g.members.empty() )
            continue;

        GROUP c;
        c.name = g.name;
        c.members = g.members;
        c.tolerance = std::isfinite( g.tolerance ) ? std::max( 0.0, g.tolerance ) : 0;
        c.unit = g.unit == "ps" ? "ps" : "mm";

        if( g.targetKind == "member" )
        {
            c.targetKind = "member";
            c.targetName = g.targetName;
        }
        else if( g.targetKind == "value" && std::isfinite( g.targetValue ) )
        {
            c.targetKind = "value";
            c.targetValue = g.targetValue;
        }

        out.groups.push_back( c );
    }

    return out;
}


// ---------------------------------------------------------------- pairs

PAIR PairKey( const std::string& aName )
{
    std::vector<std::string> parts;
    size_t                   pos = 0;

    while( true )
    {
        size_t bar = aName.find( '|', pos );
        parts.push_back( aName.substr( pos, bar == std::string::npos ? std::string::npos : bar - pos ) );

        if( bar == std::string::npos )
            break;

        pos = bar + 1;
    }

    PAIR p;
    p.base = parts[0];
    p.P = parts.size() > 1 && !parts[1].empty() ? parts[1] : p.base + "P";
    p.N = parts.size() > 2 && !parts[2].empty() ? parts[2] : p.base + "N";
    return p;
}


std::string PairName( const PAIR& p )
{
    return p.base + "|" + p.P + "|" + p.N;
}


std::string PairLabel( const std::string& aName )
{
    std::string b = PairKey( aName ).base;

    if( !b.empty() && b.back() == '_' && b.size() > 1 )
        b.pop_back();

    return b;
}


std::vector<PAIR> BoardPairs( const std::vector<std::string>& aNets )
{
    // in name order, so that of two nets with the same base (DQS_P0 and DQS_P1) the same one wins everywhere
    std::set<std::string>       all( aNets.begin(), aNets.end() );
    std::map<std::string, PAIR> out;

    for( const std::string& n : all )
    {
        wxString comp, base;
        int      rv = DRC_ENGINE::MatchDpSuffix( wxString::FromUTF8( n ), comp, base );
        std::string c = u8( comp ), b = u8( base );

        if( !rv || !all.count( c ) || out.count( b ) )
            continue;

        out[b] = rv > 0 ? PAIR{ b, n, c } : PAIR{ b, c, n };
    }

    std::vector<PAIR> v;

    for( auto& [b, p] : out )
        v.push_back( p );

    return v;   // std::map: sorted by base
}


bool GroupIsNative( const MODEL& m, const GROUP& g )
{
    if( !g.targetKind.empty() && g.targetKind != "longest" )
        return false;

    for( const MEMBER& x : g.members )
    {
        if( x.kind == "chain" )
            return false;
    }

    std::set<std::string> nets;

    for( const MEMBER& x : g.members )
        for( const std::string& n : memberNets( x ) )
            nets.insert( n );

    for( const GROUP& o : m.groups )
    {
        if( &o == &g || o.name == g.name )
            continue;

        for( const MEMBER& x : o.members )
            for( const std::string& n : memberNets( x ) )
                if( nets.count( n ) )
                    return false;
    }

    return true;
}


bool PhaseIsNative( const MODEL& m, const OBJECT& o )
{
    PAIR p = PairKey( o.name );

    for( const GROUP& g : m.groups )
        for( const MEMBER& x : g.members )
            for( const std::string& n : memberNets( x ) )
                if( n == p.P || n == p.N )
                    return false;

    return true;
}


std::string ModelRules( const MODEL& aModel )
{
    MODEL                    m = PruneModel( aModel );
    std::vector<std::string> out;
    std::vector<OBJECT>      objs = m.objects;

    std::stable_sort( objs.begin(), objs.end(),
                      []( const OBJECT& a, const OBJECT& b ) { return kindOrder( a.kind ) < kindOrder( b.kind ); } );

    for( const OBJECT& o : objs )
    {
        std::string              label = o.kind == "pair" ? PairLabel( o.name ) : o.name;
        std::string              cond = objectCondition( o.kind, o.name );
        std::vector<std::string> cs;

        if( momSet( o.width ) )
            cs.push_back( "(constraint track_width " + momText( *o.width ) + ")" );

        if( finite( o.clearance ) )
            cs.push_back( "(constraint clearance (min " + val( *o.clearance ) + "))" );

        if( momSet( o.gap ) )
            cs.push_back( "(constraint diff_pair_gap " + momText( *o.gap ) + ")" );

        if( finite( o.uncoupled ) )
            cs.push_back( "(constraint diff_pair_uncoupled (max " + val( *o.uncoupled ) + "))" );

        if( momSet( o.length ) )
            cs.push_back( std::string( "(constraint " ) + ( o.kind == "chain" ? "net_chain_length" : "length" ) + " "
                          + momText( *o.length, o.lengthUnit ) + ")" );

        if( finite( o.viaCount ) )
            cs.push_back( "(constraint via_count (max " + JsNum( std::trunc( *o.viaCount ) ) + "))" );

        if( o.kind == "chain" && finite( o.stub ) )
            cs.push_back( "(constraint stub_length (max " + val( *o.stub ) + "))" );

        if( !cs.empty() )
        {
            std::string r = "(rule \"CM " + o.kind + " " + rn( label ) + "\"";

            for( const std::string& c : cs )
                r += "\n\t" + c;

            out.push_back( r + "\n\t(condition \"" + cond + "\"))" );
        }

        std::vector<std::string> vs;

        if( finite( o.viaDiameter ) )
            vs.push_back( "(constraint via_diameter (min " + val( *o.viaDiameter ) + "))" );

        if( finite( o.viaDrill ) )
            vs.push_back( "(constraint hole_size (min " + val( *o.viaDrill ) + "))" );

        if( !vs.empty() )
        {
            std::string r = "(rule \"CM " + o.kind + " " + rn( label ) + " vias\"";

            for( const std::string& c : vs )
                r += "\n\t" + c;

            out.push_back( r + "\n\t(condition \"A.Type == 'Via' && (" + cond + ")\"))" );
        }
    }

    for( const OBJECT& o : objs )
    {
        if( o.kind == "pair" && finite( o.phase ) && PhaseIsNative( m, o ) )
        {
            out.push_back( "(rule \"CM pair " + rn( PairLabel( o.name ) ) + " phase\"\n\t(constraint skew (max "
                           + val( *o.phase, o.phaseUnit ) + ") (within_diff_pairs))\n\t(condition \""
                           + objectCondition( o.kind, o.name ) + "\"))" );
        }
    }

    for( const GROUP& g : m.groups )
    {
        if( !GroupIsNative( m, g ) )
        {
            std::string name = g.name;
            std::replace( name.begin(), name.end(), '\n', ' ' );
            out.push_back( "# match group \"" + name
                           + "\": checked by Junction (a net chain, a named target or a value is no KiCad skew rule)" );
            continue;
        }

        std::string cond;

        for( size_t i = 0; i < g.members.size(); ++i )
            cond += ( i ? " || " : "" ) + objectCondition( g.members[i].kind, g.members[i].name );

        out.push_back( "(rule \"CM group " + rn( g.name ) + "\"\n\t(constraint skew (max " + val( g.tolerance, g.unit )
                       + "))\n\t(condition \"" + cond + "\"))" );
    }

    std::string s;

    for( size_t i = 0; i < out.size(); ++i )
        s += ( i ? "\n" : "" ) + out[i];

    return s;
}


std::string FormatValue( double v, const std::string& aUnit )
{
    char buf[64];

    if( aUnit == "ps" )
        snprintf( buf, sizeof( buf ), "%.2f ps", v );
    else
        snprintf( buf, sizeof( buf ), "%.4f mm", std::round( v * 10000 ) / 10000 );

    return buf;
}


std::string WindowCheck( double v, const std::optional<MOM>& w, const std::string& aUnit )
{
    if( !w )
        return "";

    const double eps = 1e-6;

    if( finite( w->min ) && v < *w->min - eps )
        return FormatValue( v, aUnit ) + " is under the minimum " + FormatValue( *w->min, aUnit );

    if( finite( w->max ) && v > *w->max + eps )
        return FormatValue( v, aUnit ) + " is over the maximum " + FormatValue( *w->max, aUnit );

    return "";
}


double Ipc2221Amps( double aMm2, double aRise, bool aInner )
{
    double mil2 = aMm2 / ( 0.0254 * 0.0254 );
    return ( aInner ? 0.024 : 0.048 ) * std::pow( aRise, 0.44 ) * std::pow( mil2, 0.725 );
}


double Ipc2221Width( double aAmps, double aRise, double aThickMm, bool aInner )
{
    double mil2 = std::pow( aAmps / ( ( aInner ? 0.024 : 0.048 ) * std::pow( aRise, 0.44 ) ), 1 / 0.725 );
    return mil2 * 0.0254 * 0.0254 / aThickMm;
}


// ---------------------------------------------------------------- measuring (as DRC_TEST_PROVIDER_MATCHED_LENGTH)

namespace
{

struct MEASURE
{
    double length = 0, delay = 0;
    int    vias = 0;
    std::vector<BOARD_CONNECTED_ITEM*> items;
};

std::string netName( BOARD_CONNECTED_ITEM* aItem )
{
    return aItem->GetNet() ? u8( aItem->GetNet()->GetNetname() ) : std::string();
}

/// The board's copper items with a net, as ld.conds lists them (tracks, arcs and vias, then the pads).
std::vector<BOARD_CONNECTED_ITEM*> boardConductors( BOARD* aBoard )
{
    std::vector<BOARD_CONNECTED_ITEM*> out;

    for( PCB_TRACK* t : aBoard->Tracks() )
        out.push_back( t );

    for( FOOTPRINT* fp : aBoard->Footprints() )
        for( PAD* p : fp->Pads() )
            if( !( p->GetLayerSet() & LSET::AllCuMask() ).none() )
                out.push_back( p );

    return out;
}

std::map<std::string, MEASURE> measureNets( BOARD* aBoard, const std::set<std::string>* aOnly = nullptr )
{
    std::map<std::string, std::vector<BOARD_CONNECTED_ITEM*>> by;

    for( BOARD_CONNECTED_ITEM* c : boardConductors( aBoard ) )
    {
        std::string n = netName( c );

        if( !n.empty() && c->GetNetCode() > 0 && ( !aOnly || aOnly->count( n ) ) )
            by[n].push_back( c );
    }

    LENGTH_DELAY_CALCULATION*      calc = aBoard->GetLengthCalculation();
    std::map<std::string, MEASURE> out;

    for( auto& [net, items] : by )
    {
        std::vector<LENGTH_DELAY_CALCULATION_ITEM> lengthItems;

        for( BOARD_CONNECTED_ITEM* item : items )
        {
            LENGTH_DELAY_CALCULATION_ITEM li = calc->GetLengthCalculationItem( item );

            if( li.Type() != LENGTH_DELAY_CALCULATION_ITEM::TYPE::UNKNOWN )
                lengthItems.emplace_back( li );
        }

        constexpr PATH_OPTIMISATIONS opts = {
            .OptimiseVias = true, .MergeTracks = true, .OptimiseTracesInPads = true, .InferViaInPad = false
        };
        LENGTH_DELAY_STATS d = calc->CalculateLengthDetails( lengthItems, opts, nullptr, nullptr,
                                                             LENGTH_DELAY_LAYER_OPT::NO_LAYER_DETAIL,
                                                             LENGTH_DELAY_DOMAIN_OPT::WITH_DELAY_DETAIL );
        MEASURE m;
        m.length = ( static_cast<double>( d.TrackLength ) + d.ViaLength + d.PadToDieLength ) / 1e6;
        m.delay = ( static_cast<double>( d.TrackDelay ) + d.ViaDelay + d.PadToDieDelay ) / pcbIUScale.IU_PER_PS;
        m.vias = d.NumVias;
        m.items = items;
        out[net] = m;
    }

    return out;
}

const char* statusName( CHAIN_TOPOLOGY::STATUS s )
{
    switch( s )
    {
    case CHAIN_TOPOLOGY::STATUS::OK: return "OK";
    case CHAIN_TOPOLOGY::STATUS::NO_ITEMS: return "NO_ITEMS";
    case CHAIN_TOPOLOGY::STATUS::NO_TERMINAL_PADS: return "NO_TERMINAL_PADS";
    case CHAIN_TOPOLOGY::STATUS::DISCONNECTED: return "DISCONNECTED";
    case CHAIN_TOPOLOGY::STATUS::CYCLE_DETECTED: return "CYCLE_DETECTED";
    }

    return "NO_ITEMS";
}

/// The board's nets in net-code order (BOARD::GetNetInfo).
std::vector<NETINFO_ITEM*> netsByCode( BOARD* aBoard )
{
    std::vector<NETINFO_ITEM*> v;

    for( NETINFO_ITEM* n : aBoard->GetNetInfo() )
        if( n && n->GetNetCode() > 0 )
            v.push_back( n );

    std::sort( v.begin(), v.end(),
               []( NETINFO_ITEM* a, NETINFO_ITEM* b ) { return a->GetNetCode() < b->GetNetCode(); } );
    return v;
}

ACTUAL measureChain( BOARD* aBoard, const std::string& aChain, const std::map<std::string, MEASURE>& aNets )
{
    ACTUAL   a;
    wxString chain = wxString::FromUTF8( aChain );

    for( NETINFO_ITEM* n : netsByCode( aBoard ) )
    {
        if( n->GetNetChain() != chain )
            continue;

        std::string name = u8( n->GetNetname() );

        if( std::find( a.nets.begin(), a.nets.end(), name ) == a.nets.end() )
            a.nets.push_back( name );
    }

    for( const std::string& n : a.nets )
    {
        auto it = aNets.find( n );

        if( it == aNets.end() )
            continue;

        a.length += it->second.length;
        a.delay += it->second.delay;
        a.vias += it->second.vias;
        a.items.insert( a.items.end(), it->second.items.begin(), it->second.items.end() );
    }

    // the terminal pads by their uuids: a board read without its frame (the engine, a copy) can hold stale ones
    for( NETINFO_ITEM* n : netsByCode( aBoard ) )
    {
        if( n->GetNetChain() != chain )
            continue;

        for( int k = 0; k < 2; ++k )
        {
            if( n->GetTerminalPadUuid( k ) != niluuid )
                n->SetTerminalPad( k, aBoard->FindPadByUuid( n->GetTerminalPadUuid( k ) ) );
        }
    }

    std::set<BOARD_CONNECTED_ITEM*> items;

    for( BOARD_CONNECTED_ITEM* c : boardConductors( aBoard ) )
        if( c->GetNet() && c->GetNet()->GetNetChain() == chain )
            items.insert( c );

    CHAIN_TOPOLOGY topo( aBoard, chain, items );
    a.status = statusName( topo.GetStatus() );

    if( topo.IsValid() )
    {
        a.length = topo.TrunkLength() / 1e6;
        a.delay = topo.TrunkDelay() / pcbIUScale.IU_PER_PS;

        for( const CHAIN_TOPOLOGY::STUB& s : topo.Stubs() )
            a.maxStub = std::max( a.maxStub, s.length / 1e6 );
    }
    else
    {
        auto [bl, bd] = BoardChainBridging( aBoard, chain );
        a.length += bl / 1e6;
        a.delay += bd / pcbIUScale.IU_PER_PS;
    }

    for( BOARD_CONNECTED_ITEM* c : a.items )
    {
        if( c->Type() != PCB_PAD_T )
        {
            a.routed = true;
            break;
        }
    }

    return a;
}

std::string padLabel( BOARD* aBoard, const KIID& aUuid )
{
    for( FOOTPRINT* fp : aBoard->Footprints() )
        for( PAD* p : fp->Pads() )
            if( p->m_Uuid == aUuid )
                return u8( fp->GetReference().IsEmpty() ? wxString( "?" ) : fp->GetReference() ) + "."
                       + u8( p->GetNumber() );

    return u8( aUuid.AsString() );
}

VECTOR2I posOf( BOARD_CONNECTED_ITEM* c )
{
    if( c->Type() == PCB_TRACE_T || c->Type() == PCB_ARC_T )
        return static_cast<PCB_TRACK*>( c )->GetStart();

    return c->GetPosition();
}

std::string layerName( BOARD* aBoard, BOARD_CONNECTED_ITEM* c )
{
    if( c->Type() == PCB_TRACE_T || c->Type() == PCB_ARC_T )
        return u8( aBoard->GetStandardLayerName( c->GetLayer() ) );

    return "F.Cu";
}

} // namespace


ACTUAL ACTUALS::Net( const std::string& aName ) const
{
    auto it = nets.find( aName );
    return it != nets.end() ? it->second : ACTUAL();
}


ACTUALS BoardActuals( BOARD* aBoard, const std::set<std::string>* aOnly )
{
    ACTUALS               out;
    std::set<std::string> only;

    if( aOnly )
    {
        // the named nets, and every net of a named chain
        only = *aOnly;

        for( NETINFO_ITEM* n : netsByCode( aBoard ) )
        {
            if( !n->GetNetChain().IsEmpty() && aOnly->count( u8( n->GetNetChain() ) ) )
                only.insert( u8( n->GetNetname() ) );
        }
    }

    std::map<std::string, MEASURE> m = measureNets( aBoard, aOnly ? &only : nullptr );

    for( auto& [net, ms] : m )
    {
        ACTUAL a;
        a.length = ms.length;
        a.delay = ms.delay;
        a.vias = ms.vias;
        a.items = ms.items;

        for( BOARD_CONNECTED_ITEM* c : ms.items )
            if( c->Type() != PCB_PAD_T )
                a.routed = true;

        out.nets[net] = a;
    }

    std::set<std::string> names, chains;

    for( NETINFO_ITEM* n : netsByCode( aBoard ) )
    {
        if( !n->GetNetname().IsEmpty() )
            names.insert( u8( n->GetNetname() ) );

        if( !n->GetNetChain().IsEmpty() )
            chains.insert( u8( n->GetNetChain() ) );
    }

    out.names.assign( names.begin(), names.end() );

    for( const PAIR& p : BoardPairs( out.names ) )
    {
        ACTUAL a = out.Net( p.P ), b = out.Net( p.N ), r;
        r.length = std::max( a.length, b.length );
        r.delay = std::max( a.delay, b.delay );
        r.vias = std::max( a.vias, b.vias );
        r.routed = a.routed || b.routed;
        r.phase = std::fabs( a.length - b.length );
        r.phaseDelay = std::fabs( a.delay - b.delay );
        r.nets = { p.P, p.N };
        out.pairs.emplace_back( p, r );
    }

    for( const std::string& c : chains )
    {
        if( aOnly && !aOnly->count( c ) )
            continue;

        ACTUAL a = measureChain( aBoard, c, m );

        for( const std::string& n : a.nets )
        {
            NETINFO_ITEM* ni = aBoard->FindNet( wxString::FromUTF8( n ) );

            if( !ni )
                continue;

            for( int k = 0; k < 2; ++k )
            {
                const KIID& u = ni->GetTerminalPadUuid( k );

                if( u == niluuid )
                    continue;

                std::string label = padLabel( aBoard, u );

                if( std::find( a.terminals.begin(), a.terminals.end(), label ) == a.terminals.end() )
                    a.terminals.push_back( label );
            }
        }

        out.chains.emplace_back( c, a );
    }

    return out;
}


GROUP_STATUS GroupStatus( BOARD* aBoard, const ACTUALS& A, const MODEL& aModel, const GROUP& g )
{
    GROUP_STATUS st;
    bool         ps = g.unit == "ps";
    auto         pick = [&]( const ACTUAL& a ) { return ps ? a.delay : a.length; };

    for( const MEMBER& x : g.members )
    {
        if( x.kind == "chain" )
        {
            const ACTUAL* c = nullptr;

            for( auto& [name, a] : A.chains )
                if( name == x.name )
                    c = &a;

            if( !c || c->items.empty() )
            {
                st.missing.push_back( x.name );
                continue;
            }

            st.entries.push_back( { x, x.name, pick( *c ), 0, true, c->items } );
        }
        else
        {
            for( const std::string& n : memberNets( x ) )
            {
                auto it = A.nets.find( n );

                if( it == A.nets.end() )
                {
                    st.missing.push_back( n );
                    continue;
                }

                st.entries.push_back( { x, n, pick( it->second ), 0, true, it->second.items } );
            }
        }
    }

    double      target = 0;
    std::string from;

    if( g.targetKind == "value" )
    {
        target = g.targetValue;
        from = "value";
    }
    else if( g.targetKind == "member" )
    {
        const GROUP_ENTRY* best = nullptr;

        for( const GROUP_ENTRY& e : st.entries )
        {
            if( e.member.name != g.targetName && e.label != g.targetName )
                continue;

            target = std::max( target, e.value );

            if( !best || e.value > best->value )
                best = &e;
        }

        from = best ? best->label : g.targetName;
    }
    else
    {
        for( const GROUP_ENTRY& e : st.entries )
        {
            if( e.value > target || from.empty() )
            {
                target = e.value;
                from = e.label;
            }
        }
    }

    double tol = g.tolerance + 1e-6;
    st.ok = st.missing.empty();

    for( GROUP_ENTRY& e : st.entries )
    {
        e.delta = e.value - target;
        e.ok = std::fabs( e.delta ) <= tol;
        st.ok = st.ok && e.ok;
    }

    st.target = target;
    st.targetFrom = from;
    st.native = GroupIsNative( aModel, g );
    (void) aBoard;
    return st;
}


static HIT skewHit( BOARD* aBoard, const std::string& aRule, const std::vector<BOARD_CONNECTED_ITEM*>& aItems,
                    double aValue, double aDelta, double aTol, double aTarget, const std::string& aFrom,
                    const std::string& aUnit, const std::string& aNet )
{
    BOARD_CONNECTED_ITEM* it = aItems.front();
    VECTOR2I              p = posOf( it );
    HIT                   h;
    h.code = "skew_out_of_range";
    h.severity = "error";
    h.x = p.x / 1e6;
    h.y = p.y / 1e6;
    h.text = "Skew between tracks out of range (rule '" + aRule + "' max skew " + FormatValue( aTol, aUnit )
             + "; actual " + FormatValue( aDelta, aUnit ) + "; target "
             + ( aFrom == "value" ? "value" : "net length" ) + " " + FormatValue( aTarget, aUnit )
             + ( !aFrom.empty() && aFrom != "value" ? " (from " + aFrom + ")" : "" ) + "; actual "
             + FormatValue( aValue, aUnit ) + ")";
    h.rule = aRule;
    h.layer = layerName( aBoard, it );
    h.net = aNet;
    std::set<std::string> seen;

    for( BOARD_CONNECTED_ITEM* c : aItems )
        if( seen.insert( u8( c->m_Uuid.AsString() ) ).second )
            h.ids.push_back( u8( c->m_Uuid.AsString() ) );

    return h;
}


std::vector<HIT> CmMarkers( BOARD* aBoard, const MODEL& aModel, const ACTUALS* aActuals )
{
    bool any = !aModel.groups.empty();

    for( const OBJECT& o : aModel.objects )
        any = any || ( o.kind == "pair" && finite( o.phase ) ) || finite( o.current );

    if( !any )
        return {};

    MODEL            m = PruneModel( aModel );
    std::vector<HIT> out = CurrentMarkers( aBoard, m );
    std::vector<const GROUP*>  todo;
    std::vector<const OBJECT*> phases;

    for( const GROUP& g : m.groups )
        if( !GroupIsNative( m, g ) )
            todo.push_back( &g );

    for( const OBJECT& o : m.objects )
        if( o.kind == "pair" && finite( o.phase ) && !PhaseIsNative( m, o ) )
            phases.push_back( &o );

    if( todo.empty() && phases.empty() )
        return out;

    ACTUALS        own;
    const ACTUALS& A = aActuals ? *aActuals : ( own = BoardActuals( aBoard ) );

    for( const GROUP* g : todo )
    {
        GROUP_STATUS st = GroupStatus( aBoard, A, m, *g );

        for( const GROUP_ENTRY& e : st.entries )
        {
            if( !e.ok && !e.items.empty() )
                out.push_back( skewHit( aBoard, "CM group " + g->name, e.items, e.value, e.delta, g->tolerance,
                                        st.target, st.targetFrom, g->unit, e.label ) );
        }
    }

    for( const OBJECT* o : phases )
    {
        PAIR p = PairKey( o->name );
        auto a = A.nets.find( p.P ), b = A.nets.find( p.N );

        if( a == A.nets.end() || b == A.nets.end() )
            continue;

        const std::string& unit = o->phaseUnit;
        double             va = unit == "ps" ? a->second.delay : a->second.length;
        double             vb = unit == "ps" ? b->second.delay : b->second.length;
        bool               aLonger = va >= vb;
        const ACTUAL&      shorter = aLonger ? b->second : a->second;
        double             sv = aLonger ? vb : va, lv = aLonger ? va : vb;
        std::string        sl = aLonger ? p.N : p.P, ll = aLonger ? p.P : p.N;

        if( std::fabs( va - vb ) > *o->phase + 1e-6 && !shorter.items.empty() )
            out.push_back( skewHit( aBoard, "CM pair " + PairLabel( o->name ) + " phase", shorter.items, sv, sv - lv,
                                    *o->phase, lv, ll, unit, sl ) );
    }

    return out;
}


const OBJECT* CurrentFor( BOARD* aBoard, const MODEL& m, const std::string& aNet )
{
    std::vector<const OBJECT*> withA;

    for( const OBJECT& o : m.objects )
        if( finite( o.current ) && *o.current > 0 )
            withA.push_back( &o );

    if( withA.empty() || aNet.empty() )
        return nullptr;

    for( const OBJECT* o : withA )
        if( o->kind == "net" && o->name == aNet )
            return o;

    for( const OBJECT* o : withA )
    {
        if( o->kind != "pair" )
            continue;

        PAIR p = PairKey( o->name );

        if( p.P == aNet || p.N == aNet )
            return o;
    }

    NETINFO_ITEM* ni = aBoard->FindNet( wxString::FromUTF8( aNet ) );

    for( const OBJECT* o : withA )
        if( o->kind == "chain" && ni && u8( ni->GetNetChain() ) == o->name && !o->name.empty() )
            return o;

    std::vector<std::string> classes;

    // the net settings' effective class (label assignments, patterns and the chain's class), not the copy on
    // the net, which only a netlist update or the board editor's load brings up to date
    if( ni && aBoard->GetDesignSettings().m_NetSettings )
    {
        if( std::shared_ptr<NETCLASS> nc = aBoard->GetDesignSettings().m_NetSettings->GetEffectiveNetClass( ni->GetNetname() ) )
        {
            for( NETCLASS* c : nc->GetConstituentNetclasses() )
                classes.push_back( u8( c->GetName() ) );
        }
    }

    if( classes.empty() )
        classes.push_back( "Default" );

    // several classes on one net: the largest current wins; the Default class only fills in for a net whose
    // own classes give none (KiCad's effective class takes from Default what its classes leave unset)
    const OBJECT* best = nullptr;
    const OBJECT* fallback = nullptr;

    for( const OBJECT* o : withA )
    {
        if( o->kind != "class" || std::find( classes.begin(), classes.end(), o->name ) == classes.end() )
            continue;

        if( o->name == "Default" )
            fallback = o;
        else if( !best || *o->current > *best->current )
            best = o;
    }

    if( !best )
    {
        for( const OBJECT* o : withA )
        {
            if( o->kind == "class" && o->name == "Default" )
                fallback = o;
        }
    }

    return best ? best : fallback;
}


std::vector<HIT> CurrentMarkers( BOARD* aBoard, const MODEL& m )
{
    bool any = false;

    for( const OBJECT& o : m.objects )
        any = any || ( finite( o.current ) && *o.current > 0 );

    if( !any )
        return {};

    std::map<PCB_LAYER_ID, double> thick;

    for( BOARD_STACKUP_ITEM* it : aBoard->GetDesignSettings().GetStackupDescriptor().GetList() )
    {
        if( it->GetType() == BS_ITEM_TYPE_COPPER )
        {
            double t = 0;

            for( int k = 0; k < std::max( 1, it->GetSublayersCount() ); ++k )
                t += it->GetThickness( k ) / 1e6;

            thick[it->GetBrdLayerId()] = t > 0 ? t : 0.035;
        }
    }

    std::vector<HIT>                           out;
    std::map<std::string, const OBJECT*>       memo;

    for( PCB_TRACK* c : aBoard->Tracks() )
    {
        std::string net = netName( c );

        if( c->GetNetCode() <= 0 )
            continue;

        if( !memo.count( net ) )
            memo[net] = CurrentFor( aBoard, m, net );

        const OBJECT* o = memo[net];

        if( !o )
            continue;

        double      amps = *o->current;
        double      rise = finite( o->tempRise ) && *o->tempRise > 0 ? *o->tempRise : 10;
        std::string label = o->kind == "class" ? "net class " + o->name
                            : o->kind == "pair" ? "pair " + PairLabel( o->name )
                                                : o->kind + " " + o->name;
        std::string rule = "CM " + label + " current " + fmt3( amps ) + " A";
        HIT         h;
        h.rule = rule;
        h.net = net;
        h.ids.push_back( u8( c->m_Uuid.AsString() ) );

        if( c->Type() == PCB_VIA_T )
        {
            double drill = static_cast<PCB_VIA*>( c )->GetDrillValue() / 1e6;
            double lim = Ipc2221Amps( M_PI * ( drill + VIA_PLATING_MM ) * VIA_PLATING_MM, rise, false );

            if( lim >= amps - 1e-9 )
                continue;

            int need = (int) std::ceil( amps / lim );
            h.code = "generic_warning";
            h.severity = "warning";
            h.x = c->GetPosition().x / 1e6;
            h.y = c->GetPosition().y / 1e6;
            h.text = "Via current (rule '" + rule + "', " + fmt3( rise ) + " K rise; a " + fmt3( drill )
                     + " mm via carries " + fmt3( lim ) + " A; " + std::to_string( need ) + " vias side by side carry it)";
            out.push_back( h );
            continue;
        }

        PCB_LAYER_ID layer = c->GetLayer();
        double       t = thick.count( layer ) ? thick[layer] : 0.035;
        bool         inner = layer != F_Cu && layer != B_Cu;
        double       width = c->GetWidth() / 1e6;
        double       lim = Ipc2221Amps( width * t, rise, inner );

        if( lim >= amps - 1e-9 )
            continue;

        double need = Ipc2221Width( amps, rise, t, inner );
        h.code = "track_width";
        h.severity = "error";
        h.x = ( c->GetStart().x + c->GetEnd().x ) / 2e6;
        h.y = ( c->GetStart().y + c->GetEnd().y ) / 2e6;
        h.layer = u8( aBoard->GetStandardLayerName( layer ) );
        h.text = "Track width (rule '" + rule + "', " + fmt3( rise ) + " K rise, " + fmt3( t * 1000 )
                 + " µm copper: min width " + fmt3( need ) + " mm; actual " + fmt3( width ) + " mm, carries "
                 + fmt3( lim ) + " A)";
        out.push_back( h );
    }

    return out;
}


// ---------------------------------------------------------------- the analysis kind

static json actualJson( const ACTUAL& a, bool aChain )
{
    json j = { { "length", a.length }, { "delay", a.delay }, { "vias", a.vias }, { "routed", a.routed } };

    if( aChain )
    {
        j["status"] = a.status;
        j["maxStub"] = a.maxStub;
        j["nets"] = a.nets;
        j["terminals"] = a.terminals;
    }

    return j;
}


json ConstraintManagerJson( BOARD* aBoard, const json& aRequest )
{
    std::string dru = aRequest.value( "dru", std::string() );
    MODEL       model = aRequest.contains( "model" ) ? ModelFromJson( aRequest["model"] ) : ReadModel( dru );
    MODEL       clean = PruneModel( model );
    json        out;

    out["model"] = ModelToJson( clean );
    out["rules"] = ModelRules( clean );
    out["dru"] = WithModel( dru, model );

    if( !aBoard )
        return out;

    ACTUALS A = BoardActuals( aBoard );
    json    nets = json::array(), pairs = json::array(), chains = json::array(), groups = json::array(),
            markers = json::array();

    for( const std::string& n : A.names )
    {
        json j = actualJson( A.Net( n ), false );
        j["name"] = n;
        nets.push_back( j );
    }

    for( auto& [p, a] : A.pairs )
    {
        json j = actualJson( a, false );
        j["base"] = p.base;
        j["P"] = p.P;
        j["N"] = p.N;
        j["phase"] = a.phase;
        j["phaseDelay"] = a.phaseDelay;
        pairs.push_back( j );
    }

    for( auto& [c, a] : A.chains )
    {
        json j = actualJson( a, true );
        j["name"] = c;
        chains.push_back( j );
    }

    for( const GROUP& g : clean.groups )
    {
        GROUP_STATUS st = GroupStatus( aBoard, A, clean, g );
        json         entries = json::array();

        for( const GROUP_ENTRY& e : st.entries )
            entries.push_back( { { "member", { { "kind", e.member.kind }, { "name", e.member.name } } },
                                 { "label", e.label },
                                 { "value", e.value },
                                 { "delta", e.delta },
                                 { "ok", e.ok } } );

        groups.push_back( { { "name", g.name },
                            { "native", st.native },
                            { "ok", st.ok },
                            { "target", st.target },
                            { "targetFrom", st.targetFrom },
                            { "entries", entries },
                            { "missing", st.missing } } );
    }

    for( const HIT& h : CmMarkers( aBoard, clean, &A ) )
        markers.push_back( { { "code", h.code },
                             { "severity", h.severity },
                             { "text", h.text },
                             { "rule", h.rule },
                             { "x", h.x },
                             { "y", h.y },
                             { "layer", h.layer },
                             { "ids", h.ids } } );

    out["nets"] = nets;
    out["pairs"] = pairs;
    out["chains"] = chains;
    out["groups"] = groups;
    out["markers"] = markers;
    return out;
}

} // namespace CM
} // namespace ANALYSIS
