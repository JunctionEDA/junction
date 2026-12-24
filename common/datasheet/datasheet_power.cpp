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

#include <datasheet/datasheet_power.h>

#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <cstring>
#include <regex>
#include <set>

#include <nlohmann/json.hpp>

using json = nlohmann::json;

namespace DATASHEET
{

namespace
{

std::string lowerOf( std::string s )
{
    for( char& c : s )
        c = (char) tolower( (unsigned char) c );

    return s;
}


std::string upperOf( std::string s )
{
    for( char& c : s )
        c = (char) toupper( (unsigned char) c );

    return s;
}


/// Letters and digits only, upper case: "SOT-23-5" -> "SOT235".
std::string alnum( const std::string& s )
{
    std::string out;

    for( char c : s )
        if( isalnum( (unsigned char) c ) )
            out += (char) toupper( (unsigned char) c );

    return out;
}


/// Greek letters and dashes the tables use, folded to ASCII so that the patterns stay plain.
std::string fold( const std::string& s )
{
    static const std::vector<std::pair<std::string, std::string>> MAP = {
        { "\xCE\xB8", "theta" }, { "\xCE\x98", "theta" }, { "\xCF\x91", "theta" }, { "\xCF\x88", "psi" },
        { "\xCE\xA8", "psi" },   { "\xC2\xB5", "u" },     { "\xCE\xBC", "u" },     { "\xE2\x80\x93", "-" },
        { "\xE2\x80\x94", "-" }, { "\xE2\x88\x92", "-" }, { "\xE2\x80\x90", "-" }, { "\xC2\xB0", "deg" },
        { "\xE2\x84\x83", "degC" }
    };

    std::string out = s;

    for( const auto& [from, to] : MAP )
    {
        size_t at = 0;

        while( ( at = out.find( from, at ) ) != std::string::npos )
        {
            out.replace( at, from.size(), to );
            at += to.size();
        }
    }

    return out;
}


/// A number as a table cell writes it ("1.55", "-40", "0,5", "±2000", "<1"); NAN when the cell is not one.
double cellNumber( const std::string& aText, std::string* aUnit = nullptr )
{
    std::string t = fold( aText );

    while( !t.empty() && ( t.back() == ',' || t.back() == ';' || t.back() == ')' ) )
        t.pop_back();

    if( t.compare( 0, 2, "\xC2\xB1" ) == 0 )
        t = t.substr( 2 );

    if( t.empty() )
        return NAN;

    std::string n;
    size_t      i = 0;

    if( t[0] == '-' || t[0] == '+' )
        n += t[i++];

    bool digits = false, dot = false;

    for( ; i < t.size(); i++ )
    {
        char c = t[i];

        if( isdigit( (unsigned char) c ) )
        {
            n += c;
            digits = true;
        }
        else if( ( c == '.' || c == ',' ) && !dot && i + 1 < t.size() && isdigit( (unsigned char) t[i + 1] ) )
        {
            n += '.';
            dot = true;
        }
        else
        {
            break;
        }
    }

    if( !digits )
        return NAN;

    std::string rest = t.substr( i );

    // a number with a unit stuck to it ("35uA", "1.2V"); anything else after it ("8M", "16MHz", "x16") is not a value
    if( !rest.empty() )
    {
        if( !aUnit )
            return NAN;

        static const std::set<std::string> UNITS = { "nA", "uA", "mA", "A", "mW", "W", "uW", "mV", "V", "%",
                                                     "degC/W", "K/W", "degC", "C/W", "C" };

        if( !UNITS.count( rest ) )
            return NAN;

        *aUnit = rest;
    }

    return strtod( n.c_str(), nullptr );
}


/// The unit a cell names, as a scale to SI and a kind: 'A' current, 'W' power, 'V' voltage, 'T' thermal resistance,
/// 'C' temperature, '%' percent.  0 when it is none of these.
char unitOf( const std::string& aCell, double& aScale )
{
    std::string u = fold( aCell );

    while( !u.empty() && ( u.back() == ',' || u.back() == '.' || u.back() == ')' ) )
        u.pop_back();

    if( !u.empty() && u.front() == '(' )
        u.erase( 0, 1 );

    aScale = 1;

    if( u == "nA" ) { aScale = 1e-9; return 'A'; }
    if( u == "uA" ) { aScale = 1e-6; return 'A'; }
    if( u == "mA" ) { aScale = 1e-3; return 'A'; }
    if( u == "A" ) return 'A';
    if( u == "uW" ) { aScale = 1e-6; return 'W'; }
    if( u == "mW" ) { aScale = 1e-3; return 'W'; }
    if( u == "W" ) return 'W';
    if( u == "mV" ) { aScale = 1e-3; return 'V'; }
    if( u == "V" ) return 'V';
    if( u == "degC/W" || u == "K/W" || u == "C/W" || u == "degCW" ) return 'T';
    if( u == "degC" || u == "C" || u == "degc" ) return 'C';
    if( u == "%" ) return '%';

    return 0;
}


struct WORD
{
    double      x0, x1, y;
    std::string text;

    double cx() const { return ( x0 + x1 ) / 2; }
};

struct LINE
{
    double            y = 0;
    std::vector<WORD> words;

    std::string text( double aFrom = -1e9, double aTo = 1e9 ) const
    {
        std::string out;

        for( const WORD& w : words )
            if( w.cx() >= aFrom && w.cx() <= aTo )
                out += ( out.empty() ? "" : " " ) + w.text;

        return out;
    }
};


std::vector<LINE> linesOf( const PDF_PAGE& aPage )
{
    std::vector<const PDF_WORD*> horiz;

    for( const PDF_WORD& w : aPage.words )
        if( w.dir == 0 && !w.text.empty() )
            horiz.push_back( &w );

    std::stable_sort( horiz.begin(), horiz.end(), []( const PDF_WORD* a, const PDF_WORD* b ) { return a->y < b->y; } );

    std::vector<LINE>   lines;
    std::vector<double> sizes;

    for( const PDF_WORD* w : horiz )
    {
        if( lines.empty() || std::fabs( lines.back().y - w->y ) > 0.4 * std::max( 1.0, std::min( sizes.back(), w->size ) ) )
        {
            lines.emplace_back();
            lines.back().y = w->y;
            sizes.push_back( w->size );
        }

        lines.back().words.push_back( { w->x0, w->x1, w->y, w->text } );
    }

    for( LINE& l : lines )
        std::stable_sort( l.words.begin(), l.words.end(), []( const WORD& a, const WORD& b ) { return a.x0 < b.x0; } );

    return lines;
}


bool has( const std::string& aLower, const char* aRegex )
{
    return std::regex_search( aLower, std::regex( aRegex ) );
}


/// A table's column headings: where MIN, TYP, MAX and UNIT stand.
struct HEADER
{
    double min = NAN, typ = NAN, max = NAN, unit = NAN;

    bool valid() const
    {
        return ( !std::isnan( min ) + !std::isnan( typ ) + !std::isnan( max ) ) >= 2
               || ( !std::isnan( typ ) && !std::isnan( unit ) ) || ( !std::isnan( max ) && !std::isnan( unit ) );
    }

    double first() const
    {
        double f = 1e9;

        for( double v : { min, typ, max } )
            if( !std::isnan( v ) )
                f = std::min( f, v );

        return f;
    }

    double last() const
    {
        double f = -1e9;

        for( double v : { min, typ, max } )
            if( !std::isnan( v ) )
                f = std::max( f, v );

        return f;
    }
};


HEADER headerOf( const LINE& aLine )
{
    HEADER h;

    for( const WORD& w : aLine.words )
    {
        std::string t = lowerOf( w.text );

        while( !t.empty() && ( t.back() == '.' || t.back() == ':' ) )
            t.pop_back();

        if( t == "min" || t == "minimum" )
            h.min = w.cx();
        else if( t == "typ" || t == "typical" || t == "nom" )
            h.typ = w.cx();
        else if( t == "max" || t == "maximum" )
            h.max = w.cx();
        else if( t == "unit" || t == "units" )
            h.unit = w.cx();
    }

    return h;
}


/// One value row of a MIN / TYP / MAX table, before it is known what it is.
struct RAW
{
    std::string label, context, caption;
    double      min = NAN, typ = NAN, max = NAN;
    char        kind = 0;
    double      scale = 1;
    int         page = 0;
};


struct HINT_KEYS
{
    std::string mpn, mpnKey, tiCode, grade, width, die, fpKey, fpFamily;
    int         pins = 0;
};


HINT_KEYS hintKeys( const POWER_HINTS& h )
{
    HINT_KEYS k;
    k.mpn = upperOf( h.mpn );
    k.mpnKey = alnum( h.mpn );
    k.pins = h.pins;

    std::smatch m;

    // TI's package letters: the letters after the part number's last digits, less the reel letter
    // (TLV62569DBVR -> DBV, TPS51200DRCR -> DRC, TLV75518PDBVR -> DBV)
    if( std::regex_search( k.mpn, m, std::regex( R"(\d[A-Z]*?([A-Z]{3})[RT]?(?:[-:].*)?$)" ) ) )
        k.tiCode = m[1].str();

    // Micron's die revision after the colon: MT41K256M16TW-107:P -> P
    if( std::regex_search( k.mpn, m, std::regex( R"(:([A-Z])$)" ) ) )
        k.die = m[1].str();

    // a DRAM's speed grade and width: MT41K256M16TW-107 -> "-107", x16
    if( std::regex_search( k.mpn, m, std::regex( R"(-(\d{2,3}[A-Z]?)(?::|$|\s))" ) ) )
        k.grade = "-" + m[1].str();
    else if( std::regex_search( k.mpn, m, std::regex( R"(-(\d{2,3}[A-Z]{0,2})\b)" ) ) )
        k.grade = "-" + m[1].str();

    if( std::regex_search( k.mpn, m, std::regex( R"(\d+M(4|8|16|32)[A-Z])" ) ) )
        k.width = "X" + m[1].str();

    std::string fp = h.footprint;
    size_t      colon = fp.find( ':' );

    if( colon != std::string::npos )
        fp = fp.substr( colon + 1 );

    k.fpKey = alnum( fp );

    static const char* FAMS[] = { "WLCSP", "D2PAK", "DPAK", "TO263", "TO252", "TO220", "SOT23", "SOT223", "SOT89",
                                  "SC70",  "SOT",   "VQFN", "WQFN", "UQFN", "QFN",   "VSON",  "WSON",  "DFN",
                                  "SON",   "TSSOP", "MSOP", "SSOP", "SOIC", "LQFP",  "TQFP",  "QFP",   "BGA",
                                  "LGA",   "SOD",   "SMA",  "SMB",  "SMC",  "CSP" };

    for( const char* f : FAMS )
    {
        if( k.fpKey.find( f ) != std::string::npos )
        {
            k.fpFamily = f;
            break;
        }
    }

    return k;
}


/// How well a column or row heading names the part's package.
int packageScore( const std::string& aHeading, const HINT_KEYS& k )
{
    std::string h = alnum( fold( aHeading ) );
    int         s = 0;

    if( !k.tiCode.empty() && h.find( k.tiCode ) != std::string::npos )
        s += 4;

    if( !k.fpFamily.empty() && h.find( k.fpFamily ) != std::string::npos )
        s += 2;

    if( k.pins > 0 )
    {
        std::string n = std::to_string( k.pins );
        std::smatch m;
        std::string hl = lowerOf( aHeading );

        if( std::regex_search( hl, m, std::regex( R"((\d+)\s*-?\s*(pins?|leads?|balls?|l\b))" ) ) && m[1].str() == n )
            s += 3;
        else if( !k.fpFamily.empty() && h.find( k.fpFamily + n ) != std::string::npos )
            s += 2;
    }

    if( !k.fpKey.empty() && h.find( k.fpKey ) != std::string::npos )
        s += 3;

    return s;
}


/// The heading above a column at x (the words of up to two heading lines over it).
std::string columnHeading( const std::vector<LINE>& aLines, size_t aRow, double x, double aHalf, int aUp = 8 )
{
    std::string out;

    for( int i = (int) aRow - 1, n = 0; i >= 0 && n < aUp; i--, n++ )
    {
        const LINE& l = aLines[i];

        if( aLines[aRow].y - l.y > 120 )
            break;

        std::string here;
        bool        numeric = false;

        for( const WORD& w : l.words )
        {
            if( std::fabs( w.cx() - x ) <= aHalf )
            {
                if( !std::isnan( cellNumber( w.text ) ) && w.text.find( '(' ) == std::string::npos )
                    numeric = true;

                here += ( here.empty() ? "" : " " ) + w.text;
            }
        }

        if( numeric )
            continue;   // another row of the table

        if( !here.empty() )
            out = here + ( out.empty() ? "" : " " + out );
    }

    return out;
}


void keep( POWER_ROW& aInto, const POWER_ROW& aRow, bool aPreferHigher )
{
    if( !aInto.has() || ( aPreferHigher && aRow.upper() > aInto.upper() ) )
        aInto = aRow;
}


POWER_ROW rowOf( const RAW& r )
{
    POWER_ROW p;
    p.min = r.min * r.scale;
    p.typ = r.typ * r.scale;
    p.max = r.max * r.scale;
    p.page = r.page;
    p.label = r.label.empty() ? r.context : r.label;

    if( p.label.size() > 120 )
        p.label = p.label.substr( 0, 117 ) + "...";

    return p;
}


static const double RATES[] = { 400, 533, 667, 800, 1066, 1333, 1600, 1866, 2133, 2400, 2666, 2933, 3200, 3733, 4266 };

} // namespace


POWER_FACTS ReadPowerFacts( const PDF_TEXT& aText, const POWER_HINTS& aHints )
{
    POWER_FACTS out;
    HINT_KEYS   k = hintKeys( aHints );
    out.pages = aText.pageCount;

    std::vector<RAW>                      raws;
    std::map<std::string, int>            partCount;

    struct THERMAL_CAND
    {
        char        which;   ///< 'a' ja, 'b' jb, 'c' jc top, 't' psi jt, 'p' psi jb
        double      value;
        std::string heading;
        int         score;
        int         page;
        int         order;
        double      x;
    };

    std::vector<THERMAL_CAND> thermal;
    std::map<std::string, int> iddRank;
    int                       order = 0;

    for( size_t pi = 0; pi < aText.pages.size(); pi++ )
    {
        const int         page = (int) pi + 1;
        std::vector<LINE> lines = linesOf( aText.pages[pi] );
        HEADER            hdr;
        std::string       caption;
        size_t            segStart = 0;

        // ---- the part number the first page leads with
        if( pi == 0 )
        {
            for( const LINE& l : lines )
                for( const WORD& w : l.words )
                    if( std::regex_match( w.text, std::regex( R"([A-Z]{2,}[0-9][A-Z0-9-]{2,})" ) ) )
                        partCount[w.text]++;
        }

        struct SEGMENT
        {
            size_t a, b;   ///< [a, b) lines under one header
            HEADER h;
        };

        std::vector<SEGMENT> segments;

        char   lastWhich = 0;   ///< the thermal metric of a row per package, for the rows under it
        size_t lastLi = 0;

        for( size_t li = 0; li < lines.size(); li++ )
        {
            const LINE& l = lines[li];
            std::string low = lowerOf( fold( l.text() ) );
            HEADER      h = headerOf( l );

            if( h.valid() )
            {
                if( hdr.valid() )
                    segments.push_back( { segStart, li, hdr } );

                hdr = h;
                segStart = li + 1;
                continue;
            }

            if( std::regex_search( low, std::regex( R"(^(table|figure)\s+\d)" ) ) && hdr.valid() )
            {
                segments.push_back( { segStart, li, hdr } );
                hdr = HEADER();
            }

            // ---- efficiency, from the first pages' features ("Up to 95% efficiency")
            if( page <= 3 && low.find( "efficien" ) != std::string::npos )
            {
                std::smatch m;
                std::string s = low;

                while( std::regex_search( s, m, std::regex( R"((\d{2}(?:\.\d)?)\s*%)" ) ) )
                {
                    double v = strtod( m[1].str().c_str(), nullptr ) / 100;

                    if( v > 0.5 && v < 1 && ( std::isnan( out.efficiency ) || v - 0.05 > out.efficiency ) )
                    {
                        out.efficiency = v - ( low.find( "up to" ) != std::string::npos || low.find( "peak" ) != std::string::npos ? 0.06 : 0.03 );
                        out.efficiencyPage = page;
                    }

                    s = m.suffix();
                }
            }

            // ---- DRAM speed grades: "-107 ... 1866" on one line, or "DDR3-1600"
            for( size_t wi = 0; wi < l.words.size(); wi++ )
            {
                std::string t = upperOf( l.words[wi].text );

                if( !std::regex_match( t, std::regex( R"(-\d{2,3}[A-Z]{0,2})" ) ) )
                    continue;

                for( size_t wj = wi + 1; wj < l.words.size(); wj++ )
                {
                    std::smatch m;
                    std::string u = upperOf( l.words[wj].text );

                    if( std::regex_search( u, m, std::regex( R"(^(?:DDR\d?L?-)?(\d{3,4})$)" ) ) )
                    {
                        double r = strtod( m[1].str().c_str(), nullptr );

                        if( std::find( std::begin( RATES ), std::end( RATES ), r ) != std::end( RATES ) )
                        {
                            if( !out.speedGrades.count( t ) )
                                out.speedGrades[t] = r;

                            break;
                        }
                    }
                }
            }

            // ---- thermal resistances: a row per metric, a column per package (TI), or a row per package (ST)
            {
                char which = 0;
                if( has( low, R"(junction[- ](to[- ])?ambient|r\s*(theta|th)\s*\(?\s*j\s*-?\s*a\b|theta\s*j\s*-?\s*a\b|\btheta_?ja\b|rthja|rth\(j-a\)|rthj-amb)" ) )
                    which = 'a';
                else if( has( low, R"(junction[- ](to[- ])?board.*(resistance)|r\s*theta\s*jb|theta\s*jb\b|rthjb)" ) )
                    which = 'b';
                else if( has( low, R"(junction[- ]to[- ]top|psi\s*jt|psijt)" ) )
                    which = 't';
                else if( has( low, R"(junction[- ]to[- ]board.*(parameter)|psi\s*jb|psijb)" ) )
                    which = 'p';
                else if( has( low, R"(junction[- ]to[- ]case\s*\(?top|r\s*theta\s*jc\s*\(?top|theta\s*jc\s*\(?top)" )
                         || ( has( low, R"(junction[- ](to[- ])?case|theta\s*jc\b|rthjc)" ) && !has( low, R"(bot)" ) ) )
                    which = 'c';

                // SiLabs: "Thermal Resistance θJA QFN20 Packages 60" then "QFN24 Packages 30" on the rows under it
                if( !which && lastWhich && li - lastLi <= 3
                    && has( low, R"(^\s*(qfn|dfn|sot|soic|tssop|msop|bga|wlcsp|lga|son|qfp|lqfp|tqfp)\s*-?\d+)" ) )
                    which = lastWhich;

                if( which )
                {
                    lastWhich = which;
                    lastLi = li;
                }

                if( which && !has( low, R"(see|refer|note|defined|measured|calculated|characterization parameter\.)" ) )
                {
                    std::vector<const WORD*> nums;
                    bool                     unitHere = has( low, R"(degc/w|k/w|c/w)" );

                    for( const WORD& w : l.words )
                    {
                        std::string u;
                        double      v = cellNumber( w.text, &u );

                        if( !std::isnan( v ) && v > 0.05 && v < 2000 && ( u.empty() || u == "degC/W" || u == "K/W" || u == "C/W" ) )
                            nums.push_back( &w );
                    }

                    // a page about thermal metrics, or the unit on the row
                    bool thermalPage = unitHere;

                    if( !thermalPage )
                    {
                        for( const LINE& o : lines )
                        {
                            std::string ol = lowerOf( fold( o.text() ) );

                            if( has( ol, R"(degc/w|k/w|thermal metric|thermal information|thermal resistance)" ) )
                            {
                                thermalPage = true;
                                break;
                            }
                        }
                    }

                    // the value on a line of its own beside a label that wraps over several lines (ST's tables)
                    std::string around;

                    if( nums.empty() )
                    {
                        for( size_t j = li > 3 ? li - 3 : 0; j < lines.size() && j <= li + 3; j++ )
                        {
                            if( std::fabs( lines[j].y - l.y ) > 16 )
                                continue;

                            bool onlyNumbers = true;

                            for( const WORD& w : lines[j].words )
                            {
                                double s;

                                if( std::isnan( cellNumber( w.text ) ) && !unitOf( w.text, s ) )
                                    onlyNumbers = false;
                            }

                            if( onlyNumbers && j != li )
                            {
                                for( const WORD& w : lines[j].words )
                                    if( !std::isnan( cellNumber( w.text ) ) && nums.empty() )
                                        nums.push_back( &w );
                            }
                            else
                            {
                                around += " " + lines[j].text();
                            }
                        }
                    }

                    // TI tables with a block of rows measured on the EVM over the JEDEC block: the JEDEC
                    // figures are the ones comparable between parts
                    int evm = 0;

                    for( size_t j = li > 0 ? li - 1 : 0; j < lines.size() && j <= li + 1; j++ )
                        if( has( lowerOf( lines[j].text() ), R"(^\s*evm\b)" ) )
                            evm = -20;

                    if( thermalPage && !nums.empty() && nums.size() <= 8 )
                    {
                        double half = 30;

                        if( nums.size() > 1 )
                            for( size_t a = 1; a < nums.size(); a++ )
                                half = std::min( half, ( nums[a]->cx() - nums[a - 1]->cx() ) / 2 );

                        for( const WORD* n : nums )
                        {
                            std::string head = nums.size() > 1  ? columnHeading( lines, li, n->cx(), half )
                                               : !around.empty() ? around
                                                                 : l.text( -1e9, n->x0 - 1 );
                            thermal.push_back( { which, cellNumber( n->text ), head, packageScore( head, k ) + evm, page, order++,
                                                 n->cx() } );
                        }
                    }
                }
            }
        }

        if( hdr.valid() )
            segments.push_back( { segStart, lines.size(), hdr } );

        // ---- the MIN / TYP / MAX tables
        for( const SEGMENT& seg : segments )
        {
            const size_t  a = seg.a, b = seg.b;
            const HEADER& h = seg.h;

            double half = 28;
            double first = h.first(), last = h.last();
            double unitX = !std::isnan( h.unit ) ? h.unit : last + 35;

            // the caption: the nearest "Table n." line above the header
            caption.clear();

            for( int i = (int) a - 2; i >= 0 && i >= (int) a - 6; i-- )
            {
                std::string t = lowerOf( fold( lines[i].text() ) );

                if( has( t, R"(^table\s+\d)" ) || ( t.size() < 60 && has( t, R"(characteristics|consumption|ratings|conditions)" ) ) )
                {
                    caption = t;
                    break;
                }
            }

            struct UNIT_AT
            {
                double y;
                char   kind;
                double scale;
            };

            std::vector<UNIT_AT> units;

            for( size_t i = a; i < b; i++ )
            {
                for( const WORD& w : lines[i].words )
                {
                    double s;
                    char   kd = unitOf( w.text, s );

                    if( kd && w.cx() > last + 8 && std::fabs( w.cx() - unitX ) < 40 )
                        units.push_back( { lines[i].y, kd, s } );
                }
            }

            for( size_t i = a; i < b; i++ )
            {
                const LINE& l = lines[i];
                RAW         r;
                r.page = page;
                r.caption = caption;
                bool any = false;

                for( const WORD& w : l.words )
                {
                    std::string u;
                    double      v = cellNumber( w.text, &u );

                    if( std::isnan( v ) )
                        continue;

                    double x = w.cx();
                    double* slot = nullptr;
                    double  best = half;

                    for( auto [col, ptr] : { std::pair<double, double*>{ h.min, &r.min }, { h.typ, &r.typ }, { h.max, &r.max } } )
                    {
                        if( !std::isnan( col ) && std::fabs( col - x ) < best )
                        {
                            best = std::fabs( col - x );
                            slot = ptr;
                        }
                    }

                    if( slot )
                    {
                        *slot = v;
                        any = true;

                        if( !u.empty() )
                            r.kind = unitOf( u, r.scale );
                    }
                }

                if( !any )
                    continue;

                for( const WORD& w : l.words )
                {
                    double s;
                    char   kd = unitOf( w.text, s );

                    if( kd && w.cx() > last + 8 )
                    {
                        r.kind = kd;
                        r.scale = s;
                    }
                }

                if( !r.kind )
                {
                    double bestDy = 40;

                    for( const UNIT_AT& u : units )
                    {
                        if( std::fabs( u.y - l.y ) < bestDy )
                        {
                            bestDy = std::fabs( u.y - l.y );
                            r.kind = u.kind;
                            r.scale = u.scale;
                        }
                    }
                }

                if( !r.kind )
                    continue;

                r.label = lowerOf( fold( l.text( -1e9, first - half ) ) );

                // a merged cell: the parameter written once beside several rows
                for( size_t j = a; j < b; j++ )
                {
                    if( std::fabs( lines[j].y - l.y ) < 26 )
                        r.context += " " + lowerOf( fold( lines[j].text( -1e9, first - half ) ) );
                }

                raws.push_back( r );
            }
        }

        // ---- DRAM IDD tables: a row per IDD current, a column per speed grade, rows per width
        std::string iddKey;

        // one IDD table per die revision: the part's own wins, then a table that names none
        int dieRank = 1;

        if( !k.die.empty() )
        {
            for( const LINE& l : lines )
            {
                std::smatch m;
                std::string t = upperOf( l.text() );

                if( std::regex_search( t, m, std::regex( R"(DIE REV\.?\s*([A-Z])\b)" ) ) )
                    dieRank = m[1].str() == k.die ? 2 : std::min( dieRank, 0 );
            }
        }

        for( size_t li = 0; li < lines.size(); li++ )
        {
            const LINE& l = lines[li];

            if( l.words.empty() )
                continue;

            std::string w0 = upperOf( l.words[0].text );
            std::smatch m;

            // the symbol is the first word, or follows the parameter's name (Micron: "Self refresh IDD6 ALL 15 ...")
            bool keyHere = false;

            for( const WORD& w : l.words )
            {
                std::string wu = upperOf( w.text );

                if( std::regex_match( wu, m, std::regex( R"((IDD\d[A-Z0-9]*|IPP\d[A-Z0-9]*)(\(?\d?\)?)?)" ) ) )
                {
                    iddKey = m[1].str();
                    keyHere = true;
                    break;
                }
            }

            if( !keyHere && !std::regex_match( w0, std::regex( R"(X\d+.*)" ) ) )
            {
                // a width row whose wrapped parameter name comes first ("exit x16 12 12 12") stays with its symbol
                bool widthHere = std::regex_search( upperOf( l.text() ), std::regex( R"(\bX(4|8|16|32)\b)" ) );

                if( !iddKey.empty() && !widthHere && l.words.size() > 2 && std::isnan( cellNumber( l.words[0].text ) ) )
                    iddKey.clear();

                if( iddKey.empty() )
                    continue;
            }

            if( iddKey.empty() )
                continue;

            std::string up = upperOf( l.text() );
            std::vector<std::string> widths;
            std::string::const_iterator from = up.cbegin();

            while( std::regex_search( from, up.cend(), m, std::regex( R"(\bX(4|8|16|32)\b)" ) ) )
            {
                widths.push_back( "X" + m[1].str() );
                from = m.suffix().first;
            }

            if( !k.width.empty() && !widths.empty() && std::find( widths.begin(), widths.end(), k.width ) == widths.end() )
                continue;

            std::vector<const WORD*> nums;

            for( size_t wi = 1; wi < l.words.size(); wi++ )
            {
                // what follows the unit is the notes column (Micron: "mA 1, 2")
                if( upperOf( l.words[wi].text ) == "MA" )
                    break;

                double v = cellNumber( l.words[wi].text );

                if( !std::isnan( v ) && v > 0 && v < 2000 && std::regex_match( l.words[wi].text, std::regex( R"(\d+)" ) ) )
                    nums.push_back( &l.words[wi] );
            }

            if( nums.empty() )
                continue;

            const WORD* pick = nullptr;
            std::string col;
            double      half = 30;

            for( size_t a = 1; a < nums.size(); a++ )
                half = std::min( half, ( nums[a]->cx() - nums[a - 1]->cx() ) / 2 );

            if( !k.grade.empty() )
            {
                // the columns are headed by the grade (-107) or by its data rate (DDR3L-1866)
                std::string rate;

                if( out.speedGrades.count( k.grade ) )
                    rate = std::to_string( (int) std::lround( out.speedGrades[k.grade] ) );

                // the nearest heading line above that names it, however far up the table it is
                double gx = NAN;

                for( int i = (int) li - 1; i >= 0 && std::isnan( gx ); i-- )
                {
                    for( const WORD& w : lines[i].words )
                    {
                        std::string t = upperOf( w.text );

                        if( t.find( k.grade ) != std::string::npos
                            || ( !rate.empty() && std::regex_search( t, std::regex( "(^|[^0-9])" + rate + "($|[^0-9])" ) ) ) )
                        {
                            gx = w.cx();
                            break;
                        }
                    }
                }

                for( const WORD* n : nums )
                {
                    if( !std::isnan( gx ) && std::fabs( n->cx() - gx ) < 60
                        && ( !pick || std::fabs( n->cx() - gx ) < std::fabs( pick->cx() - gx ) ) )
                    {
                        pick = n;
                        col = k.grade;
                    }
                }
            }

            if( !pick )
            {
                for( const WORD* n : nums )
                    if( !pick || cellNumber( n->text ) > cellNumber( pick->text ) )
                        pick = n;

                col = "largest";
            }

            POWER_ROW r;
            r.typ = cellNumber( pick->text ) * 1e-3;   // IDD tables are in mA
            r.page = page;
            r.label = iddKey;
            r.column = col;

            int rank = dieRank * 2 + ( col != "largest" ? 1 : 0 );

            if( !out.idd.count( iddKey ) || rank > iddRank[iddKey] )
            {
                out.idd[iddKey] = r;
                iddRank[iddKey] = rank;
            }
        }
    }

    // ---- the part number
    int bestN = 0;

    for( const auto& [p, n] : partCount )
    {
        if( p.size() >= 5 && !k.mpnKey.empty() && k.mpnKey.find( alnum( p ) ) == 0 )
        {
            out.part = p;
            break;
        }

        if( n > bestN || ( n == bestN && !k.mpnKey.empty() && k.mpnKey.find( alnum( p ) ) == 0 ) )
        {
            bestN = n;
            out.part = p;
        }
    }

    // ---- the thermal metrics: the column (or row) of the package the footprint is, else the first
    const THERMAL_CAND* ja = nullptr;

    for( char which : { 'a', 'b', 'c', 't', 'p' } )
    {
        const THERMAL_CAND* best = nullptr;

        // the other metrics sit in the junction-to-ambient figure's column, even where their own
        // heading is cut short
        auto scoreOf = [&]( const THERMAL_CAND& c )
        {
            return c.score + ( ja && c.page == ja->page && std::fabs( c.x - ja->x ) < 15 ? 3 : 0 );
        };

        for( const THERMAL_CAND& c : thermal )
        {
            if( c.which != which || std::isnan( c.value ) )
                continue;

            if( !best || scoreOf( c ) > scoreOf( *best )
                || ( scoreOf( c ) == scoreOf( *best ) && c.order < best->order && c.page <= best->page ) )
                best = &c;
        }

        if( which == 'a' )
            ja = best;

        if( !best )
            continue;

        POWER_ROW r;
        r.typ = best->value;
        r.page = best->page;
        r.column = best->heading.size() > 60 ? best->heading.substr( 0, 57 ) + "..." : best->heading;
        r.label = which == 'a' ? "junction to ambient" : which == 'b' ? "junction to board" : which == 'c' ? "junction to case (top)"
                : which == 't' ? "junction to top (psi)" : "junction to board (psi)";

        POWER_ROW& into = which == 'a' ? out.thetaJa : which == 'b' ? out.thetaJb : which == 'c' ? out.thetaJcTop
                        : which == 't' ? out.psiJt : out.psiJb;
        into = r;

        int candidates = 0;

        for( const THERMAL_CAND& c : thermal )
            candidates += c.which == which && c.page == best->page ? 1 : 0;

        if( which == 'a' && candidates > 1 && best->score == 0 )
            out.notes.push_back( "The thermal table lists several packages and none matched the footprint; the first was taken." );
    }

    // ---- the MIN / TYP / MAX rows by what they are
    for( const RAW& r : raws )
    {
        std::string all = r.label + " | " + r.context + " | " + r.caption;
        std::string lab = r.label.empty() ? r.context : r.label;
        POWER_ROW   row = rowOf( r );

        if( r.kind == 'A' )
        {
            if( !( row.best() > 0 ) )
                continue;

            std::string own = ( r.label.empty() ? r.context : r.label ) + " | " + r.caption;
            bool standby = has( own, R"(shutdown|sleep|standby|stand-by|power.?down|stop mode|\bstop\b|deep|hibernat|off mode|disabled|en\s*=\s*0|retention|backup|\bidle\b|halt|not switching|no load|\bvbat\b|rtc|leakage current)" );
            bool supply = has( all, R"(supply current|operating current|active current|current consumption|consumption|quiescent|ground current|run mode|\bidd|\bicc|\bi\s?dd|\bi\s?cc|\biq\b|\bi\s?q\b|\bivdd|\bivcc|current into v|read current|write current|program|erase|transmit|receive|power supply current|supply\b)" )
                          || ( lab.empty() && has( r.caption, R"(current consumption|supply current)" ) );
            bool output = has( lab, R"(output current|load current|\bi\s?out\b|\bi\s?o\b|continuous current|drain current|forward current)" )
                          && !has( lab, R"(short|limit|leak|peak|pulse|surge|sunk|sourced|sink|pins?\b|reverse)" );

            if( output && !supply )
            {
                if( has( lab, R"(output current|load current|\bi\s?out\b|\bi\s?o\b)" ) )
                    keep( out.iout, row, true );

                continue;
            }

            // absolute maximum ratings are limits, not what the part draws
            if( !supply || has( r.caption, R"(absolute)" )
                || has( lab, R"(limit|short|inrush|peak|pulse|bias|offset|per pin|i/o|injected|leak|sink|sunk|sourc|clamp|charge|pull)" ) )
                continue;

            if( has( own, R"(quiescent|ground current|\biq\b|\bi\s?q\b|not switching|no load|\bi\s?out\s*=\s*0\s*m?a\b)" ) && !has( own, R"(shutdown)" ) )
                keep( out.iq, row, false );

            if( standby || has( lab, R"(quiescent)" ) )
                out.standby.push_back( row );
            else
                out.active.push_back( row );
        }
        else if( r.kind == 'V' )
        {
            if( has( lab, R"(feedback|\bvfb\b|\bv\s?fb\b|reference voltage|regulation voltage)" ) && !has( lab, R"(accuracy|hysteresis|threshold|timing|input)" ) )
                keep( out.vfb, row, false );
            else if( has( lab, R"(forward voltage|\bvf\b|\bv\s?f\b)" ) )
                keep( out.vf, row, false );
            else if( has( lab, R"(output voltage\b|\bvout\b)" ) && !has( r.caption, R"(absolute)" ) && !has( lab, R"(accuracy|range|tolerance|ripple|noise|drop|line|load|regulation|low|high|threshold|swing)" ) )
                keep( out.vout, row, false );
        }
        else if( r.kind == 'W' )
        {
            if( has( lab, R"(power dissipation|\bpd\b|\bp\s?d\b|total power|\bptot\b)" ) )
                keep( out.power, row, true );
        }
        else if( r.kind == 'C' )
        {
            if( has( lab, R"(junction temperature|\btj\b|\bt\s?j\b|operating temperature)" )
                && !has( all, R"(shutdown|\btsd\b|hysteresis|storage|lead|solder|falling|rising)" ) )
            {
                POWER_ROW t = row;

                if( std::isnan( t.max ) )
                    continue;

                // the operating limit wins over the absolute maximum
                bool operating = has( all, R"(recommended|operating)" ) && !has( all, R"(absolute)" );

                if( !out.tjMax.has() || operating )
                    out.tjMax = t;
            }
        }
    }

    // a regulator's input current with the output off is not a quiescent figure worth keeping when there is none
    if( !out.iq.has() && !out.standby.empty() && out.iout.has() )
        out.iq = out.standby.front();

    return out;
}


static json rowJson( const POWER_ROW& r )
{
    json j = json::object();

    auto put = [&]( const char* k, double v )
    {
        if( !std::isnan( v ) )
            j[k] = v;
    };

    put( "min", r.min );
    put( "typ", r.typ );
    put( "max", r.max );
    j["page"] = r.page;

    if( !r.label.empty() )
        j["label"] = r.label;

    if( !r.column.empty() )
        j["column"] = r.column;

    return j;
}


json PowerFactsJson( const POWER_FACTS& f )
{
    json j = { { "part", f.part }, { "pages", f.pages } };
    json active = json::array(), standby = json::array();

    for( const POWER_ROW& r : f.active )
        if( active.size() < 24 )
            active.push_back( rowJson( r ) );

    for( const POWER_ROW& r : f.standby )
        if( standby.size() < 12 )
            standby.push_back( rowJson( r ) );

    j["active"] = active;
    j["standby"] = standby;

    auto put = [&]( const char* k, const POWER_ROW& r )
    {
        if( r.has() )
            j[k] = rowJson( r );
    };

    put( "iq", f.iq );
    put( "theta_ja", f.thetaJa );
    put( "theta_jb", f.thetaJb );
    put( "theta_jc_top", f.thetaJcTop );
    put( "psi_jt", f.psiJt );
    put( "psi_jb", f.psiJb );
    put( "tj_max", f.tjMax );
    put( "power", f.power );
    put( "iout", f.iout );
    put( "vfb", f.vfb );
    put( "vout", f.vout );
    put( "vf", f.vf );

    if( !std::isnan( f.efficiency ) )
        j["efficiency"] = { { "value", f.efficiency }, { "page", f.efficiencyPage } };

    if( !f.speedGrades.empty() )
        j["speed_grades"] = f.speedGrades;

    if( !f.idd.empty() )
    {
        json idd = json::object();

        for( const auto& [k, r] : f.idd )
            idd[k] = rowJson( r );

        j["idd"] = idd;
    }

    if( !f.notes.empty() )
        j["notes"] = f.notes;

    return j;
}


json DatasheetPowerJson( const json& aRequest, const std::string& aPdfBytes )
{
    if( aPdfBytes.empty() )
        return { { "error", "no PDF" } };

    PDF_TEXT text = ReadPdfText( aPdfBytes, aRequest.value( "maxPages", 160 ) );

    if( !text.error.empty() && text.pages.empty() )
        return { { "error", text.error } };

    POWER_HINTS h;
    h.mpn = aRequest.value( "mpn", std::string() );
    h.footprint = aRequest.value( "footprint", std::string() );
    h.pins = aRequest.value( "pins", 0 );

    return PowerFactsJson( ReadPowerFacts( text, h ) );
}

} // namespace DATASHEET
