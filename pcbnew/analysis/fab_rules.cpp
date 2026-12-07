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


#include "fab_rules.h"
#include "board_physics.h"

#include <cctype>
#include <cmath>
#include <regex>

namespace ANALYSIS
{

std::optional<double> FAB_PROCESS::Field( const std::string& f ) const
{
    if( f == "track" )         return track;
    if( f == "clearance" )     return clearance;
    if( f == "viaDrill" )      return viaDrill;
    if( f == "viaDiameter" )   return viaDiameter;
    if( f == "viaAnnular" )    return viaAnnular;
    if( f == "pthAnnular" )    return pthAnnular;
    if( f == "holeToHole" )    return holeToHole;
    if( f == "padHoleToHole" ) return padHoleToHole;
    if( f == "holeToCopper" )  return holeToCopper;
    if( f == "edge" )          return edge;
    if( f == "npthDrill" )     return npthDrill;
    if( f == "silkWidth" )     return silkWidth;
    if( f == "textHeight" )    return textHeight;
    if( f == "silkToPad" )     return silkToPad;
    if( f == "maskWeb" )       return maskWeb;
    return std::nullopt;
}


// The fabs' published standard-process minimums (their capability pages, read 2026-11-29): FAB_PROCESSES in
// fab-capabilities-model.ts.
const std::vector<FAB_PROCESS>& FabProcesses()
{
    static const std::vector<FAB_PROCESS> list = []()
    {
        std::vector<FAB_PROCESS> l;
        auto add = [&]( FAB_PROCESS p ) { l.push_back( std::move( p ) ); };
        const auto none = std::nullopt;

        add( { "jlcpcb-2", "JLCPCB", "JLCPCB, 1-2 layers", "https://jlcpcb.com/capabilities/pcb-capabilities",
               0.1, 0.1, 0.15, 0.25, 0.05, 0.18, 0.2, 0.45, none, 0.2, 0.5, 0.15, 1.0, 0.15, 0.1,
               "Drills under 0.3 mm and tracks under 0.127 mm cost extra on 2-layer boards. The edge figure is for "
               "routed edges; V-scored edges need 0.4 mm." } );
        add( { "jlcpcb-4", "JLCPCB", "JLCPCB, 4-6 layers", "https://jlcpcb.com/capabilities/pcb-capabilities",
               0.09, 0.09, 0.15, 0.25, 0.05, 0.15, 0.2, 0.45, 0.2, 0.2, 0.5, 0.15, 1.0, 0.15, 0.1,
               "Inner-layer copper keeps 0.2 mm from via holes and 0.3 mm from plated pad holes. V-scored edges need "
               "0.4 mm." } );
        add( { "pcbway", "PCBWay", "PCBWay, standard", "https://www.pcbway.com/capabilities.html",
               0.1, 0.1, 0.15, 0.45, 0.15, 0.15, 0.25, none, none, 0.25, none, 0.15, 0.8, none, none,
               "Drills under 0.2 mm cost extra. PCBWay publishes no standard figure for via pads, hole spacing or "
               "edge clearance: the via pad is the drill plus its 0.15 mm annular ring, and spacing and edge are its "
               "advanced-process numbers." } );
        add( { "oshpark-2", "OSH Park", "OSH Park, 2 layers", "https://docs.oshpark.com/services/two-layer/",
               0.1524, 0.1524, 0.254, 0.508, 0.127, 0.127, 0.127, none, none, 0.381, none, 0.127, none, none, 0.1016,
               "6 mil tracks and spaces, 10 mil drills, 5 mil annular rings, 15 mil from the edge." } );
        add( { "oshpark-4", "OSH Park", "OSH Park, 4 layers", "https://docs.oshpark.com/services/four-layer/",
               0.127, 0.127, 0.254, 0.4572, 0.1016, 0.1016, 0.127, none, 0.254, 0.381, none, 0.127, none, none, 0.1016,
               "5 mil tracks and spaces, 10 mil drills, 4 mil annular rings, 15 mil from the edge." } );
        return l;
    }();

    return list;
}


const FAB_PROCESS* FabById( const std::string& aId )
{
    for( const FAB_PROCESS& p : FabProcesses() )
    {
        if( p.id == aId )
            return &p;
    }

    return nullptr;
}


const FAB_PROCESS& SuggestProcess( int aCopperLayers, const std::string& aHint )
{
    std::string h;

    for( char c : aHint )
        h += (char) std::tolower( (unsigned char) c );

    bool multi = aCopperLayers > 2;

    if( h.find( "pcbway" ) != std::string::npos )
        return *FabById( "pcbway" );

    if( std::regex_search( h, std::regex( "osh ?park" ) ) )
        return *FabById( multi ? "oshpark-4" : "oshpark-2" );

    return *FabById( multi ? "jlcpcb-4" : "jlcpcb-2" );
}


const std::vector<FAB_KEY>& FabProjectKeys()
{
    static const std::vector<FAB_KEY> keys = {
        { "min_track_width", "track", "Minimum track width" },
        { "min_clearance", "clearance", "Minimum clearance" },
        { "min_through_hole_diameter", "viaDrill", "Minimum through hole" },
        { "min_via_diameter", "viaDiameter", "Minimum via diameter" },
        { "min_via_annular_width", "viaAnnular", "Minimum via annular width" },
        { "min_hole_to_hole", "holeToHole", "Minimum hole to hole" },
        { "min_hole_clearance", "holeToCopper", "Minimum hole clearance" },
        { "min_copper_edge_clearance", "edge", "Copper to edge clearance" },
        { "min_text_height", "textHeight", "Minimum text height" },
        { "min_text_thickness", "silkWidth", "Minimum text thickness" },
    };

    return keys;
}


std::vector<CAP_ROW> CapRows( const FAB_PROCESS& aProc, const std::map<std::string, double>& aRules )
{
    std::vector<CAP_ROW> rows;

    for( const FAB_KEY& k : FabProjectKeys() )
    {
        CAP_ROW r;
        r.key = k.key;
        r.label = k.label;
        r.value = aProc.Field( k.field );

        auto it = aRules.find( k.key );

        if( it != aRules.end() )
            r.current = it->second;

        r.tighter = r.value && ( !r.current || *r.current < *r.value - 1e-9 );
        rows.push_back( r );
    }

    return rows;
}


std::string RuleMm( double v )
{
    return Num( std::round( v * 10000 ) / 10000, 4 ) + "mm";
}


const char* const FAB_BLOCK_BEGIN =
        "# --- Junction fab rules: begin (written by Fab Capabilities; edit there, not here) ---";
const char* const FAB_BLOCK_END = "# --- Junction fab rules: end ---";


std::string FabRules( const FAB_PROCESS& p, double aPartSpacing )
{
    std::vector<std::string> r = { "# " + p.name + ": " + p.url };

    auto rule = [&]( const std::string& aName, const std::string& aBody )
    {
        r.push_back( "(rule \"" + aName + "\"\n\t" + aBody + ")" );
    };

    rule( p.fab + ": pad annular ring",
          "(constraint annular_width (min " + RuleMm( p.pthAnnular ) + "))\n\t(condition \"A.Type == 'Pad'\")" );

    if( p.npthDrill )
    {
        rule( p.fab + ": NPTH drill", "(constraint hole_size (min " + RuleMm( *p.npthDrill )
                                              + "))\n\t(condition \"A.Type == 'Pad' && !A.isPlated()\")" );
    }

    if( p.padHoleToHole )
    {
        rule( p.fab + ": pad hole spacing", "(constraint hole_to_hole (min " + RuleMm( *p.padHoleToHole )
                                                    + "))\n\t(condition \"A.Type == 'Pad' && B.Type == 'Pad'\")" );
    }

    if( p.silkToPad )
    {
        rule( p.fab + ": silkscreen to pads",
              "(layer outer)\n\t(constraint silk_clearance (min " + RuleMm( *p.silkToPad ) + "))" );
    }

    if( p.maskWeb )
        rule( p.fab + ": solder mask web", "(constraint solder_mask_sliver (min " + RuleMm( *p.maskWeb ) + "))" );

    rule( p.fab + ": silkscreen line width", "(layer outer)\n\t(constraint line_width (min " + RuleMm( p.silkWidth )
                                                     + "))\n\t(condition \"A.Layer == '?.Silkscreen'\")" );

    if( aPartSpacing > 0 )
    {
        rule( "Assembly: part to part spacing",
              "(constraint courtyard_clearance (min " + RuleMm( aPartSpacing ) + "))" );
    }

    std::string out;

    for( size_t i = 0; i < r.size(); i++ )
        out += ( i ? "\n" : "" ) + r[i];

    return out;
}


static bool isWs( char c )
{
    return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v';
}


static std::string trimEnd( std::string s )
{
    while( !s.empty() && isWs( s.back() ) )
        s.pop_back();

    return s;
}


std::string WithManagedBlock( const std::string& aDru, const std::string& aBegin, const std::string& aEnd,
                              const std::string& aBlock )
{
    std::string text = aDru;
    size_t      b = text.find( aBegin );
    size_t      e = b != std::string::npos ? text.find( aEnd, b ) : std::string::npos;

    if( b != std::string::npos && e != std::string::npos )
    {
        std::string head = text.substr( 0, b );
        std::string tail = text.substr( e + aEnd.size() );

        if( !head.empty() && head.back() == '\n' )
        {
            while( !head.empty() && head.back() == '\n' )
                head.pop_back();

            head += '\n';
        }

        size_t lead = 0;

        while( lead < tail.size() && tail[lead] == '\n' )
            lead++;

        text = head + tail.substr( lead );

        // runs of three or more newlines become two
        std::string squeezed;
        size_t      run = 0;

        for( char c : text )
        {
            run = c == '\n' ? run + 1 : 0;

            if( run <= 2 )
                squeezed += c;
        }

        text = squeezed;
    }

    if( !std::regex_search( text, std::regex( "^\\s*\\(version\\s+\\d+\\)" ) ) )
    {
        size_t lead = 0;

        while( lead < text.size() && isWs( text[lead] ) )
            lead++;

        text = "(version 1)\n" + text.substr( lead );
    }

    if( aBlock.empty() )
        return trimEnd( text ) + "\n";

    return trimEnd( text ) + "\n\n" + aBegin + "\n" + aBlock + "\n" + aEnd + "\n";
}


std::string ManagedBlock( const std::string& aDru, const std::string& aBegin, const std::string& aEnd )
{
    size_t b = aDru.find( aBegin );

    if( b == std::string::npos )
        return "";

    size_t e = aDru.find( aEnd, b );
    size_t from = b + aBegin.size();
    return aDru.substr( from, e == std::string::npos ? std::string::npos : e - from );
}


std::string WithFabBlock( const std::string& aDru, const std::string& aBlock )
{
    return WithManagedBlock( aDru, FAB_BLOCK_BEGIN, FAB_BLOCK_END, aBlock );
}


const FAB_PROCESS* AppliedFab( const std::string& aDru )
{
    size_t b = aDru.find( FAB_BLOCK_BEGIN );

    if( b == std::string::npos )
        return nullptr;

    std::string rest = aDru.substr( b + std::string( FAB_BLOCK_BEGIN ).size() );

    // /^# (.+?): https?:/m: the first line that starts "# " and names a URL
    size_t at = 0;

    while( at <= rest.size() )
    {
        size_t      eol = rest.find( '\n', at );
        std::string line = rest.substr( at, eol == std::string::npos ? std::string::npos : eol - at );

        if( line.rfind( "# ", 0 ) == 0 )
        {
            std::smatch m;

            if( std::regex_search( line, m, std::regex( "^# (.+?): https?:" ) ) )
            {
                for( const FAB_PROCESS& p : FabProcesses() )
                {
                    if( p.name == m[1].str() )
                        return &p;
                }

                return nullptr;
            }
        }

        if( eol == std::string::npos )
            break;

        at = eol + 1;
    }

    return nullptr;
}


const char* const MATRIX_BEGIN =
        "# --- Junction clearance matrix: begin (written by Clearance Matrix; edit there, not here) ---";
const char* const MATRIX_END = "# --- Junction clearance matrix: end ---";


static std::string quoteClass( const std::string& s )
{
    std::string out;

    for( char c : s )
    {
        if( c == '\\' || c == '\'' )
            out += '\\';

        out += c;
    }

    return out;
}


std::string MatrixRules( const std::vector<MATRIX_CELL>& aCells )
{
    std::string out;

    for( const MATRIX_CELL& c : aCells )
    {
        if( !( c.mm > 0 ) )
            continue;

        if( !out.empty() )
            out += "\n";

        out += "(rule \"Clearance matrix: " + c.a + " to " + c.b + "\"\n\t(constraint clearance (min "
               + Num( std::round( c.mm * 10000 ) / 10000, 4 ) + "mm))\n\t(condition \"A.hasNetclass('"
               + quoteClass( c.a ) + "') && B.hasNetclass('" + quoteClass( c.b ) + "')\"))";
    }

    return out;
}


std::vector<MATRIX_CELL> ReadMatrix( const std::string& aDru )
{
    std::string              block = ManagedBlock( aDru, MATRIX_BEGIN, MATRIX_END );
    std::vector<MATRIX_CELL> out;
    static const std::regex  re( "\\(constraint clearance \\(min ([\\d.]+)mm\\)\\)\\s*\\(condition "
                                 "\"A\\.hasNetclass\\('((?:[^'\\\\]|\\\\.)*)'\\) && "
                                 "B\\.hasNetclass\\('((?:[^'\\\\]|\\\\.)*)'\\)\"\\)" );

    auto un = []( const std::string& s )
    {
        std::string o;

        for( size_t i = 0; i < s.size(); i++ )
        {
            if( s[i] == '\\' && i + 1 < s.size() )
                i++;

            o += s[i];
        }

        return o;
    };

    for( std::sregex_iterator it( block.begin(), block.end(), re ), end; it != end; ++it )
    {
        MATRIX_CELL c;
        c.a = un( ( *it )[2].str() );
        c.b = un( ( *it )[3].str() );

        try
        {
            c.mm = std::stod( ( *it )[1].str() );
        }
        catch( ... )
        {
            c.mm = std::nan( "" );
        }

        out.push_back( c );
    }

    return out;
}


std::string WithMatrix( const std::string& aDru, const std::vector<MATRIX_CELL>& aCells )
{
    return WithManagedBlock( aDru, MATRIX_BEGIN, MATRIX_END, MatrixRules( aCells ) );
}

} // namespace ANALYSIS
