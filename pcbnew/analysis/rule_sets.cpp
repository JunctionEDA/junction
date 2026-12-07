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

#include "rule_sets.h"

#include <algorithm>
#include <regex>
#include <set>

namespace ANALYSIS
{

const char* const CUSTOM_RULE_SET = "Custom rules";

namespace
{

const std::regex SET_BEGIN( R"(^# --- Junction rule set: begin (.+?) ---\s*$)" );
const std::regex SET_END( R"(^# --- Junction rule set: end (.+?) ---\s*$)" );

struct BUILTIN_BLOCK
{
    std::regex  begin, end;
    std::string kind, name;
};

const std::vector<BUILTIN_BLOCK>& builtins()
{
    static const std::vector<BUILTIN_BLOCK> b = {
        { std::regex( "^# --- Junction constraint manager: begin" ),
          std::regex( "^# --- Junction constraint manager: end" ), "constraint_manager", "Constraint Manager" },
        { std::regex( "^# --- Junction clearance matrix: begin" ),
          std::regex( "^# --- Junction clearance matrix: end" ), "clearance_matrix", "Clearance Matrix" },
        { std::regex( "^# --- Junction fab rules: begin" ), std::regex( "^# --- Junction fab rules: end" ), "fab",
          "Fab Capabilities" },
    };
    return b;
}

const std::string OFF = "#~ ";

std::string setBegin( const std::string& aName )
{
    return "# --- Junction rule set: begin " + aName + " ---";
}

std::string setEnd( const std::string& aName )
{
    return "# --- Junction rule set: end " + aName + " ---";
}

bool test( const std::regex& aRe, const std::string& s )
{
    return std::regex_search( s, aRe );
}

std::vector<std::string> split( const std::string& s )
{
    std::vector<std::string> out;
    size_t                   a = 0;

    while( true )
    {
        size_t b = s.find( '\n', a );

        if( b == std::string::npos )
        {
            out.push_back( s.substr( a ) );
            return out;
        }

        out.push_back( s.substr( a, b - a ) );
        a = b + 1;
    }
}

std::string join( const std::vector<std::string>& v, const std::string& sep )
{
    std::string out;

    for( size_t i = 0; i < v.size(); i++ )
        out += ( i ? sep : std::string() ) + v[i];

    return out;
}

bool isWs( char c )
{
    return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v';
}

std::string trimEnd( const std::string& s )
{
    size_t e = s.size();

    while( e > 0 && isWs( s[e - 1] ) )
        e--;

    return s.substr( 0, e );
}

std::string trimStart( const std::string& s )
{
    size_t a = 0;

    while( a < s.size() && isWs( s[a] ) )
        a++;

    return s.substr( a );
}

std::string trim( const std::string& s )
{
    return trimStart( trimEnd( s ) );
}

/// s.replace(/\n{3,}/g, "\n\n")
std::string squeeze( const std::string& s )
{
    static const std::regex re( "\n{3,}" );
    return std::regex_replace( s, re, "\n\n" );
}

bool startsWith( const std::string& s, const std::string& p )
{
    return s.compare( 0, p.size(), p ) == 0;
}

std::string unComment( const std::string& aBody )
{
    std::vector<std::string> lines = split( aBody );

    for( std::string& l : lines )
    {
        if( startsWith( l, OFF ) )
            l = l.substr( OFF.size() );
    }

    return join( lines, "\n" );
}

std::string comment( const std::string& aBody )
{
    std::vector<std::string> lines = split( aBody );

    for( std::string& l : lines )
    {
        if( !trim( l ).empty() && !startsWith( l, OFF ) )
            l = OFF + l;
    }

    return join( lines, "\n" );
}

std::string header( const std::string& aText )
{
    static const std::regex re( R"(^\s*\(version\s+\d+\))" );
    std::smatch             m;

    if( std::regex_search( aText, m, re ) )
        return trim( m[0].str() );

    return "(version 1)";
}

std::vector<std::string> ruleNames( const std::string& aBody )
{
    std::vector<std::string> out;

    for( const RULE_CHUNK& c : RuleChunks( aBody ) )
    {
        if( c.rule )
            out.push_back( *c.rule );
    }

    return out;
}

void finish( RULE_SET& s )
{
    std::vector<std::string> live = ruleNames( s.body );
    std::vector<std::string> off = s.kind == "set" ? ruleNames( unComment( s.body ) ) : std::vector<std::string>();
    s.enabled = !( s.kind == "set" && live.empty() && !off.empty() );
    s.rules = s.enabled ? live : off;
}

struct BLOCK
{
    std::string name, kind, body;
    bool        enabled = true;
};

/// Rebuild the file from its pieces: header, custom rules, then each block in order.
std::string rebuild( const std::string& aText, const std::string& aCustom, const std::vector<BLOCK>& aBlocks )
{
    std::vector<std::string>           lines = split( aText );
    std::vector<std::pair<std::string, std::string>> builtinText;

    // keep the built-in blocks byte for byte, markers included
    for( const BUILTIN_BLOCK& b : builtins() )
    {
        auto i = std::find_if( lines.begin(), lines.end(), [&]( const std::string& l ) { return test( b.begin, l ); } );

        if( i == lines.end() )
            continue;

        size_t at = i - lines.begin(), j = at + 1;

        while( j < lines.size() && !test( b.end, lines[j] ) )
            j++;

        std::vector<std::string> piece( lines.begin() + at, lines.begin() + std::min( j + 1, lines.size() ) );
        builtinText.push_back( { b.kind, join( piece, "\n" ) } );
    }

    static const std::regex version( R"(^\s*\(version\s+\d+\))" );
    std::string             head = trimEnd( aCustom );

    if( !std::regex_search( head, version ) )
        head = "(version 1)\n" + trimStart( head );

    std::vector<std::string> out = { head };

    for( const BLOCK& b : aBlocks )
    {
        if( b.kind == "set" )
        {
            // b.body.replace(/^\n+|\s+$/g, "")
            std::string body = b.body;
            size_t      a = 0;

            while( a < body.size() && body[a] == '\n' )
                a++;

            body = trimEnd( body.substr( a ) );
            out.push_back( setBegin( b.name ) + "\n" + body + "\n" + setEnd( b.name ) );
        }
        else
        {
            for( const auto& [kind, text] : builtinText )
            {
                if( kind == b.kind )
                {
                    out.push_back( text );
                    break;
                }
            }
        }
    }

    return squeeze( join( out, "\n\n" ) ) + "\n";
}

size_t codePoints( const std::string& s )
{
    size_t n = 0;

    for( unsigned char c : s )
    {
        if( ( c & 0xC0 ) != 0x80 )
            n += c >= 0xF0 ? 2 : 1;   // a character beyond the BMP is two UTF-16 units, as in the web editor
    }

    return n;
}

bool nameOk( const std::string& s )
{
    return !s.empty() && codePoints( s ) <= 60 && s.find( '\n' ) == std::string::npos
           && s.find( '#' ) == std::string::npos;
}

bool isBuiltin( const std::string& n )
{
    for( const BUILTIN_BLOCK& b : builtins() )
    {
        if( b.name == n )
            return true;
    }

    return false;
}

} // namespace


std::vector<RULE_CHUNK> RuleChunks( const std::string& text )
{
    std::vector<RULE_CHUNK> out;
    size_t                  i = 0, n = text.size();

    while( i < n )
    {
        char c = text[i];

        if( c == '#' )
        {
            while( i < n && text[i] != '\n' )
                i++;

            continue;
        }

        if( c != '(' )
        {
            i++;
            continue;
        }

        size_t start = i;
        int    depth = 0;

        for( ; i < n; i++ )
        {
            char d = text[i];

            if( d == '"' )
            {
                i++;

                while( i < n && text[i] != '"' )
                {
                    if( text[i] == '\\' )
                        i++;

                    i++;
                }

                continue;
            }

            if( d == '#' && depth > 0 )
            {
                while( i < n && text[i] != '\n' )
                    i++;

                continue;
            }

            if( d == '(' )
            {
                depth++;
            }
            else if( d == ')' )
            {
                depth--;

                if( depth == 0 )
                {
                    i++;
                    break;
                }
            }
        }

        i = std::min( i, n );

        RULE_CHUNK ch;
        ch.text = text.substr( start, i - start );
        ch.start = start;
        ch.end = i;

        static const std::regex name( R"re(^\(\s*rule\s+(?:"((?:[^"\\]|\\.)*)"|([^\s()]+)))re" );
        std::smatch             m;

        if( std::regex_search( ch.text, m, name ) )
        {
            if( m[1].matched )
            {
                static const std::regex esc( R"(\\(.))" );
                ch.rule = std::regex_replace( m[1].str(), esc, "$1" );
            }
            else
            {
                ch.rule = m[2].str();
            }
        }

        out.push_back( ch );
    }

    return out;
}


std::vector<RULE_SET> RuleSets( const std::string& aText )
{
    std::vector<std::string> lines = split( aText );
    std::vector<RULE_SET>    sets;
    std::vector<std::string> custom;

    struct CUR
    {
        RULE_SET                 set;
        std::vector<std::string> lines;
        const std::regex*        endRe = nullptr;
        std::string              endName;
    };

    std::optional<CUR> cur;

    for( const std::string& line : lines )
    {
        if( cur )
        {
            bool done;

            if( cur->endRe )
            {
                done = test( *cur->endRe, line );
            }
            else
            {
                std::smatch m;
                done = std::regex_search( line, m, SET_END ) && m[1].str() == cur->endName;
            }

            if( done )
            {
                cur->set.body = join( cur->lines, "\n" );
                finish( cur->set );
                sets.push_back( cur->set );
                cur.reset();
            }
            else
            {
                cur->lines.push_back( line );
            }

            continue;
        }

        std::smatch b;

        if( std::regex_search( line, b, SET_BEGIN ) )
        {
            cur = CUR();
            cur->set.name = b[1].str();
            cur->set.kind = "set";
            cur->endName = b[1].str();
            continue;
        }

        const BUILTIN_BLOCK* bi = nullptr;

        for( const BUILTIN_BLOCK& x : builtins() )
        {
            if( test( x.begin, line ) )
            {
                bi = &x;
                break;
            }
        }

        if( bi )
        {
            cur = CUR();
            cur->set.name = bi->name;
            cur->set.kind = bi->kind;
            cur->endRe = &bi->end;
            continue;
        }

        custom.push_back( line );
    }

    if( cur )   // an unclosed block runs to the end
    {
        cur->set.body = join( cur->lines, "\n" );
        finish( cur->set );
        sets.push_back( cur->set );
    }

    RULE_SET c;
    c.name = CUSTOM_RULE_SET;
    c.kind = "custom";
    c.body = join( custom, "\n" );
    finish( c );
    sets.insert( sets.begin(), c );
    return sets;
}


std::string RuleSetText( const std::string& aText, const std::vector<std::string>& aNames )
{
    std::set<std::string>    want( aNames.begin(), aNames.end() );
    std::vector<std::string> parts = { header( aText ) };

    for( const RULE_SET& s : RuleSets( aText ) )
    {
        if( !want.count( s.name ) )
            continue;

        std::string              body = s.kind == "set" ? unComment( s.body ) : s.body;
        std::vector<std::string> texts;

        for( const RULE_CHUNK& c : RuleChunks( body ) )
        {
            if( c.rule )
                texts.push_back( c.text );
        }

        parts.push_back( join( texts, "\n" ) );

        if( s.kind == "constraint_manager" )
        {
            std::vector<std::string> model;

            for( const std::string& l : split( body ) )
            {
                if( startsWith( l, "# cm-model " ) )
                    model.push_back( l );
            }

            if( !model.empty() )
                parts.push_back( join( model, "\n" ) );
        }
    }

    parts.erase( std::remove( parts.begin(), parts.end(), std::string() ), parts.end() );
    return join( parts, "\n" ) + "\n";
}


std::string EditRuleSets( const std::string& aText, const RULE_SET_EDIT& edit )
{
    std::string           t = aText.empty() ? std::string( "(version 1)\n" ) : aText;
    std::vector<RULE_SET> sets = RuleSets( t );
    std::string           name = trim( edit.set );
    std::string           customBody = sets[0].body;
    std::vector<BLOCK>    blocks;

    for( size_t i = 1; i < sets.size(); i++ )
        blocks.push_back( { sets[i].name, sets[i].kind, sets[i].body, sets[i].enabled } );

    auto findBlock = [&]( const std::string& n ) -> int
    {
        for( size_t i = 0; i < blocks.size(); i++ )
        {
            if( blocks[i].name == n )
                return (int) i;
        }

        return -1;
    };

    int target = findBlock( name );

    if( name != CUSTOM_RULE_SET && target < 0 )
    {
        if( !edit.create && !edit.rules )
            throw RULE_SET_ERROR( "There is no rule set \"" + name + "\"." );

        if( !nameOk( name ) || isBuiltin( name ) )
        {
            throw RULE_SET_ERROR( "\"" + name
                                  + "\" cannot name a rule set (no #, at most 60 characters, not a built-in block's "
                                    "name)." );
        }

        blocks.push_back( { name, "set", "", true } );
        target = (int) blocks.size() - 1;
    }

    if( target >= 0 && blocks[target].kind != "set"
        && ( edit.rules || edit.rename || edit.enabled.has_value() || edit.remove ) )
    {
        throw RULE_SET_ERROR( blocks[target].name + " is written by its own dialog (Inspect > " + blocks[target].name
                              + "); it can be checked as a set but not edited here." );
    }

    // move rules: cut each named rule out of where it is (on or off), add it to the target
    if( edit.rules && !edit.rules->empty() )
    {
        std::set<std::string>    want( edit.rules->begin(), edit.rules->end() );
        std::vector<std::string> moved;
        std::set<std::string>    found;

        auto cut = [&]( const std::string& body, bool off ) -> std::string
        {
            std::string             src = off ? unComment( body ) : body;
            std::vector<RULE_CHUNK> ch;

            for( const RULE_CHUNK& c : RuleChunks( src ) )
            {
                if( c.rule && want.count( *c.rule ) )
                    ch.push_back( c );
            }

            if( ch.empty() )
                return body;

            std::string s = src;

            for( auto it = ch.rbegin(); it != ch.rend(); ++it )
            {
                moved.insert( moved.begin(), it->text );
                found.insert( *it->rule );
                s = s.substr( 0, it->start ) + s.substr( it->end );
            }

            s = squeeze( s );
            return off ? comment( s ) : s;
        };

        customBody = cut( customBody, false );

        for( int i = 0; i < (int) blocks.size(); i++ )
        {
            if( blocks[i].kind == "set" && i != target )
                blocks[i].body = cut( blocks[i].body, !blocks[i].enabled );
        }

        std::vector<std::string> missing;

        for( const std::string& r : want )
        {
            if( found.count( r ) )
                continue;

            std::string where = target >= 0 ? ( blocks[target].enabled ? blocks[target].body
                                                                        : unComment( blocks[target].body ) )
                                            : customBody;
            std::vector<std::string> there = ruleNames( where );

            if( std::find( there.begin(), there.end(), r ) == there.end() )
                missing.push_back( r );
        }

        if( !missing.empty() )
        {
            // the web lists them in the order asked (a Set keeps insertion order)
            std::vector<std::string> ordered;

            for( const std::string& r : *edit.rules )
            {
                if( std::find( missing.begin(), missing.end(), r ) != missing.end()
                    && std::find( ordered.begin(), ordered.end(), r ) == ordered.end() )
                {
                    ordered.push_back( r );
                }
            }

            std::vector<std::string> quoted;

            for( const std::string& m : ordered )
                quoted.push_back( "\"" + m + "\"" );

            bool hasBuiltin = std::any_of( blocks.begin(), blocks.end(),
                                           []( const BLOCK& b ) { return b.kind != "set"; } );
            throw RULE_SET_ERROR( "No rule named " + join( quoted, ", " ) + " in the rules file"
                                  + ( hasBuiltin ? " outside the Constraint Manager, matrix and fab blocks" : "" )
                                  + "." );
        }

        std::string add = join( moved, "\n" );

        if( target < 0 )
        {
            customBody = trimEnd( customBody ) + ( add.empty() ? std::string() : "\n\n" + add );
        }
        else
        {
            BLOCK& tb = blocks[target];
            tb.body = trimEnd( tb.body ) + ( add.empty() ? std::string() : "\n" + ( tb.enabled ? add : comment( add ) ) );
        }
    }

    if( target >= 0 && edit.enabled.has_value() && *edit.enabled != blocks[target].enabled )
    {
        BLOCK& tb = blocks[target];
        tb.body = *edit.enabled ? unComment( tb.body ) : comment( tb.body );
        tb.enabled = *edit.enabled;
    }

    if( target >= 0 && edit.rename )
    {
        std::string nn = trim( *edit.rename );

        if( !nameOk( nn ) || nn == CUSTOM_RULE_SET || isBuiltin( nn ) )
            throw RULE_SET_ERROR( "\"" + nn + "\" cannot name a rule set." );

        for( int i = 0; i < (int) blocks.size(); i++ )
        {
            if( i != target && blocks[i].name == nn )
                throw RULE_SET_ERROR( "There is already a rule set \"" + nn + "\"." );
        }

        blocks[target].name = nn;
    }

    if( target >= 0 && edit.remove )
    {
        BLOCK gone = blocks[target];
        blocks.erase( blocks.begin() + target );

        if( !edit.dropRules )
        {
            std::vector<std::string> texts;

            for( const RULE_CHUNK& c : RuleChunks( gone.enabled ? gone.body : unComment( gone.body ) ) )
            {
                if( c.rule )
                    texts.push_back( c.text );
            }

            std::string back = join( texts, "\n" );

            if( !back.empty() )
                customBody = trimEnd( customBody ) + "\n\n" + back;
        }
    }

    if( name == CUSTOM_RULE_SET && ( edit.rename || edit.remove || edit.enabled.has_value() ) )
    {
        throw RULE_SET_ERROR( "Custom rules are the rules outside every set; they cannot be renamed, removed or "
                              "switched off (move them into a set first)." );
    }

    return rebuild( t, customBody, blocks );
}


std::optional<std::string> RuleOfMessage( const std::string& aText )
{
    static const std::regex re( R"(\brule '((?:[^'\\]|\\.)*)')" );
    std::smatch             m;

    if( std::regex_search( aText, m, re ) )
        return m[1].str();

    return std::nullopt;
}

} // namespace ANALYSIS
